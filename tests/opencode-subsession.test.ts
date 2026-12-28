// The owner's sub-sessions on OpenCode, through the Agent's own wiring: a
// task spawned on a listed `provider/model` id runs its turns on the OpenCode
// runtime (the real one; only the host it starts is the fake), with the
// sub-session prompt, tools and gates, and reports through the owner's
// session. The service's side (traits, spawn checks) is in
// tests/subsessions-opencode.test.ts; the owner's own conversation in
// tests/opencode-owner-session.test.ts.
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

const oc = vi.hoisted(() => ({
  moduleLoads: 0,
  hostStarts: 0,
  warmLoads: 0,
  installed: true,
  host: undefined as unknown,
  harness: undefined as unknown,
}));

vi.mock("../src/runtime/opencode/index.js", async (importOriginal) => {
  oc.moduleLoads++;
  const real = await importOriginal<typeof import("../src/runtime/opencode/index.js")>();
  const { runPluginSetup } = await import("./helpers/fake-opencode-host.js");
  return {
    ...real,
    opencodeHostStarter: () => async (plugin: Parameters<typeof runPluginSetup>[0], directory: string) => {
      oc.hostStarts++;
      oc.harness = await runPluginSetup(plugin, { directory });
      return oc.host;
    },
    loadOpencode: async () => { oc.warmLoads++; return {}; },
  };
});
vi.mock("../src/runtime/opencode/install.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/opencode/install.js")>()),
  opencodeRuntimeStatus: () => (oc.installed
    ? { state: "installed", dir: "/nowhere/runtime", pinned: "2.5.1", version: "2.5.1" }
    : { state: "missing", dir: "/nowhere/runtime", pinned: "2.5.1" }),
}));

import { Agent, MockChannel, agentEnv, drainQueue, installAgentTestHooks, mockConfig, mockSdk, resetConfig, waitFor, agentInternals } from "./helpers/agent-harness.js";
import { FakeOpencodeHost, type PluginHarness } from "./helpers/fake-opencode-host.js";
import { buildTomoInternalTools } from "../src/mcp/internal-server.js";
import { buildSubsessionPrompt } from "../src/agent/subsessions/prompt.js";
import { SUBSESSION_MEMORY_WRITE_DENIAL } from "../src/agent/subsessions/memory-guard.js";
import { log } from "../src/logger.js";
import { LOCAL_TRAITS, OPENCODE_TRAITS } from "../src/agent/subsessions/backend.js";
import { ownerTaskToolCatalog } from "../src/mcp/internal-server.js";
import { z } from "zod";

installAgentTestHooks();

const OWNER_CHAT = "12345";
const GROUP_CHAT = "-100270";
const OWNER = "dm:owner";
const GROUP = `telegram:${GROUP_CHAT}`;
const GPT = "openai/gpt-6.1-sol";
const ON = { opencode: { enabled: true, models: [GPT] } };

type AgentInstance = InstanceType<typeof Agent>;
const sessions = (agent: AgentInstance) => agentInternals(agent).sessions;
const host = () => oc.host as FakeOpencodeHost;
const harness = () => oc.harness as PluginHarness;
const prompts = () => host().calls.filter(([name]) => name === "sessions.prompt").map(([, input]) => input as { sessionID: string; text: string });
const claudePrompts = (key: string) => mockSdk.promptsBySession.filter((p) => p.sessionKey === key).map((p) => p.text);
const claudeOpened = (key: string) => mockSdk.optionsBySession.filter((o) => o.sessionKey === key);

/** A started daemon (the load of OpenCode at start included, unless `installed` is false). */
async function boot(config: Record<string, unknown> = {}, start: { installed?: boolean } = {}): Promise<{ agent: AgentInstance; tg: MockChannel }> {
  Object.assign(oc, { hostStarts: 0, warmLoads: 0, installed: start.installed ?? true, harness: undefined });
  const fake = new FakeOpencodeHost();
  fake.models = [{ providerID: "openai", id: "gpt-6.1-sol" }];
  oc.host = fake;
  resetConfig({
    identities: [{ name: "owner", channels: { telegram: OWNER_CHAT }, replyPolicy: "last-active" }],
    subsessions: { ...mockConfig.subsessions, enabled: true },
    passiveGroups: { telegram: [GROUP_CHAT] },
    channelAllowlists: { telegram: [GROUP_CHAT] },
    ...config,
  } as never);
  return startAgent();
}

