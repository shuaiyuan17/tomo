/**
 * The sub-session service's own types: what it needs from the agent
 * (SubsessionServiceDeps) and what its calls answer with. Types only.
 */
import type { SubsessionConfig } from "../../config.js";
import type { OwnerText } from "../../i18n/index.js";
import type { QuotaGateReading } from "../../usage/limits-log.js";
import type { TaskBackend } from "./backend.js";
import type { TurnFailure } from "./failure.js";
import type { SubsessionStore, TransitionOutcome } from "./store.js";
import type { PauseKind, SubsessionRecord, SubsessionStatus } from "./types.js";

/** task_finish's outcome: `unread` when it was refused for input the task has not read. */
export type FinishOutcome = TransitionOutcome | { ok: false; from: SubsessionStatus | null; record?: SubsessionRecord; refused?: string; unread: number };

/** How a task turn ended, as the agent's turn runner saw it. */
export interface TaskTurnOutcome {
  /** Ran to its normal result. */
  ok: boolean;
  /** The owner stopped it. */
  stopped?: boolean;
  /**
   * Set by the service, not the runner: the turn was stopped to take newer
   * input (task_message's interrupt), not by the owner. No failure and no
   * pause: its inputs go out again with the new one.
   */
  interrupted?: boolean;
  /** Shutdown refused or cut it short: not an outcome at all. */
  shutdown?: boolean;
  /**
   * What the model wrote as plain text (kept out of chat), when it was not a
   * silent reply. Sent as a fallback when the owner's message got no answer.
   */
  response?: string;
  /**
   * Set by the service, not the runner: the turn completed, but its answer
   * to the owner could not be sent. The owner's input is kept (marked as
   * possibly seen) and the next turn answers again.
   */
  answerUndelivered?: boolean;
  /** A failed turn: what it left of why (see ./failure.ts). */
  failure?: TurnFailure;
  /**
   * The turn stopped at the task's spend cap (a cloud-hosted task's session
   * budget), in US cents: the task pauses for the owner, whose word alone
   * raises the cap. `unsent`: it stopped before this turn's prompt went out
   * (earlier work reached the cap), so nothing the turn carried was delivered.
   */
  budget?: { spentCents: number; capCents: number; unsent?: true };
}

export type OwnerMessageResult =
  | { ok: true; record: SubsessionRecord; duplicate: boolean }
  /**
   * `unknown`: no such task in this scope; `ended`: cancelled, failed or
   * archived; `unreadable`: the table; `full`: PENDING_INPUT_MAX inputs are
   * already waiting (refused, never dropped: the caller sends it elsewhere);
   * for a task in the cloud, `secret`: it holds one, and `unchecked`: the
   * stored credentials to check it for are not known right now.
   */
  | { ok: false; reason: "unknown" | "ended" | "unreadable" | "full" | "secret" | "unchecked" };

/** The unseen part of a scope's task conversations (see SubsessionService.mirrorNote). */
export interface MirrorNote {
  text: string;
  /** Task id → the newest seq the note shows. */
  upTo: Record<string, number>;
}

