import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, drainQueue, expectNoChangeFor, installAgentTestHooks, makeMsg, mockSdk, resetConfig } from "./helpers/agent-harness.js";
import { log } from "../src/logger.js";
import { McpHealthMonitor, type McpHealthMonitorDeps } from "../src/agent/mcp-health.js";
import { mergeMcpStatus } from "../src/mcp/status-merge.js";
import { McpLiveStatus, sanitizeMcpConnections, scrubMcpError, scrubMcpText } from "../src/mcp/live-status.js";
import { mcpSecretLiterals } from "../src/mcp/external-config.js";
import type { ExternalMcpServerStatus } from "../src/mcp/oauth.js";
import { MCP_STATUS_MAX_SERVERS, mcpConnectionStatusPath, readMcpConnectionStatus } from "../src/mcp/connection-status-file.js";
import { config } from "../src/config.js";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { agentEnv } from "./helpers/agent-mocks.js";

installAgentTestHooks();

const messages = (fn: unknown) => (fn as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[1] as string);

describe("mergeMcpStatus", () => {
  const configured: ExternalMcpServerStatus[] = [
    { name: "docs", state: "connected", oauth: false, mounted: true },
    { name: "drive", state: "not-mounted", oauth: true, mounted: false, authRequired: true },
    { name: "mail", state: "connected", oauth: true, mounted: true, authRequired: false, expiresAt: 5_000 },
  ];

  it("takes connection state from the live session and OAuth state from tomo", () => {
    const rows = mergeMcpStatus([
      { name: "docs", status: "failed" },
      { name: "drive", status: "needs-auth" },
      { name: "mail", status: "connected" },
      { name: "tomo-internal", status: "connected" },
    ], configured);
    expect(rows).toEqual([
      // Mounted, but the SDK says failed: failed it is.
      { name: "docs", configured: true, live: "failed", action: "reconnect" },
      { name: "drive", configured: true, live: "needs-auth", oauth: { state: "login-required" }, action: "login" },
      { name: "mail", configured: true, live: "connected", oauth: { state: "ready", expiresAt: 5_000 } },
      { name: "tomo-internal", configured: false, live: "connected" },
    ]);
  });

  it("labels every row 'no live session' rather than guess, and 'unknown' when the session did not answer", () => {
    expect(mergeMcpStatus(undefined, configured).map((row) => row.live)).toEqual(["no-live-session", "no-live-session", "no-live-session"]);
    expect(mergeMcpStatus(null, configured).map((row) => row.live)).toEqual(["unknown", "unknown", "unknown"]);
    // A configured server the session does not report is not loaded there.
    expect(mergeMcpStatus([], configured)[0]).toMatchObject({ live: "not-reported" });
    // OAuth still shows without a session.
    expect(mergeMcpStatus(undefined, configured)[1]).toMatchObject({ oauth: { state: "login-required" }, action: "login" });
  });

  it("a status read never calls the SDK on a session that closed before the call", async () => {
    let alive = true;
    const call = vi.fn(async () => []);
    const status = new McpLiveStatus({ mcpServerStatus: call }, () => alive);
    const read = status.read();
    alive = false; // closes before the deferred call runs
    expect(await read).toBeNull();
    expect(call).not.toHaveBeenCalled();
    expect(await status.read()).toBeNull();
    expect(call).not.toHaveBeenCalled();
  });

  it("init's mcp_servers is sanitized like the status call", () => {
    expect(sanitizeMcpConnections([{ name: "a", status: "failed", error: "boom", config: { url: "x" } }, { name: "../b", status: "connected" }, { name: "c", status: "weird" }]))
      .toEqual([{ name: "a", status: "failed", error: "boom" }]);
    expect(sanitizeMcpConnections("nope")).toBeNull();
  });
});

