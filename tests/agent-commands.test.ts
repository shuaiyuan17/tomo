import { beforeEach, describe, expect, it, vi } from "vitest";
import { appendFileSync, chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hostname } from "node:os";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());
// The config lock, as in production, except that a contended one gives up
// after 100 ms instead of withFileLockSync's 5 s default: the /restore test
// below holds it from "another process" and would otherwise wait it out.
vi.mock("../src/config-file.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/config-file.js")>();
  const { withFileLockSync } = await import("../src/file-lock.js");
  return {
    ...actual,
    withConfigLockSync: <T>(configPath: string, fn: () => T): T =>
      withFileLockSync(actual.configLockPath(configPath), fn, { timeoutMs: 100 }),
  };
});

import {
  Agent,
  MockChannel,
  agentEnv,
  drainQueue,
  installAgentTestHooks,
  makeMsg,
  mockConfig,
  lastQueryOptions,
  queryCallCount,
  mockSdk,
  ownerIdentity,
  resetConfig,
  agentInternals,
  agentState,
} from "./helpers/agent-harness.js";
import { PetStore } from "../src/mcp/pet-store.js";
import { COMMAND_HANDOFF_WAIT_MS, isDetachableCommand } from "../src/agent/command-handoff.js";
import { ledgerFileName } from "../src/usage/ledger.js";
import { CHAT_COMMAND_NAMES } from "../src/channels/chat-commands.js";


installAgentTestHooks();

/** config.json as the daemon left it on disk. */
function readConfigFile(): { model?: string; sessionModelOverrides?: Record<string, string> } {
  return JSON.parse(readFileSync(agentEnv.configFilePath, "utf-8")) as { model?: string; sessionModelOverrides?: Record<string, string> };
}

/** Swap the agent's Claude login flow for spies: no real `claude` process. */
function withFakeLogin<T extends Record<string, ReturnType<typeof vi.fn>>>(agent: InstanceType<typeof Agent>, overrides: T = {} as T) {
  const fakeLogin = { start: vi.fn(), complete: vi.fn(), cancel: vi.fn(), stop: vi.fn(), ...overrides };
  (agentInternals(agent).commands as unknown as { claudeLogin: typeof fakeLogin }).claudeLogin = fakeLogin;
  return fakeLogin;
}

