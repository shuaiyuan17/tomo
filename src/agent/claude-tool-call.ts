/**
 * The Claude side of the tool gate: a PreToolUse payload in, a `ToolCall`
 * out; a `GateDecision` in, the hook output out. No SDK import. Tool kinds are
 * decided only here, from `permission-paths.ts` and `spawn-gate.ts`, so the
 * adapter and guards reading raw payloads cannot disagree.
 */
import type { GateDecision, ToolCall, ToolCallKind, ToolCaller, ToolGate } from "../runtime/tool-gate.js";
import { parseMcpToolName } from "../mcp/names.js";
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
  const mcp = parseMcpToolName(toolName);
  return mcp ? { kind: "mcp", ...mcp } : { kind: "other" };
}

/**
 * One Claude tool call as a `ToolCall` (`toolInput` by reference).
 * `background`, as the pending-compact guard judges it: Monitor always,
 * Agent/Task unless `run_in_background: false`, others only with `true`.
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
 * A PreToolUse payload as a `ToolCall`: `agentId` when `agent_id` is truthy
 * (the guards' subagent test); `agentType` whenever `agent_type` is not
 * nullish, possibly without an id (an `--agent` session's main thread). Any
 * non-string there throws, and the `"block"` entry refuses the call.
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
 * A gate as one PreToolUse entry (`mergeHooks`). `onFailure: "block"`: a
 * throwing hook would otherwise let the call through. The gate is remembered
 * beside the object, not on it, for {@link gateBehind}. `timeoutS`: how long
 * the CLI waits for the answer before it refuses the call (600 unless given).
 */
export function asPreToolUseHook(gate: ToolGate, options: { matcher?: string; timeoutS?: number } = {}) {
  const hooks = {
    PreToolUse: [{
      onFailure: "block" as const,
      ...(options.matcher ? { matcher: options.matcher } : {}),
      ...(options.timeoutS ? { timeout: options.timeoutS } : {}),
      hooks: [async (input: ClaudeHookCallInput, _toolUseId?: string, context?: { signal?: AbortSignal }) =>
        claudeHookOutput(await gate({ ...claudeHookCall(input), ...(context?.signal ? { signal: context.signal } : {}) }))],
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
