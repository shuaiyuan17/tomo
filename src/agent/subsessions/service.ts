import { log } from "../../logger.js";
import { ownerT, type OwnerText } from "../../i18n/index.js";
import { isDmSessionKey, isTaskSessionKey, taskIdFromSessionKey } from "../../sessions/keys.js";
import { formatTomoEvent } from "../../tomo-event.js";
import { DbDamagedError } from "../../db/index.js";
import { SubsessionStoreError, type SubsessionStore, type TransitionOptions, type TransitionOutcome } from "./store.js";
import { addOpenedPullRequests, type OpenedPullRequest } from "./pull-request-refs.js";
import type { SubsessionEvent } from "./state-machine.js";
import type { BackendTraits, TaskBackend } from "./backend.js";
import {
  formatContinueEvent,
  formatLostAnswerNote,
  formatPostCompactReminder,
  formatNewInputNote,
  formatRedeliveryNote,
  formatResumeEvent,
  formatStartEvent,
} from "./prompt.js";
import type { OwnerTurnMessage } from "../audience.js";
import { classifyFailure, failureDetail } from "./failure.js";
import { ACP_SCOPE_CAUSE, MESSAGE_NOTE_MARKER, NO_SESSION_CAUSE, parseIdleNoteName, messageNoteNameOf } from "./notes.js";
import { COMPACTIONS_KEEP, type SubsessionCompaction, MAIN_RELEASABLE_PAUSES, type PauseKind, TERMINAL_STATUSES, activeTotalMs, appendInput, HARNESS, lastInputSeq, type SubsessionInput, type SubsessionRecord } from "./types.js";

export { MESSAGE_NOTE_MARKER, messageNoteNameOf };
import type { FinishOutcome, MirrorNote, OwnerMessageResult, PlanOutcome, SpawnResult, SpeakResult, SubsessionServiceDeps, TaskTurnOutcome } from "./service-types.js";
export type { FinishOutcome, MainRelease, MirrorNote, OwnerMessageResult, PlanOutcome, SpawnResult, SpeakResult, SubsessionServiceDeps, TaskTurnOutcome } from "./service-types.js";
import { hasNewOwnerInput, hasPendingInput, isOwnerInput, isOwnerMessageInput, mainMayRelease, sameQuestion, truncate } from "./record-helpers.js";
export { planNeedsReason } from "./record-helpers.js";
import { ReportDelivery } from "./report-delivery.js";
export { REPORT_RETRY_MAX, REPORT_RETRY_MS } from "./report-delivery.js";
import { IdleReminder } from "./idle-reminder.js";
import { SlotWaitLog, unreadMessages, type InputWait, type SlotHolders, type UnreadMessages } from "./input-wait.js";
export { IDLE_RECHECK_MS, PROMPT_CACHE_TTL_MS } from "./idle-reminder.js";
export { NOTIFY_WAKE_WINDOW_MS } from "./notify-wake.js";
import type { ServiceHost, TaskRef } from "./service-host.js";
import { SETTLE_RETRY_MS, compactTurn, type PlannedTurn, type TurnInFlight, type TurnTally } from "./turn-plan.js";
export { SETTLE_RETRY_MS };
import { TaskBackends } from "./task-backends.js";
import { SpawnAdmission, validateAgentModel, validateTaskModel, type SpawnInput } from "./spawn-admission.js";
export { GROUP_MAX_OPEN, validateAgentModel, validateTaskModel } from "./spawn-admission.js";
import { TaskInput } from "./task-input.js";
import { OwnerAsk } from "./owner-ask.js";
import { TaskSpeech } from "./task-speech.js";
import { TaskNotices } from "./task-notices.js";
import { TaskProgress } from "./task-progress.js";
import { FinishGate } from "./finish-gate.js";
export { MAX_FINISH_REFUSALS } from "./finish-gate.js";
import { BACKGROUND_WAIT_REASON, CheckBacks } from "./check-backs.js";
export { BACKGROUND_WAIT_MAX_MS, BACKGROUND_WAIT_REASON, CRON_RECHECK_MS } from "./check-backs.js";
import { TableUpkeep } from "./table-upkeep.js";
export { ENDED_KEEP_MS, FINISHED_KEEP_MS, MAX_INTERRUPT_STREAK } from "./table-upkeep.js";
import { OwnTurnGate } from "./own-turn-gate.js";
export { QUOTA_PAUSE_PERCENT } from "./own-turn-gate.js";
import { TaskMirror } from "./task-mirror.js";
import { TaskCompaction } from "./task-compaction.js";

export const STOP_TIMEOUT_MS = 30_000;
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
/**
 * While Tomo runs, how often tasks waiting on their check-back are looked at:
 * a job can go away mid-run (a one-shot disabled after an interrupt, after
 * its retries ran out, or skipped as too late, a bad interval held disabled, a job removed by hand),
 * and nothing else would wake the task before the next restart.
 */
export const EXTERNAL_WAIT_CHECK_MS = 5 * 60_000;
export const MAX_TURNS_WITHOUT_PROGRESS = 3;
export const MAX_FAIL_STREAK = 2;
/** The fallback send of an unanswered owner message is cut at this length. */
const FALLBACK_MAX = 3500;
/** Turns held while the session registry cannot be read: how soon it is looked at again. */
export const REGISTRY_RECHECK_MS = 60_000;
/** How much of an undelivered message the next turn is shown. */
const LOST_ANSWER_EXCERPT = 1500;
/** While a task's turn runs, how often its `activeSeenAt` is refreshed. */
export const ACTIVE_HEARTBEAT_MS = 60_000;

/**
 * The sub-session state machine at work: the scheduler, the per-task driver
 * that runs turns, plans each one and settles its result, the pauses, and
 * every status change. It is also the composition root and the public face
 * of the feature: what has state or a concern of its own (what a task says
 * and is sent, notices, the gate on its own turns, check-backs, restart
 * recovery and the sweep, …) is a collaborator in a file of its own, built
 * here with a small host object and reached through the methods below.
 *
 * Every status change goes through `store.transition` (see state-machine.ts).
 * Runtime facts — which task has a driver running, tool calls seen in the
 * current turn, whether a "continue" is owed — live here in memory and are
 * never persisted: after a restart, the persisted lifecycle plus
 * `resumeNeeded` is all that is needed.
 */
