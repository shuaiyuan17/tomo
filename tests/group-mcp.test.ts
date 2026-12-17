import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// ---------------------------------------------------------------------------
// Which MCP servers a group may use (`mcpServers` of its policy), through the
// Agent: each kind of turn, on the call itself and in what its session is
// given. The real CLI: tests/e2e/group-mcp.e2e.ts.
// ---------------------------------------------------------------------------

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, drainQueue, installAgentTestHooks, makeMsg, mockConfig, mockSdk, ownerIdentity, resetConfig, waitFor } from "./helpers/agent-harness.js";
import { agentEnv } from "./helpers/agent-mocks.js";
import type { TurnAudienceRegistry } from "../src/agent/audience.js";
import { mcpDenial, mcpToolServerName } from "../src/agent/mcp-access.js";
import { claudeToolCall } from "../src/agent/claude-tool-call.js";
import { groupMcpNotice, groupMcpNoticePath } from "../src/agent/group-mcp-notice.js";
import { TOMO_INTERNAL_MCP_NAME } from "../src/mcp/internal-server.js";
import { mcpConnectionStatusPath, writeMcpConnectionStatus } from "../src/mcp/connection-status-file.js";
import { BUILT_IN_MCP_SERVER, type GroupPolicyEntry } from "../src/permissions/policy-config.js";
import { composeGates, type NamedGate } from "../src/runtime/tool-gate.js";

installAgentTestHooks();

const DM = "dm:alex";
const OWNER_CHAT = "12345";
const GROUP_CHAT = "-100271";
const GROUP = `telegram:${GROUP_CHAT}`;
const OTHER = "telegram:-100272";
const THIRD = "telegram:-100273";
const SERVERS = ["weather", "mail", "screen"];

type AgentInstance = InstanceType<typeof Agent>;
type Hook = (input: unknown, id: string | undefined, ctx: { signal: AbortSignal }) => Promise<{ hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } } | undefined>;
interface SessionOptions {
  mcpServers: Record<string, unknown>;
  strictMcpConfig?: boolean;
  plugins?: Array<{ skipMcpDiscovery?: boolean }>;
  settings: { disableClaudeAiConnectors?: boolean };
  hooks: { PreToolUse: Array<{ hooks: Hook[] }>; SubagentStart: Array<{ hooks: Hook[] }> };
}

const started = new Set<AgentInstance>();
afterEach(async () => {
  for (const agent of started) await agent.stop();
  started.clear();
});

const registry = (agent: AgentInstance) => (agent as unknown as { turnAudiences: TurnAudienceRegistry }).turnAudiences;
const optionsOf = (key: string) => mockSdk.optionsBySession.filter((o) => o.sessionKey === key).at(-1)!.options as unknown as SessionOptions;
const save = (value: unknown) => writeFileSync(agentEnv.configFilePath, JSON.stringify(value));
const inGroup = (tg: MockChannel) => tg.simulateMessage(makeMsg({ chatId: GROUP_CHAT, isGroup: true, isMentioned: true, senderName: "Member", text: "hello" }));

/** Nothing on disk is like an install before this setting; `told` leaves it as one after. */
async function boot(policies: Record<string, GroupPolicyEntry> = {}, over: Record<string, unknown> = {}, servers: string[] = SERVERS) {
  resetConfig({
    identities: [ownerIdentity("alex", { telegram: OWNER_CHAT })],
    groupPolicies: structuredClone(policies), groupSandbox: { groups: {} }, groupShellAllowlist: [], groupFullAccess: [], agentProfiles: {},
    mcpServers: Object.fromEntries(servers.map((name) => [name, { server: { type: "stdio", command: `${name}-mcp` } }])),
    ...over,
  } as never);
  save({ groupPolicies: policies, ...over });
  const agent = new Agent();
  started.add(agent);
  const tg = new MockChannel("telegram");
  tg.sendIds = true;
  agent.addChannel(tg);
  mockSdk.responseFn = () => "ok";
  await tg.simulateMessage(makeMsg({ chatId: OWNER_CHAT, text: "hello" }));
  await inGroup(tg);
  await drainQueue(agent);
  tg.sent.length = 0;
  return { agent, tg };
}