/** A daemon (re)started on the current config and files. The fake host stays: it is OpenCode's own database. */
async function startAgent(): Promise<{ agent: AgentInstance; tg: MockChannel }> {
  host().closed = false;
  const agent = new Agent();
  const tg = new MockChannel("telegram");
  agent.addChannel(tg);
  await agent.start();
  return { agent, tg };
}

/** The owner's task on GPT whose first turn asks the owner: it waits, its conversation on OpenCode. */
async function waitingOpencodeTask(agent: AgentInstance): Promise<string> {
  mockSdk.responseFn = () => "NO_REPLY";
  agent.subsessions!.spawn(OWNER, { title: "Ask first", brief: "b", model: GPT });
  const { sessionID } = await runTurn(1, async (id) => { await call(id, "tomo-internal_task_ask", { question: "Go on? A) yes B) no" }); });
  await waitFor(() => expect(agent.subsessions!.get("s1")).toMatchObject({ status: "waiting", waitingOn: "owner" }));
  await drainQueue(agent);
  return sessionID;
}

/** Run the `n`th OpenCode turn: the context hook, then `during` (tool calls), then the end of the execution. */
async function runTurn(n: number, during: (sessionID: string) => Promise<void> = async () => {}): Promise<{ sessionID: string; system: string[]; tools: string[] }> {
  await waitFor(() => expect(prompts()).toHaveLength(n));
  const sessionID = prompts()[n - 1]!.sessionID;
  host().emit("session.execution.started", { sessionID });
  const offered = Object.fromEntries(["tomo-internal_task_finish", "tomo-internal_send_message", "tomo-internal_memory_write", "shell", "write"]
    .map((name) => [name, { description: "", input: {} }]));
  const context = await harness().fire("session context", { sessionID, system: [], tools: offered }) as { system: Array<{ text: string }>; tools: Record<string, unknown> };
  host().emit("session.step.started", { sessionID, model: { providerID: "openai", id: "gpt-6.1-sol", variant: "default" } });
  await during(sessionID);
  host().emit("session.step.ended", { sessionID, tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 });
  host().emit("session.execution.succeeded", { sessionID });
  return { sessionID, system: context.system.map((part) => part.text), tools: Object.keys(context.tools).sort() };
}

let callSeq = 0;
/** A tool call as OpenCode makes one: the gate hook first, then (for Tomo's own tools) the tool. */
async function call(sessionID: string, tool: string, input: Record<string, unknown>): Promise<unknown> {
  const id = `call_${++callSeq}`;
  await harness().fire("tool execute.before", { sessionID, messageID: "msg_1", id, tool, input, codemode: false });
  const registered = harness().tools.get(tool);
  return registered ? registered.execute(input, { sessionID }) : undefined;
}