export class SubsessionService {
  private readonly driving = new Set<string>();
  private readonly continueOwed = new Set<string>();
  /** Per task, what it did since its turn began (see TurnTally). */
  private readonly tally = new Map<string, TurnTally>();
  private sweepTimer?: NodeJS.Timeout;
  /** Per task, its turn in flight (see TurnInFlight): set when the driver starts the turn, gone when it ends. */
  private readonly inflight = new Map<string, TurnInFlight>();
  /** Tasks whose last turn did not complete (its start or "continue" runs again, with no input to mark it). */
  private readonly lastTurnFailed = new Set<string>();
  private turnSerial = 0;
  private externalWaitTimer?: NodeJS.Timeout;
  /** Finished tasks whose messages wait for a slot, for the log only. */
  private readonly slotWaits = new SlotWaitLog(() => this.now());
  /**
   * Inputs a completed turn carried whose result could not be written: they
   * are still on the record, and the next turn in this process says they may
   * have been acted on. (After a restart, recovery marks them on disk.)
   */
  private readonly unsavedSeen = new Map<string, number>();
  /** Tasks whose last result could not be written: no turn until the retry timer. */
  private readonly settleTimers = new Map<string, NodeJS.Timeout>();
  /** The last turn's messages that could not be delivered: the next turn is shown them. */
  private readonly answerLost = new Map<string, string[]>();
  /** Turns held because the session registry could not be read (see mayRun). */
  private registryRecheckTimer?: NodeJS.Timeout;
  /**
   * Tasks whose turn mayRun is holding: kick() leaves them alone until the
   * recheck (a driver re-kicked at once would spin without ever yielding).
   */
  private readonly registryHeld = new Set<string>();
  private registryHoldTold = false;
  /**
   * Startup is two steps. `recoverAtStartup()` (before any channel ingests)
   * reads the table and runs recovery, reconcile and the sweep: from then on
   * the task tools work and input can be appended. `start()` (after the
   * channels and the inbox replay) opens dispatch: nothing runs a turn or
   * takes a slot before it, so no turn can start on a table recovery has not
   * finished with.
   */
  private recovered = false;
  private started = false;
  private open = false;
  /**
   * Starts asked for past the slot cap (the owner's) while dispatch was still
   * closed, or while mayRun held them: made first, the moment dispatch opens
   * or the hold ends, so the owner never waits for a slot.
   */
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
  /** What a task says: task_reply, task_ask, the fallback send (task-speech.ts). */
  private readonly speech = new TaskSpeech({
    ...this.host,
    open: () => this.open,
    inflight: this.inflight,
    tally: this.tally,
    tallyOf: (id) => this.tallyOf(id),
    unsavedSeen: this.unsavedSeen,
    continueOwed: this.continueOwed,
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
    driving: this.driving,
    inflight: this.inflight,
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
  /** task_update, task_plan, task_checkpoint (task-progress.ts). */
  private readonly progress = new TaskProgress({ ...this.host, tallyOf: (id) => this.tallyOf(id) });
  /** task_finish, and the turns in a row it was refused in (finish-gate.ts). */
  private readonly finishing = new FinishGate({
    ...this.host,
    continueOwed: this.continueOwed,
    inflight: this.inflight,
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
    driving: this.driving,
    isIdle: (record) => this.isIdle(record),
    kick: (id) => this.kick(id),
    withdrawMessageNote: (parentKey, match) => this.speech.withdrawMessageNote(parentKey, match),
  });
  /** Every check a new task passes before it is created (spawn-admission.ts). */
  private readonly admission = new SpawnAdmission(this.host);
  /** What a task is sent: the owner's message, a note or relay from its owning session (task-input.ts). */
  private readonly input = new TaskInput({
    ...this.host,
    available: () => this.available(),
    armRegistryRecheck: () => this.armRegistryRecheck(),
    backendFor: (record) => this.backendFor(record),
    cloudTextProblem: (texts) => this.admission.cloudTextProblem(texts),
    inflight: this.inflight,
    kick: (id) => this.kick(id),
    schedule: () => this.schedule(),
    startTask: (id, reason) => this.startTask(id, reason),
    transition: (id, event, opts) => this.transition(id, event, opts),
  });
  /** What a finished task's report asks of the owner: done, or put back (owner-ask.ts). */
  private readonly ownerAsk = new OwnerAsk({ ...this.host, available: () => this.available() });
  /** Which backend a task's turns run on (task-backends.ts). */
  private readonly taskBackends: TaskBackends;

  constructor(private readonly deps: SubsessionServiceDeps) {
    this.taskBackends = new TaskBackends(deps, { safeGet: (id) => this.safeGet(id), modelOf: (record) => this.modelOf(record) });
  }

  /** The backend a task's turns run on (TaskBackends.backendFor). */
  private backendFor(record: TaskRef): TaskBackend {
    return this.taskBackends.backendFor(record);
  }

  /** What the task's backend is like (see BackendTraits). */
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
    let tally = this.tally.get(id);
    if (!tally) {
      tally = { tools: 0, progressChanged: false, spoke: false, undelivered: new Set() };
      this.tally.set(id, tally);
    }
    return tally;
  }

  /**
   * Is the task waiting(external) while its own background work still runs?
   * It then wakes by itself when that work reports back, so /s, task_status
   * and the web rail show it as working (in the background), not as waiting.
   * Display only: the status stays waiting(external), and slots, quota and
   * the caps read the status as before.
   */
  backgroundRunning(record: Pick<SubsessionRecord, "id" | "status" | "waitingOn" | "sessionKey" | "backend">): boolean {
    if (record.status !== "waiting" || record.waitingOn !== "external") return false;
    try {
      return this.backendFor(record).hasBackgroundWork?.(record) === true;
    } catch {
      return false;
    }
  }

  /**
   * Usable right now: enabled, the table was readable at start, and restart
   * recovery has finished. Every entry point (the task tools, relays, cron
   * fires, background reports) checks this, so nothing reaches a task before
   * recovery is done with it.
   */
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

  /** The model recorded for a task key, if any. */
  modelFor(key: string): string | undefined {
    return this.modelOf(this.safeByKey(key));
  }

  /**
   * {@link modelFor} for a record already in hand: no table read. A list
   * that names every task's model must use this, not `modelFor` per task
   * (each of those reads the whole table again).
   */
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

  // ---------------------------------------------------------------------
  // Owning-session side (task_spawn / task_status / task_cancel / task_message)
  // ---------------------------------------------------------------------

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
    this.continueOwed.delete(id);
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
  markDone(scope: string, id: string, report?: number): ReturnType<OwnerAsk["markDone"]> { return this.ownerAsk.markDone(scope, id, report); }

  /** The owning session puts a finished task back under "Needs you" (task_needs_owner): OwnerAsk.putBackAsk. */
  putBackAsk(scope: string, id: string, action: string): ReturnType<OwnerAsk["putBackAsk"]> { return this.ownerAsk.putBackAsk(scope, id, action); }

  /** `/s trust`: the owner says a table recovered from its backup is right (TableUpkeep.trust). */
  trust(): ReturnType<TableUpkeep["trust"]> { return this.upkeep.trust(); }

  /** Whether the table is marked as possibly missing tasks or stale, so cleanup waits for `/s trust`. */
  untrusted(): boolean { return this.upkeep.untrusted(); }

  /** The owning session passes something on (TaskInput.relay). */
  relay(id: string, text: string, ownerMessages: readonly OwnerTurnMessage[] = [], opts: { interrupt?: boolean } = {}): ReturnType<TaskInput["relay"]> { return this.input.relay(id, text, ownerMessages, opts); }

  /** The owner wrote to a task (`/s <id> …`, or the web task panel): TaskInput.ownerMessage. */
  ownerMessage(scope: string, id: string, text: string, opts: Parameters<TaskInput["ownerMessage"]>[3] = {}): OwnerMessageResult { return this.input.ownerMessage(scope, id, text, opts); }

  /**
   * `/s <id> model <name>`. Refused while a turn is running (the session it
   * runs on keeps its model); otherwise the idle session is closed so the
   * next turn is built with the new model.
   */
  setModel(scope: string, id: string, model: string): { ok: true; record: SubsessionRecord } | { ok: false; error: "unknown" | "ended" | "busy" | "invalid"; detail?: string } {
    const record = this.safeGet(id);
    if (!record || record.parentKey !== scope) return { ok: false, error: "unknown" };
    if (TERMINAL_STATUSES.has(record.status)) return { ok: false, error: "ended" };
    const problem = record.backend === "acp" ? validateAgentModel(model) : validateTaskModel(model);
    if (problem) return { ok: false, error: "invalid", detail: problem };
    if (this.backendFor(record).hasTurnInFlight?.(record) === true || this.driving.has(id)) return { ok: false, error: "busy" };
    const updated = this.store.update(id, (r) => { r.model = model.trim(); });
    if (!updated) return { ok: false, error: "unknown" };
    this.backendFor(updated).close?.(updated);
    return { ok: true, record: updated };
  }

  // ---------------------------------------------------------------------
  // Task side (task_reply / task_ask / task_plan / task_update / task_checkpoint / task_finish / task_reopen)
  // ---------------------------------------------------------------------

  /** A message sent as unprompted news (TaskSpeech.notify). */
  async notify(key: string, text: string): Promise<SpeakResult> { return this.speech.notify(key, text); }

  /** task_reply, the task's one way to speak (TaskSpeech.reply). */
  async reply(key: string, text: string): Promise<SpeakResult> { return this.speech.reply(key, text); }

  /** task_ask: a question only the owner can answer (TaskSpeech.ask). */
  async ask(key: string, question: string): Promise<SpeakResult> { return this.speech.ask(key, question); }

  /** Is a note the message wake is for still unread on the session (TaskSpeech.hasWakeNote)? */
  hasWakeNote(parentKey: string): boolean { return this.speech.hasWakeNote(parentKey); }

  /** task_update (TaskProgress.postUpdate). */
  postUpdate(key: string, line: string): SubsessionRecord | undefined { return this.progress.postUpdate(key, line); }

  /** task_plan (TaskProgress.setPlan). */
  setPlan(key: string, steps: ReadonlyArray<{ step: string; status?: "pending" | "in_progress" }>, done: ReadonlyArray<{ step: string; result?: string }> = [], reason?: string): PlanOutcome { return this.progress.setPlan(key, steps, done, reason); }

  /** task_checkpoint (TaskProgress.checkpoint). */
  checkpoint(key: string, summary: string): SubsessionRecord | undefined { return this.progress.checkpoint(key, summary); }

  /** task_finish, refused while input the turn does not carry is pending (FinishGate.finish). */
  finish(key: string, report: string, ownerAction?: string): FinishOutcome { return this.finishing.finish(key, report, ownerAction); }

  reopen(key: string): TransitionOutcome {
    const record = this.store.byKey(key);
    if (!record) return { ok: false, from: null };
    const outcome = this.transition(record.id, "reopen", { patch: (r) => { r.turnsWithoutProgress = 0; r.stepsDone = 0; } });
    // The turn that reopened it is running now; its end decides what follows.
    return outcome;
  }

  // ---------------------------------------------------------------------
  // Agent hooks
  // ---------------------------------------------------------------------

  /**
   * A tool call finished on a task session. Every tool call counts as the
   * task doing something, task_plan and task_update included (even one that
   * changed nothing): the no-progress pause is for turns that call no tool.
   */
  noteToolUse(key: string): void {
    // The turn's tally stands for a known task: the table, read whole, is
    // asked once per turn and not on every call.
    const id = taskIdFromSessionKey(key);
    if (!id || (!this.tally.has(id) && !this.safeByKey(key))) return;
    this.tallyOf(id).tools += 1;
  }

  /** A cron job fired on a task key. Returns true when the task took it (CheckBacks.onCronFire). */
  onCronFire(key: string, prompt: string, depth = 0): boolean { return this.checkBacks.onCronFire(key, prompt, depth); }

  /**
   * A turn the SDK started on its own (a background subagent reporting back)
   * just ended on a task key. It ran silently and could not be held; what it
   * changes is the lifecycle. A task waiting on something external is queued
   * with a "continue" owed (the scheduler gives it a slot, as for a cron
   * check-back); an active task with no driver gets one, so auto-continue
   * applies. Waiting on the owner, or finished: nothing changes.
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
    if (outcome.record.status === "active" && !this.driving.has(record.id)) {
      this.continueOwed.add(record.id);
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
   * Startup, step 1, before any channel starts ingesting: read the table,
   * then restart recovery (synchronous, idempotent) runs to completion, then
   * reconcile and the sweep. None of these schedules or runs a turn, and
   * what they would tell the owner waits for start(). Until this returns,
   * `available()` is false, so no input reaches a task recovery has not
   * looked at. Safe to call more than once.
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
   * Startup, step 2, once the channels are up and the inbox is replayed:
   * send what recovery had to say, then open dispatch with the one
   * schedule() call, and start the driver of every task that already has a
   * turn owed (a finished task whose answer was cut short, a task input
   * reached while dispatch was closed).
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
    for (const timer of this.settleTimers.values()) clearTimeout(timer);
    this.settleTimers.clear();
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

  /**
   * THE one place autonomous work gets a slot: a queued task (new, woken by
   * cron, or resuming after a restart) becomes active while fewer than
   * maxRunning are. Owner input never waits here.
   */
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
    let active = this.busyCount(tasks);
    const queued = tasks.filter((t) => t.status === "queued")
      .sort((a, b) => Number(b.resumeNeeded) - Number(a.resumeNeeded) || a.createdAt - b.createdAt);
    const max = this.deps.config().maxRunning;
    // A queued task holding the owner's own words (a message they wrote to
    // it, or a relay with theirs attached) never waits for a slot. Read from
    // the table, so a start that failed, or that a restart cut off, is made
    // here the next time the scheduler runs.
    // (Not words of theirs a pause kept, which a release by the owning
    // session brings back: that start is the session's, and takes a slot.)
    for (const task of queued) {
      if (!hasNewOwnerInput(task)) continue;
      try {
        if (this.startTask(task.id, "the owner wrote to it")) active += 1;
      } catch (err) {
        log.error({ err, id: task.id }, "Could not start a queued sub-session for the owner's message; trying again shortly");
        this.armRegistryRecheck();
      }
    }
    for (const task of queued) {
      if (active >= max) break;
      // A start that cannot be written must not escape: schedule() runs in a
      // driver's finally, where a throw would be an unhandled rejection and
      // the queued task would wait for some later event. Looked at again shortly.
      try {
        if (this.startQueued(task.id, "a slot is free", false)) active += 1;
      } catch (err) {
        log.error({ err, id: task.id }, "Could not start a queued sub-session; trying again shortly");
        this.armRegistryRecheck();
      }
    }
    // A finished task holding a note from its owning session waited for a
    // slot in kick(); it gets one after the queued tasks.
    for (const task of tasks) {
      if (active >= max) break;
      if (task.status !== "finished" || this.driving.has(task.id) || !this.plan(task)) continue;
      this.kick(task.id);
      if (this.driving.has(task.id)) active += 1;
    }
  }

