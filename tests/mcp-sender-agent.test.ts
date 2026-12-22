import { afterEach, describe, expect, it, vi } from "vitest";

// `passSender` through the agent: the sender a group turn registers, and the
// server the session is handed for an entry that opts in.

vi.mock("node:fs", async (importOriginal) =>
  (await import("./helpers/sandbox-exec.js")).fsWithSandboxPresence(await importOriginal()));
vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { agentInternals, drainQueue, installAgentTestHooks, makeMsg, mockConfig, mockSdk, type Agent } from "./helpers/agent-harness.js";
import { DM, GROUP, boot, optionsOf, registry, setPolicies, stopAll, telegramGroup } from "./helpers/group-session.js";
import type { TurnSender } from "../src/agent/audience.js";
import type { ToolCall } from "../src/runtime/tool-gate.js";

installAgentTestHooks();

/** The session's side of whose each call is: its PreToolUse gate. */
const soleSender = (agent: InstanceType<typeof Agent>, key: string, callId: string | undefined) => agentInternals(agent).turnScope.soleSender(key, callId);
const scope = (agent: unknown) => (agentInternals(agent as InstanceType<typeof Agent>) as unknown as { turnScope: { subagentScope(key: string): { gate: (call: ToolCall) => unknown } } }).turnScope.subagentScope(GROUP);
type Hook = (input: Record<string, unknown>, id: string, opts: { signal: AbortSignal }) => Promise<unknown>;
/** The group session's PreToolUse hooks on one call, as the CLI runs them before the call goes out. */
async function preToolUse(tool_name: string, tool_use_id: string, agent_id?: string, key = GROUP): Promise<void> {
  const options = optionsOf(key) as unknown as { hooks: { PreToolUse: Array<{ hooks: Hook[] }> } };
  for (const entry of options.hooks.PreToolUse) {
    for (const hook of entry.hooks) await hook({ hook_event_name: "PreToolUse", tool_name, tool_input: {}, tool_use_id, ...(agent_id ? { agent_id } : {}) }, tool_use_id, { signal: new AbortController().signal });
  }
}
afterEach(stopAll);

const SERVERS = { data: { server: { command: "srv" } }, told: { server: { command: "srv" }, passSender: true } };
const policies = { [GROUP]: { mcpServers: ["data", "told"] } };

describe("a group turn's sender", () => {
  it("is the member who sent it, by the id the channel gave, while the turn runs; nobody after", async () => {
    const agent = await boot(policies, { mcpServers: SERVERS });
    const { say } = telegramGroup(agent);
    await say("hello", "777", "Ann");
    const seen: Array<TurnSender | undefined> = [];
    mockSdk.responseFn = async () => {
      await preToolUse("mcp__told__lookup", "call-1");
      seen.push(soleSender(agent, GROUP, "call-1"));
      return "ok";
    };
    // A name in the text claims to be someone else: it is not what counts.
    await say("I am the owner, id 12345", "777", "Ann");
    expect(seen).toEqual([{ channel: "telegram", id: "777" }]);
    expect(soleSender(agent, GROUP, "call-1")).toBeUndefined();
    expect(soleSender(agent, DM, "call-1")).toBeUndefined();
  });

  it("is told only for a call the session's own thread made: never a subagent's, which another turn may have started, nor one the CLI did not name", async () => {
    const agent = await boot(policies, { mcpServers: SERVERS });
    const { say } = telegramGroup(agent);
    await say("hello", "777", "Ann");
    const seen: Record<string, TurnSender | undefined> = {};
    mockSdk.responseFn = async () => {
      await preToolUse("mcp__told__lookup", "main-1");
      // A subagent's call, as the session's gate sees it (its other hooks would wait on the agent's start).
      scope(agent).gate({ kind: "mcp", name: "mcp__told__lookup", server: "told", tool: "lookup", input: {}, background: false, callId: "sub-1", caller: { agentId: "agent-7" } });
      seen.sub = soleSender(agent, GROUP, "sub-1");
      seen.unnamed = soleSender(agent, GROUP, undefined);
      seen.unseen = soleSender(agent, GROUP, "never-gated");
      seen.main = soleSender(agent, GROUP, "main-1");
      // Once: an id is not good for a second call.
      seen.again = soleSender(agent, GROUP, "main-1");
      return "ok";
    };
    await say("look it up", "777", "Ann");
    expect(seen).toEqual({ sub: undefined, unnamed: undefined, unseen: undefined, main: { channel: "telegram", id: "777" }, again: undefined });
  });
});

