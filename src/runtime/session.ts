/**
 * The seam between tomo and an agent runtime: what a live session must give
 * the code that manages it (`agent/live-session-manager.ts`), whatever runs
 * the model behind it.
 *
 * Today there is ONE runtime, the Claude Agent SDK (`agent/claude-runtime.ts`
 * opens a `LiveSession`), and this file only names what the manager already
 * relied on. It imports nothing from the SDK and nothing at run time from the
 * Claude modules: its types are tomo's own (type-only imports), so a second
 * runtime can implement it without the SDK installed. `eslint.config.js`
 * keeps the SDK import to the Claude runtime's own modules.
 *
 * A session has a required core and two optional capability groups
 * (`tasks`, `tooling`). The manager asks for a capability at each call site
 * and writes its own fallback there (no background work, nothing to reload),
 * so a runtime that lacks one is still a complete session.
 */

import type { SendOptions, SteerOptions } from "../agent/live-session.js";
import type { QueryResult } from "../agent/sdk-result.js";
import type { McpConnection } from "../mcp/live-status.js";
import type { SkillList } from "../workspace/skills-dir.js";

/**
 * Where a turn's input came from, as tomo stamps it (`originForSource` in
 * agent/turn-runner.ts): a person's message, or a turn the harness composed
 * (cron, continuity). The same shape as the two kinds of the Claude SDK's
 * `SDKMessageOrigin` that tomo produces, so the Claude runtime passes it on
 * as it is; the SDK's other kinds are never produced here.
 */
export type MessageOrigin = { kind: "human" } | { kind: "unclassified" };

/**
 * Arguments to `RuntimeSession.send()`: LiveSession's own `SendOptions`, with
 * the one SDK-typed field (`origin`) retyped to tomo's `MessageOrigin`.
 */
export type RuntimeSendOptions = Omit<SendOptions, "origin"> & { origin?: MessageOrigin };

/** Arguments to `RuntimeSession.steer()`; see `RuntimeSendOptions`. */
export type RuntimeSteerOptions = Omit<SteerOptions, "origin"> & { origin?: MessageOrigin };

/**
 * What replacing a session's tool servers did, by server name. The same shape
 * as the Claude SDK's `McpSetServersResult`.
 */
export interface ToolServersUpdate {
  added: string[];
  removed: string[];
  /** Servers that failed to connect, with the error text. */
  errors: Record<string, string>;
}

/**
 * Background work a session can keep running after the turn that started it
 * (subagents, shell commands, watchers). A runtime without it leaves `tasks`
 * out: the manager then never waits on, counts or stops background work.
 */
export interface SessionBackgroundTasks {
  /** True while live, non-ambient background tasks are running. */
  hasActiveBackgroundTasks(): boolean;
  /** True while ANY background task is live, ambient ones (watchers) included. */
  hasAnyLiveTasks(): boolean;
  /** How many live, non-ambient background tasks there are. */
  activeBackgroundTaskCount(): number;
  /** Resolves true once no background task is live (or the session dies), false if `timeoutMs` elapses first. */
  waitForBackgroundIdle(timeoutMs: number): Promise<boolean>;
  /** True between a background drain and the next turn the runtime starts on its own to report it. */
  isAwaitingTaskReport(): boolean;
  /** The same, but only for `maxAgeMs` after the drain: a result folded into a running turn never clears the flag. */
  isAwaitingTaskReportWithin(maxAgeMs: number): boolean;
  /** Stop ONE task at the owner's request; the turn and the session carry on. False when it could not be asked. */
  stopTask(taskId: string): Promise<boolean>;
  /** Move the foreground task a tool call started to the background. False when none matched or the runtime refused. */
  backgroundTask(toolUseId: string): Promise<boolean>;
  /** The full command of a shell tool call seen in this session, if remembered. */
  getToolCommand(toolUseId: string): string | undefined;
  /** The end of a shell or monitor task's output (read-only, no model turn). Undefined when unavailable. */
  getTaskOutput(taskId: string): Promise<{ output: string; size: number } | undefined>;
}

/**
 * Tool servers (MCP) and skills a session can report on and change while it
 * is live. A runtime without it leaves `tooling` out: the manager then skips
 * the pre-turn checks and reports "unknown" to whoever asks.
 */
export interface SessionTooling {
  /** The runtime's own report of the session's MCP connections (bounded); null when unknown. */
  readMcpStatus(): Promise<McpConnection[] | null>;
  /** Reconnect one MCP server of this session. Rejects when the runtime refuses or the reconnect fails. */
  reconnectMcpServer(serverName: string): Promise<void>;
  /**
   * Replace the session's complete dynamic MCP set; null when the runtime
   * cannot update a live session. The configs are the runtime's own (the
   * Claude SDK's `McpServerConfig` today), so they are `unknown` here.
   */
  setMcpServers(servers: Record<string, unknown>): Promise<ToolServersUpdate | null>;
  /** The skills this session has loaded (bounded); null when it does not answer or is closed. */
  readSkills(timeoutMs?: number): Promise<SkillList | null>;
  /** Read the skills folder again, only between turns. False when the runtime cannot; rejects when the reload fails. */
  reloadSkills(): Promise<boolean>;
}

/** A finished shell call as its session saw it start: told with its result when the command is known. */
export interface ShellCall { command: string; startedAt: number }

/**
 * One long-lived conversation with a runtime, as the manager holds it.
 *
 * TWO DIFFERENT STOPS (src/agent/CLAUDE.md). `stop()` is the owner's Stop: the
 * running turn ends as a clean result, and the session and its background
 * tasks stay. `interrupt(err)` fails the turn with `err` and closes the
 * session. `close()` retires the session without naming a reason.
 */
export interface RuntimeSession {
  /** Run one turn on `options.text`; resolves with its joined reply text. Rejects "Session is closed" on a dead session. */
  send(options: RuntimeSendOptions): Promise<string>;
  /**
   * Inject a message into the turn in flight (plain `send()` when none is).
   * Resolves STEER_MERGED when it merged into that turn, or with its own
   * follow-up turn's reply; rejects SteerDeclinedError when it may not join.
   */
  steer(options: RuntimeSteerOptions): Promise<string>;
  /** SOFT STOP: the running turn ends at its next checkpoint as a clean result; the session and its background tasks stay. False when nothing is running. */
  stop(): Promise<boolean>;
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
  /** Background work, when the runtime has it. */
  readonly tasks?: SessionBackgroundTasks;
  /** Live MCP and skills control, when the runtime has it. */
  readonly tooling?: SessionTooling;
}

/**
 * A runtime the manager can open sessions on. `open()` is synchronous: the
 * manager re-checks shutdown, holds and the key's generation right after it,
 * with no yield in between, and only then publishes the session. `Request`
 * is the runtime's own (Claude-shaped for the Claude runtime).
 */
export interface AgentRuntime<Request> {
  readonly name: string;
  open(request: Request): RuntimeSession;
}