async function refusal(key: string, tool_name: string, tool_input: unknown = {}, more: Record<string, unknown> = {}): Promise<string | undefined> {
  for (const entry of optionsOf(key).hooks.PreToolUse) {
    for (const hook of entry.hooks) {
      const out = (await hook({ hook_event_name: "PreToolUse", tool_name, tool_input, ...more }, "t1", { signal: new AbortController().signal }))?.hookSpecificOutput;
      if (out?.permissionDecision === "deny") return out.permissionDecisionReason;
    }
  }
  return undefined;
}

/** The servers a tool of which may run on the turn in flight on `key`. */
async function usable(key: string, more: Record<string, unknown> = {}): Promise<string[]> {
  const out: string[] = [];
  for (const name of [...SERVERS, "claude_ai_Gmail", "plugin_garden_notes"]) {
    const tool = await refusal(key, `mcp__${name}__do`, {}, more);
    const resource = await refusal(key, "ReadMcpResourceTool", { server: name, uri: "x://y" }, more);
    expect(resource === undefined, `${name}: its resources as its tools`).toBe(tool === undefined);
    if (tool === undefined) out.push(name);
  }
  // Tomo's own tools are no server of the owner's.
  expect(await refusal(key, `mcp__${TOMO_INTERNAL_MCP_NAME}__list_sessions`, {}, more)).toBeUndefined();
  return out;
}

async function during<T>(agent: AgentInstance, key: string, audiences: string[], look: () => Promise<T>): Promise<T> {
  const ids = audiences.map((a) => registry(agent).begin(key, [a]));
  try { return await look(); } finally { for (const id of ids) registry(agent).end(key, id); }
}

const ALL = [...SERVERS, "claude_ai_Gmail", "plugin_garden_notes"];