describe("the owner's task on a listed OpenCode model", () => {
  it("runs on OpenCode with the sub-session prompt and tools, and its report reaches the owner's session", async () => {
    const { agent, tg } = await boot({ runtimes: ON });
    mockSdk.responseFn = () => "NO_REPLY";
    const spawned = agent.subsessions!.spawn(OWNER, { title: "Scratch file", brief: "Write tmp/x.txt and report.", model: GPT });
    expect(spawned).toMatchObject({ ok: true, record: { id: "s1", model: GPT } });

    const turn = await runTurn(1, async (sessionID) => {
      await call(sessionID, "tomo-internal_task_finish", { report: "REPORT-FROM-OPENCODE: wrote tmp/x.txt" });
    });
    expect(prompts()[0]!.text).toContain('type="subsession-start"');
    // The sub-session's own prompt, not the owner's.
    const staticPrompt = buildSubsessionPrompt({ agentName: mockConfig.agentName ?? "Tomo", ownerName: "owner" });
    expect(turn.system.join("\n")).toContain(staticPrompt.slice(0, 120));
    expect(turn.system.join("\n")).toContain("task_finish(report, owner_action?, attachments?)");
    // The task's tools: its own, not the owner's conversation's.
    expect(turn.tools).toEqual(["shell", "tomo-internal_memory_write", "tomo-internal_task_finish", "write"]);
    expect(sessions(agent).getSessionLink("task:s1")).toEqual({ runtime: "opencode", id: turn.sessionID });
    expect(claudeOpened("task:s1")).toEqual([]);
    // Its context is Tomo's, as the owner's conversation's is: a view on every model call and overflow recovery.
    expect(agentInternals(agent).opencodeHost.contextFor("task:s1")).toBeDefined();

    await waitFor(() => expect(agent.subsessions!.get("s1")).toMatchObject({ status: "finished" }));
    // Through the owner's session: the report is a note its next (Claude) turn reads.
    await waitFor(() => expect(claudePrompts(OWNER).some((p) => p.includes("REPORT-FROM-OPENCODE"))).toBe(true));
    expect(tg.delivered.some((d) => d.text.includes("REPORT-FROM-OPENCODE"))).toBe(false);
    const traitsOf = (agent.subsessions as unknown as { traitsOf(r: unknown): unknown }).traitsOf.bind(agent.subsessions);
    expect(traitsOf(agent.subsessions!.get("s1"))).toBe(OPENCODE_TRAITS);
    // No /compact from Tomo for it.
    expect(agent.subsessions!.compactNow(OWNER, "s1")).toMatchObject({ ok: false, error: expect.stringContaining("compacts on its own") });
    await drainQueue(agent);
    await agent.stop();
  });

  it("refuses a write under memory/ from the task, as its Claude session's memory guard does", async () => {
    const { agent } = await boot({ runtimes: ON });
    mockSdk.responseFn = () => "NO_REPLY";
    agent.subsessions!.spawn(OWNER, { title: "Scratch file", brief: "b", model: GPT });
    const workspace = mockConfig.workspaceDir;
    let refused: unknown;
    await runTurn(1, async (sessionID) => {
      refused = await call(sessionID, "write", { path: join(workspace, "memory", "notes.md"), content: "x" }).catch((err: unknown) => err);
      // A write elsewhere passes the same gates: the refusal is the memory guard's.
      await expect(call(sessionID, "write", { path: join(workspace, "tmp", "x.txt"), content: "x" })).resolves.toBeUndefined();
      await call(sessionID, "tomo-internal_task_finish", { report: "done" });
    });
    expect(refused).toBeInstanceOf(Error);
    expect((refused as Error).message).toBe(SUBSESSION_MEMORY_WRITE_DENIAL);
    await waitFor(() => expect(agent.subsessions!.get("s1")).toMatchObject({ status: "finished" }));
    await drainQueue(agent);
    await agent.stop();
  });

  it("registers every tool of the owner's task with the host, besides the owner's conversation's", async () => {
    const { agent } = await boot({ runtimes: ON });
    mockSdk.responseFn = () => "NO_REPLY";
    agent.subsessions!.spawn(OWNER, { title: "t", brief: "b", model: GPT });
    await runTurn(1, async (sessionID) => { await call(sessionID, "tomo-internal_task_finish", { report: "done" }); });
    const registered = [...harness().tools.keys()];
    for (const key of ["task:s1", OWNER]) {
      for (const tool of buildTomoInternalTools(agent.toolPorts, key)) expect(registered, `${key} ${tool.name}`).toContain(`tomo-internal_${tool.name}`);
    }
    await drainQueue(agent);
    await agent.stop();
  });

  it("registers an owner's task's tools with their owner-scoped schemas, whatever the key's record says", async () => {
    const { agent } = await boot({ runtimes: ON });
    // No record for this key: as a live session it would get the read-only (group) set.
    const unknown = buildTomoInternalTools(agent.toolPorts, "task:s9").map((tool) => tool.name);
    expect(unknown).not.toContain("memory_write");
    const catalog = ownerTaskToolCatalog(agent.toolPorts).map((tool) => tool.name);
    expect(catalog).toEqual(expect.arrayContaining(["memory_write", "memory_append", "task_finish", "task_ask"]));
    await agent.stop();
  });

  it("registers each name once: where a task's tool shares a name with the owner's, the task's inputs fit the registered schema", async () => {
    const { agent } = await boot({ runtimes: ON });
    mockSdk.responseFn = () => "NO_REPLY";
    agent.subsessions!.spawn(OWNER, { title: "t", brief: "b", model: GPT });
    await runTurn(1, async (sessionID) => { await call(sessionID, "tomo-internal_task_finish", { report: "done" }); });
    type Schema = { properties?: Record<string, unknown>; required?: string[]; additionalProperties?: unknown };
    const registered = new Map([...harness().tools.values()].map((tool) => [tool.name, tool.input as Schema]));
    for (const tool of buildTomoInternalTools(agent.toolPorts, "task:s1")) {
      const host = registered.get(tool.name)!;
      // As the plugin registers a tool (runtime/opencode/plugin.ts, toolJsonSchema).
      const own = z.toJSONSchema(z.object(tool.inputSchema), { io: "input", unrepresentable: "any" }) as Schema;
      // Every field the task's schema has is in the registered one, the same; nothing more is required there.
      // Descriptions aside: the model reads the session's own (the plugin's context hook).
      const shape = (schema: unknown): unknown => JSON.parse(JSON.stringify(schema ?? null, (key, value) => (key === "description" ? undefined : value)));
      for (const [field, schema] of Object.entries(own.properties ?? {})) expect(shape(host.properties?.[field]), `${tool.name}.${field}`).toEqual(shape(schema));
      for (const field of host.required ?? []) expect(own.required ?? [], `${tool.name} requires ${field}`).toContain(field);
    }
    await drainQueue(agent);
    await agent.stop();
  });

  it("runs a task that names no model on subsessions.defaultModel, and task_spawn's description names it as the default", async () => {
    const { agent } = await boot({ runtimes: ON, subsessions: { ...mockConfig.subsessions, enabled: true, defaultModel: GPT } });
    const spawn = buildTomoInternalTools(agent.toolPorts, OWNER).find((tool) => tool.name === "task_spawn")!;
    const description = (spawn.inputSchema.model as { description?: string }).description!;
    expect(description).toContain(`Leave it out for ${GPT}, the default`);
    expect(description).not.toContain("opus (default)");
    expect(agent.subsessions!.spawn(OWNER, { title: "t", brief: "b" })).toMatchObject({ ok: true });
    await runTurn(1, async (sessionID) => { await call(sessionID, "tomo-internal_task_finish", { report: "done" }); });
    await waitFor(() => expect(agent.subsessions!.get("s1")).toMatchObject({ status: "finished" }));
    expect(claudeOpened("task:s1")).toEqual([]);
    await drainQueue(agent);
    await agent.stop();
  });

  it.each([
    ["a used-up quota", { type: "provider.quota", status: 429, message: "You exceeded your current quota." }, "billing_error"],
    ["a refused key", { type: "provider.auth", status: 400, message: "API key not valid." }, "authentication_failed"],
  ])("a task Google refuses for %s is noted with that kind of failure", async (_what, error, category) => {
    const FLASH = "google/gemini-flash-latest";
    const { agent } = await boot({ runtimes: { opencode: { enabled: true, models: [FLASH] } } });
    host().models = [{ providerID: "google", id: "gemini-flash-latest" }];
    expect(agent.subsessions!.spawn(OWNER, { title: "t", brief: "b", model: FLASH })).toMatchObject({ ok: true });
    await waitFor(() => expect(prompts()).toHaveLength(1));
    const { sessionID } = prompts()[0]!;
    host().emit("session.execution.started", { sessionID });
    host().emit("session.execution.failed", { sessionID, error });
    await waitFor(() => expect(agent.subsessions!.get("s1")?.lastFailure).toMatchObject({ category }));
    await agent.stop();
  });

  it.each([
    ["opus", "opus (default), sonnet for routine work, fable when the owner asks for it. No haiku."],
    ["sonnet", "opus for demanding work, sonnet (default), fable when the owner asks for it. No haiku."],
    ["claude-opus-5-5", "Leave it out for claude-opus-5-5, the default. Or opus for demanding work, sonnet for routine work, fable when the owner asks for it. No haiku."],
    // Not listed: such a task runs on Claude's default.
    [GPT, "opus (default), sonnet for routine work, fable when the owner asks for it. No haiku."],
  ])("task_spawn's description names the default subsessions.defaultModel sets (%s)", async (defaultModel, expected) => {
    const { agent } = await boot({ subsessions: { ...mockConfig.subsessions, enabled: true, defaultModel } });
    const spawn = buildTomoInternalTools(agent.toolPorts, OWNER).find((tool) => tool.name === "task_spawn")!;
    expect((spawn.inputSchema.model as { description?: string }).description).toBe(expected);
    await agent.stop();
  });

  it("names the listed models in task_spawn's description only while the switch is on", async () => {
    const description = (agent: AgentInstance) => {
      const spawn = buildTomoInternalTools(agent.toolPorts, OWNER).find((tool) => tool.name === "task_spawn")!;
      return (spawn.inputSchema.model as { description?: string }).description;
    };
    const on = await boot({ runtimes: ON });
    expect(description(on.agent)).toContain(GPT);
    await on.agent.stop();
    const off = await boot({ runtimes: { opencode: { enabled: false, models: [GPT] } } });
    expect(description(off.agent)).toBe("opus (default), sonnet for routine work, fable when the owner asks for it. No haiku.");
    await off.agent.stop();
  });
});