export interface SubsessionServiceDeps {
  store: SubsessionStore;
  config(): SubsessionConfig;
  /**
   * Run one silent turn on a task key, queued on that key like any other
   * turn. `bare`: send the prompt exactly as given (a `/compact` command must
   * lead its message), with no pending notes or stamp in front.
   */
  runTaskTurn(key: string, prompt: string, opts: { bare: boolean }): Promise<TaskTurnOutcome>;
  /** Is a turn in flight on the key right now? */
  hasTurnInFlight?(key: string): boolean;
  /**
   * Does the key's live session still have its own background work (a
   * background command or subagent running, or one that finished and whose
   * report turn is still due)? Display only: it never changes the lifecycle.
   */
  hasBackgroundWork?(key: string): boolean;
  /** Close the key's live session (idle), so its next turn is built afresh. */
  closeSession?(key: string): void;
  /**
   * A harness notice about a task, to the owning scope's chat: only when its
   * note to the owning session could not be saved. Rejects when it did not go out.
   */
  noticeToScope(parentKey: string, text: OwnerText): Promise<void>;
  queuePendingNote(key: string, note: string): boolean;
  /**
   * Queue a note and run `also` in the same database transaction (the notes
   * and the task table share one database): both commit, or neither, and a
   * note that did not commit is not held in memory either. Returns whether
   * it committed.
   */
  queuePendingNoteWith(key: string, note: string, also: () => void): boolean;
  /**
   * Take back a note just queued whose write failed (the sender is told it
   * was not handed over, so it must not reach a turn from memory).
   */
  withdrawPendingNote?(key: string, match: (note: string) => boolean): boolean;
  hasPendingNote(key: string, predicate: (note: string) => boolean): boolean;
  /**
   * Write the session's pending notes (queued and in flight) to disk again.
   * A note whose first write failed is still held in memory, so finding it
   * there does not mean it is durable. Returns false when the write fails.
   */
  persistPendingNotes?(key: string): boolean;
  /** A harness notice to the owner's own chat (no task to attribute it to). `false`: it could not be sent (no reachable DM). */
  noticeOwner(text: OwnerText): Promise<boolean | void>;
  /** The owner's own main session key (where notices about sub-sessions as a whole go). */
  ownerKey?(): string | undefined;
  /**
   * A silent turn on the owning session that reads the notes queued for it.
   * `taskId`: the task it is for, so the Cost page charges the turn to it.
   */
  wakeScope(parentKey: string, prompt: string, taskId?: string): void;
  /** The last turn's context reading on a key, if any. */
  contextUsage(key: string): { used: number; estimated: boolean; max?: number } | undefined;
  /** Enabled cron jobs that deliver to `key`; undefined when the cron store cannot be read (unknown, not zero). */
  cronJobCount(key: string): number | undefined;
  removeCronJobs(key: string): void;
  /** Soft-stop the key's live session, then close it; hard close after `timeoutMs`. */
  stopSession(key: string, timeoutMs: number): Promise<void>;
  /** Soft-stop only the key's running turn (the session stays); false when none runs. */
  stopTurn?(key: string): Promise<boolean>;
  /**
   * Registry: could it be read? An unreadable registry answers from an empty
   * or stale state, so nothing it says about task sessions is acted on.
   */
  registryReadable(): boolean;
  /** Registry: does the key have an SDK session to resume? */
  hasSdkSession(key: string): boolean;
  /** The key's conversation is live in memory (a turn there needs no resume). */
  hasLiveSession?(key: string): boolean;
  ensureRegistryEntry(key: string): void;
  /** Unlink the key's registry entry (it then expires with the usual 30-day TTL). */
  unlinkRegistryEntry(key: string): void;
  /** Active registry keys that are task keys. */
  registryTaskKeys(): string[];
  isStopping(): boolean;
  /**
   * What the quota gate reads: the fuller of the subscription's 5-hour and
   * weekly windows (`readQuotaGateReading`), 0–100; undefined when neither is
   * known (no quota samples yet, API-key auth). Throws when the samples
   * cannot be read: the gate then lets the turn run (fail open).
   */
  quotaReading?(): QuotaGateReading | undefined;
  /**
   * Before a task's own turn is gated: take a fresh usage reading when the
   * last one is stale, waiting a bounded time (QuotaGateReader.ensureFresh).
   * Never rejects.
   */
  freshenQuota?(): Promise<void>;
  now?(): number;
  /**
   * mirror "turn": a silent turn on the owning session, which takes the
   * unseen conversation as its prefix. Merged while one is already queued.
   */
  mirrorWake?(parentKey: string): void;
  /**
   * A silent turn on the owning session for the `subsession-message` and
   * `subsession-report` notes its tasks handed it. Merged while one is
   * queued; it runs only if such a note is still unread when it starts, and
   * is retried with backoff while one stays unread.
   */
  messageWake?(parentKey: string): void;
  /**
   * The backend for cloud-hosted tasks (records with `backend: "managed"`),
   * or undefined while it is not set up (switch off, no key).
   */
  managedBackend?(): TaskBackend | undefined;
  /** Cloud tasks' limits: the per-task spend cap (US cents), which is also each owner go-ahead's step. */
  managedLimits?(): { budgetCents: number } | undefined;
  /** The cloud backend whatever the switch says, to stop a cancelled task and delete an ended task's remote session. */
  managedCleanup?(): TaskBackend | undefined;
  /** The credential redactor knows every value the broker holds (false: a brief can't be checked for them yet). */
  managedSecretsKnown?(): boolean;
  /**
   * The backend for tasks run in another vendor's agent CLI (records with
   * `backend: "acp"`), or undefined while it is off (acp.enabled).
   */
  acpBackend?(): TaskBackend | undefined;
  /** Is `parentKey` a group with the owner's reach (`groupFullAccess`, permissions/group-policy.ts)? Absent: none is. */
  ownerEquivalentScope?(parentKey: string): boolean;
  /**
   * Where a new acp task on this agent works: the agent must be configured,
   * and a given cwd must resolve inside one of acp.roots; none given, the
   * task's own scratch directory (`scratch`: the id is appended).
   * `readOnly`: asked for, or the agent is always so; an agent with no
   * read-only mode Tomo knows refuses it.
   */
  acpPlace?(agent: string, cwd?: string, readOnly?: boolean): { ok: true; agent: string; cwd: string; scratch?: boolean; readOnly?: boolean } | { ok: false; error: string };
  /**
   * An acp task was archived or forgotten (only what mayCleanUp allows):
   * delete the scratch directory and the agent home Tomo made for it. Never an owner-given cwd.
   * `busy`: its agent (or the agent's processes) may still be running, so
   * nothing was deleted; `skipped`: not a directory Tomo made for it. Throws
   * when the deletion failed. Busy or failed: the sweep tries again.
   */
  acpRemoveScratch?(record: SubsessionRecord): "removed" | "absent" | "skipped" | "busy";
  /**
   * The second runtime (runtime/select.ts), for a local task whose model is a
   * `provider/model` id. Absent, or with the switch off: every local task is
   * a Claude one, and such an id is refused at spawn as an unknown model.
   */
  opencode?: TaskOpencodeDeps;
}

