/**
 * Where a task's turns run. The service (./service.ts) owns the lifecycle
 * and never talks to a model runtime itself: everything it needs from the
 * session a task's turns run on goes through a TaskBackend, picked per
 * record. `local` (the default) is the Claude Agent SDK session in this
 * process, through the agent's turn runner and session registry.
 */
import type { SubsessionRecord } from "./types.js";
import type { SubsessionServiceDeps, TaskTurnOutcome, TurnBudget } from "./service-types.js";
import type { TurnFailure } from "./failure.js";
import { MODEL_ALIASES } from "../../models.js";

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
  /**
   * Nothing new to say: the turn only picks up work cut short (a restart).
   * A backend whose work went on without this process (a remote session)
   * finishes that work and sends nothing.
   */
  resumeOnly?: boolean;
  /** The turn carries what the owner said since the task stopped at its spend cap: the cap may be raised on it. */
  ownerApproved?: boolean;
  /** The newest owner input seq behind `ownerApproved`: one go-ahead raises the cap at most once, across retries. */
  approvalSeq?: number;
}

/** The service settles only turns which actually ran. Shutdown is not
 * a failure and a budget hit before send must not acknowledge this input. */
export type SettledTurn =
  | { kind: "completed"; response?: string; budget?: Omit<TurnBudget, "unsent">; answerUndelivered?: true }
  | { kind: "failed"; failure?: TurnFailure }
  | { kind: "stopped" }
  | { kind: "interrupted" };

export type TurnEnd = SettledTurn
  | { kind: "shutdown" }
  | { kind: "budgetBeforeSend"; budget: TurnBudget; response?: string };

/** One boundary for all adapters. An interrupt racing a normal result does not win. */
export function turnEnd(result: TaskTurnOutcome, interrupted: boolean): TurnEnd {
  if (result.shutdown) return { kind: "shutdown" };
  if (result.stopped) return { kind: interrupted ? "interrupted" : "stopped" };
  if (!result.ok) return { kind: "failed", failure: result.failure };
  const { response, budget } = result;
  if (budget?.unsent) return { kind: "budgetBeforeSend", budget, response };
  return { kind: "completed", response, budget };
}

/** The backends a record can name (`SubsessionRecord.backend`; unset is `local`). */
export type TaskBackendKind = "local" | "managed" | "acp";

/**
 * What the service asks about a backend instead of about its name: the
 * questions whose answer differs between the Claude session in this process
 * and the others. Cloud-only matters (spend cap, repository, the
 * remote session) stay keyed to `managed`.
 */
export interface BackendTraits {
  /** Its turns spend the Claude subscription's quota, so the quota gate (subsessions.quotaPauseAtPct) holds them. */
  readonly claudeQuota: boolean;
  /** Tomo compacts its conversation with `/compact` (task_compact, the idle reminder); it also gets subsessions.maxContextTokens as its SDK auto-compact window. */
  readonly harnessCompact: boolean;
  /** It works on this machine's files, so a `MEDIA:` / `STICKER:` line in what it says names a real file. */
  readonly localFiles: boolean;
  /** Text crossing this boundary needs a credentials check, even for a CLI with local files. */
  readonly requiresSecretCheck: boolean;
  readonly validateModel: (model: string) => string | null;
}

/** Models a task may use: aliases opus / sonnet / fable, or any full id that is not a Haiku model. */
export function validateTaskModel(model: string): string | null {
  const name = model.trim();
  if (!name) return "model is empty";
  if (/haiku/i.test(name)) return "Haiku is not offered for sub-sessions: a sub-session means a long task, and the savings don't cover the rework. Use sonnet for routine work.";
  if (name in MODEL_ALIASES || /^claude-/.test(name)) return null;
  return `unknown model "${name}"; use opus, sonnet or fable`;
}

/** A model for an agent CLI task (backend acp): the agent's own id, passed to it as is (it says whether it takes it). */
export function validateAgentModel(model: string): string | null {
  const name = model.trim();
  if (!name) return "model is empty";
  return /^[A-Za-z0-9][A-Za-z0-9._:/[\]-]{0,99}$/.test(name) ? null : `"${name}" does not look like a model id`;
}

/** The Claude Agent SDK session in this process. */
export const LOCAL_TRAITS: BackendTraits = Object.freeze({ claudeQuota: true, harnessCompact: true, localFiles: true, requiresSecretCheck: false, validateModel: validateTaskModel });
/** A session that runs elsewhere and manages itself (Claude Managed Agents). */
export const CLOUD_TRAITS: BackendTraits = Object.freeze({ claudeQuota: false, harnessCompact: false, localFiles: false, requiresSecretCheck: true, validateModel: validateTaskModel });
/** Another vendor's agent CLI on this machine (src/agent/acp/): its own quota and compaction, but local files. */
export const ACP_TRAITS: BackendTraits = Object.freeze({ claudeQuota: false, harnessCompact: false, localFiles: true, requiresSecretCheck: true, validateModel: validateAgentModel });

/** Spawn runs before there is a backend instance; disabled backends keep the same policy. */
export const BACKEND_TRAITS = Object.freeze({
  local: LOCAL_TRAITS, managed: CLOUD_TRAITS, acp: ACP_TRAITS,
} satisfies Record<TaskBackendKind, BackendTraits>);

export interface TaskBackend {
  readonly kind: TaskBackendKind;
  readonly traits: BackendTraits;
  /** Run one silent turn; resolves with how it ended (never rejects for a turn that failed). */
  runTurn(record: BackendRecord, turn: BackendTurn): Promise<TaskTurnOutcome>;
  /** Stop the task's turn in flight, if any, and close its session; hard stop after `timeoutMs`. */
  stop(record: BackendRecord, timeoutMs: number): Promise<void>;
  /**
   * Stop only the turn in flight (task_message's interrupt): the session and
   * what the turn already did stay, and the turn ends `stopped`. False when
   * no turn runs.
   */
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
export type LocalBackendDeps = Pick<SubsessionServiceDeps,
  | "runTaskTurn" | "stopSession" | "stopTurn" | "closeSession" | "hasTurnInFlight"
  | "hasBackgroundWork" | "hasLiveSession" | "hasSdkSession" | "ensureRegistryEntry"
  | "unlinkRegistryEntry" | "contextUsage"
>;

/** The Claude Agent SDK session in this process, keyed by the task's session key. */
export class LocalBackend implements TaskBackend {
  readonly kind = "local" as const;
  readonly traits = LOCAL_TRAITS;
  constructor(private readonly deps: LocalBackendDeps) {}

  runTurn(record: BackendRecord, turn: BackendTurn): Promise<TaskTurnOutcome> {
    return this.deps.runTaskTurn(record.sessionKey, turn.prompt, { bare: turn.bare });
  }

  stop(record: BackendRecord, timeoutMs: number): Promise<void> {
    return this.deps.stopSession(record.sessionKey, timeoutMs);
  }

  interruptTurn(record: BackendRecord): Promise<boolean> {
    return this.deps.stopTurn?.(record.sessionKey) ?? Promise.resolve(false);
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

/**
 * Stands in for the managed (or acp) backend while it is not set up (the
 * switch is off, or no key): the task's turns fail with a plain reason, and
 * nothing about its remote or agent session is forgotten, so it picks up
 * again once the backend is back.
 */
export class UnavailableBackend implements TaskBackend {
  constructor(private readonly reason: string, readonly kind: TaskBackendKind = "managed") {}
  get traits(): BackendTraits { return BACKEND_TRAITS[this.kind]; }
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
