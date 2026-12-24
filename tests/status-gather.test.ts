import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StartupReport } from "../src/startup-report.js";
import type { WebStatusRecord } from "../src/web/status-file.js";
import type { ImessageChecks } from "../src/channels/imsg-self-echo.js";
import type { IgnoredDms } from "../src/ignored-dms.js";
import type { SessionEntry, SessionStats } from "../src/sessions/types.js";
import type { CronJob } from "../src/cron/types.js";
import type { AutostartDrift } from "../src/cli/service.js";

// gatherStatus with everything it reads stubbed: the daemon, the session
// registry, the cron store, the web, startup, iMessage and ignored-DM records,
// the disk, autostart, and the port probe.

interface StubConfig {
  web?: { enabled: boolean; port: number };
  diskGuard: { enabled: boolean; path?: string; lowFreeGB: number; criticalFreeGB: number };
  tomoHome: string;
  telegramToken?: string;
  owner?: { name: string; telegram: string[]; imessage: string[] };
}
interface Stubs {
  config: StubConfig;
  imessage: boolean;
  daemon: { pid: number | null; uptimeMs: number | null };
  sessions: Array<Partial<SessionEntry> & { channelKey: string; unlinkedAt: number | null; lastActiveAt: number }>;
  cron: { jobs: CronJob[]; unreadablePath?: string };
  web: WebStatusRecord | null;
  free: number | null;
  startup: StartupReport | null;
  checks: ImessageChecks | null;
  ignored: IgnoredDms;
  drift: "throw" | AutostartDrift | null;
  listening: boolean;
  probed: number[];
}
const s = vi.hoisted(() => ({ stubs: undefined as unknown as Stubs }));

vi.mock("../src/config.js", () => ({
  get config() { return s.stubs.config; },
  configIssues: ["an issue"],
  imessageConfigured: () => s.stubs.imessage,
}));
vi.mock("../src/cli/service.js", () => ({
  checkAutostartDrift: () => { if (s.stubs.drift === "throw") throw new Error("plist unreadable"); return s.stubs.drift; },
  isAutostartEnabled: () => true,
}));
vi.mock("../src/cli/status-info.js", () => ({ getDaemonStatus: () => s.stubs.daemon }));
vi.mock("../src/sessions/store.js", () => ({ SessionStore: class { listAllSessions() { return s.stubs.sessions; } } }));
vi.mock("../src/cron/store.js", () => ({ CronStore: class {} }));
vi.mock("../src/cli/cron-errors.js", () => ({ readCronJobsSafely: () => s.stubs.cron }));
vi.mock("../src/web/status-file.js", () => ({ readWebStatus: () => s.stubs.web }));
vi.mock("../src/disk-guard.js", async (importOriginal) => ({ ...await importOriginal<typeof import("../src/disk-guard.js")>(), freeBytesAt: () => s.stubs.free }));
vi.mock("../src/startup-report.js", async (importOriginal) => ({ ...await importOriginal<typeof import("../src/startup-report.js")>(), readStartupReport: () => s.stubs.startup }));
vi.mock("../src/channels/imsg-self-echo.js", async (importOriginal) => ({ ...await importOriginal<typeof import("../src/channels/imsg-self-echo.js")>(), readImessageChecks: () => s.stubs.checks }));
vi.mock("../src/ignored-dms.js", async (importOriginal) => ({ ...await importOriginal<typeof import("../src/ignored-dms.js")>(), readIgnoredDms: () => s.stubs.ignored }));
vi.mock("node:net", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:net")>(),
  connect: ({ port }: { port: number }) => {
    s.stubs.probed.push(port);
    const socket = Object.assign(new EventEmitter(), { destroy: () => {}, setTimeout: () => {} });
    queueMicrotask(() => socket.emit(s.stubs.listening ? "connect" : "error", new Error("refused")));
    return socket;
  },
}));

const { gatherStatus } = await import("../src/cli/status.js");

const NOW = Date.now();
const GIB = 1024 ** 3;
const startup = (over: Partial<StartupReport>): StartupReport => ({ pid: 7, startedAt: NOW - 1000, updatedAt: NOW - 500, state: "running", channels: {}, ...over });
const webRecord = (over: Partial<WebStatusRecord>): WebStatusRecord => ({ state: "running", port: 4100, targetPort: 4200, pid: 9, restarts: 0, nextRetryAt: null, lastError: null, daemonPid: 7, updatedAt: NOW, ...over });
const job = (over: Partial<CronJob>): CronJob => ({ id: "j", name: "job", enabled: true, schedule: { kind: "every", everyMs: 60_000 }, message: "m", sessionKey: "dm:alice", deleteAfterRun: false, createdAt: 0, nextRunAt: null, lastRunAt: null, lastStatus: null, ...over });
const stats = (contextUsed: number, contextMax: number, totalQueries: number, totalCostUsd: number): SessionStats => ({ totalQueries, totalCostUsd, totalInputTokens: 0, totalOutputTokens: 0, totalCacheReadTokens: 0, totalCacheCreationTokens: 0, contextUsed, contextMax });

