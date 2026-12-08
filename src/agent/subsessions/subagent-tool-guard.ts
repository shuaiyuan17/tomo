import { log } from "../../logger.js";
import { SUBSESSION_SELF_TOOL_NAMES } from "../../mcp/subsession-tools.js";

/**
 * The task_* tools a sub-session speaks and reports through belong to its own
 * turns, never to a subagent it starts with the Agent tool. A subagent sees
 * the session's whole tool list, MCP tools included, so without this guard a
 * subagent could finish the task with its own report, ask the owner, or
 * rewrite the plan (11/28: a task handed in a subagent's report as its own
 * and ended early).
 *
 * PreToolUse carries `agent_id` only when the call comes from a subagent
 * (absent on the session's own thread), whatever the subagent's type: a
 * built-in, a fork, or one from .claude/agents. That is why this is a hook and
 * not per-agent `disallowedTools`, which only covers the agents tomo defines.
 *
 * task_status stays open: it only reads the task's own record.
 */
export const SUBAGENT_TASK_TOOL_DENIAL =
  "Only the sub-session itself reports on its task: a subagent can't call the task_* tools (task_reply, task_ask, task_plan, task_update, task_checkpoint, task_finish, task_reopen). Put what you found in your final answer; the sub-session reads it and decides what to do with it.";

/** Which tools a subagent of a task session may not call. Exported for tests. */
export function subagentDeniedTaskTools(mcpName: string): Set<string> {
  return new Set(SUBSESSION_SELF_TOOL_NAMES.filter((name) => name !== "task_status").map((name) => `mcp__${mcpName}__${name}`));
}

export function subagentTaskToolGuardHooks(sessionKey: string, mcpName: string) {
  const denied = subagentDeniedTaskTools(mcpName);
  return {
    PreToolUse: [{
      onFailure: "block" as const,
      hooks: [async (input: { tool_name: string; agent_id?: string; agent_type?: string }) => {
        if (!input.agent_id || !denied.has(input.tool_name)) return {};
        log.warn({ key: sessionKey, tool: input.tool_name, agentId: input.agent_id, agentType: input.agent_type }, "Blocked a sub-session's subagent from a task tool");
        return {
          hookSpecificOutput: {
            hookEventName: "PreToolUse" as const,
            permissionDecision: "deny" as const,
            permissionDecisionReason: SUBAGENT_TASK_TOOL_DENIAL,
          },
        };
      }],
    }],
  };
}
