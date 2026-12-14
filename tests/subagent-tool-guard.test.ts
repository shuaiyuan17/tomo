import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/logger.js", () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const { log } = await import("../src/logger.js");
const { subagentDeniedTaskTools, subagentTaskToolGate, subagentTaskToolGuardHooks, SUBAGENT_TASK_TOOL_DENIAL } = await import("../src/agent/subsessions/subagent-tool-guard.js");

const DENY = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: SUBAGENT_TASK_TOOL_DENIAL } };
const ALLOWED = {};
const BLOCKED = "Blocked a sub-session's subagent from a task tool";
const tool = (name: string) => `mcp__tomo-internal__${name}`;

beforeEach(() => vi.mocked(log.warn).mockClear());

describe("subagentDeniedTaskTools", () => {
  it("is every tool a sub-session reports through, and not task_status", () => {
    expect([...subagentDeniedTaskTools("tomo-internal")].sort()).toEqual(
      ["task_ask", "task_checkpoint", "task_finish", "task_plan", "task_reopen", "task_reply", "task_update"].map(tool),
    );
  });
});

// What the hook answered before the guard was moved onto ToolCall, recorded
// by running that code: the outputs and log lines here must never change.
describe("subagentTaskToolGuardHooks: the recorded answers", () => {
  const entry = subagentTaskToolGuardHooks("task:s1", "tomo-internal").PreToolUse[0];
  const hook = entry.hooks[0] as unknown as (input: Record<string, unknown>) => Promise<unknown>;
  const sub = { agent_id: "a1", agent_type: "Explore" };
  const table: Array<[label: string, input: Record<string, unknown>, expected: object]> = [
    ...["task_reply", "task_ask", "task_plan", "task_update", "task_checkpoint", "task_finish", "task_reopen"]
      .map((name): [string, Record<string, unknown>, object] => [`a subagent's ${name}`, { tool_name: tool(name), tool_input: { report: "done" }, ...sub }, DENY]),
    ["a subagent's task_finish, no input", { tool_name: tool("task_finish"), ...sub }, DENY],
    ["a subagent's task_finish, null input", { tool_name: tool("task_finish"), tool_input: null, ...sub }, DENY],
    ["a subagent's task_status", { tool_name: tool("task_status"), tool_input: {}, ...sub }, ALLOWED],
    ["the session's own task_finish", { tool_name: tool("task_finish"), tool_input: { report: "done" } }, ALLOWED],
    ["an empty agent_id", { tool_name: tool("task_finish"), tool_input: {}, agent_id: "", agent_type: "Explore" }, ALLOWED],
    ["an --agent session's main thread (a type, no id)", { tool_name: tool("task_finish"), tool_input: {}, agent_type: "Explore" }, ALLOWED],
    ["a subagent's task_finish on another server", { tool_name: "mcp__other__task_finish", tool_input: {}, ...sub }, ALLOWED],
    ["a subagent's bare task_finish", { tool_name: "task_finish", tool_input: {}, ...sub }, ALLOWED],
    ["a subagent's longer tool name", { tool_name: tool("task_finish__x"), tool_input: {}, ...sub }, ALLOWED],
    ["a subagent's owner tool", { tool_name: tool("task_spawn"), tool_input: {}, ...sub }, ALLOWED],
    ["a subagent's Bash", { tool_name: "Bash", tool_input: { command: "task_finish" }, ...sub }, ALLOWED],
  ];

  it("is one fail-closed entry", () => {
    expect(entry.onFailure).toBe("block");
    expect(entry.hooks).toHaveLength(1);
    expect(Object.keys(entry).sort()).toEqual(["hooks", "onFailure"]);
  });

  it("answers every call as before, and logs a refusal the same way", async () => {
    for (const [label, input, expected] of table) {
      vi.mocked(log.warn).mockClear();
      expect(await hook(input), label).toStrictEqual(expected);
      if (expected === DENY) {
        expect(vi.mocked(log.warn).mock.calls, label).toStrictEqual([[{ key: "task:s1", tool: input.tool_name, agentId: "a1", agentType: "Explore" }, BLOCKED]]);
      } else {
        expect(log.warn, label).not.toHaveBeenCalled();
      }
    }
  });

  it("refuses a subagent that gave no type, and logs it without one", async () => {
    expect(await hook({ tool_name: tool("task_plan"), tool_input: {}, agent_id: "a2" })).toStrictEqual(DENY);
    expect(vi.mocked(log.warn).mock.calls).toEqual([[{ key: "task:s1", tool: tool("task_plan"), agentId: "a2", agentType: undefined }, BLOCKED]]);
  });
});

// The point of judging a ToolCall: a call from a runtime that names its MCP
// tools its own way is held to the same rule.
describe("subagentTaskToolGate: a call that is not Claude's", () => {
  const gate = subagentTaskToolGate("task:s1", "tomo-internal");
  const refused = { allow: false, reason: SUBAGENT_TASK_TOOL_DENIAL };
  const finish = { name: "tomo-internal.task_finish", kind: "mcp", server: "tomo-internal", tool: "task_finish", input: { report: "done" }, background: false } as const;

  it("refuses a subagent's task tool by the call's server, tool and caller, not by its name", async () => {
    expect(await gate({ ...finish, caller: { agentId: "thread-2" } })).toEqual(refused);
    expect(vi.mocked(log.warn).mock.calls).toEqual([[{ key: "task:s1", tool: "tomo-internal.task_finish", agentId: "thread-2", agentType: undefined }, BLOCKED]]);
    expect(await gate({ ...finish, caller: { agentId: "thread-2", agentType: "worker" } })).toEqual(refused);
  });

  it("lets the session's own thread through, and a subagent's other tools", async () => {
    expect(await gate(finish)).toEqual({ allow: true });
    // A type without an id is the session's own thread, running as that agent type.
    expect(await gate({ ...finish, caller: { agentType: "worker" } })).toEqual({ allow: true });
    const sub = { agentId: "thread-2" };
    expect(await gate({ ...finish, tool: "task_status", caller: sub })).toEqual({ allow: true });
    expect(await gate({ ...finish, server: "other", caller: sub })).toEqual({ allow: true });
    // The Claude name on a call that is not an MCP call names nothing.
    expect(await gate({ name: tool("task_finish"), kind: "other", input: {}, background: false, caller: sub })).toEqual({ allow: true });
    expect(log.warn).not.toHaveBeenCalled();
  });
});
