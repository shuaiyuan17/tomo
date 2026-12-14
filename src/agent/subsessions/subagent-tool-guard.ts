import { log } from "../../logger.js";
import { ALLOW, deny, type ToolGate } from "../../runtime/tool-gate.js";
import { asPreToolUseHook } from "../claude-tool-call.js";
import { SUBSESSION_SELF_TOOL_NAMES } from "../../mcp/subsession-tools.js";

/**
 * The task_* tools a sub-session speaks and reports through belong to its own
 * turns, never to a subagent it starts with the Agent tool. A subagent sees
 * the session's whole tool list, MCP tools included, so without this guard a
 * subagent could finish the task with its own report, ask the owner, or
 * rewrite the plan (11/28: a task handed in a subagent's report as its own
 * and ended early).
 *
 * A call carries `caller.agentId` only when it comes from a subagent (Claude:
 * PreToolUse's `agent_id`, absent on the session's own thread), whatever the
 * subagent's type: a built-in, a fork, or one from .claude/agents. That is why
 * this is a hook and not per-agent `disallowedTools`, which only covers the
 * agents tomo defines.
 *
 * task_status stays open: it only reads the task's own record.
 */
export const SUBAGENT_TASK_TOOL_DENIAL =
  "Only the sub-session itself reports on its task: a subagent can't call the task_* tools (task_reply, task_ask, task_plan, task_update, task_checkpoint, task_finish, task_reopen). Put what you found in your final answer; the sub-session reads it and decides what to do with it.";

/** The task tools a subagent may not call, by their own names (no server prefix). */
const DENIED_TASK_TOOLS: ReadonlySet<string> = new Set(SUBSESSION_SELF_TOOL_NAMES.filter((name) => name !== "task_status"));

/** Which tools a subagent of a task session may not call, as Claude names them. Exported for tests. */
export function subagentDeniedTaskTools(mcpName: string): Set<string> {
  return new Set([...DENIED_TASK_TOOLS].map((name) => `mcp__${mcpName}__${name}`));
}

/**
 * The guard: a subagent's call to one of the task tools of the MCP server
 * `mcpName` is refused. It reads the call's server and tool, not its name, so
 * it holds however a runtime spells an MCP tool. (For Claude that is the same
 * set as {@link subagentDeniedTaskTools} as long as `mcpName` has no `__` in
 * it, where the tool name's own split would be ambiguous.)
 */
export function subagentTaskToolGate(sessionKey: string, mcpName: string): ToolGate {
  return (call) => {
    const agentId = call.caller?.agentId;
    if (agentId === undefined || call.kind !== "mcp" || call.server !== mcpName || !DENIED_TASK_TOOLS.has(call.tool)) return ALLOW;
    log.warn({ key: sessionKey, tool: call.name, agentId, agentType: call.caller?.agentType }, "Blocked a sub-session's subagent from a task tool");
    return deny(SUBAGENT_TASK_TOOL_DENIAL);
  };
}

/** {@link subagentTaskToolGate} as the PreToolUse hook. */
export function subagentTaskToolGuardHooks(sessionKey: string, mcpName: string) {
  return asPreToolUseHook(subagentTaskToolGate(sessionKey, mcpName));
}

