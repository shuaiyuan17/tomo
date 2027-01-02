/**
 * The sub-session service's own types: what it needs from the agent
 * (SubsessionServiceDeps) and what its calls answer with. Types only.
 */
import type { SubsessionConfig } from "../../config/subsessions.js";
import type { OwnerText } from "../../i18n/index.js";
import type { QuotaGateReading } from "../../usage/limits-log.js";
import type { StopOutcome } from "../../runtime/session.js";
import type { OwnerWords } from "../../sessions/owner-said.js";
import type { ProjectOrigin } from "../turn-origins.js";
import type { OwnerQuestions } from "../owner-questions.js";
import type { TaskBackend } from "./backend.js";
import type { TurnFailure } from "./failure.js";
import type { SubsessionStore, TransitionOutcome } from "./store.js";
import type { PauseKind, SubsessionRecord, SubsessionStatus } from "./types.js";

/** task_finish's outcome: `unread` when it was refused for input the task has not read; `attachment` when a file it attached was refused (why, for the task). */
export type FinishOutcome = TransitionOutcome
  | { ok: false; from: SubsessionStatus | null; record?: SubsessionRecord; refused?: string; unread: number }
  | { ok: false; from: SubsessionStatus | null; attachment: string };

/** Why a file task_finish attached was not filed (`file` in SubsessionServiceDeps.fileAttachment). */
export type AttachmentRefusal = "private" | "missing" | "too_large" | "outside";
/** A file filed for a report: its copy's id, its own name and size, whether it is a picture. */
export interface FiledAttachment { id: string; name: string; size: number; image: boolean }

/** How a task turn ended, as the agent's turn runner saw it. */
export interface TaskTurnOutcome {
  /** Ran to its normal result. */
  ok: boolean;
  /** The owner stopped it. */
  stopped?: boolean;
  /** Set by the service: stopped for newer input (task_message's interrupt); no failure, its inputs go out again. */
  interrupted?: boolean;
  /** Shutdown refused or cut it short: not an outcome at all. */
  shutdown?: boolean;
  /** The model's plain text when not silent, sent as a fallback when the owner's message got no answer. */
  response?: string;
  /** Set by the service: completed, but its answer to the owner did not send; the input stays and the next turn answers. */
  answerUndelivered?: boolean;
  /** A failed turn: what it left of why (see ./failure.ts). */
  failure?: TurnFailure;
  /**
   * Stopped at a cloud task's spend cap, in US cents: it pauses for the owner,
   * whose word alone raises it. `unsent`: stopped before this prompt went out.
   */
  budget?: { spentCents: number; capCents: number; unsent?: true };
}

