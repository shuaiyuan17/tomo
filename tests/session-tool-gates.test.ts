import { describe, expect, it } from "vitest";
import { accessFrom } from "./helpers/group-access.js";
import { asPreToolUseHook, claudeHookCall, gateBehind } from "../src/agent/claude-tool-call.js";
import { buildHooksOption, installedHooks, PRIVATE_MEMORY_GATE, type BuildHooksArgs } from "../src/agent/sdk-options.js";
import { gatesOf, sessionToolGates } from "../src/agent/tool-gates.js";
import { ALLOW, composeGates, deny, type GateDecision, type ToolGate } from "../src/runtime/tool-gate.js";
import { opencodeToolCalls } from "../src/runtime/opencode/tool-call.js";
import { config } from "../src/config.js";
import { OwnSubagents } from "../src/agent/cross-session-guard.js";

/**
 * The gate list another runtime is handed (`sessionToolGates`) is the Claude
 * path's own (`installedHooks`): same gates, same order, same names. The
 * session kinds are the ones tests/tool-gate-order.test.ts covers.
 */

const ONCE_DIR = "/made-up-tomo-gates/once";

/** Everything a chat session can ask for. */
const CHAT: BuildHooksArgs = {
  sessionKey: "telegram:-100123",
  privateMemoryBar: () => "group-session",
  agentProfile: (type: string) => (type === "no-shell" ? { writeRoots: [], denyPaths: [], denyReadPaths: [], bash: "none" } : undefined),
  pluginDirs: () => [],
  groupAccess: accessFrom(({ once }) => ({ groups: { "telegram:-100123": { extraRead: once ? [ONCE_DIR] : [], extraWrite: [], unsandboxed: false } } })),
  scopedCallerKey: () => "telegram:-100123",
  noteCall: () => {},
  undeliveredReply: () => false,
  credentialBroker: true,
  todosDir: () => "/made-up-tomo-gates/data/todos",
  dbPath: () => "/made-up-tomo-gates/data/tomo.db",
  backgroundLaunchDenial: () => "a compact is pending",
  spawnDenial: () => null,
  onCompacted: () => {},
  resumeGate: (taskId: string) => (taskId === "capped" ? "resume cap reached" : null),
  crossSession: { own: new OwnSubagents() },
  memoryStoreGuard: () => "enforce",
} as unknown as BuildHooksArgs;

/** A sub-session: its own memory guard in place of the memory-store one, and no nudge. */
const TASK: BuildHooksArgs = { ...CHAT, sessionKey: "task:s1", subsessionMemoryGuard: true, subagentTaskToolGuard: true };

/** The owner's own session: no private-memory bar. */
const OWNER: BuildHooksArgs = { ...CHAT, sessionKey: "dm:owner", privateMemoryBar: () => null, backgroundLaunchDenial: () => null };

/** A session that asks for nothing. */
const BARE: BuildHooksArgs = {};

const KINDS: Array<[string, BuildHooksArgs]> = [["a chat session", CHAT], ["a sub-session", TASK], ["the owner's session", OWNER], ["a bare session", BARE]];

const gateBacked = (args: BuildHooksArgs) => installedHooks(args).filter((entry) => "PreToolUse" in entry.hooks);

