import { join } from "node:path";
import { log } from "../../logger.js";
import { ALLOW, deny, type ToolCall, type ToolGate } from "../../runtime/tool-gate.js";
import { asPreToolUseHook, claudeToolCall } from "../claude-tool-call.js";
import { writesTodoStore } from "../todo-store-guard.js";

/**
 * Sub-sessions do not write memory directly: the main session writes it from
 * their reports (11/24 decision), except that the owner's tasks may write
 * under memory/projects/ through memory_write and memory_append (11/29; the
 * 11/24 reason was two sessions writing one file, which those tools' version
 * checks now catch). This guard still refuses every direct write. The first
 * line is the prompt, which
 * carries no memory instructions at all; this PreToolUse guard is the second.
 * It denies, on a task session, direct writes to `<workspace>/memory/` and to
 * the workspace prompt files — the same write detection as the todo-store
 * guard (file tools by path; Bash redirections and writer verbs by target).
 * Reading stays open: a task may look things up in memory.
 *
 * Like the todo guard, the Bash arm is a text filter and cannot be complete;
 * it guards against habit, not against an adversary.
 */
export const SUBSESSION_MEMORY_WRITE_DENIAL =
  "Sub-sessions don't write Tomo's memory or the workspace prompt files (memory/, SOUL.md, AGENT.md, IDENTITY.md, CONTINUITY.md) with file tools or the shell. A file under memory/projects/ can be written with memory_write or memory_append, if you have them; put anything else worth remembering in your task_finish report, and the main session decides what to keep. Reading them is fine.";

export const PROTECTED_PROMPT_FILES = ["SOUL.md", "AGENT.md", "IDENTITY.md", "CONTINUITY.md"] as const;

/** The paths a task session may not write. Exported for tests. */
export function protectedRoots(workspaceDir: string): string[] {
  return [join(workspaceDir, "memory"), ...PROTECTED_PROMPT_FILES.map((f) => join(workspaceDir, f))];
}

/** Would this call write memory or a prompt file? */
export function writesMemory(call: ToolCall, ctx: { cwd: string; workspaceDir: string }): boolean {
  return protectedRoots(ctx.workspaceDir).some((root) => writesTodoStore(call, { cwd: ctx.cwd, todosDir: root }));
}

/** {@link writesMemory} for a Claude tool call. Exported for tests. */
export function isMemoryWrite(toolName: string, toolInput: unknown, ctx: { cwd: string; workspaceDir: string }): boolean {
  return writesMemory(claudeToolCall(toolName, toolInput), ctx);
}

/** The guard, for a task session. */
export function subsessionMemoryGate(sessionKey: string, cwd: string, workspaceDir: string): ToolGate {
  return (call) => {
    let denied: boolean;
    try {
      denied = writesMemory(call, { cwd, workspaceDir });
    } catch (err) {
      // Judgement failed: deny only a call whose raw input names a protected path.
      let text: string;
      try { text = JSON.stringify(call.input) ?? ""; } catch { text = String(call.input); }
      denied = protectedRoots(workspaceDir).some((root) => text.includes(root)) || /workspace\/memory(?![\w-])/.test(text);
      log.warn({ err, key: sessionKey, tool: call.name, denied }, "Sub-session memory guard failed to judge a tool call");
    }
    if (!denied) return ALLOW;
    log.warn({ key: sessionKey, tool: call.name }, "Blocked a sub-session's write to memory or a prompt file");
    return deny(SUBSESSION_MEMORY_WRITE_DENIAL);
  };
}

/** {@link subsessionMemoryGate} as the PreToolUse hook. */
export function subsessionMemoryGuardHooks(sessionKey: string, cwd: string, workspaceDir: string) {
  return asPreToolUseHook(subsessionMemoryGate(sessionKey, cwd, workspaceDir));
}

