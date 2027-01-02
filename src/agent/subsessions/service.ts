import { log } from "../../logger.js";
import { ownerT, type OwnerText } from "../../i18n/index.js";
import { isSpaceSessionKey, isDmSessionKey, isTaskSessionKey, taskIdFromSessionKey } from "../../sessions/keys.js";
import { formatTomoEvent } from "../../tomo-event.js";
import { DbDamagedError } from "../../db/index.js";
import { SubsessionStoreError, type SubsessionStore, type TransitionOptions, type TransitionOutcome } from "./store.js";
import { addOpenedPullRequests, type OpenedPullRequest } from "./pull-request-refs.js";
import type { SubsessionEvent } from "./state-machine.js";
import type { BackendTraits, TaskBackend } from "./backend.js";
import { compactResult, MAX_FAIL_STREAK, settleTurn, turnProgress, turnResult, type TurnResult } from "./turn-settlement.js";
import { ACP_SCOPE_CAUSE, NO_SESSION_CAUSE, isProgressNote, parseIdleNoteName, messageNoteNameOf } from "./notes.js";
import { COMPACTIONS_KEEP, MAIN_RELEASABLE_PAUSES, OPEN_STATUSES, type PauseKind, TERMINAL_STATUSES, activeTotalMs, appendInput, HARNESS, lastInputSeq, leftSteps, needsOwner, type ProgressSnapshot, type SubsessionRecord } from "./types.js";

import type { FinishOutcome, MirrorNote, OwnerMessageResult, PlanOutcome, SpawnResult, SpeakResult, SubsessionServiceDeps, TaskTurnOutcome } from "./service-types.js";
import { answersOwner, hasNewOwnerInput, hasPendingInput, isOwnerInput, sameQuestion, waitsForOwnerWord } from "./record-helpers.js";
import { truncate } from "../../truncate.js";
import { ReportDelivery } from "./report-delivery.js";
import { OriginReport } from "./origin-report.js";
import { IdleReminder } from "./idle-reminder.js";
import { SlotWaitLog, unreadMessages, type InputWait, type SlotHolders, type UnreadMessages } from "./input-wait.js";
import type { ServiceHost, TaskRef } from "./service-host.js";
import { SETTLE_RETRY_MS, joinsMidTurn, planNextTurn, takeMidTurnInput, type PlannedTurn, type TurnInFlight, type TurnTally } from "./turn-plan.js";
import { TaskBackends } from "./task-backends.js";
import { TaskMove, type TaskMoveResult } from "./task-move.js";
import { SpawnAdmission, validateAgentModel, validateTaskModel, type SpawnInput } from "./spawn-admission.js";
import { TaskInput } from "./task-input.js";
import { OwnerAsk } from "./owner-ask.js";
import { TaskSpeech } from "./task-speech.js";
import { TaskNotices } from "./task-notices.js";
import { TaskProgress } from "./task-progress.js";
import { FinishGate, type AttachmentInput } from "./finish-gate.js";
import { BACKGROUND_WAIT_REASON, CheckBacks } from "./check-backs.js";
import { TableUpkeep } from "./table-upkeep.js";
import { OwnTurnGate } from "./own-turn-gate.js";
import { TaskMirror } from "./task-mirror.js";
import { TaskCompaction } from "./task-compaction.js";
import { TaskRuntimes } from "./task-runtime.js";
import { errorMessage } from "../../error-text.js";
import type { Choices } from "../../owner-questions/options.js";

const STOP_TIMEOUT_MS = 30_000;
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
/**
 * How often tasks waiting on a check-back are looked at while Tomo runs: the
 * job may go away mid-run (disabled, skipped, removed), and nothing else would
 * wake the task before a restart.
 */
export const EXTERNAL_WAIT_CHECK_MS = 5 * 60_000;
const MAX_TURNS_WITHOUT_PROGRESS = 3;
/** The fallback send of an unanswered owner message is cut at this length. */
const FALLBACK_MAX = 3500;
/** Turns held while the session registry cannot be read: how soon it is looked at again. */
export const REGISTRY_RECHECK_MS = 60_000;
/** While a task's turn runs, how often its `activeSeenAt` is refreshed. */
export const ACTIVE_HEARTBEAT_MS = 60_000;

/**
 * The sub-session state machine at work (scheduler, per-task driver, turn
 * settlement, pauses, every status change) and the composition root: anything
 * with state of its own is a collaborator in its own file, reached through a
 * small host object (`subsessions/AGENTS.md`). Every status change goes through
 * `store.transition`. Runtime facts (drivers running, tool calls this turn, a
 * "continue" owed) live in memory only: after a restart the persisted lifecycle
 * plus `resumeNeeded` suffices.
 */
export class SubsessionService {
  /** Each task's in-memory state: its driver, its turn in flight, what its last turn left owed (task-runtime.ts). */
  private readonly runtimes = new TaskRuntimes();
  private sweepTimer?: NodeJS.Timeout;
  private turnSerial = 0;
  private externalWaitTimer?: NodeJS.Timeout;
  /** The nonce of each task session whose mid-turn hook is installed (armMidTurnInput), by session key; never persisted. */
  private readonly midTurnNonces = new Map<string, string>();
  /** Finished tasks whose messages wait for a slot, for the log only. */
  private readonly slotWaits = new SlotWaitLog(() => this.now());
  /** Turns held because the session registry could not be read (see mayRun). */
  private registryRecheckTimer?: NodeJS.Timeout;
  /**
   * Tasks whose turn mayRun is holding: kick() leaves them alone until the
   * recheck (a driver re-kicked at once would spin without ever yielding).
   */
  private readonly registryHeld = new Set<string>();
  private registryHoldTold = false;
  /**
   * Startup in two steps: `recoverAtStartup()` (before channels ingest) runs
   * recovery, reconcile and the sweep, after which the tools work; `start()`
   * (after the inbox replay) opens dispatch. No turn starts on an unrecovered table.
   */
  private recovered = false;
  private started = false;
  private open = false;
  /** The owner's starts past the slot cap made while dispatch was closed or mayRun held them: made first when that ends. */
  private readonly startsOwed = new Map<string, string>();
  /** Outward effects (notices, wakes) recovery produced before start(): sent once the channels are up. */
  private live = false;
  private deferred: Array<() => void> = [];
  /** The table could not be read at start: the feature stays off until the next start. */
  private broken = false;

  // The collaborators. Each reaches the service through its host object
  // only: `host` (service-host.ts), and the members it needs beyond it.
  private readonly host: ServiceHost = {
    deps: () => this.deps,
    now: () => this.now(),
    safeGet: (id) => this.safeGet(id),
    safeByKey: (key) => this.safeByKey(key),
    safely: (fn, what) => this.safely(fn, what),
    outward: (effect) => this.outward(effect),
  };
  /** Handing a finished task's report to its owning session (report-delivery.ts). */
  private readonly reports = new ReportDelivery({
    deps: () => this.deps,
    outward: (effect) => this.outward(effect),
    safeGet: (id) => this.safeGet(id),
  });
  /** Telling the conversation a project's task was started for that it ended (origin-report.ts). */
  private readonly origins = new OriginReport({ deps: () => this.deps, outward: (effect) => this.outward(effect) });
  /** `task_move`: a task changes the conversation it answers to (task-move.ts). */
  private readonly moves = new TaskMove({
    ...this.host,
    busy: (record) => this.backendFor(record).hasTurnInFlight?.(record) === true || this.runtimes.driving.has(record.id),
    slotProblem: (parentKey, except) => this.admission.slotProblem(parentKey, except),
    close: (record) => this.backendFor(record).close?.(record),
    moveHeldWake: (id, to) => this.speech.notifyWakes.moved(id, to),
    wakeForMessages: (parentKey) => this.speech.wakeForMessages(parentKey),
    localFiles: (record) => this.traitsOf(record).localFiles,
  });
  /** What a task says: task_reply, task_ask, the fallback send (task-speech.ts). */
  private readonly speech = new TaskSpeech({
    ...this.host,
    open: () => this.open,
    inflight: this.runtimes.inflight,
    tally: this.runtimes.tally,
    tallyOf: (id) => this.tallyOf(id),
    unsavedSeen: this.runtimes.unsavedSeen,
    continueOwed: this.runtimes.continueOwed,
    traitsOf: (record) => this.traitsOf(record),
    transitionThen: (id, event, opts) => this.transitionThen(id, event, opts),
    schedule: () => this.schedule(),
  });
  /** What the harness says about a task, or about the list as a whole (task-notices.ts). */
  private readonly notices = new TaskNotices({
    ...this.host,
    wakeForMessages: (parentKey) => this.speech.wakeForMessages(parentKey),
    withdrawMessageNote: (parentKey, match) => this.speech.withdrawMessageNote(parentKey, match),
  });
  /** The reminder that an idle task's prompt cache is about to expire (idle-reminder.ts). */
  private readonly idleReminder = new IdleReminder({
    deps: () => this.deps,
    now: () => this.now(),
    ready: () => this.open && this.available() && !this.deps.isStopping(),
    isIdle: (record) => this.isIdle(record),
    harnessCompact: (record) => this.traitsOf(record).harnessCompact,
    compactRequested: (id) => this.compaction.compactRequested.has(id),
    outward: (effect) => this.outward(effect),
    safeGet: (id) => this.safeGet(id),
    safely: (fn, what) => this.safely(fn, what),
    withdrawMessageNote: (parentKey, match) => this.speech.withdrawMessageNote(parentKey, match),
    wakeForMessages: (parentKey) => this.speech.wakeForMessages(parentKey),
  });
  /** Restart recovery, the startup reconcile, the sweep, and the one check before destructive cleanup (table-upkeep.ts). */
  private readonly upkeep = new TableUpkeep({
    ...this.host,
    available: () => this.available(),
    backendFor: (record) => this.backendFor(record),
    transition: (id, event, opts) => this.transition(id, event, opts),
    driving: this.runtimes.driving,
    inflight: this.runtimes.inflight,
    reports: this.reports,
    idleReminder: this.idleReminder,
    notices: this.notices,
    speech: this.speech,
    checkExternalWaits: (when) => this.checkBacks.checkExternalWaits(when),
  });
  /** A task's cron check-backs and its waits on something external (check-backs.ts). */
  private readonly checkBacks = new CheckBacks({
    ...this.host,
    available: () => this.available(),
    backendFor: (record) => this.backendFor(record),
    kick: (id) => this.kick(id),
    schedule: () => this.schedule(),
    transition: (id, event, opts) => this.transition(id, event, opts),
    mayCleanUp: (record) => this.upkeep.mayCleanUp(record),
    tellScope: (record, notice, cause) => this.notices.tellScope(record, notice, cause),
  });
  /** The cap on time active on its own and the quota gate, before a turn the task gives itself (own-turn-gate.ts). */
  private readonly gate = new OwnTurnGate({
    ...this.host,
    open: () => this.open,
    schedule: () => this.schedule(),
    transition: (id, event, opts) => this.transition(id, event, opts),
    traitsOf: (record) => this.traitsOf(record),
    pause: (record, why, notice, guard, told) => this.pause(record, why, notice, guard, told),
  });
  /** The owning session sees the owner's conversation with its tasks (task-mirror.ts). */
  private readonly mirror = new TaskMirror({
    ...this.host,
    available: () => this.available(),
    quotaAtPause: () => this.gate.quotaAtPause(),
  });
  /** task_progress and task_checkpoint (task-progress.ts). */
  private readonly progress = new TaskProgress({ ...this.host, tallyOf: (id) => this.tallyOf(id) });
  /** task_finish, and the turns in a row it was refused in (finish-gate.ts). */
  private readonly finishing = new FinishGate({
    ...this.host,
    continueOwed: this.runtimes.continueOwed,
    inflight: this.runtimes.inflight,
    reports: this.reports,
    schedule: () => this.schedule(),
    tallyOf: (id) => this.tallyOf(id),
    traitsOf: (record) => this.traitsOf(record),
    transition: (id, event, opts) => this.transition(id, event, opts),
  });
  /** A `/compact` asked for (task_compact) and the SDK's own compactions still owed a reminder (task-compaction.ts). */
  private readonly compaction = new TaskCompaction({
    ...this.host,
    open: () => this.open,
    backendFor: (record) => this.backendFor(record),
    traitsOf: (record) => this.traitsOf(record),
    driving: this.runtimes.driving,
    isIdle: (record) => this.isIdle(record),
    kick: (id) => this.kick(id),
    withdrawMessageNote: (parentKey, match) => this.speech.withdrawMessageNote(parentKey, match),
  });
  /** Every check a new task passes before it is created (spawn-admission.ts). */
  private readonly admission = new SpawnAdmission(this.host);
  /** What a task is sent: the owner's message, a note from its owning session (task-input.ts). */
  private readonly input = new TaskInput({
    ...this.host,
    available: () => this.available(),
    armRegistryRecheck: () => this.armRegistryRecheck(),
    backendFor: (record) => this.backendFor(record),
    cloudTextProblem: (texts) => this.admission.cloudTextProblem(texts),
    inflight: this.runtimes.inflight,
    kick: (id) => this.kick(id),
    schedule: () => this.schedule(),
    startTask: (id, reason) => this.startTask(id, reason),
    takesMidTurnInput: (id) => this.takesMidTurnInput(id),
    transition: (id, event, opts) => this.transition(id, event, opts),
  });
  /** What a finished task's report asks of the owner: done, or put back (owner-ask.ts). */
  private readonly ownerAsk = new OwnerAsk({ ...this.host, available: () => this.available(), wakeForMessages: (parentKey) => this.speech.wakeForMessages(parentKey) });
  /** Which backend a task's turns run on (task-backends.ts). */
  private readonly taskBackends: TaskBackends;