/** What the service asks about the OpenCode runtime (see SubsessionServiceDeps.opencode). */
export interface TaskOpencodeDeps {
  /** `runtimes.opencode.enabled`, read each time. Nothing else here is asked while it is off. */
  enabled(): boolean;
  /**
   * Does the session manager build this task's session on OpenCode
   * (`chooseRuntime` with the task's parent and model)? The task's traits
   * follow the answer, so they always match the runtime its turns run on.
   */
  runsTask(task: { sessionKey: string; parentKey: string; model: string | undefined }): boolean;
  /**
   * May a new task of `parentKey` be started on `model`, a `provider/model`
   * id? Null when it may. Otherwise why not, in words for the model that
   * asked, and `claude`: the selector turns the id down (not listed, not the
   * owner's own conversation), so a session would run on Claude's default
   * model; false when the selector would put it on OpenCode and it cannot run
   * there (the runtime not loaded when Tomo started, a `#variant`).
   */
  spawnRefusal(parentKey: string, model: string): { reason: string; claude: boolean } | null;
  /**
   * Does the task's key hold an OpenCode conversation its next turn resumes
   * (its active link, or the one set aside)? Asked, in place of
   * `hasSdkSession`, only for a task whose session runs on OpenCode:
   * `hasSdkSession` counts Claude links alone.
   */
  hasSession(key: string): boolean;
  /**
   * With the switch off: does the key's conversation live on OpenCode, so
   * Claude cannot resume it? Asked only when a task is failed for a missing
   * conversation, to say why.
   */
  strandedWhileOff(key: string): boolean;
}

export type SpawnResult = { ok: true; record: SubsessionRecord } | { ok: false; error: string };

/**
 * How a task's words went: `main` as a note to the owning session, `panel` kept in the web task panel. `waiting`
 * (task_ask): the task now waits for the owner.
 */
export interface SpeakResult {
  ok: boolean;
  error?: string;
  via?: "main" | "panel";
  waiting?: boolean;
  /** task_ask: not handed over after all (input is pending that the turn has not read). */
  withdrawn?: boolean;
  /**
   * Unprompted news handed over without waking the main session (see
   * NOTIFY_WAKE_WINDOW_MS): when it is woken for it at the latest.
   */
  heldUntil?: number;
}

/** What `relay()` says of a pause the main session's note lifted. */
export interface MainRelease { kind: PauseKind; reason?: string }

/** What task_plan did: saved, or refused because the change needs a reason (or the task has no record). */
export type PlanOutcome = { ok: true; record: SubsessionRecord }
  | { ok: false; error: "no_record" | "duplicate_step" }
  /** `missing`: the steps still ahead that left the plan without being filed done (empty: only the order changed). */
  | { ok: false; error: "reason_required"; missing: string[] };
