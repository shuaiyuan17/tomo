import { log } from "../../logger.js";
import { ownerT, type OwnerText } from "../../i18n/index.js";
import { isDmSessionKey, isGroupSessionKey, isTaskSessionKey, taskIdFromSessionKey } from "../../sessions/keys.js";
import { isProviderModelId } from "../../runtime/model-ref.js";
import { formatTomoEvent } from "../../tomo-event.js";
import type { QuotaGateReading } from "../../usage/limits-log.js";
import { MODEL_ALIASES } from "../../models.js";
import { DbDamagedError } from "../../db/index.js";
import { SubsessionStoreError, type CreateTaskInput, type SubsessionStore, type TransitionOptions, type TransitionOutcome } from "./store.js";
import { addOpenedPullRequests, type OpenedPullRequest } from "./pull-request-refs.js";
import type { SubsessionEvent } from "./state-machine.js";
import { ACP_TRAITS, LocalBackend, OPENCODE_TRAITS, UnavailableBackend, type BackendTraits, type TaskBackend, type TaskBackendKind } from "./backend.js";
import { findSecret } from "../managed/secrets.js";
import { defuseAttachmentTags, hasAttachmentTag } from "../text-utils.js";
import { pushBranchFor, type RepoSpawn } from "../managed/repos.js";
import {
  compactInstructions,
  formatContinueEvent,
  formatLostAnswerNote,
  formatPostCompactReminder,
  formatNewInputNote,
  formatRedeliveryNote,
  formatRelayEvent,
  formatReleaseEvent,
  formatOwnerMessageEvent,
  formatResumeEvent,
  formatMirrorNote,
  formatStartEvent,
} from "./prompt.js";
import type { OwnerTurnMessage } from "../audience.js";
import { classifyFailure, failureDetail } from "./failure.js";
import { ACP_SCOPE_CAUSE, INPUT_FULL_CAUSE, MESSAGE_NOTE_MARKER, NO_SESSION_CAUSE, askNoteName, isReportNote, formatMessageNote, parseIdleNoteName, formatNoticeNote, messageNoteName, messageNoteNameOf, noticeNoteName, parseMessageNoteName, type NoticeCause, type SpeakKind } from "./notes.js";
import { COMPACTIONS_KEEP, type SubsessionCompaction, MAIN_RELEASABLE_PAUSES, type PauseKind, OPEN_STATUSES, OWNER_ACTION_MAX, PENDING_INPUT_MAX, PENDING_INPUT_OWNER_RESERVE, needsOwner, reportNumber, CHECKPOINT_MAX, PLAN_MAX_STEPS, PLAN_STEP_MAX, PROGRESS_TEXT_MAX, STEP_RESULT_MAX, TERMINAL_STATUSES, joinedLine, oneLine, type SubsessionPlanStep, activeTotalMs, appendInput, HARNESS, type InputOrigin, lastInputSeq, type SubsessionConversationEntry, type SubsessionInput, type SubsessionRecord, type SubsessionTable } from "./types.js";

/** A cloud-hosted task's backend while none is set up. */
export { MESSAGE_NOTE_MARKER, messageNoteNameOf };
import type { FinishOutcome, MainRelease, MirrorNote, OwnerMessageResult, PlanOutcome, SpawnResult, SpeakResult, SubsessionServiceDeps, TaskTurnOutcome } from "./service-types.js";
export type { FinishOutcome, MainRelease, MirrorNote, OwnerMessageResult, PlanOutcome, SpawnResult, SpeakResult, SubsessionServiceDeps, TaskTurnOutcome } from "./service-types.js";
import { NOT_RELEASABLE, grantQuotaPass, hasNewOwnerInput, hasPendingInput, holdInput, inputQueueFull, isOwnerInput, isOwnerMessageInput, mainMayRelease, newOwnerInputPending, ownerWords, planNeedsReason, pushConversation, sameQuestion, taskNumber, truncate, withoutTimes, takeAnsweredAsk } from "./record-helpers.js";
export { planNeedsReason } from "./record-helpers.js";
import { REPORT_NOTE_EXCERPT, ReportDelivery } from "./report-delivery.js";
export { REPORT_RETRY_MAX, REPORT_RETRY_MS } from "./report-delivery.js";
import { IdleReminder } from "./idle-reminder.js";
import { SlotWaitLog, unreadMessages, type InputWait, type SlotHolders, type UnreadMessages } from "./input-wait.js";
import { NotifyWakeLimiter } from "./notify-wake.js";
export { IDLE_RECHECK_MS, PROMPT_CACHE_TTL_MS } from "./idle-reminder.js";

const MANAGED_OFF = new UnavailableBackend("cloud tasks (managedAgents) are turned off or have no API key");
const ACP_OFF = new UnavailableBackend("agent CLI tasks (acp) are turned off (acp.enabled)", "acp", ACP_TRAITS);

export const STOP_TIMEOUT_MS = 30_000;
export const FINISHED_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
export const ENDED_KEEP_MS = 30 * 24 * 60 * 60 * 1000;
/** The waiting reason of a task waiting on its own background work (its report wakes it). */
const WAITING_FOR_OWNER = "waiting for the owner";
/** A wait on the task's own background work gets a turn after this long, while the work still runs (checkExternalWaits). */
export const BACKGROUND_WAIT_MAX_MS = 60 * 60_000;
export const BACKGROUND_WAIT_REASON = "waiting for its background work to report back";
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
/** A task parked while the cron store could not be read: how soon it is looked at again. */
export const CRON_RECHECK_MS = 60_000;
/**
 * While Tomo runs, how often tasks waiting on their check-back are looked at:
 * a job can go away mid-run (a one-shot disabled after an interrupt, after
 * its retries ran out, or skipped as too late, a bad interval held disabled, a job removed by hand),
 * and nothing else would wake the task before the next restart.
 */
export const EXTERNAL_WAIT_CHECK_MS = 5 * 60_000;
export const MAX_INTERRUPT_STREAK = 3;
export const MAX_TURNS_WITHOUT_PROGRESS = 3;
export const MAX_FAIL_STREAK = 2;
/**
 * Turns in a row whose task_finish was refused for unread input, the unread
 * count never going down, after which the next turn's task_finish goes
 * through anyway (the unread input is quoted in its report, and stays owed).
 */
export const MAX_FINISH_REFUSALS = 3;
/** The fallback send of an unanswered owner message is cut at this length. */
const FALLBACK_MAX = 3500;
const SECRETS_UNKNOWN = "Tomo can't check the text against the credentials it holds: the credential broker is off (credentialBroker.enabled) or hasn't loaded them yet";
/** A cloud task's message named a file or a sticker. */
const NO_CLOUD_FILES = "files and stickers can't be sent from the cloud sandbox. Put what matters in the text and send it again with no \"MEDIA:\" or \"STICKER:\" in it.";
/** A turn whose result could not be written: how soon the task gets its next turn. */
export const SETTLE_RETRY_MS = 60_000;
/** Turns held while the session registry cannot be read: how soon it is looked at again. */
export const REGISTRY_RECHECK_MS = 60_000;
/** How long past its window's reset a usage pause is let go (armQuotaResume). */
const QUOTA_RESUME_SLACK_MS = 60_000;
/** The longest delay setTimeout takes. */
const MAX_TIMER_MS = 2 ** 31 - 1;
/** Default of `subsessions.quotaPauseAtPct`: at this share of the fuller quota window, a task's own turns pause for the owner. */
export const QUOTA_PAUSE_PERCENT = 85;
/** Open tasks one group may hold when it is not the owner's equal (`groupPolicies` `subsessions`); it never takes the last of `maxOpen` either. */
export const GROUP_MAX_OPEN = 2;

/** How much of each unanswered message a failure notice quotes. */
const UNANSWERED_EXCERPT = 300;
const UNANSWERED_MAX = 5;
/** How much of an undelivered message the next turn is shown. */
const LOST_ANSWER_EXCERPT = 1500;
const ACTIVITY_NOTE_EXCERPT = 1500;
/** A forced task_finish's notice (at the top of its report, inside the note's excerpt) lists this many unread inputs… */
const UNREAD_AT_FINISH_LISTED = 3;
/** …each cut to this length. */
const UNREAD_AT_FINISH_SUMMARY = 80;
/** The unread inputs quoted in full at the end of a forced report, together, up to this length. */
const UNREAD_AT_FINISH_FULL_MAX = 20000;
/** What an owner message keeps in the conversation log. */
const CONVERSATION_TEXT_MAX = 4000;
/** While a task's turn runs, how often its `activeSeenAt` is refreshed. */
export const ACTIVE_HEARTBEAT_MS = 60_000;

/**
 * Models a task may use: aliases opus / sonnet / fable, or any full id that is not a Haiku model.
 * `acceptProviderModel` is asked about any other name and says whether it is a
 * `provider/model` id this task may run on; without it none is.
 */
export function validateTaskModel(model: string, acceptProviderModel?: (model: string) => boolean): string | null {
  const name = model.trim();
  if (!name) return "model is empty";
  if (/haiku/i.test(name)) return "Haiku is not offered for sub-sessions: a sub-session means a long task, and the savings don't cover the rework. Use sonnet for routine work.";
  if (name in MODEL_ALIASES || /^claude-/.test(name)) return null;
  if (acceptProviderModel?.(name)) return null;
  return `unknown model "${name}"; use opus, sonnet or fable`;
}

/** A model for an agent CLI task (backend acp): the agent's own id, passed to it as is (it says whether it takes it). */
export function validateAgentModel(model: string): string | null {
  const name = model.trim();
  if (!name) return "model is empty";
  return /^[A-Za-z0-9][A-Za-z0-9._:/[\]-]{0,99}$/.test(name) ? null : `"${name}" does not look like a model id`;
}

/**
 * What the service keeps about a task's turn in flight. One object per turn,
 * set when the driver starts the turn and dropped in its `finally`: nothing
 * of a turn outlives it (invariant S8). A call that arrives with no driver
 * turn running (a background turn) finds none.
 */
interface TurnInFlight {
  /** Which turn it is: two turns that carry the same seq still differ. */
  serial: number;
  /** The highest input seq the turn carries (0: none). */
  through: number;
  /** The turn is a retry (PlannedTurn.retry). */
  retry: boolean;
  /** An interrupt may stop it (not a compact). */
  interruptible: boolean;
  /** An interrupt stopped it, or is stopping it (see TaskTurnOutcome.interrupted). */
  interrupted: boolean;
  /** The message notes the turn already wrote or matched (see handToMain). */
  notesUsed: Set<string>;
  /** The panel answers the turn has already matched as repeats, by their time (see keepInPanel). */
  panelRepeatsUsed: Set<number>;
}

/**
 * What a task did since its turn began, read when the turn is settled
 * (afterTurn). Dropped when the driver starts a turn and when it settles
 * one. Unlike TurnInFlight it is kept by task, not by turn: the task's tools
 * also add to it in a background turn, and the next driver turn starts clean.
 */
interface TurnTally {
  /** Tool calls seen. */
  tools: number;
  /** The plan, the checkpoint or an update changed. */
  progressChanged: boolean;
  /** It spoke outward (reply / notify / ask / finish). */
  spoke: boolean;
  /**
   * Messages it sent that could not be delivered, by their text: the turn's
   * result keeps the inputs it carried (a completed turn whose answer was
   * lost is not an answered turn). Only a later send of the SAME text clears
   * one: a send of anything else answers something else, and leaves the lost
   * one lost.
   */
  undelivered: Set<string>;
}

interface PlannedTurn {
  kind: "compact" | "wake" | "continue";
  prompt: string;
  /**
   * The highest input seq this turn carries (0: none). Held in memory only:
   * the inputs stay on the record until the write that records this turn's
   * result removes them.
   */
  throughSeq: number;
  /** Carries the post-compact reminder: does not count as progress or as no progress. */
  afterCompact: boolean;
  /** The task's count of SDK auto-compactions in this process when it was planned (autoCompacts). */
  autoCompactsSeen?: number;
  /**
   * Carries the owner's own words (a message to the task, or theirs attached
   * to a relay), by each input's stored origin: text the task wrote but did
   * not send goes to them as its answer (fallback send).
   */
  fromOwner: boolean;
  /**
   * Carries a message the owner wrote to the task itself (/s, a reply, the
   * panel): a turn that says nothing at all keeps it for the next turn. Words
   * of theirs passed on in a relay ("keep going") may need no answer.
   */
  ownerMessage: boolean;
  resume: boolean;
  /**
   * Runs again what an earlier turn may have done (inputs that may have been
   * seen, or a resume after a cut-short turn): what it hands the main
   * session may repeat what that turn handed over.
   */
  retry?: boolean;
  start: boolean;
  /**
   * A cloud task's turn with nothing new to send (what it carries already
   * reached the remote session): the backend picks the remote work up and
   * sends nothing.
   */
  resumeOnly?: boolean;
  /** A cloud task: the newest owner input seq that approves a budget raise in this turn. */
  approvalSeq?: number;
}

export { NOTIFY_WAKE_WINDOW_MS } from "./notify-wake.js";

/**
 * The sub-session state machine at work: spawn, the scheduler, the per-task
 * driver that runs turns and decides what follows each one, the task's own
 * tool calls, cron wakes, restart recovery and the startup reconcile.
 *
 * Every status change goes through `store.transition` (see state-machine.ts).
 * Runtime facts — which task has a driver running, tool calls seen in the
 * current turn, whether a "continue" is owed — live here in memory and are
 * never persisted: after a restart, the persisted lifecycle plus
 * `resumeNeeded` is all that is needed.
 */
export class SubsessionService {
  private readonly driving = new Set<string>();
  /** Cloud tasks whose remote session is being deleted. */
  private readonly releasing = new Set<string>();
  private readonly continueOwed = new Set<string>();
  /** Per task, what it did since its turn began (see TurnTally). */
  private readonly tally = new Map<string, TurnTally>();
  private sweepTimer?: NodeJS.Timeout;
  /** Handing a finished task's report to its owning session (report-delivery.ts). */
  private readonly reports = new ReportDelivery({
    deps: () => this.deps,
    outward: (effect) => this.outward(effect),
    safeGet: (id) => this.safeGet(id),
  });
  /** Per task, its turn in flight (see TurnInFlight): set when the driver starts the turn, gone when it ends. */
  private readonly inflight = new Map<string, TurnInFlight>();
  /** Tasks whose last turn did not complete (its start or "continue" runs again, with no input to mark it). */
  private readonly lastTurnFailed = new Set<string>();
  /** How often a task's unprompted messages may wake the main session (notify-wake.ts). */
  private readonly notifyWakes = new NotifyWakeLimiter({
    now: () => this.now(),
    open: () => this.open,
    hasPendingNote: (parentKey, match) => this.deps.hasPendingNote(parentKey, match),
    wakeForMessages: (parentKey) => this.wakeForMessages(parentKey),
  });
  private turnSerial = 0;
  /**
   * task_finish refused for unread input, per task (runtime only): in how
   * many turns in a row, the last refused turn, and how much was unread then.
   * A turn of the task's own that ends with no refusal clears it; a compact
   * turn leaves it as it is (it is not the task choosing not to finish, and
   * with a compact before every turn the streak would never reach its
   * limit). Only the driver's turns count: a refusal outside one (a
   * background turn) neither counts nor clears it.
   */
  private readonly finishRefusals = new Map<string, { turns: number; turn: number; unread: number }>();
  private cronRecheckTimer?: NodeJS.Timeout;
  private externalWaitTimer?: NodeJS.Timeout;
  /** The reminder that an idle task's prompt cache is about to expire (idle-reminder.ts). */
  private readonly idleReminder = new IdleReminder({
    deps: () => this.deps,
    now: () => this.now(),
    ready: () => this.open && this.available() && !this.deps.isStopping(),
    isIdle: (record) => this.isIdle(record),
    harnessCompact: (record) => this.traitsOf(record).harnessCompact,
    compactRequested: (id) => this.compactRequested.has(id),
    outward: (effect) => this.outward(effect),
    safeGet: (id) => this.safeGet(id),
    safely: (fn, what) => this.safely(fn, what),
    withdrawMessageNote: (parentKey, match) => this.withdrawMessageNote(parentKey, match),
    wakeForMessages: (parentKey) => this.wakeForMessages(parentKey),
  });
  /**
   * task_compact asked for a `/compact` of these tasks, with the context
   * reading before it and the reason given: plan() gives each one a compact
   * turn even with nothing else owed. In memory: a restart drops it (the
   * cache it was meant to use is gone by then too).
   */
  private readonly compactRequested = new Map<string, { before?: number; reason?: string }>();
  /** Finished tasks whose messages wait for a slot, for the log only. */
  private readonly slotWaits = new SlotWaitLog(() => this.now());
  /**
   * Per task, the SDK auto-compactions noted in this process whose task-record
   * reminder no turn has carried to its end yet (noteAutoCompaction). Also
   * owed when writing postCompactReminder failed, and across background turns
   * the driver never settles. A turn clears it only when no new one came
   * during it (afterTurn compares the count). In memory: a restart keeps only
   * what reached the record.
   */
  private readonly autoCompacts = new Map<string, number>();
  /**
   * Inputs a completed turn carried whose result could not be written: they
   * are still on the record, and the next turn in this process says they may
   * have been acted on. (After a restart, recovery marks them on disk.)
   */
  private readonly unsavedSeen = new Map<string, number>();
  /** Tasks whose last result could not be written: no turn until the retry timer. */
  private readonly settleTimers = new Map<string, NodeJS.Timeout>();
  /** Per task paused for usage: the timer that lets it go on once that window resets (see armQuotaResume). */
  private readonly quotaResumeTimers = new Map<string, NodeJS.Timeout>();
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
  /** The quota samples could not be read last time: logged once per failing stretch. */
  private quotaReadFailing = false;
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
  /**
   * Tasks the owner started themselves (`/s <id> start`) whose first turn has
   * not run yet: that turn is the owner's word, so it passes the cap and the
   * quota gate like a turn carrying their message.
   */
  private readonly ownerStarted = new Set<string>();
  /** Outward effects (notices, wakes) recovery produced before start(): sent once the channels are up. */
  private live = false;
  private deferred: Array<() => void> = [];
  /**
   * The table as read at start: the primary read cleanly ("ok"), or none yet
   * ("missing"), and not marked untrusted. The precondition for any
   * destructive cleanup in this process (see mayCleanUp). False after a
   * `.bak` recovery or a lost table.
   */
  private trustedAtStart = false;
  private startState?: ReturnType<SubsessionStore["state"]>;
  /** The table could not be read at start: the feature stays off until the next start. */
  private broken = false;