  /** queued → active and run. `/s <id> start` (Phase 1b) calls this past the slot cap. */
  startTask(id: string, reason: string): boolean {
    return this.startQueued(id, reason, true, true);
  }

  /**
   * `owed`: a start that does not wait for a slot (the owner's, or one owed
   * from before dispatch opened). Held by mayRun, it stays owed and is made
   * past the cap the moment the hold ends; the scheduler's own starts are
   * simply asked again by the next schedule().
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
   * May the task run a turn now, on its own history? A turn on a key with no
   * live session resumes the SDK session the registry links. While the
   * registry cannot be read, that link is unknown (a fresh process holds an
   * empty last-good state), and a turn would start a NEW conversation: the
   * task is held, and looked at again shortly. Readable, with no link, for a
   * task that completed a turn: its history is gone, and starting over could
   * repeat what it did, so it fails, said plainly. Every dispatch (a start,
   * every driver turn) asks here first.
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
    if (!this.open || this.driving.has(id) || this.settleTimers.has(id) || this.registryHeld.has(id) || this.deps.isStopping()) return;
    if (this.waitsForSlot(id)) {
      this.logSlotWait(id);
      return;
    }
    this.driving.add(id);
    let threw = false;
    void this.drive(id)
      .catch((err) => {
        threw = true;
        log.error({ err, id }, "Sub-session driver failed; trying it again later");
      })
      .finally(() => {
        this.driving.delete(id);
        // A compact asked for that this driver never ran (the task moved on
        // first) is not owed any more: the next idle stretch asks again. Not
        // when a retry is owed (its result could not be written): that runs it.
        if (!threw && !this.settleTimers.has(id)) this.compaction.dropCompactRequest(id);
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
   * Tasks using a slot: every active one, a finished one whose driver is
   * running (it is answering something it was sent), and a waiting one whose
   * driver is running: a task_ask moves the task to waiting while its turn
   * still runs, and that turn keeps the slot until it ends (it can still
   * finish and reopen the task, which is active again with no new start).
   */
  private busyCount(tasks: readonly SubsessionRecord[]): number {
    return this.busyTasks(tasks).length;
  }