  constructor(private readonly deps: SubsessionServiceDeps) {
    this.taskBackends = new TaskBackends(deps, { safeGet: (id) => this.safeGet(id), modelOf: (record) => this.modelOf(record) });
  }

  private backendFor(record: TaskRef): TaskBackend {
    return this.taskBackends.backendFor(record);
  }

  private traitsOf(record: TaskRef): BackendTraits {
    return this.backendFor(record).traits;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private get store(): SubsessionStore {
    return this.deps.store;
  }

  /** The task's tally, started if it has none. */
  private tallyOf(id: string): TurnTally {
    return this.runtimes.of(id).tally ??= { tools: 0, progressChanged: false, spoke: false, undelivered: new Set() };
  }

  /**
   * Waiting(external) while its own background work runs: it will wake by
   * itself, so it is shown as working. Display only: the status is unchanged.
   */
  backgroundRunning(record: Pick<SubsessionRecord, "id" | "status" | "waitingOn" | "sessionKey" | "backend">): boolean {
    if (record.status !== "waiting" || record.waitingOn !== "external") return false;
    try {
      return this.backendFor(record).hasBackgroundWork?.(record) === true;
    } catch {
      return false;
    }
  }

  /** Finished, and the turn in flight has what the owner wrote after its report. Display only. */
  answering(record: SubsessionRecord): boolean {
    const turn = this.runtimes.inflight.get(record.id);
    return !!turn && !turn.closed && answersOwner(record, turn.through);
  }

  /** Enabled, the table readable at start, and recovery finished: every entry point checks this. */
  available(): boolean {
    return this.deps.config().enabled && !this.broken && this.recovered;
  }

  get(id: string): SubsessionRecord | undefined {
    return this.store.get(id);
  }

  byKey(key: string): SubsessionRecord | undefined {
    return this.store.byKey(key);
  }

  /** The owning session of a task key, or undefined when unknown (callers fail closed). */
  parentKeyOf(key: string): string | undefined {
    if (!isTaskSessionKey(key)) return undefined;
    try {
      return (this.store.peek() ?? this.store.read()).tasks.find((t) => t.sessionKey === key)?.parentKey;
    } catch {
      return undefined;
    }
  }

  /** The model a task key runs on: its record's, else `subsessions.defaultModel`. */
  modelFor(key: string): string | undefined {
    return this.modelOf(this.safeByKey(key));
  }

  /** {@link modelFor} for a record in hand; a list of tasks must use this, not a table read per task. */
  modelOf(record: Pick<SubsessionRecord, "model"> | undefined): string | undefined {
    return record?.model ?? this.deps.config().defaultModel ?? undefined;
  }

  effortFor(key: string): string | undefined {
    return this.safeByKey(key)?.effort;
  }

  list(parentKey?: string): SubsessionRecord[] {
    const all = this.store.list();
    return parentKey === undefined ? all : all.filter((t) => t.parentKey === parentKey);
  }

  /**
   * The scope the owner reaches a task as from their own conversation
   * (`ownerKey`): that conversation for its own tasks, the project for a
   * project's (so what they write and mark done is told to its coordinator).
   * Undefined: not theirs to reach from there (a group's task, an unknown parent).
   */
  ownerScopeOf(record: Pick<SubsessionRecord, "parentKey">, ownerKey: string): string | undefined {
    if (record.parentKey === ownerKey) return ownerKey;
    // A project's tasks are the owner's to reach from their own conversation, and from nowhere else: not a group that asks.
    if (this.deps.ownerKey?.() !== ownerKey) return undefined;
    return this.deps.projectOf?.(record.parentKey) ? record.parentKey : undefined;
  }

  /** What `parentKey` still holds: its tasks that have not ended, and its ended ones whose report still asks the owner something. Throws when the table cannot be read. */
  heldBy(parentKey: string): { open: number; needsOwner: number } {
    const own = this.store.list().filter((t) => t.parentKey === parentKey);
    return { open: own.filter((t) => OPEN_STATUSES.has(t.status)).length, needsOwner: own.filter((t) => needsOwner(t) !== undefined).length };
  }

  /** {@link ownerScopeOf} by id, for a write: `ownerKey` itself for a task that is unknown, unreadable or out of reach, which the write then refuses as it does today. */
  ownerScopeFor(id: string, ownerKey: string): string {
    const record = this.safeGet(id);
    return (record && this.ownerScopeOf(record, ownerKey)) ?? ownerKey;
  }

  /** The title of the project that owns a task, or undefined for any other task. */
  projectTitleOf(record: Pick<SubsessionRecord, "parentKey">): string | undefined {
    return this.deps.projectOf?.(record.parentKey)?.title;
  }

  /** Every task the owner reaches from `ownerKey`: {@link ownerScopeOf}. */
  ownerReach(ownerKey: string): SubsessionRecord[] {
    return this.store.list().filter((t) => this.ownerScopeOf(t, ownerKey) !== undefined);
  }

  // ---------------------------------------------------------------------
  // Owning-session side (task_spawn / task_progress / task_cancel / task_message)
  // ---------------------------------------------------------------------

  mainRelay(parent: string): string | undefined {
    return this.deps.turnOrigin?.(parent)?.relay;
  }

  editTask(parent: string, id: string, change: (record: SubsessionRecord) => void): boolean {
    let found = false;
    this.store.update(id, (r) => {
      if (r.parentKey !== parent) return;
      change(r);
      found = true;
    });
    return found;
  }

  spawn(parentKey: string, input: SpawnInput): SpawnResult {
    if (!this.available()) return { ok: false, error: "Sub-sessions are not available right now." };
    // Every check a new task passes, the last of them reserving its id (spawn-admission.ts).
    const admitted = this.admission.admit(parentKey, input);
    if (!admitted.ok) return admitted;
    const record = this.store.create(admitted.create);
    this.backendFor(record).ensureSession(record);
    this.schedule();
    return { ok: true, record: this.store.get(record.id) ?? record };
  }

  /** `said`: the reason is the canceller's own words (task_cancel's), not fixed harness text, so the owner may be shown it. */
  async cancel(id: string, reason: string, said = false): Promise<TransitionOutcome> {
    if (!this.available()) return { ok: false, from: null };
    // A live ending: the status no longer comes from a backup.
    const outcome = this.transition(id, "cancel", { reason, patch: (r) => {
      delete r.restored;
      const last = r.transitions.at(-1);
      if (said && last?.event === "cancel" && last.to === "cancelled") last.said = true;
    } });
    if (!outcome.ok || !outcome.changed) return outcome;
    this.runtimes.continueOwed.delete(id);
    this.safely(() => this.deps.removeCronJobs(outcome.record.sessionKey), "remove cron jobs");
    const stopper = outcome.record.backend === "managed" ? this.deps.managedCleanup?.() ?? this.backendFor(outcome.record) : this.backendFor(outcome.record);
    await stopper.stop(outcome.record, STOP_TIMEOUT_MS).catch((err) => {
      log.warn({ err, id }, "Stopping a cancelled sub-session's live session failed");
    });
    this.upkeep.releaseRemote(outcome.record);
    this.schedule();
    return outcome;
  }

  /** The owner did what a finished task's report asked (`/s <id> done`, task_done): OwnerAsk.markDone. */
  markDone(scope: string, id: string, report?: number, opts?: Parameters<OwnerAsk["markDone"]>[3]): ReturnType<OwnerAsk["markDone"]> { return this.ownerAsk.markDone(scope, id, report, opts); }

  /** The owning session puts a finished task back under "Needs you" (task_needs_owner): OwnerAsk.putBackAsk. */
  putBackAsk(scope: string, id: string, action: string): ReturnType<OwnerAsk["putBackAsk"]> { return this.ownerAsk.putBackAsk(scope, id, action); }

  /** `/s trust`: the owner says a table recovered from its backup is right (TableUpkeep.trust). */
  trust(): ReturnType<TableUpkeep["trust"]> { return this.upkeep.trust(); }

  /** Whether the table is marked as possibly missing tasks or stale, so cleanup waits for `/s trust`. */
  untrusted(): boolean { return this.upkeep.untrusted(); }

  /** The owning session passes something on (TaskInput.relay). */
  relay(id: string, text: string, opts: { interrupt?: boolean } = {}): ReturnType<TaskInput["relay"]> { return this.input.relay(id, text, opts); }

  /** The owner wrote to a task (`/s <id> …`, or the web task panel): TaskInput.ownerMessage. */
  ownerMessage(scope: string, id: string, text: string, opts: Parameters<TaskInput["ownerMessage"]>[3] = {}): OwnerMessageResult { return this.input.ownerMessage(scope, id, text, opts); }

  /** `task_move`, from the owner's main conversation `ownerKey`: TaskMove.move. */
  move(ownerKey: string, id: string, to: string): TaskMoveResult {
    try {
      const moved = this.moves.move(ownerKey, id, to);
      if (moved.ok) this.safely(() => this.schedule(), "schedule after a move");
      return moved;
    } catch (err) {
      log.error({ err, id }, "Could not move a sub-session");
      return { ok: false, error: "the task table can't be read right now; try again later." };
    }
  }

  /** `/s <id> model <name>`: refused mid-turn; else the idle session closes so the next turn uses the model. */
  setModel(scope: string, id: string, model: string): { ok: true; record: SubsessionRecord } | { ok: false; error: "unknown" | "ended" | "busy" | "invalid"; detail?: string } {
    const record = this.safeGet(id);
    if (!record || record.parentKey !== scope) return { ok: false, error: "unknown" };
    if (TERMINAL_STATUSES.has(record.status)) return { ok: false, error: "ended" };
    const problem = record.backend === "acp" ? validateAgentModel(model) : validateTaskModel(model);
    if (problem) return { ok: false, error: "invalid", detail: problem };
    if (this.backendFor(record).hasTurnInFlight?.(record) === true || this.runtimes.driving.has(id)) return { ok: false, error: "busy" };
    const updated = this.store.update(id, (r) => { r.model = model.trim(); });
    if (!updated) return { ok: false, error: "unknown" };
    this.backendFor(updated).close?.(updated);
    return { ok: true, record: updated };
  }

  /**
   * At a tool boundary of the task's session (its PostToolBatch hook): the
   * input its turn in flight does not carry yet, which that turn now carries.
   * Only on a backend that takes input mid-turn. Nothing is written: the input
   * leaves the record with the turn's result (I1), and a turn that does not
   * complete sends it again as possibly seen (I4). Undefined: nothing joins.
   */
  takeMidTurnInput(key: string, nonce: string): string | undefined {
    try {
      if (this.midTurnNonces.get(key) !== nonce) return undefined;
      const record = this.store.byKey(key);
      if (!record || !this.traitsOf(record).midTurnInput) return undefined;
      const turn = this.runtimes.inflight.get(record.id);
      const joined = takeMidTurnInput(record, turn, new Date(this.now()), nonce);
      if (!joined || !turn) return undefined;
      turn.through = joined.through;
      if (joined.fromOwner) turn.joinedFromOwner = true;
      if (joined.ownerMessage) turn.joinedOwnerMessage = true;
      log.info({ id: record.id, through: joined.through }, "Input joined a sub-session's turn in flight");
      return joined.text;
    } catch (err) {
      log.warn({ err, key }, "Could not read a sub-session's input at a tool boundary; it waits for the next turn");
      return undefined;
    }
  }

  /**
   * A Claude session for the task was built with the PostToolBatch hook and
   * this nonce in its prompt. In memory only, one per key: the newest
   * session's. A session built since (or none, after a restart) means no
   * input joins until its own hook is installed.
   */
  armMidTurnInput(key: string, nonce: string): void {
    this.midTurnNonces.set(key, nonce);
  }

  /** Its conversation is a Claude session file on this machine (task_transcript); false when the backend can't be told. */
  hasClaudeSessionFile(record: SubsessionRecord): boolean {
    try { return this.traitsOf(record).claudeSessionFile; } catch { return false; }
  }

  /** The task's turn in flight takes new input at its next tool call (see takeMidTurnInput). */
  takesMidTurnInput(id: string): boolean {
    const record = this.safeGet(id);
    const turn = this.runtimes.inflight.get(id);
    return !!record && this.midTurnNonces.has(record.sessionKey) && joinsMidTurn(record, turn) && this.traitsOf(record).midTurnInput;
  }

  // ---------------------------------------------------------------------
  // Task side (task_reply / task_ask / task_progress / task_checkpoint / task_finish / task_reopen)
  // ---------------------------------------------------------------------

  /** A message sent as unprompted news (TaskSpeech.notify). */
  async notify(key: string, text: string, news?: "notify" | "update"): Promise<SpeakResult> { return this.speech.notify(key, text, news); }

  /** task_reply, the task's one way to speak (TaskSpeech.reply). */
  async reply(key: string, text: string, news?: "notify" | "update"): Promise<SpeakResult> { return this.speech.reply(key, text, news); }

  /** task_ask: a question for the owning session, which answers it or asks the owner (TaskSpeech.ask). */
  async ask(key: string, question: string, choices?: Choices): Promise<SpeakResult> { return this.speech.ask(key, question, choices); }

  /** Does the wake on `parentKey` read only ends its tasks' origin was told of (OriginReport.quietFor)? */
  wakeIsQuiet(parentKey: string): boolean {
    try { return this.origins.quietFor(parentKey); } catch { return false; }
  }

  /** Is every unread note a task's progress, which can wait until the owner is back? */
  onlyProgress(key: string): boolean { return !this.deps.hasPendingNote(key, (note) => !isProgressNote(note)); }

  hasWakeNote(parentKey: string): boolean { return this.speech.hasWakeNote(parentKey); }

  /** The task whose unread report asks something of the owner; undefined also when several do. */
  waitingReport(parentKey: string): { id: string; title: string } | undefined {
    try {
      const asking = this.list(parentKey).filter((r) => needsOwner(r) !== undefined && this.reports.reportNotePending(r));
      return asking.length === 1 ? asking[0] : undefined;
    } catch {
      return undefined;
    }
  }

  /** Full step replacement and cumulative decisions share a single write. */
  replaceProgress(key: string, input: ProgressSnapshot) { return this.progress.replace(key, input); }

  postUpdate(key: string, line: string): SubsessionRecord | undefined { return this.progress.postUpdate(key, line); }

  /** task_progress (TaskProgress.setPlan). */
  setPlan(key: string, steps: ReadonlyArray<{ step: string; status?: "pending" | "in_progress" }>, done: ReadonlyArray<{ step: string; result?: string }> = [], reason?: string): PlanOutcome { return this.progress.setPlan(key, steps, done, reason); }

  /** task_checkpoint (TaskProgress.checkpoint). */
  checkpoint(key: string, summary: string): SubsessionRecord | undefined { return this.progress.checkpoint(key, summary); }

  /** task_finish, refused while input the turn does not carry is pending (FinishGate.finish). */
  finish(key: string, report: string, ownerAction?: string, attachments?: readonly AttachmentInput[]): FinishOutcome { return this.finishing.finish(key, report, ownerAction, attachments); }

  reopen(key: string): TransitionOutcome {
    const record = this.store.byKey(key);
    if (!record) return { ok: false, from: null };
    // Back among the open tasks: held to what its owner may have open, as a new one is.
    const full = record.status === "finished" && !isDmSessionKey(record.parentKey) ? this.admission.slotProblem(record.parentKey) : undefined;
    if (full) return { ok: false, from: record.status, record, refused: full };
    const outcome = this.transition(record.id, "reopen", { patch: (r) => {
      r.turnsWithoutProgress = 0;
      r.stepsDone = r.stepProgress?.steps.filter(s => s.status === "done").length ?? 0;
      if (r.plan && !r.planRenewed) r.plan = leftSteps(r.plan);
      delete r.planRenewed;
    } });
    // The turn that reopened it is running now; its end decides what follows.
    // Active again with nothing pending to mark a next turn: a "continue" is
    // owed from this write (task_finish took it back), or a retry after that
    // turn's result cannot be written plans nothing and the task holds its
    // slot with no driver (S5).
    if (outcome.ok) this.runtimes.of(record.id).continueOwed = true;
    return outcome;
  }

  // ---------------------------------------------------------------------
  // Agent hooks
  // ---------------------------------------------------------------------

  /** A tool call finished on a task session: any call counts as progress (the no-progress pause is for none). */
  noteToolUse(key: string): void {
    // The turn's tally stands for a known task: the table, read whole, is
    // asked once per turn and not on every call.
    const id = taskIdFromSessionKey(key);
    if (!id || (!this.runtimes.peek(id)?.tally && !this.safeByKey(key))) return;
    this.tallyOf(id).tools += 1;
  }

  /** A cron job fired on a task key. Returns true when the task took it (CheckBacks.onCronFire). */
  onCronFire(key: string, prompt: string, depth = 0): boolean { return this.checkBacks.onCronFire(key, prompt, depth); }

  /**
   * An SDK-started turn (a background subagent reporting) ended on a task key.
   * Waiting on something external: queued with a "continue" owed. Active with
   * no driver: gets one. Waiting on the owner, or finished: nothing changes.
   */
  onBackgroundReport(key: string): void {
    if (!this.available()) return;
    const record = this.safeByKey(key);
    if (!record) return;
    // What it said (task_reply, task_ask) was a round like any other: with
    // mirror "turn", the owning session is woken to see it. A task_ask leaves
    // the task waiting on the owner, so no driver turn would do this later.
    this.mirror.mirrorAfterRound(record.id);
    if (TERMINAL_STATUSES.has(record.status)) return;
    const outcome = this.transition(record.id, "background_report", {
      reason: "a background task reported back",
      // Only when it was queued by this event (the status is judged under the lock).
      patch: (r) => {
        const last = r.transitions.at(-1);
        if (r.status === "queued" && last?.event === "background_report" && last.at === r.lastActivityAt) {
          appendInput(r, formatTomoEvent("subsession-continue", "A background task of yours reported back. Continue with the task: finish it, or schedule a check-back if you still have to wait."), HARNESS);
        }
      },
    });
    if (!outcome.ok) return;
    if (outcome.record.status === "queued") {
      this.schedule();
      return;
    }
    if (outcome.record.status === "active" && !this.runtimes.driving.has(record.id)) {
      this.runtimes.of(record.id).continueOwed = true;
      this.kick(record.id);
    }
  }

  /** A background turn on a task key failed: what it said before failing is still mirrored. */
  onBackgroundTurnFailed(key: string): void {
    const record = this.safeByKey(key);
    if (record) this.mirror.mirrorAfterRound(record.id);
  }

  /** The restart the task claimed was not launched: it is not the task's own any more. */
  onRestartClaimFailed(key: string): void {
    const record = this.safeByKey(key);
    if (!record?.restartRequested) return;
    try {
      this.store.update(record.id, (r) => { r.restartRequested = false; });
    } catch (err) {
      log.error({ err, key }, "Could not withdraw a sub-session's own restart request");
    }
  }

  /** The task itself asked for the daemon restart: remembered before the restart starts. */
  onRestartClaimed(key: string): void {
    const record = this.safeByKey(key);
    if (!record) return;
    try {
      this.store.update(record.id, (r) => { r.restartRequested = true; });
    } catch (err) {
      log.error({ err, key }, "Could not record a sub-session's own restart request");
    }
  }

  // ---------------------------------------------------------------------
  // Lifecycle of the service
  // ---------------------------------------------------------------------

  /**
   * Startup, step 1, before any channel ingests: read the table, run recovery
   * (synchronous, idempotent), reconcile and the sweep. Nothing is scheduled
   * or told before start(); `available()` stays false until this returns.
   */
  recoverAtStartup(): void {
    if (this.recovered || this.broken || !this.deps.config().enabled) return;
    let startState: ReturnType<SubsessionStore["state"]>;
    try {
      startState = this.upkeep.readAtStart();
    } catch (err) {
      this.broken = true;
      log.error({ err, path: this.store.path }, "Sub-session table unreadable; sub-sessions are off until it is repaired. Nothing was unlinked or cancelled.");
      // A damaged database has its own notice (the agent's, which says
      // sub-sessions are off too): one message, not two.
      if (!((err as { cause?: unknown }).cause instanceof DbDamagedError)) this.notices.noticeOwner(ownerT("subsessions")("tableUnreadable"));
      return;
    }
    try {
      this.upkeep.recover();
    } catch (err) {
      // Half a recovery must not be scheduled on: what is left is done by the
      // next start (recovery is idempotent).
      this.broken = true;
      log.error({ err }, "Sub-session restart recovery could not finish; sub-sessions are off until the next start");
      this.notices.noticeOwner(ownerT("subsessions")("recoveryFailed"));
      return;
    }
    this.safely(() => this.upkeep.reconcile(startState), "reconcile");
    this.safely(() => this.upkeep.sweep(), "sweep");
    this.recovered = true;
  }

  /**
   * Startup, step 2, after the inbox replay: send what recovery had to say,
   * open dispatch with one schedule(), and start every task already owed a turn.
   */
  start(): void {
    if (this.started || !this.deps.config().enabled) return;
    this.started = true;
    this.recoverAtStartup();
    this.live = true;
    const deferred = this.deferred;
    this.deferred = [];
    for (const effect of deferred) this.safely(effect, "deferred notice");
    if (!this.recovered) return;
    this.safely(() => this.origins.retry(), "tell origins of ends");
    this.open = true;
    const owed = [...this.startsOwed];
    this.startsOwed.clear();
    for (const [id, reason] of owed) this.safely(() => { this.startTask(id, reason); }, "owed start");
    this.schedule();
    this.safely(() => {
      for (const task of this.store.list()) {
        if (task.status !== "queued" && !TERMINAL_STATUSES.has(task.status) && this.plan(task)) this.kick(task.id);
      }
    }, "resume owed turns");
    // Usage pauses made before the restart still go on at their window's reset.
    this.safely(() => { for (const task of this.store.list()) this.gate.armQuotaResume(task); }, "arm usage-reset resumes");
    this.sweepTimer = setInterval(() => this.safely(() => this.upkeep.sweep(), "sweep"), SWEEP_INTERVAL_MS);
    this.sweepTimer.unref?.();
    this.externalWaitTimer = setInterval(() => {
      if (!this.open || this.deps.isStopping()) return;
      this.safely(() => this.checkBacks.checkExternalWaits("while Tomo was running"), "check-back recheck");
      this.safely(() => this.schedule(), "schedule after the check-back recheck");
      // A usage pause whose timer was never set (the table could not be read at start) gets it here.
      this.safely(() => { for (const task of this.store.list()) if (!this.gate.quotaResumeTimers.has(task.id)) this.gate.armQuotaResume(task); }, "arm usage-reset resumes");
      // A task the idle timer found busy, and still idle since, is looked at here too.
      this.safely(() => this.checkIdleTasks(), "idle reminder check");
    }, EXTERNAL_WAIT_CHECK_MS);
    this.externalWaitTimer.unref?.();
    this.safely(() => this.checkIdleTasks(), "idle reminder check");
  }

  /** Run an outward effect now, or once start() has the channels up. */
  private outward(effect: () => void): void {
    if (this.live) effect();
    else this.deferred.push(effect);
  }

  stop(): void {
    this.open = false;
    this.startsOwed.clear();
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;
    if (this.externalWaitTimer) clearInterval(this.externalWaitTimer);
    this.externalWaitTimer = undefined;
    this.idleReminder.stop();
    this.compaction.compactRequested.clear();
    this.reports.stop();
    this.runtimes.clearSettleTimers();
    this.gate.stop();
    this.checkBacks.stop();
    if (this.registryRecheckTimer) clearTimeout(this.registryRecheckTimer);
    this.registryRecheckTimer = undefined;
    this.registryHeld.clear();
    this.speech.notifyWakes.stop();
  }

  // ---------------------------------------------------------------------
  // Scheduler and driver
  // ---------------------------------------------------------------------

  /** The one place autonomous work gets a slot (queued → active below maxRunning). Owner input never waits here. */
  schedule(): void {
    if (!this.open || !this.available() || this.deps.isStopping()) return;
    let tasks: SubsessionRecord[];
    try {
      tasks = this.store.list();
    } catch (err) {
      // Looked at again shortly: a queued task holding the owner's message
      // must not wait for some later event to come along.
      log.error({ err }, "Sub-session scheduler could not read the task table; trying again shortly");
      this.armRegistryRecheck();
      return;
    }
    const busy = this.busyTasks(tasks);
    let active = busy.length;
    const queued = tasks.filter((t) => t.status === "queued")
      .sort((a, b) => Number(b.resumeNeeded) - Number(a.resumeNeeded) || a.createdAt - b.createdAt);
    const max = this.deps.config().maxRunning;
    // A queued task holding the owner's own words never waits for a slot; read
    // from the table, so a failed or cut-off start is retried here. Not words a
    // pause kept: the owning session's release takes a slot.
    for (const task of queued) {
      if (!hasNewOwnerInput(task)) continue;
      try {
        if (this.startTask(task.id, "the owner wrote to it")) { active += 1; busy.push(task); }
      } catch (err) {
        log.error({ err, id: task.id }, "Could not start a queued sub-session for the owner's message; trying again shortly");
        this.armRegistryRecheck();
      }
    }
    for (const task of queued) {
      if (active >= max) break;
      // Passed over, not waited behind: the tasks of other conversations after it still start.
      if (this.projectFull(task, busy)) continue;
      // A start that cannot be written must not escape: schedule() runs in a
      // driver's finally, where a throw would be an unhandled rejection and
      // the queued task would wait for some later event. Looked at again shortly.
      try {
        if (this.startQueued(task.id, "a slot is free", false)) { active += 1; busy.push(task); }
      } catch (err) {
        log.error({ err, id: task.id }, "Could not start a queued sub-session; trying again shortly");
        this.armRegistryRecheck();
      }
    }
    // A finished task holding a note from its owning session waited for a
    // slot in kick(); it gets one after the queued tasks. kick() asks again
    // itself (waitsForSlot), its project's limit included.
    for (const task of tasks) {
      if (active >= max) break;
      if (task.status !== "finished" || this.runtimes.driving.has(task.id) || !this.plan(task)) continue;
      this.kick(task.id);
      if (this.runtimes.driving.has(task.id)) active += 1;
    }
  }

  /** queued → active and run, past the slot cap (`/s <id> start`, the owner's word). */
  startTask(id: string, reason: string): boolean {
    return this.startQueued(id, reason, true, true);
  }

  /**
   * `owed`: a start that does not wait for a slot (the owner's, or owed from
   * before dispatch opened). Held by mayRun, it is made past the cap when the
   * hold ends.
   */
  private startQueued(id: string, reason: string, owed: boolean, byOwner = false): boolean {
    if (!this.open) {
      // Before start(): owed, and made the moment dispatch opens.
      if (!this.recovered || this.deps.isStopping()) return false;
      this.startsOwed.set(id, reason);
      return true;
    }
    let record: SubsessionRecord | undefined;
    try {
      record = this.store.get(id);
    } catch (err) {
      // Unreadable just now: nothing else may come along to start it (an
      // owner's message to a queued task waits on exactly this), so look again.
      log.warn({ err, id }, "Could not read a queued sub-session to start it; trying again shortly");
      this.armRegistryRecheck();
      return false;
    }
    if (!record || record.status !== "queued") return false;
    const may = this.mayRun(record);
    if (may !== "run") {
      if (may === "held" && owed) this.startsOwed.set(id, reason);
      return false;
    }
    this.startsOwed.delete(id);
    const now = this.now();
    const outcome = this.transition(id, "start", {
      reason,
      expectFrom: ["queued"],
      // The owner's word: the wall-clock cap counts from here again.
      ...(byOwner ? { patch: (r: SubsessionRecord) => { r.activeAtOwnerInputMs = activeTotalMs(r, now); } } : {}),
    });
    if (!outcome.ok) return false;
    if (byOwner) this.gate.ownerStarted.add(id);
    this.kick(id);
    return true;
  }

  /**
   * May the task run a turn now, on its own history? Every dispatch asks.
   * Registry unreadable: held (the link is unknown, a turn would start fresh).
   * Readable but no link for a task that completed a turn: failed, since
   * starting over could repeat what it did.
   */
  private mayRun(record: SubsessionRecord): "run" | "held" | "failed" {
    // An agent CLI task runs outside Tomo's hooks: only while its scope may
    // start one. A group taken off `groupFullAccess` since loses its tasks.
    if (record.backend === "acp" && !isDmSessionKey(record.parentKey) && !this.deps.ownerEquivalentScope?.(record.parentKey)) {
      const failed = this.transition(record.id, "fail", { reason: ACP_SCOPE_CAUSE.reason });
      if (failed.ok) this.notices.reportFailure(failed.record, ownerT("subsessions")("failedAcpScope", { id: record.id, title: record.title }), ACP_SCOPE_CAUSE);
      return "failed";
    }
    const backend = this.backendFor(record);
    if (backend.hasLiveSession?.(record) === true) return "run";
    if (!this.deps.registryReadable()) {
      log.error({ id: record.id }, "Session registry unreadable; holding a sub-session turn rather than start it without its history");
      if (!this.registryHoldTold) {
        this.registryHoldTold = true;
        this.notices.noticeOwner(ownerT("subsessions")("registryHold"));
      }
      this.registryHeld.add(record.id);
      this.armRegistryRecheck();
      return "held";
    }
    if (record.startDelivered && !backend.hasSession(record)) {
      const why = this.notices.noConversation(record, "its conversation could not be found");
      const failed = this.transition(record.id, "fail", { reason: why.reason });
      if (failed.ok) this.notices.reportFailure(failed.record, why.notice, NO_SESSION_CAUSE);
      return "failed";
    }
    return "run";
  }

  /** A turn of this task is held until the session registry can be read again. */
  isHeld(id: string): boolean {
    return this.registryHeld.has(id);
  }

  private armRegistryRecheck(): void {
    if (this.registryRecheckTimer || this.deps.isStopping()) return;
    this.registryRecheckTimer = setTimeout(() => {
      this.registryRecheckTimer = undefined;
      if (this.deps.isStopping()) return;
      if (this.deps.registryReadable()) this.registryHoldTold = false;
      // Every held task is asked again (mayRun holds it afresh if it must).
      this.registryHeld.clear();
      const owed = [...this.startsOwed];
      // Every owed start is the owner's (/s start): it keeps its pass past the gate.
      for (const [id, reason] of owed) this.safely(() => { this.startTask(id, reason); }, "owed start");
      this.schedule();
      this.safely(() => {
        for (const task of this.store.list()) {
          if (task.status !== "queued" && !TERMINAL_STATUSES.has(task.status) && this.plan(task)) this.kick(task.id);
        }
      }, "resume held turns");
    }, REGISTRY_RECHECK_MS);
    this.registryRecheckTimer.unref?.();
  }

  /** Run the task's driver unless one is running. */
  private kick(id: string): void {
    // Closed until start(): start() kicks every task with a turn owed.
    if (!this.open || this.runtimes.driving.has(id) || this.runtimes.peek(id)?.settleTimer !== undefined || this.registryHeld.has(id) || this.deps.isStopping()) return;
    if (this.waitsForSlot(id)) {
      this.logSlotWait(id);
      return;
    }
    this.runtimes.of(id).driving = true;
    let threw = false;
    void this.drive(id)
      .catch((err) => {
        threw = true;
        log.error({ err, id }, "Sub-session driver failed; trying it again later");
      })
      .finally(() => {
        this.runtimes.clear(id, "driving");
        // A compact asked for that this driver never ran (the task moved on
        // first) is not owed any more: the next idle stretch asks again. Not
        // when a retry is owed (its result could not be written): that runs it.
        if (!threw && this.runtimes.peek(id)?.settleTimer === undefined) this.compaction.dropCompactRequest(id);
        // A driver that threw leaves its turn owed. Asked again by the retry
        // timer, never at once: a failure that persists (a table that reads
        // but will not write) would otherwise re-run it in a loop, before
        // anything else (a timer, I/O, any channel) gets to run.
        if (threw) this.retryAfterSettleFailure(id);
        else {
          // Input that arrived while the last turn was ending.
          const record = this.safeGet(id);
          if (record && record.status !== "queued" && !TERMINAL_STATUSES.has(record.status) && this.plan(record)) this.kick(id);
        }
        this.schedule();
        // A turn ended: its idle stretch starts now.
        this.safely(() => this.idleReminder.arm(), "arm the idle reminder");
      });
  }

  /**
   * Tasks using a slot: every active one, and a finished or waiting one whose
   * driver runs (a task_ask moves it to waiting mid-turn; the turn keeps the slot).
   */
  private busyTasks(tasks: readonly SubsessionRecord[]): SubsessionRecord[] {
    return tasks.filter((t) => t.status === "active" || ((t.status === "finished" || t.status === "waiting") && this.runtimes.driving.has(t.id)));
  }

  /**
   * A project's tasks working on their own at once are limited apart from
   * maxRunning, so one project cannot take every slot. The tasks of `record`'s
   * project in `busy` (the busy tasks other than itself) when they fill that
   * limit; undefined otherwise, and for a task of any other conversation.
   */
  private projectFull(record: SubsessionRecord, busy: readonly SubsessionRecord[]): SubsessionRecord[] | undefined {
    if (!this.deps.projectOf?.(record.parentKey)) return undefined;
    const own = busy.filter((t) => t.parentKey === record.parentKey);
    return own.length >= this.deps.config().maxRunningPerProject ? own : undefined;
  }

  private logSlotWait(id: string): void {
    this.safely(() => {
      const holders = this.busyTasks(this.store.list()).map((t) => t.id).filter((other) => other !== id);
      this.slotWaits.waiting(id, holders, this.store.get(id)?.pendingInput.length ?? 0);
    }, "log a wait for a slot");
  }

  /** The task's unread messages and what they wait for; undefined when none or ended. Display only; never throws. */
  unread(id: string): UnreadMessages | undefined {
    try {
      const record = this.store.get(id);
      if (!record || TERMINAL_STATUSES.has(record.status)) return undefined;
      const messages = unreadMessages(record, this.runtimes.inflight.get(id)?.through ?? 0, this.runtimes.unsavedSeen.get(id) ?? 0);
      return messages.length > 0 ? { messages, wait: this.inputWait(record) } : undefined;
    } catch (err) {
      log.warn({ err, id }, "Could not tell what a sub-session has not read");
      return undefined;
    }
  }

  private inputWait(record: SubsessionRecord): InputWait {
    const id = record.id;
    if (record.status === "waiting" && record.waitingOn === "owner") return { on: waitsForOwnerWord(record) ? "owner" : "release" };
    const turn = this.runtimes.inflight.get(id);
    const through = turn?.through ?? 0;
    // Finished, and all of it held: its turns with them failed or were
    // stopped, and any newer message brings them back (plan). At a spend cap
    // only the owner's word does.
    if (record.status === "finished" && lastInputSeq(record) <= Math.max(record.heldThrough ?? 0, through)) {
      return { on: record.remote?.budgetPaused || record.remote?.budgetToldAt !== undefined ? "owner" : "message" };
    }
    // An interrupted turn's inputs go out again with the new one: the owner's
    // words among them still get it past the cap.
    const ahead = this.slotHoldersAhead(record, turn?.interrupted ? 0 : through);
    const holders = ahead ? { holders: ahead } : {};
    if (turn?.interruptible) {
      // Joining the turn that holds a slot already needs none.
      if (this.takesMidTurnInput(id)) return { on: "turn", running: "joins" };
      return { on: "turn", ...holders, ...(turn.interrupted ? {} : { running: "next" as const }) };
    }
    if (turn || (this.runtimes.driving.has(id) && this.compaction.compactRequested.has(id))) return { on: "compact", ...holders };
    if (this.registryHeld.has(id) || this.runtimes.peek(id)?.settleTimer !== undefined) return { on: "retry", ...holders };
    return ahead ? { on: "slot", holders: ahead } : { on: "turn" };
  }

  /** Who holds the slots when the turn bringing input past `through` needs one (`waitsForSlot`'s rule). */
  private slotHoldersAhead(record: SubsessionRecord, through: number): SlotHolders | undefined {
    if (record.status !== "queued" && record.status !== "finished") return undefined;
    const from = Math.max(record.heldThrough ?? 0, through);
    if (record.pendingInput.some((i) => i.seq > from && isOwnerInput(i))) return undefined;
    const busy = this.busyTasks(this.store.list()).filter((t) => t.id !== record.id);
    const own = busy.filter((t) => t.parentKey === record.parentKey);
    if (busy.length >= this.deps.config().maxRunning) return { ids: own.map((t) => t.id), others: busy.length - own.length };
    return this.projectFull(record, busy) ? { ids: own.map((t) => t.id), others: 0, project: true } : undefined;
  }

  /**
   * A finished task's turn without new words of the owner's is autonomous: it
   * runs only with a slot free. Asked by kick() and by drive() before each
   * further turn (`self`: its own slot not counted). Judged on pending input,
   * not the planned turn; owner input at or below heldThrough is not new.
   * Unreadable: not held (the driver stops on its own).
   */
  private waitsForSlot(id: string, self = false): boolean {
    try {
      const record = this.store.get(id);
      if (record?.status !== "finished" || !this.plan(record)) return false;
      // A compact the owning session asked for (task_compact) is short, and
      // only worth it while the cache is warm: it does not wait for a slot.
      if (this.compaction.compactRequested.has(id) && record.pendingInput.every((i) => i.seq <= (record.heldThrough ?? 0))) return false;
      const held = record.heldThrough ?? 0;
      if (record.pendingInput.some((i) => i.seq > held && isOwnerInput(i))) return false;
      const busy = this.busyTasks(this.store.list()).filter((t) => !self || t.id !== id);
      return busy.length >= this.deps.config().maxRunning || this.projectFull(record, busy) !== undefined;
    } catch {
      return false;
    }
  }

  private async drive(id: string): Promise<void> {
    for (;;) {
      if (this.deps.isStopping()) return;
      // The quota gate below decides on the newest usage reading: make it a
      // current one first (a no-op while it is, bounded when it is not).
      if (this.deps.freshenQuota) {
        try { await this.deps.freshenQuota(); } catch (err) { log.warn({ err }, "Quota reading refresh failed; the gate decides on what it has"); }
        if (this.deps.isStopping()) return;
      }
      let record = this.safeGet(id);
      // A cloud task whose last send was never confirmed: its session's
      // history says whether it landed, before the turn is planned on it.
      if (record?.remote?.pendingSend && record.backend === "managed") {
        try {
          await this.backendFor(record).prepare?.(record);
        } catch (err) {
          log.warn({ err, id }, "Could not settle a cloud task's unconfirmed send; trying again later");
          this.retryAfterSettleFailure(id);
          return;
        }
        record = this.safeGet(id);
      }
      if (!record || record.status === "queued" || TERMINAL_STATUSES.has(record.status)) return;
      let turn = this.plan(record);
      if (!turn) return;
      // A note that came in during the last turn waits for a slot like any other.
      if (this.waitsForSlot(id, true)) {
        this.logSlotWait(id);
        return;
      }
      if (this.mayRun(record) !== "run") return;
      // A turn the task gives itself (a continue, a check-back, its start)
      // first passes the wall-clock cap and the quota gate.
      let gate: "run" | "paused" | "again";
      try {
        gate = this.gate.gateOwnTurn(record, turn.kind === "compact");
      } catch (err) {
        // The pause could not be written: no turn now (it would run past the
        // gate), and none at once (that would spin); the retry timer asks again.
        log.error({ err, id }, "Could not pause a sub-session at its cap or quota gate; trying again later");
        this.retryAfterSettleFailure(id);
        return;
      }
      if (gate === "paused") return;
      if (gate === "again") continue;
      // Nothing is written before the turn, and nothing it owes is forgotten
      // before it: its inputs, and a "continue" owed, leave with the write
      // that records its result (a retry after a failed write finds them).
      this.runtimes.clear(id, "tally");
      if (turn.kind !== "compact") this.slotWaits.started(id, record.pendingInput.length);
      // A compact asked for while it was idle: not if it got busy since (its
      // own background work, a turn from elsewhere) while this driver waited.
      // A compactPending of its own then waits for a turn the task has anyway.
      if (turn.kind === "compact" && this.compaction.compactRequested.has(id)) {
        const backend = this.backendFor(record);
        if (backend.hasTurnInFlight?.(record) === true || backend.hasBackgroundWork?.(record) === true) {
          log.info({ id }, "Sub-session got busy before its requested compact ran; not compacting it");
          this.compaction.dropCompactRequest(id);
          continue;
        }
      }
      // The task runs again: an unread idle reminder about it no longer holds.
      if (turn.kind !== "compact") this.speech.withdrawMessageNote(record.parentKey, (n) => parseIdleNoteName(messageNoteNameOf(n))?.id === id);
      // While the turn runs, a heartbeat: a crash banks active time up to
      // here. (Not a dispatch marker: restart recovery reads only the time.)
      const heartbeat = setInterval(() => this.safely(() => this.store.update(id, (r) => {
        if (r.status === "active") r.activeSeenAt = this.now();
      }), "active heartbeat"), ACTIVE_HEARTBEAT_MS);
      heartbeat.unref?.();
      const serial = ++this.turnSerial;
      const inFlight: TurnInFlight = {
        serial,
        through: turn.throughSeq,
        retry: turn.retry === true,
        interruptible: turn.kind !== "compact",
        interrupted: false,
        ...(record.status === "finished" ? { startedFinished: true } : {}),
        notesUsed: new Set(),
        panelRepeatsUsed: new Set(),
      };
      this.runtimes.of(id).inflight = inFlight;
      let outcome: TaskTurnOutcome;
      try {
        outcome = await this.backendFor(record).runTurn(record, {
          prompt: turn.prompt,
          bare: turn.kind === "compact",
          start: turn.start,
          throughSeq: turn.throughSeq,
          ...(turn.resumeOnly ? { resumeOnly: true } : {}),
          // Only what the owner said since the task stopped at its spend cap may raise it, once each.
          ownerApproved: turn.approvalSeq !== undefined,
          ...(turn.approvalSeq !== undefined ? { approvalSeq: turn.approvalSeq } : {}),
        });
        // Stopped by an interrupt, not by the owner: it ends for the input that interrupted it.
        if (outcome.stopped && inFlight.interrupted) outcome = { ...outcome, stopped: false, interrupted: true };
        // What joined it mid-turn is this turn's too, from here to its
        // result; closed in the same step, so a hook firing while the result
        // is still being settled cannot take input this snapshot leaves out.
        inFlight.closed = true;
        turn = carried(turn, inFlight);
        if (turn.kind !== "compact") {
          if (outcome.ok) this.runtimes.clear(id, "lastTurnFailed");
          else this.runtimes.of(id).lastTurnFailed = true;
        }
        if (record.projectTask && isSpaceSessionKey(record.parentKey) && turn.kind !== "compact") {
          if (outcome.ok && !outcome.interrupted && !outcome.shutdown && !outcome.stopped) {
            await this.projectTaskReply(record, outcome.response?.trim());
          }
        } else if (!outcome.shutdown) outcome = await this.answerUnanswered(id, turn, outcome);
      } finally {
        clearInterval(heartbeat);
        this.runtimes.clear(id, "inflight");
        // Refused turns count only in a row: a turn with no refusal ends the
        // streak. Not a compact turn: it is not the task choosing to go on,
        // and an owed compactPending runs one before the next turn.
        if (turn.kind !== "compact" && this.finishing.finishRefusals.get(id)?.turn !== serial) this.finishing.finishRefusals.delete(id);
      }
      if (outcome.budget?.unsent) {
        // Nothing this turn carried reached the session: its inputs stay on
        // the record (no result is written), held for the owner's next word.
        this.pauseAtBudget(id, outcome.budget);
        return;
      }
      const goOn = this.afterTurn(id, turn, outcome);
      if (outcome.budget) {
        this.pauseAtBudget(id, outcome.budget);
        return;
      }
      if (!goOn) return;
    }
  }

  /**
   * A cloud task at its spend cap stops and tells the owner; only their next
   * word raises the cap, and what it holds goes out then. `budgetToldAt` is
   * written once the notice went out, so after a crash their word stops it and
   * tells them again. A queued or externally waiting task meets the cap next turn.
   */
  private pauseAtBudget(id: string, budget: { spentCents: number; capCents: number }): void {
    const record = this.safeGet(id);
    if (!record) return;
    const usd = (cents: number) => (cents / 100).toFixed(2);
    const step = this.deps.managedLimits?.()?.budgetCents ?? budget.capCents;
    const reason = `its cloud spend reached its cap ($${usd(budget.spentCents)} of $${usd(budget.capCents)})`;
    const notice = ownerT("subsessions")("budgetCap", { id, title: record.title, spent: usd(budget.spentCents), cap: usd(budget.capCents), step: usd(step) });
    const told = () => this.safely(() => this.store.update(id, (r) => {
      // Only for this stop: no raise was made, or tried, since (a notice that took long to send).
      if (r.remote && r.remote.raisedFor === record.remote?.raisedFor) r.remote.budgetToldAt = this.now();
    }), "record a spend cap notice");
    if (record.status === "finished" || (record.status === "waiting" && record.waitingOn === "owner")) {
      // Finished (it was answering a message): it stays finished. Waiting for
      // the owner already: on a question, which stays; or at another limit
      // the owning session could lift, where the cap is now what holds it.
      const updated = this.store.update(id, (r) => {
        r.heldThrough = Math.max(r.heldThrough ?? 0, lastInputSeq(r));
        if (r.status === "waiting" && r.pausedBy && MAIN_RELEASABLE_PAUSES.has(r.pausedBy.kind)) r.pausedBy = { kind: "budget" };
      });
      if (updated) this.notices.tellScope(updated, notice, { kind: "budget", reason, ...(updated.status === "finished" ? { finished: true } : {}) }, told);
      return;
    }
    if (record.status !== "active") return;
    log.info({ id, ...budget }, "Cloud task at its spend cap; pausing for the owner");
    this.pause(record, { kind: "budget", reason }, notice, undefined, told);
  }

  /** Plain task replies go through the same unread-input guards as a tool-driven wait or finish. */
  private async projectTaskReply(record: SubsessionRecord, text?: string): Promise<void> {
    if (!text) return;
    const row = this.store.get(record.id);
    if (!row?.projectTask || row.parentKey !== record.parentKey || TERMINAL_STATUSES.has(row.status)) return;
    const key = row.sessionKey;
    const marker = /^\[(needs_you|ready|progress)\]\s*/i.exec(text);
    const activity = marker?.[1]?.toLowerCase();
    if (marker) text = text.slice(marker[0].length).trim() || text;
    // Only what the task itself marks as progress may wait for the owner's return.
    const news = activity === "progress" ? "notify" : "update";
    if (row.status === "finished" && !this.reopen(key).ok) {
      await this.reply(key, text, news);
      return;
    }
    if (activity === "needs_you") {
      await this.ask(key, text);
    } else if (activity === "progress" || (!activity && ((this.deps.cronJobCount(key) ?? 0) > 0 || this.backendFor(row).hasBackgroundWork?.(row)))) {
      await this.notify(key, text, news);
    } else {
      this.finish(key, text, activity === "ready" ? text : undefined);
    }
  }

  /**
   * The owner wrote and the task answered nothing through its tools: its text
   * goes out once before the result is written. A failed send keeps the input
   * on the record (possibly seen), counted in the fail streak.
   */
  private async answerUnanswered(id: string, turn: PlannedTurn, outcome: TaskTurnOutcome): Promise<TaskTurnOutcome> {
    const text = outcome.response?.trim();
    if (!outcome.ok || !turn.fromOwner || this.runtimes.tally.get(id)?.spoke === true) return outcome;
    if (!text) {
      if (!turn.ownerMessage) return outcome;
      // It said nothing at all: the owner's message is unanswered, and stays
      // like one whose answer could not be sent (the fail streak bounds it).
      log.warn({ id }, "Sub-session gave no answer to the owner's message; it stays for the next turn");
      return { ...outcome, answerUndelivered: true };
    }
    const key = this.safeGet(id)?.sessionKey;
    if (!key) return outcome;
    let sent: { ok: boolean; error?: string };
    try {
      sent = this.speech.speak(key, "fallback", truncate(text, FALLBACK_MAX));
    } catch (err) {
      sent = { ok: false, error: errorMessage(err) };
    }
    if (sent.ok) return outcome;
    log.warn({ id, error: sent.error }, "Sub-session fallback answer failed; the owner's message stays for the next turn");
    return { ...outcome, answerUndelivered: true };
  }

  private plan(record: SubsessionRecord): PlannedTurn | undefined {
    const { id } = record;
    return planNextTurn(record, {
      now: new Date(),
      compactRequested: this.compaction.compactRequested.has(id) && this.traitsOf(record).harnessCompact,
      autoCompactsSeen: this.compaction.autoCompacts.get(id),
      continueOwed: this.runtimes.peek(id)?.continueOwed === true,
      unsavedSeen: this.runtimes.unsavedSeen.get(id),
      lostAnswer: this.runtimes.peek(id)?.answerLost,
      lastTurnFailed: this.runtimes.peek(id)?.lastTurnFailed === true,
      project: this.projectTitleOf(record),
    });
  }

  /** Record a turn's result: its inputs leave the record in this one write. False when the driver must stop. */
  private afterTurn(id: string, turn: PlannedTurn, outcome: TaskTurnOutcome): boolean {
    if (outcome.shutdown) {
      // Never an outcome. Its inputs are still on the record; the next
      // start's recovery marks them as possibly seen.
      return false;
    }
    const tally = this.runtimes.tally.get(id);
    const progressed = turnProgress(turn, tally);
    if (tally) {
      tally.tools = 0;
      tally.progressChanged = false;
      tally.spoke = false;
    }

    this.mirror.mirrorAfterRound(id);

    if (turn.kind === "compact") {
      // Left until its result is written: a write that fails runs it again, like compactPending.
      const asked = this.compaction.compactRequested.get(id);
      try {
        this.store.update(id, (r) => {
          r.compactPending = false;
          if (outcome.ok) r.postCompactReminder = true;
          const usage = this.backendFor(r).contextUsage(r);
          const entry = compactResult(this.now(), outcome.ok, r.lastContextTokens, usage, asked);
          r.compactions = [...(r.compactions ?? []), entry].slice(-COMPACTIONS_KEEP);
          if (outcome.ok) {
            if (entry.after !== undefined) r.lastContextTokens = entry.after;
            else delete r.lastContextTokens;
          }
        });
        this.compaction.compactRequested.delete(id);
      } catch (err) {
        log.error({ err, id }, "Could not record a sub-session compact; trying again later");
        this.retryAfterSettleFailure(id);
        return false;
      }
      return true;
    }

    let record: SubsessionRecord | undefined;
    const failedTexts = [...(this.runtimes.tally.get(id)?.undelivered ?? [])];
    const compactsNow = this.compaction.autoCompacts.get(id);
    const result = turnResult(turn, outcome, failedTexts, compactsNow);
    const { lost, keep, reminderAnswered } = result;
    this.runtimes.clear(id, "tally");
    let held: string[] = [];
    try {
      record = this.store.update(id, (r) => {
        if (r.status === "active") r.activeSeenAt = this.now();
        // Its idle stretch (subsessions.idleCompact) starts again from here,
        // on the context this turn read (an estimate is not known).
        r.lastTurnAt = this.now();
        const reading = this.backendFor(r).contextUsage(r);
        if (reading && !reading.estimated) r.lastContextTokens = reading.used;
        else delete r.lastContextTokens;
        // The window outlives a turn whose reading failed: the model did not change.
        if (reading?.max !== undefined && reading.max > 0) r.lastContextMax = reading.max;
        const settlement = settleTurn(r, result, r.lastTurnAt);
        Object.assign(r, settlement.changes);
        held = settlement.held;
      });
    } catch (err) {
      // Nothing was consumed: the inputs go out again, said to be possibly
      // seen (this turn may have acted on them), after a pause so a disk that
      // keeps failing does not spin the task. A "continue" owed is still owed.
      log.error({ err, id }, "Could not record a sub-session turn's result; its inputs stay and go out again");
      if (turn.throughSeq > 0) this.runtimes.of(id).unsavedSeen = Math.max(this.runtimes.unsavedSeen.get(id) ?? 0, turn.throughSeq);
      // Run again with nothing to mark it (a start, a continue): still a retry.
      this.runtimes.of(id).lastTurnFailed = true;
      if (lost) this.runtimes.of(id).answerLost = failedTexts;
      this.retryAfterSettleFailure(id);
      return false;
    }
    this.runtimes.clear(id, "unsavedSeen");
    // Its reminder reached the end of a turn, and no newer compaction came.
    if (reminderAnswered) this.compaction.autoCompacts.delete(id);
    if (lost && held.length === 0) this.runtimes.of(id).answerLost = failedTexts;
    else if (!keep || held.length > 0) this.runtimes.clear(id, "answerLost");
    if (!record || record.status !== "active") {
      this.runtimes.continueOwed.delete(id);
      if (record && held.length > 0) this.notices.handOverUnanswered(record, held);
      return true;
    }
    // Still active, so it owes a continue until a transition out of active is
    // written. Marked before anything below writes: a pause, a wait or the
    // progress count that throws leaves the task with a turn owed, never
    // active with no driver and nothing planned.
    this.runtimes.of(id).continueOwed = true;
    try {
      this.afterActiveTurn(record, result, progressed);
    } catch (err) {
      log.error({ err, id }, "Could not record what follows a sub-session turn; it stays active and continues");
    }
    return true;
  }

  /** The rest of a completed active turn's result: a pause, a wait, or nothing (it continues). */
  private afterActiveTurn(record: SubsessionRecord, result: TurnResult, progressed: boolean | undefined): void {
    const id = record.id;
    // Input that arrived during the turn (a relay, a check-back) was not
    // part of what was stopped or failed: it gets its turn first.
    const carried = result.turn.throughSeq;
    const newInput = (why: string) => (r: SubsessionRecord) => (r.pendingInput.some((i) => i.seq > carried) ? why : undefined);
    if (result.keep) {
      if (result.outcome.stopped) {
        this.pause(record, { kind: "stopped_by_owner", reason: "stopped by the owner" }, ownerT("subsessions")("stopped", { id: record.id, title: record.title }),
          newInput("new input arrived during the stopped turn"));
      } else if (record.failStreak >= MAX_FAIL_STREAK) {
        // A failed turn's own inputs are still pending, and stay for the wake.
        // After a refusal, input that arrived during the turn gets no turn
        // first: it would go out on the same conversation and be refused
        // with it. It is held with the pause, like the rest.
        const refused = record.lastFailure?.refused === true;
        const reason = refused ? "the model refused its turn, so it was not tried again" : "its turns keep failing";
        this.pause(record, { kind: "turns_failing", reason, failure: true }, ownerT("subsessions")("failing", { id: record.id, title: record.title }),
          refused ? undefined : newInput("new input arrived during the failed turn"));
      }
      return;
    }
    // Input that arrived during the turn gets a turn before any wait: the
    // waits below are also guarded under the lock, for input that lands
    // between this read and the transition.
    if (record.pendingInput.length > 0) return;
    const jobs = this.deps.cronJobCount(record.sessionKey);
    // An unreadable cron store may still have a check-back. Polling it with
    // more turns could spin. Only waiting on background work resets progress.
    const checkBack = jobs === undefined || jobs > 0;
    const background = this.backendFor(record).hasBackgroundWork?.(record) === true;
    if (checkBack || background) {
      const waited = this.transition(id, "wait_external", {
        reason: jobs === undefined ? "waiting for its check-back (the cron store could not be read)"
          : checkBack ? "waiting for its scheduled check-back" : BACKGROUND_WAIT_REASON,
        expectFrom: ["active"],
        guard: hasPendingInput,
        patch: (r) => {
          if (background) r.waitingWithBackgroundWork = true;
          if (!checkBack) r.turnsWithoutProgress = 0;
        },
      });
      if (!waited.ok) return;
      this.runtimes.continueOwed.delete(id);
      if (jobs === undefined) this.checkBacks.armCronRecheck();
      this.schedule();
      return;
    }
    if (progressed !== undefined) {
      const updated = this.store.update(id, (r) => { r.turnsWithoutProgress = progressed ? 0 : r.turnsWithoutProgress + 1; });
      const streak = updated?.turnsWithoutProgress;
      if (streak !== undefined && streak >= MAX_TURNS_WITHOUT_PROGRESS) {
        this.pause(record, { kind: "no_progress", reason: `${streak} turns in a row without progress` }, ownerT("subsessions")("stuck", { id: record.id, title: record.title, turns: streak }), hasPendingInput);
      }
    }
  }

  /** The result could not be written: no turn for this task until a timer gives it one. */
  private retryAfterSettleFailure(id: string): void {
    if (this.runtimes.peek(id)?.settleTimer !== undefined || this.deps.isStopping()) return;
    const timer = setTimeout(() => {
      this.runtimes.clear(id, "settleTimer");
      this.kick(id);
    }, SETTLE_RETRY_MS);
    timer.unref?.();
    this.runtimes.of(id).settleTimer = timer;
  }

  /**
   * active → waiting(owner), saying why. `guard` (judged under the lock) may
   * refuse it; the owed continue leaves only with the write. Returns whether it paused.
   */
  private pause(
    record: SubsessionRecord,
    why: { kind: PauseKind; reason: string; failure?: boolean; resetsAt?: number },
    notice: OwnerText,
    guard?: (r: SubsessionRecord) => string | undefined,
    told?: () => void,
  ): boolean {
    const reason = why.reason;
    const outcome = this.transition(record.id, "stuck", {
      reason,
      expectFrom: ["active"],
      ...(guard ? { guard } : {}),
      // What it holds now waits for the owner's wake; restart recovery must
      // not take it for a turn cut short, so it marks none of it seen: input a
      // completed turn carried whose result could not be written (unsavedSeen,
      // in memory only) is marked here.
      patch: (r) => {
        r.heldThrough = lastInputSeq(r);
        r.seenThrough = Math.max(r.seenThrough, this.runtimes.unsavedSeen.get(record.id) ?? 0);
        r.pausedBy = { kind: why.kind, ...(why.resetsAt !== undefined ? { resetsAt: why.resetsAt } : {}) };
      },
    });
    if (outcome.ok) {
      this.runtimes.continueOwed.delete(record.id);
      this.gate.armQuotaResume(outcome.record);
      this.notices.tellScope(outcome.record, notice, {
        kind: why.kind, reason,
        ...(why.failure ? { failure: outcome.record.lastFailure ?? {} } : {}),
      }, told);
    }
    this.schedule();
    return outcome.ok;
  }

  // ---------------------------------------------------------------------
  // Mirror: the owning session sees the owner <-> task conversation
  // ---------------------------------------------------------------------

  /** What the owning session has not seen yet of its tasks' conversations with the owner (TaskMirror.mirrorNote). */
  mirrorNote(scope: string): MirrorNote | undefined { return this.mirror.mirrorNote(scope); }

  /** Does the scope have unseen words the owner wrote to one of its tasks (what a mirror turn is for)? */
  hasUnseenOwnerWords(scope: string): boolean { return this.mirror.hasUnseenOwnerWords(scope); }

  hasUnseenMirror(scope: string): boolean { return this.mirror.hasUnseenMirror(scope); }

  /** The turn that carried a mirror note completed: those lines are seen. */
  markMirrorSeen(upTo: Record<string, number>): void { this.mirror.markMirrorSeen(upTo); }

  /** May a mirror turn run now? Not while the quota window is at the quota pause. */
  mirrorTurnAllowed(): boolean { return this.mirror.mirrorTurnAllowed(); }

  // ---------------------------------------------------------------------
  // Transitions
  // ---------------------------------------------------------------------

  /** Every status change: the store's compare-and-set, then what follows it (see transitionThen). */
  private transition(id: string, event: SubsessionEvent, opts: TransitionOptions = {}): TransitionOutcome {
    const { outcome, after } = this.transitionThen(id, event, opts);
    after();
    return outcome;
  }

  /** The options kept with a question the task no longer waits on after `event` (agent/owner-questions.ts). */
  private settleOptions(record: SubsessionRecord, ask: NonNullable<SubsessionRecord["askViaMain"]>, event: SubsessionEvent): void {
    if (ask.at === record.askViaMain?.at) return;
    this.deps.questions?.taskWentOn(record.id, ask.at, event === "owner_message" ? "typed" : event === "note" ? "tomo_answered" : record.askViaMain ? "replaced" : "ended");
  }

  /** transition(), with its follow-up handed back as `after`, for a caller to run once its own transaction commits. */
  private transitionThen(id: string, event: SubsessionEvent, opts: TransitionOptions = {}): { outcome: TransitionOutcome; after: () => void } {
    // A question handed to the main session, which this transition may end.
    let ask: SubsessionRecord["askViaMain"];
    const userPatch = opts.patch;
    const outcome = this.store.transition(id, event, {
      ...opts,
      patch: (r) => { ask = r.askViaMain; userPatch?.(r); },
    });
    const after = (): void => {
      if (outcome.ok && TERMINAL_STATUSES.has(outcome.record.status)) this.slotWaits.forget(id);
      if (outcome.ok && outcome.changed) this.safely(() => this.origins.ended(outcome.record), "tell a task's origin it ended");
      // Out of its usage pause: the timer that would have let it go on goes too.
      if (outcome.ok && outcome.record.pausedBy?.kind !== "quota") this.gate.clearQuotaResume(id);
      if (outcome.ok && ask) this.settleOptions(outcome.record, ask, event);
      // Ended by anything but the note that answers it, or replaced by a new
      // question: it no longer stands.
      if (outcome.ok && ask && event === "note" && !outcome.record.askViaMain) {
        // Answered by the main session: an unread copy of the question must not
        // be put to the owner later.
        const answered = ask;
        if (answered.note) this.speech.withdrawMessageNote(outcome.record.parentKey, (n) => messageNoteNameOf(n) === answered.note);
      } else if (outcome.ok && ask && !sameQuestion(ask, outcome.record.askViaMain)) {
        this.speech.retractQuestion(outcome.record, ask, event === "owner_message" ? "the owner wrote to it directly"
          : outcome.record.askViaMain ? "it asked a new question" : `it is ${outcome.record.status} now`,
        event === "owner_message" && this.deps.questions?.pickForTask(id, ask.at) !== undefined);
      }
    };
    return { outcome, after };
  }

  // ---------------------------------------------------------------------
  // Idle reminder and task_compact (subsessions.idleCompact)
  // ---------------------------------------------------------------------

  /** Idle: a local task waiting or finished, with no driver, turn, background work, planned turn or held retry. */
  private isIdle(record: SubsessionRecord): boolean {
    if (!this.traitsOf(record).harnessCompact) return false;
    if (record.status !== "waiting" && record.status !== "finished") return false;
    if (this.runtimes.driving.has(record.id) || this.runtimes.peek(record.id)?.settleTimer !== undefined || this.registryHeld.has(record.id) || this.compaction.compactRequested.has(record.id)) return false;
    const backend = this.backendFor(record);
    if (backend.hasTurnInFlight?.(record) === true || backend.hasBackgroundWork?.(record) === true) return false;
    return this.plan(record) === undefined;
  }

  /** The idle reminder's one pass (IdleReminder.check). Public for tests; the five-minute recheck calls it too. */
  checkIdleTasks(): void {
    this.idleReminder.check();
  }

  /** When the idle reminder's timer fires next (ms epoch), if it is armed. */
  get nextIdleCheckAt(): number | undefined {
    return this.idleReminder.nextCheckAt;
  }

  /** The SDK compacted a task's conversation on its own (TaskCompaction.noteAutoCompaction). */
  noteAutoCompaction(sessionKey: string, sizes: { before?: number; after?: number }): void { this.compaction.noteAutoCompaction(sessionKey, sizes); }

  /** A shell call of the task, or of one of its subagents, opened these (pull-request-refs.ts); `at`: when it started. */
  noteOpenedPullRequests(sessionKey: string, refs: readonly OpenedPullRequest[], at: number): void {
    const id = taskIdFromSessionKey(sessionKey);
    if (!id || refs.length === 0) return;
    try {
      this.store.update(id, (r) => addOpenedPullRequests(r, refs, at));
    } catch (err) {
      log.warn({ err, id }, "Could not record a sub-session's pull request");
    }
  }

  /** A pull request read from the task's shell calls turned out not to be its own (pull-request-watch.ts). */
  forgetPullRequest(id: string, url: string): void {
    try {
      this.store.update(id, (r) => { r.openedPullRequests = r.openedPullRequests?.filter((p) => p.url !== url); });
    } catch (err) {
      log.warn({ err, id }, "Could not take a pull request off a sub-session");
    }
  }

  /** task_compact: a `/compact` of an idle local task now (TaskCompaction.compactNow). */
  compactNow(scope: string, id: string, reason?: string): ReturnType<TaskCompaction["compactNow"]> { return this.compaction.compactNow(scope, id, reason); }

  /**
   * May a conversation its runtime lost be replaced? Only before any turn of it
   * completed: after one, it would lose its history and could repeat itself.
   */
  conversationReplaceable(key: string): boolean {
    const record = this.safeByKey(key);
    return record !== undefined && !record.startDelivered;
  }

  private safeByKey(key: string): SubsessionRecord | undefined {
    if (!isTaskSessionKey(key)) return undefined;
    try { return this.store.byKey(key); } catch (err) {
      if (!(err instanceof SubsessionStoreError)) log.warn({ err, key }, "Sub-session lookup failed");
      return undefined;
    }
  }

  private safeGet(id: string): SubsessionRecord | undefined {
    try { return this.store.get(id); } catch { return undefined; }
  }

  private safely(fn: () => void, what: string): void {
    try { fn(); } catch (err) { log.error({ err }, "Sub-session %s failed", what); }
  }
}

/** The planned turn with the input that joined it mid-turn (TurnInFlight.through and its owner flags). */
function carried(turn: PlannedTurn, inFlight: TurnInFlight): PlannedTurn {
  if (inFlight.through <= turn.throughSeq) return turn;
  return {
    ...turn,
    throughSeq: inFlight.through,
    fromOwner: turn.fromOwner || inFlight.joinedFromOwner === true,
    ownerMessage: turn.ownerMessage || inFlight.joinedOwnerMessage === true,
  };
}