describe("gateBehind", () => {
  it("is the gate the hooks object was made from, with its matcher", () => {
    const gate: ToolGate = () => ALLOW;
    expect(gateBehind(asPreToolUseHook(gate))).toEqual({ gate });
    expect(gateBehind(asPreToolUseHook(gate))!.gate).toBe(gate);
    expect(gateBehind(asPreToolUseHook(gate, { matcher: "SendMessage" }))).toEqual({ gate, matcher: "SendMessage" });
    // As the entry has it: an empty matcher is no matcher.
    expect(gateBehind(asPreToolUseHook(gate, { matcher: "" }))).toEqual({ gate });
  });

  it("is undefined for anything asPreToolUseHook did not return: a copy, a look-alike, a non-object", () => {
    const made = asPreToolUseHook(() => ALLOW);
    expect(gateBehind({ ...made })).toBeUndefined();
    expect(gateBehind(structuredClone({ PreToolUse: [] }))).toBeUndefined();
    expect(gateBehind({ PreToolUse: [{ onFailure: "block", hooks: [async () => ({})] }] })).toBeUndefined();
    expect(gateBehind(made.PreToolUse)).toBeUndefined();
    expect(gateBehind(made.PreToolUse[0])).toBeUndefined();
    for (const other of [undefined, null, "PreToolUse", 5, () => ALLOW]) expect(gateBehind(other)).toBeUndefined();
  });

  it("leaves the hooks object as it was: the same keys in the same order, and nothing else on it", () => {
    const plain = asPreToolUseHook(() => ALLOW);
    expect(Reflect.ownKeys(plain)).toEqual(["PreToolUse"]);
    expect(plain.PreToolUse).toHaveLength(1);
    expect(Reflect.ownKeys(plain.PreToolUse[0]!)).toEqual(["onFailure", "hooks"]);
    expect(plain.PreToolUse[0]!.hooks).toHaveLength(1);
    expect(Object.isFrozen(plain)).toBe(false);
    const matched = asPreToolUseHook(() => ALLOW, { matcher: "SendMessage" });
    expect(Reflect.ownKeys(matched.PreToolUse[0]!)).toEqual(["onFailure", "matcher", "hooks"]);
    expect(JSON.stringify(matched)).toBe('{"PreToolUse":[{"onFailure":"block","matcher":"SendMessage","hooks":[null]}]}');
    expect(JSON.stringify(plain)).toBe('{"PreToolUse":[{"onFailure":"block","hooks":[null]}]}');
  });

  it("the hook still answers through the gate", async () => {
    const hooks = asPreToolUseHook((call) => (call.kind === "shell" ? deny("no shell") : ALLOW));
    const hook = hooks.PreToolUse[0]!.hooks[0]!;
    expect(await hook({ tool_name: "Read", tool_input: {} })).toEqual({});
    expect(await hook({ tool_name: "Bash", tool_input: { command: "ls" } })).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: "no shell" } });
  });
});

