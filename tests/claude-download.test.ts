/**
 * An install without the SDK's own Claude Code package: turns wait while it is
 * downloaded, nothing is lost, the owner alone is told. With the package, none
 * of it runs. (The download itself: claude-install.test.ts.)
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

/** `absent`: the SDK's package is not installed. `path`: where the download goes. `tomo`: a file of Tomo's in another install, to look for packages from. */
const world = vi.hoisted(() => ({ absent: false, path: "", tomo: "", install: undefined as ((signal?: AbortSignal) => Promise<void>) | undefined }));
vi.mock("node:module", async (original) => {
  const real = await original<typeof import("node:module")>();
  const createRequire = (from: string | URL) => real.createRequire(world.tomo && String(from).includes("claude-login") ? world.tomo : from);
  return { ...real, createRequire, default: { ...real, createRequire } };
});
vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  const existsSync = (path: Parameters<typeof real.existsSync>[0]) => !(world.absent && String(path).includes("claude-agent-sdk-")) && real.existsSync(path);
  return { ...real, existsSync, default: { ...real, existsSync } };
});
vi.mock("../src/agent/claude-install.js", async (original) => {
  const real = await original<typeof import("../src/agent/claude-install.js")>();
  return { ...real, downloadedClaudePath: () => world.path, installClaude: async (options?: { signal?: AbortSignal }) => { await world.install?.(options?.signal); } };
});