describe("chat commands", () => {
  it("/login runs a two-step owner-DM flow and schedules restart after verification", async () => {
    resetConfig({
      identities: [ownerIdentity("shuai", { telegram: "12345" })],
    });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    const fakeLogin = withFakeLogin(agent, {
      start: vi.fn(async () => ({ url: "https://claude.com/login?state=test", reused: false })),
      complete: vi.fn(async () => ({ verified: true })),
      cancel: vi.fn(() => false),
    });

    await tg.simulateCommand("login", "12345", "Shuai", undefined, "12345");

    expect(fakeLogin.start).toHaveBeenCalledWith("shuai");
    expect(tg.sent[0].text).toContain("https://claude.com/login?state=test");
    expect(tg.sent[0].text).toContain("/login <code>");

    await tg.simulateCommand("login", "12345", "Shuai", "secret-code#test", "12345");

    expect(fakeLogin.complete).toHaveBeenCalledWith("shuai", "secret-code#test");
    expect(tg.sent[1].text).toBe("Claude login verified. Restarting Tomo...");
    expect(readFileSync(agentEnv.restartReasonFilePath, "utf-8")).toContain("Claude login refreshed");

    await agent.stop();
  });

  it("a /login that never gets its link does not hold the channel's inbound queue (2026-12-10)", async () => {
    resetConfig({
      identities: [ownerIdentity("shuai", { telegram: "12345" })],
    });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    withFakeLogin(agent, { start: vi.fn(() => new Promise(() => {})) });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let released = false;
      const handled = tg.simulateCommand("login", "12345", "Shuai", undefined, "12345").then(() => { released = true; });
      await vi.advanceTimersByTimeAsync(COMMAND_HANDOFF_WAIT_MS - 1);
      expect(released).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await handled;
      expect(released).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a /login that finishes after Tomo was told to stop does not restart it", async () => {
    resetConfig({
      identities: [ownerIdentity("shuai", { telegram: "12345" })],
    });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    let finish!: (v: { verified: boolean }) => void;
    withFakeLogin(agent, { complete: vi.fn(() => new Promise((resolve) => { finish = resolve; })) });
    const { log } = await import("../src/logger.js");
    const commands = agentInternals(agent).commands;
    const handled = commands.handle(tg, "login", "12345", "Shuai", "secret-code#test", "12345");
    // Agent.stop() marks itself stopping before its first await, long before
    // it reaches commands.stop(): that alone must already rule a restart out.
    agentState(agent).stopping = true;
    finish({ verified: true });
    await handled;
    expect(vi.mocked(log.info)).toHaveBeenCalledWith("Not restarting after a command: Tomo is stopping");
  });

  it("only /login is let go of: other commands keep holding the queue until they finish", () => {
    expect(isDetachableCommand("login")).toBe(true);
    for (const cmd of ["rewind", "new", "restore", "model", "mcp", "tasks", "summon"]) expect(isDetachableCommand(cmd)).toBe(false);
  });

  it("/login distinguishes a saved login from a failed verification probe and still restarts", async () => {
    resetConfig({
      identities: [ownerIdentity("shuai", { telegram: "12345" })],
    });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    withFakeLogin(agent, {
      complete: vi.fn(async () => ({
        verified: false,
        verificationError: "Claude login verification failed: network unavailable",
      })),
      cancel: vi.fn(() => false),
    });
    const scheduleRestart = vi.fn();
    (agentInternals(agent).commands as unknown as { scheduleRestart: typeof scheduleRestart }).scheduleRestart = scheduleRestart;

    await tg.simulateCommand("login", "12345", "Shuai", "secret-code#test", "12345");

    expect(tg.sent[0].text).toContain("credentials were saved");
    expect(tg.sent[0].text).toContain("verification probe failed");
    expect(tg.sent[0].text).toContain("network unavailable");
    expect(readFileSync(agentEnv.restartReasonFilePath, "utf-8")).toContain("verification probe failed");
    expect(scheduleRestart).toHaveBeenCalledOnce();

    await agent.stop();
  });

  it("/login rejects groups without starting auth or creating a session", async () => {
    resetConfig({
      identities: [ownerIdentity("shuai", { telegram: "12345" })],
    });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    const fakeLogin = withFakeLogin(agent);

    await tg.simulateCommand("login", "-100123", "Shuai", undefined, "12345");

    expect(fakeLogin.start).not.toHaveBeenCalled();
    expect(tg.sent[0].text).toContain("private DM");
    expect(agentInternals(agent).sessions.listActiveEntries()).toHaveLength(0);

    await agent.stop();
  });

  // Owner-only commands refuse anyone else in a DM, and leave config, the
  // model overrides and the login flow untouched. (In a group, anyone else's
  // command gets no reply at all: tested below.)
  it.each([
    { cmd: "login", chatId: "99999", allowlist: undefined },
    { cmd: "usage", chatId: "12345", allowlist: ["12345"] },
  ])("/$cmd refuses a sender who is not the configured owner ($chatId)", async ({ cmd, chatId, allowlist }) => {
    resetConfig({
      identities: [ownerIdentity("shuai", { telegram: "12345" })],
      ...(allowlist ? { channelAllowlists: { telegram: allowlist } } : {}),
    });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    const login = withFakeLogin(agent);
    writeFileSync(agentEnv.configFilePath, JSON.stringify({ model: "claude-haiku-4-5" }, null, 2) + "\n");
    writeFileSync(agentEnv.configBackupPath, JSON.stringify({ model: "claude-sonnet-4-6" }, null, 2) + "\n");

    await tg.simulateCommand(cmd, chatId, "Other", undefined, "99999");

    expect(tg.sent).toHaveLength(1);
    expect(tg.sent[0].text).toContain("Only the owner");
    expect(login.start).not.toHaveBeenCalled();
    expect(readConfigFile()).toEqual({ model: "claude-haiku-4-5" });
    expect(mockConfig.sessionModelOverrides).toEqual({});

    await agent.stop();
  });

  it("/login with no identities configured points at identity setup instead of a bare refusal", async () => {
    resetConfig({ identities: [] });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    const fakeLogin = withFakeLogin(agent);

    await tg.simulateCommand("login", "12345", "Shuai", undefined, "12345");

    expect(fakeLogin.start).not.toHaveBeenCalled();
    expect(tg.sent[0].text).toContain("No owner is configured");
    expect(tg.sent[0].text).toContain("tomo config");

    await agent.stop();
  });

  it("/mcp lists live external-server status and starts one explicit login", async () => {
    resetConfig({
      identities: [ownerIdentity("shuai", { telegram: "12345" })],
    });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    const getServerStatuses = vi.fn(() => [{
      name: "cloudflare-api",
      state: "not-mounted" as const,
      oauth: true,
      mounted: false,
      authRequired: true,
    }]);
    const startLogin = vi.fn(async () => ({
      url: "https://auth.example/authorize?state=test",
      reused: false,
      startedAt: Date.now(),
    }));
    agentInternals(agent).mcpOAuthManager.getServerStatuses = getServerStatuses;
    agentInternals(agent).mcpOAuthManager.startLogin = startLogin;

    await tg.simulateCommand("mcp", "12345", "Shuai", undefined, "12345");

    expect(getServerStatuses).toHaveBeenCalledOnce();
    // No conversation is running: no live state is invented for it.
    expect(tg.sent[0].text).toContain("no live session");
    expect(tg.sent[0].text).toContain("cloudflare-api — no live session · login required · /mcp login cloudflare-api");

    await tg.simulateCommand("mcp", "12345", "Shuai", "login cloudflare-api", "12345");

    expect(startLogin).toHaveBeenCalledWith("cloudflare-api", expect.any(Object));
    expect(tg.sent[1].text).toContain("MCP login started");
    expect(tg.sent[1].text).toContain("https://auth.example/authorize?state=test");
    expect(tg.sent[1].text).toContain("paste the full localhost redirect URL");

    await agent.stop();
  });

  it("/mcp is owner-DM-only and does not create a group session when refused", async () => {
    resetConfig({
      identities: [ownerIdentity("shuai", { telegram: "12345" })],
      channelAllowlists: { telegram: ["12345", "-100123"] },
    });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    const startLogin = vi.fn();
    agentInternals(agent).mcpOAuthManager.startLogin = startLogin;

    await tg.simulateCommand("mcp", "-100123", "Shuai", "login cloudflare-api", "12345");

    expect(startLogin).not.toHaveBeenCalled();
    expect(tg.sent[0].text).toContain("private DM");
    expect(agentInternals(agent).sessions.listActiveEntries()).toHaveLength(0);

    await agent.stop();
  });

  it("/mcp reports the live session's real connection state, not whether a server is mounted", async () => {
    resetConfig({
      identities: [ownerIdentity("shuai", { telegram: "12345" })],
      mcpServers: {
        docs: { server: { type: "http", url: "https://docs.example/mcp" } },
      },
    });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);

    await tg.simulateMessage(makeMsg({ chatId: "12345", senderId: "12345", text: "start session" }));
    await drainQueue(agent);
    tg.clearDelivered();
    // Mounted in the session, but the SDK says the connection failed; the
    // in-process server is reported too, though it is not in config.json.
    mockSdk.mcpStatus = [{ name: "docs", status: "failed" }, { name: "tomo-internal", status: "connected" }];
    mockSdk.mcpReconnectFails = true;

    await tg.simulateCommand("mcp", "12345", "Shuai", undefined, "12345");

    expect(tg.sent[0].text).toContain("(live session)");
    expect(tg.sent[0].text).toContain("docs — failed · no OAuth · /mcp reconnect docs");
    expect(tg.sent[0].text).not.toContain("docs — connected");
    expect(tg.sent[0].text).toContain("tomo-internal — connected · session-provided");
    // Reading the status never reconnects anything by itself.
    expect(mockSdk.mcpReconnects).toEqual([]);

    mockSdk.mcpReconnectFails = false;
    await tg.simulateCommand("mcp", "12345", "Shuai", "reconnect docs", "12345");
    expect(mockSdk.mcpReconnects).toEqual(["docs"]);
    expect(tg.sent.at(-1)!.text).toContain('Reconnected "docs"');

    await agent.stop();
  });

  it("/mcp says when the SDK does not report connection state", async () => {
    resetConfig({
      identities: [ownerIdentity("shuai", { telegram: "12345" })],
      mcpServers: { docs: { server: { type: "http", url: "https://docs.example/mcp" } } },
    });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    await tg.simulateMessage(makeMsg({ chatId: "12345", senderId: "12345", text: "start session" }));
    await drainQueue(agent);
    tg.clearDelivered();

    await tg.simulateCommand("mcp", "12345", "Shuai", undefined, "12345");

    expect(tg.sent[0].text).toContain("did not report its connection state");
    expect(tg.sent[0].text).toContain("docs — status unknown · no OAuth");

    await agent.stop();
  });

  it("consumes a matching pasted MCP callback in the owner DM before it reaches model context", async () => {
    resetConfig({
      identities: [ownerIdentity("shuai", { telegram: "12345" })],
    });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    const completeAuthorizationFromChat = vi.fn()
      .mockResolvedValueOnce({
        status: "completed" as const,
        serverName: "cloudflare-api",
        expiresAt: 4_600_000,
      })
      .mockResolvedValueOnce({ status: "unknown-state" as const });
    agentInternals(agent).mcpOAuthManager.completeAuthorizationFromChat = completeAuthorizationFromChat;

    const callback = "http://localhost:53682/callback?code=secret&state=pending";
    await tg.simulateMessage(makeMsg({ chatId: "12345", senderId: "12345", text: callback }));

    expect(completeAuthorizationFromChat).toHaveBeenCalledWith(callback);
    expect(tg.sent[0].text).toContain('MCP login completed for "cloudflare-api"');
    expect(mockSdk.userContents).toHaveLength(0);
    expect(agentInternals(agent).sessions.listActiveEntries()).toHaveLength(0);

    await tg.simulateMessage(makeMsg({
      chatId: "12345",
      senderId: "12345",
      text: "http://localhost:53682/callback?code=other&state=unknown",
    }));

    expect(tg.sent[1].text).toContain("does not match an active login");
    expect(mockSdk.userContents).toHaveLength(0);

    await agent.stop();
  });

  it("passes an ordinary URL with a code query parameter through as normal DM content", async () => {
    resetConfig({
      identities: [ownerIdentity("shuai", { telegram: "12345" })],
    });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    const ordinaryUrl = "https://github.com/login/device?code=promo-code";
    mockSdk.responseFn = (text) => text.includes(ordinaryUrl) ? "I see the ordinary link." : "unexpected";

    await tg.simulateMessage(makeMsg({ chatId: "12345", senderId: "12345", text: ordinaryUrl }));
    await drainQueue(agent);

    const prompt = mockSdk.userContents.flat().map((block) => block.text ?? "").join("");
    expect(prompt).toContain(ordinaryUrl);
    expect(tg.delivered.map((message) => message.text)).toContain("I see the ordinary link.");

    await agent.stop();
  });

  it("never treats a group-pasted localhost callback as OAuth completion", async () => {
    resetConfig({
      identities: [ownerIdentity("shuai", { telegram: "12345" })],
      channelAllowlists: { telegram: ["12345", "-100123"] },
    });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    const completeAuthorizationFromChat = vi.fn();
    agentInternals(agent).mcpOAuthManager.completeAuthorizationFromChat = completeAuthorizationFromChat;
    mockSdk.responseFn = () => "NO_REPLY";

    await tg.simulateMessage(makeMsg({
      chatId: "-100123",
      senderId: "12345",
      text: "http://localhost:53682/callback?code=secret&state=pending",
      isGroup: true,
      isMentioned: true,
    }));
    await drainQueue(agent);

    expect(completeAuthorizationFromChat).not.toHaveBeenCalled();

    await agent.stop();
  });

  it("/new from the owner's private chat resets the owner's dm: session, the one every channel shares", async () => {
    resetConfig({ identities: [ownerIdentity("shuai", { telegram: "12345" })] });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    const web = new MockChannel("web");
    agent.addChannel(tg); agent.addChannel(web);
    const sessions = agentInternals(agent).sessions;
    await tg.simulateMessage(makeMsg({ chatId: "12345", senderId: "12345", text: "Hi" }));
    await drainQueue(agent);
    expect(sessions.getSdkSessionId("dm:shuai")).toBe("mock-sdk-session-123");
    tg.clearDelivered();

    await tg.simulateCommand("new", "12345", "Shuai", undefined, "12345");

    expect(tg.sent.map((m) => m.text)).toEqual([expect.stringContaining("New session")]);
    expect(sessions.getSdkSessionId("dm:shuai")).toBeUndefined();
    expect(sessions.getSdkSessionId("telegram:12345")).toBeUndefined();
    // The web view of the same conversation starts fresh too: one session.
    const before = queryCallCount();
    await web.simulateMessage(makeMsg({ id: "web-1", chatId: "owner", text: "Hi from the web" }));
    await drainQueue(agent);
    expect(queryCallCount()).toBe(before + 1);
    expect(lastQueryOptions().resume).toBeUndefined();
    await agent.stop();
  });

  it("/new resets the session: the SDK link is dropped and the next turn starts fresh", async () => {
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    const sessions = agentInternals(agent).sessions;
    // The query mock's call history is not cleared between tests, so count
    // from where this test starts.
    const before = queryCallCount();

    await tg.simulateMessage(makeMsg({ chatId: "12345", text: "Hi" }));
    await drainQueue(agent);
    expect(sessions.getSdkSessionId("telegram:12345")).toBe("mock-sdk-session-123");
    expect(queryCallCount()).toBe(before + 1);
    tg.clearDelivered();

    await tg.simulateCommand("new", "12345", "TestUser");

    expect(tg.sent).toHaveLength(1);
    expect(tg.sent[0].text).toContain("New session");
    expect(sessions.getSdkSessionId("telegram:12345")).toBeUndefined();

    await tg.simulateMessage(makeMsg({ chatId: "12345", text: "Hi again" }));
    await drainQueue(agent);
    // A second query() was built (the old session was closed), and it does
    // not resume the old conversation. Without the count, lastQueryOptions()
    // would read the FIRST call, which has no resume either.
    expect(queryCallCount()).toBe(before + 2);
    expect(lastQueryOptions().resume).toBeUndefined();

    await agent.stop();
  });

  /** /new on a chat that had one turn, with the OpenCode runtime on or off: the chat's registry entries after it. */
  async function entriesAfterNew(opencode: boolean): Promise<{ entries: Array<Record<string, unknown>>; lastSeq: number }> {
    if (opencode) resetConfig({ runtimes: { opencode: { enabled: true, models: ["openai/gpt-test"] } } });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    const sessions = agentInternals(agent).sessions;
    await tg.simulateMessage(makeMsg({ chatId: "12345", text: "Hi" }));
    await drainQueue(agent);
    await tg.simulateCommand("new", "12345", "TestUser");
    const lastSeq = Math.max(...sessions.get("telegram:12345").messages.map((m) => m.seq ?? 0));
    const entries = sessions.listAllSessions().filter((e) => e.channelKey === "telegram:12345") as unknown as Array<Record<string, unknown>>;
    await agent.stop();
    return { entries, lastSeq };
  }

  it("/new with the OpenCode runtime off leaves the registry as it always did: the entry retired, nothing new", async () => {
    const { entries } = await entriesAfterNew(false);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.unlinkedAt).not.toBeNull();
    expect(entries.some((e) => "startSeq" in e)).toBe(false);
  });

  it("/new with the OpenCode runtime on records where the new conversation begins (for a first switch's hand-off)", async () => {
    const { entries, lastSeq } = await entriesAfterNew(true);
    expect(lastSeq).toBeGreaterThan(0);
    expect(entries.find((e) => e.unlinkedAt === null)).toMatchObject({ sdkSessionId: "", startSeq: lastSeq });
  });

  it("replies in the configured locale: Chinese under zh-Hans, English when unset", async () => {
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    await tg.simulateMessage(makeMsg({ chatId: "12345", text: "Hi" }));
    await drainQueue(agent);
    tg.clearDelivered();

    await tg.simulateCommand("new", "12345", "TestUser");
    await tg.simulateCommand("status", "12345", "TestUser");
    expect(tg.sent[0].text).toBe("🆕 New session started.");
    expect(tg.sent[1].text).toMatch(/^📋 Status\n\nSession: /);
    expect(tg.sent[1].text).toContain("Model:");

    resetConfig({ locale: "zh-Hans" });
    await tg.simulateCommand("new", "12345", "TestUser");
    await tg.simulateCommand("status", "12345", "TestUser");
    await tg.simulateCommand("pause", "12345", "TestUser");
    expect(tg.sent[2].text).toBe("🆕 已开始新的 session。");
    expect(tg.sent[3].text).toMatch(/^📋 状态\n\nSession：telegram:12345\n渠道：telegram\n模型：/);
    expect(tg.sent[3].text).toContain("活跃：");
    expect(tg.sent[4].text).toBe("⚠️ /pause 只能在群聊里使用。");

    await agent.stop();
  });

  it("/cost shows current-session cost windows", async () => {
    // From the usage ledger (data/usage/YYYY-MM.ndjson), never the daemon log.
    const usageDir = join(agentEnv.tmpDir, "data", "usage");
    mkdirSync(usageDir, { recursive: true });
    const now = Date.now();
    const run = (ts: number, sessionKey: string, costUsd: number) => {
      appendFileSync(join(usageDir, ledgerFileName(ts)), `${JSON.stringify({ v: 1, ts, sessionKey, source: "owner", costUsd })}\n`);
    };
    run(now - 2 * 60 * 60 * 1000, "telegram:12345", 0.1);
    run(now - 3 * 24 * 60 * 60 * 1000, "telegram:12345", 0.2);
    run(now - 20 * 24 * 60 * 60 * 1000, "telegram:12345", 0.3);
    run(now - 2 * 60 * 60 * 1000, "telegram:99999", 9);

    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);

    await tg.simulateCommand("cost", "12345", "TestUser");

    expect(tg.sent).toHaveLength(1);
    expect(tg.sent[0].text).toContain("Cost for telegram:12345");
    expect(tg.sent[0].text).toContain("1d: $0.1000 (1 run, $0.1000/run)");
    expect(tg.sent[0].text).toContain("7d: $0.3000 (2 runs, $0.1500/run)");
    expect(tg.sent[0].text).toContain("1mo: $0.6000 (3 runs, $0.2000/run)");
    expect(tg.sent[0].text).not.toContain("$9.0000");

    await agent.stop();
  });

  it("reads both profiles for the owner's /usage and keeps their names out of groups", async () => {
    const primary = { name: "primary", configDir: "/test/primary" };
    const backup = { name: "backup", configDir: "/test/backup" };
    const auth = { ...mockConfig.auth, profiles: [primary, backup] };
    resetConfig({ auth, identities: [ownerIdentity("owner", { telegram: "12345" })] });
    const { getSubscriptionProfileMonitor } = await import("../src/agent/subscription-profiles.js");
    const monitor = getSubscriptionProfileMonitor()!;
    const refresh = vi.spyOn(monitor, "refresh").mockResolvedValue();
    vi.spyOn(monitor, "rows").mockReturnValue([
      { profile: primary, state: "exhausted", fiveHour: { percent: 100 }, weekly: { percent: 71 } },
      { profile: backup, state: "available", fiveHour: { percent: 2 }, weekly: { percent: 8 } },
    ]);
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    await tg.simulateCommand("usage", "-10033", "Test 01", undefined, "12345");
    expect(tg.sent[0].text).toContain("private DM");
    expect(tg.sent[0].text).not.toContain("primary");
    expect(refresh).not.toHaveBeenCalled();
    await tg.simulateCommand("usage", "12345", "Test 01", undefined, "12345");
    expect(tg.sent[1].text).toContain("primary · limit reached");
    expect(tg.sent[1].text).toContain("backup · next turn");
    expect(refresh).toHaveBeenCalledOnce();
    await agent.stop();
  });

  it("points the owner at the profile-specific login command without starting a default login", async () => {
    const auth = { ...mockConfig.auth, profiles: [
      { name: "first account", configDir: "/private/primary" }, { name: "backup", configDir: "/private/backup" },
    ] };
    resetConfig({ auth, identities: [ownerIdentity("owner", { telegram: "12345" })] });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    await tg.simulateCommand("login", "12345", "Test 01", undefined, "12345");
    expect(tg.sent[0].text).toContain("tomo login --profile 'first account'\ntomo login --profile 'backup'");
    expect(tg.sent[0].text).not.toContain("/private");
    await agent.stop();
  });

  it("/usage refuses in a group chat (owner DM only)", async () => {
    resetConfig({
      identities: [ownerIdentity("shuai", { telegram: "12345" })],
      channelAllowlists: { telegram: ["12345", "-100777"] },
    });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);

    await tg.simulateCommand("usage", "-100777", "Shuai", undefined, "12345");

    expect(tg.sent).toHaveLength(1);
    expect(tg.sent[0].text).toContain("private DM");

    await agent.stop();
  });

  it("/usage stays locked (does not fall open) when no identities are configured", async () => {
    // With no owner configured, a bare DM must not read account usage: it
    // points at identity setup, as /login does.
    resetConfig({ identities: [] });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);

    await tg.simulateCommand("usage", "12345", "Anyone", undefined, "12345");

    expect(tg.sent).toHaveLength(1);
    expect(tg.sent[0].text).toContain("No owner is configured");
    expect(tg.sent[0].text).toContain("tomo config");

    await agent.stop();
  });

  it("/pet reports when Tomo has no pet", async () => {
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);

    await tg.simulateCommand("pet", "12345", "TestUser");

    expect(tg.sent).toHaveLength(1);
    expect(tg.sent[0].text).toBe("🦀 Tomo doesn't have a pet yet. Ask Tomo to hatch one!");

    await agent.stop();
  });

  it("/pet shows no pet for a pet.json it cannot read, and does not write it", async () => {
    const petFile = join(agentEnv.tmpDir, "data", "pet.json");
    mkdirSync(join(agentEnv.tmpDir, "data"), { recursive: true });
    writeFileSync(petFile, "{ torn");
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);

    await tg.simulateCommand("pet", "12345", "TestUser");

    expect(tg.sent).toHaveLength(1);
    expect(tg.sent[0].text).toBe("🦀 Tomo doesn't have a pet yet. Ask Tomo to hatch one!");
    expect(readFileSync(petFile, "utf-8")).toBe("{ torn");

    await agent.stop();
  });

  it("/pet shows the current pet status", async () => {
    const store = new PetStore(join(agentEnv.tmpDir, "data", "pet.json"));
    const pet = store.create("Mochi", "star fox");
    pet.stage = "baby";
    pet.hunger = 82;
    pet.happiness = 74;
    pet.energy = 61;
    pet.health = 95;
    pet.affection = 12;
    pet.care_mistakes = 1;
    store.save(pet);

    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);

    await tg.simulateCommand("pet", "12345", "TestUser");

    expect(tg.sent).toHaveLength(1);
    expect(tg.sent[0].text).toContain("🦀 Mochi the star fox");
    expect(tg.sent[0].text).toContain("Stage: baby");
    expect(tg.sent[0].text).toContain("Mood: happy");
    expect(tg.sent[0].text).toContain("Hunger: 82/100 · Happiness: 74/100");
    expect(tg.sent[0].text).toContain("Energy: 61/100 · Health: 95/100");
    expect(tg.sent[0].text).toContain("Bond: 7 · Care mistakes: 1");

    await agent.stop();
  });

  it("/model persists a session override to config", async () => {
    resetConfig({ identities: [ownerIdentity("owner", { telegram: "12345" })] });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    writeFileSync(agentEnv.configFilePath, JSON.stringify({ model: "claude-haiku-4-5" }, null, 2) + "\n");

    await tg.simulateCommand("model", "12345", "TestUser", "sonnet-1m", "12345");

    expect(tg.sent).toHaveLength(1);
    expect(tg.sent[0].text).toBe("🔄 Switched to claude-sonnet-5-6");

    const cfg = JSON.parse(readFileSync(agentEnv.configFilePath, "utf-8")) as {
      sessionModelOverrides?: Record<string, string>;
    };
    expect(cfg.sessionModelOverrides?.["dm:owner"]).toBe("claude-sonnet-5-6");
    expect(mockConfig.sessionModelOverrides["dm:owner"]).toBe("claude-sonnet-5-6");

    const backup = JSON.parse(readFileSync(agentEnv.configBackupPath, "utf-8")) as { model?: string };
    expect(backup.model).toBe("claude-haiku-4-5");

    await agent.stop();
  });

  it("/model keeps the active SDK session so provider switches preserve continuity", async () => {
    resetConfig({ identities: [ownerIdentity("owner", { telegram: "12345" })] });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);

    await tg.simulateMessage(makeMsg({ chatId: "12345", text: "Hi" }));
    await drainQueue(agent);
    const store = agentInternals(agent).sessions;
    expect(store.getSdkSessionId("dm:owner")).toBe("mock-sdk-session-123");

    await tg.simulateCommand("model", "12345", "TestUser", "opus-1m", "12345");

    expect(tg.sent.at(-1)?.text).toBe("🔄 Switched to claude-opus-5-6");
    expect(store.getSdkSessionId("dm:owner")).toBe("mock-sdk-session-123");

    await agent.stop();
  });

  it.each([
    { name: "a known full model id", arg: "claude-opus-4-8[1m]" },
    { name: "a future direct model id", arg: "claude-sonnet-5-1" },
  ])("/model accepts $name", async ({ arg }) => {
    resetConfig({ identities: [ownerIdentity("owner", { telegram: "12345" })] });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    writeFileSync(agentEnv.configFilePath, JSON.stringify({ model: "claude-haiku-4-5" }, null, 2) + "\n");

    await tg.simulateCommand("model", "12345", "TestUser", arg, "12345");

    expect(tg.sent.map((m) => m.text)).toEqual([`🔄 Switched to ${arg}`]);
    expect(readConfigFile().sessionModelOverrides?.["dm:owner"]).toBe(arg);

    await agent.stop();
  });

  it.each([
    // With no other runtime configured, a provider/model id is refused.
    { name: "a provider/model name", arg: "chatgpt/gpt-5.5", reply: "Unknown model" },
    { name: "an invalid model name", arg: "not a model", reply: "Unknown model" },
  ])("/model rejects $name and does not write config", async ({ arg, reply }) => {
    resetConfig({ identities: [ownerIdentity("owner", { telegram: "12345" })] });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    writeFileSync(agentEnv.configFilePath, JSON.stringify({ model: "claude-haiku-4-5" }, null, 2) + "\n");

    await tg.simulateCommand("model", "12345", "TestUser", arg, "12345");

    expect(tg.sent).toHaveLength(1);
    expect(tg.sent[0].text).toContain(reply);
    expect(readConfigFile().sessionModelOverrides).toBeUndefined();
    expect(mockConfig.sessionModelOverrides["dm:owner"]).toBeUndefined();

    await agent.stop();
  });

  it("/restore does not replace config.json while another writer holds the config lock", async () => {
    resetConfig({ identities: [ownerIdentity("owner", { telegram: "12345" })] });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    writeFileSync(agentEnv.configFilePath, JSON.stringify({ model: "current" }, null, 2) + "\n");
    writeFileSync(agentEnv.configBackupPath, JSON.stringify({ model: "backup" }, null, 2) + "\n");
    // A live writer in another process (`tomo config` mid-save) holds the lock.
    const lockPath = `${agentEnv.configFilePath}.lock`;
    mkdirSync(lockPath, { recursive: true });
    writeFileSync(join(lockPath, "owner.planted"), JSON.stringify({ pid: process.ppid, ts: Date.now(), host: hostname() }) + "\n");

    await tg.simulateCommand("restore", "12345", "TestUser", undefined, "12345");

    expect(tg.sent[0].text).toContain("restore failed");
    expect(readConfigFile()).toEqual({ model: "current" });
    await agent.stop();
  });

  it("/restore restores config.json from config.json.bak", async () => {
    resetConfig({ identities: [ownerIdentity("owner", { telegram: "12345" })] });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);

    writeFileSync(agentEnv.configFilePath, JSON.stringify({ model: "bad-model" }, null, 2) + "\n");
    writeFileSync(agentEnv.configBackupPath, JSON.stringify({ model: "claude-sonnet-4-6" }, null, 2) + "\n");

    await tg.simulateCommand("restore", "12345", "TestUser", undefined, "12345");

    expect(tg.sent).toHaveLength(1);
    expect(tg.sent[0].text).toContain("Restored config.json");

    const restored = JSON.parse(readFileSync(agentEnv.configFilePath, "utf-8")) as { model?: string };
    expect(restored.model).toBe("claude-sonnet-4-6");
    expect(readFileSync(agentEnv.restartReasonFilePath, "utf-8")).toContain("Restored");

    await agent.stop();
  });

  it("/restore locks out follow-up commands during restart", async () => {
    resetConfig({ identities: [ownerIdentity("owner", { telegram: "12345" })] });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);

    writeFileSync(agentEnv.configFilePath, JSON.stringify({ model: "bad-model" }, null, 2) + "\n");
    writeFileSync(agentEnv.configBackupPath, JSON.stringify({ model: "claude-sonnet-4-6" }, null, 2) + "\n");

    await tg.simulateCommand("restore", "12345", "TestUser", undefined, "12345");
    await tg.simulateCommand("restore", "12345", "TestUser", undefined, "12345");
    await tg.simulateCommand("new", "12345", "TestUser");

    expect(tg.sent).toHaveLength(3);
    expect(tg.sent[0].text).toContain("Restored config.json");
    expect(tg.sent[1].text).toContain("Restore is already in progress");
    expect(tg.sent[2].text).toContain("Restore is already in progress");

    await agent.stop();
  });

  it("drops normal messages during restore restart", async () => {
    resetConfig({ identities: [ownerIdentity("owner", { telegram: "12345" })] });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);

    writeFileSync(agentEnv.configFilePath, JSON.stringify({ model: "bad-model" }, null, 2) + "\n");
    writeFileSync(agentEnv.configBackupPath, JSON.stringify({ model: "claude-sonnet-4-6" }, null, 2) + "\n");

    await tg.simulateCommand("restore", "12345", "TestUser", undefined, "12345");
    await tg.simulateMessage(makeMsg({ chatId: "12345", text: "hello?" }));
    await drainQueue(agent);

    expect(tg.delivered).toHaveLength(1);
    expect(tg.delivered[0].text).toContain("Restored config.json");

    await agent.stop();
  });

  it("ignores commands from chats outside the channel allowlist", async () => {
    resetConfig({
      channelAllowlists: { telegram: ["12345"] },
    });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);

    writeFileSync(agentEnv.configFilePath, JSON.stringify({ model: "claude-haiku-4-5" }, null, 2) + "\n");
    writeFileSync(agentEnv.configBackupPath, JSON.stringify({ model: "claude-sonnet-4-6" }, null, 2) + "\n");

    await tg.simulateCommand("status", "99999", "Stranger", undefined, "99999");
    await tg.simulateCommand("restore", "99999", "Stranger", undefined, "99999");
    await tg.simulateCommand("model", "99999", "Stranger", "opus-1m", "99999");

    // Silent drop, exactly like disallowed inbound messages — no reply at all.
    expect(tg.sent).toHaveLength(0);
    const cfg = JSON.parse(readFileSync(agentEnv.configFilePath, "utf-8")) as {
      model?: string;
      sessionModelOverrides?: Record<string, string>;
    };
    expect(cfg.model).toBe("claude-haiku-4-5");
    expect(cfg.sessionModelOverrides).toBeUndefined();

    await agent.stop();
  });

  it("still serves commands from the owner's DM when an allowlist is configured", async () => {
    resetConfig({
      channelAllowlists: { telegram: ["12345"] },
      identities: [ownerIdentity("owner", { telegram: "12345" })],
    });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);

    await tg.simulateCommand("status", "12345", "TestUser", undefined, "12345");

    expect(tg.sent).toHaveLength(1);
    expect(tg.sent[0].text).toContain("Session:");

    await agent.stop();
  });

  it("serves the owner's commands on a legacy DM key while its adoption is deferred, as on dm:: the session is the legacy one, owner-only commands run", async () => {
    resetConfig({ identities: [ownerIdentity("owner", { telegram: "12345" })] });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    const parts = agentInternals(agent);
    // A per-channel session from before dm: keys, whose adoption cannot be saved now.
    parts.sessions.setSdkSessionId("telegram:12345", "sdk-legacy");
    vi.spyOn(parts.ownerAdoption, "adoptLegacySession").mockImplementation(() => { throw new Error("registry unreadable"); });

    await tg.simulateCommand("status", "12345", "TestUser", undefined, "12345");
    expect(tg.sent.at(-1)?.text).toContain("Session: telegram:12345");
    await tg.simulateCommand("model", "12345", "TestUser", "sonnet-1m", "12345");
    expect(tg.sent.at(-1)?.text).toBe("🔄 Switched to claude-sonnet-5-6");
    expect(mockConfig.sessionModelOverrides["telegram:12345"]).toBe("claude-sonnet-5-6");
    expect(mockConfig.sessionModelOverrides["dm:owner"]).toBeUndefined();
    // Another sender's /model in that chat is refused, as in the owner's DM.
    await tg.simulateCommand("model", "12345", "Guest", "haiku", "99999");
    expect(tg.sent.at(-1)?.text).not.toContain("Switched");
    expect(mockConfig.sessionModelOverrides["telegram:12345"]).toBe("claude-sonnet-5-6");
    await agent.stop();
  });

  it("/model reports an error instead of crashing when config.json is malformed", async () => {
    resetConfig({ identities: [ownerIdentity("owner", { telegram: "12345" })] });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);

    writeFileSync(agentEnv.configFilePath, "{ this is not json\n");

    await tg.simulateCommand("model", "12345", "TestUser", "sonnet-1m", "12345");

    expect(tg.sent).toHaveLength(1);
    expect(tg.sent[0].text).toContain("[error]");
    expect(tg.sent[0].text).toContain("model unchanged");
    // Neither the in-memory override nor the broken file was touched.
    expect(mockConfig.sessionModelOverrides["dm:owner"]).toBeUndefined();
    expect(readFileSync(agentEnv.configFilePath, "utf-8")).toBe("{ this is not json\n");

    await agent.stop();
  });

  it("/restore reports when no config backup exists", async () => {
    resetConfig({ identities: [ownerIdentity("owner", { telegram: "12345" })] });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);

    await tg.simulateCommand("restore", "12345", "TestUser", undefined, "12345");

    expect(tg.sent).toHaveLength(1);
    expect(tg.sent[0].text).toContain("No config backup found");

    await agent.stop();
  });
});

