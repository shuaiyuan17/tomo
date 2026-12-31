import type { WebMachine } from "../src/web/protocol.js";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import type { Channel } from "../src/channels/types.js";

// Exercise the actual foreground start command while replacing external
// transports/schedulers. Every runtime path belongs to this disposable root.
const fixture = await vi.hoisted(async () => {
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  return { root: join(tmpdir(), `tomo-web-startup-${process.pid}-${Math.random().toString(36).slice(2)}`),
    enabled: true, constructionFails: false, registered: [] as Channel[], messages: [] as string[], warnings: [] as unknown[], errors: [] as unknown[],
    /** The package's defaults folder looks missing (package-files.ts). */
    defaultsMissing: false,
    /** How this Tomo was installed (install-kind.ts). */
    install: { kind: "source" } as import("../src/install-kind.js").Install,
    /** Telegram configured beside the web UI; off, the web UI is the only channel. */
    telegram: true,
    /** Where the agent reports each channel's health: the start's report. */
    health: undefined as undefined | ((name: string, health: import("../src/startup-report.js").ChannelHealth) => void),
    /** What the agent was asked to tell the owner. */
    ownerNotices: [] as string[],
    /** "<part> start" / "<part> stop", in call order. */
    lifecycle: [] as string[],
    /** The part whose stop throws, if any. */
    failingStop: null as string | null,
    /** Called while the agent is being built, before the full signal handler exists. */
    duringStartup: null as null | (() => void),
    /** A stand-in class that only records being started and stopped. */
    part(name: string) {
      return class {
        start() { fixture.lifecycle.push(`${name} start`); }
        stop() {
          if (fixture.failingStop === name) throw new Error(`synthetic ${name} stop failure`);
          fixture.lifecycle.push(`${name} stop`);
        }
      };
    } };
});
const assertChannels = vi.hoisted(() => vi.fn());
vi.mock("../src/runtime-paths.js", () => ({ defaultRuntimePaths: {
  tomoHome: fixture.root, pidFile: `${fixture.root}/tomo.pid`, watchSocketPath: `${fixture.root}/watch.sock`,
  ignoredEnvOverrides: [],
} }));
vi.mock("../src/config.js", () => ({
  config: { get web() { return { enabled: fixture.enabled, port: 0 }; },
    owner: { name: "owner", telegram: ["test-owner"], imessage: [] },
    tomoHome: fixture.root, dbPath: `${fixture.root}/scheduler-db/data/tomo.db`, workspaceDir: `${fixture.root}/workspace`, sessionsDir: `${fixture.root}/sessions`,
    sdkSessionsDir: `${fixture.root}/sdk`, logsDir: `${fixture.root}/logs`, get telegramToken() { return fixture.telegram ? "synthetic-token" : ""; },
    metrics: { enabled: false }, continuity: true,
    logs: { maxSizeMB: 50, keep: 5 }, diskGuard: { enabled: false, lowFreeGB: 8, criticalFreeGB: 3, checkMinutes: 5, path: null },
    backup: { dir: `${fixture.root}/unmounted-disk/backups`, error: null },
  },
  assertSetUp: () => {}, configFileUnreadable: () => false, assertConfigValid: () => {}, assertAuthConfigured: () => {}, assertChannelsConfigured: assertChannels,
  ignoredEnvOverrideNames: [], ignoredEnvOverridesNotice: () => "",
  retiredConfigKeys: [], retiredConfigNotice: () => undefined, unknownConfigKeys: () => [], unknownConfigNotice: () => undefined,
  mcpMissingEnvVars: {}, mcpMissingEnvNotice: () => undefined, mcpConfigFingerprints: {},
}));
vi.mock("../src/logger.js", () => ({ log: { info: (message: string) => fixture.messages.push(message), warn: (...args: unknown[]) => fixture.warnings.push(args.at(-1)), error: (...args: unknown[]) => fixture.errors.push(args.at(-1)), debug: () => {} }, configureLogRotation: () => {} }));
vi.mock("../src/process-handlers.js", () => ({ installBootstrapErrorHandlers: () => {}, installProcessErrorHandlers: () => {}, raiseFatal: (err: unknown) => { throw err; }, exitProcess: (code: number) => process.exit(code) }));
vi.mock("../src/agent.js", () => ({ Agent: class {
  prepareOwner() { fixture.duringStartup?.(); }
  setChannelHealthListener(listener: NonNullable<typeof fixture.health>) { fixture.health = listener; }
  async notifyOwner(text: string) { fixture.ownerNotices.push(String(text)); return true; }
  webSubsessions() { return undefined; }
  webSpaces() { return undefined; }
  webQuestions() { return undefined; }
  onSubsessionsChanged() { return () => {}; }
  setQuotaRefresh() { fixture.lifecycle.push("quota refresh set"); }
  setVoiceReplier() { /* voice replies: not exercised here */ }
  setTaskSource() { fixture.lifecycle.push("task source set"); }
  recordedWebRequests() { fixture.lifecycle.push("web requests read"); return new Set<string>(); }
  noteInterruptedWebRequests() {}
  addChannel(channel: Channel) { fixture.registered.push(channel); channel.onMessage(async () => true); }
  // The real channel start: its health reports are what the startup report says.
  async start() {
    fixture.lifecycle.push("agent start");
    const { startChannels } = await import("../src/agent/channel-starter.js");
    await startChannels(fixture.registered, { onHealth: (name, health) => fixture.health?.(name, health) });
  }
  async stop() { await Promise.resolve(); fixture.lifecycle.push("agent stop"); }
} }));
vi.mock("../src/channels/index.js", () => ({ TelegramChannel: class { name = "telegram"; onMessage() {} async start() {} async stop() {} } }));
vi.mock("../src/web/supervisor.js", async (original) => {
  const real = await original<typeof import("../src/web/supervisor.js")>();
  return { WebSupervisor: class extends real.WebSupervisor {
    constructor(...args: ConstructorParameters<typeof real.WebSupervisor>) {
      if (fixture.constructionFails) throw new Error("synthetic construction failure");
      super(args[0], { ...args[1], assetsDir: `${fixture.root}/assets` }, args[2]);
    }
  } };
});
// The notice's wait, short: the test waits for the decision, not for the clock.
vi.mock("../src/cli/web-notice.js", async (original) => ({ ...await original<typeof import("../src/cli/web-notice.js")>(), WEB_NOTICE_WAIT_MS: 20 }));
vi.mock("../src/package-files.js", async (original) => {
  const real = await original<typeof import("../src/package-files.js")>();
  return { ...real, get BUNDLED_DEFAULTS_DIR() { return fixture.defaultsMissing ? `${fixture.root}/no-defaults` : real.BUNDLED_DEFAULTS_DIR; } };
});
vi.mock("../src/install-kind.js", async (original) => {
  const real = await original<typeof import("../src/install-kind.js")>();
  return { ...real, get INSTALL() { return fixture.install; }, reinstallTarget: (style: Parameters<typeof real.reinstallTarget>[0]) => real.reinstallTarget(style, fixture.install) };
});
vi.mock("../src/cron/scheduler.js", () => ({ CronScheduler: class extends fixture.part("cron") {} }));
vi.mock("../src/cron/store.js", async (original) => ({ ...await original<typeof import("../src/cron/store.js")>(), CronStore: class {} }));
vi.mock("../src/mcp/pet-scheduler.js", () => ({ PetScheduler: class extends fixture.part("pets") {} }));
vi.mock("../src/continuity.js", () => ({ ContinuityRunner: class extends fixture.part("continuity") {} }));
vi.mock("../src/version.js", () => ({ VersionChecker: class extends fixture.part("version") {}, getCurrentVersion: () => "test" }));
vi.mock("../src/lcm/runner.js", () => ({ RollupRunner: class extends fixture.part("rollup") {} }));
vi.mock("../src/memory/verify.js", () => ({ MemoryVerifyScheduler: class extends fixture.part("memory-verify") {}, memoryVerifyDue: () => false, tidyVerifyRows: () => ({ gaveUp: 0, agedOut: 0 }), runMemoryVerify: async () => undefined }));
vi.mock("../src/memory/verify-wiring.js", () => ({ configuredVerifyDeps: () => ({}), verifyOwnerKey: () => undefined }));
// The real home watches the workspace with fs.watch. On macOS closing one blocks the
// whole thread until FSEvents answers, measured at 2 to 3.5 s on a loaded machine,
// and every test here starts a home that nothing stops, on a folder afterEach deletes.
vi.mock("../src/home/service.js", async (original) => ({ ...await original<typeof import("../src/home/service.js")>(), HomeService: class extends fixture.part("home") {
  attachWeb() {}
  refresh() {}
} }));
vi.mock("../src/watch/server.js", () => ({ WatchServer: class extends fixture.part("watch") {} }));
vi.mock("../src/disk-guard.js", async (original) => ({ ...await original<typeof import("../src/disk-guard.js")>(), DiskGuard: class extends fixture.part("disk") {} }));
vi.mock("../src/watch/snapshot.js", () => ({ buildWatchSnapshot: () => ({}) }));
vi.mock("../src/restart-request.js", () => ({ sweepStaleRestartRequests: () => {} }));
vi.mock("../src/voice/reply.js", async (original) => ({ ...await original<typeof import("../src/voice/reply.js")>(), SayVoiceSynthesizer: class {
  startSweeping() { fixture.lifecycle.push("voice-sweep start"); }
  stopSweeping() { fixture.lifecycle.push("voice-sweep stop"); }
} }));