describe("the call itself", () => {
  it.each<[string, Record<string, GroupPolicyEntry>, Record<string, unknown>, string[]]>([
    ["no policy", {}, {}, []],
    ["a policy that does not say", { [GROUP]: { shell: "off" } }, {}, []],
    ["an empty list", { [GROUP]: { mcpServers: [] } }, {}, []],
    ["one server", { [GROUP]: { mcpServers: ["weather"] } }, {}, ["weather"]],
    ["a connector and a plugin's, by the name a session shows", { [GROUP]: { mcpServers: ["claude.ai Gmail", "plugin:garden:notes"] } }, {}, ["claude_ai_Gmail", "plugin_garden_notes"]],
    ["groupSandbox with directories", {}, { groupSandbox: { groups: { [GROUP]: { extraRead: ["/r"], extraWrite: [], unsandboxed: false } } } }, []],
    ["preset unsandboxed", { [GROUP]: { preset: "unsandboxed" } }, {}, ALL],
    ["groupSandbox unsandboxed", {}, { groupSandbox: { groups: { [GROUP]: { extraRead: [], extraWrite: [], unsandboxed: true } } } }, ALL],
    ["groupShellAllowlist", {}, { groupShellAllowlist: [GROUP] }, ALL],
    ["groupFullAccess", {}, { groupFullAccess: [GROUP] }, ALL],
  ])("%s", async (_name, policies, over, expected) => {
    const { agent } = await boot(policies, over);
    expect(await during(agent, GROUP, [GROUP], () => usable(GROUP)), "own chat").toEqual(expected);
    expect(await during(agent, GROUP, [], () => usable(GROUP)), "a job").toEqual(expected);
    expect(await during(agent, DM, [GROUP], () => usable(DM)), "summoned").toEqual(expected);
    expect(await during(agent, GROUP, [GROUP], () => usable(GROUP, { agent_id: "a1", agent_type: "general-purpose" })), "a subagent").toEqual(expected);
    const launched = async () => {
      expect(await refusal(DM, "Agent", { prompt: "x" }, { tool_use_id: "toolu_a2" })).toBeUndefined();
      for (const entry of optionsOf(DM).hooks.SubagentStart) for (const hook of entry.hooks) await hook({ hook_event_name: "SubagentStart", agent_id: "a2" }, undefined, { signal: new AbortController().signal });
      return usable(DM, { agent_id: "a2", agent_type: "general-purpose" });
    };
    expect(await during(agent, DM, [GROUP], launched), "a subagent, summoned").toEqual(expected);
    expect(await during(agent, DM, ["dm"], () => usable(DM)), "the owner's own turn").toEqual(ALL);
  });

  it("a turn several groups have a part in: what every one of them has", async () => {
    const { agent } = await boot({ [GROUP]: { mcpServers: ["weather", "mail"] }, [OTHER]: { mcpServers: ["screen", "mail"] } });
    for (const key of [DM, GROUP]) {
      expect(await during(agent, key, [GROUP, OTHER], () => usable(key)), key).toEqual(["mail"]);
      expect(await during(agent, key, [GROUP, THIRD], () => usable(key)), key).toEqual([]);
    }
    // The owner's message in the same batch adds nothing to the group's.
    expect(await during(agent, DM, [GROUP, "dm"], () => usable(DM))).toEqual(["weather", "mail"]);
  });

  it("neither does a trusted group's chat lend its servers to the group that steers it, named in a policy or not", async () => {
    const older = { groupSandbox: { groups: { [GROUP]: { extraRead: [], extraWrite: [], unsandboxed: true } } } };
    const { agent } = await boot({}, older);
    expect(await during(agent, GROUP, [OTHER], () => usable(GROUP))).toEqual([]);
    expect(await during(agent, DM, [GROUP, OTHER], () => usable(DM))).toEqual([]);
  });

  it("a task has no more than its group, and one whose group cannot be told has nothing", async () => {
    const { agent } = await boot({ [GROUP]: { mcpServers: ["weather"] } });
    await agent.start();
    mockSdk.responseFn = () => new Promise(() => {});
    for (const [id, parent] of [["s1", GROUP], ["s2", OTHER]] as const) {
      expect(agent.subsessions!.spawn(parent, { title: "Look", brief: "Look it up." }).ok).toBe(true);
      await waitFor(() => expect(mockSdk.optionsBySession.some((o) => o.sessionKey === `task:${id}`)).toBe(true));
      expect(Object.keys(optionsOf(`task:${id}`).mcpServers)).toEqual([TOMO_INTERNAL_MCP_NAME]);
    }
    expect([await usable("task:s1"), await usable("task:s2")]).toEqual([["weather"], []]);
    expect(agent.barredGroupAccess("task:s99", "task:s99").mcpServers).toEqual([]);
  });

  it("the refusal names the server and the setting, and what lists every server's resources has to name one", async () => {
    const { agent } = await boot({ [GROUP]: { mcpServers: ["weather"] } });
    await during(agent, GROUP, [GROUP], async () => {
      const said = await refusal(GROUP, "mcp__mail__read");
      expect(said).toContain('"mail"');
      expect(said).toContain("`mcpServers`");
      for (const input of [{}, { server: "" }, { server: 5 }, null]) expect(await refusal(GROUP, "ListMcpResourcesTool", input), JSON.stringify(input)).toContain("`server`");
      expect(await refusal(GROUP, "ListMcpResourcesTool", { server: "weather" })).toBeUndefined();
      expect(await refusal(GROUP, "ReadMcpResourceDirTool", { server: "mail", uri: "x" })).toBeDefined();
      // One the CLI may grow.
      expect(await refusal(GROUP, "SubscribeMcpResourceTool", { uri: "x" })).toBeDefined();
      expect(await refusal(GROUP, "WaitForMcpServers")).toBeUndefined();
    });
  });

  it("a message to a chat is still judged by what it attaches", async () => {
    const { agent } = await boot();
    const message = "MEDIA:/tmp/tomo-mock/workspace/memory/private/x.md";
    expect(await during(agent, GROUP, [GROUP], () => refusal(GROUP, `mcp__${TOMO_INTERNAL_MCP_NAME}__send_message`, { message }))).toBeDefined();
  });

  it("an edit counts from the next call", async () => {
    const { agent } = await boot({ [GROUP]: { mcpServers: ["weather"] } });
    const now = () => during(agent, DM, [GROUP], () => usable(DM));
    expect(await now()).toEqual(["weather"]);
    save({ groupPolicies: { [GROUP]: { mcpServers: ["screen"] } } });
    expect(await now()).toEqual(["screen"]);
    save({});
    expect(await now()).toEqual([]);
  });

  it("on OpenCode too: Tomo's own tools pass, another server's do not", async () => {
    const { agent } = await boot();
    let gates: readonly NamedGate[] | undefined;
    const manager = (agent as unknown as { liveSessionManager: {
      deps: { opencode: { runtime(key: string): Promise<unknown> } };
      createOpencodeSession(key: string, generation: number, model: { providerID: string; modelID: string }): Promise<unknown>;
    } }).liveSessionManager;
    manager.deps.opencode.runtime = async () => ({ prepare: async (r: { gates(): readonly NamedGate[] }) => { gates = r.gates(); throw new Error("no host here"); } });
    await expect(manager.createOpencodeSession(GROUP, 0, { providerID: "openai", modelID: "gpt-test" })).rejects.toThrow("no host here");
    const gate = composeGates(gates!);
    const verdict = async (server: string) => (await gate({ name: `x_${server}`, input: {}, background: false, kind: "mcp", server, tool: "list_sessions" })).allow;
    expect([await verdict(TOMO_INTERNAL_MCP_NAME), await verdict("mail")]).toEqual([true, false]);
  });
});