describe("/pause and /resume", () => {
  const GROUP = "-100123";
  const groupMsg = (text: string) => makeMsg({ chatId: GROUP, text, isGroup: true, isMentioned: true });
  // Group commands are the owner's alone, so these send them as the owner.
  beforeEach(() => {
    resetConfig({ identities: [ownerIdentity("shuai", { telegram: "12345" })] });
  });

  it("pauses a group (messages dropped without reaching the SDK) until /resume", async () => {
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);

    // Sanity: the group is handled before pausing.
    await tg.simulateMessage(groupMsg("hello before pause"));
    await drainQueue(agent);
    expect(tg.delivered.some((d) => d.text === "mock response")).toBe(true);
    tg.clearDelivered();

    await tg.simulateCommand("pause", GROUP, "Shuai", undefined, "12345");
    expect(tg.sent).toHaveLength(1);
    expect(tg.sent[0].text).toContain("paused");
    tg.clearDelivered();
    mockSdk.userContents = [];

    await tg.simulateMessage(groupMsg("this should be ignored"));
    await tg.simulateMessage(groupMsg("this too"));
    await drainQueue(agent);

    // Completely ignored: no reply, and nothing ever reached the model.
    expect(tg.delivered).toHaveLength(0);
    expect(mockSdk.userContents).toHaveLength(0);

    await tg.simulateCommand("resume", GROUP, "Shuai", undefined, "12345");
    expect(tg.sent.at(-1)?.text).toContain("Tomo is back");
    tg.clearDelivered();

    await tg.simulateMessage(groupMsg("hello after resume"));
    await drainQueue(agent);
    expect(tg.delivered.some((d) => d.text === "mock response")).toBe(true);
    // The paused-period messages never entered the context of the new turn.
    const allTexts = mockSdk.userContents.flat().map((b) => b.text ?? "").join("\n");
    expect(allTexts).not.toContain("this should be ignored");
    expect(allTexts).not.toContain("this too");

    await agent.stop();
  });

  it("drops a group message queued behind an in-flight turn when /pause lands while it waits", async () => {
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);

    // Block the first turn so the second message queues behind it.
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    mockSdk.responseFn = async (text) => {
      if (text.includes("first message")) await gate;
      return "mock response";
    };

    await tg.simulateMessage(groupMsg("first message"));
    // Accepted before the pause, but waiting in the session queue.
    await tg.simulateMessage(groupMsg("second message, queued"));
    await tg.simulateCommand("pause", GROUP, "Shuai", undefined, "12345");
    release();
    await drainQueue(agent);

    // Turn 1 completed; the queued message was dropped at processing time.
    const allTexts = mockSdk.userContents.flat().map((b) => b.text ?? "").join("\n");
    expect(allTexts).toContain("first message");
    expect(allTexts).not.toContain("second message, queued");
    expect(tg.delivered.filter((d) => d.text === "mock response")).toHaveLength(1);

    await agent.stop();
  });

  it("a group member who is not the owner can neither pause nor resume, and hears nothing", async () => {
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);

    await tg.simulateCommand("pause", GROUP, "RandomMember", undefined, "99999");
    expect(tg.sent).toEqual([]);
    // Not paused: the owner's /pause goes through as a fresh one.
    await tg.simulateCommand("pause", GROUP, "Shuai", undefined, "12345");
    expect(tg.sent.map((m) => m.text)).toEqual([expect.stringContaining("paused")]);
    expect(tg.sent[0].text).not.toContain("already");

    await tg.simulateCommand("resume", GROUP, "AnotherMember", undefined, "77777");
    expect(tg.sent).toHaveLength(1);
    // Still paused: the owner's /pause finds it so.
    await tg.simulateCommand("pause", GROUP, "Shuai", undefined, "12345");
    expect(tg.sent[1].text).toContain("already paused");

    await agent.stop();
  });

  it("rejects /pause and /resume in DMs", async () => {
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);

    await tg.simulateCommand("pause", "12345", "TestUser");
    expect(tg.sent[0].text).toBe("⚠️ /pause only works in group chats.");

    await tg.simulateCommand("resume", "12345", "TestUser");
    expect(tg.sent[1].text).toBe("⚠️ /resume only works in group chats.");

    // DM messages still flow normally.
    tg.clearDelivered();
    await tg.simulateMessage(makeMsg({ chatId: "12345", text: "Hi" }));
    await drainQueue(agent);
    expect(tg.delivered.some((d) => d.text === "mock response")).toBe(true);

    await agent.stop();
  });

  it("reports already-paused and not-paused states", async () => {
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);

    await tg.simulateCommand("resume", GROUP, "Shuai", undefined, "12345");
    expect(tg.sent[0].text).toContain("isn't paused");

    await tg.simulateCommand("pause", GROUP, "Shuai", undefined, "12345");
    await tg.simulateCommand("pause", GROUP, "Shuai", undefined, "12345");
    expect(tg.sent[2].text).toContain("already paused");

    await agent.stop();
  });

  it("only pauses the group it was sent in", async () => {
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);

    await tg.simulateCommand("pause", GROUP, "Shuai", undefined, "12345");
    tg.clearDelivered();

    await tg.simulateMessage(makeMsg({ chatId: "-100777", text: "other group", isGroup: true, isMentioned: true }));
    await drainQueue(agent);
    expect(tg.delivered.some((d) => d.text === "mock response")).toBe(true);

    await agent.stop();
  });

  it("/status shows the paused state", async () => {
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);

    await tg.simulateCommand("pause", GROUP, "Shuai", undefined, "12345");
    tg.clearDelivered();

    await tg.simulateCommand("status", GROUP, "Shuai", undefined, "12345");
    expect(tg.sent[0].text).toContain("Paused: yes");

    await agent.stop();
  });

  it.skipIf(process.getuid?.() === 0)("a /pause, /resume, /summon or /dismiss that cannot be saved says it holds only until a restart", async () => {
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    const dataDir = join(mockConfig.tomoHome, "data");
    mkdirSync(dataDir, { recursive: true });
    chmodSync(dataDir, 0o500);
    try {
      await tg.simulateCommand("pause", GROUP, "Shuai", undefined, "12345");
      await tg.simulateCommand("resume", GROUP, "Shuai", undefined, "12345");
      await tg.simulateCommand("summon", GROUP, "Shuai", undefined, "12345");
      await tg.simulateCommand("dismiss", GROUP, "Shuai", undefined, "12345");
    } finally {
      chmodSync(dataDir, 0o700);
    }
    const notSaved = "⚠️ This could not be saved to disk, so it holds only until Tomo restarts. Tomo tries to save it again with the next messages here.";
    expect(tg.sent.map((m) => m.text)).toEqual([
      expect.stringContaining("is paused"), notSaved,
      expect.stringContaining("Tomo is back"), notSaved,
      expect.stringContaining("is now handling this group"), notSaved,
      expect.stringContaining("Handed back"), notSaved,
    ]);
    // Saved, it says nothing more.
    await tg.simulateCommand("pause", GROUP, "Shuai", undefined, "12345");
    expect(tg.sent.map((m) => m.text).slice(8)).toEqual([expect.stringContaining("is paused")]);
    await agent.stop();
  });

  it("a /pause, /resume, /summon or /dismiss over a file that could not be read says nothing is saved this run", async () => {
    const dataDir = join(mockConfig.tomoHome, "data");
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, "pauses.json"), "");
    writeFileSync(join(dataDir, "summons.json"), "");
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    await tg.simulateCommand("pause", GROUP, "Shuai", undefined, "12345");
    await tg.simulateCommand("resume", GROUP, "Shuai", undefined, "12345");
    await tg.simulateCommand("summon", GROUP, "Shuai", undefined, "12345");
    await tg.simulateCommand("dismiss", GROUP, "Shuai", undefined, "12345");
    const unreadable = "⚠️ This holds only until Tomo restarts: the file it is kept in could not be read when Tomo started, so Tomo saves nothing to it until it is fixed and Tomo restarts.";
    expect(tg.sent.map((m) => m.text)).toEqual([
      expect.stringContaining("is paused"), unreadable,
      expect.stringContaining("Tomo is back"), unreadable,
      expect.stringContaining("is now handling this group"), unreadable,
      expect.stringContaining("Handed back"), unreadable,
    ]);
    expect(readFileSync(join(dataDir, "pauses.json"), "utf-8")).toBe("");
    expect(readFileSync(join(dataDir, "summons.json"), "utf-8")).toBe("");
    await agent.stop();
  });

  it.skipIf(process.getuid?.() === 0)("the not-saved answer is the command's own: a write that succeeds before the reply does not take it back", async () => {
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    const dataDir = join(mockConfig.tomoHome, "data");
    mkdirSync(dataDir, { recursive: true });
    const realSend = tg.send.bind(tg);
    let healOnSend = false;
    // The first reply's send runs with the directory writable again and saves another change: the second reply must still say "not saved".
    tg.send = async (msg) => {
      if (healOnSend) {
        healOnSend = false;
        chmodSync(dataDir, 0o700);
        (agent as unknown as { parts: { pauses: { pause(key: string, by?: string): void } } }).parts.pauses.pause("telegram:-100999", "someone");
      }
      return realSend(msg);
    };
    chmodSync(dataDir, 0o500);
    healOnSend = true;
    try {
      await tg.simulateCommand("pause", GROUP, "Shuai", undefined, "12345");
    } finally {
      chmodSync(dataDir, 0o700);
    }
    expect(tg.sent.map((m) => m.text)).toEqual([expect.stringContaining("is paused"), expect.stringContaining("could not be saved to disk")]);
    await agent.stop();
  });

  it("an unreadable pauses.json pauses every group, the owner is told at start, and /resume lifts it in one group until a restart", async () => {
    const dataDir = join(mockConfig.tomoHome, "data");
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, "pauses.json"), "");
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    await agent.start();
    await vi.waitFor(() => expect(tg.sent.some((m) => m.chatId === "12345" && m.text.includes("could not read"))).toBe(true));
    tg.clearDelivered();

    await tg.simulateMessage(groupMsg("dropped while unknown"));
    await drainQueue(agent);
    expect(tg.delivered).toHaveLength(0);

    await tg.simulateCommand("resume", GROUP, "Shuai", undefined, "12345");
    expect(tg.sent.map((m) => m.text)).toEqual([expect.stringContaining("Tomo is back"), expect.stringContaining("could not be read when Tomo started")]);
    await tg.simulateMessage(groupMsg("answered after resume"));
    await drainQueue(agent);
    expect(tg.delivered.some((d) => d.text === "mock response")).toBe(true);
    expect(readFileSync(join(dataDir, "pauses.json"), "utf-8")).toBe("");
    await agent.stop();
  });

  it("pause state survives a daemon restart", async () => {
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    await tg.simulateCommand("pause", GROUP, "Shuai", undefined, "12345");
    await agent.stop();

    // Fresh Agent, same tomoHome — pauses.json is reloaded.
    const agent2 = new Agent();
    const tg2 = new MockChannel("telegram");
    agent2.addChannel(tg2);

    await tg2.simulateMessage(groupMsg("still ignored"));
    await drainQueue(agent2);
    expect(tg2.delivered).toHaveLength(0);

    await tg2.simulateCommand("resume", GROUP, "Shuai", undefined, "12345");
    expect(tg2.sent[0].text).toContain("Tomo is back");

    await agent2.stop();
  });
});

