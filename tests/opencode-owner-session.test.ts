// The owner's conversation on OpenCode, through the Agent's own wiring: a
// message in on a channel, the reply out on it. The OpenCode runtime is the
// real one; only the host it starts is the fake (`opencodeHostStarter` is
// replaced), and whether the runtime is installed is a knob. The manager's
// branches one by one are in tests/opencode-manager.test.ts.
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

const oc = vi.hoisted(() => ({
  /** How often the runtime's modules were imported (the mock's factory runs on the first import). */
  moduleLoads: 0,
  hostStarts: 0,
  warmLoads: 0,
  installed: true,
  statusAsked: 0,
  host: undefined as unknown,
  harness: undefined as unknown,
  /** Every input the selector was asked with. */
  choices: [] as Array<{ key: string; task?: unknown }>,
}));

vi.mock("../src/runtime/select.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/runtime/select.js")>();
  return { ...real, chooseRuntime: (input: Parameters<typeof real.chooseRuntime>[0]) => { oc.choices.push(input); return real.chooseRuntime(input); } };
});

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
  opencodeRuntimeStatus: () => {
    oc.statusAsked++;
    return oc.installed
      ? { state: "installed", dir: "/nowhere/runtime", pinned: "2.5.1", version: "2.5.1" }
      : { state: "missing", dir: "/nowhere/runtime", pinned: "2.5.1" };
  },
}));

import { Agent, MockChannel, agentEnv, drainQueue, installAgentTestHooks, makeMsg, mockConfig, mockSdk, resetConfig, waitFor, agentInternals } from "./helpers/agent-harness.js";
import { FakeOpencodeHost, type PluginHarness } from "./helpers/fake-opencode-host.js";
import { GROUP_PROMPT_MARK, SHARED_PROMPT_MARK } from "./helpers/agent-mocks.js";
import { PRIVATE_MEMORY_DIR } from "../src/workspace/index.js";
import { OpencodeHostService, opencodeShellEnv, OWNER_BUILTIN_TOOLS } from "../src/agent/opencode-wiring.js";
import { opencodeDataDir, opencodeStateDir } from "../src/runtime/opencode/install.js";
import { buildSdkEnv } from "../src/agent/sdk-options.js";
import { WebChannel } from "../src/channels/web.js";
import { spacesDir } from "../src/spaces/store.js";
import { describeSessionModel } from "../src/agent/model-switch.js";
import { parkedLink } from "../src/sessions/store-support.js";
import { LEDGER_FILE_RE } from "../src/usage/ledger.js";
import { UNDELIVERED_TEXT_WARN_CHARS } from "../src/agent/background-turns.js";
import { raw } from "../src/i18n/index.js";
import { log } from "../src/logger.js";
import { formatTomoEvent } from "../src/tomo-event.js";

installAgentTestHooks();

const OWNER_CHAT = "12345";
const GROUP_CHAT = "-100270";
const OWNER = "dm:owner";
const GROUP = `telegram:${GROUP_CHAT}`;
const GPT = "openai/gpt-6.1-sol";
const IDENTITY = { identities: [{ name: "owner", channels: { telegram: OWNER_CHAT }, replyPolicy: "last-active" as const }] };
const ON = { opencode: { enabled: true, models: [GPT] } };

type AgentInstance = InstanceType<typeof Agent>;
const internals = (agent: AgentInstance) => agentInternals(agent);
const host = () => oc.host as FakeOpencodeHost;
const harness = () => oc.harness as PluginHarness;
const prompts = () => host().calls.filter(([name]) => name === "sessions.prompt").map(([, input]) => input as { sessionID: string; text: string });
const claudeModels = () => mockSdk.optionsBySession.map((opened) => opened.options.model);

/**
 * An agent as it is once the daemon has started: `start()` loads OpenCode
 * when the switch is on (`warm`), and nothing loads it later. `installed`
 * and `warmed` say what that start found and did.
 */
function setup(config: Record<string, unknown> = {}, start: { installed?: boolean; warmed?: boolean } = {}): { agent: AgentInstance; tg: MockChannel } {
  Object.assign(oc, { moduleLoads: oc.moduleLoads, hostStarts: 0, warmLoads: 0, installed: start.installed ?? true, statusAsked: 0, harness: undefined });
  const fake = new FakeOpencodeHost();
  fake.models = [{ providerID: "openai", id: "gpt-6.1-sol" }];
  oc.host = fake;
  resetConfig({ ...IDENTITY, passiveGroups: { telegram: [GROUP_CHAT] }, ...config });
  writeFileSync(agentEnv.configFilePath, "{}\n");
  const agent = new Agent();
  const tg = new MockChannel("telegram");
  agent.addChannel(tg);
  // Not awaited: the first turn waits for it, as start() does before any channel runs.
  if (start.warmed !== false) void internals(agent).opencodeHost.warm();
  return { agent, tg };
}

let seq = 0;
const ownerMsg = (text: string) => makeMsg({ id: `o${++seq}`, chatId: OWNER_CHAT, text });
const groupMsg = (text: string) => makeMsg({ id: `g${++seq}`, chatId: GROUP_CHAT, isGroup: true, isMentioned: true, senderName: "Alice", chatTitle: "Book club", text });

/** Answer the turn OpenCode was prompted for (the `n`th prompt) with these text blocks. */
async function answer(n: number, ...blocks: string[]): Promise<void> {
  await waitFor(() => expect(prompts()).toHaveLength(n));
  const sessionID = prompts()[n - 1]!.sessionID;
  host().emit("session.execution.started", { sessionID });
  await harness().fire("session context", { sessionID, system: [], tools: {} });
  host().emit("session.step.started", { sessionID, model: { providerID: "openai", id: "gpt-6.1-sol", variant: "default" } });
  for (const text of blocks) host().emit("session.text.ended", { sessionID, text });
  host().emit("session.step.ended", { sessionID, tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 });
  host().emit("session.execution.succeeded", { sessionID });
}

async function ownerTurnOnOpencode(agent: AgentInstance, tg: MockChannel, n: number, ...blocks: string[]): Promise<void> {
  await tg.simulateMessage(ownerMsg("Hi"));
  await answer(n, ...blocks);
  await drainQueue(agent);
}