describe("names", () => {
  const denied = (tool: string, allowed: string[], configured: string[]) => mcpDenial(claudeToolCall(tool, {}), allowed, configured) !== null;

  it("as the CLI writes them into a tool's name", () => {
    expect(["we.ather", "a__b", "plugin:my.plug:pl.srv", "claude.ai Google Drive", "claude.ai  Docs!"].map(mcpToolServerName))
      .toEqual(["we_ather", "a__b", "plugin_my_plug_pl_srv", "claude_ai_Google_Drive", "claude_ai_Docs"]);
  });

  it("a server whose name begins like an open one, or is written alike, is not let in by it", () => {
    expect(denied("mcp__a__b__read", ["a"], ["a", "a__b"])).toBe(true);
    expect(denied("mcp__a__b__read", ["a", "a__b"], ["a", "a__b"])).toBe(false);
    expect(denied("mcp__a__read", ["a"], ["a", "a__b"])).toBe(false);
    expect(denied("mcp__a_b__read", ["a_b"], ["a.b", "a_b"])).toBe(true);
    expect(denied("mcp__a_b__read", ["a.b"], ["a.b"])).toBe(false);
    expect(denied("mcp__ab__read", ["a"], ["a", "ab"])).toBe(true);
  });

  it("nor is one that begins like Tomo's own", () => {
    expect(denied("mcp__tomo-internal__x__read", [], ["tomo-internal__x"])).toBe(true);
    expect(denied("mcp__tomo-internal__x__read", [], [])).toBe(false);
    expect(denied("mcp__tomo-internal2__read", [], [])).toBe(true);
  });

  it("one only the workspace's `.mcp.json` has counts as well", async () => {
    const path = join(mockConfig.workspaceDir, ".mcp.json");
    const { agent } = await boot({ [GROUP]: { mcpServers: ["mail"] } });
    const run = (tool: string) => during(agent, DM, [GROUP], async () => await refusal(DM, tool) === undefined);
    expect(await run("mcp__mail__work__read")).toBe(true); // a tool named work__read
    mkdirSync(mockConfig.workspaceDir, { recursive: true });
    writeFileSync(path, JSON.stringify({ mcpServers: { mail__work: { command: "true" } } }));
    try {
      expect([await run("mcp__mail__work__read"), await run("mcp__mail__read")]).toEqual([false, true]);
    } finally { rmSync(path); }
  });

  it("the check's copy of Tomo's own name is the original", () => expect(BUILT_IN_MCP_SERVER).toBe(TOMO_INTERNAL_MCP_NAME));
});