describe("what a status read keeps", () => {
  it("keeps a failed server's reason as one scrubbed line, never the config", () => {
    const [row] = sanitizeMcpConnections([{ name: "docs", status: "failed", config: { headers: { Authorization: "Bearer xyz" } },
      error: "Error POSTing to https://user:pw@api.example.com/mcp?key=sk-ant-api03-abcdefghijklmnop12345 (HTTP 401):\n  Authorization: Bearer abcd1234efgh5678" }])!;
    expect(row.error).toContain("https://api.example.com/…");
    expect(row.error).not.toMatch(/user:pw|key=|sk-ant|abcd1234efgh5678/);
    expect(scrubMcpError(row.error!)).not.toMatch(/\n/);
    expect(JSON.stringify(row)).not.toContain("xyz");
  });

  it("keeps only a URL's host: a path segment can be the token", () => {
    const [row] = sanitizeMcpConnections([{ name: "docs", status: "failed", error: "GET https://mcp.example.com/v1/pathtoken0123456789/sse failed (HTTP 500)" }])!;
    expect(scrubMcpError(row.error!)).toBe("GET https://mcp.example.com/… failed (HTTP 500)");
  });

  it("scrubs configured arguments and URL segments, even past the first cut", () => {
    const literals = mcpSecretLiterals({ local: { server: { command: "node", args: ["--api-key", "argsecretvalue"] } },
      remote: { server: { type: "http", url: "https://h.example/mcp/segsecretvalue?k=querysecretvalue" } } });
    expect(scrubMcpError("bad key argsecretvalue at segsecretvalue querysecretvalue", literals)).toBe("bad key *** at *** ***");
    const [row] = sanitizeMcpConnections([{ name: "local", status: "failed", error: `${"x".repeat(3990)}argsecretvalue and more` }])!;
    expect(row.error!).toMatch(/argsec\w*…$/);
    expect(scrubMcpError(row.error!, literals, 5000)).not.toContain("argsec");
    const assigned = mcpSecretLiterals({ local: { server: { command: "node", args: ["--api-key=correcthorsebattery"] } } });
    expect(scrubMcpError("401 for correcthorsebattery", assigned)).toBe("401 for ***");
    // No scheme: `new URL` refuses it, and its token is still taken out.
    const bare = mcpSecretLiterals({ remote: { server: { type: "http", url: "h.example/mcp/segsecretvalue?k=querysecretvalue" } } });
    expect(scrubMcpError("Invalid URL h.example/mcp/segsecretvalue?k=querysecretvalue", bare)).not.toMatch(/secretvalue/);
  });

  it("removes the longest start of a configured value a cut left, whichever literal it is", () => {
    const literals = ["abcdefgh" + "x".repeat(40), "xxxxQQQQ"];
    expect(scrubMcpText(`error abcdefgh${"x".repeat(20)}…`, literals, 500)).toBe("error ***…");
  });

  it("removes a cut start of a configured value that had its whitespace collapsed", () => {
    const literal = `alpha  bravo ${"z".repeat(60)}`;
    expect(scrubMcpText(`error alpha  bravo ${"z".repeat(20)}…`, [literal], 500)).toBe("error ***…");
  });

  it("scrubs a configured value with whitespace in it, before the whitespace is collapsed", () => {
    const literals = mcpSecretLiterals({ local: { server: { command: "node", env: { PHRASE: "alpha  bravo\tcharlie" } } } });
    const [row] = sanitizeMcpConnections([{ name: "local", status: "failed", error: "bad phrase alpha  bravo\tcharlie here" }])!;
    expect(scrubMcpError(row.error!, literals)).toBe("bad phrase *** here");
    expect(scrubMcpError("bad phrase alpha bravo charlie here", literals)).toBe("bad phrase *** here");
  });

  it("scrubs configured values from a tool's description too", () => {
    const literals = mcpSecretLiterals({ docs: { server: { type: "http", url: "https://x.example", headers: { "X-Key": "plainvalue99" } } } });
    expect(scrubMcpText("Uses key plainvalue99 for\nsearch", literals, 200)).toBe("Uses key *** for search");
  });

  it("drops the reason of a server that is not failed, and bounds it", () => {
    expect(sanitizeMcpConnections([{ name: "a", status: "connected", error: "old" }])).toEqual([{ name: "a", status: "connected" }]);
    const long = sanitizeMcpConnections([{ name: "a", status: "failed", error: "x ".repeat(5000) }])![0].error!;
    expect(long.length).toBeLessThanOrEqual(4001);
    expect(scrubMcpError(long).length).toBeLessThanOrEqual(240);
  });

  it("scrubs the configured header and env values from a reason, whatever their shape", () => {
    const literals = mcpSecretLiterals({ docs: { server: { type: "http", url: "https://x", headers: { Authorization: "Token plainword" } } },
      local: { server: { command: "node", env: { PASSWORD: "hunter22" } } } });
    expect(scrubMcpError("rejected Token plainword; env hunter22", literals)).toBe("rejected *** env ***".replace("*** env", "***; env"));
  });

  it("keeps a plugin's server, its source and its tools, bounded", () => {
    const tools = Array.from({ length: 150 }, (_, i) => ({ name: `t${i}`, description: `does ${i}\nthing`, annotations: { readOnly: i === 0, destructive: i === 1 } }));
    const [row] = sanitizeMcpConnections([{ name: "plugin:demo:dice", status: "connected", source: "plugin", tools: [...tools, { name: "bad name!" }] }])!;
    expect(row).toMatchObject({ name: "plugin:demo:dice", source: "plugin" });
    expect(row.tools).toHaveLength(100);
    expect(row.tools![0]).toEqual({ name: "t0", description: "does 0\nthing", readOnly: true });
    expect(row.tools![1]).toEqual({ name: "t1", description: "does 1\nthing", destructive: true });
    expect(scrubMcpText(row.tools![0].description!)).toBe("does 0 thing");
  });
});

