/**
 * The seam between Tomo and an agent runtime: what a live session gives the
 * manager (`agent/live-session-manager.ts`), with neither runtime's SDK
 * loaded by the other. `tasks` and `tooling` are optional: the manager writes
 * its own fallback at each call site.
 */

import type { SendOptions, SteerOptions } from "../agent/turn-request.js";
import type { QueryResult } from "../agent/sdk-result.js";
import type { McpConnection } from "../mcp/live-status.js";
import type { SkillList } from "../workspace/skills-dir.js";

/** Serialize waiting for idle and claiming a turn, never the turn itself. One queue per session. */
export function createClaimLock() {
  let tail = Promise.resolve();
  return (claim: () => Promise<void>): Promise<void> => {
    const result = tail.then(claim);
    tail = result.catch(() => {});
    return result;
  };
}

/** As Tomo stamps it (`originForSource`); the two kinds of the SDK's `SDKMessageOrigin` Tomo produces, so the Claude runtime passes it on as is. */
export type MessageOrigin = { kind: "human" } | { kind: "unclassified" };

/** LiveSession's `SendOptions` with `origin` retyped to Tomo's `MessageOrigin`. */
export type RuntimeSendOptions = Omit<SendOptions, "origin"> & { origin?: MessageOrigin };

/** Arguments to `RuntimeSession.steer()`; see `RuntimeSendOptions`. */
export type RuntimeSteerOptions = Omit<SteerOptions, "origin"> & { origin?: MessageOrigin };

/** The shape of the Claude SDK's `McpSetServersResult`. */
export interface ToolServersUpdate {
  added: string[];
  removed: string[];
  /** Servers that failed to connect, with the error text. */
  errors: Record<string, string>;
}

/** Subagents, shell commands, watchers. Without it the manager never waits on, counts or stops background work. */
export interface SessionBackgroundTasks {
  /** True while live, non-ambient background tasks are running. */
  hasActiveBackgroundTasks(): boolean;
  /** True while any background task is live, ambient ones (watchers) included. */
  hasAnyLiveTasks(): boolean;
  /** How many live, non-ambient background tasks there are. */
  activeBackgroundTaskCount(): number;
  /** Resolves true once no background task is live (or the session dies), false if `timeoutMs` elapses first. */
  waitForBackgroundIdle(timeoutMs: number): Promise<boolean>;
  /** True from a background task's end until its report reaches the model; a stopped shell has none. */
  isAwaitingTaskReport(): boolean;
  /** The same, but only for `maxAgeMs` after the task ended: the runtime may not say a report reached a running turn. */
  isAwaitingTaskReportWithin(maxAgeMs: number): boolean;
  /** Stop one task at the owner's request; the turn and the session carry on. False when it could not be asked. */
  stopTask(taskId: string): Promise<boolean>;
  /** Move the foreground task a tool call started to the background. False when none matched or the runtime refused. */
  backgroundTask(toolUseId: string): Promise<boolean>;
  /** The full command of a shell tool call seen in this session, if remembered. */
  getToolCommand(toolUseId: string): string | undefined;
  /** The end of a shell or monitor task's output (read-only, no model turn). Undefined when unavailable. */
  getTaskOutput(taskId: string): Promise<{ output: string; size: number } | undefined>;
}

/** Live MCP and skills control. Without it the manager skips the pre-turn checks and reports "unknown". */
export interface SessionTooling {
  /** The runtime's own report of the session's MCP connections (bounded); null when unknown. */
  readMcpStatus(): Promise<McpConnection[] | null>;
  /** Reconnect one MCP server of this session. Rejects when the runtime refuses or the reconnect fails. */
  reconnectMcpServer(serverName: string): Promise<void>;
  /** Replace the whole dynamic MCP set; null when the runtime cannot update a live session. Configs are the runtime's own. */
  setMcpServers(servers: Record<string, unknown>): Promise<ToolServersUpdate | null>;
  /** The skills this session has loaded (bounded); null when it does not answer or is closed. */
  readSkills(timeoutMs?: number): Promise<SkillList | null>;
  /** Read the skills folder again, only between turns. False when the runtime cannot; rejects when the reload fails. */
  reloadSkills(): Promise<boolean>;
}