describe("the owner's conversation on a listed OpenCode model", () => {
  it("is told on its next turn, once, what the owner did in the app", async () => {
    const { agent, tg } = setup({ sessionModelOverrides: { [OWNER]: GPT }, runtimes: ON });
    agent.ownerActions.record({ kind: "space", id: "c1", label: "Drafts", aspect: "exists", before: null, after: "there", did: "created" });
    await ownerTurnOnOpencode(agent, tg, 1, "Hello.");
    await ownerTurnOnOpencode(agent, tg, 2, "Again.");
    expect(prompts().map(({ text }) => text.includes('Space "Drafts": created'))).toEqual([true, false]);
    await agent.stop();
  });

  it("runs the turn on OpenCode, ships its blocks to the owner's chat, links the session with its runtime, and never asks Claude", async () => {
    const { agent, tg } = setup({ sessionModelOverrides: { [OWNER]: GPT }, runtimes: ON });
    const before = mockSdk.optionsBySession.length;
    await ownerTurnOnOpencode(agent, tg, 1, "First.", "Second.");
    expect(tg.delivered.map((d) => [d.chatId, d.text])).toEqual([[OWNER_CHAT, "First."], [OWNER_CHAT, "Second."]]);
    expect(mockSdk.optionsBySession.slice(before)).toEqual([]);
    expect(oc.hostStarts).toBe(1);
    const sessionID = prompts()[0]!.sessionID;
    expect(internals(agent).sessions.getSessionLink(OWNER)).toEqual({ runtime: "opencode", id: sessionID });
    // What the session was created with: Tomo's own tools for the owner, and OpenCode's own that the gates know.
    const created = host().calls.find(([name]) => name === "sessions.create")![1] as { permissions: Array<{ action: string; effect: string }> };
    const allowed = created.permissions.filter((rule) => rule.effect !== "deny").map((rule) => rule.action);
    expect(allowed).toEqual(expect.arrayContaining(["shell", "read", "edit", "glob", "grep", "webfetch", "websearch", "tomo-internal_*", "external_directory"]));
    expect(allowed).not.toEqual(expect.arrayContaining(["subagent"]));
    expect(allowed).not.toEqual(expect.arrayContaining(["skill"]));
    // The usage ledger's row names the runtime and the model.
    await agent.stop();
    const usageDir = join(agentEnv.tmpDir, "data", "usage");
    const rows = readdirSync(usageDir).filter((file) => LEDGER_FILE_RE.test(file))
      .flatMap((file) => readFileSync(join(usageDir, file), "utf-8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ sessionKey: OWNER, runtime: "opencode", sdkSessionId: sessionID, costUsd: 0, models: { [GPT]: { input: 10, output: 5 } } });
  });

  it("a session held for a full Claude context runs its held turns once its turns run on OpenCode: that conversation is not the one found too full", async () => {
    const { agent, tg } = setup({ sessionModelOverrides: { [OWNER]: GPT }, runtimes: ON });
    const gate = internals(agent).contextBlock;
    gate.block(OWNER, "gave-up", Date.now() + 60 * 60_000);
    const cron = agent.handleCronMessage(formatTomoEvent("cron", "Say good morning.", { name: "morning" }), OWNER, { jobId: "job-1", jobName: "morning" });
    await drainQueue(agent);
    expect(gate.state(OWNER)?.held).toEqual(['scheduled job "morning"']);
    expect(prompts()).toHaveLength(0);

    await tg.simulateMessage(ownerMsg("Hi"));
    await answer(1, "Hello.");
    await answer(2, "Good morning.");
    await expect(cron).resolves.toBe(true);
    expect(gate.isBlocked(OWNER)).toBe(false);
    expect(prompts()[1]!.text).toContain("Say good morning");
    await agent.stop();
  });

  it("is reached with /model, keeps the Claude conversation set aside, and goes back to it with /model", async () => {
    const { agent, tg } = setup({ runtimes: ON });
    mockSdk.responseFn = () => "from claude";
    await tg.simulateMessage(ownerMsg("Hi"));
    await drainQueue(agent);
    const claudeId = internals(agent).sessions.getSdkSessionId(OWNER)!;
    expect(claudeId).toBeTruthy();

    await tg.simulateCommand("model", OWNER_CHAT, "Owner", GPT, OWNER_CHAT);
    expect(tg.delivered.at(-1)!.text).toContain(GPT);
    expect(internals(agent).modelOverrides.get(OWNER)).toBe(GPT);
    tg.clearDelivered();
    await ownerTurnOnOpencode(agent, tg, 1, "from opencode");
    expect(tg.delivered.map((d) => d.text)).toEqual(["from opencode"]);
    const sessionID = prompts()[0]!.sessionID;
    expect(internals(agent).sessions.getSessionLink(OWNER)).toEqual({ runtime: "opencode", id: sessionID });
    expect(parkedLink(internals(agent).sessions.getEntry(OWNER)!, "claude")?.id).toBe(claudeId);

    await tg.simulateCommand("model", OWNER_CHAT, "Owner", "sonnet", OWNER_CHAT);
    tg.clearDelivered();
    await tg.simulateMessage(ownerMsg("Back"));
    await drainQueue(agent);
    expect(tg.delivered.map((d) => d.text)).toEqual(["from claude"]);
    expect(mockSdk.optionsBySession.at(-1)!.options.resume).toBe(claudeId);
    expect(internals(agent).sessions.getSessionLink(OWNER)).toEqual({ runtime: "claude", id: claudeId });
    expect(parkedLink(internals(agent).sessions.getEntry(OWNER)!, "opencode")?.id).toBe(sessionID);
    // Claude was never handed the provider/model id.
    expect(claudeModels()).not.toContain(GPT);
    await agent.stop();
  });

  it("a space switched from the web goes to OpenCode and back on its own setting; the owner's conversation stays on Claude", async () => {
    const { agent, tg } = setup({ runtimes: ON });
    rmSync(spacesDir(mockConfig.tomoHome), { recursive: true, force: true });
    const web = new WebChannel(mockConfig.owner, undefined, { spaces: agent.webSpaces(), ownerKey: () => OWNER,
      models: { view: (key) => agent.webModelView(key), switch: (key, model, from) => agent.switchModelFromWeb(key, model, from) } });
    agent.addChannel(web);
    const SPACE = "space:c1";
    const { id } = web.createSpace("Rewrite");
    const say = (text: string) => web.receive({ requestId: randomUUID(), text, targetId: id });
    mockSdk.responseFn = () => "from claude";
    await say("one"); await drainQueue(agent);
    const claudeId = internals(agent).sessions.getSdkSessionId(SPACE)!;
    expect(web.model(id).options.map((option) => option.id)).toContain(GPT);

    expect(web.switchModel(id, GPT, mockConfig.model)).toMatchObject({ status: "switched", model: { id: GPT } });
    await say("two"); await answer(1, "from opencode"); await drainQueue(agent);
    expect(internals(agent).sessions.getSessionLink(SPACE)?.runtime).toBe("opencode");
    expect(web.model(id)).toMatchObject({ overridden: true, model: { id: GPT } });
    await tg.simulateMessage(ownerMsg("Hi")); await drainQueue(agent);
    expect(tg.delivered.at(-1)!.text).toBe("from claude");
    expect(prompts()).toHaveLength(1);

    expect(web.switchModel(id, null, GPT)).toMatchObject({ status: "switched", model: { id: mockConfig.model } });
    await say("three"); await drainQueue(agent);
    expect(internals(agent).sessions.getSessionLink(SPACE)).toEqual({ runtime: "claude", id: claudeId });
    expect(web.model(id).overridden).toBe(false);
    expect(internals(agent).sessions.get(SPACE).messages.map((m) => m.content)).toEqual(["one", "from claude", "two", "from opencode", "three", "from claude"]);
    expect(claudeModels()).not.toContain(GPT);
    await agent.stop();
  });

  it("hands each runtime what was said while the conversation was away from it, and only that", async () => {
    const { agent, tg } = setup({ runtimes: ON });
    mockSdk.responseFn = () => "Noted, Lisbon.";
    await tg.simulateMessage(ownerMsg("I live in Lisbon"));
    await drainQueue(agent);
    const claudeId = internals(agent).sessions.getSdkSessionId(OWNER)!;
    const handoff = (text: string) => /^<tomo-event type="runtime" name="handoff"[^>]*>\n([\s\S]*?)\n<\/tomo-event>/.exec(text)?.[1];
    // No switch, nothing ahead of the owner's message.
    expect(mockSdk.promptsBySession.at(-1)!.text).not.toContain('type="runtime"');

    await tg.simulateCommand("model", OWNER_CHAT, "Owner", GPT, OWNER_CHAT);
    expect(tg.delivered.at(-1)!.text).toContain(GPT);
    await tg.simulateMessage(ownerMsg("Where do I live?"));
    await answer(1, "In Lisbon.");
    await drainQueue(agent);
    const toOpencode = handoff(prompts()[0]!.text)!;
    expect(toOpencode).toContain("I live in Lisbon");
    expect(toOpencode).toContain("You: Noted, Lisbon.");
    expect(toOpencode).not.toContain("Where do I live?");
    expect(prompts()[0]!.text).toContain("Where do I live?");
    await tg.simulateMessage(ownerMsg("My bike is blue"));
    await answer(2, "Blue it is.");
    await drainQueue(agent);
    expect(handoff(prompts()[1]!.text)).toBeUndefined();

    await tg.simulateCommand("model", OWNER_CHAT, "Owner", "sonnet", OWNER_CHAT);
    expect(tg.delivered.at(-1)!.text).toContain("claude-sonnet");
    mockSdk.responseFn = () => "Blue.";
    await tg.simulateMessage(ownerMsg("What colour is my bike?"));
    await drainQueue(agent);
    expect(mockSdk.optionsBySession.at(-1)!.options.resume).toBe(claudeId);
    const toClaude = handoff(mockSdk.promptsBySession.at(-1)!.text)!;
    expect(toClaude).toContain("Where do I live?");
    expect(toClaude).toContain("You: In Lisbon.");
    expect(toClaude).toContain("My bike is blue");
    expect(toClaude).toContain("You: Blue it is.");
    expect(toClaude).not.toContain("I live in Lisbon");
    expect(toClaude).not.toContain("What colour is my bike?");
    await agent.stop();
  });

  it("tells the session manager which transcript records are the turn's own input", async () => {
    const { agent, tg } = setup({ runtimes: ON });
    const manager = agentInternals(agent).liveSessionManager;
    const run = vi.spyOn(manager, "runWithRetry");
    mockSdk.responseFn = () => "ok";
    await tg.simulateMessage(ownerMsg("first"));
    await drainQueue(agent);
    const record = internals(agent).sessions.get(OWNER).messages.find((m) => m.content === "first")!;
    expect(run.mock.calls[0]![0].transcriptSeqs).toEqual([record.seq]);
    await agent.stop();
  });

  it("while the turn in flight is not the owner's own, hands the session the shared prompt and lets the gates refuse private memory", async () => {
    const { agent, tg } = setup({ sessionModelOverrides: { [OWNER]: GPT }, runtimes: ON });
    await ownerTurnOnOpencode(agent, tg, 1, "Hello.");
    const sessionID = prompts()[0]!.sessionID;
    // A second owner turn, left running.
    await tg.simulateMessage(ownerMsg("Again"));
    await waitFor(() => expect(prompts()).toHaveLength(2));
    host().emit("session.execution.started", { sessionID });
    const system = async () => ((await harness().fire("session context", { sessionID, system: [], tools: {} })).system as Array<{ text: string }>).map((part) => part.text).join("\n");
    let calls = 0;
    const call = (tool: string, input: unknown) => harness().fire("tool execute.before", { sessionID, messageID: "msg_1", id: `call_${++calls}`, tool, input, codemode: false });
    const privateRead = () => call("read", { path: join(PRIVATE_MEMORY_DIR, "notes.md") });
    expect(await system()).not.toContain(SHARED_PROMPT_MARK);
    await expect(privateRead()).rejects.toThrow("File not found");
    // A group's turn registers on the key meanwhile (as a steered message does).
    const audiences = agentInternals(agent).turnScope.turnAudiences;
    const turnId = audiences.begin(OWNER, [GROUP]);
    expect(await system()).toContain(SHARED_PROMPT_MARK);
    await expect(privateRead()).rejects.toThrow("unavailable during a summoned turn");
    await expect(call("tomo-internal_list_sessions", {})).resolves.toBeDefined();
    audiences.end(OWNER, turnId);
    expect(await system()).not.toContain(SHARED_PROMPT_MARK);
    await expect(privateRead()).rejects.toThrow("File not found");
    host().emit("session.execution.succeeded", { sessionID });
    await drainQueue(agent);
    await agent.stop();
  });

  it("closes the host when the daemon stops", async () => {
    const { agent, tg } = setup({ sessionModelOverrides: { [OWNER]: GPT }, runtimes: ON });
    await ownerTurnOnOpencode(agent, tg, 1, "Hello.");
    expect(host().closed).toBe(false);
    await agent.stop();
    expect(host().closed).toBe(true);
  });

  it("tells the owner why the turn did not run when the runtime is not installed, and runs nothing on Claude", async () => {
    const { agent, tg } = setup({ sessionModelOverrides: { [OWNER]: GPT }, runtimes: ON }, { installed: false });
    const before = mockSdk.optionsBySession.length;
    await tg.simulateMessage(ownerMsg("Hi"));
    await drainQueue(agent);
    expect(tg.delivered).toHaveLength(1);
    expect(tg.delivered[0]!.text).toContain("the OpenCode runtime is not installed");
    expect(tg.delivered[0]!.text).toContain("tomo runtime install opencode");
    expect(tg.delivered[0]!.text).toContain("/model");
    expect(mockSdk.optionsBySession.slice(before)).toEqual([]);
    expect(oc.hostStarts).toBe(0);
    expect(internals(agent).sessions.getSessionLink(OWNER)).toBeUndefined();
    expect(tg.delivered[0]!.text).toContain("tomo restart");
    // Installed since: OpenCode is still not loaded into a running daemon, and the turn says a restart is needed.
    oc.installed = true;
    tg.clearDelivered();
    await tg.simulateMessage(ownerMsg("Hi again"));
    await drainQueue(agent);
    expect(tg.delivered).toHaveLength(1);
    expect(tg.delivered[0]!.text).toContain("was not loaded when Tomo started");
    expect(tg.delivered[0]!.text).toContain("tomo restart");
    expect(mockSdk.optionsBySession.slice(before)).toEqual([]);
    expect({ starts: oc.hostStarts, warm: oc.warmLoads }).toEqual({ starts: 0, warm: 0 });
    await agent.stop();
  });

  it("loads OpenCode when the daemon starts, before its channels, and never during a turn", async () => {
    const { agent, tg } = setup({ sessionModelOverrides: { [OWNER]: GPT }, runtimes: ON }, { warmed: false });
    let loadedWhenChannelStarted = -1;
    const startChannel = tg.start.bind(tg);
    tg.start = async () => { loadedWhenChannelStarted = oc.warmLoads; return startChannel(); };
    await agent.start();
    expect(loadedWhenChannelStarted).toBe(1);
    await ownerTurnOnOpencode(agent, tg, 1, "Hello.");
    expect(oc.warmLoads).toBe(1);
    await agent.stop();
  });

  it("does not load OpenCode for a turn when the daemon started without it", async () => {
    // What a switch turned on after the start looks like: the start loaded nothing.
    const { agent, tg } = setup({ sessionModelOverrides: { [OWNER]: GPT }, runtimes: ON }, { warmed: false });
    const before = mockSdk.optionsBySession.length;
    await tg.simulateMessage(ownerMsg("Hi"));
    await drainQueue(agent);
    expect(tg.delivered).toHaveLength(1);
    expect(tg.delivered[0]!.text).toContain("was not loaded when Tomo started");
    expect({ starts: oc.hostStarts, warm: oc.warmLoads }).toEqual({ starts: 0, warm: 0 });
    expect(mockSdk.optionsBySession.slice(before)).toEqual([]);
    await agent.stop();
  });
});

describe("a task's own group folder", () => {
  it("the agent names a group-scoped task's parent group, and none for the owner's task or one with no record", async () => {
    const { agent } = setup({ runtimes: ON });
    let parent: string | undefined = GROUP;
    Object.assign(agentInternals(agent).subsessionWiring, { service: new Proxy({}, { get: (_target, name) => (name === "parentKeyOf" ? () => parent : () => undefined) }) });
    const { deps } = agentInternals(agent).liveSessionManager as unknown as { deps: { subsessionContext(key: string): { groupScope: boolean; groupKey?: string } } };
    expect(deps.subsessionContext("task:s1")).toMatchObject({ groupScope: true, groupKey: GROUP });
    parent = OWNER;
    expect(deps.subsessionContext("task:s1")).toMatchObject({ groupScope: false });
    expect(deps.subsessionContext("task:s1")).not.toHaveProperty("groupKey");
    parent = undefined;
    expect(deps.subsessionContext("task:s1")).toMatchObject({ groupScope: true });
    expect(deps.subsessionContext("task:s1")).not.toHaveProperty("groupKey");
    await agent.stop();
  });
});

describe("everything else stays on Claude", () => {
  it("hands the selector a task's parent and scope: the owner's task on a listed model is chosen for OpenCode, a group's is not", async () => {
    const { agent } = setup({ runtimes: ON });
    let parent: string | undefined = OWNER;
    Object.assign(agentInternals(agent).subsessionWiring, { service: new Proxy({}, { get: (_target, name) => (name === "modelFor" ? () => GPT : name === "parentKeyOf" ? () => parent : () => undefined) }) });
    oc.choices.length = 0;
    const deps = (agentInternals(agent).liveSessionManager as unknown as { deps: { opencode: { chooseRuntime(key: string): unknown }; getModelOverride(key: string): string | undefined } }).deps;
    expect(deps.getModelOverride("task:s1")).toBe(GPT);
    expect(deps.opencode.chooseRuntime("task:s1")).toEqual({ runtime: "opencode", model: { providerID: "openai", modelID: "gpt-6.1-sol" } });
    parent = GROUP;
    expect(deps.opencode.chooseRuntime("task:s1")).toEqual({ runtime: "claude", model: undefined, refused: "the task was not started from the owner's conversation" });
    // No record (a task that is gone, an unreadable table): no task to judge, so Claude.
    parent = undefined;
    expect(deps.opencode.chooseRuntime("task:s1")).toEqual({ runtime: "claude", model: undefined, refused: "only the owner's conversation can run on this model" });
    expect(oc.choices.map((input) => [input.key, input.task])).toEqual([
      ["task:s1", { parentKey: OWNER, groupScope: false }],
      ["task:s1", { parentKey: GROUP, groupScope: true }],
      ["task:s1", undefined],
    ]);
    await agent.stop();
  });

  it("with the switch off nothing of OpenCode is loaded, asked or started, whatever the override says", async () => {
    const loadsBefore = oc.moduleLoads;
    const { agent, tg } = setup({ sessionModelOverrides: { [OWNER]: GPT }, runtimes: { opencode: { enabled: false, models: [GPT] } } });
    mockSdk.responseFn = () => "from claude";
    await agent.start();
    await tg.simulateMessage(ownerMsg("Hi"));
    await drainQueue(agent);
    await agent.stop();
    expect(tg.delivered.map((d) => d.text)).toEqual(["from claude"]);
    // The override is handed on to Claude as it is.
    expect(claudeModels().at(-1)).toBe(GPT);
    expect(oc.moduleLoads).toBe(loadsBefore);
    expect({ starts: oc.hostStarts, warm: oc.warmLoads, status: oc.statusAsked }).toEqual({ starts: 0, warm: 0, status: 0 });
    expect(host().calls).toEqual([]);
  });

  it("a group's session never runs on OpenCode, and Claude is not handed the provider/model id", async () => {
    // Config parsing drops such an override; a file edited by hand, or a later bug, must not matter.
    const { agent, tg } = setup({ sessionModelOverrides: { [GROUP]: GPT }, runtimes: ON, channelAllowlists: { telegram: [GROUP_CHAT] } });
    mockSdk.responseFn = () => "from claude";
    await tg.simulateMessage(groupMsg("hello"));
    await drainQueue(agent);
    const opened = mockSdk.optionsBySession.filter((o) => o.sessionKey === GROUP);
    expect(opened).toHaveLength(1);
    expect(opened[0]!.options.model).toBe(mockConfig.model);
    expect(oc.hostStarts).toBe(0);
    expect(host().calls).toEqual([]);
    await agent.stop();
  });

  it("an unlisted provider/model id on the owner's key runs on the default Claude model", async () => {
    const { agent, tg } = setup({ sessionModelOverrides: { [OWNER]: "openai/other" }, runtimes: ON });
    mockSdk.responseFn = () => "from claude";
    await tg.simulateMessage(ownerMsg("Hi"));
    await drainQueue(agent);
    expect(claudeModels().at(-1)).toBe(mockConfig.model);
    expect(oc.hostStarts).toBe(0);
    await agent.stop();
  });
});

describe("/model and provider/model ids", () => {
  const modelReply = async (tg: MockChannel, chatId: string, arg?: string) => {
    tg.clearDelivered();
    await tg.simulateCommand("model", chatId, "Owner", arg, OWNER_CHAT);
    return tg.delivered.at(-1)!.text;
  };

  it("accepts a listed id only for the owner's own conversation with the switch on", async () => {
    const off = setup({ runtimes: { opencode: { enabled: false, models: [GPT] } } });
    expect(await modelReply(off.tg, OWNER_CHAT, GPT)).toContain("Unknown model");
    expect(internals(off.agent).modelOverrides.has(OWNER)).toBe(false);
    await off.agent.stop();

    const on = setup({ runtimes: ON, channelAllowlists: { telegram: [GROUP_CHAT] } });
    expect(await modelReply(on.tg, OWNER_CHAT, "openai/other")).toContain("Unknown model");
    // The owner, in a group: that is the group's session.
    expect(await modelReply(on.tg, GROUP_CHAT, GPT)).toContain("Unknown model");
    expect(internals(on.agent).modelOverrides.size).toBe(0);
    expect(await modelReply(on.tg, OWNER_CHAT, GPT)).toContain(`Switched to ${GPT}`);
    expect(internals(on.agent).modelOverrides.get(OWNER)).toBe(GPT);
    expect(JSON.parse(readFileSync(agentEnv.configFilePath, "utf-8"))).toMatchObject({ sessionModelOverrides: { [OWNER]: GPT } });
    await on.agent.stop();
  });

  it("lists the ids the conversation may be put on, for the owner's own conversation only", async () => {
    const { agent, tg } = setup({ runtimes: ON, channelAllowlists: { telegram: [GROUP_CHAT] } });
    expect(await modelReply(tg, OWNER_CHAT)).toContain(`  ${GPT}`);
    expect(await modelReply(tg, GROUP_CHAT)).not.toContain(GPT);
    await modelReply(tg, OWNER_CHAT, GPT);
    expect(await modelReply(tg, OWNER_CHAT)).toContain(`  ${GPT} (active)`);
    // The web Study's picker offers the same.
    expect(agent.webModelView(OWNER).options.map((option) => option.id)).toContain(GPT);
    expect(agent.webModelView(OWNER).model).toEqual({ id: GPT, label: GPT });
    expect(agent.webModelView(GROUP).options.map((option) => option.id)).not.toContain(GPT);
    await agent.stop();

    const off = setup({ runtimes: { opencode: { enabled: false, models: [GPT] } } });
    expect(await modelReply(off.tg, OWNER_CHAT)).not.toContain(GPT);
    expect(off.agent.webModelView(OWNER).options.map((option) => option.id)).not.toContain(GPT);
    // Claude models only: the same list as the picker gives without the extra argument.
    expect(off.agent.webModelView(OWNER).options).toEqual(describeSessionModel(new Map(), OWNER, false).options);
    await off.agent.stop();
  });

  it("the web switch follows the same rules", async () => {
    const { agent } = setup({ runtimes: ON });
    expect(agent.switchModelFromWeb(GROUP, GPT, mockConfig.model)).toMatchObject({ ok: false, reason: "unknown_model" });
    expect(agent.switchModelFromWeb(OWNER, "openai/other", mockConfig.model)).toMatchObject({ ok: false, reason: "unknown_model" });
    expect(agent.switchModelFromWeb(OWNER, GPT, mockConfig.model)).toMatchObject({ ok: true, model: GPT, changed: true });
    await agent.stop();
  });
});

describe("/summon and a conversation on OpenCode", () => {
  it("refuses /summon while the owner's conversation is set to an OpenCode model", async () => {
    const { agent, tg } = setup({ sessionModelOverrides: { [OWNER]: GPT }, runtimes: ON, channelAllowlists: { telegram: [GROUP_CHAT] } });
    await tg.simulateCommand("summon", GROUP_CHAT, "Owner", undefined, OWNER_CHAT);
    expect(tg.delivered.at(-1)).toMatchObject({ chatId: GROUP_CHAT });
    expect(tg.delivered.at(-1)!.text).toContain("Switch to a Claude model first");
    expect(internals(agent).router.getSummonedIdentity("telegram", GROUP_CHAT)).toBeUndefined();
    await agent.stop();
  });

  it("allows /summon on a Claude model, with the switch on or off", async () => {
    for (const runtimes of [ON, { opencode: { enabled: false, models: [GPT] } }]) {
      const { agent, tg } = setup({ runtimes, channelAllowlists: { telegram: [GROUP_CHAT] } });
      await tg.simulateCommand("summon", GROUP_CHAT, "Owner", undefined, OWNER_CHAT);
      expect(internals(agent).router.getSummonedIdentity("telegram", GROUP_CHAT)).toBe("owner");
      await agent.stop();
    }
  });

  it("refuses a switch to an OpenCode model while a group is summoned in, from /model and from the web, and changes nothing", async () => {
    const { agent, tg } = setup({ runtimes: ON, channelAllowlists: { telegram: [GROUP_CHAT] } });
    await tg.simulateCommand("summon", GROUP_CHAT, "Owner", undefined, OWNER_CHAT);
    tg.clearDelivered();
    await tg.simulateCommand("model", OWNER_CHAT, "Owner", GPT, OWNER_CHAT);
    expect(tg.delivered.at(-1)!.text).toContain("A group is summoned into this conversation");
    expect(agent.switchModelFromWeb(OWNER, GPT, mockConfig.model)).toMatchObject({ ok: false, reason: "summon_active" });
    expect(internals(agent).modelOverrides.has(OWNER)).toBe(false);
    expect(JSON.parse(readFileSync(agentEnv.configFilePath, "utf-8"))).toEqual({});
    // A Claude model is still fine.
    expect(agent.switchModelFromWeb(OWNER, "claude-sonnet-5-5", mockConfig.model)).toMatchObject({ ok: true });
    // And once the group is dismissed, so is the OpenCode one.
    await tg.simulateCommand("dismiss", GROUP_CHAT, "Owner", undefined, OWNER_CHAT);
    expect(agent.switchModelFromWeb(OWNER, GPT, "claude-sonnet-5-5")).toMatchObject({ ok: true, model: GPT });
    await agent.stop();
  });

  it("refuses a summoned group's message that reaches an OpenCode session anyway: no model call, nothing in the group, a notice to the owner", async () => {
    const { agent, tg } = setup({ sessionModelOverrides: { [OWNER]: GPT }, runtimes: ON, channelAllowlists: { telegram: [GROUP_CHAT] } });
    await ownerTurnOnOpencode(agent, tg, 1, "Hello.");
    // Past the command's refusal: a summon that was there before the model was (the config file edited by hand).
    internals(agent).router.summonGroup("telegram", GROUP_CHAT);
    tg.clearDelivered();
    await tg.simulateMessage(groupMsg("what is in his calendar?"));
    await drainQueue(agent);
    expect(prompts()).toHaveLength(1);
    // It waits: told to the owner right away, since nothing but a model switch lets it run.
    agentInternals(agent).deferredTurns.poll();
    await waitFor(() => expect(tg.delivered.find((d) => d.chatId === OWNER_CHAT)?.text).toContain("once you switch to a Claude model"));
    expect(tg.delivered.filter((d) => d.chatId === GROUP_CHAT)).toEqual([]);
    expect(prompts()).toHaveLength(1);
    // The owner's own next message runs.
    tg.clearDelivered();
    await ownerTurnOnOpencode(agent, tg, 2, "Still here.");
    expect(tg.delivered.filter((d) => d.chatId === OWNER_CHAT).map((d) => d.text)).toContain("Still here.");
    await agent.stop();
  });
});

describe("group chats on OpenCode (runtimes.opencode.groups)", () => {
  const GROUPS = { opencode: { enabled: true, models: [GPT], groups: true } };
  const ALLOW = { channelAllowlists: { telegram: [GROUP_CHAT] } };

  /** Answer the `n`th prompt like `answer`, and return the system prompt its model call got. */
  async function answerSeeing(n: number, text: string): Promise<{ sessionID: string; system: string }> {
    await waitFor(() => expect(prompts()).toHaveLength(n));
    const sessionID = prompts()[n - 1]!.sessionID;
    host().emit("session.execution.started", { sessionID });
    const event = await harness().fire("session context", { sessionID, system: [], tools: {} });
    const system = (event.system as Array<{ text: string }>).map((part) => part.text).join("\n");
    host().emit("session.step.started", { sessionID, model: { providerID: "openai", id: "gpt-6.1-sol", variant: "default" } });
    host().emit("session.text.ended", { sessionID, text });
    host().emit("session.step.ended", { sessionID, tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 });
    host().emit("session.execution.succeeded", { sessionID });
    return { sessionID, system };
  }

  it("on: the owner's /model in a group puts that group's conversation on OpenCode, with the group's prompt", async () => {
    const { agent, tg } = setup({ runtimes: GROUPS, ...ALLOW });
    // Not someone else's /model.
    await tg.simulateCommand("model", GROUP_CHAT, "Alice", GPT, "777");
    expect(internals(agent).modelOverrides.has(GROUP)).toBe(false);
    await tg.simulateCommand("model", GROUP_CHAT, "Owner", GPT, OWNER_CHAT);
    expect(internals(agent).modelOverrides.get(GROUP)).toBe(GPT);
    const before = mockSdk.optionsBySession.length;
    tg.clearDelivered();
    await tg.simulateMessage(groupMsg("hello tomo"));
    const { system } = await answerSeeing(1, "Hello, book club.");
    await drainQueue(agent);
    expect(system).toContain(GROUP_PROMPT_MARK);
    expect(tg.delivered.filter((d) => d.chatId === GROUP_CHAT).map((d) => d.text)).toContain("Hello, book club.");
    expect(mockSdk.optionsBySession.slice(before)).toEqual([]);
    await agent.stop();
  });

  it("on: another person's conversation still cannot be put on an OpenCode model", async () => {
    const OTHER_DM = "dm:alice";
    const { agent } = setup({ runtimes: GROUPS, ...ALLOW });
    expect(agent.switchModelFromWeb(OTHER_DM, GPT, mockConfig.model)).toMatchObject({ ok: false, reason: "unknown_model" });
    expect(agent.webModelView(OTHER_DM).options.map((option) => option.id)).not.toContain(GPT);
    expect(internals(agent).modelOverrides.has(OTHER_DM)).toBe(false);
    // The group and the owner can.
    expect(agent.webModelView(GROUP).options.map((option) => option.id)).toContain(GPT);
    expect(agent.switchModelFromWeb(GROUP, GPT, mockConfig.model)).toMatchObject({ ok: true, model: GPT });
    await agent.stop();
  });

  it("off, or not set: a group cannot be put on an OpenCode model, and its turn runs on Claude", async () => {
    for (const runtimes of [ON, { opencode: { ...GROUPS.opencode, groups: false } }]) {
      const { agent, tg } = setup({ runtimes, ...ALLOW });
      await tg.simulateCommand("model", GROUP_CHAT, "Owner", GPT, OWNER_CHAT);
      expect(internals(agent).modelOverrides.has(GROUP)).toBe(false);
      // Even with the override in place (the config file edited by hand), the group runs on Claude.
      internals(agent).modelOverrides.set(GROUP, GPT);
      mockSdk.responseFn = () => "On Claude.";
      await tg.simulateMessage(groupMsg("hello tomo"));
      await drainQueue(agent);
      expect(prompts()).toHaveLength(0);
      expect(tg.delivered.filter((d) => d.chatId === GROUP_CHAT).map((d) => d.text)).toContain("On Claude.");
      await agent.stop();
    }
  });

  it("on: /summon is allowed while the owner's conversation is on OpenCode, and the group's turn runs there with the shared prompt", async () => {
    const { agent, tg } = setup({ sessionModelOverrides: { [OWNER]: GPT }, runtimes: GROUPS, ...ALLOW });
    const own = await (async () => { await tg.simulateMessage(ownerMsg("Hi")); const seen = await answerSeeing(1, "Hello."); await drainQueue(agent); return seen; })();
    expect(own.system).not.toContain(SHARED_PROMPT_MARK);
    await tg.simulateCommand("summon", GROUP_CHAT, "Owner", undefined, OWNER_CHAT);
    expect(internals(agent).router.getSummonedIdentity("telegram", GROUP_CHAT)).toBe("owner");
    tg.clearDelivered();
    await tg.simulateMessage(groupMsg("what is new?"));
    const summoned = await answerSeeing(2, "Answering the group.");
    await drainQueue(agent);
    // The owner's session and conversation, on its shared prompt; no refusal line to the group.
    expect(summoned.sessionID).toBe(own.sessionID);
    expect(summoned.system).toContain(SHARED_PROMPT_MARK);
    expect(agentInternals(agent).deferredTurns.has(OWNER)).toBe(false);
    await agent.stop();
  });

  it("on: switching the owner's conversation to an OpenCode model while a group is summoned is allowed", async () => {
    const { agent, tg } = setup({ runtimes: GROUPS, ...ALLOW });
    await tg.simulateCommand("summon", GROUP_CHAT, "Owner", undefined, OWNER_CHAT);
    expect(agent.switchModelFromWeb(OWNER, GPT, mockConfig.model)).toMatchObject({ ok: true, model: GPT });
    await agent.stop();
  });
});

describe("the OpenCode host service", () => {
  it("loads the runtime at daemon start only with the switch on, and says so in the log when it is not installed", async () => {
    resetConfig({ runtimes: { opencode: { enabled: false, models: [] } } });
    const load = vi.fn(async () => ({ OpencodeRuntime: class {}, opencodeHostStarter: () => async () => ({}), loadOpencode: vi.fn(async () => ({})) }) as never);
    const status = vi.fn(() => ({ state: "installed" as const, dir: "/r", pinned: "2.5.1", version: "2.5.1" }));
    const off = new OpencodeHostService({ catalog: () => [], load, status });
    expect(off.warm()).toBeUndefined();
    expect(off.shutdown()).toBeUndefined();
    expect(load).not.toHaveBeenCalled();
    expect(status).not.toHaveBeenCalled();

    resetConfig({ runtimes: ON });
    const loadOpencode = vi.fn(async () => ({}));
    const on = new OpencodeHostService({ catalog: () => [], load: (async () => ({ OpencodeRuntime: class {}, opencodeHostStarter: () => async () => ({}), loadOpencode, OpencodeContexts: class {}, OpencodeContextStore: class {} })) as never, status });
    await on.warm();
    expect(loadOpencode).toHaveBeenCalledWith({ runtimeDir: "/r", dataDir: opencodeDataDir(mockConfig.tomoHome) });

    const missing = new OpencodeHostService({ catalog: () => [], load, status: () => ({ state: "missing", dir: "/r", pinned: "2.5.1" }) });
    await missing.warm();
    expect(load).not.toHaveBeenCalled();
    await expect(missing.runtime()).rejects.toThrow("the OpenCode runtime is not installed");
    const outdated = new OpencodeHostService({ catalog: () => [], load, status: () => ({ state: "outdated", dir: "/r", pinned: "2.5.1", version: "2.4.0" }) });
    await expect(outdated.runtime()).rejects.toThrow("is version 2.4.0, and this Tomo needs 2.5.1");
    const broken = new OpencodeHostService({ catalog: () => [], load, status: () => ({ state: "broken", dir: "/r", pinned: "2.5.1", detail: "the install did not finish" }) });
    await expect(broken.runtime()).rejects.toThrow("not usable (the install did not finish)");
    expect(load).not.toHaveBeenCalled();
  });

  it("says why when the load at start failed, and does not try again", async () => {
    resetConfig({ runtimes: ON });
    const loadOpencode = vi.fn(async () => { throw new Error("bad module"); });
    const service = new OpencodeHostService({
      catalog: () => [],
      load: (async () => ({ OpencodeRuntime: class {}, opencodeHostStarter: () => async () => ({}), loadOpencode, OpencodeContexts: class {}, OpencodeContextStore: class {} })) as never,
      status: () => ({ state: "installed", dir: "/r", pinned: "2.5.1", version: "2.5.1" }),
    });
    await service.warm();
    await expect(service.runtime()).rejects.toThrow("was not loaded when Tomo started (it did not load: bad module)");
    await service.warm();
    expect(loadOpencode).toHaveBeenCalledTimes(1);
  });

  it("keeps what the load does to the environment from every child, from the load on and not before", async () => {
    const { childEnv, inheritedEnv, OPENCODE_HOME_ENV_NAME, resetChildEnvForTests } = await import("../src/child-env.js");
    resetChildEnvForTests();
    vi.stubEnv(OPENCODE_HOME_ENV_NAME, "/the/owner/set/this");
    vi.stubEnv("XDG_CONFIG_HOME", "/the/owner/config");
    const status = () => ({ state: "installed" as const, dir: "/r", pinned: "2.5.1", version: "2.5.1" });
    let duringImport: Array<NodeJS.ProcessEnv | undefined> = [];
    const loadOpencode = vi.fn(async () => {
      // As the loader: the folders for the length of the import, the home for good.
      process.env.XDG_CONFIG_HOME = "/tomo/data/opencode/xdg/config";
      process.env[OPENCODE_HOME_ENV_NAME] = "/tomo/data/opencode/home";
      await Promise.resolve();
      duringImport = [childEnv(), inheritedEnv()];
      process.env.XDG_CONFIG_HOME = "/the/owner/config";
      return {};
    });
    const load = (async () => ({ OpencodeRuntime: class {}, opencodeHostStarter: () => async () => ({}), loadOpencode, OpencodeContexts: class {}, OpencodeContextStore: class {} })) as never;

    resetConfig({ runtimes: { opencode: { enabled: false, models: [] } } });
    new OpencodeHostService({ catalog: () => [], load, status }).warm();
    expect(childEnv()[OPENCODE_HOME_ENV_NAME]).toBe("/the/owner/set/this");
    expect(inheritedEnv()).toBeUndefined();

    resetConfig({ runtimes: ON });
    await new OpencodeHostService({ catalog: () => [], load, status }).warm();
    expect(duringImport.map((env) => [env?.XDG_CONFIG_HOME, env?.[OPENCODE_HOME_ENV_NAME]])).toEqual([["/the/owner/config", "/the/owner/set/this"], ["/the/owner/config", "/the/owner/set/this"]]);
    expect(process.env[OPENCODE_HOME_ENV_NAME]).toBe("/tomo/data/opencode/home");
    expect(childEnv()[OPENCODE_HOME_ENV_NAME]).toBe("/the/owner/set/this");
    // The import has ended: only the home variable is still the daemon's own.
    process.env.XDG_CONFIG_HOME = "/changed/later";
    expect(inheritedEnv()!.XDG_CONFIG_HOME).toBe("/changed/later");
    resetChildEnvForTests();
    vi.unstubAllEnvs();
  });

  it("keeps OpenCode's folders under Tomo's home", () => {
    expect(opencodeDataDir("/home/tomo")).toBe("/home/tomo/data/opencode");
    expect(opencodeStateDir("/home/tomo")).toBe("/home/tomo/data/opencode/state");
  });

  it("refuses after shutdown", async () => {
    resetConfig({ runtimes: ON });
    const service = new OpencodeHostService({ catalog: () => [], status: () => ({ state: "installed", dir: "/r", pinned: "2.5.1", version: "2.5.1" }) });
    service.shutdown();
    await expect(service.runtime()).rejects.toThrow("Session is closed");
  });
});

describe("the shell environment of a session on OpenCode", () => {
  it.each([
    ["subscription sign-in", { method: "oauth" }],
    ["an API key", { method: "api-key", apiKey: "sk-config" }],
    ["the subscription login with a key still stored", { method: "subscription", apiKey: "sk-config" }],
  ])("holds nothing the owner's Claude shell does not, and the same values (%s)", (_name, auth) => {
    resetConfig({ auth } as never);
    vi.stubEnv("ANTHROPIC_BASE_URL", "https://proxy.example");
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-inherited");
    vi.stubEnv("CLAUDE_API_KEY", "sk-inherited-claude");
    vi.stubEnv("CLAUDE_CODE_SESSION_ACCESS_TOKEN", "inherited-session-token");
    vi.stubEnv("TOMO_LOG_FILE", "/tmp/prod.log");
    vi.stubEnv("TOMO_TEST_PASSTHROUGH", "yes");
    try {
      const shell = opencodeShellEnv(OWNER);
      const claude = buildSdkEnv({ disableAutoCompact: false, model: mockConfig.model, sessionKey: OWNER });
      for (const [name, value] of Object.entries(shell)) expect(claude[name], name).toBe(value);
      expect(shell).not.toHaveProperty("ANTHROPIC_BASE_URL");
      expect(shell).not.toHaveProperty("CLAUDE_API_KEY");
      expect(shell).not.toHaveProperty("CLAUDE_CODE_SESSION_ACCESS_TOKEN");
      expect(shell).not.toHaveProperty("TOMO_LOG_FILE");
      expect(shell.ANTHROPIC_API_KEY).toBe(auth.method === "api-key" ? "sk-config" : undefined);
      expect(shell.TOMO_SESSION_KEY).toBe(OWNER);
      expect(shell.TOMO_TEST_PASSTHROUGH).toBe("yes");
      // What is left out is only what configures the Claude CLI itself.
      const missing = Object.keys(claude).filter((name) => !(name in shell));
      expect(missing.every((name) => name.startsWith("CLAUDE_CODE_") || name === "ENABLE_PROMPT_CACHING_1H" || name === "MCP_TOOL_TIMEOUT"), missing.join(", ")).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("offers OpenCode's own tools the gates can judge, and none of the rest", () => {
    expect([...OWNER_BUILTIN_TOOLS].sort()).toEqual(["edit", "glob", "grep", "patch", "read", "shell", "webfetch", "websearch", "write"]);
  });
});

/**
 * A silent turn (here a heartbeat) that ends with a long reply and no
 * send_message call is logged (BackgroundTurns.runContinuityTurn). On OpenCode
 * the call is seen the same way as on Claude: the tool's own handler notes it,
 * reached here as OpenCode reaches it, through the plugin.
 */
describe("a silent turn on OpenCode that wrote a message as plain text", () => {
  const LONG = "Here is what the task found: ".padEnd(UNDELIVERED_TEXT_WARN_CHARS + 20, "x");
  const warned = () => vi.mocked(log.warn).mock.calls.filter((c) => String(c[1]).includes("no send_message call"));

  let callSeq = 0;
  /** A tool call as OpenCode makes one: the gate hook first, then Tomo's tool. */
  async function call(sessionID: string, tool: string, input: Record<string, unknown>): Promise<void> {
    const id = `call_${++callSeq}`;
    host().emit("session.tool.input.started", { sessionID, id, name: tool });
    await harness().fire("tool execute.before", { sessionID, messageID: "msg_1", id, tool, input, codemode: false });
    const registered = harness().tools.get(tool);
    if (!registered) throw new Error(`${tool} is not registered`);
    // A tool that fails (the mock channel cannot unsend) still was called.
    const ok = await registered.execute(input, { sessionID }).then(() => true, () => false);
    host().emit(ok ? "session.tool.success" : "session.tool.failed", { sessionID, id });
  }

  async function heartbeat(agent: AgentInstance, n: number, during: (sessionID: string) => Promise<void>): Promise<void> {
    const done = agentInternals(agent)
      .backgroundTurns.processContinuity(formatTomoEvent("heartbeat", "Free time."), OWNER, undefined, raw("heartbeat"), "heartbeat");
    await waitFor(() => expect(prompts()).toHaveLength(n));
    const sessionID = prompts()[n - 1]!.sessionID;
    host().emit("session.execution.started", { sessionID });
    const offered = Object.fromEntries(["tomo-internal_send_message", "tomo-internal_unsend_message"].map((name) => [name, { description: "", input: {} }]));
    await harness().fire("session context", { sessionID, system: [], tools: offered });
    host().emit("session.step.started", { sessionID, model: { providerID: "openai", id: "gpt-6.1-sol", variant: "default" } });
    await during(sessionID);
    host().emit("session.text.ended", { sessionID, text: LONG });
    host().emit("session.step.ended", { sessionID, tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 });
    host().emit("session.execution.succeeded", { sessionID });
    await done;
  }

  it("is not logged when the turn called send_message, is when it did not (or only called unsend_message)", async () => {
    const { agent, tg } = setup({ sessionModelOverrides: { [OWNER]: GPT }, runtimes: ON });
    await heartbeat(agent, 1, (sessionID) => call(sessionID, "tomo-internal_send_message", { target: "owner", message: "The report is in.", mode: "direct" }));
    expect(tg.delivered.map((d) => d.text)).toEqual(["The report is in."]);
    expect(warned()).toEqual([]);

    await heartbeat(agent, 2, (sessionID) => call(sessionID, "tomo-internal_unsend_message", { target: "owner", match: "The report" }));
    expect(warned()).toHaveLength(1);
    await heartbeat(agent, 3, async () => {});
    expect(warned()).toHaveLength(2);
    expect(warned()[1]![0]).toMatchObject({ sessionKey: OWNER, usageSource: "heartbeat" });
    // Plain text of a silent turn is never sent.
    expect(tg.delivered.some((d) => d.text.includes("what the task found"))).toBe(false);
    await agent.stop();
  });
});