export type OwnerMessageResult =
  | { ok: true; record: SubsessionRecord; duplicate: boolean }
  /**
   * `unknown`: not in this scope; `ended`: terminal; `unreadable`: the table;
   * `full`: PENDING_INPUT_MAX waiting (refused, never dropped); a cloud task's
   * `secret` (it holds one) or `unchecked` (credentials not known now).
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
  /** One silent turn on a task key, queued like any other. `bare`: the prompt exactly as given (a `/compact` must lead). */
  runTaskTurn(key: string, prompt: string, opts: { bare: boolean }): Promise<TaskTurnOutcome>;
  /** A message was sent to the key's running turn, which reads it at its next tool boundary (AutoBackground.messageWaits). */
  messageWaits?(key: string, stillWaiting: () => boolean): void;
  hasTurnInFlight?(key: string): boolean;
  /** Does the live session still have background work, running or with a report due? Display only. */
  hasBackgroundWork?(key: string): boolean;
  /** Close the key's live session (idle), so its next turn is built afresh. */
  closeSession?(key: string): void;
  /** A notice to the owning scope's chat, only when its note could not be saved. Rejects when not sent. */
  noticeToScope(parentKey: string, text: OwnerText): Promise<void>;
  queuePendingNote(key: string, note: string): boolean;
  /** Queue a note and run `also` in one transaction: both commit or neither (nor is it kept in memory). Whether it committed. */
  queuePendingNoteWith(key: string, note: string, also: () => void): boolean;
  /** Take back a just-queued note whose write failed, so it cannot reach a turn from memory. */
  withdrawPendingNote?(key: string, match: (note: string) => boolean): boolean;
  /** The options of a task's question, kept for the owner (agent/owner-questions.ts). */
  questions?: Pick<OwnerQuestions, "taskAsked" | "pickForTask" | "taskWentOn" | "taskHasOptions" | "taskMoved" | "withdrawEnded">;
  hasPendingNote(key: string, predicate: (note: string) => boolean): boolean;
  /**
   * `from`'s unread notes that `match` go to `to`'s queue, each as `rewrite`
   * gives it, with the notes `add` makes of them on each queue, and `also` in
   * the same write: all or nothing.
   * The notes moved; undefined when nothing committed. Absent: no task moves.
   */
  movePendingNotes?(from: string, to: string, match: (note: string) => boolean, rewrite: (note: string) => string,
    add: (moved: readonly string[]) => { from: readonly string[]; to: readonly string[] }, also: () => void): string[] | undefined;
  /** Write the session's pending notes again (one whose first write failed is only in memory). False on failure. */
  persistPendingNotes?(key: string): boolean;
  /** A harness notice to the owner's own chat (no task to attribute it to). `false`: it could not be sent (no reachable DM). */
  noticeOwner(text: OwnerText): Promise<boolean | void>;
  /** The owner's own main session key (where notices about sub-sessions as a whole go). */
  ownerKey?(): string | undefined;
  /** A silent turn on the owning session to read its notes; `taskId` charges it to the task on the Cost page. */
  wakeScope(parentKey: string, prompt: string, taskId?: string): void;
  /** The last turn's context reading on a key, if any. */
  contextUsage(key: string): { used: number; estimated: boolean; max?: number } | undefined;
  /** Enabled cron jobs that deliver to `key`; undefined when the cron store cannot be read (unknown, not zero). */
  cronJobCount(key: string): number | undefined;
  removeCronJobs(key: string): void;
  /** Soft-stop the key's live session, then close it; hard close after `timeoutMs`. */
  stopSession(key: string, timeoutMs: number): Promise<void>;
  /** Soft-stop only the key's running turn (the session stays). */
  stopTurn?(key: string): Promise<StopOutcome>;
  /** Could the registry be read? If not, nothing it says about task sessions is acted on. */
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
  /** The fuller quota window, 0–100; undefined when unknown. Throws when unreadable: the gate fails open. */
  quotaReading?(): QuotaGateReading | undefined;
  /** Before a task's turn is gated: refresh a stale usage reading, waiting a bounded time. Never rejects. */
  freshenQuota?(): Promise<void>;
  now?(): number;
  /** Mirror "turn": a silent owning-session turn prefixed with the unseen conversation; merged while queued. */
  mirrorWake?(parentKey: string): void;
  /**
   * A silent turn on the owning session for its tasks' message and report
   * notes; merged while queued, runs only if one is still unread, retried with
   * backoff while one stays unread.
   */
  messageWake?(parentKey: string): void;
  /**
   * Copy a file task_finish attaches into the web view's store under the
   * task's key, judged as a file the task's turn in flight sends (private
   * memory, Tomo's own data and sign-ins never; a group's task only what it
   * may read), and inside `within` when given. Throws an `AttachmentError`.
   * Absent: reports carry no files.
   */
  fileAttachment?(key: string, path: string, within?: string): FiledAttachment;
  /** Take back copies `fileAttachment` made for a finish that was then refused. */
  discardAttachments?(key: string, ids: readonly string[]): void;
  /** The backend for `managed` tasks, or undefined while not set up. */
  managedBackend?(): TaskBackend | undefined;
  /** Cloud tasks' limits: the per-task spend cap (US cents), which is also each owner go-ahead's step. */
  managedLimits?(): { budgetCents: number } | undefined;
  /** The cloud backend whatever the switch says, to stop a cancelled task and delete an ended task's remote session. */
  managedCleanup?(): TaskBackend | undefined;
  /** The credential redactor knows every value the broker holds (false: a brief can't be checked for them yet). */
  managedSecretsKnown?(): boolean;
  /** The backend for `acp` tasks, or undefined while off. */
  acpBackend?(): TaskBackend | undefined;
  /** Is `parentKey` a group with the owner's reach (`groupFullAccess`, permissions/group-policy.ts)? Absent: none is. */
  ownerEquivalentScope?(parentKey: string): boolean;
  /** The project `parentKey` names (spaces/project.ts), by its title; undefined for any other key. Absent: none is one. */
  projectOf?(parentKey: string): { title: string } | undefined;
  /** What the owner themselves said lately in the conversation `key` (sessions/owner-said.ts). Throws when it cannot be read. */
  ownerSaid?(key: string): OwnerWords[];
  /** The conversation whose message the turn now running on `parentKey` was woken by (a project's turn that read a note from the owner's main conversation), or undefined. */
  turnOrigin?(parentKey: string): ProjectOrigin | undefined;
  /**
   * Where a new acp task works: a given cwd must resolve inside acp.roots;
   * none, its own scratch directory. `readOnly`: asked for or always; an agent
   * with no known read-only mode refuses it.
   */
  acpPlace?(agent: string, cwd?: string, readOnly?: boolean): { ok: true; agent: string; cwd: string; scratch?: boolean; readOnly?: boolean } | { ok: false; error: string };
  /**
   * An archived or forgotten acp task: delete the scratch directory and agent
   * home Tomo made, never an owner-given cwd. `busy`: its processes may run,
   * nothing deleted; `skipped`: not Tomo's. Throws on failure; the sweep retries.
   */
  acpRemoveScratch?(record: SubsessionRecord): "removed" | "absent" | "skipped" | "busy";
  /** The second runtime, for a local task with a `provider/model` id; absent or off, such an id is refused at spawn. */
  opencode?: TaskOpencodeDeps;
}