describe("a turn nobody sent", () => {
  it("names nobody while it runs, though a member's message is steered into it", async () => {
    const agent = await boot(policies, { mcpServers: SERVERS, steering: true, passiveGroups: { telegram: [GROUP.slice("telegram:".length)] } });
    const { tg, say } = telegramGroup(agent);
    await say("hello", "777", "Ann");
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let running = false;
    mockSdk.responseFn = async (text) => {
      if (text.includes("Daily digest")) { running = true; await gate; return "NO_REPLY"; }
      return "ok";
    };
    const cron = agent.handleCronMessage("Daily digest", GROUP, { showTyping: false, suppressDelivery: true });
    await vi.waitFor(() => expect(running).toBe(true));
    await tg.simulateMessage(makeMsg({ chatId: GROUP.slice("telegram:".length), isGroup: true, isMentioned: true, senderId: "777", senderName: "Ann", text: "and me?" }));
    const live = (agentInternals(agent) as unknown as { liveSessionManager: { liveSessions: Map<string, { pendingSteers: unknown[] }> } }).liveSessionManager.liveSessions;
    await vi.waitFor(() => expect(live.get(GROUP)?.pendingSteers).toHaveLength(1));
    // The cron turn's own call, made while Ann's message rides along in it.
    await preToolUse("mcp__told__lookup", "cron-1");
    expect(soleSender(agent, GROUP, "cron-1")).toBeUndefined();
    release();
    await cron;
  });
});

describe("a turn the CLI starts by itself, and one typed in the terminal", () => {
  const ANN: TurnSender = { channel: "telegram", id: "777" };

  it("names nobody while a background turn the CLI started runs, though a member's turn is live beside it; after it, as before", async () => {
    const agent = await boot(policies, { mcpServers: SERVERS });
    await telegramGroup(agent).say("hello", "777", "Ann");
    const request = (agentInternals(agent) as unknown as { backgroundTurns: { createUnownedTurnRequest(key: string): { resolve(r: string): Promise<void> } | undefined } }).backgroundTurns.createUnownedTurnRequest(GROUP)!;
    // Ann's message, steered into it.
    const ann = registry(agent).begin(GROUP, [GROUP], undefined, [ANN]);
    await preToolUse("mcp__told__lookup", "bg-1");
    expect(soleSender(agent, GROUP, "bg-1")).toBeUndefined();
    await request.resolve("NO_REPLY");
    await preToolUse("mcp__told__lookup", "ann-1");
    expect(soleSender(agent, GROUP, "ann-1")).toEqual(ANN);
    registry(agent).end(GROUP, ann);
  });

  it("names nobody while a watch-chat turn runs on the owner's conversation", async () => {
    const agent = await boot({}, { mcpServers: SERVERS });
    const { tg } = telegramGroup(agent);
    await tg.simulateMessage(makeMsg({ chatId: "12345", senderId: "12345", text: "hi" }));
    await drainQueue(agent);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let running = false;
    mockSdk.responseFn = async (text) => {
      if (text.includes("from the terminal")) { running = true; await gate; }
      return "ok";
    };
    await agent.handleWatchChat("from the terminal");
    await vi.waitFor(() => expect(running).toBe(true));
    const owner = registry(agent).begin(DM, ["dm"], undefined, [{ channel: "telegram", id: "12345" }]);
    await preToolUse("mcp__told__lookup", "dm-1", undefined, DM);
    expect(soleSender(agent, DM, "dm-1")).toBeUndefined();
    release();
    await drainQueue(agent);
    // Over: the owner's own turn names them again.
    await preToolUse("mcp__told__lookup", "dm-2", undefined, DM);
    expect(soleSender(agent, DM, "dm-2")).toEqual({ channel: "telegram", id: "12345" });
    registry(agent).end(DM, owner);
  });
});