import { startCommand } from "../src/cli/start.js";
import { openTomoDb } from "../src/db/index.js";
import { readStartupReport, startupReportPath } from "../src/startup-report.js";
import { watchBus } from "../src/watch/bus.js";
const WEB_UNAVAILABLE = "Web UI unavailable; messaging channels remain active.";
// A start here spawns the real web process, which compiles its TypeScript through tsx on the way up:
// up to 1.6 s alone and 3 s on a loaded machine, past the default five on a runner four times slower.
vi.setConfig({ testTimeout: 30_000 });
const initialSigint = process.listeners("SIGINT");
const initialSigterm = process.listeners("SIGTERM");
const initialSighup = process.listeners("SIGHUP");
const initialExit = process.listeners("exit");
beforeEach(() => {
  mkdirSync(fixture.root, { recursive: true }); fixture.enabled = true; fixture.constructionFails = false;
  mkdirSync(`${fixture.root}/assets`, { recursive: true });
  writeFileSync(`${fixture.root}/assets/index.html`, "<!doctype html><title>Tomo — Conversation</title>");
  fixture.defaultsMissing = false; fixture.install = { kind: "source" }; fixture.health = undefined; fixture.telegram = true;
  fixture.registered = []; fixture.messages = []; fixture.warnings = []; fixture.errors = []; fixture.lifecycle = []; fixture.failingStop = null; fixture.duringStartup = null; fixture.ownerNotices = []; assertChannels.mockClear(); watchBus.reset();
});
afterEach(async () => {
  for (const channel of fixture.registered) await channel.stop();
  for (const listener of process.listeners("SIGINT")) if (!initialSigint.includes(listener)) process.removeListener("SIGINT", listener);
  for (const listener of process.listeners("SIGTERM")) if (!initialSigterm.includes(listener)) process.removeListener("SIGTERM", listener);
  for (const listener of process.listeners("SIGHUP")) if (!initialSighup.includes(listener)) process.removeListener("SIGHUP", listener);
  for (const listener of process.listeners("exit")) if (!initialExit.includes(listener)) process.removeListener("exit", listener);
  rmSync(fixture.root, { recursive: true, force: true });
});
afterAll(() => watchBus.reset());

