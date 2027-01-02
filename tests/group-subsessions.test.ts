import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `subsessions` in a group's policy (permissions/group-policy.ts): the group's
// own chat gets the sub-session tools, its tasks are its own (it sees and
// steers only those), and a task it starts can do what the group's own chat
// can, never more: private memory stays out of its reach as far as it is out
// of the group's. Driven through what a session is handed (its tools and its
// tool hooks), as tests/group-policy-pin.test.ts does.

vi.mock("node:fs", async (importOriginal) =>
  (await import("./helpers/sandbox-exec.js")).fsWithSandboxPresence(await importOriginal()));
vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, agentInternals, MockChannel, drainQueue, installAgentTestHooks, makeMsg, mockConfig, mockSdk, ownerIdentity, peekPendingNotes, resetConfig, waitFor } from "./helpers/agent-harness.js";
import { sandboxPresence } from "./helpers/sandbox-exec.js";
import { createTomoInternalMcpServer } from "../src/mcp/internal-server.js";
import { SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH } from "../src/agent/bash-sandbox.js";
import type { GroupPolicyEntry } from "../src/permissions/policy-config.js";

installAgentTestHooks();

const DM = "dm:alex";
const GROUP = "telegram:-100271";
const OTHER = "telegram:-100272";
const privateFile = "/tmp/tomo-mock/workspace/memory/private/x.md"; // as the workspace mock names it
const PRIVATE_TEXT = "persimmon ledger";

type AgentInstance = InstanceType<typeof Agent>;
type ToolResult = { content: Array<{ text: string }>; isError?: boolean };
type SdkTool = { name: string; handler: (args: Record<string, unknown>, extra: unknown) => Promise<ToolResult> };
type HookOutput = { hookSpecificOutput?: { permissionDecision?: string; updatedInput?: { command?: string } } };
type Hook = (input: unknown, id: string | undefined, ctx: { signal: AbortSignal }) => Promise<HookOutput | undefined>;

const started = new Set<AgentInstance>();
beforeEach(() => {
  sandboxPresence.reset();
  sandboxPresence.pretend(SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH);
});
afterEach(async () => {
  for (const agent of started) await agent.stop();
  started.clear();
});

const UNSANDBOXED_WITH_TASKS: GroupPolicyEntry = { preset: "unsandboxed", privateMemory: "not-loaded", subsessions: true };

async function boot(policies: Record<string, GroupPolicyEntry>): Promise<AgentInstance> {
  resetConfig({ identities: [ownerIdentity("alex", { telegram: "12345" })], groupPolicies: structuredClone(policies), groupFullAccess: Object.keys(policies).filter((k) => policies[k]!.preset === "owner") });
  const agent = new Agent();
  started.add(agent);
  mockSdk.responseFn = () => new Promise(() => {});
  await agent.start();
  return agent;
}

const registry = (agent: AgentInstance) => agentInternals(agent).turnScope.turnAudiences;
const toolsOf = (agent: AgentInstance, key: string) => (createTomoInternalMcpServer(agent.toolPorts, key) as unknown as { tools: SdkTool[] }).tools;

/** One tool call on `key`, on a turn of these audiences. */
async function call(agent: AgentInstance, key: string, audiences: string[][], name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const tool = toolsOf(agent, key).find((t) => t.name === name);
  if (!tool) return { content: [{ text: "(no such tool)" }], isError: true };
  const ids = audiences.map((a) => registry(agent).begin(key, a));
  try {
    return await tool.handler(args, {});
  } finally {
    for (const id of ids) registry(agent).end(key, id);
  }
}
const text = (r: ToolResult) => r.content.map((c) => c.text).join("\n");

/** The session's own PreToolUse hooks on one call, as the CLI merges them. */
async function judge(key: string, tool_name: string, tool_input: Record<string, unknown>): Promise<"deny" | { command?: string }> {
  const options = mockSdk.optionsBySession.filter((o) => o.sessionKey === key).at(-1)!.options as unknown as { hooks: { PreToolUse: Array<{ hooks: Hook[] }> } };
  let command: string | undefined;
  for (const entry of options.hooks.PreToolUse) {
    for (const hook of entry.hooks) {
      const out = (await hook({ hook_event_name: "PreToolUse", tool_name, tool_input }, "t1", { signal: new AbortController().signal }))?.hookSpecificOutput;
      if (out?.permissionDecision === "deny") return "deny";
      command = out?.updatedInput?.command ?? command;
    }
  }
  return { command };
}
const shellOf = async (key: string) => {
  const bash = await judge(key, "Bash", { command: "true" });
  return bash === "deny" ? "withheld" : bash.command === undefined ? "unsandboxed" : bash.command.includes("sandbox-exec") ? "sandboxed" : "rewritten";
};