describe("a group command from anyone but the owner", () => {
  const GROUP = "-100555";
  const OWNER_ID = "12345";

  // Two Tomos in one group: another person's /summon, meant for their own
  // bot, must not draw "⚠️ Only the owner can summon the main session." here.
  it("is not run and gets no reply at all, whichever command it is", async () => {
    resetConfig({ identities: [ownerIdentity("shuai", { telegram: OWNER_ID })] });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    const login = withFakeLogin(agent);
    writeFileSync(agentEnv.configFilePath, JSON.stringify({ model: "claude-haiku-4-5" }, null, 2) + "\n");
    writeFileSync(agentEnv.configBackupPath, JSON.stringify({ model: "claude-sonnet-4-6" }, null, 2) + "\n");

    // The owner's own /summon in the group still works.
    await tg.simulateCommand("summon", GROUP, "Shuai", undefined, OWNER_ID);
    expect(tg.sent.map((m) => m.text)).toEqual([expect.stringContaining("main Tomo session is now handling this group")]);
    tg.clearDelivered();
    const queries = queryCallCount();

    const args: Record<string, string> = { model: "opus-1m", todo: "add Buy snacks", rewind: "1" };
    expect(CHAT_COMMAND_NAMES).toEqual(expect.arrayContaining(["summon", "dismiss", "model", "pause", "new"]));
    for (const cmd of CHAT_COMMAND_NAMES) {
      await tg.simulateCommand(cmd, GROUP, "John", args[cmd], "99999");
    }
    await tg.simulateCommand("summon", GROUP, "Unknown", undefined, undefined);
    await drainQueue(agent);

    expect(tg.sent).toEqual([]);
    expect(tg.delivered).toEqual([]);
    expect(queryCallCount()).toBe(queries);
    expect(login.start).not.toHaveBeenCalled();
    expect(readConfigFile()).toEqual({ model: "claude-haiku-4-5" });
    expect(mockConfig.sessionModelOverrides).toEqual({});

    // John's /dismiss and /pause did nothing: still summoned, not paused.
    await tg.simulateCommand("summon", GROUP, "Shuai", undefined, OWNER_ID);
    expect(tg.sent[0].text).toContain("already summoned here");
    await tg.simulateCommand("pause", GROUP, "Shuai", undefined, OWNER_ID);
    expect(tg.sent[1].text).not.toContain("already");

    await agent.stop();
  });

  it("works the same in an iMessage group, matching the owner's handle in any form", async () => {
    resetConfig({ identities: [ownerIdentity("shuai", { imessage: "+1 (555) 555-0123" })] });
    const agent = new Agent();
    const im = new MockChannel("imessage");
    agent.addChannel(im);
    const IM_GROUP = "iMessage;+;chat123456";

    await im.simulateCommand("summon", IM_GROUP, "John", undefined, "+15555550199");
    await im.simulateCommand("pause", IM_GROUP, "John", undefined, "john@example.com");
    expect(im.sent).toEqual([]);

    await im.simulateCommand("pause", IM_GROUP, "Shuai", undefined, "+15555550123");
    expect(im.sent.map((m) => m.text)).toEqual([expect.stringContaining("paused")]);
    expect(im.sent[0].text).not.toContain("already");

    await agent.stop();
  });

  it("gets no reply during a /restore restart either", async () => {
    resetConfig({ identities: [ownerIdentity("shuai", { telegram: OWNER_ID })] });
    writeFileSync(agentEnv.configFilePath, JSON.stringify({ model: "claude-haiku-4-5" }, null, 2) + "\n");
    writeFileSync(agentEnv.configBackupPath, JSON.stringify({ model: "claude-sonnet-4-6" }, null, 2) + "\n");
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);

    await tg.simulateCommand("restore", OWNER_ID, "Shuai", undefined, OWNER_ID);
    tg.clearDelivered();
    await tg.simulateCommand("status", GROUP, "John", undefined, "99999");
    expect(tg.sent).toEqual([]);
    await tg.simulateCommand("status", GROUP, "Shuai", undefined, OWNER_ID);
    expect(tg.sent.map((m) => m.text)).toEqual([expect.stringContaining("Restore is already in progress")]);

    await agent.stop();
  });

  it("is ignored too when no owner is configured", async () => {
    resetConfig({ identities: [] });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);

    await tg.simulateCommand("summon", GROUP, "John", undefined, "99999");
    await tg.simulateCommand("status", GROUP, "John", undefined, "99999");
    expect(tg.sent).toEqual([]);

    await agent.stop();
  });
});