import type { McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import { Agent, agentInternals, expectNoChangeFor, installAgentTestHooks, makeMsg, MockChannel, mockConfig, mockSdk, resetConfig, waitFor } from "./helpers/agent-harness.js";
import { DurableInbox } from "../src/agent/durable-inbox.js";
import { ClaudeDownload } from "../src/agent/claude-download.js";
import { ClaudeInstallError } from "../src/agent/claude-install.js";
import { bundledPackageNames, claudeDownloadState, claudeExecutableOption, claudeMissing, ClaudeLoginManager, resolveClaudeExecutable } from "../src/agent/claude-login.js";
import { lowerPriorityCli } from "../src/agent/lower-priority.js";
import { sdkOptions, type SessionContext } from "../src/agent/sdk-options.js";
import { SessionQueue } from "../src/agent/session-queue.js";
import { dataBackupFilter } from "../src/cli/backup.js";
import { CronScheduler } from "../src/cron/scheduler.js";
import { CronStore } from "../src/cron/store.js";
import { watchBus } from "../src/watch/bus.js";

installAgentTestHooks();

const put = (path = world.path) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, "#!/bin/sh\n", { mode: 0o755 }); };
beforeEach(() => {
  world.path = join(mockConfig.tomoHome, "data", "claude", "1.2.3", "claude");
  world.absent = true;
  world.install = undefined;
});
afterEach(() => { world.absent = false; world.tomo = ""; vi.useRealTimers(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

const server = { type: "sdk", name: "tomo-internal", instance: {} } as McpSdkServerConfigWithInstance;
const task = { sessionKey: "task:s1", subsession: { staticPrompt: "task", groupScope: false } } as unknown as SessionContext;

describe("with the SDK's own package installed", () => {
  beforeEach(() => { world.absent = false; });

  it("the SDK is told nothing, and what Tomo starts itself is the package's binary", () => {
    expect(claudeMissing()).toBe(false);
    expect(claudeDownloadState()).toBeUndefined();
    expect(claudeExecutableOption()).toEqual({});
    expect("pathToClaudeCodeExecutable" in sdkOptions(server, undefined, undefined, { sessionKey: "dm:owner" } as SessionContext)).toBe(false);
    expect(resolveClaudeExecutable({})).toContain("claude-agent-sdk-");
  });

  // The SDK looks from its own real place; Tomo sees neither of these from its own.
  it.each(["nested in the SDK's own node_modules", "beside the SDK in a store it is linked from"])("also when it is %s", (layout) => {
    const root = join(mockConfig.tomoHome, "install");
    const scope = join(root, "node_modules", "@anthropic-ai");
    const nested = layout.startsWith("nested");
    const sdk = nested ? join(scope, "claude-agent-sdk") : join(root, "store", "node_modules", "@anthropic-ai", "claude-agent-sdk");
    const file = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
    file(join(sdk, "package.json"), JSON.stringify({ name: "@anthropic-ai/claude-agent-sdk", type: "module", exports: { ".": { default: "./sdk.mjs" } } }));
    file(join(sdk, "sdk.mjs"), "");
    if (!nested) { mkdirSync(scope, { recursive: true }); symlinkSync(sdk, join(scope, "claude-agent-sdk")); }
    world.tomo = join(root, "dist", "tomo.js");
    expect(claudeMissing()).toBe(true);
    const name = bundledPackageNames(process.platform, process.arch, () => false)[0]!;
    const pkg = nested ? join(sdk, "node_modules", "@anthropic-ai", name) : join(dirname(sdk), name);
    file(join(pkg, "package.json"), "{}");
    file(join(pkg, "claude"), "");
    expect(claudeMissing()).toBe(false);
    expect(claudeExecutableOption()).toEqual({});
    expect(resolveClaudeExecutable({})).toMatch(new RegExp(`${name}/claude$`));
  });

  it("a start asks the network for nothing, holds nothing and says nothing", async () => {
    const fetched = vi.spyOn(globalThis, "fetch");
    world.install = vi.fn(async () => {});
    const { agent, channel } = await boot();
    expect(agentInternals(agent).sessionQueue.gate).toBeUndefined();
    mockSdk.responseFn = async () => "hello";
    await channel.simulateMessage(makeMsg({ id: "m1", chatId: OWNER, text: "hi" }));
    await waitFor(() => expect(channel.delivered.map((d) => d.text)).toEqual(["hello"]));
    expect(world.install).not.toHaveBeenCalled();
    expect(fetched).not.toHaveBeenCalled();
    fetched.mockRestore();
    await agent.stop();
  });
});

describe("without it, every way to start Claude names the one path", () => {
  it("sessions, tasks, signing in and what else Tomo starts", () => {
    expect(claudeDownloadState()).toBe("missing");
    put();
    expect(claudeMissing()).toBe(false);
    expect(claudeDownloadState()).toBe("in-place");
    expect(resolveClaudeExecutable({})).toBe(world.path);
    expect(sdkOptions(server, undefined, undefined, { sessionKey: "dm:owner" } as SessionContext).pathToClaudeCodeExecutable).toBe(world.path);
    // A task's comes behind the launcher where there is one, else as it is.
    const options = sdkOptions(server, undefined, undefined, task);
    expect([options.pathToClaudeCodeExecutable, ...(options.executableArgs ?? [])]).toContain(world.path);
    const lowered = lowerPriorityCli(process.env, process.cwd());
    if (lowered.executableArgs) expect(lowered.executableArgs.at(-1)).toBe(world.path);
    vi.stubEnv("TOMO_LOAD_AWARE", "0");
    expect(sdkOptions(server, undefined, undefined, task).pathToClaudeCodeExecutable).toBe(world.path);
    vi.unstubAllEnvs();
  });

  it("each file that calls the SDK's query() hands it the path", () => {
    const src = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
    const callers = (readdirSync(src, { recursive: true }) as string[]).filter((file) => file.endsWith(".ts"))
      .map((file) => ({ file, text: readFileSync(join(src, file), "utf-8") }))
      .filter(({ text }) => /\bquery\(\{/.test(text) && /import \{[^}]*\bquery\b[^}]*\} from "@anthropic-ai\/claude-agent-sdk"/.test(text));
    // The live session's options are sdkOptions', above.
    expect(callers.filter(({ text }) => !text.includes("...claudeExecutableOption(),")).map(({ file }) => file)).toEqual([join("agent", "live-session.ts")]);
    expect(callers.length).toBe(3);
  });

  it("/login says it is not there yet, and starts nothing", async () => {
    const spawnLogin = vi.fn();
    await expect(new ClaudeLoginManager({ spawnLogin }).start("owner")).rejects.toMatchObject({ failure: { kind: "not_downloaded" } });
    expect(spawnLogin).not.toHaveBeenCalled();
  });

  it("with TOMO_CLAUDE_PATH, signing in runs that one at once; sessions wait for the download all the same", async () => {
    vi.stubEnv("TOMO_CLAUDE_PATH", "/opt/own/claude");
    expect(claudeMissing()).toBe(false);
    expect(claudeDownloadState()).toBeUndefined();
    const spawnLogin = vi.fn(() => { throw new Error("started"); });
    await expect(new ClaudeLoginManager({ spawnLogin }).start("owner")).rejects.toThrow("started");
    expect(claudeExecutableOption()).toEqual({ pathToClaudeCodeExecutable: world.path });
    const queue = new SessionQueue();
    new ClaudeDownload({ sessionQueue: queue, needsClaude: () => true, ownerKey: () => undefined, notifyOwner: async () => true }).hold();
    expect(queue.gate).toBeDefined();
  });

  it("a backup leaves the program out", () => {
    const keep = dataBackupFilter("/h/data", "/h/data/tomo.db");
    expect([keep("/h/data/claude"), keep("/h/data/claude/1.2.3/claude"), keep("/h/data/usage")]).toEqual([false, false, true]);
  });
});

const OWNER = "777";
const GROUP = "-1001";
async function boot(before: (agent: InstanceType<typeof Agent>) => void = () => {}) {
  resetConfig({ inbox: true, imessageInboundSettleMs: 0, tomoHome: mockConfig.tomoHome, owner: { name: "owner", telegram: [OWNER], imessage: [] } });
  const agent = new Agent();
  const channel = new MockChannel("telegram");
  agent.addChannel(channel);
  before(agent);
  await agent.start();
  return { agent, channel };
}
const received = () => new DurableInbox({ dbPath: mockConfig.dbPath, legacyPath: join(mockConfig.tomoHome, "data", "inbox.jsonl"), readOnly: true })
  .pending().filter((row) => row.status === "received").map((row) => row.message.id);

describe("while it is downloaded", () => {
  it("messages are taken and wait, the owner is told once, a group nothing; then each is answered", async () => {
    let done!: () => void;
    world.install = () => new Promise((resolve) => { done = () => { put(); resolve(); }; });
    mockSdk.responseFn = async () => "answer";
    const { agent, channel } = await boot();
    await waitFor(() => expect(channel.delivered).toHaveLength(1));
    expect(channel.delivered[0]).toMatchObject({ chatId: OWNER, text: expect.stringContaining("Downloading Claude") });
    expect(await channel.simulateMessage(makeMsg({ id: "m1", chatId: OWNER, text: "are you there?" }))).toBe(true);
    expect(await channel.simulateMessage(makeMsg({ id: "g1", chatId: GROUP, text: "and here?", isGroup: true, isMentioned: true }))).toBe(true);
    await expectNoChangeFor(() => expect([mockSdk.promptsBySession.length, channel.delivered.length]).toEqual([0, 1]), 50);
    expect(received()).toEqual(["m1", "g1"]);
    done();
    await waitFor(() => expect(channel.delivered.slice(1).map((d) => [d.chatId, d.text]).sort()).toEqual([[GROUP, "answer"], [OWNER, "answer"]]));
    await waitFor(() => expect(received()).toEqual([]));
    expect(mockSdk.promptsBySession.map((p) => p.text).join("\n")).toContain("are you there?");
    await agent.stop();
  });

  it("stopped before it is done: the message is answered by the next start", async () => {
    world.install = () => new Promise(() => {});
    const first = await boot();
    await first.channel.simulateMessage(makeMsg({ id: "m1", chatId: OWNER, text: "still waiting" }));
    await first.agent.stop();
    expect(mockSdk.promptsBySession).toEqual([]);
    expect(received()).toEqual(["m1"]);

    put();
    mockSdk.responseFn = async () => "answer";
    const second = await boot();
    await waitFor(() => expect(second.channel.delivered.map((d) => d.text)).toEqual(["answer"]));
    expect(mockSdk.promptsBySession.filter((p) => p.text.includes("still waiting"))).toHaveLength(1);
    await second.agent.stop();
  });

  it("a stop ends the download, and starts no turn", async () => {
    let signal: AbortSignal | undefined;
    world.install = (given) => { signal = given; return new Promise(() => {}); };
    const { agent, channel } = await boot();
    await waitFor(() => expect(signal).toBeDefined());
    await channel.simulateMessage(makeMsg({ id: "m1", chatId: OWNER, text: "still waiting" }));
    await agent.stop();
    expect(signal!.aborted).toBe(true);
    await agentInternals(agent).sessionQueue.drain();
    expect(mockSdk.promptsBySession).toEqual([]);
    expect(channel.delivered.map((d) => d.text)).toEqual([expect.stringContaining("Downloading Claude")]);
    expect(received()).toEqual(["m1"]);
  });

  it("a download that finishes as Tomo stops lets nothing go; the stop does, once turns are refused", async () => {
    const queue = new SessionQueue();
    const download = new ClaudeDownload({
      sessionQueue: queue, needsClaude: () => true, ownerKey: () => undefined, notifyOwner: async () => true,
      install: (signal) => new Promise((resolve) => { signal.addEventListener("abort", () => resolve()); }),
    });
    download.hold();
    const finished = download.run();
    const ran = vi.fn(async () => {});
    const turn = queue.enqueue("dm:owner", ran);
    download.stop();
    await finished;
    await expectNoChangeFor(() => expect(ran).not.toHaveBeenCalled(), 50);
    download.release();
    await turn;
    expect(ran).toHaveBeenCalledTimes(1);
  });

  it("a one-time job that came due meanwhile runs after the restart, not marked interrupted", async () => {
    world.install = () => new Promise(() => {});
    const first = await boot();
    const store = new CronStore(mockConfig.dbPath);
    const { id } = store.add({ name: "call", message: "call the dentist", sessionKey: "dm:owner", schedule: { kind: "at", at: new Date(Date.now() + 100).toISOString() } });
    await waitFor(() => expect(store.getDueJobs()).toHaveLength(1));
    const scheduler = new CronScheduler(first.agent, store);
    scheduler.start();
    await waitFor(() => expect(store.get(id)?.lastStartedAt).toEqual(expect.any(Number)));
    scheduler.stop();
    await first.agent.stop();
    expect(mockSdk.promptsBySession).toEqual([]);

    put();
    mockSdk.responseFn = async () => "done";
    const second = await boot();
    const next = new CronScheduler(second.agent, new CronStore(mockConfig.dbPath));
    next.start();
    await waitFor(() => expect(mockSdk.promptsBySession.filter((p) => p.text.includes("call the dentist"))).toHaveLength(1));
    await waitFor(() => expect(new CronStore(mockConfig.dbPath).get(id)).toBeUndefined());
    next.stop();
    expect(second.channel.delivered.map((d) => d.text).join()).not.toContain("interrupted");
    await second.agent.stop();
  });

  it("heartbeats are skipped, and what their scripts said comes with the next one", async () => {
    let done!: () => void;
    world.install = () => new Promise((resolve) => { done = () => { put(); resolve(); }; });
    mockSdk.responseFn = async () => "ok";
    const { agent } = await boot();
    await waitFor(() => expect(done).toBeDefined());
    const beat = (n: number) => agent.handleContinuity(`beat ${n}`, { carry: { text: `said ${n}`, compose: (older) => `beat ${n}, before: ${older.join(" ")}` } });
    await beat(1);
    await beat(2);
    done();
    await waitFor(() => expect(agentInternals(agent).sessionQueue.gate).toBeUndefined());
    await beat(3);
    expect(mockSdk.promptsBySession.map((p) => p.text).filter((text) => text.includes("beat"))).toEqual([expect.stringContaining("beat 3, before: said 1 said 2")]);
    await agent.stop();
  });

  it("the owner's session on OpenCode: it does not wait and is told nothing, a group on Claude waits", async () => {
    world.install = vi.fn(() => Promise.reject(new ClaudeInstallError({ kind: "disk_full" })));
    const { agent, channel } = await boot((a) => {
      vi.spyOn(agentInternals(a).runtime.providerModels, "sessionOn").mockImplementation((key) => key === "dm:owner");
    });
    await waitFor(() => expect(world.install).toHaveBeenCalled());
    const ran: string[] = [];
    const { sessionQueue } = agentInternals(agent);
    void sessionQueue.enqueue(`telegram:${GROUP}`, async () => { ran.push("group"); });
    await sessionQueue.enqueue("dm:owner", async () => { ran.push("owner"); });
    await expectNoChangeFor(() => expect([ran, channel.delivered]).toEqual([["owner"], []]), 50);
    await agent.stop();
  });

  it("a turn already waiting goes on once its session is put on the other runtime", async () => {
    vi.useFakeTimers();
    const onClaude = new Set(["dm:owner", "telegram:-1"]);
    const queue = new SessionQueue();
    const download = new ClaudeDownload({ sessionQueue: queue, needsClaude: (key) => onClaude.has(key), ownerKey: () => "dm:owner", notifyOwner: async () => true });
    download.hold();
    const ran: string[] = [];
    void queue.enqueue("telegram:-1", async () => { ran.push("group"); });
    void queue.enqueue("dm:owner", async () => { ran.push("owner"); });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(ran).toEqual([]);
    onClaude.delete("dm:owner");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ran).toEqual(["owner"]);
  });
});

describe("when it fails", () => {
  function start(errors: Error[], tell: (text: string) => boolean = () => true) {
    vi.useFakeTimers();
    const told: string[] = [];
    const attempts: number[] = [];
    const queue = new SessionQueue();
    const download = new ClaudeDownload({
      sessionQueue: queue, needsClaude: () => true, ownerKey: () => "dm:owner",
      notifyOwner: async (text) => { told.push(text); return tell(text); },
      install: async () => { attempts.push(Date.now()); const err = errors.shift(); if (err) throw err; },
    });
    download.hold();
    const finished = download.run();
    return { told, attempts, queue, download, finished };
  }
  const untrusted = () => new ClaudeInstallError({ kind: "untrusted", check: "sha512" });
  const offline = (detail = "ENOTFOUND") => new ClaudeInstallError({ kind: "unreachable", detail });

  it("the owner hears why once per reason, it is tried again ever more rarely, and the wait ends with it", async () => {
    const { told, attempts, queue, finished } = start([untrusted(), untrusted(), offline(), offline("connect ETIMEDOUT 192.0.2.1:443"), offline("connect ETIMEDOUT 192.0.2.2:443")]);
    const ran = vi.fn(async () => {});
    void queue.enqueue("dm:owner", ran);
    await vi.advanceTimersByTimeAsync(0);
    expect(told).toHaveLength(2);
    expect(told[1]).toContain("sha512 check");
    expect(told[1]).toContain("tomo restart");
    await vi.advanceTimersByTimeAsync(60_000 + 120_000);
    expect(ran).not.toHaveBeenCalled();
    expect(told).toHaveLength(3);
    expect(told[2]).toContain("ENOTFOUND");
    await vi.advanceTimersByTimeAsync(240_000 + 480_000);
    expect(told).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(960_000);
    await finished;
    expect(attempts.map((at) => at - attempts[0]!)).toEqual([0, 60_000, 180_000, 420_000, 900_000, 1_860_000]);
    expect(ran).toHaveBeenCalledTimes(1);
    expect(queue.gate).toBeUndefined();
  });

  it("offline, a notice that could not go out is sent again with the next try", async () => {
    let online = false;
    const { told, download } = start([offline(), offline(), offline()], () => online);
    await vi.advanceTimersByTimeAsync(0);
    online = true;
    await vi.advanceTimersByTimeAsync(60_000 + 120_000);
    expect(told.filter((text) => text.includes("ENOTFOUND"))).toHaveLength(2);
    download.stop();
  });

  it("never waits longer than an hour, and a stop ends it", async () => {
    const { attempts, download, finished } = start(Array.from({ length: 20 }, () => offline()));
    await vi.advanceTimersByTimeAsync(12 * 60 * 60_000);
    expect(attempts.at(-1)! - attempts.at(-2)!).toBe(60 * 60_000);
    download.stop();
    await finished;
    const { length } = attempts;
    await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
    expect(attempts).toHaveLength(length);
  });
});

describe("the version before", () => {
  it("is kept until a turn on Claude has worked on the new one; one that came later stays", async () => {
    const version = (name: string) => join(dirname(dirname(world.path)), name, "claude");
    put();
    put(version("1.0.0"));
    const download = new ClaudeDownload({ sessionQueue: new SessionQueue(), needsClaude: (key) => key !== "dm:owner", ownerKey: () => "dm:owner", notifyOwner: async () => true });
    download.hold();
    put(version("2.0.0"));
    const end = (sessionKey: string, ok: boolean) => watchBus.publish({ type: "turn.end", sessionKey, source: "user", ok, durationMs: 1 });
    end("telegram:-1", false);
    end("dm:owner", true);
    expect(existsSync(version("1.0.0"))).toBe(true);
    end("telegram:-1", true);
    expect([version("1.0.0"), version("1.2.3"), version("2.0.0")].map((path) => existsSync(path))).toEqual([false, true, true]);
    download.stop();
  });
});