async function seedPrivate(agent: AgentInstance): Promise<void> {
  const r = await call(agent, DM, [["dm"]], "memory_write", { path: "private/secret.md", content: `---\ndescription: p\n---\n- ${PRIVATE_TEXT}\n`, if_version: "new" });
  expect(r.isError, text(r)).toBeFalsy();
}

const TASK_TOOLS = ["task_spawn", "task_progress", "task_transcript", "task_message", "task_cancel", "task_compact", "task_done", "task_needs_owner"];

describe("the group's own chat", () => {
  it("has no sub-session tools without the switch, as before", async () => {
    const agent = await boot({ [GROUP]: { preset: "unsandboxed" }, [OTHER]: { subsessions: false } });
    for (const key of [GROUP, OTHER]) {
      const names = toolsOf(agent, key).map((t) => t.name);
      for (const name of TASK_TOOLS) expect(names, `${key} ${name}`).not.toContain(name);
    }
  });

  it("has them with it, and they work on the group's own tasks only", async () => {
    const agent = await boot({ [GROUP]: UNSANDBOXED_WITH_TASKS, [OTHER]: { subsessions: true } });
    const names = toolsOf(agent, GROUP).map((t) => t.name);
    for (const name of TASK_TOOLS) expect(names, name).toContain(name);

    // The owner's task and another group's, beside the group's own.
    expect(agent.subsessions!.spawn(DM, { title: "Owner's", brief: "Private work." }).ok).toBe(true);
    expect(agent.subsessions!.spawn(OTHER, { title: "Other's", brief: "Their work." }).ok).toBe(true);
    const spawned = await call(agent, GROUP, [[GROUP]], "task_spawn", { title: "Fix it", brief: "The group asked for a fix." });
    expect(spawned.isError, text(spawned)).toBeFalsy();
    const own = agent.subsessions!.list(GROUP);
    expect(own.map((t) => t.title)).toEqual(["Fix it"]);
    const id = own[0]!.id;

    // It sees its own, and nothing of the others'.
    const list = text(await call(agent, GROUP, [[GROUP]], "task_progress", {}));
    expect(list).toContain("Fix it");
    expect(list).not.toMatch(/Owner's|Other's/);
    for (const other of ["s1", "s2"]) {
      for (const [name, args] of [["task_progress", { id: other }], ["task_transcript", { id: other }], ["task_message", { id: other, text: "stop" }], ["task_cancel", { id: other }], ["task_compact", { id: other }],
        ["task_done", { id: other, report: 1 }], ["task_needs_owner", { id: other, action: "merge it" }]] as const) {
        const r = await call(agent, GROUP, [[GROUP]], name, args);
        expect([r.isError, text(r).includes(`no task ${other}`)], `${name} ${other}`).toEqual([true, true]);
      }
    }
    expect(agent.subsessions!.get("s1")?.status).not.toBe("cancelled");
    expect(text(await call(agent, GROUP, [[GROUP]], "task_progress", { id }))).toContain("The group asked for a fix.");
    const cancelled = await call(agent, GROUP, [[GROUP]], "task_cancel", { id });
    expect(cancelled.isError, text(cancelled)).toBeFalsy();
    // The owner's own list is the owner's: the group's task is not on it.
    expect(text(await call(agent, DM, [["dm"]], "task_progress", {}))).not.toContain("Fix it");
  });

  it("refuses them on a turn another conversation has a part in, and once the switch is off", async () => {
    const agent = await boot({ [GROUP]: UNSANDBOXED_WITH_TASKS });
    const steered = await call(agent, GROUP, [[GROUP], [OTHER]], "task_spawn", { title: "Fix it", brief: "b" });
    expect([steered.isError, /not open to this group right now|another conversation/.test(text(steered))]).toEqual([true, true]);
    expect(text(steered)).not.toContain("pending_owner");
    // Off in the live config (as a reload leaves it): the next call is refused.
    mockConfig.groupPolicies = { [GROUP]: { preset: "unsandboxed" } };
    const off = await call(agent, GROUP, [[GROUP]], "task_progress", {});
    expect(off.isError).toBe(true);
    expect(agent.subsessions!.list(GROUP)).toEqual([]);
  });

  it("written in as preset owner since the start, has nothing yet: that waits for a restart", async () => {
    const agent = await boot({});
    mockConfig.groupPolicies = { [GROUP]: { preset: "owner" } };
    const names = toolsOf(agent, GROUP).map((t) => t.name);
    for (const name of TASK_TOOLS) expect(names, name).not.toContain(name);
    expect(agent.toolPorts.access.groupTaskScope(GROUP)).toBeUndefined();
    expect(agent.subsessions!.spawn(GROUP, { title: "t", brief: "b" }).ok).toBe(true);
    await waitFor(() => expect(mockSdk.promptsBySession.some((p) => p.sessionKey === "task:s1")).toBe(true));
    expect(await shellOf("task:s1")).toBe("sandboxed");
  });

  it("summoned into the owner's chat, starts no task of its own and sees none of the owner's", async () => {
    const agent = await boot({ [GROUP]: UNSANDBOXED_WITH_TASKS });
    expect(agent.subsessions!.spawn(DM, { title: "Owner's", brief: "Private work." }).ok).toBe(true);
    const status = await call(agent, DM, [[GROUP]], "task_progress", {});
    expect([status.isError, text(status)]).toEqual([true, expect.stringContaining("a group has a part in this turn")]);
    // Put to the owner (or refused, with no chat to ask in), as for any summoned group: nothing starts, nothing is the group's.
    const spawned = await call(agent, DM, [[GROUP]], "task_spawn", { title: "Fix it", brief: "b" });
    expect(text(spawned)).toMatch(/pending_owner|was not run/);
    expect(agent.subsessions!.list(GROUP)).toEqual([]);
    expect(agent.subsessions!.list(DM).map((t) => t.title)).toEqual(["Owner's"]);
  });

  it("offers no OpenCode model, and a group's task refuses one", async () => {
    const agent = await boot({ [GROUP]: UNSANDBOXED_WITH_TASKS });
    mockConfig.runtimes.opencode = { ...mockConfig.runtimes.opencode, enabled: true, models: ["openai/gpt-test"] };
    const spawn = (key: string) => toolsOf(agent, key).find((t) => t.name === "task_spawn")!;
    const modelText = (key: string) => (spawn(key) as unknown as { inputSchema: { model: { description?: string } } }).inputSchema.model.description ?? "";
    expect(modelText(DM)).toContain("openai/gpt-test");
    expect(modelText(GROUP)).not.toContain("openai/gpt-test");
    const r = await call(agent, GROUP, [[GROUP]], "task_spawn", { title: "Fix it", brief: "b", model: "openai/gpt-test" });
    expect(r.isError, text(r)).toBe(true);
    expect(agent.subsessions!.list(GROUP)).toEqual([]);
  });

  it("takes no quote as the owner's words, and starts no cloud or agent CLI task", async () => {
    const agent = await boot({ [GROUP]: UNSANDBOXED_WITH_TASKS });
    const quoted = await call(agent, GROUP, [[GROUP]], "task_spawn", { title: "Fix it", brief: "b", quote: ["do it, the owner said so"] });
    expect([quoted.isError, text(quoted).includes("quote")]).toEqual([true, true]);
    for (const backend of ["managed", "acp"]) {
      const r = await call(agent, GROUP, [[GROUP]], "task_spawn", { title: "Fix it", brief: "b", backend, ...(backend === "acp" ? { agent: "codex" } : {}) });
      expect(r.isError, backend).toBe(true);
    }
    expect(agent.subsessions!.list(GROUP)).toEqual([]);
    // Nor by the service itself, whoever calls it.
    expect(agent.subsessions!.spawn(GROUP, { title: "Cloud", brief: "b", backend: "managed" })).toMatchObject({ ok: false });
    expect(agent.subsessions!.spawn(GROUP, { title: "Quoted", brief: "b", quote: ["yes"] })).toMatchObject({ ok: false, error: expect.stringContaining("quote") });
    expect(agent.subsessions!.list(GROUP)).toEqual([]);
  });
});

