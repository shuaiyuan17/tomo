/**
 * Where a task's turns run. The service (./service.ts) owns the lifecycle
 * and never talks to a model runtime itself: everything it needs from the
 * session a task's turns run on goes through a TaskBackend, picked per
 * record. `local` (the default) is the Claude Agent SDK session in this
 * process, through the agent's turn runner and session registry.
 */
import type { SubsessionRecord } from "./types.js";
import type { TaskTurnOutcome } from "./service.js";

/** What a backend is asked about: the record's identity (and, for one that keeps state on it, the record). */
export type BackendRecord = Pick<SubsessionRecord, "id" | "sessionKey"> & Partial<SubsessionRecord>;

/** One turn the service hands a backend. */
export interface BackendTurn {
  prompt: string;
  /** A `/compact` command: send the prompt exactly as given (see SubsessionServiceDeps.runTaskTurn). */
  bare: boolean;
}

export interface TaskBackend {
  readonly kind: "local" | "managed";
  /** Run one silent turn; resolves with how it ended (never rejects for a turn that failed). */
  runTurn(record: BackendRecord, turn: BackendTurn): Promise<TaskTurnOutcome>;
  /** Stop the task's turn in flight, if any, and close its session; hard stop after `timeoutMs`. */
  stop(record: BackendRecord, timeoutMs: number): Promise<void>;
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
  /** The last turn's context reading; undefined when not known (or the backend compacts on its own). */
  contextUsage(record: BackendRecord): { used: number; estimated: boolean } | undefined;
}

/** The session plumbing the local backend wraps (a subset of SubsessionServiceDeps). */
export interface LocalBackendDeps {
  runTaskTurn(key: string, prompt: string, opts: { bare: boolean }): Promise<TaskTurnOutcome>;
  stopSession(key: string, timeoutMs: number): Promise<void>;
  closeSession?(key: string): void;
  hasTurnInFlight?(key: string): boolean;
  hasBackgroundWork?(key: string): boolean;
  hasLiveSession?(key: string): boolean;
  hasSdkSession(key: string): boolean;
  ensureRegistryEntry(key: string): void;
  unlinkRegistryEntry(key: string): void;
  contextUsage(key: string): { used: number; estimated: boolean } | undefined;
}

/** The Claude Agent SDK session in this process, keyed by the task's session key. */
export class LocalBackend implements TaskBackend {
  readonly kind = "local" as const;
  constructor(private readonly deps: LocalBackendDeps) {}

  runTurn(record: BackendRecord, turn: BackendTurn): Promise<TaskTurnOutcome> {
    return this.deps.runTaskTurn(record.sessionKey, turn.prompt, { bare: turn.bare });
  }

  stop(record: BackendRecord, timeoutMs: number): Promise<void> {
    return this.deps.stopSession(record.sessionKey, timeoutMs);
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

  contextUsage(record: BackendRecord): { used: number; estimated: boolean } | undefined {
    return this.deps.contextUsage(record.sessionKey);
  }
}
