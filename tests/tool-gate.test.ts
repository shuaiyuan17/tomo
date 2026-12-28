import { afterAll, describe, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { GateDecision, ToolCall } from "../src/runtime/tool-gate.js";

// A real tree, so today's guards can be asked for the outputs the adapter must equal.
const tree = vi.hoisted(() => {
  const { mkdirSync, mkdtempSync, realpathSync } = process.getBuiltinModule("node:fs");
  const { tmpdir } = process.getBuiltinModule("node:os");
  const { join } = process.getBuiltinModule("node:path");
  const home = realpathSync(mkdtempSync(join(tmpdir(), "tomo-tool-gate-")));
  const tomoHome = join(home, ".tomo");
  const ws = join(tomoHome, "workspace");
  const data = join(tomoHome, "data");
  const todos = join(data, "todos");
  mkdirSync(todos, { recursive: true });
  mkdirSync(join(data, "sessions"), { recursive: true });
  mkdirSync(join(ws, "memory", "private"), { recursive: true });
  mkdirSync(join(ws, "home"), { recursive: true });
  process.env.HOME = home;
  return { home, tomoHome, ws, data, todos };
});

vi.mock("../src/config.js", () => ({
  config: { workspaceDir: tree.ws, tomoHome: tree.tomoHome, sessionsDir: `${tree.data}/sessions` },
}));
vi.mock("../src/workspace/index.js", () => ({
  MEMORY_DIR: `${tree.ws}/memory`,
  PRIVATE_MEMORY_DIR: `${tree.ws}/memory/private`,
  HOME_SCENE_DIR: `${tree.ws}/home`,
  PRIVATE_MEMORY_SUBDIR: "private",
}));
vi.mock("../src/logger.js", () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const { ALLOW, deny } = await import("../src/runtime/tool-gate.js");
const { asPreToolUseHook, claudeHookCall, claudeHookOutput, claudeToolCall } = await import("../src/agent/claude-tool-call.js");
const { FILE_WRITE_TOOLS, filePathOf } = await import("../src/agent/permission-paths.js");
const { SEARCH_TOOLS } = await import("../src/agent/private-memory-access.js");
const { BARRED_TURN_TOOLS, privateMemoryGuardHooks } = await import("../src/agent/private-memory-guard.js");
const { backgroundLaunchGate } = await import("../src/agent/compact-reservations.js");
const { SUBAGENT_TOOLS } = await import("../src/agent/spawn-gate.js");
const { todoStoreGuardHooks, TODO_STORE_WRITE_DENIAL } = await import("../src/agent/todo-store-guard.js");
const { resumeGateHooks } = await import("../src/agent/running-agents-ledger.js");
const { subagentDeniedTaskTools } = await import("../src/agent/subsessions/subagent-tool-guard.js");
const { mcpServerFromToolName } = await import("../src/agent/mcp-auth-refresh.js");
const { parseMcpToolName } = await import("../src/mcp/names.js");
const { SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH } = await import("../src/agent/bash-sandbox.js");
const { sandboxRunsHere } = await import("./helpers/sandbox-exec.js");

afterAll(() => rmSync(tree.home, { recursive: true, force: true }));

/** The normalized part of a call: everything but the verbatim name, input and caller. */
function normalized(call: ToolCall): Record<string, unknown> {
  const rest: Record<string, unknown> = { ...call };
  for (const key of ["name", "input", "caller"]) delete rest[key];
  return rest;
}

describe("claudeToolCall: every tool the guards name", () => {
  // Every field a guard reads is given, with other fields next to it that no kind carries.
  const full = {
    command: "ls -la", file_path: "/w/a.md", notebook_path: "/w/n.ipynb", path: "/w/dir",
    pattern: "**/*.md", glob: "*.ts", to: "agent-1", message: "MEDIA:/w/a.png", subagent_type: "Explore", content: "x",
  };
  const table: Array<[name: string, expected: Record<string, unknown>]> = [
    ["Bash", { kind: "shell", command: "ls -la", background: false }],
    ["Read", { kind: "read", path: "/w/a.md", background: false }],
    ["Write", { kind: "write", path: "/w/a.md", background: false }],
    ["Edit", { kind: "write", path: "/w/a.md", background: false }],
    ["MultiEdit", { kind: "write", path: "/w/a.md", background: false }],
    ["NotebookEdit", { kind: "write", path: "/w/n.ipynb", background: false }],
    ["Glob", { kind: "glob", pattern: "**/*.md", path: "/w/dir", background: false }],
    ["Grep", { kind: "grep", path: "/w/dir", glob: "*.ts", background: false }],
    ["LS", { kind: "list", path: "/w/dir", background: false }],
    // A subagent launch runs in the background unless it says otherwise.
    ["Agent", { kind: "subagent", background: true }],
    ["Task", { kind: "subagent", background: true }],
    ["mcp__tomo-internal__send_message", { kind: "mcp", server: "tomo-internal", tool: "send_message", background: false }],
    ["mcp__tomo-internal__task_finish", { kind: "mcp", server: "tomo-internal", tool: "task_finish", background: false }],
    ["Monitor", { kind: "other", background: true }],
    ["SendMessage", { kind: "other", background: false }],
    ["Workflow", { kind: "other", background: false }],
    ["CronCreate", { kind: "other", background: false }],
    ["ScheduleWakeup", { kind: "other", background: false }],
    ["RemoteTrigger", { kind: "other", background: false }],
    ["EnterWorktree", { kind: "other", background: false }],
    ["ExitWorktree", { kind: "other", background: false }],
    ["WebFetch", { kind: "other", background: false }],
  ];

  it.each(table)("%s", (name, expected) => {
    const call = claudeToolCall(name, full);
    expect(call.name).toBe(name);
    expect(call.input).toBe(full);
    expect(call.caller).toBeUndefined();
    expect(normalized(call)).toEqual(expected);
  });

  it("covers every tool name in the guards' own sets", () => {
    const named = new Set(table.map(([name]) => name));
    const sets = [FILE_WRITE_TOOLS, SEARCH_TOOLS, BARRED_TURN_TOOLS, SUBAGENT_TOOLS, subagentDeniedTaskTools("tomo-internal")];
    for (const set of sets) {
      for (const name of set) {
        if (name.startsWith("mcp__")) expect(claudeToolCall(name, {}).kind, name).toBe("mcp");
        else expect(named.has(name), name).toBe(true);
      }
    }
  });

  it("the write kind is exactly FILE_WRITE_TOOLS, with the path filePathOf names", () => {
    for (const [name] of table) {
      const call = claudeToolCall(name, full);
      expect(call.kind === "write", name).toBe(FILE_WRITE_TOOLS.has(name));
      if (call.kind === "write" || call.kind === "read") expect(call.path, name).toBe(filePathOf(name, full));
    }
    // The other tool's path field is not a fallback.
    expect(claudeToolCall("NotebookEdit", { file_path: "/w/a.md" })).toMatchObject({ kind: "write", path: undefined });
    expect(claudeToolCall("Edit", { notebook_path: "/w/n.ipynb" })).toMatchObject({ kind: "write", path: undefined });
    expect(claudeToolCall("Read", { path: "/w/a.md" })).toMatchObject({ kind: "read", path: undefined });
  });

  it("keeps an empty string as it is", () => {
    expect(normalized(claudeToolCall("Grep", { path: "", glob: "" }))).toEqual({ kind: "grep", path: "", glob: "", background: false });
    expect(normalized(claudeToolCall("Bash", { command: "" }))).toEqual({ kind: "shell", command: "", background: false });
  });
});

describe("claudeToolCall: background", () => {
  const inputs: unknown[] = [
    {}, { run_in_background: true }, { run_in_background: false }, { run_in_background: "true" }, { run_in_background: 1 },
    { isolation: "remote", run_in_background: false }, { isolation: "worktree", run_in_background: false }, null, "x", [],
  ];
  const names = ["Bash", "Read", "Agent", "Task", "Monitor", "SendMessage", "mcp__tomo-internal__task_spawn", "WebFetch"];

  it("agrees with the pending-compact guard on every tool", () => {
    const pending = backgroundLaunchGate(undefined, () => "a compact is pending");
    for (const name of names) {
      for (const input of inputs) {
        const call = claudeToolCall(name, input);
        expect(call.background, `${name} ${JSON.stringify(input)}`).toBe(!(pending(call) as GateDecision).allow);
      }
    }
  });

  it("is the flag itself on an ordinary tool, and always set for Monitor", () => {
    expect(claudeToolCall("Bash", { command: "sleep 9", run_in_background: true }).background).toBe(true);
    expect(claudeToolCall("Bash", { command: "sleep 9", run_in_background: "true" }).background).toBe(false);
    expect(claudeToolCall("Monitor", { command: "tail -f x" }).background).toBe(true);
    expect(claudeToolCall("Monitor", { command: "tail -f x", run_in_background: false }).background).toBe(true);
    expect(claudeToolCall("Monitor", null).background).toBe(true);
  });
});

describe("claudeToolCall: malformed input", () => {
  const malformed: Array<[label: string, input: unknown]> = [
    ["null", null],
    ["undefined", undefined],
    ["a string", "rm -rf /"],
    ["a number", 5],
    ["an array", ["ls"]],
    ["a non-string command", { command: 5 }],
    ["an object file_path", { file_path: {} }],
    ["wrong types everywhere", { command: ["ls"], file_path: 1, notebook_path: null, path: {}, pattern: 2, glob: false, run_in_background: "yes" }],
  ];
  const expected: Array<[name: string, fields: Record<string, unknown>]> = [
    ["Bash", { kind: "shell", command: undefined }],
    ["Read", { kind: "read", path: undefined }],
    ["Write", { kind: "write", path: undefined }],
    ["NotebookEdit", { kind: "write", path: undefined }],
    ["Glob", { kind: "glob", pattern: undefined, path: undefined }],
    ["Grep", { kind: "grep", path: undefined, glob: undefined }],
    ["LS", { kind: "list", path: undefined }],
    ["mcp__a__b", { kind: "mcp", server: "a", tool: "b" }],
    ["SendMessage", { kind: "other" }],
  ];

  it.each(malformed)("%s still gives a call, with the input by reference and no field", (_label, input) => {
    for (const [name, fields] of expected) {
      const call = claudeToolCall(name, input);
      expect(call.input, name).toBe(input);
      expect(call.name).toBe(name);
      // By value too: a field is undefined, never "" or a coerced string.
      expect(normalized(call), name).toEqual({ ...fields, background: false });
      for (const [key, value] of Object.entries(fields)) expect((call as Record<string, unknown>)[key], `${name}.${key}`).toBe(value);
    }
  });

  it("a subagent launch that cannot be read counts as background, as the guard has it", () => {
    for (const input of [null, undefined, "x", 5]) expect(claudeToolCall("Agent", input).background).toBe(true);
    expect(claudeToolCall("Agent", { run_in_background: false }).background).toBe(false);
    expect(claudeToolCall("Agent", { run_in_background: false, isolation: "remote" }).background).toBe(true);
  });

  it("never copies the input", () => {
    const input = { command: "ls", extra: { nested: true } };
    const frozen = Object.freeze(input);
    expect(claudeToolCall("Bash", frozen).input).toBe(frozen);
    expect(input).toEqual({ command: "ls", extra: { nested: true } });
  });
});

describe("claudeToolCall: MCP names", () => {
  it("splits at the first double underscore, like the other parsers", () => {
    const cases: Array<[name: string, server: string, tool: string]> = [
      ["mcp__a__b", "a", "b"],
      ["mcp__a__b__c", "a", "b__c"],
      ["mcp__tomo-internal__memory_write", "tomo-internal", "memory_write"],
      ["mcp__claude_ai_Gmail__search_threads", "claude_ai_Gmail", "search_threads"],
      ["mcp__a___b", "a", "_b"],
    ];
    for (const [name, server, tool] of cases) {
      expect(normalized(claudeToolCall(name, {})), name).toEqual({ kind: "mcp", server, tool, background: false });
      expect(mcpServerFromToolName(name), name).toBe(server);
      expect(parseMcpToolName(name), name).toEqual({ server, tool });
    }
  });

  it("a name with no server or no tool is not an MCP call", () => {
    for (const name of ["mcp__", "mcp__a", "mcp__a__", "mcp_a__b", "Mcp__a__b", "xmcp__a__b"]) {
      expect(claudeToolCall(name, {}).kind, name).toBe("other");
      expect(parseMcpToolName(name), name).toBeNull();
    }
  });
});

describe("claudeHookCall: the caller", () => {
  const base = { tool_name: "Bash", tool_input: { command: "ls" } };

  it("no caller when the payload names no agent", () => {
    expect(claudeHookCall(base).caller).toBeUndefined();
    expect("caller" in claudeHookCall(base)).toBe(false);
    expect(claudeHookCall({ ...base, agent_id: "" }).caller).toBeUndefined();
    expect(claudeHookCall({ ...base, agent_id: undefined, agent_type: undefined }).caller).toBeUndefined();
    expect(claudeHookCall({ ...base, agent_id: null, agent_type: null }).caller).toBeUndefined();
  });

  it("a type without an id is the session's own thread running as that agent: no agentId", () => {
    // The guards test `!input.agent_id` for the main thread; the memory-store guard still logs the type.
    expect(claudeHookCall({ ...base, agent_type: "researcher" }).caller).toEqual({ agentType: "researcher" });
    expect(claudeHookCall({ ...base, agent_id: "", agent_type: "researcher" }).caller).toEqual({ agentType: "researcher" });
  });

  it("mirrors a subagent's id and type", () => {
    expect(claudeHookCall({ ...base, agent_id: "a1", agent_type: "Explore" }).caller).toEqual({ agentId: "a1", agentType: "Explore" });
    const untyped = claudeHookCall({ ...base, agent_id: "a1" }).caller;
    expect(untyped).toEqual({ agentId: "a1" });
    expect("agentType" in untyped!).toBe(false);
    // `agent_type ?? RESERVED` keeps an empty type, so it is kept here too.
    expect(claudeHookCall({ ...base, agent_id: "a1", agent_type: "" }).caller).toEqual({ agentId: "a1", agentType: "" });
  });

  it("refuses a payload whose agent fields are not strings, through the hook entry's onFailure", async () => {
    for (const bad of [7, 0, true, [], {}, { toString: null }] as unknown[]) {
      expect(() => claudeHookCall({ ...base, agent_id: bad })).toThrow(TypeError);
      expect(() => claudeHookCall({ ...base, agent_type: bad })).toThrow(TypeError);
    }
    const entry = asPreToolUseHook(() => ALLOW).PreToolUse[0];
    expect(entry.onFailure).toBe("block");
    await expect(entry.hooks[0]({ ...base, agent_id: 7 })).rejects.toThrow(TypeError);
  });

  it("passes the tool call through unchanged", () => {
    const input = { tool_name: "Edit", tool_input: { file_path: "/w/a.md" }, agent_id: "a1" };
    const call = claudeHookCall(input);
    expect(call.input).toBe(input.tool_input);
    expect(normalized(call)).toEqual({ kind: "write", path: "/w/a.md", background: false });
  });

  it("claudeToolCall takes the caller as given", () => {
    const caller = { agentId: "a1", agentType: "Explore" };
    expect(claudeToolCall("Read", {}, caller).caller).toBe(caller);
  });
});

describe("claudeHookOutput", () => {
  type Hook = (input: { tool_name: string; tool_input: unknown }) => Promise<Record<string, unknown>>;

  it("allow is the empty output", () => {
    expect(claudeHookOutput(ALLOW)).toEqual({});
    expect(claudeHookOutput({ allow: true })).toStrictEqual({});
    expect(claudeHookOutput({ allow: true, rewrite: undefined })).toStrictEqual({});
  });

  it("equals what the todo-store guard returns today, allowed and denied", async () => {
    const hook = todoStoreGuardHooks("dm:owner", tree.ws, () => tree.todos).PreToolUse[0].hooks[0] as unknown as Hook;
    const denied = await hook({ tool_name: "Write", tool_input: { file_path: join(tree.todos, "todos.json"), content: "{}" } });
    expect(claudeHookOutput(deny(TODO_STORE_WRITE_DENIAL))).toStrictEqual(denied);
    const allowed = await hook({ tool_name: "Bash", tool_input: { command: "ls -la" } });
    expect(claudeHookOutput(ALLOW)).toStrictEqual(allowed);
  });

  it("a denial is the literal the guards build by hand", () => {
    expect(claudeHookOutput({ allow: false, reason: "no" })).toStrictEqual({
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "no" },
    });
  });

  it("a rewrite carries updatedInput and NO permissionDecision", () => {
    const rewrite = { command: "/usr/bin/sandbox-exec -p '…' /bin/zsh -c -- 'ls'", timeout: 5000, description: "list" };
    const out = claudeHookOutput({ allow: true, rewrite });
    expect(out).toStrictEqual({ hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: rewrite } });
    expect((out as { hookSpecificOutput: { updatedInput: unknown } }).hookSpecificOutput.updatedInput).toBe(rewrite);
    expect("permissionDecision" in (out as { hookSpecificOutput: object }).hookSpecificOutput).toBe(false);
  });

  const sandboxRuns = sandboxRunsHere(SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH);
  it.runIf(sandboxRuns)("equals the private-memory guard's sandbox rewrite", async () => {
    const hook = privateMemoryGuardHooks("telegram:-100123", () => "group-session").PreToolUse[0].hooks[0] as unknown as Hook;
    const live = await hook({ tool_name: "Bash", tool_input: { command: "ls -la", timeout: 5000 } });
    const updatedInput = (live as { hookSpecificOutput?: { updatedInput?: Record<string, unknown> } }).hookSpecificOutput?.updatedInput;
    expect(updatedInput).toMatchObject({ timeout: 5000 });
    expect(typeof updatedInput?.command).toBe("string");
    expect(claudeHookOutput({ allow: true, rewrite: updatedInput })).toStrictEqual(live);
  });

  it("a rewrite that is not an input object throws, so the hook entry refuses the call", () => {
    for (const rewrite of [null, "ls", 5, ["ls"]]) {
      expect(() => claudeHookOutput({ allow: true, rewrite }), JSON.stringify(rewrite)).toThrow(TypeError);
    }
  });
});