  private busyTasks(tasks: readonly SubsessionRecord[]): SubsessionRecord[] {
    return tasks.filter((t) => t.status === "active" || ((t.status === "finished" || t.status === "waiting") && this.driving.has(t.id)));
  }

  private logSlotWait(id: string): void {
    this.safely(() => {
      const holders = this.busyTasks(this.store.list()).map((t) => t.id).filter((other) => other !== id);
      this.slotWaits.waiting(id, holders, this.store.get(id)?.pendingInput.length ?? 0);
    }, "log a wait for a slot");
  }

  /**
   * The messages a task has been sent and not read, and what they wait for
   * (task_message's answer, task_status). Undefined when there are none, or
   * the task has ended. Display only: nothing is decided on it, and it never
   * throws (a message already on the task must not be reported as failed).
   */
  unread(id: string): UnreadMessages | undefined {
    try {
      const record = this.store.get(id);
      if (!record || TERMINAL_STATUSES.has(record.status)) return undefined;
      const messages = unreadMessages(record, this.inflight.get(id)?.through ?? 0, this.unsavedSeen.get(id) ?? 0);
      return messages.length > 0 ? { messages, wait: this.inputWait(record) } : undefined;
    } catch (err) {
      log.warn({ err, id }, "Could not tell what a sub-session has not read");
      return undefined;
    }
  }