  /**
   * Every backend a record can name, by `SubsessionRecord.backend` (unset:
   * local). A new kind is one more entry here; what the service needs to
   * know about it beyond the TaskBackend calls is its `traits`.
   */
  private readonly backends: Record<TaskBackendKind, () => TaskBackend>;
  /** The local backend for a task whose session runs on OpenCode: the same session plumbing, other traits. */
  private readonly opencodeLocal: TaskBackend;

  constructor(private readonly deps: SubsessionServiceDeps) {
    const local = new LocalBackend(deps);
    // Its conversation is an OpenCode one: the registry's Claude-only answer would call it gone.
    this.opencodeLocal = new LocalBackend({ ...deps, hasSdkSession: (key) => deps.opencode?.hasSession(key) === true }, OPENCODE_TRAITS);
    this.backends = {
      local: () => local,
      managed: () => this.deps.managedBackend?.() ?? MANAGED_OFF,
      acp: () => this.deps.acpBackend?.() ?? ACP_OFF,
    };
  }

  /**
   * The backend a task's turns run on: the record says, set at spawn. A name
   * it does not know runs locally, as before there was a table. A local task
   * whose session the manager builds on OpenCode gets that runtime's traits.
   */
  private backendFor(record: Pick<SubsessionRecord, "id" | "sessionKey"> & { backend?: SubsessionRecord["backend"] }): TaskBackend {
    const pick = Object.hasOwn(this.backends, record.backend ?? "local") ? this.backends[record.backend ?? "local"] : this.backends.local;
    if (pick === this.backends.local && this.runsOnOpencode(record)) return this.opencodeLocal;
    return pick();
  }

  /**
   * Is this local task's session built on OpenCode? Asked of the same
   * selector the session manager asks (`deps.opencode.runsTask`), with the
   * model as its turns resolve it. False with no record, and, before anything
   * about the task is read, while the switch is off.
   */
  private runsOnOpencode(record: Pick<SubsessionRecord, "id" | "sessionKey">): boolean {
    const opencode = this.deps.opencode;
    if (!opencode?.enabled()) return false;
    const full: Pick<SubsessionRecord, "parentKey" | "model"> | undefined = "parentKey" in record && typeof record.parentKey === "string"
      ? record as Pick<SubsessionRecord, "parentKey" | "model">
      : this.safeGet(record.id);
    if (!full) return false;
    return opencode.runsTask({ sessionKey: record.sessionKey, parentKey: full.parentKey, model: this.modelOf(full) });
  }

  /**
   * A local task's model, checked for spawn: a `provider/model` id is
   * accepted only when the OpenCode runtime may run a task of `parentKey` on
   * it. With the switch off the answer is validateTaskModel's alone, so such
   * an id is an unknown model, as before there was a second runtime.
   */
  private localModelProblem(parentKey: string, model: string): string | null {
    const opencode = this.deps.opencode?.enabled() ? this.deps.opencode : undefined;
    if (!opencode) return validateTaskModel(model);
    const name = model.trim();
    if (!isProviderModelId(name)) return validateTaskModel(model);
    const refusal = opencode.spawnRefusal(parentKey, name);
    return refusal === null ? null : `${name} can't run this task: ${refusal.reason}. Use opus, sonnet or fable.`;
  }

  /**
   * A local task spawned with no model runs on `subsessions.defaultModel`.
   * When that is a `provider/model` id the selector would put on OpenCode but
   * that cannot run there, the task is refused as one naming it would be. An
   * id the selector turns down (a group's task) is not: such a session runs
   * on Claude's default model, with one log line. Nothing is asked while the
   * switch is off, or for a default that is not such an id.
   */
  private defaultModelProblem(parentKey: string): string | null {
    const opencode = this.deps.opencode?.enabled() ? this.deps.opencode : undefined;
    const name = this.deps.config().defaultModel?.trim();
    if (!opencode || !name || !isProviderModelId(name)) return null;
    const refusal = opencode.spawnRefusal(parentKey, name);
    return refusal === null || refusal.claude ? null : `${name} (subsessions.defaultModel) can't run this task: ${refusal.reason}. Give it model opus, sonnet or fable.`;
  }

