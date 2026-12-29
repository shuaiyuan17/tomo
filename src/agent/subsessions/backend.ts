/**
 * Where a task's turns run: the service never talks to a runtime itself, only
 * to a TaskBackend picked per record. `local` (default): this process's
 * session, Claude or, for an OpenCode-served `provider/model`, OpenCode
 * (OPENCODE_TRAITS).
 */
import type { SubsessionRecord } from "./types.js";
import type { TaskTurnOutcome } from "./service-types.js";
import type { StopOutcome } from "../../runtime/session.js";

/** What a backend is asked about: the record's identity (and, for one that keeps state on it, the record). */
export type BackendRecord = Pick<SubsessionRecord, "id" | "sessionKey"> & Partial<SubsessionRecord>;

/** One turn the service hands a backend. */
export interface BackendTurn {
  prompt: string;
  /** A `/compact` command: send the prompt exactly as given (see SubsessionServiceDeps.runTaskTurn). */
  bare: boolean;
  /** The prompt carries the start event (brief and the owner's words). */
  start?: boolean;
  /** The highest input seq the prompt carries (0 or unset: none). */
  throughSeq?: number;
  /** Nothing new to say: pick up work cut short; a remote session finishes it and nothing is sent. */
  resumeOnly?: boolean;
  /** The turn carries what the owner said since the task stopped at its spend cap: the cap may be raised on it. */
  ownerApproved?: boolean;
  /** The newest owner input seq behind `ownerApproved`: one go-ahead raises the cap at most once, across retries. */
  approvalSeq?: number;
}

/** The backends a record can name (`SubsessionRecord.backend`; unset is `local`). */
export type TaskBackendKind = "local" | "managed" | "acp";

/** What differs between the in-process Claude session and other backends; cloud-only matters stay keyed to `managed`. */
export interface BackendTraits {
  /** Its turns spend the Claude subscription's quota, so the quota gate (subsessions.quotaPauseAtPct) holds them. */
  readonly claudeQuota: boolean;
  /** Tomo compacts its conversation with `/compact` (task_compact, the idle reminder); it also gets subsessions.maxContextTokens as its SDK auto-compact window. */
  readonly harnessCompact: boolean;
  /** It works on this machine's files, so a `MEDIA:` / `STICKER:` line in what it says names a real file. */
  readonly localFiles: boolean;
  /** Input that arrives while a turn runs joins that turn after its next tool call (the SDK's PostToolBatch hook); otherwise it waits for the next turn. */
  readonly midTurnInput: boolean;
  /** Its conversation is a Claude SDK session file on this machine, which task_transcript reads. */
  readonly claudeSessionFile: boolean;
}

/** The Claude Agent SDK session in this process. */
export const LOCAL_TRAITS: BackendTraits = Object.freeze({ claudeQuota: true, harnessCompact: true, localFiles: true, midTurnInput: true, claudeSessionFile: true });
/** A session that runs elsewhere and manages itself (Claude Managed Agents). */
export const CLOUD_TRAITS: BackendTraits = Object.freeze({ claudeQuota: false, harnessCompact: false, localFiles: false, midTurnInput: false, claudeSessionFile: false });
/** A local task on OpenCode: another vendor's quota, compacting itself, with the same runner, tools and files. */
export const OPENCODE_TRAITS: BackendTraits = Object.freeze({ claudeQuota: false, harnessCompact: false, localFiles: true, midTurnInput: false, claudeSessionFile: false });
/** Another vendor's agent CLI on this machine (src/agent/acp/): its own quota and compaction, but local files. */
export const ACP_TRAITS: BackendTraits = Object.freeze({ claudeQuota: false, harnessCompact: false, localFiles: true, midTurnInput: false, claudeSessionFile: false });

