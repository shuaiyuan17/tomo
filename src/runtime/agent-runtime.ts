/**
 * SPIKE (not wired into the daemon): the narrowest interface a turn needs from
 * an agent runtime, so that the Claude Agent SDK is one implementation and not
 * the shape of the harness.
 *
 * What it deliberately leaves out, because the daemon gets those from the
 * Claude Agent SDK today and each needs its own decision (see the memo):
 * hooks, the bash sandbox, compaction, sub-agents, transcript files, steering
 * a running turn, model switching mid-session.
 */

/** A tool the host owns. The handler runs in the host process, whatever the runtime. */
export interface RuntimeTool {
  name: string;
  description: string;
  /** A zod raw shape (what `tool()` of the Claude Agent SDK takes), kept opaque here. */
  inputSchema: Record<string, unknown>;
  handler: (args: never, extra: unknown) => Promise<RuntimeToolResult>;
}

export interface RuntimeToolResult {
  content: Array<{ type: string; text?: string; [key: string]: unknown }>;
  isError?: boolean;
}

/** A tool call about to run; the host decides (the PreToolUse analogue). */
export interface ToolGateRequest {
  sessionId: string;
  callId: string;
  /** The runtime's own name for the tool, e.g. `tomo-internal_todo_list`. */
  tool: string;
  input: unknown;
}

/** Allow (optionally with rewritten input, as `updatedInput` does on Claude) or refuse with a reason the model reads. */
export type ToolGateDecision = { allow: true; input?: unknown } | { allow: false; reason: string };

export interface TurnInput {
  /** Omit to start a session; pass the id a previous turn reported to continue it. */
  sessionId?: string;
  text: string;
  /** Replaces nothing: appended to the runtime's own system prompt for this turn. */
  systemPrompt?: string;
  /** `provider/model`, in the runtime's own naming. */
  model?: string;
  signal?: AbortSignal;
}

export interface TurnUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
}

export type RuntimeEvent =
  /** First event of every turn: the id to pass back as `TurnInput.sessionId`. */
  | { type: "session"; sessionId: string; resumed: boolean }
  /** A fragment of assistant text as the model writes it. */
  | { type: "text-delta"; text: string }
  /** An assistant text block that is complete (what the daemon ships to a channel). */
  | { type: "text"; text: string }
  | { type: "tool-call"; callId: string; tool: string; input: unknown }
  | { type: "tool-result"; callId: string; tool: string; output: string; isError: boolean }
  /** Last event of a turn that ran to the end. */
  | { type: "result"; sessionId: string; text: string; usage: TurnUsage; model: string }
  /** Last event of a turn that did not. */
  | { type: "error"; sessionId: string; message: string };

export interface AgentRuntime {
  readonly name: string;
  start(): Promise<void>;
  /** One user message in, events out until `result` or `error`. One turn per session at a time. */
  runTurn(input: TurnInput): AsyncGenerator<RuntimeEvent, void, void>;
  interrupt(sessionId: string): Promise<void>;
  close(): Promise<void>;
}
