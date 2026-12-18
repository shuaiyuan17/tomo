/**
 * The Claude side of the tool gate (`runtime/tool-gate.ts`): a PreToolUse
 * payload in, a `ToolCall` for the guards; a `GateDecision` out, the hook
 * output the CLI reads. No SDK import: the payload and the output are typed
 * structurally, as the guards have always typed them.
 *
 * Which Claude tool is which kind is decided here and nowhere else. The write
 * tools and the path they name come from `permission-paths.ts`, the subagent tools
 * and their background default from `spawn-gate.ts`, so the adapter and the
 * guards not yet moved onto `ToolCall` cannot disagree.
 */
import type { GateDecision, ToolCall, ToolCallKind, ToolCaller, ToolGate } from "../runtime/tool-gate.js";
import { FILE_WRITE_TOOLS, filePathOf } from "./permission-paths.js";
import { agentRunsInBackground, ALWAYS_BACKGROUND_TOOLS, SUBAGENT_TOOLS } from "./spawn-gate.js";

/** The fields of a PreToolUse payload the gate reads. */
export interface ClaudeHookCallInput {
  tool_name: string;
  tool_input: unknown;
  tool_use_id?: unknown;
  /** Truthy only when a subagent made the call (absent on the main thread, `--agent` sessions included). */
  agent_id?: unknown;
  agent_type?: unknown;
}

/**
 * `mcp__<server>__<tool>`: the server ends at the first `__`, the tool is the
 * rest. The same split as `toolSummary` (tool-summary.ts) and
 * `mcpServerFromToolName` (mcp-auth-refresh.ts).
 */
const MCP_TOOL_NAME = /^mcp__(.+?)__(.+)$/;

const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

function kindOf(toolName: string, fields: Record<string, unknown>): ToolCallKind {
  if (FILE_WRITE_TOOLS.has(toolName)) return { kind: "write", path: str(filePathOf(toolName, fields)) };
  if (SUBAGENT_TOOLS.has(toolName)) return { kind: "subagent" };
  switch (toolName) {
    case "Bash": return { kind: "shell", command: str(fields.command) };
    case "Read": return { kind: "read", path: str(filePathOf(toolName, fields)) };
    case "Glob": return { kind: "glob", pattern: str(fields.pattern), path: str(fields.path) };
    case "Grep": return { kind: "grep", path: str(fields.path), glob: str(fields.glob) };
    case "LS": return { kind: "list", path: str(fields.path) };
  }
  const mcp = MCP_TOOL_NAME.exec(toolName);
  return mcp ? { kind: "mcp", server: mcp[1]!, tool: mcp[2]! } : { kind: "other" };
}

/**
 * One Claude tool call as a `ToolCall`. `toolInput` is kept by reference;
 * arrays are read like any object (the guards do the same), so they give
 * undefined fields.
 *
 * `background`, as the pending-compact guard has always judged it
 * (`startsBackgroundTask`): Monitor always; an Agent/Task call unless it says
 * `run_in_background: false` (`agentRunsInBackground`, an unreadable input
 * included); any other tool only with `run_in_background: true`.
 */
export function claudeToolCall(toolName: string, toolInput: unknown, caller?: ToolCaller): ToolCall {
  const fields = toolInput !== null && typeof toolInput === "object" ? toolInput as Record<string, unknown> : {};
  const kind = kindOf(toolName, fields);
  return {
    name: toolName,
    input: toolInput,
    background: ALWAYS_BACKGROUND_TOOLS.has(toolName)
      || (kind.kind === "subagent" ? agentRunsInBackground(toolInput) : fields.run_in_background === true),
    ...(caller ? { caller } : {}),
    ...kind,
  };
}

/**
 * A PreToolUse payload as a `ToolCall`, with the caller the guards read off
 * the payload today:
 * - `agentId` exactly when `agent_id` is truthy, the guards' own test for "a
 *   subagent made this call" (`!input.agent_id`);
 * - `agentType` whenever `agent_type` is not null or undefined, an empty
 *   string included (`agent_type ?? RESERVED` keeps it). It can be there
 *   without an id: the main thread of an `--agent` session.
 * The SDK types both as strings (sdk.d.ts). A payload with any other kind of
 * value there is not one the guards were written for: it throws, and the
 * hook entry (`onFailure: "block"`) refuses the call.
 */
export function claudeHookCall(input: ClaudeHookCallInput): ToolCall {
  const agentId = agentField("agent_id", input.agent_id) || undefined;
  const agentType = agentField("agent_type", input.agent_type);
  const call = claudeToolCall(input.tool_name, input.tool_input, agentId === undefined && agentType === undefined ? undefined : {
    ...(agentId !== undefined ? { agentId } : {}),
    ...(agentType !== undefined ? { agentType } : {}),
  });
  return typeof input.tool_use_id === "string" ? { ...call, callId: input.tool_use_id } : call;
}

function agentField(name: string, value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new TypeError(`PreToolUse payload: ${name} is not a string`);
  return value;
}

/**
 * A decision as PreToolUse hook output. A rewrite is returned WITHOUT a
 * `permissionDecision`: the CLI applies `updatedInput` on its own, so the
 * call is not approved and the other hooks still judge it
 * (private-memory-guard.ts). A rewrite that is not an object throws, which
 * the hook entry turns into a refusal.
 */
export function claudeHookOutput(decision: GateDecision) {
  if (!decision.allow) {
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse" as const,
        permissionDecision: "deny" as const,
        permissionDecisionReason: decision.reason,
      },
    };
  }
  if (decision.rewrite === undefined) return {};
  const updatedInput = decision.rewrite;
  if (updatedInput === null || typeof updatedInput !== "object" || Array.isArray(updatedInput)) {
    throw new TypeError("A tool gate's rewrite must be the complete input object");
  }
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse" as const,
      updatedInput: updatedInput as Record<string, unknown>,
    },
  };
}

/** The gate (and matcher) each hooks object of {@link asPreToolUseHook} was made from. */
const gatesBehind = new WeakMap<object, { gate: ToolGate; matcher?: string }>();

/**
 * A gate as one PreToolUse entry with one hook, the shape `mergeHooks`
 * (sdk-options.ts) concatenates. `onFailure: "block"`: by default a hook that
 * throws lets the call through, so the gate's error is left to propagate and
 * the entry refuses the call.
 *
 * The gate is remembered beside the returned object, not on it (the object is
 * what the SDK gets and stays as it was), so another runtime can be handed
 * the very same gate: {@link gateBehind}.
 */
export function asPreToolUseHook(gate: ToolGate, options: { matcher?: string } = {}) {
  const hooks = {
    PreToolUse: [{
      onFailure: "block" as const,
      ...(options.matcher ? { matcher: options.matcher } : {}),
      hooks: [async (input: ClaudeHookCallInput) => claudeHookOutput(await gate(claudeHookCall(input)))],
    }],
  };
  gatesBehind.set(hooks, { gate, ...(options.matcher ? { matcher: options.matcher } : {}) });
  return hooks;
}

/**
 * The gate a hooks object was made from, with the matcher of its entry (the
 * one Claude tool it is run for), or undefined for an object
 * {@link asPreToolUseHook} did not return: a copy of one included.
 */
export function gateBehind(hooks: unknown): { gate: ToolGate; matcher?: string } | undefined {
  return hooks !== null && typeof hooks === "object" ? gatesBehind.get(hooks) : undefined;
}