describe("asPreToolUseHook", () => {
  const input = { tool_name: "Bash", tool_input: { command: "ls" }, agent_id: "a1", agent_type: "Explore" };

  it("is one fail-closed entry with one hook, and a matcher only when given", () => {
    const plain = asPreToolUseHook(() => ALLOW);
    expect(Object.keys(plain)).toEqual(["PreToolUse"]);
    expect(plain.PreToolUse).toHaveLength(1);
    expect(plain.PreToolUse[0].hooks).toHaveLength(1);
    expect(plain.PreToolUse[0].onFailure).toBe("block");
    expect(Object.keys(plain.PreToolUse[0]).sort()).toEqual(["hooks", "onFailure"]);

    const matched = asPreToolUseHook(() => ALLOW, { matcher: "SendMessage" });
    expect(Object.keys(matched.PreToolUse[0]).sort()).toEqual(["hooks", "matcher", "onFailure"]);
    expect((matched.PreToolUse[0] as { matcher?: string }).matcher).toBe("SendMessage");
    expect(Object.keys(asPreToolUseHook(() => ALLOW, {}).PreToolUse[0]).sort()).toEqual(["hooks", "onFailure"]);
  });

  it("has the same entry shape as the guards built by hand", () => {
    const shape = (entry: object) => Object.fromEntries(Object.entries(entry).map(([k, v]) => [k, Array.isArray(v) ? v.map((h) => typeof h) : v]));
    expect(shape(asPreToolUseHook(() => ALLOW).PreToolUse[0]))
      .toEqual(shape(todoStoreGuardHooks("dm:owner", tree.ws, () => tree.todos).PreToolUse[0]));
    expect(shape(asPreToolUseHook(() => ALLOW, { matcher: "SendMessage" }).PreToolUse[0]))
      .toEqual(shape(resumeGateHooks(() => null).PreToolUse[0]));
  });

  it("hands the gate the call and returns its decision as hook output", async () => {
    const seen: ToolCall[] = [];
    const hook = asPreToolUseHook((call) => { seen.push(call); return deny("not now"); }).PreToolUse[0].hooks[0];
    expect(await hook(input)).toStrictEqual({
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "not now" },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0].input).toBe(input.tool_input);
    expect(seen[0]).toEqual({ name: "Bash", input: { command: "ls" }, kind: "shell", command: "ls", background: false, caller: { agentId: "a1", agentType: "Explore" } });
    expect(await asPreToolUseHook(() => ALLOW).PreToolUse[0].hooks[0](input)).toStrictEqual({});
  });

  it("equals the resume gate's denial for the same call", async () => {
    const gateOf = (taskId: string) => (taskId === "agent-1" ? "resumed too often" : null);
    const live = resumeGateHooks(gateOf).PreToolUse[0].hooks[0];
    const viaGate = asPreToolUseHook((call) => {
      const to = (call.input as { to?: unknown } | null)?.to;
      const reason = call.name === "SendMessage" && typeof to === "string" ? gateOf(to) : null;
      return reason ? deny(reason) : ALLOW;
    }, { matcher: "SendMessage" }).PreToolUse[0].hooks[0];
    for (const call of [
      { tool_name: "SendMessage", tool_input: { to: "agent-1", message: "go on" } },
      { tool_name: "SendMessage", tool_input: { to: "agent-2" } },
      { tool_name: "SendMessage", tool_input: null },
      { tool_name: "Bash", tool_input: { to: "agent-1" } },
    ]) expect(await viaGate(call), JSON.stringify(call)).toStrictEqual(await live(call));
  });

  it("awaits an async gate", async () => {
    const rewrite = { command: "wrapped" };
    const hook = asPreToolUseHook(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { allow: true, rewrite } satisfies GateDecision;
    }).PreToolUse[0].hooks[0];
    expect(await hook(input)).toStrictEqual({ hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: rewrite } });
  });

  it("a gate that throws or rejects is not caught: the entry's onFailure refuses the call", async () => {
    const thrown = asPreToolUseHook(() => { throw new Error("judge broke"); }).PreToolUse[0].hooks[0];
    await expect(thrown(input)).rejects.toThrow("judge broke");
    const rejected = asPreToolUseHook(async () => { throw new Error("async judge broke"); }).PreToolUse[0].hooks[0];
    await expect(rejected(input)).rejects.toThrow("async judge broke");
    const badRewrite = asPreToolUseHook(() => ({ allow: true, rewrite: "ls" })).PreToolUse[0].hooks[0];
    await expect(badRewrite(input)).rejects.toThrow(TypeError);
  });
});