  private inputWait(record: SubsessionRecord): InputWait {
    const id = record.id;
    // Also while the turn that asked still runs: what comes in now is held with the question.
    if (record.status === "waiting" && record.waitingOn === "owner") {
      return { on: record.askViaMain ? "answer" : mainMayRelease(record) ? "release" : "owner" };
    }
    const turn = this.inflight.get(id);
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
    if (turn?.interruptible) return { on: "turn", ...holders };
    if (turn || (this.driving.has(id) && this.compaction.compactRequested.has(id))) return { on: "compact", ...holders };
    if (this.registryHeld.has(id) || this.settleTimers.has(id)) return { on: "retry", ...holders };
    return ahead ? { on: "slot", holders: ahead } : { on: "turn" };
  }

  /**
   * Who holds the slots, when every one is taken and the turn that brings the
   * input past `through` needs one: `waitsForSlot`'s rule, asked of that turn
   * (the owner's words a turn in flight carries do not get the next one past
   * the cap).
   */
  private slotHoldersAhead(record: SubsessionRecord, through: number): SlotHolders | undefined {
    if (record.status !== "queued" && record.status !== "finished") return undefined;
    const from = Math.max(record.heldThrough ?? 0, through);
    if (record.pendingInput.some((i) => i.seq > from && isOwnerInput(i))) return undefined;
    const busy = this.busyTasks(this.store.list()).filter((t) => t.id !== record.id);
    if (busy.length < this.deps.config().maxRunning) return undefined;
    const own = busy.filter((t) => t.parentKey === record.parentKey);
    return { ids: own.map((t) => t.id), others: busy.length - own.length };
  }

  /**
   * A finished task's turn with none of the owner's new words in it (a note
   * from the owning session) is autonomous work: it runs only while a slot is
   * free, and schedule() gives it one later. kick() asks here for every
   * path, and drive() before each further turn of a driver already running
   * (`self`: that driver's own slot is not counted). Read from the pending
   * input, not the planned turn: a compact planned ahead of the owner's
   * message is still the owner's turn, and owner input held for their next
   * message (at or below heldThrough) is not new words. Unreadable: not held
   * here (the driver reads the table again and stops on its own).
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
      return this.busyCount(this.store.list()) - (self && this.driving.has(id) ? 1 : 0) >= this.deps.config().maxRunning;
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
      const turn = this.plan(record);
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
      this.tally.delete(id);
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
        notesUsed: new Set(),
        panelRepeatsUsed: new Set(),
      };
      this.inflight.set(id, inFlight);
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
        if (turn.kind !== "compact") {
          if (outcome.ok) this.lastTurnFailed.delete(id);
          else this.lastTurnFailed.add(id);
        }
        if (!outcome.shutdown) outcome = await this.answerUnanswered(id, turn, outcome);
      } finally {
        clearInterval(heartbeat);
        this.inflight.delete(id);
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
   * A cloud task stopped at its spend cap: it always stops and tells the
   * owner, and only what they say after that raises the cap. What it holds by
   * then, the owner's own messages included, is kept and goes out with that
   * word. `budgetToldAt` is written once the notice went out: without it
   * nothing raises the cap (see planRemote), so after a crash or a failed
   * notice their next word stops it and tells them again, and a task that is queued or waits on something
   * external here needs nothing: its next turn finds the cap and stops.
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

  /**
   * The owner wrote and the task answered nothing through its tools: what it
   * wrote as text goes out once, through the same prefixed path, BEFORE the
   * turn's result is written. If the send fails, nothing is kept aside: the
   * owner's input stays on the record (marked as possibly seen, like any
   * input of a turn that did not complete) and the next turn answers again.
   * Failures count toward the usual fail streak, so it cannot loop.
   */
  private async answerUnanswered(id: string, turn: PlannedTurn, outcome: TaskTurnOutcome): Promise<TaskTurnOutcome> {
    const text = outcome.response?.trim();
    if (!outcome.ok || !turn.fromOwner || this.tally.get(id)?.spoke === true) return outcome;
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
      sent = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    if (sent.ok) return outcome;
    log.warn({ id, error: sent.error }, "Sub-session fallback answer failed; the owner's message stays for the next turn");
    return { ...outcome, answerUndelivered: true };
  }