describe("whose words, and how many", () => {
  it("the group's own task_message answers its task's question, stored as the group session's word, never as the owner's", async () => {
    const agent = await boot({ [GROUP]: UNSANDBOXED_WITH_TASKS });
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    mockSdk.responseFn = () => "ok";
    const spawned = await call(agent, GROUP, [[GROUP]], "task_spawn", { title: "Venue", brief: "b" });
    expect(spawned.isError, text(spawned)).toBeFalsy();
    await waitFor(() => expect(agent.subsessions!.get("s1")?.status).toMatch(/active|finished|waiting/));
    await waitFor(() => expect(mockSdk.promptsBySession.some((p) => p.sessionKey === "task:s1")).toBe(true));
    expect(await agent.subsessions!.ask("task:s1", "Which venue?")).toMatchObject({ ok: true });
    expect(agent.subsessions!.get("s1")).toMatchObject({ status: "waiting", askViaMain: { text: "Which venue?" } });
    // A member and the owner both write in the group; the group's session answers.
    for (const senderId of ["999", "12345"]) {
      await tg.simulateMessage(makeMsg({ chatId: "-100271", isGroup: true, isMentioned: true, senderId, senderName: "x", text: "the library" }));
      await drainQueue(agent);
    }
    const answered = await call(agent, GROUP, [[GROUP]], "task_message", { id: "s1", text: "the library" });
    expect(answered.isError, text(answered)).toBeFalsy();
    const record = agent.subsessions!.get("s1")!;
    expect(record.askViaMain).toBeUndefined();
    expect(record.status).not.toBe("waiting");
    expect(record.pendingInput.filter((i) => i.from === "owner")).toEqual([]);
    expect(record.transitions.at(-1)).toMatchObject({ event: "note", from: "waiting" });
    await waitFor(() => expect(mockSdk.promptsBySession.some((p) => p.sessionKey === "task:s1" && p.text.includes("The main session answers your question") && p.text.includes("| the library"))).toBe(true));
  });

  it("a group keeps to two open tasks, and leaves the last slot to the owner", async () => {
    const agent = await boot({ [GROUP]: UNSANDBOXED_WITH_TASKS, [OTHER]: { subsessions: true } });
    const spawn = (key: string) => agent.subsessions!.spawn(key, { title: "t", brief: "b" });
    expect([spawn(GROUP).ok, spawn(GROUP).ok]).toEqual([true, true]);
    expect(spawn(GROUP)).toMatchObject({ ok: false, error: expect.stringContaining("at most 2") });
    expect(spawn(OTHER).ok).toBe(true);
    expect(spawn(DM).ok).toBe(true);
    // 4 of 5 open: the last is the owner's.
    expect(spawn(OTHER)).toMatchObject({ ok: false, error: expect.stringContaining("kept for the owner") });
    expect(spawn(DM).ok).toBe(true);
  });

  it("a group's finished task goes back to work only while the group has a slot for it", async () => {
    const agent = await boot({ [GROUP]: UNSANDBOXED_WITH_TASKS });
    const spawn = () => agent.subsessions!.spawn(GROUP, { title: "t", brief: "b" });
    expect([spawn().ok, spawn().ok]).toEqual([true, true]);
    expect(agent.subsessions!.finish("task:s1", "Done.").ok).toBe(true);
    expect(spawn().ok).toBe(true);
    expect(agent.subsessions!.reopen("task:s1")).toMatchObject({ ok: false, refused: expect.stringContaining("at most 2") });
    expect(agent.subsessions!.get("s1")!.status).toBe("finished");
    await agent.subsessions!.cancel("s3", "x");
    expect(agent.subsessions!.reopen("task:s1").ok).toBe(true);
  });
});

