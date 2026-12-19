import { describe, expect, it } from "vitest";
import {
  assertPrivateMemoryGateLast,
  buildHooksOption,
  installedHooks,
  PRIVATE_MEMORY_GATE,
  type BuildHooksArgs,
} from "../src/agent/sdk-options.js";
import { OwnSubagents } from "../src/agent/cross-session-guard.js";

/**
 * The order of the tool gates is tomo's own, as data (`installedHooks`), and
 * the private-memory gate is the last of them: it is the one gate that
 * rewrites a call's input, and the CLI keeps the LAST `updatedInput`.
 */

/** Everything a chat session can ask for. */
const CHAT: BuildHooksArgs = {
  sessionKey: "telegram:-100123",
  privateMemoryBar: () => "group-session",
  agentProfile: () => undefined,
  pluginDirs: () => [],
  groupAccess: () => undefined,
  scopedCallerKey: () => "telegram:-100123",
  noteCall: () => {},
  undeliveredReply: () => false,
  credentialBroker: true,
  todosDir: () => "/made-up/data/todos",
  dbPath: () => "/made-up/data/tomo.db",
  backgroundLaunchDenial: () => null,
  spawnDenial: () => null,
  onCompacted: () => {},
  resumeGate: () => null,
  crossSession: { own: new OwnSubagents() },
  memoryStoreGuard: () => "enforce",
};

/** A sub-session: its own memory guard in place of the memory-store one, and no nudge. */
const TASK: BuildHooksArgs = { ...CHAT, sessionKey: "task:s1", subsessionMemoryGuard: true, subagentTaskToolGuard: true };

const gateNames = (args: BuildHooksArgs): string[] =>
  installedHooks(args).filter((entry) => "PreToolUse" in entry.hooks).map((entry) => entry.name);

describe("the ordered list of installed hooks", () => {
  it("a fully loaded chat session: the tool gates, in order, private memory last", () => {
    expect(gateNames(CHAT)).toEqual([
      "agent-profile",
      "background-launch",
      "resume",
      "cross-session",
      "todo-store",
      "db",
      "memory-store",
      "private-memory",
    ]);
    expect(installedHooks(CHAT).map((entry) => entry.name)).toEqual([
      "credential-redaction",
      "undelivered-reply",
      "agent-profile",
      "background-launch",
      "compacted",
      "resume",
      "own-subagents",
      "cross-session",
      "todo-store",
      "db",
      "memory-store",
      "private-memory",
    ]);
  });

  it("a fully loaded sub-session: the same, with its own memory and task-tool gates", () => {
    expect(gateNames(TASK)).toEqual([
      "agent-profile",
      "background-launch",
      "resume",
      "cross-session",
      "todo-store",
      "db",
      "subsession-memory",
      "subagent-task-tools",
      "private-memory",
    ]);
    expect(installedHooks(TASK).map((entry) => entry.name)).not.toContain("undelivered-reply");
  });

  it("every gate is one PreToolUse entry with one hook, and nothing else", () => {
    for (const entry of installedHooks(TASK).concat(installedHooks(CHAT))) {
      if (!("PreToolUse" in entry.hooks)) continue;
      expect(Object.keys(entry.hooks), entry.name).toEqual(["PreToolUse"]);
      const entries = entry.hooks.PreToolUse as Array<{ onFailure?: string; hooks: unknown[] }>;
      expect(entries, entry.name).toHaveLength(1);
      expect(entries[0]!.hooks, entry.name).toHaveLength(1);
      expect(entries[0]!.onFailure, entry.name).toBe("block");
    }
  });

  it("the hooks option is that list merged in order: same events, same entries, the private-memory entry last", () => {
    const { hooks } = buildHooksOption(CHAT) as { hooks: Record<string, Array<{ hooks: unknown[] }>> };
    // Events appear in the order their first producer does.
    expect(Object.keys(hooks)).toEqual(["PostToolUse", "PostToolBatch", "PreToolUse", "PostCompact", "SubagentStart"]);
    expect(hooks.PreToolUse).toHaveLength(gateNames(CHAT).length);
    // The credential redactor's, and the own-subagents record's (on Agent results).
    expect(hooks.PostToolUse).toHaveLength(2);
    expect(hooks.SubagentStart).toHaveLength(1);
    expect(hooks.PostToolBatch).toHaveLength(1);
    expect(hooks.PostCompact).toHaveLength(1);
    expect((buildHooksOption(TASK) as { hooks: Record<string, unknown[]> }).hooks.PreToolUse).toHaveLength(gateNames(TASK).length);
  });

  it("the last PreToolUse hook is the private-memory gate, by what it does", async () => {
    type Hook = (input: { tool_name: string; tool_input: unknown }) => Promise<{ hookSpecificOutput?: { permissionDecisionReason?: string } }>;
    const { hooks } = buildHooksOption(CHAT) as { hooks: Record<string, Array<{ hooks: Hook[] }>> };
    const last = hooks.PreToolUse.at(-1)!.hooks[0]!;
    const out = await last({ tool_name: "Read", tool_input: { file_path: "memory/private/made-up.md" } });
    expect(out.hookSpecificOutput?.permissionDecisionReason).toContain("not accessible from group sessions");
  });

  it("refuses, when the option is built, a list with a gate after the private-memory one", () => {
    const gate = (name: string) => ({ name, hooks: { PreToolUse: [{ hooks: [async () => ({})] }] } });
    const other = (name: string) => ({ name, hooks: { PostToolBatch: [{ hooks: [async () => ({})] }] } });
    expect(() => assertPrivateMemoryGateLast([gate("a"), gate(PRIVATE_MEMORY_GATE)])).not.toThrow();
    // A hook that is not a gate may follow: it cannot rewrite a call's input.
    expect(() => assertPrivateMemoryGateLast([gate("a"), gate(PRIVATE_MEMORY_GATE), other("nudge")])).not.toThrow();
    expect(() => assertPrivateMemoryGateLast([gate("a"), other("nudge")])).not.toThrow();
    expect(() => assertPrivateMemoryGateLast([gate(PRIVATE_MEMORY_GATE), other("nudge"), gate("late"), gate("later")]))
      .toThrow(/must be the last PreToolUse hook; installed after it: late, later/);
  });
});