export interface TaskBackend {
  readonly kind: TaskBackendKind;
  readonly traits: BackendTraits;
  /** Run one silent turn; resolves with how it ended (never rejects for a turn that failed). */
  runTurn(record: BackendRecord, turn: BackendTurn): Promise<TaskTurnOutcome>;
  /** Stop the task's turn in flight, if any, and close its session; hard stop after `timeoutMs`. */
  stop(record: BackendRecord, timeoutMs: number): Promise<void>;
  /** Stop only the turn in flight (task_message's interrupt); it ends `stopped`. False when none runs. */
  interruptTurn?(record: BackendRecord): Promise<boolean>;
  /** Close the session (idle), so the next turn is built afresh (a model change). */
  close?(record: BackendRecord): void;
  hasTurnInFlight?(record: BackendRecord): boolean;
  /** The session's own background work is running (display only). */
  hasBackgroundWork?(record: BackendRecord): boolean;
  /** The conversation is live in memory (a turn needs no resume). */
  hasLiveSession?(record: BackendRecord): boolean;
  /** The task has a conversation to resume (the registry's link, or the remote session). */
  hasSession(record: BackendRecord): boolean;
  /** Make sure the task's session has its registry entry (a new task, or one starting over). */
  ensureSession(record: BackendRecord): void;
  /** Let go of the task's session (archived or forgotten). */
  unlinkSession(record: BackendRecord): void;
  /** The last turn's context reading (`max`: the model's context window, when the SDK said); undefined when not known (or the backend compacts on its own). */
  contextUsage(record: BackendRecord): { used: number; estimated: boolean; max?: number } | undefined;
  /** Before a turn is planned: bring what the record says about the session up to date. */
  prepare?(record: BackendRecord): Promise<void>;
  /** The task ended for good: let go of anything held outside this process (a remote session). */
  release?(record: BackendRecord): Promise<void>;
  /** Report spend that has not reached the usage ledger (cloud tasks); called by the sweep. */
  settleSpend?(records: readonly SubsessionRecord[]): void;
}

/** The session plumbing the local backend wraps (a subset of SubsessionServiceDeps). */
export interface LocalBackendDeps {
  runTaskTurn(key: string, prompt: string, opts: { bare: boolean }): Promise<TaskTurnOutcome>;
  stopSession(key: string, timeoutMs: number): Promise<void>;
  stopTurn?(key: string): Promise<StopOutcome>;
  closeSession?(key: string): void;
  hasTurnInFlight?(key: string): boolean;
  hasBackgroundWork?(key: string): boolean;
  hasLiveSession?(key: string): boolean;
  hasSdkSession(key: string): boolean;
  ensureRegistryEntry(key: string): void;
  unlinkRegistryEntry(key: string): void;
  contextUsage(key: string): { used: number; estimated: boolean; max?: number } | undefined;
}

/** The session in this process, by task key; the runtime follows the task's model, the traits say what it is like. */
export class LocalBackend implements TaskBackend {
  readonly kind = "local" as const;
  constructor(private readonly deps: LocalBackendDeps, readonly traits: BackendTraits = LOCAL_TRAITS) {}

  runTurn(record: BackendRecord, turn: BackendTurn): Promise<TaskTurnOutcome> {
    return this.deps.runTaskTurn(record.sessionKey, turn.prompt, { bare: turn.bare });
  }

  stop(record: BackendRecord, timeoutMs: number): Promise<void> {
    return this.deps.stopSession(record.sessionKey, timeoutMs);
  }

  interruptTurn(record: BackendRecord): Promise<boolean> {
    if (!this.deps.stopTurn) return Promise.resolve(false);
    return this.deps.stopTurn(record.sessionKey).then((outcome) => outcome === "stopped");
  }

  close(record: BackendRecord): void {
    this.deps.closeSession?.(record.sessionKey);
  }

  hasTurnInFlight(record: BackendRecord): boolean {
    return this.deps.hasTurnInFlight?.(record.sessionKey) === true;
  }

  hasBackgroundWork(record: BackendRecord): boolean {
    return this.deps.hasBackgroundWork?.(record.sessionKey) === true;
  }

  hasLiveSession(record: BackendRecord): boolean {
    return this.deps.hasLiveSession?.(record.sessionKey) === true;
  }

  hasSession(record: BackendRecord): boolean {
    return this.deps.hasSdkSession(record.sessionKey);
  }

  ensureSession(record: BackendRecord): void {
    this.deps.ensureRegistryEntry(record.sessionKey);
  }

  unlinkSession(record: BackendRecord): void {
    this.deps.unlinkRegistryEntry(record.sessionKey);
  }

  contextUsage(record: BackendRecord): { used: number; estimated: boolean; max?: number } | undefined {
    return this.deps.contextUsage(record.sessionKey);
  }
}

/** Stands in for an unset managed or acp backend: turns fail plainly, and nothing remote is forgotten. */
export class UnavailableBackend implements TaskBackend {
  constructor(private readonly reason: string, readonly kind: TaskBackendKind = "managed", readonly traits: BackendTraits = CLOUD_TRAITS) {}
  runTurn(): Promise<TaskTurnOutcome> {
    return Promise.resolve({ ok: false, failure: { detail: this.reason } });
  }
  stop(): Promise<void> {
    return Promise.resolve();
  }
  hasSession(record: BackendRecord): boolean {
    return this.kind === "acp" ? !!record.acp?.sessionId : !!record.remote?.sessionId && !record.remote.deleted;
  }
  ensureSession(): void {}
  unlinkSession(): void {}
  contextUsage(): undefined {
    return undefined;
  }
}