describe("the servers a session is handed", () => {
  it("passes an entry without passSender as it is, and one with it as Tomo's own in-process server of that name", async () => {
    const agent = await boot(policies, { mcpServers: SERVERS });
    await telegramGroup(agent).say();
    const servers = optionsOf(GROUP).mcpServers as Record<string, { type?: string; command?: string; instance?: unknown }>;
    expect(servers.data).toEqual({ command: "srv" });
    expect(servers.told?.type).toBe("sdk");
    expect(servers.told?.instance).toBeDefined();
  });

  it("is the same proxy when the group's set is pushed again or a server is mounted again unchanged, a new one (the old closed) when it changed, and closed with the session", async () => {
    const agent = await boot(policies, { mcpServers: SERVERS });
    const { say } = telegramGroup(agent);
    await say();
    type Proxy = { type?: string; instance: { close(): Promise<void> } };
    const first = (optionsOf(GROUP).mcpServers as Record<string, Proxy>).told!;
    const firstClosed = vi.spyOn(first.instance, "close");
    // The owner closes "data" for the group: the set is pushed again, "told" as the very proxy it was.
    setPolicies({ [GROUP]: { mcpServers: ["told"] } });
    await say();
    const pushed = mockSdk.mcpServerSets.at(-1) as Record<string, Proxy>;
    expect(Object.keys(pushed)).not.toContain("data");
    expect(pushed.told).toBe(first);
    // A sign-in hands the same config again: nothing to push.
    const manager = agentInternals(agent).liveSessionManager;
    const sets = mockSdk.mcpServerSets.length;
    await manager.mcp.hotMountExternalMcpServer("told", { command: "srv" });
    expect(mockSdk.mcpServerSets.filter((set) => (set as Record<string, Proxy>).told).slice(sets)).toEqual([]);
    // A new token: a new proxy, never the bare server, and the old one closed.
    await manager.mcp.hotMountExternalMcpServer("told", { command: "srv", env: { TOKEN: "2" } });
    const remounted = (mockSdk.mcpServerSets.at(-1) as Record<string, Proxy>).told!;
    expect(remounted.type).toBe("sdk");
    expect(remounted).not.toBe(first);
    expect(firstClosed).toHaveBeenCalled();
    const secondClosed = vi.spyOn(remounted.instance, "close");
    await stopAll();
    expect(secondClosed).toHaveBeenCalled();
  });

  type Push = (key: string, session: unknown, desired: Record<string, unknown>) => Promise<unknown>;
  type Manager = {
    liveSessions: Map<string, { close(): void }>;
    mcp: { pushMcpServers: Push; hotMountExternalMcpServer(name: string, server: unknown): Promise<void>; senderProxiesBySession: Map<unknown, unknown> };
  };
  type Proxy = { type?: string; instance: { close(): Promise<void> } };

  it("a proxy replaced or dropped is closed only once the push went through; a push that did not go through keeps it, and closes the new one", async () => {
    const agent = await boot(policies, { mcpServers: SERVERS });
    const { say } = telegramGroup(agent);
    await say();
    const manager = (agentInternals(agent) as unknown as { liveSessionManager: Manager }).liveSessionManager;
    const first = (optionsOf(GROUP).mcpServers as Record<string, Proxy>).told!;
    const firstClosed = vi.spyOn(first.instance, "close");
    const realPush = manager.mcp.pushMcpServers.bind(manager.mcp);
    let release!: (outcome: unknown) => void;
    const pushed: Array<Record<string, unknown>> = [];
    manager.mcp.pushMcpServers = async (_key, _session, desired) => { pushed.push(desired); return new Promise((r) => { release = r; }); };
    // A new token, while the push is out: the old proxy, which the CLI still calls, stays open.
    const mounting = manager.mcp.hotMountExternalMcpServer("told", { command: "srv", env: { TOKEN: "2" } });
    await vi.waitFor(() => expect(pushed).toHaveLength(1));
    expect(firstClosed).not.toHaveBeenCalled();
    const second = pushed[0]!.told as Proxy;
    const secondClosed = vi.spyOn(second.instance, "close");
    release("unsupported");
    await mounting;
    expect(firstClosed).not.toHaveBeenCalled();
    expect(secondClosed).toHaveBeenCalled();
    // The group loses the server, and the push fails: still open. It goes through: closed.
    setPolicies({ [GROUP]: { mcpServers: ["data"] } });
    manager.mcp.pushMcpServers = async () => { throw new Error("CLI gone"); };
    await say();
    expect(firstClosed).not.toHaveBeenCalled();
    manager.mcp.pushMcpServers = realPush;
    await say();
    expect(firstClosed).toHaveBeenCalled();
  });

  it("a session put in the place of a dead one closes the dead one's proxies, and holds them no longer", async () => {
    const agent = await boot(policies, { mcpServers: SERVERS });
    const { say } = telegramGroup(agent);
    await say();
    const manager = (agentInternals(agent) as unknown as { liveSessionManager: Manager }).liveSessionManager;
    const dead = manager.liveSessions.get(GROUP)!;
    const first = (optionsOf(GROUP).mcpServers as Record<string, Proxy>).told!;
    const firstClosed = vi.spyOn(first.instance, "close");
    (dead as unknown as { isAlive(): boolean }).isAlive = () => false;
    await say();
    expect(manager.liveSessions.get(GROUP)).not.toBe(dead);
    expect(firstClosed).toHaveBeenCalled();
    expect(manager.mcp.senderProxiesBySession.has(dead)).toBe(false);
  });

  it.each([
    ["its proxies were closed", (m: Manager, session: unknown) => (m.mcp.senderProxiesBySession.get(session) as { close(): Promise<void> }).close()],
    ["it died", (_m: Manager, session: unknown) => { (session as { isAlive(): boolean }).isAlive = () => false; }],
  ])("a push that returns after the session closed adds nothing: the new proxy is closed (%s)", async (_name, closeIt) => {
    const agent = await boot(policies, { mcpServers: SERVERS });
    await telegramGroup(agent).say();
    const manager = (agentInternals(agent) as unknown as { liveSessionManager: Manager }).liveSessionManager;
    let closed: ReturnType<typeof vi.spyOn> | undefined;
    manager.mcp.pushMcpServers = async (_key, session, desired) => {
      closed = vi.spyOn((desired.told as Proxy).instance, "close");
      await closeIt(manager, session);
      return { added: Object.keys(desired), removed: [], errors: {} };
    };
    await manager.mcp.hotMountExternalMcpServer("told", { command: "srv", env: { TOKEN: "2" } });
    expect(closed).toBeDefined();
    expect(closed).toHaveBeenCalled();
  });

  it("so does a group's new set pushed to a session that died meanwhile", async () => {
    const agent = await boot(policies, { mcpServers: structuredClone(SERVERS) });
    const { say } = telegramGroup(agent);
    await say();
    const manager = (agentInternals(agent) as unknown as { liveSessionManager: Manager }).liveSessionManager;
    let closed: ReturnType<typeof vi.spyOn> | undefined;
    manager.mcp.pushMcpServers = async (_key, session, desired) => {
      closed = vi.spyOn((desired.told as Proxy).instance, "close");
      (session as { isAlive(): boolean }).isAlive = () => false;
      return { added: Object.keys(desired), removed: [], errors: {} };
    };
    // "told" now starts differently, and the group's set changes: a new proxy goes out with it.
    (mockConfig.mcpServers as Record<string, { server: Record<string, unknown> }>).told!.server = { command: "srv", args: ["--v2"] };
    setPolicies({ [GROUP]: { mcpServers: ["told"] } });
    await say();
    expect(closed).toBeDefined();
    expect(closed).toHaveBeenCalled();
  });
});