describe("what a group's own session is given", () => {
  let plugin: string;
  beforeEach(() => {
    plugin = mkdtempSync(join(tmpdir(), "tomo-group-mcp-plugin-"));
    writeFileSync(join(plugin, ".mcp.json"), JSON.stringify({ mcpServers: { notes: { command: "true" } } }));
  });
  afterEach(() => rmSync(plugin, { recursive: true, force: true }));

  const given = (key: string) => {
    const o = optionsOf(key);
    return { servers: Object.keys(o.mcpServers).filter((n) => n !== TOMO_INTERNAL_MCP_NAME), found: o.strictMcpConfig !== true && o.plugins?.[0]?.skipMcpDiscovery !== true, connectors: o.settings.disableClaudeAiConnectors !== true };
  };

  it.each<[string, Record<string, GroupPolicyEntry>, Record<string, unknown>, ReturnType<typeof given>]>([
    ["no policy: nothing", {}, {}, { servers: [], found: false, connectors: false }],
    ["what it lists", { [GROUP]: { mcpServers: ["weather"] } }, {}, { servers: ["weather"], found: false, connectors: false }],
    ["a plugin's server: found by the CLI, with the others it finds", { [GROUP]: { mcpServers: ["plugin:garden:notes"] } }, {}, { servers: [], found: true, connectors: false }],
    ["a name nothing has, or a connector's: nothing is let in for it", { [GROUP]: { mcpServers: ["wether", "claude.ai Gmail"] } }, {}, { servers: [], found: false, connectors: false }],
    ["unsandboxed: all, as before", {}, { groupShellAllowlist: [GROUP] }, { servers: SERVERS, found: true, connectors: false }],
    ["the owner's equal", {}, { groupFullAccess: [GROUP] }, { servers: SERVERS, found: true, connectors: true }],
  ])("%s", async (_name, policies, over, expected) => {
    await boot(policies, { ...over, plugins: [{ ref: plugin, path: plugin }] });
    expect(given(GROUP)).toEqual(expected);
    expect(given(DM)).toEqual({ servers: SERVERS, found: true, connectors: true });
  });

  it("is changed before its next turn when the owner opens or closes one, and left alone otherwise", async () => {
    const { agent, tg } = await boot({ [GROUP]: { mcpServers: ["weather"] } });
    const turn = async () => { await inGroup(tg); await drainQueue(agent); return mockSdk.mcpServerSets.map((s) => Object.keys(s)); };
    expect(await turn()).toEqual([]);
    save({ groupPolicies: { [GROUP]: { mcpServers: ["weather", "mail"] } } });
    expect(await turn()).toEqual([["weather", "mail", TOMO_INTERNAL_MCP_NAME]]);
    expect(await turn()).toHaveLength(1);
    save({});
    expect((await turn()).at(-1)).toEqual([TOMO_INTERNAL_MCP_NAME]);
    // The owner's session is never touched by it.
    await tg.simulateMessage(makeMsg({ chatId: OWNER_CHAT, text: "hello" }));
    await drainQueue(agent);
    expect(mockSdk.mcpServerSets).toHaveLength(2);
  });

  it("a server that has just signed in is not put into a group that does not have it", async () => {
    const { agent } = await boot({ [GROUP]: { mcpServers: ["weather"] } });
    const manager = (agent as unknown as { liveSessionManager: { hotMountExternalMcpServer(name: string, server: unknown): Promise<void> } }).liveSessionManager;
    await manager.hotMountExternalMcpServer("mail", { type: "http", url: "https://mail.example/mcp", headers: { a: "b" } });
    expect(mockSdk.mcpServerSets).toHaveLength(1); // the owner's
    await manager.hotMountExternalMcpServer("weather", { type: "http", url: "https://weather.example/mcp", headers: { a: "b" } });
    expect(mockSdk.mcpServerSets).toHaveLength(3);
  });
});