describe("turning the switch", () => {
  it("gives a live group session the new tool list before its next turn, in the same conversation", async () => {
    const agent = await boot({ [GROUP]: { preset: "unsandboxed" } });
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    mockSdk.responseFn = () => "ok";
    const say = async () => { await tg.simulateMessage(makeMsg({ chatId: "-100271", isGroup: true, isMentioned: true, senderName: "Member", text: "hello" })); await drainQueue(agent); };
    const built = () => mockSdk.optionsBySession.filter((o) => o.sessionKey === GROUP).map((o) => o.options as { resume?: string; mcpServers?: Record<string, unknown> });
    await say();
    await say();
    expect(built()).toHaveLength(1);
    mockConfig.groupPolicies = { [GROUP]: UNSANDBOXED_WITH_TASKS };
    await say();
    expect(built()).toHaveLength(2);
    // Resumed, not a new conversation.
    expect(built()[1]!.resume).toBeTruthy();
    await say();
    expect(built()).toHaveLength(2);
    mockConfig.groupPolicies = { [GROUP]: { preset: "unsandboxed" } };
    await say();
    expect(built()).toHaveLength(3);
  });
});

describe("a task the group starts", () => {
  it("can do what the group's chat can, private memory no more than for the group", async () => {
    const agent = await boot({ [GROUP]: UNSANDBOXED_WITH_TASKS });
    await seedPrivate(agent);
    const spawned = await call(agent, GROUP, [[GROUP]], "task_spawn", { title: "Fix it", brief: "The group asked for a fix." });
    expect(spawned.isError, text(spawned)).toBeFalsy();
    const key = "task:s1";
    await waitFor(() => expect(mockSdk.promptsBySession.some((p) => p.sessionKey === key)).toBe(true));

    expect(agent.toolPorts.access.isPrivateMemoryBarred(key)).toBe(true);
    expect(await judge(key, "Read", { file_path: privateFile })).toBe("deny");
    expect(agentInternals(agent).sessionAccess.isAttachmentBarred(key, privateFile)).toBe(true);
    const tools = toolsOf(agent, key);
    const read = await tools.find((t) => t.name === "memory_read")!.handler({ path: "private/secret.md" }, {});
    expect(text(read)).not.toContain(PRIVATE_TEXT);
    // The shell the group's own chat has (preset unsandboxed), not more and not the stricter one.
    expect(await shellOf(key)).toBe("unsandboxed");
    // It is told the brief may be the group's words, and nothing private is in what it was handed.
    const handed = mockSdk.promptsBySession.find((p) => p.sessionKey === key)!;
    expect(handed.text).toContain("started from a group chat");
    expect(handed.text + handed.systemPrompt).not.toContain(PRIVATE_TEXT);

    // Switched off: the same task gets the stricter limits of a group's task from its next call.
    mockConfig.groupPolicies = { [GROUP]: { preset: "unsandboxed" } };
    expect(await shellOf(key)).toBe("sandboxed");
  });

  it("reports to the group only, never to the owner's chat", async () => {
    const agent = await boot({ [GROUP]: UNSANDBOXED_WITH_TASKS });
    mockSdk.responseFn = async (prompt: string) => {
      if (prompt.includes("subsession-start")) {
        const r = await toolsOf(agent, "task:s1").find((t) => t.name === "task_finish")!.handler({ report: "Fixed the typo." }, {});
        expect(r.isError, text(r)).toBeFalsy();
      }
      return "ok";
    };
    expect((await call(agent, GROUP, [[GROUP]], "task_spawn", { title: "Fix it", brief: "b" })).isError).toBeFalsy();
    await waitFor(() => expect(agent.subsessions!.get("s1")?.status).toBe("finished"));
    // Read by the group's session (still queued, or in a turn it was woken for), never by the owner's.
    const seenBy = (key: string) => [...peekPendingNotes(agent, key), ...mockSdk.promptsBySession.filter((p) => p.sessionKey === key).map((p) => p.text)].join("\n");
    await waitFor(() => expect(seenBy(GROUP)).toContain("Fixed the typo."));
    await drainQueue(agent);
    expect(seenBy(DM)).not.toContain("Fixed the typo.");
  });

  it("of a sandboxed group keeps the group's sandbox", async () => {
    const agent = await boot({ [GROUP]: { subsessions: true } });
    expect((await call(agent, GROUP, [[GROUP]], "task_spawn", { title: "Look", brief: "b" })).isError).toBeFalsy();
    const key = "task:s1";
    await waitFor(() => expect(mockSdk.promptsBySession.some((p) => p.sessionKey === key)).toBe(true));
    expect(await shellOf(key)).toBe("sandboxed");
    expect(await judge(key, "Read", { file_path: privateFile })).toBe("deny");
  });
});

describe("preset owner", () => {
  it("is unchanged: the tools, and its tasks are the owner's equal", async () => {
    const agent = await boot({ [GROUP]: { preset: "owner" } });
    const names = toolsOf(agent, GROUP).map((t) => t.name);
    for (const name of TASK_TOOLS) expect(names, name).toContain(name);
    const quoted = await call(agent, GROUP, [[GROUP]], "task_spawn", { title: "Look", brief: "b", quote: ["the owner's words"] });
    expect(quoted.isError, text(quoted)).toBeFalsy();
    await waitFor(() => expect(mockSdk.promptsBySession.some((p) => p.sessionKey === "task:s1")).toBe(true));
    expect(agent.toolPorts.access.isPrivateMemoryBarred("task:s1")).toBe(false);
  });
});