it("automatically serves the local web UI from tomo start and retains messaging startup validation", async () => {
  await startCommand.parseAsync(["--foreground"], { from: "user" });
  expect(assertChannels).toHaveBeenCalledOnce();
  expect(fixture.registered.map((channel) => channel.name)).toEqual(["telegram", "web"]);
  const message = fixture.messages.find((line) => typeof line === "string" && line.startsWith("Web UI: http://"));
  expect(message).toBeDefined();
  const response = await fetch(message!.slice("Web UI: ".length));
  expect(response.status).toBe(200); expect(await response.text()).toContain("Tomo — Conversation");
  // The web block is wrapped in a catch that only warns: a throw anywhere in it must not pass here.
  expect(fixture.warnings).not.toContain(WEB_UNAVAILABLE);
  expect(fixture.lifecycle).toEqual(expect.arrayContaining(["quota refresh set", "task source set", "web requests read"]));
});
it("starts every background part, and on SIGTERM stops each of them before the agent, then exits", async () => {
  const exit = vi.spyOn(process, "exit").mockImplementation((() => { fixture.lifecycle.push("exit"); }) as () => never);
  try {
    await startCommand.parseAsync(["--foreground"], { from: "user" });
    const parts = ["continuity", "version", "rollup", "memory-verify", "disk", "cron", "pets", "watch", "voice-sweep", "home"];
    expect(fixture.lifecycle.filter((line) => line.endsWith(" start")).sort()).toEqual([...parts, "agent"].map((name) => `${name} start`).sort());
    // Jobs may fire the moment a scheduler starts, so the agent is up first.
    for (const name of ["cron", "pets", "memory-verify"]) expect(fixture.lifecycle.indexOf(`${name} start`)).toBeGreaterThan(fixture.lifecycle.indexOf("agent start"));

    fixture.lifecycle = [];
    const added = process.listeners("SIGTERM").filter((listener) => !initialSigterm.includes(listener));
    expect(added).toHaveLength(1);
    (added[0] as () => void)();
    await vi.waitFor(() => expect(fixture.lifecycle).toContain("exit"));
    expect(fixture.lifecycle.slice(-2)).toEqual(["agent stop", "exit"]);
    expect(fixture.lifecycle.slice(0, -2).sort()).toEqual(parts.map((name) => `${name} stop`).sort());
  } finally { exit.mockRestore(); }
});
it("on SIGTERM, a part whose stop throws is logged, and the agent still stops before the exit", async () => {
  const exit = vi.spyOn(process, "exit").mockImplementation((() => { fixture.lifecycle.push("exit"); }) as () => never);
  try {
    await startCommand.parseAsync(["--foreground"], { from: "user" });
    fixture.lifecycle = [];
    fixture.failingStop = "watch";
    const added = process.listeners("SIGTERM").filter((listener) => !initialSigterm.includes(listener));
    (added[0] as () => void)();
    await vi.waitFor(() => expect(fixture.lifecycle).toContain("exit"));
    expect(fixture.lifecycle.slice(-2)).toEqual(["agent stop", "exit"]);
    expect(fixture.errors).toContain("A part of Tomo failed to stop; stopping the agent anyway");
    expect(exit).toHaveBeenCalledWith(0);
  } finally { exit.mockRestore(); }
});
it("imports the old jobs file at start, and hands the web process the scheduler's database path explicitly", async () => {
  // A path no homedir()-based default could produce: the web process can only
  // read this job if the daemon passed its database path through init. Left
  // as an old jobs file, so the start's import has to bring it in first.
  mkdirSync(`${fixture.root}/scheduler-db/data/cron`, { recursive: true });
  writeFileSync(`${fixture.root}/scheduler-db/data/cron/jobs.json`, JSON.stringify({ version: 1, revision: 1, jobs: [{ id: "job-1", name: "Startup chain job",
    enabled: true, schedule: { kind: "every", everyMs: 60_000 }, message: "x", sessionKey: "dm:owner", deleteAfterRun: false,
    createdAt: 1, nextRunAt: 2, lastRunAt: null, lastStatus: null }] }));
  await startCommand.parseAsync(["--foreground"], { from: "user" });
  const link = fixture.messages.find((line) => typeof line === "string" && line.startsWith("Web UI: http://"))!.slice("Web UI: ".length);
  const url = new URL(link);
  const headers = { "x-tomo-request": "1", "sec-fetch-site": "same-origin" };
  const boot = await fetch(`${url.origin}/api/v1/bootstrap${url.search}`, { headers });
  expect(boot.status).toBe(200);
  const cookie = boot.headers.getSetCookie()[0].split(";")[0];
  // The web process can only know of this folder from the daemon: it is not there, so its disk is listed as unread.
  const machine = await (await fetch(`${url.origin}/api/v1/machine`, { headers: { ...headers, cookie } })).json() as WebMachine;
  expect(machine.volumes).toContainEqual({ name: null, roles: ["backup"], totalBytes: null, usedBytes: null, freeBytes: null });
  const cron = await fetch(`${url.origin}/api/v1/cron`, { headers: { ...headers, cookie } });
  expect(cron.status).toBe(200);
  expect((await cron.json() as { jobs: Array<{ name: string }> }).jobs.map((job) => job.name)).toEqual(["Startup chain job"]);
});
it("omits the UI when disabled", async () => {
  fixture.enabled = false;
  await startCommand.parseAsync(["--foreground"], { from: "user" });
  expect(fixture.registered.map((channel) => channel.name)).toEqual(["telegram"]);
});
it("continues starting messaging when optional web construction fails", async () => {
  fixture.constructionFails = true;
  await expect(startCommand.parseAsync(["--foreground"], { from: "user" })).resolves.toBeDefined();
  expect(fixture.warnings).toContain(WEB_UNAVAILABLE);
  expect(fixture.registered.map((channel) => channel.name)).toEqual(["telegram"]);
});
it("still refuses startup without an existing messaging channel", async () => {
  assertChannels.mockImplementationOnce(() => { throw new Error("No messaging channel"); });
  const exit = vi.spyOn(process, "exit").mockImplementation(() => { throw new Error("startup refused"); });
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await expect(startCommand.parseAsync(["--foreground"], { from: "user" })).rejects.toThrow("startup refused");
    expect(fixture.registered).toEqual([]);
  } finally { exit.mockRestore(); error.mockRestore(); }
});
it("on a second SIGTERM while stopping (tomo restart under launchd sends two), stops once", async () => {
  const exit = vi.spyOn(process, "exit").mockImplementation((() => { fixture.lifecycle.push("exit"); }) as () => never);
  try {
    await startCommand.parseAsync(["--foreground"], { from: "user" });
    fixture.lifecycle = [];
    const [onSigterm] = process.listeners("SIGTERM").filter((listener) => !initialSigterm.includes(listener)) as Array<() => void>;
    onSigterm();
    onSigterm();
    await vi.waitFor(() => expect(fixture.lifecycle).toContain("exit"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fixture.lifecycle.filter((line) => line === "agent stop")).toHaveLength(1);
    expect(exit).toHaveBeenCalledOnce();
  } finally { exit.mockRestore(); }
});
// A foreground run whose terminal closes: Node's default for SIGHUP is to die with no cleanup.
it("a signal during startup releases the pid file and records a stop", async () => {
  const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => { fixture.lifecycle.push(`exit ${code}`); }) as () => never);
  try {
    fixture.duringStartup = () => {
      const added = process.listeners("SIGTERM").filter((listener) => !initialSigterm.includes(listener)) as Array<() => void>;
      expect(added).toHaveLength(1);
      added[0]!();
      expect(existsSync(`${fixture.root}/tomo.pid`)).toBe(false);
      expect(readStartupReport(startupReportPath(fixture.root))?.state).toBe("stopped");
    };
    await startCommand.parseAsync(["--foreground"], { from: "user" });
    expect(fixture.lifecycle).toContain("exit 0");
    // Once started, only the full handler is left.
    expect(process.listeners("SIGTERM").filter((listener) => !initialSigterm.includes(listener))).toHaveLength(1);
  } finally { exit.mockRestore(); }
});
it("on SIGHUP stops as on SIGTERM", async () => {
  const exit = vi.spyOn(process, "exit").mockImplementation((() => { fixture.lifecycle.push("exit"); }) as () => never);
  try {
    await startCommand.parseAsync(["--foreground"], { from: "user" });
    fixture.lifecycle = [];
    const added = process.listeners("SIGHUP").filter((listener) => !initialSighup.includes(listener)) as Array<() => void>;
    expect(added).toHaveLength(1);
    added[0]!();
    await vi.waitFor(() => expect(fixture.lifecycle).toContain("exit"));
    expect(fixture.lifecycle.slice(-2)).toEqual(["agent stop", "exit"]);
  } finally { exit.mockRestore(); }
});
it("refuses to start on a database a newer Tomo migrated, and says so in the startup report", async () => {
  const dbPath = `${fixture.root}/scheduler-db/data/tomo.db`;
  mkdirSync(`${fixture.root}/scheduler-db/data`, { recursive: true });
  const db = openTomoDb(dbPath);
  db.exec("PRAGMA user_version = 9999");
  db.close();
  const exit = vi.spyOn(process, "exit").mockImplementation(() => { throw new Error("startup refused"); });
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await expect(startCommand.parseAsync(["--foreground"], { from: "user" })).rejects.toThrow("startup refused");
    expect(fixture.registered).toEqual([]);
    const report = readStartupReport(startupReportPath(fixture.root));
    expect(report?.state).toBe("failed");
    expect(report?.problem).toMatchObject({ setup: true, reason: expect.stringContaining("was written by a newer Tomo (schema version 9999"),
      fix: "Install the newer Tomo again (`npm install -g tomo-ai`), then `tomo restart`. To go back to this version, first export the data with the newer one (`tomo db export`)." });
  } finally { exit.mockRestore(); error.mockRestore(); }
});
it("after a run that was killed, carries how it ended into the new report and tells the owner once", async () => {
  mkdirSync(`${fixture.root}/data`, { recursive: true });
  // A pid no process has: the run that wrote this report is gone.
  writeFileSync(startupReportPath(fixture.root), JSON.stringify({ pid: 2 ** 22 + 1, startedAt: 1, updatedAt: 2, state: "running", channels: {} }));
  await startCommand.parseAsync(["--foreground"], { from: "user" });
  const report = readStartupReport(startupReportPath(fixture.root));
  expect(report?.previousExit).toEqual({ state: "vanished", pid: 2 ** 22 + 1, at: 2 });
  expect(fixture.ownerNotices).toEqual([expect.stringContaining("ended without a clean stop")]);
  expect(fixture.warnings).toContain("The previous run ended without a clean stop");
});
it("after a clean stop, tells the owner nothing", async () => {
  mkdirSync(`${fixture.root}/data`, { recursive: true });
  writeFileSync(startupReportPath(fixture.root), JSON.stringify({ pid: 2 ** 22 + 1, startedAt: 1, updatedAt: 2, state: "stopped", channels: {} }));
  await startCommand.parseAsync(["--foreground"], { from: "user" });
  expect(readStartupReport(startupReportPath(fixture.root))).not.toHaveProperty("previousExit");
  expect(fixture.ownerNotices).toEqual([]);
});
it("reports the web UI down, not up, when its files are missing, and tells the owner once in the chat that is up", async () => {
  rmSync(`${fixture.root}/assets/index.html`);
  await startCommand.parseAsync(["--foreground"], { from: "user" });
  const report = readStartupReport(startupReportPath(fixture.root));
  expect(report?.state).toBe("running");
  expect(report?.channels.telegram).toMatchObject({ state: "up" });
  expect(report?.channels.web).toMatchObject({ state: "down", problem: { setup: true, reason: expect.stringContaining("no web UI files") as unknown } });
  // Not before the wait, which the start does not take part in.
  expect(fixture.ownerNotices).toEqual([]);
  await vi.waitFor(() => expect(fixture.ownerNotices).toEqual([expect.stringContaining("this Tomo install has no web UI files")]));
});
it("does not tell the owner when the web UI, the only channel, is down: there is no chat to carry it", async () => {
  fixture.telegram = false;
  rmSync(`${fixture.root}/assets/index.html`);
  await startCommand.parseAsync(["--foreground"], { from: "user" });
  expect(fixture.registered.map((channel) => channel.name)).toEqual(["web"]);
  expect(readStartupReport(startupReportPath(fixture.root))?.channels.web).toMatchObject({ state: "down" });
  // The logger stand-in keeps a structured line's first argument.
  await vi.waitFor(() => expect(fixture.messages as unknown[]).toContainEqual({ why: "no other chat is up to carry it" }));
  expect(fixture.ownerNotices).toEqual([]);
});
it("tells the owner nothing about the web UI when it came up", async () => {
  await startCommand.parseAsync(["--foreground"], { from: "user" });
  expect(readStartupReport(startupReportPath(fixture.root))?.channels.web).toMatchObject({ state: "up" });
  expect(fixture.ownerNotices).toEqual([]);
});
it("starts without the package's defaults folder, and says so in the log", async () => {
  fixture.defaultsMissing = true;
  await startCommand.parseAsync(["--foreground"], { from: "user" });
  expect(readStartupReport(startupReportPath(fixture.root))?.state).toBe("running");
  expect(fixture.warnings).toContainEqual(expect.stringContaining("This Tomo install has no defaults folder"));
  expect(fixture.warnings).toContainEqual(expect.stringContaining("Reinstall Tomo (`npm install -g tomo-ai`)."));
});
it("in the app, says to reinstall the app where files are missing, not to use npm", async () => {
  fixture.install = { kind: "app", name: "Tomo.app", bundlePath: "/no-such/Tomo.app", launcherPath: "/no-such/Tomo.app/Contents/MacOS/Tomo" };
  fixture.defaultsMissing = true;
  rmSync(`${fixture.root}/assets/index.html`);
  await startCommand.parseAsync(["--foreground"], { from: "user" });
  expect(fixture.warnings).toContainEqual(expect.stringContaining("bundled skills are installed. Reinstall Tomo.app."));
  await vi.waitFor(() => expect(fixture.ownerNotices).toEqual([expect.stringContaining("Reinstall Tomo.app, then run `tomo restart`.")]));
});