beforeEach(() => {
  s.stubs = {
    config: { diskGuard: { enabled: false, lowFreeGB: 5, criticalFreeGB: 1 }, tomoHome: "tomo-home" },
    imessage: false,
    daemon: { pid: null, uptimeMs: null },
    sessions: [],
    cron: { jobs: [] },
    web: null,
    free: null,
    startup: null,
    checks: null,
    ignored: { telegram: [] },
    drift: null,
    listening: false,
    probed: [],
  };
});

describe("gatherStatus", () => {
  it("reports a stopped Tomo with nothing configured", async () => {
    const report = await gatherStatus();
    expect(report).toEqual({
      version: report.version,
      daemon: { pid: null, uptimeMs: null, autostart: true },
      configIssues: ["an issue"],
      channels: [{ name: "telegram", configured: false }, { name: "imessage", configured: false }],
      sessions: [],
      cron: { total: 0, enabled: 0, failing: 0, upcoming: [] },
    });
    expect(s.stubs.probed).toEqual([]);
  });

  it("lists live sessions newest first, with their context share, queries and cost", async () => {
    s.stubs.sessions = [
      { channelKey: "old", unlinkedAt: null, lastActiveAt: 1 },
      { channelKey: "gone", unlinkedAt: 5, lastActiveAt: 9 },
      { channelKey: "new", unlinkedAt: null, lastActiveAt: 3, stats: stats(50, 200, 4, 1.5) },
      { channelKey: "nomax", unlinkedAt: null, lastActiveAt: 2, stats: stats(50, 0, 1, 0) },
    ];
    expect((await gatherStatus()).sessions).toEqual([
      { key: "new", contextPct: 25, queries: 4, costUsd: 1.5 },
      { key: "nomax", contextPct: 0, queries: 1, costUsd: 0 },
      { key: "old", contextPct: 0, queries: 0, costUsd: 0 },
    ]);
  });

  it("counts scheduled tasks and lists the enabled ones due soonest", async () => {
    s.stubs.cron = {
      jobs: [
        job({ name: "later", nextRunAt: 300 }),
        job({ name: "off", enabled: false, nextRunAt: 100 }),
        job({ name: "soon", nextRunAt: 200, lastStatus: "error" }),
        job({ name: "unscheduled", nextRunAt: null }),
      ],
      unreadablePath: "jobs.json",
    };
    expect((await gatherStatus()).cron).toEqual({
      unreadable: "jobs.json", total: 4, enabled: 3, failing: 1,
      upcoming: [{ name: "soon", nextRunAt: 200 }, { name: "later", nextRunAt: 300 }],
    });
  });

  describe("the web UI", () => {
    beforeEach(() => { s.stubs.config.web = { enabled: true, port: 4300 }; });

    it("names the configured port and probes nothing while Tomo is stopped", async () => {
      s.stubs.web = webRecord({});
      expect((await gatherStatus()).web).toEqual({ port: 4300, listening: null, record: null });
      expect(s.stubs.probed).toEqual([]);
    });

    it("takes the port from the running daemon's record: bound, else the one it is trying", async () => {
      s.stubs.daemon = { pid: 7, uptimeMs: 10 };
      s.stubs.listening = true;
      s.stubs.web = webRecord({});
      expect((await gatherStatus()).web).toEqual({ port: 4100, listening: true, record: s.stubs.web });
      s.stubs.listening = false;
      s.stubs.web = webRecord({ port: null });
      expect((await gatherStatus()).web).toEqual({ port: 4200, listening: false, record: s.stubs.web });
      expect(s.stubs.probed).toEqual([4100, 4200]);
    });

    it("ignores a record another daemon wrote", async () => {
      s.stubs.daemon = { pid: 8, uptimeMs: 10 };
      s.stubs.web = webRecord({});
      expect((await gatherStatus()).web).toEqual({ port: 4300, listening: false, record: null });
    });

    it("is left out when the web is off", async () => {
      s.stubs.config.web = { enabled: false, port: 4300 };
      expect(await gatherStatus()).not.toHaveProperty("web");
    });
  });

  it("reads the disk the guard watches, and says nothing when it cannot be read", async () => {
    s.stubs.config.diskGuard = { enabled: true, path: "watched", lowFreeGB: 5, criticalFreeGB: 1 };
    s.stubs.free = 3 * GIB;
    expect((await gatherStatus()).disk).toEqual({ level: "low", freeBytes: 3 * GIB, lowFreeGB: 5, criticalFreeGB: 1 });
    s.stubs.config.diskGuard = { enabled: true, lowFreeGB: 5, criticalFreeGB: 1 };
    s.stubs.free = 0.5 * GIB;
    expect((await gatherStatus()).disk).toMatchObject({ level: "critical" });
    s.stubs.free = null;
    expect(await gatherStatus()).not.toHaveProperty("disk");
  });

  describe("the startup report", () => {
    it("gives the running daemon's channel health, missing MCP variables and previous exit", async () => {
      s.stubs.daemon = { pid: 7, uptimeMs: 10 };
      s.stubs.config.telegramToken = "t";
      const previousExit = { state: "crashed" as const, pid: 6, at: NOW - 9000 };
      s.stubs.startup = startup({ channels: { telegram: { state: "up", since: 1 } }, mcpMissingEnv: { gh: ["GH_TOKEN"] }, previousExit });
      const report = await gatherStatus();
      expect(report.channels).toEqual([
        { name: "telegram", configured: true, health: { state: "up", since: 1 } },
        { name: "imessage", configured: false },
      ]);
      expect(report.mcpMissingEnv).toEqual({ gh: ["GH_TOKEN"] });
      expect(report.previousExit).toEqual(previousExit);
      expect(report).not.toHaveProperty("lastExit");
    });

    it("ignores a report another process wrote while Tomo runs", async () => {
      s.stubs.daemon = { pid: 8, uptimeMs: 10 };
      s.stubs.startup = startup({ state: "crashed", channels: { telegram: { state: "up", since: 1 } }, mcpMissingEnv: { gh: ["X"] } });
      const report = await gatherStatus();
      expect(report.channels[0]).not.toHaveProperty("health");
      expect(report).not.toHaveProperty("mcpMissingEnv");
      expect(report).not.toHaveProperty("lastExit");
    });

    it("says why the last run ended when Tomo is stopped, with or without a problem", async () => {
      const problem = { reason: "bad token" };
      s.stubs.startup = startup({ state: "failed", problem, waitingForFix: true, channels: { imessage: { state: "starting" } } });
      expect((await gatherStatus()).lastExit).toEqual({ state: "failed", at: NOW - 500, problem, channels: { imessage: { state: "starting" } }, waitingForFix: true });
      s.stubs.startup = startup({ state: "running" });
      expect((await gatherStatus()).lastExit).toEqual({ state: "vanished", at: NOW - 500, channels: {} });
      s.stubs.startup = startup({ state: "stopped" });
      expect(await gatherStatus()).not.toHaveProperty("lastExit");
    });
  });

  it("shows the iMessage checks only while Tomo runs with iMessage set up, and only when they found something", async () => {
    const found: ImessageChecks = { ownerAddressOnThisMac: { address: "a@b.c", lastSeenAt: 1 }, echoesIgnored: null, updatedAt: 1 };
    s.stubs.checks = found;
    s.stubs.imessage = true;
    expect(await gatherStatus()).not.toHaveProperty("imessageChecks");
    s.stubs.daemon = { pid: 7, uptimeMs: 10 };
    expect((await gatherStatus()).imessageChecks).toEqual(found);
    s.stubs.checks = { ownerAddressOnThisMac: null, echoesIgnored: { count: 2, lastAt: 1 }, updatedAt: 1 };
    expect((await gatherStatus()).imessageChecks).toEqual(s.stubs.checks);
    s.stubs.checks = { ownerAddressOnThisMac: null, echoesIgnored: null, updatedAt: 1 };
    expect(await gatherStatus()).not.toHaveProperty("imessageChecks");
    s.stubs.imessage = false;
    s.stubs.checks = found;
    expect(await gatherStatus()).not.toHaveProperty("imessageChecks");
  });

  it("lists Telegram DMs ignored in the last day from anyone but the owner, with Telegram set up", async () => {
    s.stubs.config.owner = { name: "alice", telegram: ["111"], imessage: [] };
    s.stubs.ignored = { telegram: [{ id: "111", lastSeenAt: NOW }, { id: "222", lastSeenAt: NOW }, { id: "333", lastSeenAt: NOW - 25 * 3_600_000 }] };
    expect(await gatherStatus()).not.toHaveProperty("ignoredTelegramDms");
    s.stubs.config.telegramToken = "t";
    expect((await gatherStatus()).ignoredTelegramDms).toEqual([{ id: "222", lastSeenAt: NOW }]);
    s.stubs.ignored = { telegram: [{ id: "111", lastSeenAt: NOW }] };
    expect(await gatherStatus()).not.toHaveProperty("ignoredTelegramDms");
  });

  it("reports autostart drift, and nothing when the comparison fails", async () => {
    s.stubs.drift = { plistPath: "plist", differences: ["older"], reinstallCommand: "tomo autostart on" };
    expect((await gatherStatus()).autostartDrift).toEqual(s.stubs.drift);
    s.stubs.drift = "throw";
    expect(await gatherStatus()).not.toHaveProperty("autostartDrift");
  });
});