  /** What the task's next turn is, if it has one. */
  private plan(record: SubsessionRecord): PlannedTurn | undefined {
    if (record.status === "queued" || TERMINAL_STATUSES.has(record.status)) return undefined;
    // Waiting: only the events that wake it (and move it out of waiting) give
    // it a turn, and a compact the owning session asked for (task_compact),
    // which wakes nothing and leaves it waiting.
    if (record.status === "waiting") return this.compaction.compactRequested.has(record.id) && this.traitsOf(record).harnessCompact ? compactTurn(record) : undefined;
    // Finished: it answers what it is sent (a message, a relay), nothing more.
    const active = record.status === "active";
    const start = active && !record.startDelivered;
    // A first turn cut short gets both: the start event (it never completed)
    // and the resume warning (it may have done things before it was cut).
    const resume = active && record.resumeNeeded;
    const inputs = record.pendingInput;
    // A cloud task: what already reached its remote session is never sent
    // again (a restart did not cut the remote turn short; it is picked up).
    const remote = record.backend === "managed" ? record.remote ?? { budgetCents: 0 } : undefined;
    const throughSeq = inputs.at(-1)?.seq ?? 0;
    const compact = compactTurn(record);
    // The owning session asked for a compact (task_compact): that turn alone,
    // with nothing else owed. It wakes nothing: the task gets no prompt.
    const requested = this.compaction.compactRequested.has(record.id) && this.traitsOf(record).harnessCompact;
    // A finished task's inputs it gave up answering are kept, held for the
    // owner's next message, which brings them all back.
    if (!active && throughSeq <= (record.heldThrough ?? 0)) return requested ? compact : undefined;
    const owed = record.status === "active" && this.continueOwed.has(record.id);
    if (!start && !resume && inputs.length === 0 && !owed) return requested ? compact : undefined;
    // Compact first, but only ahead of a turn the task has anyway: an idle or
    // finished task is not woken just to be compacted (task_compact aside).
    if (record.compactPending || requested) return compact;
    const autoCompactsSeen = this.compaction.autoCompacts.get(record.id);
    const afterCompact = record.postCompactReminder || autoCompactsSeen !== undefined;
    if (remote) return this.planRemote(record, remote, { start, resume, inputs, throughSeq, afterCompact, ...(autoCompactsSeen !== undefined ? { autoCompactsSeen } : {}) });
    const parts: string[] = [];
    if (afterCompact) parts.push(formatPostCompactReminder(record));
    if (start) parts.push(formatStartEvent(record));
    if (resume) parts.push(formatResumeEvent(record));
    // Seq order: the inputs that may have been seen are a prefix.
    const seenThrough = Math.max(record.seenThrough, this.unsavedSeen.get(record.id) ?? 0);
    const seen = inputs.filter((i) => i.seq <= seenThrough).length;
    if (seen > 0) {
      parts.push(formatRedeliveryNote(seen));
      parts.push(...inputs.slice(0, seen).map((i) => i.text));
      if (inputs.length > seen) parts.push(formatNewInputNote(), ...inputs.slice(seen).map((i) => i.text));
    } else {
      parts.push(...inputs.map((i) => i.text));
    }
    const lostAnswer = this.answerLost.get(record.id);
    if (lostAnswer && seen > 0) parts.push(formatLostAnswerNote(lostAnswer, LOST_ANSWER_EXCERPT));
    const kind = start || resume || inputs.length > 0 ? "wake" : "continue";
    if (kind === "continue") parts.push(formatContinueEvent());
    // From each input's stored origin, never from its text: only the owner's
    // own words (a message to the task, or theirs attached to a relay).
    const ownerMessage = inputs.some(isOwnerMessageInput);
    const fromOwner = ownerMessage || inputs.some(isOwnerInput);
    return { kind, prompt: parts.join("\n\n"), throughSeq, afterCompact, ...(autoCompactsSeen !== undefined ? { autoCompactsSeen } : {}),
      fromOwner, ownerMessage, resume, start, retry: seen > 0 || resume || this.lastTurnFailed.has(record.id) };
  }

  /**
   * plan() for a cloud task: only what has not reached its remote session
   * goes into the prompt (the start event, inputs past `deliveredThrough`).
   * With nothing new, the turn is resumeOnly: it picks up the remote work.
   */
  private planRemote(
    record: SubsessionRecord,
    remote: NonNullable<SubsessionRecord["remote"]>,
    t: { start: boolean; resume: boolean; inputs: SubsessionInput[]; throughSeq: number; afterCompact: boolean; autoCompactsSeen?: number },
  ): PlannedTurn {
    const fresh = t.inputs.filter((i) => i.seq > (remote.deliveredThrough ?? 0));
    const sendStart = t.start && !remote.startSent;
    const parts: string[] = [];
    if (t.afterCompact) parts.push(formatPostCompactReminder(record));
    if (sendStart) parts.push(formatStartEvent(record));
    parts.push(...fresh.map((i) => i.text));
    const lostAnswer = this.answerLost.get(record.id);
    if (lostAnswer && fresh.length < t.inputs.length) parts.push(formatLostAnswerNote(lostAnswer, LOST_ANSWER_EXCERPT));
    const kind = t.start || t.resume || t.inputs.length > 0 ? "wake" : "continue";
    if (kind === "continue") parts.push(formatContinueEvent());
    // The owner's words count for this turn only when they go out in it,
    // and not when a pause already held them (a go-ahead spent on a raise
    // that was used up): only their next word approves again.
    const held = record.heldThrough ?? 0;
    const ownerMessage = fresh.some((i) => i.seq > held && isOwnerMessageInput(i));
    const said = fresh.filter((i) => i.seq > held && isOwnerInput(i));
    const fromOwner = said.length > 0;
    // They raise the spend cap only if said after the task stopped there and
    // told the owner (a relay, or a message replayed after a restart, can carry words written before that).
    // Telegram's times are whole seconds: a reply in the notice's own second
    // counts as before it, which costs one more notice, never money.
    const toldAt = remote.budgetToldAt;
    const approving = toldAt === undefined ? [] : said.filter((i) => (i.saidAt ?? toldAt) >= toldAt);
    return {
      kind, prompt: parts.join("\n\n"), throughSeq: t.throughSeq, afterCompact: t.afterCompact,
      ...(t.autoCompactsSeen !== undefined ? { autoCompactsSeen: t.autoCompactsSeen } : {}),
      fromOwner, ownerMessage, resume: t.resume, start: t.start,
      ...(approving.length > 0 ? { approvalSeq: approving.at(-1)!.seq } : {}),
      resumeOnly: kind === "wake" && parts.length === 0,
      retry: t.resume || this.lastTurnFailed.has(record.id),
    };
  }