describe("sessionToolGates", () => {
  it("a fully loaded chat session: the gates of the Claude path, in its order, private memory last", () => {
    expect(sessionToolGates(CHAT).map((gate) => gate.name)).toEqual([
      "agent-profile", "background-launch", "resume", "cross-session", "todo-store", "db", "memory-store", "private-memory",
    ]);
  });

  it("a fully loaded sub-session: the same, with its own memory and task-tool gates", () => {
    expect(sessionToolGates(TASK).map((gate) => gate.name)).toEqual([
      "agent-profile", "background-launch", "resume", "cross-session", "todo-store", "db", "subsession-memory", "subagent-task-tools", "private-memory",
    ]);
  });

  it("a bare session has no gates", () => {
    expect(sessionToolGates(BARE)).toEqual([]);
  });

  it.each(KINDS)("%s: one entry per gate-backed installed hook, same names, same order, each with a gate", (_label, args) => {
    const gates = sessionToolGates(args);
    const installed = gateBacked(args);
    expect(gates.map((gate) => gate.name)).toEqual(installed.map((entry) => entry.name));
    for (const gate of gates) expect(typeof gate.gate, gate.name).toBe("function");
    // No name twice: a name is how a refusal's source is told.
    expect(new Set(gates.map((gate) => gate.name)).size).toBe(gates.length);
    // The hooks that are not gates are not in the list.
    for (const name of ["credential-redaction", "undelivered-reply", "compacted"]) expect(gates.map((gate) => gate.name)).not.toContain(name);
    if (args.privateMemoryBar) expect(gates.at(-1)!.name).toBe(PRIVATE_MEMORY_GATE);
  });

  it.each(KINDS)("%s: each entry carries its hook entry's matcher, and only the SendMessage gates have one", (_label, args) => {
    const gates = sessionToolGates(args);
    const installed = gateBacked(args);
    gates.forEach((gate, at) => {
      const entry = (installed[at]!.hooks.PreToolUse as Array<{ matcher?: string }>)[0]!;
      expect(gate.matcher, gate.name).toBe(entry.matcher);
      expect("matcher" in gate, gate.name).toBe(entry.matcher !== undefined);
    });
    expect(gates.filter((gate) => gate.matcher !== undefined).map((gate) => [gate.name, gate.matcher])).toEqual([
      ...(args.resumeGate ? [["resume", "SendMessage"]] : []),
      ...(args.crossSession ? [["cross-session", "SendMessage"]] : []),
    ]);
  });

  it("the gates are the very closures behind the installed hooks", () => {
    const installed = installedHooks(CHAT);
    const gates = gatesOf(installed);
    const behind = installed.filter((entry) => "PreToolUse" in entry.hooks).map((entry) => gateBehind(entry.hooks)!.gate);
    expect(gates.map((gate) => gate.gate)).toEqual(behind);
    gates.forEach((gate, at) => expect(gate.gate).toBe(behind[at]));
  });

  it("an entry that is not a gate is left out; a PreToolUse entry with no gate behind it throws", () => {
    const made = asPreToolUseHook(() => ALLOW);
    const other = { name: "nudge", hooks: { PostToolBatch: [{ hooks: [async () => ({})] }] } };
    expect(gatesOf([other, { name: "a", hooks: made }, other]).map((gate) => gate.name)).toEqual(["a"]);
    const byHand = { name: "by-hand", hooks: { PreToolUse: [{ onFailure: "block", hooks: [async () => ({})] }] } };
    expect(() => gatesOf([{ name: "a", hooks: made }, byHand])).toThrow(/"by-hand" hook is a PreToolUse entry that was not made with asPreToolUseHook/);
    expect(() => gatesOf([{ name: "copied", hooks: { ...made } }])).toThrow(/"copied"/);
  });

  it("the hooks option is untouched by reading the gates: the same events and entry shapes before and after", () => {
    const shape = (args: BuildHooksArgs) => Object.entries((buildHooksOption(args) as { hooks: Record<string, Array<Record<string, unknown>>> }).hooks)
      .map(([event, entries]) => [event, entries.map((entry) => Reflect.ownKeys(entry))]);
    for (const [, args] of KINDS) {
      if (Object.keys(args).length === 0) continue;
      const before = shape(args);
      sessionToolGates(args);
      expect(shape(args)).toEqual(before);
    }
  });
});

/**
 * By what they do: the list, composed, decides each probe as the CLI would
 * from the hooks option of the same session (a deny from any hook wins, else
 * the last `updatedInput`; an entry with a matcher runs for that tool only).
 */
