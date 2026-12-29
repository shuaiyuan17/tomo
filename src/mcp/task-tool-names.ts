/** The names of the task_* tools, without their handlers: for the guards, which must not load the service. */

/** The task_* tools a sub-session reports through (its own session only). */
export const SUBSESSION_SELF_TOOL_NAMES = ["task_reply", "task_ask", "task_plan", "task_update", "task_checkpoint", "task_finish", "task_reopen", "task_status"] as const;
/** The owning session's tools: the owner's DM, and a group's own chat that may have them (internal-server.ts). */
const SUBSESSION_OWNER_TOOL_NAMES = ["task_spawn", "task_status", "task_transcript", "task_cancel", "task_message", "task_done", "task_needs_owner", "task_compact"] as const;
/** Every task tool name, once: for the SDK's allowedTools. */
export const SUBSESSION_TASK_TOOL_NAMES = [...new Set([...SUBSESSION_SELF_TOOL_NAMES, ...SUBSESSION_OWNER_TOOL_NAMES])];