  /**
   * Record a turn's result. The inputs it carried leave the record in this
   * one write, with everything else the result changes; until it succeeds,
   * none of them is consumed. Returns false when the driver must stop.
   */
  private afterTurn(id: string, turn: PlannedTurn, outcome: TaskTurnOutcome): boolean {
    if (outcome.shutdown) {
      // Never an outcome. Its inputs are still on the record; the next
      // start's recovery marks them as possibly seen.
      return false;
    }
    const tally = this.tally.get(id);
    const tools = tally?.tools ?? 0;
    const progressed = tools > 0 || tally?.progressChanged === true;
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
          // Kept on the record (task_status): when, who asked, and the
          // context before and after. `after` only from a fresh reading the
          // compact itself gave (smaller than before); an unchanged one is
          // the turn before it.
          const before = asked ? asked.before : r.lastContextTokens;
          const usage = this.backendFor(r).contextUsage(r);
          const after = outcome.ok && usage && !usage.estimated && (before === undefined || usage.used < before) ? usage.used : undefined;
          const entry: SubsessionCompaction = { at: this.now(), by: asked ? "main" : "limit", ok: outcome.ok,
            ...(before !== undefined ? { before } : {}), ...(after !== undefined ? { after } : {}), ...(asked?.reason ? { reason: asked.reason } : {}) };
          r.compactions = [...(r.compactions ?? []), entry].slice(-COMPACTIONS_KEEP);
          if (outcome.ok) {
            if (after !== undefined) r.lastContextTokens = after;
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
    // A completed turn whose message (or fallback answer) could not be
    // delivered, or that gave the owner no answer at all, did not answer
    // what it carried: like a failed turn, it keeps its inputs. A turn that
    // carried none has nothing to keep.
    const failedTexts = [...(this.tally.get(id)?.undelivered ?? [])];
    // The SDK compacted on its own since this turn was planned: the reminder is owed again.
    const compactsNow = this.compaction.autoCompacts.get(id);
    const compactedSincePlan = compactsNow !== undefined && compactsNow !== turn.autoCompactsSeen;
    // A reminder only owed in memory still owed after this turn goes on the record with its result.
    const reminderAnswered = outcome.ok && turn.afterCompact && !compactedSincePlan;
    const lost = (failedTexts.length > 0 && turn.throughSeq > 0) || outcome.answerUndelivered === true;
    this.tally.delete(id);
    const keep = !outcome.ok || lost;
    // A finished task's answer that keeps failing (or that the owner
    // stopped) is held, never deleted: plan() would run a finished task
    // again at once while its input is pending, so it waits for the owner's
    // next message, which brings the held inputs back with it.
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
        if (outcome.ok) {
          r.interruptStreak = 0;
          if (turn.start) r.startDelivered = true;
          if (turn.resume) r.resumeNeeded = false;
          if (reminderAnswered) r.postCompactReminder = false;
        }
        if (compactsNow !== undefined && !reminderAnswered) r.postCompactReminder = true;
        if (!keep) {
          r.failStreak = 0;
          r.lastFailure = undefined;
          r.pendingInput = r.pendingInput.filter((i) => i.seq > turn.throughSeq);
        } else if (outcome.interrupted) {
          // Stopped for newer input: no failure. What it carried goes out
          // again with that input, marked as possibly seen.
          r.seenThrough = Math.max(r.seenThrough, turn.throughSeq);
        } else {
          r.failStreak += 1;
          if (!outcome.ok && !outcome.stopped) {
            const { category, refused } = classifyFailure(outcome.failure);
            // A refusal is not tried again on the same conversation: it
            // would be refused again, and billed again (failure.ts REFUSED).
            if (refused) r.failStreak = Math.max(r.failStreak, MAX_FAIL_STREAK);
            const detail = failureDetail(outcome.failure);
            r.lastFailure = { at: this.now(), ...(category ? { category } : {}), ...(refused ? { refused } : {}), ...(detail ? { detail } : {}) };
          } else if (outcome.ok) {
            r.lastFailure = { at: this.now(), category: "answer_undelivered", detail: "its answer to the owner could not be delivered" };
          }
          // They stay first in line, marked as possibly seen: the turn may
          // have acted on part of them.
          r.seenThrough = Math.max(r.seenThrough, turn.throughSeq);
          if (r.status === "finished" && (outcome.stopped || r.failStreak >= MAX_FAIL_STREAK)) {
            r.failStreak = 0;
            // What this turn carried, and nothing newer: input that arrived
            // during it was never part of the failing answer and gets a turn.
            held = r.pendingInput.filter((i) => i.seq <= turn.throughSeq).map((i) => (i.words ?? i.text).trim());
            r.heldThrough = Math.max(r.heldThrough ?? 0, turn.throughSeq);
          }
        }
        // The turn ended waiting for the owner (task_ask). What is still
        // pending waits for their wake too: input that landed after the wait
        // began (a check-back, a note), and what this turn carried when it
        // failed or was stopped after asking. Held, so recovery does not take
        // a wait whose turn ended for a turn cut short, and requeue the task
        // without their answer (a restart is not the owner).
        if (r.status === "waiting" && r.waitingOn === "owner" && (keep || r.pendingInput.length > 0)) r.heldThrough = Math.max(r.heldThrough ?? 0, lastInputSeq(r));
      });
    } catch (err) {
      // Nothing was consumed: the inputs go out again, said to be possibly
      // seen (this turn may have acted on them), after a pause so a disk that
      // keeps failing does not spin the task. A "continue" owed is still owed.
      log.error({ err, id }, "Could not record a sub-session turn's result; its inputs stay and go out again");
      if (turn.throughSeq > 0) this.unsavedSeen.set(id, Math.max(this.unsavedSeen.get(id) ?? 0, turn.throughSeq));
      // Run again with nothing to mark it (a start, a continue): still a retry.
      this.lastTurnFailed.add(id);
      if (lost) this.answerLost.set(id, failedTexts);
      this.retryAfterSettleFailure(id);
      return false;
    }
    this.unsavedSeen.delete(id);
    // Its reminder reached the end of a turn, and no newer compaction came.
    if (reminderAnswered) this.compaction.autoCompacts.delete(id);
    if (lost && held.length === 0) this.answerLost.set(id, failedTexts);
    else if (!keep || held.length > 0) this.answerLost.delete(id);
    if (!record || record.status !== "active") {
      this.continueOwed.delete(id);
      if (record && held.length > 0) this.notices.handOverUnanswered(record, held);
      return true;
    }
    // Still active, so it owes a continue until a transition out of active is
    // WRITTEN. Marked before anything below writes: a pause, a wait or the
    // progress count that throws leaves the task with a turn owed, never
    // active with no driver and nothing planned.
    this.continueOwed.add(id);
    try {
      this.afterActiveTurn(record, turn, keep, outcome.stopped === true, progressed);
    } catch (err) {
      log.error({ err, id }, "Could not record what follows a sub-session turn; it stays active and continues");
    }
    return true;
  }

  /** The rest of a completed active turn's result: a pause, a wait, or nothing (it continues). */
  private afterActiveTurn(record: SubsessionRecord, turn: PlannedTurn, keep: boolean, stopped: boolean, progressed: boolean): void {
    const id = record.id;
    // Input that arrived during the turn (a relay, a check-back) was not
    // part of what was stopped or failed: it gets its turn first.
    const carried = turn.throughSeq;
    const newInput = (why: string) => (r: SubsessionRecord) => (r.pendingInput.some((i) => i.seq > carried) ? why : undefined);
    if (keep) {
      if (stopped) {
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
    if (jobs === undefined || jobs > 0) {
      // Unknown (the cron store cannot be read) parks it too: auto-continuing
      // could spin on a check-back that exists. A fire wakes it, or, once
      // the store reads again and the job is gone, checkExternalWaits (the
      // cron recheck, the periodic check, the next start).
      const waited = this.transition(id, "wait_external", {
        reason: jobs === undefined ? "waiting for its check-back (the cron store could not be read)" : "waiting for its scheduled check-back",
        expectFrom: ["active"],
        guard: hasPendingInput,
      });
      if (!waited.ok) return;
      this.continueOwed.delete(id);
      if (jobs === undefined) this.checkBacks.armCronRecheck();
      this.schedule();
      return;
    }
    if (this.backendFor(record).hasBackgroundWork?.(record) === true) {
      // No check-back, and its own background work (a subagent, a background
      // command) is still running: the task waits for it, and its report wakes it
      // (onBackgroundReport). Neither a "continue" that could only poll, nor
      // a turn toward the no-progress pause: waiting on its own work is not
      // being stuck.
      const waited = this.transition(id, "wait_external", {
        reason: BACKGROUND_WAIT_REASON,
        expectFrom: ["active"],
        guard: hasPendingInput,
        patch: (r) => { r.turnsWithoutProgress = 0; },
      });
      if (!waited.ok) return;
      this.continueOwed.delete(id);
      this.schedule();
      return;
    }
    if (!turn.afterCompact) {
      const streak = progressed ? 0 : record.turnsWithoutProgress + 1;
      this.store.update(id, (r) => { r.turnsWithoutProgress = streak; });
      if (streak >= MAX_TURNS_WITHOUT_PROGRESS) {
        this.pause(record, { kind: "no_progress", reason: `${streak} turns in a row without progress` }, ownerT("subsessions")("stuck", { id: record.id, title: record.title, turns: streak }), hasPendingInput);
      }
    }
  }

  /** The result could not be written: no turn for this task until a timer gives it one. */
  private retryAfterSettleFailure(id: string): void {
    if (this.settleTimers.has(id) || this.deps.isStopping()) return;
    const timer = setTimeout(() => {
      this.settleTimers.delete(id);
      this.kick(id);
    }, SETTLE_RETRY_MS);
    timer.unref?.();
    this.settleTimers.set(id, timer);
  }

  /**
   * active → waiting(owner), and say why. `guard`: judged under the lock; an
   * answer refuses the pause (input that has to get a turn first). The
   * continue owed leaves only with the written transition. Returns whether
   * it paused.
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
      // not take it for a turn cut short.
      patch: (r) => { r.heldThrough = lastInputSeq(r); r.pausedBy = { kind: why.kind, ...(why.resetsAt !== undefined ? { resetsAt: why.resetsAt } : {}) }; },
    });
    if (outcome.ok) {
      this.continueOwed.delete(record.id);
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

  /** Does the scope have conversation it has not seen? */
  hasUnseenMirror(scope: string): boolean { return this.mirror.hasUnseenMirror(scope); }

  /** The turn that carried a mirror note completed: those lines are seen. */
  markMirrorSeen(upTo: Record<string, number>): void { this.mirror.markMirrorSeen(upTo); }

  /** May a mirror turn run now? Not while the quota window is at the quota pause. */
  mirrorTurnAllowed(): boolean { return this.mirror.mirrorTurnAllowed(); }

  // ---------------------------------------------------------------------
  // Transitions
  // ---------------------------------------------------------------------

  /** Every status change: the store's compare-and-set, then a question handed to the main session that it ended is withdrawn. */
  private transition(id: string, event: SubsessionEvent, opts: TransitionOptions = {}): TransitionOutcome {
    const { outcome, after } = this.transitionThen(id, event, opts);
    after();
    return outcome;
  }

  /**
   * transition(), with what follows the write (taking back a question it
   * ended, which writes the pending notes) handed back as `after` instead of
   * run: a caller writing inside another transaction runs it once that has
   * committed (and not at all if it rolled back).
   */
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
      // Out of its usage pause: the timer that would have let it go on goes too.
      if (outcome.ok && outcome.record.pausedBy?.kind !== "quota") this.gate.clearQuotaResume(id);
      // Ended by anything but the relay that answers it, or replaced by a new
      // question: it no longer stands.
      if (outcome.ok && ask && event === "relay" && !outcome.record.askViaMain) {
        // Answered by the main session: an unread copy of the question must not
        // be put to the owner later.
        const answered = ask;
        if (answered.note) this.speech.withdrawMessageNote(outcome.record.parentKey, (n) => messageNoteNameOf(n) === answered.note);
      } else if (outcome.ok && ask && !sameQuestion(ask, outcome.record.askViaMain)) {
        this.speech.retractQuestion(outcome.record, ask, event === "owner_message" ? "the owner wrote to it directly"
          : outcome.record.askViaMain ? "it asked a new question" : `it is ${outcome.record.status} now`);
      }
    };
    return { outcome, after };
  }

  // ---------------------------------------------------------------------
  // Idle reminder and task_compact (subsessions.idleCompact)
  // ---------------------------------------------------------------------

  /**
   * Is the task idle, with nothing running or owed? Only a local task that
   * is waiting or finished: no driver, no turn in flight, no background work
   * of its own, no turn planned (nothing owed that would run), and nothing
   * held back for a retry or the registry.
   */
  private isIdle(record: SubsessionRecord): boolean {
    if (!this.traitsOf(record).harnessCompact) return false;
    if (record.status !== "waiting" && record.status !== "finished") return false;
    if (this.driving.has(record.id) || this.settleTimers.has(record.id) || this.registryHeld.has(record.id) || this.compaction.compactRequested.has(record.id)) return false;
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
   * May the task's conversation, which its runtime no longer has, be replaced
   * by a new one? Only while no turn of it has completed (as restart recovery
   * decides for a lost link): after one, it would go on without its history
   * and could repeat what it did. An unknown task: no.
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