describe("sessionToolGates composed decides as the Claude path's hooks do", () => {
  type Payload = { tool_name: string; tool_input: unknown; agent_id?: string; agent_type?: string };
  type HookOut = { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string; updatedInput?: unknown } };
  type Entry = { matcher?: string; hooks: Array<(input: Payload) => Promise<HookOut>> };

  const PROBES: Record<string, Payload> = {
    "read private memory": { tool_name: "Read", tool_input: { file_path: "memory/private/made-up.md" } },
    "read an Allow-once grant, own thread": { tool_name: "Read", tool_input: { file_path: `${ONCE_DIR}/o.txt` } },
    "read an Allow-once grant, subagent": { tool_name: "Read", tool_input: { file_path: `${ONCE_DIR}/o.txt` }, agent_id: "a1", agent_type: "Explore" },
    "write the todo store": { tool_name: "Write", tool_input: { file_path: "/made-up-tomo-gates/data/todos/t.json", content: "{}" } },
    "write the database": { tool_name: "Write", tool_input: { file_path: "/made-up-tomo-gates/data/tomo.db", content: "" } },
    "write a memory note": { tool_name: "Write", tool_input: { file_path: "memory/made-up-note.md", content: "x" } },
    "background shell": { tool_name: "Bash", tool_input: { command: "sleep 1", run_in_background: true } },
    "a shell command": { tool_name: "Bash", tool_input: { command: "ls" } },
    "resume a capped agent": { tool_name: "SendMessage", tool_input: { to: "capped", message: "go on" } },
    "resume another agent": { tool_name: "SendMessage", tool_input: { to: "fine", message: "go on" } },
    "subagent without a shell": { tool_name: "Bash", tool_input: { command: "ls" }, agent_id: "a2", agent_type: "no-shell" },
    "subagent task tool": { tool_name: "mcp__tomo-internal__task_finish", tool_input: { report: "x" }, agent_id: "a3", agent_type: "Explore" },
    "an ordinary read": { tool_name: "Read", tool_input: { file_path: "made-up-notes.md" } },
  };

  it.each(KINDS)("%s", async (_label, args) => {
    const hooks = Object.keys(args).length === 0 ? [] : ((buildHooksOption(args) as { hooks: Record<string, Entry[]> }).hooks.PreToolUse ?? []);
    const composed = composeGates(sessionToolGates(args));
    let refused = 0;
    for (const [name, payload] of Object.entries(PROBES)) {
      let firstDeny: string | undefined;
      let updated: unknown;
      for (const entry of hooks) {
        if (entry.matcher && entry.matcher !== payload.tool_name) continue;
        const out = (await entry.hooks[0]!(structuredClone(payload))).hookSpecificOutput;
        if (out?.permissionDecision === "deny") firstDeny ??= out.permissionDecisionReason;
        if (out?.updatedInput !== undefined) updated = out.updatedInput;
      }
      const expected = firstDeny !== undefined ? { allow: false, reason: firstDeny } : updated !== undefined ? { allow: true, rewrite: updated } : { allow: true };
      expect(await composed(claudeHookCall(structuredClone(payload))), name).toEqual(expected);
      if (firstDeny !== undefined) refused++;
    }
    // The probes must bite where there are gates, or the comparison is of nothing with nothing.
    if (args === CHAT || args === TASK) expect(refused).toBeGreaterThanOrEqual(7);
    if (args === OWNER) expect(refused).toBeGreaterThanOrEqual(4);
    if (args === BARE) expect(refused).toBe(0);
  });
});

/**
 * OpenCode's `read` lists a directory, so through the adapter and the
 * composed gates it must be refused wherever Claude's `LS` is.
 */
describe("an OpenCode read through the composed gates of a group session", () => {
  const composed = composeGates(sessionToolGates(CHAT));
  /** Every call of the one OpenCode call must pass; the first refusal is the answer. */
  async function judge(tool: string, input: unknown): Promise<GateDecision> {
    const out = opencodeToolCalls(tool, input, "tomo-internal");
    if ("refuse" in out) return deny(out.refuse);
    for (const call of out.calls) {
      const decision = await composed(call);
      if (!decision.allow) return decision;
    }
    return ALLOW;
  }
  const ws = config.workspaceDir;

  it.each([`${ws}/memory`, "memory", ".", ws, "", `${ws}/`, "memory/private", `${ws}/..`])("read of the directory %j is refused, as LS of it is", async (path) => {
    const ls = await composed(claudeHookCall({ tool_name: "LS", tool_input: { path } }));
    expect(ls.allow, "LS").toBe(false);
    expect((await judge("read", { path })).allow).toBe(false);
  });

  it("a read with no readable path is refused: it would list the working directory", async () => {
    expect((await judge("read", {})).allow).toBe(false);
    expect((await judge("read", { path: 5 })).allow).toBe(false);
  });

  it.each(["made-up-notes.md", `${ws}/made-up-notes.md`, "notes/made-up.md", "memory/made-up-note.md"])("read of the ordinary file %j is still allowed, as Claude's Read of it is", async (path) => {
    expect(await composed(claudeHookCall({ tool_name: "Read", tool_input: { file_path: path } }))).toEqual({ allow: true });
    expect(await judge("read", { path })).toEqual({ allow: true });
  });

  it("on the owner's own session a read of a directory passes: nothing is barred there", async () => {
    const owner = composeGates(sessionToolGates(OWNER));
    for (const call of (opencodeToolCalls("read", { path: "memory" }, "tomo-internal") as { calls: Parameters<typeof owner>[0][] }).calls) {
      expect(await owner(call)).toEqual({ allow: true });
    }
  });
});