  /** What the task's backend is like (see BackendTraits). */
  private traitsOf(record: Pick<SubsessionRecord, "id" | "sessionKey"> & { backend?: SubsessionRecord["backend"] }): BackendTraits {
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

  spawn(parentKey: string, input: { title: string; brief: string; quote?: string[]; model?: string; effort?: string; backend?: "local" | "managed" | "acp"; budgetCents?: number; repo?: RepoSpawn; agent?: string; cwd?: string; readOnly?: boolean }): SpawnResult {
    if (!this.available()) return { ok: false, error: "Sub-sessions are not available right now." };
    const cfg = this.deps.config();
    if (input.model !== undefined) {
      // An agent CLI names its own vendor's models.
      const problem = input.backend === "acp"
        ? validateAgentModel(input.model)
        : input.backend === undefined || input.backend === "local" ? this.localModelProblem(parentKey, input.model) : validateTaskModel(input.model);
      if (problem) return { ok: false, error: problem };
    } else if (input.backend === undefined || input.backend === "local") {
      const problem = this.defaultModelProblem(parentKey);
      if (problem) return { ok: false, error: problem };
    }
    let managed: CreateTaskInput["managed"];
    let acp: CreateTaskInput["acp"];
    if (input.repo && input.backend !== "managed") return { ok: false, error: "A repository is only for a cloud task (backend \"managed\")." };
    // No message of a group that is not the owner's equal is the owner's own words (task_spawn refuses it there too).
    if (input.quote?.length && isGroupSessionKey(parentKey) && !this.deps.ownerEquivalentScope?.(parentKey)) {
      return { ok: false, error: "A quote is the owner's own words, and no message of this group counts as that. Put what was asked into the brief instead." };
    }
    if ((input.agent !== undefined || input.cwd !== undefined || input.readOnly !== undefined) && input.backend !== "acp") return { ok: false, error: "agent, cwd and read_only are only for an agent CLI task (backend \"acp\")." };
    if (input.backend === "acp") {
      if (!this.deps.acpBackend?.() || !this.deps.acpPlace) return { ok: false, error: "Agent CLI tasks are off: they need acp.enabled in the config." };
      // Outside every hook Tomo has on a Claude session (memory guard, group privacy): the owner's own tasks only.
      // A `groupFullAccess` group has the owner's reach (permissions/group-policy.ts).
      if (!isDmSessionKey(parentKey) && !this.deps.ownerEquivalentScope?.(parentKey)) return { ok: false, error: "An agent CLI task can only be started from the owner's own conversation." };
      if (!input.agent) return { ok: false, error: "An agent CLI task needs `agent` (one of acp.agents)." };
      // The brief goes to the agent's vendor, and stays in its history.
      const problem = this.cloudTextProblem([input.title, input.brief, ...(input.quote ?? [])]);
      if (problem?.reason === "unchecked") return { ok: false, error: `${SECRETS_UNKNOWN}. Turn it on, or try again in a minute.` };
      if (problem) return { ok: false, error: `The brief holds ${problem.what}. An agent CLI task's brief goes to the agent's vendor: take it out and spawn again.` };
      const place = this.deps.acpPlace(input.agent, input.cwd, input.readOnly);
      if (!place.ok) return { ok: false, error: place.error };
      acp = { agent: place.agent, cwd: place.cwd, ...(place.scratch ? { scratch: true } : {}), ...(place.readOnly ? { readOnly: true } : {}) };
    }
    if (input.backend === "managed") {
      // Billed to the API key, and its repository work uses the owner's token: the owner's tasks (and an owner's equal's) only.
      if (!isDmSessionKey(parentKey) && !this.deps.ownerEquivalentScope?.(parentKey)) return { ok: false, error: "A cloud task can only be started from the owner's own conversation." };
      const limits = this.deps.managedLimits?.();
      if (!limits || !this.deps.managedBackend?.()) {
        return { ok: false, error: "Cloud tasks are off: they need managedAgents.enabled in the config and an Anthropic API key in the keychain." };
      }
      // The brief leaves this machine and stays on Anthropic's servers until the task ends.
      const problem = this.cloudTextProblem([input.title, input.brief, ...(input.quote ?? [])]);
      if (problem?.reason === "unchecked") return { ok: false, error: `${SECRETS_UNKNOWN}. Turn it on, or try again in a minute.` };
      if (problem) {
        return { ok: false, error: `The brief holds ${problem.what}. A cloud task's brief leaves this machine and is kept on Anthropic's servers, and the task can't use your credentials anyway: take it out and spawn again.` };
      }
      const cap = input.budgetCents ?? limits.budgetCents;
      if (!Number.isFinite(cap) || cap < 1 || cap > limits.budgetCents) {
        return { ok: false, error: `A cloud task's budget is more than $0 and at most $${(limits.budgetCents / 100).toFixed(2)} (managedAgents.perTaskBudgetUsd).` };
      }
      managed = {
        budgetCents: Math.floor(cap),
        // A write task's one branch, named from its id and title.
        ...(input.repo ? { repo: { ...input.repo, ...(input.repo.access === "write" ? { pushBranch: (id: string) => pushBranchFor(id, input.title) } : {}) } } : {}),
      };
    }
    const openTasks = this.store.list().filter((t) => OPEN_STATUSES.has(t.status));
    const open = openTasks.length;
    if (open >= cfg.maxOpen) {
      return { ok: false, error: `${open} sub-sessions are already open (limit ${cfg.maxOpen}). Finish or cancel one first.` };
    }
    // A group that is not the owner's equal (`subsessions`) must not fill the slots the owner's own work needs.
    if (isGroupSessionKey(parentKey) && !this.deps.ownerEquivalentScope?.(parentKey)) {
      const own = openTasks.filter((t) => t.parentKey === parentKey).length;
      if (own >= GROUP_MAX_OPEN) return { ok: false, error: `This group already has ${own} open sub-sessions (at most ${GROUP_MAX_OPEN} for a group). Finish or cancel one first.` };
      if (open >= cfg.maxOpen - 1) return { ok: false, error: `${open} sub-sessions are already open, and the last slot (limit ${cfg.maxOpen}) is kept for the owner. Finish or cancel one first.` };
    }
    // A new id must not land on a task session the registry still links
    // (a lost table, say): the new task would resume that conversation's
    // history. From an unreadable registry nothing is known about those, so
    // no new id is given out at all, and the caller is told so.
    if (!this.reserveRegistryIds()) {
      return { ok: false, error: "The session registry can't be read right now, so no new sub-session can be started safely. Try again later." };
    }
    const record = this.store.create({
      parentKey, title: input.title, brief: input.brief,
      ...(input.quote ? { quote: input.quote } : {}),
      ...(input.model ? { model: input.model.trim() } : {}),
      ...(input.effort ? { effort: input.effort } : {}),
      ...(managed ? { managed } : {}),
      ...(acp ? { acp } : {}),
    });
    this.backendFor(record).ensureSession(record);
    this.schedule();
    return { ok: true, record: this.store.get(record.id) ?? record };
  }

  /**
   * Moves the next id past every task session the registry links. False when
   * the registry can't be read (or the reservation can't be written): no new
   * id may be given out then.
   */
  private reserveRegistryIds(): boolean {
    try {
      if (!this.deps.registryReadable()) return false;
      const highest = Math.max(0, ...this.deps.registryTaskKeys().map(taskNumber));
      if (highest >= this.store.read().nextId) this.store.reserveIdsThrough(highest);
      return true;
    } catch (err) {
      log.error({ err }, "Could not reserve sub-session ids past the registry's task sessions");
      return false;
    }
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
    this.releaseRemote(outcome.record);
    this.schedule();
    return outcome;
  }

  /**
   * The owner did what a finished task's report asked of them, or says it no
   * longer needs doing (`/s <id> done`, or task_done from the owning
   * session): the task stops showing as "Needs you". `scope` is the session
   * that asked; a task of another scope is unknown here. `report` is the
   * report seq the owner answered (task_done carries the one its note
   * named): a newer report's ask is never cleared by an answer to an older
   * one (reason "newer", with the record). Without it (a bare `/s <id> done`)
   * it is report 1: what the owner saw when they typed it is not known, so
   * once a task has sent a second report the number has to be given.
   * Not a transition: the task stays finished, and archives like any other.
   */
  markDone(scope: string, id: string, report?: number): { ok: true; record: SubsessionRecord } | { ok: false; reason: "unknown" | "nothing" | "unreadable" } | { ok: false; reason: "newer"; record: SubsessionRecord } {
    if (!this.available()) return { ok: false, reason: "unreadable" };
    const record = this.store.get(id);
    if (!record || record.parentKey !== scope) return { ok: false, reason: "unknown" };
    if (!needsOwner(record)) return { ok: false, reason: "nothing" };
    // Under the lock, and only the ask of the report the owner answered: a
    // task_finish that landed since is a new report (a new reportSeq) whose
    // ask they have not answered, even when its words are the same.
    const seq = report ?? 1;
    // A number past the latest report answers nothing the task asked.
    if (seq > reportNumber(record)) return { ok: false, reason: "nothing" };
    if (reportNumber(record) !== seq) return { ok: false, reason: "newer", record };
    let cleared = false;
    let newer = false;
    const updated = this.store.update(id, (r) => {
      if (r.status !== "finished" || !r.ownerAction) return;
      if (reportNumber(r) !== seq) { newer = true; return; }
      delete r.ownerAction;
      delete r.ownerActionAt;
      cleared = true;
    });
    if (updated && newer) return { ok: false, reason: "newer", record: updated };
    if (!updated || !cleared) return { ok: false, reason: "nothing" };
    log.info({ id }, "Sub-session marked done by the owner");
    return { ok: true, record: updated };
  }

  /**
   * The owning session puts a finished task back under "Needs you"
   * (task_needs_owner): the owner's message took it out, but what its report
   * asked is not done, or something else is now theirs to do. Its latest
   * report keeps its number (its note and the kept earlier reports are matched
   * by it), so a Done already on its way when this lands clears it: that is
   * the owner saying it is handled. Refused while an ask stands (`asks`).
   */
  putBackAsk(scope: string, id: string, action: string): { ok: true; record: SubsessionRecord } | { ok: false; reason: "unknown" | "unreadable" | "empty" } | { ok: false; reason: "status" | "asks"; record: SubsessionRecord } {
    if (!this.available()) return { ok: false, reason: "unreadable" };
    const record = this.store.get(id);
    if (!record || record.parentKey !== scope) return { ok: false, reason: "unknown" };
    const ask = oneLine(action, OWNER_ACTION_MAX);
    if (!ask) return { ok: false, reason: "empty" };
    let refused: "status" | "asks" | undefined;
    const updated = this.store.update(id, (r) => {
      refused = r.status !== "finished" ? "status" : needsOwner(r) ? "asks" : undefined;
      if (refused) return;
      const now = this.now();
      r.ownerAction = ask;
      r.ownerActionAt = now;
      // Newer than any copy of the task a client holds from its Done, within the same millisecond too.
      r.lastActivityAt = Math.max(now, r.lastActivityAt + 1);
      (r.updates ??= []).push({ at: now, text: oneLine(ownerT("subsessions")("askPutBack", { action: ask }), PROGRESS_TEXT_MAX), kind: "release" });
    });
    if (!updated) return { ok: false, reason: "unknown" };
    if (refused) return { ok: false, reason: refused, record: updated };
    log.info({ id }, "The main session put a sub-session back under Needs you");
    return { ok: true, record: updated };
  }

  /**
   * The owner checked a table recovered from its backup (or found missing
   * tasks) and says it is right (`/s trust`). Every `restored` mark and the
   * table's `untrusted` mark go, and the registry task sessions the table
   * does not know are let go (unlinked; their transcripts stay on disk),
   * which is what the recovery notice said this would do. Refused while the
   * session registry cannot be read: which entries the table does not know
   * would be a guess.
   */
  trust(): { ok: true; unlinked: number; failed: number } | { ok: false; reason: "unreadable" | "registry" | "nothing" } {
    if (!this.available()) return { ok: false, reason: "unreadable" };
    if (!this.deps.registryReadable()) return { ok: false, reason: "registry" };
    let orphans: string[];
    try {
      const table = this.store.read();
      const known = new Set(table.tasks.map((t) => t.sessionKey));
      orphans = this.deps.registryTaskKeys().filter((k) => !known.has(k));
      // Their ids stay given out: a later task never reuses one.
      const highest = Math.max(0, ...orphans.map(taskNumber));
      if (highest >= table.nextId) this.store.reserveIdsThrough(highest);
      if (!this.store.trust()) return { ok: false, reason: "nothing" };
    } catch {
      return { ok: false, reason: "unreadable" };
    }
    this.trustedAtStart = true;
    // Archiving and forgetting wait for the next start all the same: the
    // startup hook did not run on a table it could not trust.
    let unlinked = 0;
    let failed = 0;
    for (const key of orphans) {
      log.warn({ key }, "The owner trusted the recovered task table; unlinking a registry task session it does not know");
      try {
        this.deps.unlinkRegistryEntry(key);
        unlinked += 1;
      } catch (err) {
        // Tried again at the next start (an unknown entry next to a trusted table).
        failed += 1;
        log.error({ err, key }, "Sub-session unlink orphan failed");
      }
    }
    log.info({ unlinked, failed }, "The owner trusted the sub-session table again");
    return { ok: true, unlinked, failed };
  }

  /** Whether the table is marked as possibly missing tasks or stale (see `SubsessionTable.untrusted`), so cleanup waits for `/s trust`. */
  untrusted(): boolean {
    try { const table = this.store.read(); return !!table.untrusted || table.tasks.some((t) => t.restored); } catch { return false; }
  }

  /** Why these words may not go to a cloud task: they hold a secret (`what`), or the stored credentials to check them for are not known. */
  private cloudTextProblem(texts: readonly string[]): { reason: "secret"; what: string } | { reason: "unchecked" } | undefined {
    if (this.deps.managedSecretsKnown?.() === false) return { reason: "unchecked" };
    const what = findSecret(texts);
    return what ? { reason: "secret", what } : undefined;
  }

  /** The owning session passes something on. */
  relay(id: string, text: string, ownerMessages: readonly OwnerTurnMessage[] = [], opts: { interrupt?: boolean } = {}): TransitionOutcome & { held?: "answer" | "paused"; released?: MainRelease; interrupted?: boolean; kept?: "secret" | "unchecked" } {
    if (!this.available()) return { ok: false, from: null };
    const target = this.store.get(id);
    if (target?.backend === "managed" || target?.backend === "acp") {
      const problem = this.cloudTextProblem([text, ...ownerMessages.map((m) => m.text)]);
      if (problem) {
        return { ok: false, from: target.status, record: target, kept: problem.reason, refused: problem.reason === "secret"
          ? `it holds ${problem.what}, and what ${target.backend === "acp" ? "an agent CLI task is told goes to the agent's vendor" : "a cloud task is told leaves this machine"}. Take it out and send it again`
          : `${SECRETS_UNKNOWN}. Turn it on, or try again in a minute` };
      }
    }
    // The turn to interrupt is the one running before this input lands: the
    // delivery can start a new turn (carrying it), which must not be stopped.
    const running = opts.interrupt ? this.inflight.get(id) : undefined;
    const inFlight = running?.interruptible ? running : undefined;
    if (ownerMessages.length === 0) {
      // A pause the harness made at one of its limits (usage, time on its
      // own, no progress, failing turns) is there so the owner knows, not to
      // keep the owning session out: it speaks for the owner, and its note
      // lifts the pause, on the record as its doing.
      const released = this.releaseByMain(id, text);
      if (released) return released;
      // Any other wait for the owner ends only with the owner's own words:
      // a question (the session must not answer it for them: a note would
      // only make the task ask again, and the two could go round for good),
      // a stop the owner made, a self-restart, and a wait that recorded
      // nothing (fail closed). The note is kept, held, and goes to the task
      // with the owner's word.
      const held = this.holdForAnswer(id, text);
      if (held) return held;
    }
    // The owning session's own words are a note from it, never the owner's
    // word: only messages the harness copied from the owner's own turn
    // (`ownerMessages`) count as the owner's input, for everything gated on
    // the owner (the wall-clock cap, the quota gate, the handback). A task
    // waiting on a question it handed to the main session is woken either
    // way, and told whether the owner's answer came with it.
    const origin: InputOrigin = ownerMessages.length > 0
      ? { from: "owner", words: ownerMessages.map((m) => m.text).join("\n\n"), saidAt: Math.max(...ownerMessages.map((m) => m.at)) }
      : { from: "main", words: text };
    // Framed as the answer to the question the main session put to the owner
    // (an old record's question sent straight to the owner too). A note
    // with none of the owner's words is the session's own (autonomous) work:
    // it queues a task waiting on something external, never past the cap.
    const outcome = this.deliverInput(id, ownerMessages.length > 0 ? "relay" : "note", (r, answeredAsk) => formatRelayEvent(text, r.askViaMain?.text, ownerMessages, answeredAsk), origin);
    if (!outcome.ok || !opts.interrupt) return outcome;
    return { ...outcome, interrupted: inFlight !== undefined && this.interruptTurn(id, inFlight) };
  }

  /**
   * Stop the task's turn in flight so the input just delivered goes in the
   * next one (task_message's interrupt). The session and what the turn did
   * stay; drive() reads the stopped turn as interrupted (no failure, no
   * pause) and runs the next turn with its inputs and the new one. False
   * when no turn of it runs (the input waits for its turn as usual).
   */
  private interruptTurn(id: string, turn: TurnInFlight): boolean {
    // That turn ended while the input was delivered: nothing to stop.
    if (this.inflight.get(id) !== turn) return false;
    const record = this.safeGet(id);
    const backend = record ? this.backendFor(record) : undefined;
    if (!record || !backend?.interruptTurn) return false;
    turn.interrupted = true;
    backend.interruptTurn(record).then((stopped) => {
      if (!stopped) turn.interrupted = false;
    }, (err) => {
      turn.interrupted = false;
      log.warn({ err, id }, "Could not interrupt a sub-session's turn; the message waits for the next one");
    });
    log.info({ id }, "Interrupting a sub-session's turn for a message from the main session");
    return true;
  }

  /**
   * relay() of a note alone to a task the harness paused at one of its limits
   * (`MAIN_RELEASABLE_PAUSES`): the pause ends and the note goes with the
   * task's next turn. Through the scheduler (`release` → queued): the
   * session's own act takes a slot like its other notes. What made the pause
   * is not left to make it again at once: a time cap counts from here, and a
   * usage pause leaves a `quotaPass`. Undefined when the task is not in such
   * a pause (the caller holds the note or delivers it as usual).
   */
  private releaseByMain(id: string, text: string): (TransitionOutcome & { released?: MainRelease }) | undefined {
    const before = this.store.get(id);
    if (!before || !mainMayRelease(before)) return undefined;
    const kind = before.pausedBy!.kind;
    const why = before.waitingReason;
    const now = this.now();
    const outcome = this.transition(id, "release", {
      reason: `the main session lifted the pause${why ? ` (${why})` : ""}`,
      expectFrom: ["waiting"],
      guard: (r) => (mainMayRelease(r) ? inputQueueFull(r) : NOT_RELEASABLE),
      patch: (r) => {
        appendInput(r, formatReleaseEvent(text, why), { from: "main", words: text });
        if (kind === "active_hours_cap") r.activeAtOwnerInputMs = activeTotalMs(r, now);
        grantQuotaPass(r, now);
        // A fresh count: the note tells it how to go on, and one quiet turn
        // must not pause it again at once.
        if (kind === "no_progress") r.turnsWithoutProgress = 0;
        // Where the owner looks ("Decisions and updates"): who let it go on.
        (r.updates ??= []).push({ at: now, text: ownerT("subsessions")("releasedByMain"), kind: "release" });
      },
    });
    if (!outcome.ok) return outcome.refused === NOT_RELEASABLE ? undefined : outcome;
    log.info({ id, kind, why }, "The main session lifted a sub-session's pause");
    this.safely(() => this.schedule(), "schedule after a lifted pause");
    return { ...outcome, record: this.safeGet(id) ?? outcome.record, released: { kind, ...(why ? { reason: why } : {}) } };
  }

  /** relay() of a note alone to a task waiting for the owner: kept for the owner's wake ("answer" to a recorded question, else "paused"); undefined when the task is not waiting for the owner. */
  private holdForAnswer(id: string, text: string): (TransitionOutcome & { held: "answer" | "paused" }) | undefined {
    let refused: string | undefined;
    let held: "answer" | "paused" | undefined;
    const record = this.store.update(id, (r) => {
      if (r.status !== "waiting" || r.waitingOn !== "owner") return;
      held = r.askViaMain ? "answer" : "paused";
      refused = inputQueueFull(r, PENDING_INPUT_OWNER_RESERVE);
      if (refused) return;
      holdInput(r, formatRelayEvent(text), { from: "main", words: text });
    });
    if (!record || !held) return undefined;
    if (refused) return { ok: false, from: record.status, record, refused, held };
    log.info({ id, held }, "A note from the main session to a sub-session waiting for the owner; kept for their wake");
    return { ok: true, changed: false, from: record.status, record, held };
  }

  /**
   * The owner wrote to a task (`/s <id> …`, or the web task panel).
   * `scope` is the session the owner wrote from: a task owned by
   * another scope is unknown here. `messageId` dedups a replayed delivery.
   * The message is on disk (the task's pendingInput) when this returns ok.
   * `also` runs inside that same write (a throw from it fails the delivery:
   * nothing is written).
   */
  ownerMessage(scope: string, id: string, text: string, opts: { messageId?: string; files?: string[]; source?: "panel"; saidAt?: number; also?: () => void } = {}): OwnerMessageResult {
    // Not before restart recovery is done (the caller checks available() too).
    if (!this.available()) return { ok: false, reason: "unreadable" };
    let record: SubsessionRecord | undefined;
    try {
      record = this.store.get(id);
    } catch {
      return { ok: false, reason: "unreadable" };
    }
    if (!record || record.parentKey !== scope) return { ok: false, reason: "unknown" };
    if (TERMINAL_STATUSES.has(record.status)) return { ok: false, reason: "ended" };
    if (opts.messageId && record.ownerMessageIds.includes(opts.messageId)) return { ok: true, record, duplicate: true };
    // What a cloud task (or an agent CLI task) is told leaves this machine, as its brief did.
    const problem = record.backend === "managed" || record.backend === "acp" ? this.cloudTextProblem([text]) : undefined;
    if (problem) return { ok: false, reason: problem.reason };
    let outcome: TransitionOutcome;
    try {
      outcome = this.deliverInput(id, "owner_message", (_r, answeredAsk) => formatOwnerMessageEvent(text, opts.files, answeredAsk),
        { from: "owner", words: ownerWords(text, opts.files), ...(opts.source ? { source: opts.source } : {}), saidAt: opts.saidAt ?? this.now() }, (r, answeredAsk) => {
        if (opts.messageId) r.ownerMessageIds.push(opts.messageId);
        pushConversation(r, { at: this.now(), from: "owner", kind: "message", text: truncate(text.trim(), CONVERSATION_TEXT_MAX),
          ...(answeredAsk ? { answeredAsk } : {}),
          ...(opts.files && opts.files.length > 0 ? { files: opts.files.length } : {}) });
        // In the task's own write (one database transaction): the caller's
        // companion write (the inbox closing the message's record) commits
        // with the message, or neither does.
        opts.also?.();
      });
    } catch {
      return { ok: false, reason: "unreadable" };
    }
    if (!outcome.ok) return { ok: false, reason: outcome.refused ? "full" : "ended" };
    return { ok: true, record: outcome.record, duplicate: false };
  }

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

  /** A message sent as unprompted news, whatever the turn carries (no tool calls this; task_reply picks the kind). */
  async notify(key: string, text: string): Promise<SpeakResult> {
    return this.speak(key, "notify", text);
  }

  /**
   * task_reply, the task's one way to speak: an answer when the turn in
   * flight carries a message the owner wrote to it, otherwise a message it
   * sends unprompted (notify). Which one decides only the note's heading
   * and whether an answer to a panel message stays in the panel.
   */
  async reply(key: string, text: string): Promise<SpeakResult> {
    const record = this.safeByKey(key);
    return this.speak(key, record && this.answersOwner(record) ? "reply" : "notify", text);
  }

  /**
   * task_ask: a question only the owner can answer. Sent first, then the
   * task waits for the owner (nothing autonomous wakes it). A send that
   * failed leaves the status as it was, so the task can try again.
   */
  async ask(key: string, question: string): Promise<SpeakResult> {
    const record = this.store.byKey(key);
    if (!record) return { ok: false, error: "No task record for this session." };
    if (record.status !== "active" && record.status !== "waiting") {
      return { ok: false, error: `task_ask needs an active task; this one is ${record.status}. Use task_reply to answer the owner, or task_reopen first.` };
    }
    // Input this turn does not carry — the owner's answer that arrived while
    // the question was being sent, or anything that was already waiting
    // before the ask — is pending, and its kick() found this turn running.
    // Waiting now would strand it (nothing autonomous wakes waiting(owner)),
    // so the guard, judged under the lock, keeps the task as it is and that
    // input is its next turn.
    const guard = (r: SubsessionRecord) => (r.pendingInput.some((i) => i.seq > (this.inflight.get(r.id)?.through ?? 0))
      ? "input is pending that this turn does not carry" : undefined);
    if (!this.traitsOf(record).localFiles && hasAttachmentTag(question)) return { ok: false, error: NO_CLOUD_FILES };
    return this.askViaMain(record, question.trim(), guard);
  }

  /**
   * The question's note and the wait on it go
   * together, in ONE database transaction (the pending notes and the task
   * table share tomo.db): a task never waits on a question nobody holds, and
   * no question stands for a task that does not wait on it, whatever crashes
   * when. The wait stores the note's name (`askViaMain`). When the guard
   * refuses the wait (input is pending), the note is rolled back with it:
   * the task reads that input first and asks again if it still needs to.
   */
  private askViaMain(record: SubsessionRecord, question: string, guard: (r: SubsessionRecord) => string | undefined): SpeakResult {
    if (TERMINAL_STATUSES.has(record.status)) return { ok: false, error: `This task is ${record.status}; nothing more is sent.` };
    if (!question) return { ok: false, error: "text is empty" };
    let waiting = false;
    // Runs inside the note's transaction (see handToMain): what the wait
    // ends (an earlier question) is taken back only once both committed.
    let after: (() => void) | undefined;
    const result = this.handToMain(record, "ask", question, (name, at) => {
      const t = this.transitionThen(record.id, "ask", {
        reason: `asked the owner (through the main session): ${truncate(question, 200)}`,
        guard,
        // The main session's task_message with the answer is marked as that answer.
        patch: (r) => { r.askViaMain = { at, text: question, note: name }; },
      });
      waiting = t.outcome.ok;
      after = t.after;
      return t.outcome.ok;
    });
    if (result.ok && waiting) this.safely(() => after?.(), "take back the question an ask replaced");
    if (!result.ok) return result;
    if (!waiting) {
      return { ok: true, via: "main", waiting: false, withdrawn: true };
    }
    this.continueOwed.delete(record.id);
    this.schedule();
    return { ...result, waiting: true };
  }

  private speak(key: string, kind: SpeakKind, text: string): SpeakResult {
    const record = this.store.byKey(key);
    if (!record) return { ok: false, error: "No task record for this session." };
    if (TERMINAL_STATUSES.has(record.status)) return { ok: false, error: `This task is ${record.status}; nothing more is sent.` };
    let body = text.trim();
    if (!body) return { ok: false, error: "text is empty" };
    // A cloud task's files are in its sandbox: a tag would name a file on this
    // machine. Its tools say so; a turn's plain text has nobody to tell.
    if (!this.traitsOf(record).localFiles && hasAttachmentTag(body)) {
      if (kind !== "fallback") return { ok: false, error: NO_CLOUD_FILES };
      body = defuseAttachmentTags(body);
    }
    // An answer to the owner's message from the web task panel stays there.
    // Not one with a file: the panel shows text only, so the main session sends it.
    const via = (kind === "reply" || kind === "fallback") && !/^\s*MEDIA:/m.test(body) && this.answersPanel(record) ? "panel" : "main";
    return via === "panel" ? this.keepInPanel(record, kind, body) : this.handToMain(record, kind, body);
  }

  /**
   * Did the owner write every owner input of the turn in flight in the web
   * task panel? Then the task's answer stays in the panel.
   */
  private answersPanel(record: SubsessionRecord): boolean {
    // Only when all of them came from the panel. Mixed with one from the
    // phone or a relay carrying the owner's words, which answer is which
    // cannot be told, so it goes through the main session.
    const owner = this.ownerInputsInFlight(record);
    return owner.length > 0 && owner.every((i) => i.source === "panel");
  }

  /**
   * Does the turn in flight carry the owner's own words (a message to the
   * task, or a relay with theirs attached, such as their answer to task_ask)?
   * Then task_reply is an answer, not news.
   */
  private answersOwner(record: SubsessionRecord): boolean {
    return this.ownerInputsInFlight(record).length > 0;
  }

  /** The owner's inputs the turn in flight carries. */
  private ownerInputsInFlight(record: SubsessionRecord): SubsessionInput[] {
    const through = this.inflight.get(record.id)?.through;
    if (through === undefined) return [];
    let current: SubsessionRecord | undefined;
    try { current = this.store.get(record.id); } catch { current = record; }
    // From each input's stored origin only, never its text: a direct message
    // and a relay carrying the owner's own words both count; a note the main
    // session wrote itself, or the harness's own input, never does.
    return (current ?? record).pendingInput.filter((i) => i.seq <= through && isOwnerInput(i));
  }

  /**
   * An answer to a panel message: no send. It is
   * recorded in the conversation, which the panel shows, and which the
   * owning session sees through the mirror like any exchange the owner had
   * with the task. A record that cannot be written leaves the answer
   * undelivered (the owner's message stays owed).
   */
  private keepInPanel(record: SubsessionRecord, kind: SpeakKind, body: string): SpeakResult {
    const at = this.now();
    const through = this.inflight.get(record.id)?.through ?? 0;
    let written = false;
    try {
      written = !!this.store.update(record.id, (r) => {
        // A retried turn's same answer is already there: one an earlier
        // attempt wrote while carrying inputs this turn carries again (they
        // are the ones that may have been seen), each used up once per turn,
        // so the same words answering a newer message still show.
        const text = truncate(body, CONVERSATION_TEXT_MAX);
        const first = r.pendingInput.at(0)?.seq ?? Infinity;
        const seenThrough = Math.max(r.seenThrough, this.unsavedSeen.get(r.id) ?? 0);
        const used = this.inflight.get(r.id)?.panelRepeatsUsed ?? new Set<number>();
        const repeat = r.sent.find((m) => m.via === "panel" && m.kind === kind && m.text === body && m.answers !== undefined
          && m.answers >= first && m.answers <= seenThrough && !used.has(m.at));
        if (repeat) {
          used.add(repeat.at);
          return;
        }
        r.sent.push({ at, kind, text: body, via: "panel", answers: through });
        pushConversation(r, { at, from: "task", kind, text });
      });
    } catch (err) {
      log.error({ err, id: record.id }, "Could not record a sub-session's answer in the web panel");
    }
    this.markDelivery(record.id, body, written);
    if (!written) return { ok: false, error: "the answer could not be saved for the web panel; try again." };
    if (kind !== "fallback") this.tallyOf(record.id).spoke = true;
    // The round's end wakes the owning session to see it (mirrorAfterRound), as for any panel message.
    return { ok: true, via: "panel" };
  }

  /**
   * The task's words go to the owning session as
   * a PINNED `subsession-message` note (never dropped by the note cap, read
   * by its next turn whatever wakes it), plus a merged silent wake there.
   * The task is told they were handed over only once the note is on disk; a
   * note whose write failed is taken back (not left to reach a turn from
   * memory), and the task is told to try again. The owning scope is the
   * record's parentKey: a group-owned task's words go to that group's
   * session, never to the owner's DM.
   *
   * The note is named by its words: the same words handed over again while
   * the first note is still unread (a retry after a failed or cut-short
   * turn, or after an error the task was shown) add nothing.
   *
   * `commit` (task_ask's wait) runs right after the note is saved, with no
   * await between; when it declines, the note is taken back and nothing is
   * recorded.
   */
  private handToMain(record: SubsessionRecord, kind: SpeakKind, body: string, commit?: (name: string, at: number) => boolean): SpeakResult {
    const at = this.now();
    // The inputs the turn answers name it too: the same words answering
    // another message are another message.
    const through = this.inflight.get(record.id)?.through ?? 0;
    const name = messageNoteName(record.id, kind, body, through);
    // An unread note of the same words from an earlier attempt of this turn
    // (named by inputs this turn carries again, the ones that may have been
    // seen) is the same message, even if newer input joined the batch.
    const current = this.safeGet(record.id) ?? record;
    const first = current.pendingInput.at(0)?.seq ?? Infinity;
    const seenThrough = Math.max(current.seenThrough, this.unsavedSeen.get(record.id) ?? 0);
    // Each unread note stands for one message per turn: the same words said
    // twice in a turn (two messages answered alike) are two.
    const used = this.inflight.get(record.id)?.notesUsed ?? new Set<string>();
    const exact = (n: string) => messageNoteNameOf(n) === name;
    let matched: string | undefined;
    const own = (n: string) => {
      const other = messageNoteNameOf(n);
      if (!other || used.has(other)) return false;
      const parsed = other === name ? undefined : parseMessageNoteName(other);
      const same = other === name || (!!parsed && parsed.id === record.id && parsed.kind === kind && parsed.digest === name.slice(name.lastIndexOf(":") + 1)
        && parsed.through >= first && parsed.through <= seenThrough);
      if (same) matched = other;
      return same;
    };
    const already = this.deps.hasPendingNote(record.parentKey, own);
    used.add(matched ?? name);
    // The note and `commit` (task_ask's wait) in ONE transaction: the
    // question is on the main session's queue exactly when the task waits on
    // it. A refused wait rolls the note back with it.
    const together = !already && !!commit;
    let refused = false;
    if (!already) {
      const note = formatMessageNote(record, kind, body, name, this.inflight.get(record.id)?.retry === true, this.traitsOf(record).localFiles);
      let saved = false;
      try {
        saved = together
          ? this.deps.queuePendingNoteWith(record.parentKey, note, () => {
            if (!commit!(name, at)) {
              refused = true;
              throw new Error("the wait was refused");
            }
          })
          : this.deps.queuePendingNote(record.parentKey, note);
      } catch (err) {
        log.error({ err, id: record.id }, "Could not queue a sub-session's message note");
      }
      if (together && refused) {
        used.delete(name);
        return { ok: true, via: "main", withdrawn: true };
      }
      if (!saved) {
        used.delete(name);
        if (!together) this.withdrawMessageNote(record.parentKey, exact);
        this.markDelivery(record.id, body, false);
        return { ok: false, error: "it could not be handed to the main session (saving it failed); try again." };
      }
    }
    if (commit && !together) {
      let committed = false;
      try {
        // The wait names the note that holds the question: the earlier
        // attempt's when that one is still unread.
        committed = commit(matched ?? name, at);
      } finally {
        // A wait that was refused or threw: the question does not stand
        // (a note an earlier, identical ask still waits on is left alone).
        const held = matched ?? name;
        if (!committed && (!already || current.askViaMain?.note !== held)) this.withdrawMessageNote(record.parentKey, (n) => messageNoteNameOf(n) === held);
      }
      if (!committed) return { ok: true, via: "main", withdrawn: true };
    }
    this.markDelivery(record.id, body, true);
    if (kind !== "fallback") this.tallyOf(record.id).spoke = true;
    if (!already) {
      // The note is the durable copy; the record's log is for task_status and
      // the panel (marked so the mirror does not show it twice).
      this.safely(() => this.store.update(record.id, (r) => {
        r.sent.push({ at, kind, text: body, via: "main" });
        pushConversation(r, { at, from: "task", kind, text: truncate(body, CONVERSATION_TEXT_MAX), noted: true });
      }), "record a message handed to the main session");
    }
    if (kind === "notify") {
      // The same message again (a retried turn): no new note, and it keeps the
      // wake it had (held, or the one already sent and its retries).
      const heldUntil = already ? this.notifyWakes.heldAt(record.id, matched ?? name) : this.notifyWakes.wake(record, name);
      return heldUntil === undefined ? { ok: true, via: "main" } : { ok: true, via: "main", heldUntil };
    }
    this.wakeForMessages(record.parentKey);
    return { ok: true, via: "main" };
  }

  private withdrawMessageNote(parentKey: string, match: (note: string) => boolean): boolean {
    let found = false;
    this.safely(() => { found = this.deps.withdrawPendingNote?.(parentKey, match) ?? false; }, "withdraw a task message note");
    return found;
  }

  /**
   * A task stopped waiting on a question it handed to the main session, by
   * anything but the answer (the owner wrote to it directly, it was
   * cancelled or failed): the question no longer stands. Its note is taken
   * back if no turn has read it yet; otherwise the session is told, so it
   * does not put the question to the owner.
   */
  private retractQuestion(record: SubsessionRecord, ask: NonNullable<SubsessionRecord["askViaMain"]>, why: string): void {
    const name = ask.note;
    if (name && this.withdrawMessageNote(record.parentKey, (n) => messageNoteNameOf(n) === name)) return;
    this.safely(() => {
      this.deps.queuePendingNote(record.parentKey, formatTomoEvent("subsession-message", [
        `Sub-session ${record.id} ("${record.title}") no longer waits on its question (${why}):`,
        truncate(ask.text, REPORT_NOTE_EXCERPT),
        "",
        "Don't put it to the owner now. If you already did and they answer, you may still pass it on with task_message, as information.",
      ].join("\n"), { name: `${record.id}:retract-${ask.at}` }));
      // Soon, not with whatever turn comes next: the session may be about to ask.
      this.wakeForMessages(record.parentKey);
    }, "tell the owning session a question no longer stands");
  }

  /** A silent turn on the owning session for its unread `subsession-message` notes. */
  private wakeForMessages(parentKey: string): void {
    if (!this.deps.messageWake) return;
    this.outward(() => this.deps.messageWake!(parentKey));
  }

  /**
   * Is a note the message wake is for still unread (queued or in flight) on
   * the session: a `subsession-message` note, or a `subsession-report` note?
   * A message note whose wake is held does not count: it waits for the next
   * turn, or its own wake at the end of the window, and does not bring a
   * message wake (or its retry) forward.
   */
  hasWakeNote(parentKey: string): boolean {
    return this.deps.hasPendingNote(parentKey, (n) => isReportNote(n)
      || (messageNoteNameOf(n) !== undefined && !this.notifyWakes.isHeldNote(n)));
  }

  /** Track a message that did or did not reach its destination (see sendOut). */
  private markDelivery(id: string, words: string, delivered: boolean): void {
    if (delivered) this.tally.get(id)?.undelivered.delete(words);
    else this.tallyOf(id).undelivered.add(words);
  }

  /**
   * task_update: a decision or change the owner should know about (a choice
   * and why, a finding that changes the plan, scope, blocked or unblocked),
   * kept with its time. Lines are joined into one, so a reason written on the
   * next line is kept. The same line twice in a row is kept once. Counts as
   * progress.
   */
  postUpdate(key: string, line: string): SubsessionRecord | undefined {
    const record = this.store.byKey(key);
    if (!record) return undefined;
    const value = joinedLine(line, PROGRESS_TEXT_MAX);
    if (!value) return record;
    let changed = false;
    const at = this.now();
    const updated = this.store.update(record.id, (r) => {
      const last = r.updates?.at(-1);
      if (last && !last.kind && last.text === value) return;
      (r.updates ??= []).push({ at, text: value });
      changed = true;
    });
    if (updated && changed) this.tallyOf(record.id).progressChanged = true;
    return updated;
  }

  /**
   * task_plan: replace the steps still ahead (empty clears the plan) and file
   * the ones just done, each with its one-line result. A change to either
   * counts as progress for the no-progress pause.
   *
   * Marking steps done, moving the status and adding steps at the end are
   * free. Dropping, rewording or reordering a step still ahead needs a
   * `reason`, filed as a plan-change update, so the owner sees why the
   * checklist moved (refused with `reason_required` without one, and nothing
   * is written). A reason given with any other change to the plan is filed
   * the same way.
   */
  setPlan(key: string, steps: ReadonlyArray<{ step: string; status?: "pending" | "in_progress" }>, done: ReadonlyArray<{ step: string; result?: string }> = [], reason?: string): PlanOutcome {
    const record = this.store.byKey(key);
    if (!record) return { ok: false, error: "no_record" };
    const finished = done.flatMap((d) => {
      const text = oneLine(d.step, PLAN_STEP_MAX);
      const result = d.result ? joinedLine(d.result, STEP_RESULT_MAX) : "";
      return text ? [{ text, ...(result ? { result } : {}) }] : [];
    });
    const finishedTexts = new Set(finished.map((f) => f.text));
    const sent: SubsessionPlanStep[] = steps.flatMap((s): SubsessionPlanStep[] => {
      const text = oneLine(s.step, PLAN_STEP_MAX);
      return text ? [{ text, status: s.status === "in_progress" ? "in_progress" : "pending" }] : [];
    });
    // Every step ahead reads differently ("Run the tests again", not a second
    // "Run the tests"): a step is known by its words, and with two alike a
    // call that finishes one could not say which.
    if (new Set(sent.map((step) => step.text)).size < sent.length) return { ok: false, error: "duplicate_step" };
    // A step sent as done and still in `steps` is done: it is not also shown ahead.
    const next = sent.filter((step) => !finishedTexts.has(step.text)).slice(0, PLAN_MAX_STEPS);
    const why = reason ? joinedLine(reason, PROGRESS_TEXT_MAX) : "";
    let changed = false;
    let refused = false;
    let missing: string[] = [];
    const at = this.now();
    // Checked inside the lock, against the plan on disk.
    const updated = this.store.update(record.id, (r) => {
      const planChanged = JSON.stringify(r.plan ?? []) !== JSON.stringify(next);
      if (planChanged && !why && planNeedsReason(r.plan ?? [], next, [...finishedTexts])) {
        refused = true;
        const kept = new Set(next.map((step) => step.text));
        missing = (r.plan ?? []).map((step) => step.text).filter((text) => !finishedTexts.has(text) && !kept.has(text));
        return;
      }
      const ahead = new Set((r.plan ?? []).map((step) => step.text));
      if (planChanged) {
        changed = true;
        if (next.length > 0) r.plan = next;
        else delete r.plan;
      }
      for (const step of finished) {
        // A step that was still ahead is filed done, even one done before
        // (it was added again). One that was not (a retried call, the whole
        // done list sent again) is not filed twice: a new result for it
        // replaces the one it had.
        const filed = ahead.has(step.text) ? undefined : [...(r.doneSteps ?? [])].reverse().find((d) => d.text === step.text);
        if (filed) {
          if (step.result !== undefined && filed.result !== step.result) { filed.result = step.result; changed = true; }
          continue;
        }
        r.stepsDone = (r.stepsDone ?? r.doneSteps?.length ?? 0) + 1;
        (r.doneSteps ??= []).push({ at, ...step });
        ahead.delete(step.text);
        changed = true;
      }
      if (planChanged && why) (r.updates ??= []).push({ at, kind: "plan", text: why });
    });
    if (!updated) return { ok: false, error: "no_record" };
    if (refused) return { ok: false, error: "reason_required", missing };
    if (changed) this.tallyOf(record.id).progressChanged = true;
    return { ok: true, record: updated };
  }

  checkpoint(key: string, summary: string): SubsessionRecord | undefined {
    const record = this.store.byKey(key);
    if (!record) return undefined;
    this.tallyOf(record.id).progressChanged = true;
    return this.store.update(record.id, (r) => { r.checkpoint = Array.from(summary.trim()).slice(0, CHECKPOINT_MAX).join(""); });
  }

  /**
   * task_finish. Refused while input is pending that the turn in flight does
   * not carry (it arrived after the turn started, so the task has never seen
   * it): finishing would leave it unread. The task stays as it is, and that
   * input is its next turn. Judged under the lock, like task_ask. After
   * MAX_FINISH_REFUSALS refused turns in a row whose unread count did not
   * go down (a turn with less unread does not count), the next turn finishes anyway: the unread input is quoted in the report
   * and stays pending, answered like any input to a finished task.
   * With no driver turn in flight, the call comes from a turn the SDK
   * started on its own on the task's key (a background report: only the
   * task's own turns have this tool), whose prompt carried none of the
   * pending input: all of it is unread, except input held for the owner's
   * wake (no turn comes for that before they write). Such a refusal does not count toward
   * the streak (and so never forces a finish): background turns come only
   * with background reports, so they cannot refuse forever, and the input
   * gets a driver turn next.
   */
  finish(key: string, report: string, ownerAction?: string): FinishOutcome {
    const record = this.store.byKey(key);
    if (!record) return { ok: false, from: null };
    // No attachment tags from a cloud task (see speak()).
    const localFiles = this.traitsOf(record).localFiles;
    const plain = (text: string) => (localFiles ? text : defuseAttachmentTags(text));
    report = plain(report);
    const action = ownerAction === undefined ? "" : oneLine(plain(ownerAction), OWNER_ACTION_MAX);
    const id = record.id;
    const turn = this.inflight.get(id)?.serial;
    const through = this.inflight.get(id)?.through ?? 0;
    let unread: SubsessionInput[] = [];
    let forced = false;
    const outcome = this.transition(id, "finish", {
      guard: (r) => {
        // In a background turn, input held for the owner's wake is not
        // waited for: no turn comes for it until the owner writes, and it
        // stays pending (held) once the task is finished too.
        const read = turn === undefined ? r.heldThrough ?? 0 : through;
        unread = r.pendingInput.filter((i) => i.seq > read);
        if (unread.length === 0) return undefined;
        const prev = this.finishRefusals.get(id);
        forced = turn !== undefined && prev !== undefined && prev.turn !== turn && prev.turns >= MAX_FINISH_REFUSALS;
        return forced ? undefined : `${unread.length} unread input${unread.length === 1 ? "" : "s"} this turn does not carry`;
      },
      // A live ending: the status no longer comes from a backup.
      patch: (r) => {
        const previous = r.reportSeq ?? (r.report !== undefined ? 1 : 0);
        // A report not yet read (its note still waiting, or never written)
        // is kept beside the new one, never replaced: its note quotes only
        // the start and points to task_status for the rest.
        // Every one still unread is kept (no cap: each is bounded by an
        // unread note, or by a report that never got one); a read one goes.
        const kept = (r.earlierReports ?? []).filter((e) => e.seq !== previous && (!e.noted || this.reports.notePending(r.parentKey, `${r.id}#${e.seq}`)));
        // Delivered, by the record or by a mark still owed (its note was written; only the mark's write failed).
        const delivered = r.reportDelivered || (this.reports.markOwed.has(r.id) && this.reports.markOwed.get(r.id) === r.reportSeq);
        if (r.report !== undefined && previous > 0 && (!delivered || this.reports.reportNotePending({ ...r, reportSeq: previous }))) {
          kept.push({ seq: previous, text: r.report, ...(delivered ? { noted: true } : {}) });
        }
        r.earlierReports = kept.length > 0 ? kept : undefined;
        r.reportSeq = previous + 1;
        r.report = forced ? withUnreadAtFinish(report.trim(), unread) : report.trim();
        r.reportDelivered = false;
        // Each report says afresh what it asks of the owner: none, and the last one's ask is gone too.
        if (action) { r.ownerAction = action; r.ownerActionAt = this.now(); }
        else { delete r.ownerAction; delete r.ownerActionAt; }
        delete r.restored;
      },
    });
    if (!outcome.ok) {
      if (!outcome.refused || unread.length === 0) return outcome;
      if (turn === undefined) {
        // A background turn: refused, never counted (see above).
        log.info({ id, unread: unread.length }, "Sub-session task_finish refused in a background turn: input it has not read is pending");
        return { ...outcome, unread: unread.length };
      }
      const prev = this.finishRefusals.get(id);
      // A retry in the same turn changes nothing: the turn counts once, with what its first refusal saw.
      // A turn with less unread than the last refused one does not count
      // (it is getting through it), but does not start over either: drops
      // in a row are bounded by the count, so the streak still ends.
      const turns = !prev ? 1 : prev.turn === turn || unread.length < prev.unread ? prev.turns : prev.turns + 1;
      if (prev?.turn !== turn) this.finishRefusals.set(id, { turns, turn, unread: unread.length });
      log.info({ id, unread: unread.length, turns }, "Sub-session task_finish refused: input it has not read is pending");
      return { ...outcome, unread: unread.length };
    }
    this.finishRefusals.delete(id);
    // A new report: what was owed for the one before it went into this write.
    this.reports.markOwed.delete(id);
    if (forced) log.warn({ id, unread: unread.length }, "Sub-session finished with input it has not read, after refusals in a row; the input stays pending");
    this.continueOwed.delete(record.id);
    this.tallyOf(record.id).spoke = true;
    this.safely(() => this.deps.removeCronJobs(key), "remove cron jobs");
    this.reports.deliverReport(outcome.record);
    this.schedule();
    return outcome;
  }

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

  /** A cron job fired on a task key. Returns true when the task took it. */
  onCronFire(key: string, prompt: string, depth = 0): boolean {
    const record = this.safeByKey(key);
    if (!record) {
      log.warn({ key }, "Cron fired on an unknown sub-session; dropping it");
      return false;
    }
    if (!this.available()) {
      log.warn({ key }, "Cron fired on a sub-session while sub-sessions are off; dropping it");
      return false;
    }
    if (TERMINAL_STATUSES.has(record.status) || record.status === "finished") {
      if (this.mayCleanUp(record)) {
        log.info({ id: record.id, status: record.status }, "Cron fired on an ended sub-session; removing its jobs");
        this.safely(() => this.deps.removeCronJobs(key), "remove cron jobs");
      } else {
        log.warn({ id: record.id, status: record.status }, "Cron fired on a sub-session whose ending came from a backup; ignored, its jobs kept");
      }
      return false;
    }
    if (record.status === "waiting" && record.waitingOn === "owner") return this.deferCheckBack(record, prompt, depth);
    const outcome = this.transition(record.id, "cron_wake", {
      reason: "scheduled check-back",
      // Waiting for the owner by the time the lock is held: kept for their
      // wake instead (an unheld input there would requeue it after a restart).
      guard: (r) => (r.status === "waiting" && r.waitingOn === "owner" ? WAITING_FOR_OWNER : inputQueueFull(r)),
      patch: (r) => { appendInput(r, prompt, HARNESS); },
    });
    if (!outcome.ok) {
      if (outcome.refused === WAITING_FOR_OWNER && depth < 2) {
        const now = this.safeGet(record.id);
        return now ? this.deferCheckBack(now, prompt, depth + 1) : false;
      }
      if (outcome.refused) this.tellScope(record, ownerT("subsessions")("inputFull", { id: record.id, title: record.title, max: PENDING_INPUT_MAX }), INPUT_FULL_CAUSE);
      return false;
    }
    if (outcome.record.status === "queued") this.schedule();
    else this.kick(record.id);
    return true;
  }

  /**
   * A check-back that fires while the task waits for the owner. Only the
   * owner wakes it, so the check-back gets no turn of its own; it is kept as
   * input, held for the owner's wake (recovery must not take it for a turn
   * cut short), and the next turn sees it. It is handled, not failed: a
   * refusal here read as an error to the cron scheduler, which retried a
   * one-shot twice and then disabled it. A recurring job firing again while
   * the same check-back still waits adds nothing.
   */
  private deferCheckBack(record: SubsessionRecord, prompt: string, depth = 0): boolean {
    const text = `${formatTomoEvent("subsession-continue", "This check-back fired while you were waiting for the owner. Look at it now, with what the owner sent; act on it only if it still matters.", { name: record.id })}\n\n${prompt}`;
    const same = withoutTimes(text);
    let added = false;
    const outcome = this.transition(record.id, "cron_wake", {
      reason: "check-back while waiting for the owner",
      expectFrom: ["waiting"],
      guard: (r) => (r.waitingOn !== "owner" ? "no longer waiting for the owner" : r.pendingInput.some((i) => withoutTimes(i.text) === same) ? undefined : inputQueueFull(r, PENDING_INPUT_OWNER_RESERVE)),
      patch: (r) => {
        if (r.pendingInput.some((i) => withoutTimes(i.text) === same)) return;
        holdInput(r, text, HARNESS);
        added = true;
      },
    });
    if (!outcome.ok) {
      if (outcome.refused && outcome.refused !== "no longer waiting for the owner") {
        this.tellScope(record, ownerT("subsessions")("inputFull", { id: record.id, title: record.title, max: PENDING_INPUT_MAX - PENDING_INPUT_OWNER_RESERVE }), INPUT_FULL_CAUSE);
        return false;
      }
      // No longer waiting for the owner (the guard, or the status moved
      // before the lock): an ordinary check-back again.
      const now = this.safeGet(record.id);
      return now && depth < 2 && !(now.status === "waiting" && now.waitingOn === "owner") ? this.onCronFire(record.sessionKey, prompt, depth + 1) : false;
    }
    log.info({ id: record.id, added }, "Cron fired on a sub-session waiting for the owner; kept for its next wake");
    return true;
  }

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
    this.mirrorAfterRound(record.id);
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
    if (record) this.mirrorAfterRound(record.id);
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
      const table = this.store.read();
      // Captured before anything below writes: a write turns "missing" into
      // "ok", and reconcile must judge the table as it was read.
      startState = this.store.state();
      this.startState = startState;
      this.trustedAtStart = (startState === "ok" || startState === "missing") && !table.untrusted;
    } catch (err) {
      this.broken = true;
      log.error({ err, path: this.store.path }, "Sub-session table unreadable; sub-sessions are off until it is repaired. Nothing was unlinked or cancelled.");
      // A damaged database has its own notice (the agent's, which says
      // sub-sessions are off too): one message, not two.
      if (!((err as { cause?: unknown }).cause instanceof DbDamagedError)) this.noticeOwner(ownerT("subsessions")("tableUnreadable"));
      return;
    }
    try {
      this.recover();
    } catch (err) {
      // Half a recovery must not be scheduled on: what is left is done by the
      // next start (recovery is idempotent).
      this.broken = true;
      log.error({ err }, "Sub-session restart recovery could not finish; sub-sessions are off until the next start");
      this.noticeOwner(ownerT("subsessions")("recoveryFailed"));
      return;
    }
    this.safely(() => this.reconcile(startState), "reconcile");
    this.safely(() => this.sweep(), "sweep");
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
    this.safely(() => { for (const task of this.store.list()) this.armQuotaResume(task); }, "arm usage-reset resumes");
    this.sweepTimer = setInterval(() => this.safely(() => this.sweep(), "sweep"), SWEEP_INTERVAL_MS);
    this.sweepTimer.unref?.();
    this.externalWaitTimer = setInterval(() => {
      if (!this.open || this.deps.isStopping()) return;
      this.safely(() => this.checkExternalWaits("while Tomo was running"), "check-back recheck");
      this.safely(() => this.schedule(), "schedule after the check-back recheck");
      // A usage pause whose timer was never set (the table could not be read at start) gets it here.
      this.safely(() => { for (const task of this.store.list()) if (!this.quotaResumeTimers.has(task.id)) this.armQuotaResume(task); }, "arm usage-reset resumes");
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

  /**
   * THE one check before destructive cleanup (unlinking a registry entry,
   * archiving or forgetting a task, removing its cron jobs). The table this
   * process started from must have been read cleanly from the primary and
   * not be marked untrusted, and the record (when there is one) must not
   * come from a backup: a status restored from `.bak` may be older than what
   * happened (the lost primary may have reopened a task the backup says
   * finished). Without a record: may an entry the table does not know be
   * unlinked (the table must also have existed and hold tasks: an empty or
   * missing one next to task entries in the registry is a lost table, not a
   * cleanup). A loop over every task passes the `table` it read: reading it
   * again per task costs the square of their number, on the main thread.
   */
  private mayCleanUp(record?: SubsessionRecord, table?: SubsessionTable): boolean {
    if (!this.trustedAtStart) return false;
    table ??= this.store.read();
    if (table.untrusted) return false;
    if (!record) return this.startState === "ok" && table.tasks.length > 0;
    return !record.restored;
  }

  stop(): void {
    this.open = false;
    this.startsOwed.clear();
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;
    if (this.externalWaitTimer) clearInterval(this.externalWaitTimer);
    this.externalWaitTimer = undefined;
    this.idleReminder.stop();
    this.compactRequested.clear();
    this.reports.stop();
    for (const timer of this.settleTimers.values()) clearTimeout(timer);
    this.settleTimers.clear();
    for (const timer of this.quotaResumeTimers.values()) clearTimeout(timer);
    this.quotaResumeTimers.clear();
    if (this.cronRecheckTimer) clearTimeout(this.cronRecheckTimer);
    this.cronRecheckTimer = undefined;
    if (this.registryRecheckTimer) clearTimeout(this.registryRecheckTimer);
    this.registryRecheckTimer = undefined;
    this.registryHeld.clear();
    this.notifyWakes.stop();
  }

  /**
   * No turn runs at start: an active task's stretch ended when this process
   * last saw it working (`activeSeenAt`), not now. Bank up to there and start
   * the stretch again, so the time Tomo was down never counts toward the
   * active-time cap. (A record from before `activeSeenAt` banks nothing for
   * that stretch: undercounting is the safe side.)
   */
  private settleDowntime(): void {
    const now = this.now();
    for (const task of this.store.list()) {
      if (task.status !== "active" || task.activeSince === undefined) continue;
      this.store.update(task.id, (r) => {
        if (r.status !== "active" || r.activeSince === undefined) return;
        const seen = Math.min(now, Math.max(r.activeSince, r.activeSeenAt ?? r.activeSince));
        r.activeMs += seen - r.activeSince;
        r.activeSince = now;
        r.activeSeenAt = now;
        // The owner's last word may have come after the last heartbeat: its
        // mark can't be past what was banked, or the cap would get that time back.
        if (r.activeAtOwnerInputMs !== undefined) r.activeAtOwnerInputMs = Math.min(r.activeAtOwnerInputMs, r.activeMs);
      });
    }
  }

  /**
   * Restart recovery: one synchronous pass over the table, before reconcile
   * and before anything is scheduled. No turn runs at start, so:
   * - an ACTIVE task was cut short: it is queued to resume (or waits for the
   *   owner, if it restarted Tomo itself; or fails after too many restarts);
   * - a WAITING task that still owes inputs (or its start) it does not hold
   *   on purpose (`heldThrough`) had its last turn cut short after that turn
   *   moved it to waiting (task_ask): they are still owed a completed turn,
   *   so it is queued to resume too;
   * - every input still pending on those, and on a finished task, may have
   *   gone out in the turn that was cut short: `seenThrough` says so.
   * Each task's decision is ONE transition (or update) that also moves it
   * out of the state that triggers it, so running this twice (a crash in the
   * middle of it) gives the same table as running it once.
   */
  private recover(): void {
    // Time first: a task still marked active banks up to when it was last
    // seen working, before the transition below moves it out of active.
    this.settleDowntime();
    for (const task of this.store.list()) {
      const last = lastInputSeq(task);
      // Owed and not held: inputs above heldThrough, or a start no turn
      // completed when nothing was ever held.
      const cutShortWaiting = task.status === "waiting"
        && (last > (task.heldThrough ?? 0) || (!task.startDelivered && task.heldThrough === undefined));
      if (task.status === "active" && task.restartRequested) {
        const outcome = this.transition(task.id, "self_restart", {
          reason: "it restarted Tomo itself",
          expectFrom: ["active"],
          patch: (r) => {
            r.restartRequested = false;
            // Waiting on the owner now: anything it held is the owner's to wake.
            r.seenThrough = Math.max(r.seenThrough, lastInputSeq(r));
            r.heldThrough = lastInputSeq(r);
          },
        });
        if (outcome.ok && outcome.changed) this.tellScope(outcome.record, ownerT("subsessions")("selfRestart", { id: task.id, title: task.title }),
          { kind: "self_restart", reason: "Tomo restarted at its own request, so it is paused" });
        continue;
      }
      if (task.status === "active" || cutShortWaiting) {
        if (task.interruptStreak + 1 > MAX_INTERRUPT_STREAK) {
          const failed = this.transition(task.id, "fail", { reason: `interrupted by ${MAX_INTERRUPT_STREAK + 1} restarts in a row`, expectFrom: [task.status] });
          if (failed.ok && failed.changed) this.reportFailure(failed.record, ownerT("subsessions")("failedInterrupted", { id: task.id, title: task.title, restarts: MAX_INTERRUPT_STREAK + 1 }),
            { kind: "interrupted_by_restarts", reason: `restarts cut it short ${MAX_INTERRUPT_STREAK + 1} times in a row`, ended: true });
          continue;
        }
        if (cutShortWaiting) log.warn({ id: task.id, inputs: task.pendingInput.length }, "Sub-session's last turn was cut short while it waited; resuming it");
        this.transition(task.id, cutShortWaiting ? "recover_cut_short" : "restart", {
          reason: cutShortWaiting ? "Tomo restarted before its last turn completed" : "Tomo restarted",
          expectFrom: [task.status],
          patch: (r) => {
            r.resumeNeeded = true;
            r.interruptStreak += 1;
            r.restartRequested = false;
            r.seenThrough = Math.max(r.seenThrough, lastInputSeq(r));
          },
        });
        continue;
      }
      if (task.status === "finished" && last > task.seenThrough) {
        // Its answer turn may have been cut short with these in it.
        this.store.update(task.id, (r) => { r.seenThrough = Math.max(r.seenThrough, lastInputSeq(r)); });
      }
    }
  }

  /**
   * The table rules, at start. The table wins; writes go table-first.
   * Unlinking a registry entry the table does not know happens only when the
   * table read cleanly AND holds tasks: an empty or recovered table next to
   * task entries in the registry is a lost table, not a cleanup.
   */
  private reconcile(startState: ReturnType<SubsessionStore["state"]>): void {
    const table = this.store.read();
    // What the registry says (which task sessions it has, whether a task's
    // conversation is there) decides unlinks, the untrusted mark and failing
    // a task: from an unreadable registry, it says "nothing", which is not
    // true. None of it runs then; the next start reconciles again.
    const registryReadable = this.deps.registryReadable();
    if (!registryReadable) log.error("Session registry unreadable at start; sub-session reconcile acts on nothing it says");
    const known = new Set(table.tasks.map((t) => t.sessionKey));
    const registryKeys = registryReadable ? this.deps.registryTaskKeys() : [];
    const orphans = registryKeys.filter((k) => !known.has(k));
    if (orphans.length > 0) {
      const highest = Math.max(0, ...orphans.map(taskNumber));
      if (highest >= table.nextId) this.store.reserveIdsThrough(highest);
    }
    if (orphans.length > 0 && this.mayCleanUp()) {
      // "ok" as it was READ at start, and never recovered or lost since (the
      // mark survives every write and restart): a table recovered from an
      // older backup is "ok" on disk after its first write.
      for (const key of orphans) {
        log.warn({ key }, "Registry has a task session the task table does not know; unlinking it");
        this.safely(() => this.deps.unlinkRegistryEntry(key), "unlink orphan");
      }
    } else if (!table.untrusted && (orphans.length > 0 || (startState === "missing" && !registryReadable))) {
      // A missing (or empty) table next to task sessions it does not know is
      // a lost table, not a cleanup; so is a missing one next to a registry
      // that cannot say what it holds. Whatever happens to them, no new task
      // may take one of their ids (reserved above).
      log.error({ orphans, startState, registryReadable, tasks: table.tasks.length }, "Task table looks lost; unlinking nothing until the owner checks it (/s trust)");
      this.store.markUntrusted("lost");
    }
    // Recovered from the backup, or lost: nothing is cleaned up (no unlink,
    // archive or forget) until the owner has looked and says it is right
    // (/s trust); the mark never ends on its own. Told once per mark, and
    // marked told only once the notice has gone out: a start cut short
    // before sending it, or a send that failed, tells them again next start.
    const mark = this.store.read().untrusted;
    if (mark && !mark.notified) {
      const say = ownerT("subsessions");
      const restored = table.tasks.filter((r) => r.restored).length;
      const told = () => this.safely(() => this.store.markNotified(), "mark the recovery notice sent");
      if (mark.reason === "recovered") {
        log.error({ orphans, restored, registryReadable }, "Task table recovered from its backup; no cleanup until the owner checks it (/s trust)");
        this.noticeOwner(registryReadable ? say("tableRecovered", { restored, unknown: orphans.length }) : say("tableRecoveredUnknown", { restored }), told);
      } else {
        this.noticeOwner(registryReadable ? say("tableLost", { count: orphans.length }) : say("tableLostUnknown"), told);
      }
    }
    // Messages and reports a task handed to its owning session whose note is
    // still unread: the wake queued for them lived in memory; the note is on
    // disk, so the wake is owed again.
    // A question's note stands only while its task waits on it: one left on
    // disk by a withdrawal that could not be written (the wait ended, or
    // never began) is taken back now.
    const standing = new Set(this.store.list().map((t) => t.askViaMain?.note).filter((n): n is string => !!n));
    // The owner's session too: a notice about sub-sessions as a whole has no task.
    let ownerKey: string | undefined;
    try { ownerKey = this.deps.ownerKey?.(); } catch { ownerKey = undefined; }
    for (const parentKey of new Set([...this.store.list().map((t) => t.parentKey), ...(ownerKey ? [ownerKey] : [])])) {
      this.safely(() => {
        while (this.withdrawMessageNote(parentKey, (n) => { const ask = askNoteName(n); return ask !== undefined && !standing.has(ask); })) { /* next */ }
      }, "take back stale question notes");
      // An idle reminder whose cache has expired since (or whose task ran) is not woken for again.
      this.safely(() => this.idleReminder.withdrawStale(parentKey), "take back stale idle reminders");
      this.safely(() => { if (this.hasWakeNote(parentKey)) this.wakeForMessages(parentKey); }, "wake for unread task notes");
    }
    const current = this.store.read();
    for (const task of current.tasks) {
      if ((TERMINAL_STATUSES.has(task.status) || task.status === "finished") && this.mayCleanUp(task, current)) {
        // Unknown (cron unreadable) is tried too; removing throws then, and is logged.
        if (this.deps.cronJobCount(task.sessionKey) !== 0) this.safely(() => this.deps.removeCronJobs(task.sessionKey), "remove cron jobs");
      }
      // Delivered, with its note still unread: woken above, like a message.
      if (task.status === "finished" && !task.reportDelivered) this.reports.deliverReport(task);
      if (registryReadable && OPEN_STATUSES.has(task.status) && !this.backendFor(task).hasSession(task)) {
        if (task.startDelivered) {
          // A turn completed, so it did things, and the registry came back
          // without its conversation: it cannot resume, and starting it over
          // without that history could repeat what it did.
          const why = this.noConversation(task, "its conversation could not be found after a restart");
          const failed = this.transition(task.id, "fail", { reason: why.reason });
          if (failed.ok) this.reportFailure(failed.record, why.notice, NO_SESSION_CAUSE);
          continue;
        }
        // No turn of it ever completed. If its first turn was cut short, the
        // SDK session id is linked as soon as the SDK reports it (before any
        // tool call), so without one that turn almost surely did nothing; it
        // starts over, and recovery has set resumeNeeded, so the new first
        // turn also tells it to check for side effects first.
        this.safely(() => this.backendFor(task).ensureSession(task), "registry entry");
      }
    }
    // Queues what it wakes; start() schedules once everything here is done.
    this.checkExternalWaits("after a restart");
  }

  /**
   * A task waiting on its check-back whose job is gone (the cron store is
   * not fsynced, was unreadable when the task parked, or the job was disabled
   * or removed while Tomo ran) would wait forever: let it run again and
   * schedule a new one itself. Runs after restart recovery and every
   * EXTERNAL_WAIT_CHECK_MS while dispatch is open. A store that still cannot
   * be read is looked at again shortly, in this process. Never schedules:
   * the caller does, once it is safe to.
   */
  private checkExternalWaits(when: string): void {
    let unknown = false;
    for (const task of this.store.list()) {
      if (task.status !== "waiting" || task.waitingOn !== "external") continue;
      if (task.waitingReason === BACKGROUND_WAIT_REASON) {
        // Waiting on its own background work: it wakes on the report. Work
        // that is gone with no report reaching it (a restart ends it; a
        // report that landed while its turn was still ending) would leave it
        // waiting forever.
        if (this.backendFor(task).hasBackgroundWork?.(task) === true) {
          // Background work that never ends (a dev server, a watcher left
          // running) would keep it waiting for good, uncounted by
          // maxActiveHours: once an hour it gets a turn to look.
          const since = task.transitions.at(-1)?.at ?? this.now();
          if (this.now() - since < BACKGROUND_WAIT_MAX_MS) continue;
          this.transition(task.id, "cron_wake", {
            reason: "its background work was still running after an hour",
            expectFrom: ["waiting"],
            guard: (r) => (r.waitingReason !== BACKGROUND_WAIT_REASON ? "no longer waiting on its background work" : inputQueueFull(r)),
            patch: (r) => { appendInput(r, formatTomoEvent("subsession-continue", "Your background work has been running for an hour without reporting back. Check on it. If it is something that never ends by itself (a server, a watcher), stop it once you no longer need it, or carry on without waiting for it: while it runs, you are only woken like this once an hour."), HARNESS); },
          });
          continue;
        }
        this.transition(task.id, "cron_wake", {
          reason: `its background work was no longer running ${when}`,
          expectFrom: ["waiting"],
          guard: (r) => (r.waitingReason !== BACKGROUND_WAIT_REASON ? "no longer waiting on its background work" : inputQueueFull(r)),
          patch: (r) => { appendInput(r, formatTomoEvent("subsession-continue", "The background work you were waiting for is no longer running, and its report may not have reached you (it finished as your turn ended, or a restart stopped it). Check what it produced, then carry on with the task."), HARNESS); },
        });
        continue;
      }
      const jobs = this.deps.cronJobCount(task.sessionKey);
      if (jobs === undefined) { unknown = true; continue; }
      if (jobs > 0) continue;
      this.transition(task.id, "cron_wake", {
        reason: `its check-back job was missing ${when}`,
        expectFrom: ["waiting"],
        guard: (r) => (r.waitingOn !== "external" ? "no longer waiting on something external" : inputQueueFull(r)),
        patch: (r) => { appendInput(r, formatTomoEvent("subsession-continue", "Your scheduled check-back is missing (removed, disabled, lost in a restart, or never saved). Check on what you were waiting for, and schedule a new check-back if you still need to wait."), HARNESS); },
      });
    }
    if (unknown) this.armCronRecheck();
  }

  private armCronRecheck(): void {
    if (this.cronRecheckTimer || this.deps.isStopping()) return;
    this.cronRecheckTimer = setTimeout(() => {
      this.cronRecheckTimer = undefined;
      this.safely(() => this.checkExternalWaits("once the cron store could be read again"), "cron recheck");
      this.safely(() => this.schedule(), "schedule after the cron recheck");
    }, CRON_RECHECK_MS);
    this.cronRecheckTimer.unref?.();
  }

  /** Archive finished tasks after 7 days; forget ended ones after 30. Only what mayCleanUp allows. */
  private sweep(): void {
    const now = this.now();
    const forget: string[] = [];
    this.deps.managedCleanup?.()?.settleSpend?.(this.store.list());
    // A cloud task that ended (cancelled, failed, archived) has its remote
    // session deleted: its record keeps the id, and a deletion that failed
    // is tried again here.
    for (const task of this.store.list()) if (TERMINAL_STATUSES.has(task.status)) this.releaseRemote(task);
    const table = this.store.read();
    for (const task of table.tasks) {
      if (!this.mayCleanUp(task, table)) continue;
      // An archived acp task whose scratch directory could not go yet (its agent was still ending, a failed delete): again now.
      if (task.status === "archived") this.removeScratch(task, table.tasks);
      // A finished task still owing an answer (pending, or held for the
      // owner's next message) stays finished: archived, it could never be
      // woken to give it, and its input would go with the record.
      // Nor is a task archived or forgotten while its report note is still
      // unread: the note holds only the start of the report, and points to
      // task_status for the rest.
      if (this.reports.reportNotePending(task) || this.reports.earlierReportPending(task)) continue;
      // Nor while a message it handed over is unread: restart recovery finds
      // the session to wake through its tasks' records.
      if (this.deps.hasPendingNote(task.parentKey, (n) => messageNoteNameOf(n)?.startsWith(`${task.id}:`) === true)) continue;
      // Nor while its report still asks something of the owner: until they
      // do it (or say it is done), the task is theirs and stays in view.
      if (needsOwner(task)) continue;
      if (task.status === "finished" && task.reportDelivered && task.pendingInput.length === 0
        && now - (task.endedAt ?? task.lastActivityAt) > FINISHED_KEEP_MS) {
        const outcome = this.transition(task.id, "archive", { reason: "finished more than 7 days ago" });
        if (outcome.ok) {
          this.safely(() => this.backendFor(task).unlinkSession(task), "unlink archived");
          this.releaseRemote(outcome.record);
          this.removeScratch(outcome.record);
        }
      } else if (TERMINAL_STATUSES.has(task.status) && now - (task.endedAt ?? task.lastActivityAt) > ENDED_KEEP_MS) {
        // A cloud task whose remote session is not deleted yet keeps its record (the id the deletion needs).
        if (task.backend === "managed" && task.remote?.sessionId && !task.remote.deleted) continue;
        // Nor one whose spend is not all in the usage ledger yet (settleSpend, above, reads the record).
        if ((task.remote?.spentCents ?? 0) > (task.remote?.ledgerCents ?? 0)) continue;
        // A failed task's unanswered owner input goes only once it is handed
        // back in full; a handback that could not be written is tried again here.
        if (task.status === "failed" && !task.handedBack && task.pendingInput.some(isOwnerInput) && !this.handBack(task)) continue;
        // An acp task keeps its record (the path) until its scratch directory is gone.
        if (!this.removeScratch(task, table.tasks)) {
          // Busy: an agent still holding it is ended now, so the next sweep can delete it.
          this.safely(() => this.backendFor(task).unlinkSession(task), "end agent before cleanup");
          continue;
        }
        forget.push(task.id);
      }
    }
    // Cancelled and failed tasks keep their registry link until here, so /s
    // can still show them; dropped together with the record.
    for (const id of forget) {
      const task = this.store.get(id);
      if (task && task.status !== "archived") this.safely(() => this.backendFor(task).unlinkSession(task), "unlink ended");
    }
    this.store.remove(forget);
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
    if (byOwner) this.ownerStarted.add(id);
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
      if (failed.ok) this.reportFailure(failed.record, ownerT("subsessions")("failedAcpScope", { id: record.id, title: record.title }), ACP_SCOPE_CAUSE);
      return "failed";
    }
    const backend = this.backendFor(record);
    if (backend.hasLiveSession?.(record) === true) return "run";
    if (!this.deps.registryReadable()) {
      log.error({ id: record.id }, "Session registry unreadable; holding a sub-session turn rather than start it without its history");
      if (!this.registryHoldTold) {
        this.registryHoldTold = true;
        this.noticeOwner(ownerT("subsessions")("registryHold"));
      }
      this.registryHeld.add(record.id);
      this.armRegistryRecheck();
      return "held";
    }
    if (record.startDelivered && !backend.hasSession(record)) {
      const why = this.noConversation(record, "its conversation could not be found");
      const failed = this.transition(record.id, "fail", { reason: why.reason });
      if (failed.ok) this.reportFailure(failed.record, why.notice, NO_SESSION_CAUSE);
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

  private deliverInput(
    id: string,
    event: Extract<SubsessionEvent, "relay" | "note" | "owner_message">,
    prompt: (record: SubsessionRecord, answeredAsk: string | undefined) => string,
    origin: InputOrigin,
    extra?: (record: SubsessionRecord, answeredAsk: string | undefined) => void,
  ): TransitionOutcome {
    const now = this.now();
    const outcome = this.transition(id, event, {
      reason: event === "owner_message" ? "a message from the owner" : "a message from the main session",
      // A task waiting on the owner always takes their word, even past the
      // limit: only it wakes the task, which then works the queue down.
      guard: (r) => (origin.from === "owner" && r.status === "waiting" && r.waitingOn === "owner" ? undefined : inputQueueFull(r)),
      patch: (r) => {
        // Their word to a finished task answers what its report asked of them:
        // out of "Needs you", unless the task or the owning session asks again.
        const answeredAsk = origin.from === "owner" ? takeAnsweredAsk(r, origin.saidAt) : undefined;
        if (answeredAsk) (r.updates ??= []).push({ at: now, text: ownerT("subsessions")("askAnswered"), kind: "release" });
        appendInput(r, prompt(r, answeredAsk), origin);
        // The owner's word: the wall-clock cap counts from here again. A note
        // the main session wrote itself is not their word.
        if (origin.from === "owner") {
          r.activeAtOwnerInputMs = activeTotalMs(r, now);
          // Their go-ahead after a usage pause holds past this one turn (see `quotaPass`).
          grantQuotaPass(r, now);
        }
        extra?.(r, answeredAsk);
      },
    });
    if (!outcome.ok) return outcome;
    if (outcome.record.status !== "queued") {
      this.kick(id);
      return outcome;
    }
    // Queued: the main session's own note waits for its slot and goes with
    // the first turn (a note that woke a waiting task asks the scheduler for
    // one now). The owner's words never wait for a slot, whether they came as
    // a message or attached to a relay: they start the task, like
    // `/s <id> start`.
    if (origin.from !== "owner") {
      // The note is on the task already: a failed start must not fail its delivery.
      if (outcome.changed) this.safely(() => this.schedule(), "schedule after a note");
      return outcome;
    }
    try {
      this.startTask(id, "the owner wrote to it");
    } catch (err) {
      // The message is on the task already: it must not be reported as
      // undelivered (the caller would hand it to the owning session too).
      // The scheduler starts it from the table at the next recheck (and
      // after a restart), past the slot cap.
      log.error({ err, id }, "Could not start a queued sub-session for the owner's message; trying again shortly");
      this.armRegistryRecheck();
    }
    return { ...outcome, record: this.safeGet(id) ?? outcome.record };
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
        if (!threw && !this.settleTimers.has(id)) this.dropCompactRequest(id);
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
    if (turn || (this.driving.has(id) && this.compactRequested.has(id))) return { on: "compact", ...holders };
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
      if (this.compactRequested.has(id) && record.pendingInput.every((i) => i.seq <= (record.heldThrough ?? 0))) return false;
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
        gate = this.gateOwnTurn(record, turn.kind === "compact");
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
      if (turn.kind === "compact" && this.compactRequested.has(id)) {
        const backend = this.backendFor(record);
        if (backend.hasTurnInFlight?.(record) === true || backend.hasBackgroundWork?.(record) === true) {
          log.info({ id }, "Sub-session got busy before its requested compact ran; not compacting it");
          this.dropCompactRequest(id);
          continue;
        }
      }
      // The task runs again: an unread idle reminder about it no longer holds.
      if (turn.kind !== "compact") this.withdrawMessageNote(record.parentKey, (n) => parseIdleNoteName(messageNoteNameOf(n))?.id === id);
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
        if (turn.kind !== "compact" && this.finishRefusals.get(id)?.turn !== serial) this.finishRefusals.delete(id);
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
      if (updated) this.tellScope(updated, notice, { kind: "budget", reason, ...(updated.status === "finished" ? { finished: true } : {}) }, told);
      return;
    }
    if (record.status !== "active") return;
    log.info({ id, ...budget }, "Cloud task at its spend cap; pausing for the owner");
    this.pause(record, { kind: "budget", reason }, notice, undefined, told);
  }

  /**
   * An archived or forgotten acp task: its own scratch directory and its agent's home go (the
   * caller checked mayCleanUp). Never while a turn or its agent may still be
   * using it. True when the directory is gone, or was never Tomo's to delete:
   * the record may go; false keeps the record, for the next sweep to try again.
   */
  private removeScratch(record: SubsessionRecord, tasks: readonly SubsessionRecord[] = this.store.list()): boolean {
    if (record.backend !== "acp" || (record.acp?.scratch !== true && record.acp?.home !== true)) return true;
    if (this.driving.has(record.id) || this.inflight.has(record.id)) return false;
    // Another task working in it (a record from before spawn refused that): kept while that record is.
    const dir = record.acp.cwd;
    if (record.acp.scratch && tasks.some((t) => t.id !== record.id && t.acp && (t.acp.cwd === dir || t.acp.cwd.startsWith(`${dir}/`)))) return false;
    const remove = this.deps.acpRemoveScratch;
    if (!remove) return false;
    try {
      const outcome = remove(record);
      if (outcome === "removed") log.info({ id: record.id }, "Removed an ended agent CLI task's scratch directory");
      return outcome !== "busy";
    } catch (err) {
      log.warn({ err, id: record.id }, "Could not remove an ended agent CLI task's scratch directory; trying again at the next sweep");
      return false;
    }
  }

  /** Delete an ended cloud task's remote session (in the background; tried again by the sweep). */
  private releaseRemote(record: SubsessionRecord): void {
    if (record.backend !== "managed" || !record.remote?.sessionId || record.remote.deleted) return;
    // Even with the switch off: an ended task's remote history is still deleted.
    const backend = this.deps.managedCleanup?.() ?? this.backendFor(record);
    if (!backend.release || this.releasing.has(record.id)) return;
    this.releasing.add(record.id);
    void backend.release(record)
      .catch((err) => log.warn({ err, id: record.id }, "Could not delete an ended cloud task's remote session; trying again later"))
      .finally(() => this.releasing.delete(record.id));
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
      sent = this.speak(key, "fallback", truncate(text, FALLBACK_MAX));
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
    if (record.status === "waiting") return this.compactRequested.has(record.id) && this.traitsOf(record).harnessCompact ? compactTurn(record) : undefined;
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
    const requested = this.compactRequested.has(record.id) && this.traitsOf(record).harnessCompact;
    // A finished task's inputs it gave up answering are kept, held for the
    // owner's next message, which brings them all back.
    if (!active && throughSeq <= (record.heldThrough ?? 0)) return requested ? compact : undefined;
    const owed = record.status === "active" && this.continueOwed.has(record.id);
    if (!start && !resume && inputs.length === 0 && !owed) return requested ? compact : undefined;
    // Compact first, but only ahead of a turn the task has anyway: an idle or
    // finished task is not woken just to be compacted (task_compact aside).
    if (record.compactPending || requested) return compact;
    const autoCompactsSeen = this.autoCompacts.get(record.id);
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

    this.mirrorAfterRound(id);

    if (turn.kind === "compact") {
      // Left until its result is written: a write that fails runs it again, like compactPending.
      const asked = this.compactRequested.get(id);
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
        this.compactRequested.delete(id);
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
    const compactsNow = this.autoCompacts.get(id);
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
    if (reminderAnswered) this.autoCompacts.delete(id);
    if (lost && held.length === 0) this.answerLost.set(id, failedTexts);
    else if (!keep || held.length > 0) this.answerLost.delete(id);
    if (!record || record.status !== "active") {
      this.continueOwed.delete(id);
      if (record && held.length > 0) this.handOverUnanswered(record, held);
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
      if (jobs === undefined) this.armCronRecheck();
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

  /**
   * A finished task could not answer what it was sent (stopped, or its
   * turns kept failing). The messages stay on the task, held for the
   * owner's next message to it; the owning session gets a copy in a note
   * and is woken, so it can tell the owner or answer them itself.
   */
  private handOverUnanswered(record: SubsessionRecord, texts: string[]): void {
    const notice = ownerT("subsessions")("finishedUnanswered", { id: record.id, title: record.title });
    const cause: NoticeCause = { kind: "finished_unanswered", reason: "it is finished and could not answer what it was sent (it was stopped, or its turns kept failing)", finished: true,
      detail: `The task keeps these messages and gets them again with the owner's next message to it. Answer the owner yourself if you can, or tell them the task will get them when they next write to it. What it was sent:\n\n${texts.join("\n\n")}` };
    // One pinned note carries the notice and the messages (and its wake).
    // Only when it cannot be saved: the messages in a plain note with a wake,
    // and the notice straight to the chat, so neither is lost.
    if (this.noticeToMain(record.parentKey, notice, cause, record)) return;
    this.deps.queuePendingNote(record.parentKey, formatTomoEvent("subsession-unanswered",
      `Sub-session ${record.id} ("${record.title}") is finished and could not answer what it was sent (it was stopped, or its turns kept failing). The task keeps these messages and gets them again with the owner's next message to it. What it was sent:\n\n${texts.join("\n\n")}`,
      { name: record.id }));
    this.outward(() => this.deps.wakeScope(record.parentKey, formatTomoEvent("subsession-unanswered",
      "A finished sub-session could not answer what it was sent; the messages are in a note above. Answer the owner yourself if you can, or tell them the task will get the messages again when they next write to it.",
      { name: "check" }), record.id));
    this.tellDirect(record, notice);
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
      this.armQuotaResume(outcome.record);
      this.tellScope(outcome.record, notice, {
        kind: why.kind, reason,
        ...(why.failure ? { failure: outcome.record.lastFailure ?? {} } : {}),
      }, told);
    }
    this.schedule();
    return outcome.ok;
  }

  /**
   * A task paused for usage (`pausedBy.kind` "quota") with its window's reset
   * time known goes on by itself once that window resets: a timer releases
   * the pause (→ queued, through the scheduler like any release), and the
   * gate looks at the usage again before its turn. Armed at the pause and,
   * for pauses made before a restart, at start(). A task no longer in that
   * same pause when the timer fires (lifted, cancelled, paused anew) is left
   * alone. Without a reset time it waits for a word, as before.
   */
  private armQuotaResume(record: SubsessionRecord): void {
    const resetsAt = record.pausedBy?.kind === "quota" ? record.pausedBy.resetsAt : undefined;
    if (!this.open || resetsAt === undefined || record.status !== "waiting" || record.waitingOn !== "owner") return;
    const id = record.id;
    this.clearQuotaResume(id);
    // A little past the reset, so the provider's window has rolled over; capped at what setTimeout takes (re-armed then).
    this.setQuotaResumeTimer(id, resetsAt, Math.min(Math.max(0, resetsAt - this.now()) + QUOTA_RESUME_SLACK_MS, MAX_TIMER_MS));
  }

  private setQuotaResumeTimer(id: string, resetsAt: number, delay: number): void {
    const timer = setTimeout(() => {
      this.quotaResumeTimers.delete(id);
      try {
        this.resumeAfterQuotaReset(id, resetsAt);
      } catch (err) {
        // The table could not be read or written just now: asked again by a
        // timer (never at once), or the task would wait for a word after all.
        log.error({ err, id }, "Sub-session resume after a usage reset failed; trying again");
        if (this.open && !this.deps.isStopping()) this.setQuotaResumeTimer(id, resetsAt, SETTLE_RETRY_MS);
      }
    }, delay);
    timer.unref?.();
    this.quotaResumeTimers.set(id, timer);
  }

  private clearQuotaResume(id: string): void {
    const timer = this.quotaResumeTimers.get(id);
    if (!timer) return;
    clearTimeout(timer);
    this.quotaResumeTimers.delete(id);
  }

  private resumeAfterQuotaReset(id: string, resetsAt: number): void {
    if (!this.open || this.deps.isStopping()) return;
    const record = this.store.get(id);
    const samePause = (r: SubsessionRecord) => r.status === "waiting" && r.waitingOn === "owner" && r.pausedBy?.kind === "quota" && r.pausedBy.resetsAt === resetsAt;
    if (!record || !samePause(record)) return;
    if (this.now() < resetsAt) {
      this.armQuotaResume(record);
      return;
    }
    const outcome = this.transition(id, "release", {
      reason: "its usage window reset",
      expectFrom: ["waiting"],
      guard: (r) => (samePause(r) ? undefined : NOT_RELEASABLE),
      patch: (r) => {
        // A full queue goes on with what it holds: the line is left out, never the release.
        if (!inputQueueFull(r)) appendInput(r, formatTomoEvent("subsession-continue", "The usage window that paused you has reset. Continue with the task."), HARNESS);
        (r.updates ??= []).push({ at: this.now(), text: ownerT("subsessions")("resumedAfterQuotaReset"), kind: "release" });
      },
    });
    if (!outcome.ok) {
      if (outcome.refused !== NOT_RELEASABLE) log.warn({ id, refused: outcome.refused }, "Could not resume a sub-session after its usage window reset; it waits for a word");
      return;
    }
    log.info({ id }, "A sub-session's usage window reset; it goes on");
    this.schedule();
  }

  // ---------------------------------------------------------------------
  // Mirror: the owning session sees the owner <-> task conversation
  // ---------------------------------------------------------------------

  /**
   * What the owning session has not seen yet of its tasks' conversations
   * with the owner, as one event (undefined when nothing is new). Read from
   * the table at the moment a turn takes it, so rounds that piled up while
   * the session was busy arrive as one note. Nothing is marked seen here:
   * `markMirrorSeen` does that once the turn that carried it completed.
   */
  mirrorNote(scope: string): MirrorNote | undefined {
    if (!this.available()) return undefined;
    let tasks: SubsessionRecord[];
    try {
      tasks = this.store.list().filter((t) => t.parentKey === scope);
    } catch {
      return undefined;
    }
    const shown: Array<{ record: SubsessionRecord; entries: SubsessionConversationEntry[] }> = [];
    const upTo: Record<string, number> = {};
    for (const record of tasks) {
      // What the task handed to the session as a note it has read there.
      const entries = record.conversation.filter((e) => e.seq > record.mirrorSeenSeq && !e.noted);
      if (entries.length === 0) continue;
      shown.push({ record, entries });
      upTo[record.id] = entries.at(-1)!.seq;
    }
    if (shown.length === 0) return undefined;
    return { text: formatMirrorNote(shown), upTo };
  }

  /** Does the scope have unseen words the owner wrote to one of its tasks (what a mirror turn is for)? */
  hasUnseenOwnerWords(scope: string): boolean {
    try {
      return this.store.list().some((t) => t.parentKey === scope && t.conversation.some((e) => e.seq > t.mirrorSeenSeq && e.from === "owner"));
    } catch {
      return false;
    }
  }

  /** Does the scope have conversation it has not seen? */
  hasUnseenMirror(scope: string): boolean {
    try {
      return this.store.list().some((t) => t.parentKey === scope && t.conversation.some((e) => e.seq > t.mirrorSeenSeq && !e.noted));
    } catch {
      return false;
    }
  }

  /** The turn that carried a mirror note completed: those lines are seen. */
  markMirrorSeen(upTo: Record<string, number>): void {
    for (const [id, seq] of Object.entries(upTo)) {
      this.safely(() => this.store.update(id, (r) => { r.mirrorSeenSeq = Math.max(r.mirrorSeenSeq, seq); }), "mark mirror seen");
    }
  }

  /**
   * A round ended (a task turn, or its fallback send): in "turn" mode, wake
   * the owning session to see it. Only when the owner wrote to the task
   * directly (words the owning session has no other way to learn): what the
   * task itself said, the owner has already read, and it waits, as the
   * mirror note, for the session's next turn. Nor while the 5-hour window is at the quota pause: a silent
   * turn on the main conversation is exactly what that headroom is kept for.
   */
  private mirrorAfterRound(id: string): void {
    if (this.deps.config().mirror !== "turn" || !this.deps.mirrorWake) return;
    const record = this.safeGet(id);
    if (!record || !record.conversation.some((e) => e.seq > record.mirrorSeenSeq && e.from === "owner")) return;
    if (!this.mirrorTurnAllowed()) return;
    this.safely(() => this.deps.mirrorWake!(record.parentKey), "mirror wake");
  }

  /**
   * May a mirror turn run now? Not while the quota window is at the quota
   * pause. Asked when the wake is queued AND when it runs (the window can
   * fill while it waits behind the session's other turns).
   */
  mirrorTurnAllowed(): boolean {
    const reading = this.quotaAtPause();
    if (reading) {
      log.debug({ window: reading.window, percent: reading.percent }, "Quota window nearly used; the mirror waits for the owning session's next turn");
      return false;
    }
    return true;
  }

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
      if (outcome.ok && outcome.record.pausedBy?.kind !== "quota") this.clearQuotaResume(id);
      // Ended by anything but the relay that answers it, or replaced by a new
      // question: it no longer stands.
      if (outcome.ok && ask && event === "relay" && !outcome.record.askViaMain) {
        // Answered by the main session: an unread copy of the question must not
        // be put to the owner later.
        const answered = ask;
        if (answered.note) this.withdrawMessageNote(outcome.record.parentKey, (n) => messageNoteNameOf(n) === answered.note);
      } else if (outcome.ok && ask && !sameQuestion(ask, outcome.record.askViaMain)) {
        this.retractQuestion(outcome.record, ask, event === "owner_message" ? "the owner wrote to it directly"
          : outcome.record.askViaMain ? "it asked a new question" : `it is ${outcome.record.status} now`);
      }
    };
    return { outcome, after };
  }

  /**
   * A task that failed may still hold what the owner said to it and it never
   * answered: the notice hands that back (the record, and those inputs with
   * it, is forgotten 30 days on).
   */
  private reportFailure(record: SubsessionRecord, notice: OwnerText, cause: NoticeCause): void {
    const unanswered = record.pendingInput.filter(isOwnerInput);
    if (unanswered.length === 0) {
      this.tellScope(record, notice, cause);
      return;
    }
    const list = unanswered.slice(0, UNANSWERED_MAX).map((i) => `• ${truncate((i.words ?? i.text).trim(), UNANSWERED_EXCERPT)}`).join("\n");
    this.tellScope(record, ownerT("subsessions")("withUnanswered", { notice, count: unanswered.length, list }), cause);
    this.handBack(record);
  }

  /**
   * The owner's unanswered input, in full, to the owning session as a pinned
   * note: the one copy that outlives the record. Marked on the record once the
   * note is on disk; until then the sweep keeps the record and tries again.
   */
  private handBack(record: SubsessionRecord): boolean {
    const unanswered = record.pendingInput.filter(isOwnerInput);
    const note = formatTomoEvent("subsession-handback", [
      `Sub-session ${record.id} ("${record.title}") failed before it answered ${unanswered.length === 1 ? "this message" : `these ${unanswered.length} messages`} passed on for the owner. Here in full; decide with the owner whether ${unanswered.length === 1 ? "it still needs" : "they still need"} doing:`,
      ...unanswered.map((i, n) => `${n + 1}. ${(i.words ?? i.text).trim()}`),
    ].join("\n\n"), { name: record.id });
    if (!this.deps.queuePendingNote(record.parentKey, note)) {
      log.warn({ id: record.id }, "Could not write a failed sub-session's handback note; the record is kept and it is tried again");
      return false;
    }
    try {
      this.store.update(record.id, (r) => { r.handedBack = true; });
    } catch (err) {
      log.error({ err, id: record.id }, "Could not mark a sub-session's input handed back");
      return false;
    }
    return true;
  }

  /**
   * A turn the task gives itself (no owner input in it) is held when it has
   * been active on its own past `maxActiveHours`, or when the 5-hour or the
   * weekly window is at `quotaPauseAtPct` or more: it pauses for the owner (one notice).
   * The owner's word wakes it, or the owning session's note (`releaseByMain`);
   * after either, a time cap counts from there and a usage pause is not made
   * again until the window that made it resets (`quotaPass`). "again": the
   * pause was refused (the owner's input just landed): plan the turn afresh.
   */
  private gateOwnTurn(record: SubsessionRecord, compact: boolean): "run" | "paused" | "again" {
    // The owner started it (/s start): its first turn is theirs, and a
    // /compact before that turn does not use the pass up.
    const startedByOwner = compact ? this.ownerStarted.has(record.id) : this.ownerStarted.delete(record.id);
    if (record.status !== "active") return "run";
    const reading = this.quotaReading();
    const threshold = this.quotaPausePercent();
    // The owner's words a pause kept (a failed or stopped turn carried them)
    // are not a new word of theirs: a release by the owning session brings
    // them back, and must not pass the gate on them.
    if (startedByOwner || hasNewOwnerInput(record)) return "run";
    const capHours = this.deps.config().maxActiveHours;
    if (capHours > 0) {
      const ownMs = activeTotalMs(record, this.now()) - (record.activeAtOwnerInputMs ?? 0);
      if (ownMs >= capHours * 3_600_000) {
        log.info({ id: record.id, ownMs, capHours }, "Sub-session over its wall-clock cap; pausing for the owner");
        return this.pause(record, { kind: "active_hours_cap", reason: `active ${capHours}h on its own (subsessions.maxActiveHours)` },
          ownerT("subsessions")("activeCap", { id: record.id, title: record.title, hours: capHours }), newOwnerInputPending) ? "paused" : "again";
      }
    }
    // Only a task whose turns spend the Claude subscription's quota is held
    // for it (a cloud task's own spend cap stands in).
    if (reading && reading.percent >= threshold && this.traitsOf(record).claudeQuota) {
      // A go-ahead after a quota pause stands until the window that made the
      // pause resets, whichever window is the fuller one now (a time, so a
      // reset nobody was running to see ends it all the same).
      if (record.quotaPass && this.now() < record.quotaPass.until) {
        log.debug({ id: record.id, window: reading.window, percent: reading.percent }, "Quota window nearly used, but the task was told to go on; not pausing it again");
        return "run";
      }
      const percent = Math.round(reading.percent);
      log.info({ id: record.id, window: reading.window, percent: reading.percent, threshold }, "Quota window nearly used; pausing a sub-session for the owner");
      const windowName = reading.window === "weekly" ? "weekly (all models)" : "5-hour";
      const vars = { id: record.id, title: record.title, percent };
      // With the reset time known it goes on by itself then (armQuotaResume).
      const t = ownerT("subsessions");
      const notice = reading.resetsAt !== undefined
        ? (reading.window === "weekly" ? t("quotaHighWeeklyResumes", vars) : t("quotaHighResumes", vars))
        : (reading.window === "weekly" ? t("quotaHighWeekly", vars) : t("quotaHigh", vars));
      // Kept with the pause: a go-ahead is good until this window resets.
      return this.pause(record, { kind: "quota", ...(reading.resetsAt !== undefined ? { resetsAt: reading.resetsAt } : {}), reason: `the ${windowName} quota window is at ${percent}% (pauses at ${threshold}%, subsessions.quotaPauseAtPct)` },
        notice, newOwnerInputPending) ? "paused" : "again";
    }
    return "run";
  }

  private quotaPausePercent(): number {
    return this.deps.config().quotaPauseAtPct ?? QUOTA_PAUSE_PERCENT;
  }

  /** The quota reading when it is at the pause threshold or over; undefined below it, unknown or unreadable. */
  private quotaAtPause(): QuotaGateReading | undefined {
    const reading = this.quotaReading();
    return reading && reading.percent >= this.quotaPausePercent() ? reading : undefined;
  }

  /** The fuller quota window's share used, or undefined: none known, or unreadable (fail open, logged). */
  private quotaReading(): QuotaGateReading | undefined {
    if (!this.deps.quotaReading) return undefined;
    try {
      const reading = this.deps.quotaReading();
      this.quotaReadFailing = false;
      return reading;
    } catch (err) {
      if (!this.quotaReadFailing) log.warn({ err }, "Could not read the quota samples; sub-session turns are not held for quota");
      else log.debug({ err }, "Quota samples still unreadable");
      this.quotaReadFailing = true;
      return undefined;
    }
  }

  private noticeSeq = 0;

  /** Strictly increasing within the process; a label only (a task's notice note is never matched by name). */
  private nextNoticeOccurrence(): number {
    this.noticeSeq = Math.max(this.noticeSeq + 1, this.now());
    return this.noticeSeq;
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
    if (this.driving.has(record.id) || this.settleTimers.has(record.id) || this.registryHeld.has(record.id) || this.compactRequested.has(record.id)) return false;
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

  /**
   * A compact asked for that will not run after all. Its reminder was taken
   * back for it, so the task may be told again in the same stretch once idle.
   */
  private dropCompactRequest(id: string): void {
    if (!this.compactRequested.delete(id)) return;
    this.safely(() => this.store.update(id, (r) => { if (r.lastTurnAt !== undefined && r.idleNotifiedFor === r.lastTurnAt) delete r.idleNotifiedFor; }), "let an idle reminder be given again");
  }

  /**
   * The SDK compacted a task's conversation on its own (`compact_boundary`
   * with trigger "auto": context near the model's window, in the middle of a
   * turn). Kept with the task's other compactions, with the sizes the SDK
   * gave. The turn's own reading follows when it ends (`lastContextTokens`).
   * A `/compact` turn is not told here: its result is recorded when it ends.
   * Like after a `/compact`, the task's next turn starts with its task record
   * (postCompactReminder): the SDK's summary does not carry the plan, the
   * checkpoint or what the owner asked for in full.
   */
  noteAutoCompaction(sessionKey: string, sizes: { before?: number; after?: number }): void {
    const id = taskIdFromSessionKey(sessionKey);
    if (!id) return;
    const tokens = (n: number | undefined) => (typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : undefined);
    const before = tokens(sizes.before), after = tokens(sizes.after);
    // First, so the reminder is owed even when the write below fails.
    this.autoCompacts.set(id, (this.autoCompacts.get(id) ?? 0) + 1);
    try {
      this.store.update(id, (r) => {
        const entry: SubsessionCompaction = { at: this.now(), by: "auto", ok: true, ...(before !== undefined ? { before } : {}), ...(after !== undefined ? { after } : {}) };
        r.compactions = [...(r.compactions ?? []), entry].slice(-COMPACTIONS_KEEP);
        r.postCompactReminder = true;
      });
    } catch (err) {
      log.warn({ err, id }, "Could not record a sub-session's automatic compaction");
    }
  }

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

  /**
   * task_compact: a `/compact` of an idle local task now, through the same
   * compact turn as `compactPending`, with nothing else: the task is not
   * woken and gets no prompt. Refused for a task that is running or has a
   * turn owed, an ended one, a cloud one, or one with no conversation yet.
   * The result lands on its record (`compactions`).
   */
  compactNow(scope: string, id: string, reason?: string): { ok: true; record: SubsessionRecord; before?: number } | { ok: false; error: string } {
    if (!this.open) return { ok: false, error: "sub-sessions are still starting up; try again in a moment." };
    let record: SubsessionRecord | undefined;
    try { record = this.store.get(id); } catch { return { ok: false, error: "the task table can't be read right now; try again later." }; }
    if (!record || record.parentKey !== scope) return { ok: false, error: `no task ${id} in this conversation.` };
    if (!this.traitsOf(record).harnessCompact) return { ok: false, error: record.backend === "managed" ? `${id} runs in the cloud, whose sessions compact on their own; task_compact is for tasks on this machine.` : `${id}'s session compacts on its own; task_compact is for Claude sessions on this machine.` };
    if (TERMINAL_STATUSES.has(record.status)) return { ok: false, error: `${id} is ${record.status} and will not run again; there is nothing worth compacting.` };
    if (this.compactRequested.has(id)) return { ok: false, error: `${id} is already being compacted; task_status ${id} shows the result once it is done.` };
    if (!this.isIdle(record)) {
      const background = this.backendFor(record).hasBackgroundWork?.(record) === true;
      return { ok: false, error: background
        ? `${id}'s own background work is still running; it can't be compacted until that is done.`
        : `${id} is ${record.status === "queued" ? "queued" : "running or has a turn about to start"}; it can't be compacted now. Its session also compacts on its own when its context nears the window; try again once it is idle (waiting or finished, with nothing running).` };
    }
    if (!this.backendFor(record).hasSession(record)) return { ok: false, error: `${id} has no conversation yet; there is nothing to compact.` };
    // Its turn would be held for the registry (mayRun): not accepted now, rather than dropped later.
    if (this.backendFor(record).hasLiveSession?.(record) !== true && !this.deps.registryReadable()) {
      return { ok: false, error: "the session registry can't be read right now, so its conversation can't be loaded; try again later." };
    }
    const before = record.lastContextTokens;
    const said = reason?.trim() ? oneLine(reason, PROGRESS_TEXT_MAX) : undefined;
    this.compactRequested.set(id, { ...(before !== undefined ? { before } : {}), ...(said ? { reason: said } : {}) });
    // Its reminder is answered: an unread one is taken back.
    this.withdrawMessageNote(record.parentKey, (n) => parseIdleNoteName(messageNoteNameOf(n))?.id === id);
    log.info({ id, before, reason: said }, "Compacting an idle sub-session for its owning session (task_compact)");
    this.kick(id);
    if (!this.driving.has(id)) {
      // Nothing took it (a settle retry or the registry hold got there first): not asked after all.
      this.compactRequested.delete(id);
      return { ok: false, error: `${id} can't be compacted right now; try again later.` };
    }
    return { ok: true, record, ...(before !== undefined ? { before } : {}) };
  }

  /**
   * A harness notice about a task: handed to the owning session
   * (record.parentKey: a group's task to that group, never the owner's DM)
   * as a pinned note with a wake, which decides whether and how the owner
   * hears it; only when that note cannot be saved does it go straight to
   * the chat (tellDirect), so it is never lost.
   */
  private tellScope(record: SubsessionRecord, notice: OwnerText, cause: NoticeCause, told?: () => void): void {
    if (this.noticeToMain(record.parentKey, notice, cause, record)) {
      told?.();
      return;
    }
    this.tellDirect(record, notice, told);
  }

  /**
   * The notice as a PINNED `subsession-message` note on `key` (never dropped
   * by the note cap, kept across a restart, which wakes for it again), and a
   * merged silent wake there. Named by the task and the notice's words: the
   * same notice while the first is still unread adds nothing. False when it
   * could not be saved (or nothing would wake for it): the caller sends it
   * straight to the chat instead.
   */
  private noticeToMain(key: string, notice: OwnerText, cause: NoticeCause, record?: SubsessionRecord): boolean {
    if (!this.deps.messageWake) return false;
    const name = noticeNoteName(record?.id, notice, cause, record ? this.nextNoticeOccurrence() : 0);
    let saved = false;
    try {
      // Only a notice about the list itself is ever said twice (at each start
      // while it holds); a task's notice is one event each time, never matched.
      saved = (!record && this.deps.hasPendingNote(key, (n) => messageNoteNameOf(n) === name))
        || this.deps.queuePendingNote(key, formatNoticeNote(notice, cause, name, record));
    } catch (err) {
      log.error({ err, id: record?.id }, "Could not queue a sub-session notice for the main session; sending it to the chat");
    }
    if (!saved) {
      log.warn({ id: record?.id, kind: cause.kind }, "Sub-session notice could not be handed to the main session; sending it to the chat");
      this.withdrawMessageNote(key, (n) => messageNoteNameOf(n) === name);
      return false;
    }
    this.wakeForMessages(key);
    return true;
  }

  /**
   * The fallback for a notice whose note could not be saved: straight to the
   * owning scope's chat, and a note so the owning session knows it was said.
   */
  private tellDirect(record: SubsessionRecord, notice: OwnerText, told?: () => void): void {
    this.deps.queuePendingNote(record.parentKey, formatTomoEvent("subsession-activity",
      `The harness told the owner about sub-session ${record.id} ("${record.title}"): ${truncate(notice, ACTIVITY_NOTE_EXCERPT)}`,
      { name: record.id }));
    this.outward(() => { void this.deps.noticeToScope(record.parentKey, notice).then(told).catch((err) => log.warn({ err, id: record.id }, "Sub-session notice failed")); });
  }

  /**
   * A notice about sub-sessions as a whole (no task): to the owner's main
   * session, like a task's notice. Straight to the owner's DM when the
   * session registry cannot be read (the main session cannot load its own
   * conversation then either), when the owner's session is not known, or
   * when the note cannot be saved.
   * `sent`: called once the notice has gone out or its note is on disk (not
   * when it could not be sent, or failed).
   */
  private noticeOwner(text: OwnerText, sent?: () => void): void {
    let ownerKey: string | undefined;
    try { ownerKey = this.deps.registryReadable() ? this.deps.ownerKey?.() : undefined; } catch { ownerKey = undefined; }
    if (ownerKey && this.noticeToMain(ownerKey, text, { kind: "subsessions", reason: "a problem with the sub-session list itself" })) {
      sent?.();
      return;
    }
    this.outward(() => {
      void this.deps.noticeOwner(text).then((ok) => { if (ok !== false) sent?.(); else log.warn("Sub-session notice not sent: no reachable owner DM"); },
        (err: unknown) => log.warn({ err }, "Sub-session notice failed"));
    });
  }

  /**
   * Why a task that has finished a turn is failed for having no
   * conversation, and the owner's notice: `reason` and failedNoSession,
   * except for a conversation on OpenCode while the switch is off, which
   * says so.
   */
  private noConversation(record: SubsessionRecord, reason: string): { reason: string; notice: OwnerText } {
    let off: boolean;
    try { off = this.deps.opencode?.strandedWhileOff(record.sessionKey) === true; } catch { off = false; }
    return off
      ? { reason: "its conversation is on OpenCode, and runtimes.opencode is off", notice: ownerT("subsessions")("failedOpencodeOff", { id: record.id, title: record.title }) }
      : { reason, notice: ownerT("subsessions")("failedNoSession", { id: record.id, title: record.title }) };
  }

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

/** The `/compact` turn: the prompt goes as is, carries no input and wakes nothing. */
function compactTurn(record: SubsessionRecord): PlannedTurn {
  return { kind: "compact", prompt: `/compact ${compactInstructions(record)}`, throughSeq: 0, afterCompact: false, fromOwner: false, ownerMessage: false, resume: false, start: false };
}

/**
 * A forced task_finish's report: a short notice FIRST (the count and the start
 * of each unread input, so the report note's excerpt shows it), the report,
 * then every unread input in full at the end (task_status shows the whole
 * report).
 */
function withUnreadAtFinish(report: string, unread: SubsessionInput[]): string {
  const n = unread.length;
  // The start of what was said (an owner relay's own words, a note's text);
  // in full, the whole input as the task would get it (a relay's note AND
  // the owner's messages attached to it).
  const listed = unread.slice(0, UNREAD_AT_FINISH_LISTED).map((i, k) => `${k + 1}. ${truncate((i.words ?? i.text).trim().replace(/\s+/g, " "), UNREAD_AT_FINISH_SUMMARY)}`);
  const texts = unread.map((i) => i.text.trim());
  const more = n - listed.length;
  const notice = [
    `[Tomo: this task finished with ${n} message${n === 1 ? "" : "s"} it never read (task_finish was refused ${MAX_FINISH_REFUSALS} turns in a row while more kept arriving). They stay with the task, which still gets them as a finished task. In short:`,
    ...listed,
    ...(more > 0 ? [`(and ${more} more)`] : []),
    `Each in full at the end of this report (up to ${UNREAD_AT_FINISH_FULL_MAX} characters in all): read it with task_status.]`,
  ].join("\n");
  let budget = UNREAD_AT_FINISH_FULL_MAX;
  const full = texts.map((t, k) => {
    const shown = budget <= 0 ? "(not shown: over the length kept in a report)" : truncate(t, budget);
    budget -= t.length;
    return `${k + 1}. ${shown}`;
  });
  return [notice, report, `[Tomo: the ${n} unread message${n === 1 ? "" : "s"} in full:]\n${full.join("\n")}`].join("\n\n");
}