describe("an OpenCode task's conversation outlives its live session", () => {
  it("resumes the same conversation for the owner's answer after the session was closed", async () => {
    const { agent } = await boot({ runtimes: ON });
    const sessionID = await waitingOpencodeTask(agent);
    agentInternals(agent).liveSessionManager.closeLiveSession("task:s1");
    expect(agent.subsessions!.ownerMessage(OWNER, "s1", "A")).toMatchObject({ ok: true });
    const second = await runTurn(2, async (id) => { await call(id, "tomo-internal_task_finish", { report: "done" }); });
    expect(second.sessionID).toBe(sessionID);
    expect(host().calls.filter(([name]) => name === "sessions.create")).toHaveLength(1);
    await waitFor(() => expect(agent.subsessions!.get("s1")).toMatchObject({ status: "finished" }));
    await drainQueue(agent);
    await agent.stop();
  });

  it("fails a task that finished a turn when OpenCode no longer has its conversation, instead of starting a new one", async () => {
    const { agent } = await boot({ runtimes: ON });
    const sessionID = await waitingOpencodeTask(agent);
    agentInternals(agent).liveSessionManager.closeLiveSession("task:s1");
    // OpenCode's database lost it; the registry still links it.
    host().known.delete(sessionID);
    expect(agent.subsessions!.ownerMessage(OWNER, "s1", "A")).toMatchObject({ ok: true });
    await waitFor(() => expect(agent.subsessions!.get("s1")).toMatchObject({ status: "failed" }));
    expect(agent.subsessions!.get("s1")!.transitions.at(-1)).toMatchObject({ to: "failed", reason: "its conversation could not be found" });
    // No new conversation was made, and nothing was prompted again.
    expect(host().calls.filter(([name]) => name === "sessions.create")).toHaveLength(1);
    expect(prompts()).toHaveLength(1);
    await drainQueue(agent);
    await agent.stop();
  });

  it("keeps a waiting task across a restart and resumes the same conversation", async () => {
    const first = await boot({ runtimes: ON });
    const sessionID = await waitingOpencodeTask(first.agent);
    await first.agent.stop();
    const { agent } = await startAgent();
    expect(agent.subsessions!.get("s1")).toMatchObject({ status: "waiting", waitingOn: "owner" });
    expect(agent.subsessions!.ownerMessage(OWNER, "s1", "A")).toMatchObject({ ok: true });
    const second = await runTurn(2, async (id) => { await call(id, "tomo-internal_task_finish", { report: "done" }); });
    expect(second.sessionID).toBe(sessionID);
    await waitFor(() => expect(agent.subsessions!.get("s1")).toMatchObject({ status: "finished" }));
    await drainQueue(agent);
    await agent.stop();
  });

  it("with the switch turned off since, runs a task that never finished a turn on Claude's default model, logged once", async () => {
    const first = await boot({ runtimes: ON });
    mockSdk.responseFn = () => "NO_REPLY";
    first.agent.subsessions!.spawn(OWNER, { title: "Cut short", brief: "b", model: GPT });
    // Its first turn is handed to OpenCode, and the daemon stops before it ends.
    await waitFor(() => expect(prompts()).toHaveLength(1));
    await first.agent.stop();
    expect(first.agent.subsessions!.get("s1")?.startDelivered).toBeFalsy();
    mockConfig.runtimes = { opencode: { enabled: false, models: [GPT] } };
    const warn = vi.mocked(log.warn);
    warn.mockClear();
    const running: { agent?: AgentInstance } = {};
    mockSdk.responseFn = async (text) => {
      if (text.includes("subsession-start")) await running.agent!.subsessions!.finish("task:s1", "done on claude");
      return "NO_REPLY";
    };
    const { agent } = await startAgent();
    running.agent = agent;
    await waitFor(() => expect(agent.subsessions!.get("s1")).toMatchObject({ status: "finished" }));
    const opened = claudeOpened("task:s1");
    expect(opened.length).toBeGreaterThan(0);
    expect(opened.every((o) => o.options.model === mockConfig.model)).toBe(true);
    const refusals = warn.mock.calls.filter(([, message]) => message === "Session model is a provider/model id that cannot be used; running on the default model");
    expect(refusals).toEqual([[expect.objectContaining({ key: "task:s1", model: GPT, reason: "runtimes.opencode is off" }), expect.any(String)]]);
    await drainQueue(agent);
    await agent.stop();
  });

  it("with the switch turned off since, fails a task whose turns ran on OpenCode: Claude cannot resume its conversation", async () => {
    const first = await boot({ runtimes: ON });
    await waitingOpencodeTask(first.agent);
    await first.agent.stop();
    mockConfig.runtimes = { opencode: { enabled: false, models: [GPT] } };
    const { agent } = await startAgent();
    expect(agent.subsessions!.get("s1")).toMatchObject({ status: "failed" });
    expect(claudeOpened("task:s1")).toEqual([]);
    expect(agent.subsessions!.get("s1")!.transitions.at(-1)).toMatchObject({ to: "failed", reason: "its conversation is on OpenCode, and runtimes.opencode is off" });
    await agent.stop();
  });
});