describe("telling the owner that groups lost their servers", () => {
  const marker = () => groupMcpNoticePath(mockConfig.tomoHome);
  beforeEach(() => rmSync(marker(), { force: true }));
  const notices = (tg: MockChannel) => tg.sent.filter((m) => m.text.includes("MCP servers are now set for each group"));

  it("once, in private, with the groups, the servers and how to open one", async () => {
    const { agent, tg } = await boot();
    mkdirSync(dirname(mcpConnectionStatusPath(mockConfig.tomoHome)), { recursive: true });
    writeMcpConnectionStatus(mcpConnectionStatusPath(mockConfig.tomoHome), { pid: 1, updatedAt: 1, servers: { gone: { state: "failed", since: 1, live: false }, "claude.ai Gmail": { state: "connected", since: 1, live: true }, [TOMO_INTERNAL_MCP_NAME]: { state: "connected", since: 1, live: true } } });
    await agent.start();
    await waitFor(() => expect(existsSync(marker())).toBe(true));
    expect(notices(tg)).toHaveLength(1);
    const [{ chatId, text }] = notices(tg);
    expect(chatId).toBe(OWNER_CHAT);
    expect(text).toContain(GROUP);
    expect(text).toContain("weather, mail, screen, claude.ai Gmail (only while");
    expect(text).not.toContain("gone");
    expect(text).not.toContain(TOMO_INTERNAL_MCP_NAME);
    expect(JSON.parse(text.slice(text.indexOf("{")))).toEqual({ groupPolicies: { [GROUP]: { mcpServers: ["weather"] } } });
    await agent.stop();
    const again = await boot();
    await again.agent.start();
    await drainQueue(again.agent);
    expect(notices(again.tg)).toEqual([]);
  });

  it("a group Tomo no longer answers in is not named", async () => {
    const { agent, tg } = await boot();
    mockConfig.channelAllowlists = { ...mockConfig.channelAllowlists, telegram: [OWNER_CHAT] };
    vi.spyOn((agent as unknown as { router: { isAllowed(channel: string, chat: string): boolean } }).router, "isAllowed").mockImplementation((_channel, chat) => chat === OWNER_CHAT);
    await agent.start();
    await waitFor(() => expect(existsSync(marker())).toBe(true));
    expect(notices(tg)).toEqual([]);
  });

  it("not delivered: again at the next start", async () => {
    const { agent } = await boot();
    vi.spyOn(agent, "notifyOwner").mockResolvedValue(false);
    await agent.start();
    await drainQueue(agent);
    expect(existsSync(marker())).toBe(false);
  });

  it("says nothing when no group lost any, now or later", () => {
    const groups = [{ key: GROUP, title: "Garden" }];
    const none = { groups: {} };
    expect(groupMcpNotice(groups, [TOMO_INTERNAL_MCP_NAME], {})).toBeNull();
    expect(groupMcpNotice([], SERVERS, {})).toBeNull();
    expect(groupMcpNotice(groups, SERVERS, { groupPolicies: { [GROUP]: { mcpServers: [] } } })).toBeNull();
    expect(groupMcpNotice(groups, SERVERS, { groupShellAllowlist: [GROUP], groupSandbox: none })).toBeNull();
    expect(groupMcpNotice(groups, SERVERS, { groupFullAccess: [GROUP] })).toBeNull();
    expect(groupMcpNotice(groups, SERVERS, {})).not.toContain("groupSandbox");
    // Named in both settings it would be refused: how to move it is said.
    expect(groupMcpNotice(groups, SERVERS, { groupSandbox: { groups: { [GROUP]: { extraRead: [], extraWrite: [], unsandboxed: false } } } })).toContain("groupSandbox");
  });
});