describe("McpHealthMonitor", () => {
  let now = 1_000_000;
  let notifyOwner: Mock<McpHealthMonitorDeps["notifyOwner"]>;
  let monitor: McpHealthMonitor;
  const failing = vi.fn(async (_server: string) => { throw new Error("still down"); });
  beforeEach(() => {
    now = 1_000_000;
    failing.mockClear();
    notifyOwner = vi.fn(async () => true);
    monitor = new McpHealthMonitor({ notifyOwner, now: () => now, intervalMs: 10 * 60_000, failuresBeforeNotice: 3 });
  });
  const failed = [{ name: "tomo-internal", status: "failed" as const }];
  const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

  it("N sessions wanting the same server reconnected make one call, and at most one per interval", async () => {
    let release!: () => void;
    const slow = vi.fn(() => new Promise<void>((resolve) => { release = resolve; }));
    const first = monitor.beforeTurn("dm:owner", failed, slow);
    const others = [monitor.beforeTurn("telegram:-1", failed, slow), monitor.beforeTurn("telegram:-2", failed, slow)];
    await Promise.all(others); // they skip it rather than run a second call alongside
    expect(slow).toHaveBeenCalledTimes(1);
    release();
    await first;
    // Within the interval nobody reconnects it again; after it, one session does.
    await monitor.beforeTurn("telegram:-1", failed, slow);
    expect(slow).toHaveBeenCalledTimes(1);
    now += 10 * 60_000;
    const again = monitor.beforeTurn("telegram:-1", failed, slow);
    release();
    await again;
    expect(slow).toHaveBeenCalledTimes(2);
  });

  it("never reconnects needs-auth, pending or disabled servers", async () => {
    await monitor.beforeTurn("dm:owner", [{ name: "a", status: "needs-auth" }, { name: "b", status: "pending" }, { name: "c", status: "disabled" }, { name: "d", status: "connected" }], failing);
    expect(failing).not.toHaveBeenCalled();
  });

  it("a hung reconnect lets the turn start after the wait, and still counts as running", async () => {
    vi.useFakeTimers();
    try {
      monitor = new McpHealthMonitor({ notifyOwner, now: () => now, intervalMs: 0, preTurnWaitMs: 20_000 });
      const hung = vi.fn(() => new Promise<void>(() => {}));
      const turn = monitor.beforeTurn("dm:owner", failed, hung);
      await vi.advanceTimersByTimeAsync(20_000);
      await turn;
      expect(messages(log.warn)).toContain("MCP reconnect still running; starting the turn anyway");
      await monitor.beforeTurn("dm:owner", failed, hung); // interval 0, but one is still in flight
      expect(hung).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  it("tells the owner after K failures in a row, once, counted only when delivered", async () => {
    monitor = new McpHealthMonitor({ notifyOwner, now: () => now, intervalMs: 0, failuresBeforeNotice: 3 });
    notifyOwner.mockResolvedValueOnce(false);
    for (let i = 0; i < 2; i++) await monitor.beforeTurn("dm:owner", failed, failing);
    await settle();
    expect(notifyOwner).not.toHaveBeenCalled();
    await monitor.beforeTurn("dm:owner", failed, failing);
    await settle();
    expect(notifyOwner).toHaveBeenCalledTimes(1); // not delivered
    await monitor.beforeTurn("telegram:-1", failed, failing); // any session counts
    await settle();
    expect(notifyOwner).toHaveBeenCalledTimes(2);
    expect(notifyOwner.mock.calls[1][0]).toContain('MCP server "tomo-internal" is down');
    await monitor.beforeTurn("dm:owner", failed, failing);
    await settle();
    expect(notifyOwner).toHaveBeenCalledTimes(2);
    // A success ends the streak; a new streak can notify again.
    expect(await monitor.reconnectNow("dm:owner", "tomo-internal", async () => {})).toBe("reconnected");
    for (let i = 0; i < 3; i++) await monitor.beforeTurn("dm:owner", failed, failing);
    await settle();
    expect(notifyOwner).toHaveBeenCalledTimes(3);
  });

  it("an explicit reconnect waits for a running one instead of overlapping it", async () => {
    let release!: () => void;
    const order: string[] = [];
    const auto = monitor.beforeTurn("dm:owner", failed, () => new Promise<void>((resolve) => { release = () => { order.push("auto done"); resolve(); }; }));
    const manual = monitor.reconnectNow("telegram:-1", "tomo-internal", async () => { order.push("manual start"); });
    await settle();
    expect(order).toEqual([]);
    release();
    await Promise.all([auto, manual]);
    expect(order).toEqual(["auto done", "manual start"]);
  });

  it("several explicit reconnects queued on one never run at the same time", async () => {
    let active = 0; let peak = 0;
    const tracked = async () => { active++; peak = Math.max(peak, active); await new Promise((resolve) => setTimeout(resolve, 5)); active--; };
    let release!: () => void;
    const auto = monitor.beforeTurn("dm:owner", failed, () => new Promise<void>((resolve) => { release = resolve; }));
    const waiting = ["a", "b", "c"].map((key) => monitor.reconnectNow(key, "tomo-internal", tracked));
    release();
    await auto;
    expect(await Promise.all(waiting)).toEqual(["reconnected", "reconnected", "reconnected"]);
    expect(peak).toBe(1);
  });

  it("an explicit reconnect that waited gives up if its session is no longer idle and reserved", async () => {
    let release!: () => void;
    const auto = monitor.beforeTurn("telegram:-1", failed, () => new Promise<void>((resolve) => { release = resolve; }));
    let allowed = true;
    const ours = vi.fn(async () => {});
    const manual = monitor.reconnectNow("dm:owner", "tomo-internal", ours, () => allowed);
    allowed = false; // e.g. its own turn started while it waited
    release();
    await auto;
    expect(await manual).toBe("busy");
    expect(ours).not.toHaveBeenCalled();
  });

  it("logs only state changes", async () => {
    monitor.observe("dm:owner", [{ name: "docs", status: "connected" }], "init");
    expect(messages(log.info)).toContain("MCP servers reported by live session");
    const before = (log.info as ReturnType<typeof vi.fn>).mock.calls.length;
    monitor.observe("dm:owner", [{ name: "docs", status: "connected" }], "status-read");
    expect((log.info as ReturnType<typeof vi.fn>).mock.calls.length).toBe(before);
    monitor.observe("dm:owner", [{ name: "docs", status: "failed" }], "status-read");
    expect(messages(log.warn)).toContain("MCP server disconnected");
    monitor.observe("dm:owner", [{ name: "docs", status: "connected" }], "status-read");
    expect(messages(log.info)).toContain("MCP server connected");
    monitor.sessionClosed("dm:owner");
    expect(messages(log.info)).toContain("MCP connections closed with live session");
  });

  it("records the last state seen per server on change: worst across sessions, kept after the session closes", async () => {
    const recorded: Array<Record<string, { state: string; since: number }>> = [];
    const m = new McpHealthMonitor({ notifyOwner, now: () => now, onServerStates: (servers) => recorded.push(servers) > 0 });
    m.observe("dm:owner", [{ name: "docs", status: "connected" }, { name: "mail", status: "pending" }], "init");
    expect(recorded).toEqual([{ docs: { state: "connected", since: 1_000_000, live: true }, mail: { state: "pending", since: 1_000_000, live: true } }]);
    // No change, no record.
    now += 1_000;
    m.observe("dm:owner", [{ name: "docs", status: "connected" }, { name: "mail", status: "pending" }], "status-read");
    expect(recorded).toHaveLength(1);
    // Another session failing it: the worst state speaks for the server.
    m.observe("telegram:-1", [{ name: "docs", status: "failed" }], "init");
    expect(recorded.at(-1)).toEqual({ docs: { state: "failed", since: 1_001_000, live: true }, mail: { state: "pending", since: 1_000_000, live: true } });
    // That session goes: back to what the remaining one sees.
    now += 1_000;
    m.sessionClosed("telegram:-1");
    expect(recorded.at(-1)?.docs).toEqual({ state: "connected", since: 1_002_000, live: true });
    // The last session goes: its last states are kept, marked not live, with when they were last seen.
    now += 1_000;
    m.sessionClosed("dm:owner");
    expect(recorded.at(-1)).toEqual({ docs: { state: "connected", since: 1_002_000, live: false, until: 1_003_000 }, mail: { state: "pending", since: 1_000_000, live: false, until: 1_003_000 } });
    // Seen again, even in the same state: a new connection, live from now.
    now += 1_000;
    const count = recorded.length;
    m.observe("dm:owner", [{ name: "mail", status: "pending" }], "init");
    expect(recorded).toHaveLength(count + 1);
    expect(recorded.at(-1)?.mail).toEqual({ state: "pending", since: 1_004_000, live: true });
    // A reconnect that worked is a change too.
    m.observe("dm:owner", [{ name: "docs", status: "failed" }], "init");
    await m.reconnectNow("dm:owner", "docs", async () => {});
    expect(recorded.at(-1)?.docs.state).toBe("connected");
  });

  it("offers a change that was not recorded again at the next observation, not on its own", () => {
    let ok = false;
    const calls: Array<Record<string, { live: boolean }>> = [];
    const m = new McpHealthMonitor({ notifyOwner, now: () => now, onServerStates: (servers) => { calls.push(servers); return ok; } });
    m.observe("dm:owner", [{ name: "docs", status: "failed" }], "init");
    m.sessionClosed("dm:owner");
    expect(calls).toHaveLength(2);
    // Nothing new, but the last write failed: the next observation writes it.
    ok = true;
    m.observe("telegram:-1", [], "init");
    expect(calls).toHaveLength(3);
    expect(calls.at(-1)?.docs.live).toBe(false);
    // Recorded: nothing more until something changes.
    m.observe("telegram:-1", [], "status-read");
    expect(calls).toHaveLength(3);
  });

  it("keeps at most MCP_STATUS_MAX_SERVERS, making room by dropping the server longest out of any session", () => {
    let last: Record<string, unknown> = {};
    const m = new McpHealthMonitor({ notifyOwner, now: () => now, onServerStates: (servers) => { last = servers; return true; } });
    const many = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => ({ name: `${prefix}${i}`, status: "connected" as const }));
    m.observe("a", many("old", 1), "init");
    now += 1_000;
    m.sessionClosed("a");
    now += 1_000;
    m.observe("b", many("live", MCP_STATUS_MAX_SERVERS - 1), "init");
    expect(Object.keys(last)).toHaveLength(MCP_STATUS_MAX_SERVERS);
    // A new one takes the closed one's place; with every one live, there is no room.
    m.observe("c", [{ name: "new", status: "failed" }], "init");
    expect(Object.keys(last)).toHaveLength(MCP_STATUS_MAX_SERVERS);
    expect(last).toHaveProperty("new");
    expect(last).not.toHaveProperty("old0");
    m.observe("d", [{ name: "newer", status: "failed" }], "init");
    expect(last).not.toHaveProperty("newer");
  });

  it("a recorder that throws costs a log line, never the observation", () => {
    const m = new McpHealthMonitor({ notifyOwner, now: () => now, onServerStates: () => { throw new Error("disk full"); } });
    expect(() => m.observe("dm:owner", [{ name: "docs", status: "failed" }], "init")).not.toThrow();
    expect(m.stateOf("dm:owner", "docs")).toBe("failed");
    expect(messages(log.warn)).toContain("Could not record the MCP connection states");
  });
});

describe("MCP reconnect in a live session", () => {
  const owner = () => resetConfig({ identities: [{ name: "shuai", channels: { telegram: "12345" }, replyPolicy: "last-active" }] });

  it("reconnects before the turn, and the turn waits for it; status reads and init never reconnect", async () => {
    owner();
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    await tg.simulateMessage(makeMsg({ chatId: "12345", senderId: "12345", text: "hello" }));
    await drainQueue(agent);

    // The SDK reporting a failure on its own (init) or on a read starts nothing.
    mockSdk.mcpStatus = [{ name: "tomo-internal", status: "connected" }, { name: "docs", status: "failed" }];
    mockSdk.queryControllers[0].pushEvent({ type: "system", subtype: "init", mcp_servers: [{ name: "docs", status: "failed" }] });
    await agent.mcpWeb.readMcpStatuses();
    await expectNoChangeFor(() => expect(mockSdk.mcpReconnects).toEqual([]));

    // A gate, not a delay: the reconnect holds until the test releases it.
    let releaseReconnect!: () => void;
    mockSdk.onMcpReconnect = () => new Promise<void>((resolve) => { releaseReconnect = resolve; });
    const sawAgain = () => mockSdk.promptsBySession.some((p) => p.text.includes("again"));
    await tg.simulateMessage(makeMsg({ chatId: "12345", senderId: "12345", text: "again" }));
    await vi.waitFor(() => expect(mockSdk.mcpReconnects).toEqual(["docs"]));
    // Serialized: while the reconnect runs, the turn's prompt has not reached the SDK.
    await expectNoChangeFor(() => expect(sawAgain()).toBe(false));
    releaseReconnect();
    await drainQueue(agent);
    expect(sawAgain()).toBe(true);
    await agent.stop();
  });

  it("the daemon writes the last states it saw for tomo doctor: names and states only, under its own pid", async () => {
    owner();
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    await tg.simulateMessage(makeMsg({ chatId: "12345", senderId: "12345", text: "hello" }));
    await drainQueue(agent);
    mockSdk.mcpStatus = [{ name: "tomo-internal", status: "connected" }, { name: "docs", status: "failed", error: "token sk-secret rejected" } as never];
    await agent.mcpWeb.readMcpStatuses();
    const path = mcpConnectionStatusPath(config.tomoHome);
    await vi.waitFor(() => expect(readMcpConnectionStatus(path)?.servers.docs?.state).toBe("failed"));
    const record = readMcpConnectionStatus(path);
    expect(record?.pid).toBe(process.pid);
    expect(record?.servers["tomo-internal"]?.state).toBe("connected");
    const { readFileSync } = await import("node:fs");
    expect(readFileSync(path, "utf8")).not.toContain("sk-secret");
    await agent.stop();
  });

  it("what the web page reads has the configured header and env values scrubbed, whatever their shape", async () => {
    owner();
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    await tg.simulateMessage(makeMsg({ chatId: "12345", senderId: "12345", text: "hello" }));
    await drainQueue(agent);
    // Values no pattern would take for a credential: only the configured literals name them.
    config.mcpServers = { docs: { server: { type: "http", url: "https://docs.example/mcp", headers: { "X-Team": "plain-header-value" }, env: { DOCS_PASS: "plain-env-value" } } } } as never;
    mockSdk.mcpStatus = [
      { name: "tomo-internal", status: "connected" },
      { name: "docs", status: "failed", error: "rejected header plain-header-value" } as never,
      { name: "wiki", status: "connected", tools: [{ name: "search", description: "uses plain-env-value to sign in" }] } as never,
    ];
    const read = await agent.mcpWeb.readMcpStatuses();
    const rows = read.flatMap((s) => s.connections ?? []);
    // Both texts are there, each without the value.
    expect(rows.find((c) => c.name === "docs")?.error).toContain("rejected header");
    expect(rows.find((c) => c.name === "wiki")?.tools?.[0]?.description).toContain("to sign in");
    expect(JSON.stringify(read)).not.toContain("plain-header-value");
    expect(JSON.stringify(read)).not.toContain("plain-env-value");
    await agent.stop();
  });

  it("the web page's OAuth states name only the servers that sign in, with a label and nothing else", () => {
    owner();
    config.mcpServers = {
      docs: { server: { type: "http", url: "https://docs.example/mcp" }, oauth: { scopes: [], tokenStoreKey: "docs" } },
      plain: { server: { type: "http", url: "https://plain.example/mcp" } },
    };
    expect(new Agent().mcpWeb.mcpOAuthStates()).toEqual([{ name: "docs", oauth: "login-required" }]);
  });

  it("a config.json that cannot be written answers an MCP edit with persist_failed, never the error", () => {
    owner();
    const agent = new Agent();
    // The folder config.json should be in is a file.
    const blocker = join(agentEnv.tmpDir, "not-a-folder");
    writeFileSync(blocker, "");
    agentEnv.configFilePath = join(blocker, "config.json");
    expect(agent.mcpWeb.editConfig({ op: "add", servers: { docs: { type: "http", url: "https://docs.example/mcp" } } } as never)).toEqual({ ok: false, error: "persist_failed" });
  });

  it("a restart from the web page is refused while the owner's turn runs", async () => {
    owner();
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    const during: string[] = [];
    mockSdk.responseFn = () => {
      during.push(agent.mcpWeb.restart());
      return "ok";
    };
    await tg.simulateMessage(makeMsg({ chatId: "12345", senderId: "12345", text: "hello" }));
    await drainQueue(agent);
    expect(during).toEqual(["busy"]);
    await agent.stop();
  });

  it("an explicit reconnect is refused while a turn runs, and a turn waits for one that is running", async () => {
    owner();
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    await tg.simulateMessage(makeMsg({ chatId: "12345", senderId: "12345", text: "hello" }));
    await drainQueue(agent);

    // A turn in flight: busy.
    let finishTurn!: () => void;
    mockSdk.responseFn = () => new Promise<string>((resolve) => { finishTurn = () => resolve("done"); });
    await tg.simulateMessage(makeMsg({ chatId: "12345", senderId: "12345", text: "long one" }));
    await vi.waitFor(() => expect(mockSdk.promptsBySession.some((p) => p.text.includes("long one"))).toBe(true));
    expect(await agent.mcpWeb.reconnectOwnerServer("docs")).toBe("busy");
    expect(mockSdk.mcpReconnects).toEqual([]);
    finishTurn();
    await drainQueue(agent);
    mockSdk.responseFn = () => "ok";

    // Idle: it runs, and a turn arriving meanwhile waits for it.
    let releaseReconnect!: () => void;
    mockSdk.onMcpReconnect = () => new Promise<void>((resolve) => { releaseReconnect = resolve; });
    const manual = agent.mcpWeb.reconnectOwnerServer("docs");
    await vi.waitFor(() => expect(mockSdk.mcpReconnects).toEqual(["docs"]));
    await tg.simulateMessage(makeMsg({ chatId: "12345", senderId: "12345", text: "during" }));
    await expectNoChangeFor(() => expect(mockSdk.promptsBySession.some((p) => p.text.includes("during"))).toBe(false), 50);
    releaseReconnect();
    expect(await manual).toBe("reconnected");
    await drainQueue(agent);
    expect(mockSdk.promptsBySession.some((p) => p.text.includes("during"))).toBe(true);
    await agent.stop();
  });
});