describe("a task OpenCode may not run", () => {
  it("refuses a group's task on an OpenCode model at spawn", async () => {
    const { agent } = await boot({ runtimes: ON });
    expect(agent.subsessions!.spawn(GROUP, { title: "t", brief: "b", model: GPT }))
      .toEqual({ ok: false, error: `${GPT} can't run this task: the task was not started from the owner's conversation. Use opus, sonnet or fable.` });
    await agent.stop();
  });

  it("runs a group's task whose model resolves to one (subsessions.defaultModel) on Claude, on the default model, with one log line", async () => {
    const { agent } = await boot({ runtimes: ON, subsessions: { ...mockConfig.subsessions, enabled: true, defaultModel: GPT } });
    mockSdk.responseFn = async (text) => {
      if (text.includes('type="subsession-start"')) await agent.subsessions!.finish("task:s1", "done on claude");
      return "NO_REPLY";
    };
    const warn = vi.mocked(log.warn);
    warn.mockClear();
    expect(agent.subsessions!.spawn(GROUP, { title: "t", brief: "b" })).toMatchObject({ ok: true });
    await waitFor(() => expect(agent.subsessions!.get("s1")).toMatchObject({ status: "finished" }));
    const opened = claudeOpened("task:s1");
    expect(opened.length).toBeGreaterThan(0);
    expect(opened.every((o) => o.options.model === mockConfig.model)).toBe(true);
    expect(oc.hostStarts).toBe(0);
    const refusals = warn.mock.calls.filter(([, message]) => message === "Session model is a provider/model id that cannot be used; running on the default model");
    expect(refusals).toEqual([[expect.objectContaining({ key: "task:s1", model: GPT, reason: "the task was not started from the owner's conversation" }), expect.any(String)]]);
    // Its traits are Claude's: the quota gate holds it, Tomo compacts it.
    const traitsOf = (agent.subsessions as unknown as { traitsOf(r: unknown): unknown }).traitsOf.bind(agent.subsessions);
    expect(traitsOf(agent.subsessions!.get("s1"))).toBe(LOCAL_TRAITS);
    await drainQueue(agent);
    await agent.stop();
  });

  it("refuses a listed id with a #variant at spawn: a session on OpenCode cannot be given one yet", async () => {
    const { agent } = await boot({ runtimes: { opencode: { enabled: true, models: [GPT, `${GPT}#high`] } } });
    expect(agent.subsessions!.spawn(OWNER, { title: "t", brief: "b", model: `${GPT}#high` }))
      .toEqual({ ok: false, error: `${GPT}#high can't run this task: a model with a variant (#high) cannot be given to a session on OpenCode yet. Use opus, sonnet or fable.` });
    await agent.stop();
  });

  it("refuses a task with no model when subsessions.defaultModel would run on OpenCode and the runtime was not loaded", async () => {
    const { agent } = await boot({ runtimes: ON, subsessions: { ...mockConfig.subsessions, enabled: true, defaultModel: GPT } }, { installed: false });
    expect(agent.subsessions!.spawn(OWNER, { title: "t", brief: "b" })).toMatchObject({ ok: false, error: expect.stringContaining("(subsessions.defaultModel) can't run this task: the OpenCode runtime was not loaded") });
    await agent.stop();
  });

  it("tells the owner the task cannot continue on Claude when its turns ran on OpenCode and the runtime is gone", async () => {
    const first = await boot({ runtimes: ON });
    await waitingOpencodeTask(first.agent);
    await first.agent.stop();
    // Restarted with the runtime gone.
    oc.installed = false;
    const { agent } = await startAgent();
    expect(agent.subsessions!.ownerMessage(OWNER, "s1", "A")).toMatchObject({ ok: true });
    await waitFor(() => expect(agent.subsessions!.get("s1")?.lastFailure?.detail).toContain("cannot continue on Claude"));
    const detail = agent.subsessions!.get("s1")!.lastFailure!.detail!;
    expect(detail).not.toContain("/model");
    expect(detail).not.toContain("/s s1 model");
    await drainQueue(agent);
    await agent.stop();
  });

  it("tells the owner to move a task that never finished a turn to Claude with /s <id> model, not /model", async () => {
    const first = await boot({ runtimes: ON });
    mockSdk.responseFn = () => "NO_REPLY";
    first.agent.subsessions!.spawn(OWNER, { title: "Cut short", brief: "b", model: GPT });
    await waitFor(() => expect(prompts()).toHaveLength(1));
    await first.agent.stop();
    oc.installed = false;
    const { agent } = await startAgent();
    await waitFor(() => expect(agent.subsessions!.get("s1")?.lastFailure?.detail).toContain("/s s1 model <a Claude model>"));
    expect(agent.subsessions!.get("s1")!.lastFailure!.detail).not.toContain("switch back with /model");
    await drainQueue(agent);
    await agent.stop();
  });

  it("refuses a task on an OpenCode model when the runtime was not loaded at start", async () => {
    const { agent } = await boot({ runtimes: ON }, { installed: false });
    expect(agent.subsessions!.spawn(OWNER, { title: "t", brief: "b", model: GPT }))
      .toEqual({ ok: false, error: `${GPT} can't run this task: the OpenCode runtime was not loaded when Tomo started (restart Tomo after installing it or switching it on). Use opus, sonnet or fable.` });
    expect(agent.subsessions!.list()).toEqual([]);
    await agent.stop();
  });

  it("with the switch off: refused as an unknown model, a task runs on Claude, and nothing of OpenCode is loaded or asked", async () => {
    const loadsBefore = oc.moduleLoads;
    const { agent } = await boot({ runtimes: { opencode: { enabled: false, models: [GPT] } } });
    mockSdk.responseFn = async (text) => {
      if (text.includes('type="subsession-start"')) await agent.subsessions!.finish("task:s1", "done on claude");
      return "NO_REPLY";
    };
    expect(agent.subsessions!.spawn(OWNER, { title: "t", brief: "b", model: GPT }))
      .toEqual({ ok: false, error: `unknown model "${GPT}"; use opus, sonnet or fable` });
    expect(agent.subsessions!.spawn(OWNER, { title: "t", brief: "b", model: "sonnet" })).toMatchObject({ ok: true });
    await waitFor(() => expect(agent.subsessions!.get("s1")).toMatchObject({ status: "finished" }));
    expect(claudeOpened("task:s1").length).toBeGreaterThan(0);
    expect(oc.moduleLoads).toBe(loadsBefore);
    expect({ starts: oc.hostStarts, warm: oc.warmLoads }).toEqual({ starts: 0, warm: 0 });
    expect(host().calls).toEqual([]);
    expect(agentEnv.tmpDir).toBeTruthy();
    await drainQueue(agent);
    await agent.stop();
  });
});