/** A finished shell call as its session saw it start: told with its result when the command is known. */
export interface ShellCall { command: string; startedAt: number }

/**
 * What Stop did: ended the turn (`stopped`), found nothing of the session's to
 * stop (`nothing-running`), or could not stop a turn that will still run
 * (`still-running`: the runtime refused, or kept the message through it).
 */
export type StopOutcome = "stopped" | "nothing-running" | "still-running";

/**
 * `stop()` ends the turn and keeps the session; `interrupt(err)` fails the
 * turn with `err` and closes the session; `close()` retires it with no reason.
 */
export interface RuntimeSession {
  /** Run one turn on `options.text`; resolves with its joined reply text. Rejects "Session is closed" on a dead session. */
  send(options: RuntimeSendOptions): Promise<string>;
  /**
   * Into the turn in flight (plain `send()` when none is). STEER_MERGED when it
   * merged, or its own follow-up turn's reply; SteerDeclinedError when it may not join.
   */
  steer(options: RuntimeSteerOptions): Promise<string>;
  /** The owner's Stop: the running turn ends at its next checkpoint as a clean result; the session and its background tasks stay. */
  stop(): Promise<StopOutcome>;
  /** Stop the turn in flight and retire the session: every request it holds rejects with `err`, never the generic "Session is closed". */
  interrupt(err: Error): void;
  /** Retire the session, synchronously: the turn in flight rejects and an open delivery is given up before this returns. */
  close(): void;
  /** After close(): resolves once the session is fully gone (its process has exited and can no longer write its transcript). Never rejects; unbounded, so callers bound it. */
  whenClosed(): Promise<void>;
  /** Resolves once the session's event loop has ended: nothing more is handled or delivered from it. Its process may still be exiting. */
  whenEventLoopDone(): Promise<void>;
  /** False once the session is closed or its runtime has gone away. */
  isAlive(): boolean;
  /** True while a turn is in flight, steered messages that may still run as a follow-up turn included. */
  isBusy(): boolean;
  /** The current turn answers a person live (not a request queued or merged behind system work). */
  isInteractiveTurn(): boolean;
  /** The runtime's id for the conversation (what the registry stores to resume it); null until known. */
  getSessionId(): string | null;
  /** The last turn's result (context reading, usage); null before the first one. */
  readonly lastResult: QueryResult | null;
  /** The runtime compacted the session after `lastResult` was taken, so that reading overstates the context. Cleared by the next result. */
  compactedSinceLastResult: boolean;
  /** Read-and-clear: the model's last message was dropped undelivered (a thinking block) and it has not been told yet. */
  takeUndeliveredReply(): boolean;
  /** Resolves when no turn is in flight (or the session dies). */
  waitForIdle(): Promise<void>;
  /** Resolves true once a turn is claimed (or the session dies), false if `timeoutMs` elapses first. */
  waitForTurnStart(timeoutMs: number): Promise<boolean>;
  /** Record that the session is in use (a turn is about to run on it). */
  noteActivity(): void;
  /** Epoch ms of the last activity, for the idle reaper. */
  lastActivityAt(): number;
  /** Steered messages riding on the turn in flight (merged or still pending). */
  steeredRequestCount(): number;
  /** Aborted when the turn in flight ends, however it ends (at once on a closed session). */
  turnSignal(): AbortSignal;
  /** Stop the inactivity clock until the function returned is called: the turn waits on Tomo, not on the model. */
  suspendTimeout(): () => void;
  /** Background work, when the runtime has it. */
  readonly tasks?: SessionBackgroundTasks;
  /** Live MCP and skills control, when the runtime has it. */
  readonly tooling?: SessionTooling;
}

/**
 * `open()` is synchronous: the manager re-checks shutdown, holds and the
 * key's generation right after it with no yield, then publishes the session.
 */
export interface AgentRuntime<Request> {
  readonly name: string;
  open(request: Request): RuntimeSession;
}