/** What the service asks about the OpenCode runtime (see SubsessionServiceDeps.opencode). */
export interface TaskOpencodeDeps {
  /** `runtimes.opencode.enabled`, read each time. Nothing else here is asked while it is off. */
  enabled(): boolean;
  /** Does the manager build this task's session on OpenCode (`chooseRuntime`)? The task's traits follow the answer. */
  runsTask(task: { sessionKey: string; parentKey: string; model: string | undefined }): boolean;
  /**
   * May a new task of `parentKey` start on this `provider/model` id? Null when
   * it may; else why, in words for the model, and `claude`: true when the
   * selector turns the id down (it would run on Claude's default), false when
   * OpenCode cannot run it.
   */
  spawnRefusal(parentKey: string, model: string): { reason: string; claude: boolean } | null;
  /** Does the key hold an OpenCode conversation to resume? Asked instead of `hasSdkSession` (Claude links only) for OpenCode tasks. */
  hasSession(key: string): boolean;
  /** Switch off: does the conversation live on OpenCode? Asked only to explain a task failed for a missing conversation. */
  strandedWhileOff(key: string): boolean;
}

export type SpawnResult = { ok: true; record: SubsessionRecord } | { ok: false; error: string };

/** How a task's words went: `main` as a note, `panel` kept in the web panel; `waiting`: task_ask now waits for the owner. */
export interface SpeakResult {
  ok: boolean;
  error?: string;
  via?: "main" | "panel";
  waiting?: boolean;
  /** task_ask: not handed over after all (input is pending that the turn has not read). */
  withdrawn?: boolean;
  /** Unprompted news handed over without waking the main session: when it is woken for it at the latest. */
  heldUntil?: number;
}

/** What `relay()` says of a pause the main session's note lifted. */
export interface MainRelease { kind: PauseKind; reason?: string }

/** What task_progress did: saved, or refused because the change needs a reason (or the task has no record). */
export type PlanOutcome = { ok: true; record: SubsessionRecord }
  | { ok: false; error: "no_record" | "duplicate_step" }
  /** `missing`: the steps still ahead that left the plan without being filed done (empty: only the order changed). */
  | { ok: false; error: "reason_required"; missing: string[] };
