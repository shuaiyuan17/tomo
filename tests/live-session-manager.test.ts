import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
import type { RuntimeSendOptions, RuntimeSession } from "../src/runtime/session.js";
import type { ClaudeSessionRuntime } from "../src/agent/claude-runtime.js";

// A controllable LiveSession double, so the manager's lifecycle and retry
// policy are tested without the SDK.

interface FakeSession {
  key: string;
  settings: Record<string, unknown>;
  closed: boolean;
  busy: boolean;
  lastResult: unknown;
  sessionId: string | null;
  releaseIdle(): void;
  isAlive(): boolean;
  isBusy(): boolean;
  close(): void;
  waitForIdle(): Promise<void>;
  getSessionId(): string | null;
  setMcpServers(servers: Record<string, unknown>): Promise<{
    added: string[];
    removed: string[];
    errors: Record<string, string>;
  } | null>;
  send(options: RuntimeSendOptions): Promise<string>;
  steer(options: { text: string; onBlock?: (b: string) => void | Promise<void> }): Promise<string>;
  // Knobs and records the tests set or read directly.
  background: boolean;
  ambient: boolean;
  bgWaits: Array<{ timeoutMs: number; resolve: (drained: boolean) => void }>;
  awaitingReport: boolean;
  awaitingReportAgeMs: number;
  turnWaits: Array<{ timeoutMs: number; resolve: (started: boolean) => void }>;
  backgroundMoves: Array<(moved: boolean) => void>;
  lastActivity: number;
  lastActivityAt(): number;
  interruptedWith: Error | null;
  compactedSinceLastResult: boolean;
  sendArgs: RuntimeSendOptions[];
}

const { mockState } = vi.hoisted(() => ({
  mockState: {
    instances: [] as FakeSession[],
    sendImpl: null as null | ((
      prompt: string,
      session: FakeSession,
      onBlock?: (b: string) => void | Promise<void>,
    ) => Promise<string>),
    mcpSetCalls: [] as Array<{ session: FakeSession; servers: Record<string, unknown> }>,
    mcpSetImpl: null as null | ((servers: Record<string, unknown>, session: FakeSession) => Promise<{
      added: string[];
      removed: string[];
      errors: Record<string, string>;
    } | null>),
    compactTriggered: false,
    sessionContexts: [] as Array<{ sessionKey: string; subscriptionProfile?: { name: string }; newSdkSessionId?: string; sharedPrompt?: boolean; allowAccountSwitch?: boolean; backgroundLaunchDenial?: () => string | null; spawnDenial?: () => string | null; onCompacted?: () => void }>,
    /** What the (mocked) prompt build hands the session as its snapshot. */
    buildContext: null as null | ((key: string) => { memory: string[]; people: string[] }),
    onInterrupt: null as null | ((err: Error, session: FakeSession) => void),
    /** When set, every closed session's whenClosed() waits on it (the CLI child still exiting). */
    closeGate: null as null | Promise<void>,
    onReadMcpStatus: null as null | (() => void),
    /** The resume id each built session was given (sdkOptions' second argument). */
    resumes: [] as unknown[],
    /** When set, reconnectMcpServer() waits on it (a reconnect still running). */
    reconnectGate: null as null | Promise<void>,
    /** lcm.groupCompactStyle as the mocked usesLcmCompact reads it ("sdk": groups compact in-process). */
    groupCompactStyle: "lcm" as "lcm" | "sdk",
    /** Each reloadSkills() call: the session, and whether it was busy then. */
    skillReloads: [] as Array<{ session: FakeSession; busy: boolean }>,
    /** When set, reloadSkills() runs this (a failure, a hang). */
    reloadSkillsImpl: null as null | (() => Promise<boolean>),
  },
}));

vi.mock("../src/agent/live-session.js", () => {
  class FakeLiveSession implements FakeSession {
    // RuntimeSession's capability groups. `tasks` is the session itself, as on
    // the real LiveSession; `tooling` is a QueryTooling there, its own methods here.
    get tasks() { return this; }
    get tooling() { return this; }
    key: string;
    closed = false;
    busy = false;
    lastResult: unknown = null;
    compactedSinceLastResult = false;
    sessionId: string | null = "sdk-1";
    private idleResolvers: Array<() => void> = [];

    settings: Record<string, unknown>;

    constructor(_opts: unknown, key: string, _f?: unknown, settings: Record<string, unknown> = {}) {
      this.key = key;
      this.settings = settings;
      mockState.instances.push(this);
    }
    releaseIdle() { for (const r of this.idleResolvers.splice(0)) r(); }
    isAlive() { return !this.closed; }
    isBusy() { return this.busy; }
    background = false;
    bgWaits: Array<{ timeoutMs: number; resolve: (drained: boolean) => void }> = [];
    hasActiveBackgroundTasks() { return this.background; }
    ambient = false;
    hasAnyLiveTasks() { return this.background || this.ambient; }
    lastActivity = Date.now();
    noteActivity() { this.lastActivity = Date.now(); }
    lastActivityAt() { return this.lastActivity; }
    activeBackgroundTaskCount() { return this.background ? 2 : 0; }
    /** How long ago the drain that set `awaitingReport` happened (for the bounded check). */
    awaitingReportAgeMs = 0;
    isAwaitingTaskReportWithin(maxAgeMs: number) { return this.awaitingReport && this.awaitingReportAgeMs < maxAgeMs; }
    backgroundMoves: Array<(moved: boolean) => void> = [];
    backgroundTask() { return new Promise<boolean>((resolve) => this.backgroundMoves.push(resolve)); }
    awaitingReport = false;
    turnWaits: Array<{ timeoutMs: number; resolve: (started: boolean) => void }> = [];
    isAwaitingTaskReport() { return this.awaitingReport; }
    waitForTurnStart(timeoutMs: number) {
      return new Promise<boolean>((resolve) => this.turnWaits.push({ timeoutMs, resolve }));
    }
    waitForBackgroundIdle(timeoutMs: number) {
      return new Promise<boolean>((resolve) => this.bgWaits.push({ timeoutMs, resolve }));
    }
    close() { this.closed = true; }
    interruptedWith: Error | null = null;
    interrupt(err: Error) { this.interruptedWith = err; this.closed = true; mockState.onInterrupt?.(err, this); }
    whenEventLoopDone() { return Promise.resolve(); }
    whenClosed() { return mockState.closeGate ?? Promise.resolve(); }
    async reconnectMcpServer(_name: string) { await mockState.reconnectGate; }
    async readMcpStatus() { mockState.onReadMcpStatus?.(); return null; }
    async reloadSkills() {
      mockState.skillReloads.push({ session: this, busy: this.busy });
      return mockState.reloadSkillsImpl ? mockState.reloadSkillsImpl() : true;
    }
    steeredRequestCount() { return 0; }
    waitForIdle() { return new Promise<void>((r) => this.idleResolvers.push(r)); }
    getSessionId() { return this.sessionId; }
    async setMcpServers(servers: Record<string, unknown>) {
      mockState.mcpSetCalls.push({ session: this, servers });
      const result = mockState.mcpSetImpl
        ? await mockState.mcpSetImpl(servers, this)
        : { added: Object.keys(servers), removed: [], errors: {} };
      // The real control request dies with its session: closing the query
      // while a request is outstanding never delivers a response.
      if (this.closed) throw new Error("Session is closed");
      return result;
    }
    sendArgs: RuntimeSendOptions[] = [];
    async send(options: RuntimeSendOptions) {
      this.sendArgs.push(options);
      return mockState.sendImpl ? mockState.sendImpl(options.text, this, options.onBlock) : "ok";
    }
    async steer({ text, onBlock }: { text: string; onBlock?: (b: string) => void | Promise<void> }) {
      return mockState.sendImpl ? mockState.sendImpl(text, this, onBlock) : "steered";
    }
  }
  return {
    LiveSession: FakeLiveSession,
  };
});

vi.mock("../src/agent/sdk-options.js", () => ({
  // As the real one: tasks and (with groupCompactStyle "sdk") groups compact in-process.
  usesLcmCompact: (key: string) => !key.startsWith("task:") && !(key.startsWith("telegram:-") && mockState.groupCompactStyle === "sdk"),
  sdkOptions: (_server: unknown, _resume: unknown, _model: unknown, ctx: {
    sessionKey: string;
    onPromptContext?: (c: { memory: string[]; people: string[] }) => void;
  }) => {
    mockState.sessionContexts.push(ctx);
    mockState.resumes.push(_resume);
    if (mockState.buildContext) ctx.onPromptContext?.(mockState.buildContext(ctx.sessionKey));
    return { model: "test-model" };
  },
}));

// A private SDK sessions dir per run: a shared one would collide across
// parallel runs and leak compact triggers between them.
vi.mock("../src/config.js", async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  return {
    config: { sdkSessionsDir: mkdtempSync(join(tmpdir(), "tomo-lsm-sdk-")), liveSessionTimeoutMs: 1000, liveSessionIdleTimeoutMs: 60 * 60 * 1000, lcm: { blockSpawnAtPct: 80 } },
  };
});

vi.mock("../src/sessions/repair.js", () => ({
  repairSdkSessionForResume: vi.fn(() => ({})),
}));

vi.mock("../src/lcm/index.js", () => ({
  checkAndClearCompactTrigger: vi.fn(() => mockState.compactTriggered),
}));

vi.mock("../src/logger.js", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const { config: mockConfig } = await import("../src/config.js") as unknown as { config: { liveSessionIdleTimeoutMs: number; sdkSessionsDir: string; lcm: { blockSpawnAtPct: number }; workspaceDir?: string; auth?: { method: "subscription"; profiles: { name: string; configDir: string }[] }; model?: string; experimental?: { subscriptionProfiles: boolean; subscriptionFailover: boolean } } };
afterAll(async () => {
  const { rmSync } = await import("node:fs");
  rmSync(mockConfig.sdkSessionsDir, { recursive: true, force: true });
});
const { LiveSessionManager, PROMPT_VARIANT_SWITCH_WAIT_MS, PROMPT_VARIANT_SWITCH_POLL_MS, IDLE_REAP_SWEEP_MS, IDLE_REAP_CLOSE_WAIT_MS, SDK_CLI_KILL_MS, SHUTDOWN_FLUSH_TIMEOUT_MS } = await import("../src/agent/live-session-manager.js");
const { SKILLS_RELOAD_WAIT_MS } = await import("../src/agent/session-skills.js");
const { SHUTDOWN_NOT_PROCESSED } = await import("../src/agent/block-transcript.js");
const { PROMPT_RETIRE_BACKGROUND_WAIT_MS, TASK_REPORT_WAIT_MS } = await import("../src/agent/prompt-retirement.js");
const { log } = await import("../src/logger.js");
const { SdkResultError, SharedPromptUnavailableError, SteerDeclinedError } = await import("../src/agent/sdk-result.js");
type Deps = ConstructorParameters<typeof LiveSessionManager>[0];

function makeDeps(overrides: Partial<Deps> = {}): Deps {
  return {
    buildIdentityPrompt: () => "prompt-v1",
    getSdkSessionId: vi.fn(() => undefined),
    setSdkSessionId: vi.fn(),
    clearSdkSessionId: vi.fn(),
    getUsageBaseline: vi.fn(() => undefined),
    updateStats: vi.fn(),
    getSessionMessages: () => [],
    getModelOverride: () => undefined,
    createInternalMcpServer: () => ({} as ReturnType<Deps["createInternalMcpServer"]>),
    buildExternalMcpServers: async () => ({}),
    buildGroupContext: () => undefined,
    isOwnAudienceTurn: () => true,
    scopedCallerKey: (key: string) => key,
    handleMcpElicitation: async () => ({ action: "decline" as const }),
    createUnownedTurnRequest: () => undefined,
    maybeNudgeCompact: vi.fn(),
    handleTurnComplete: vi.fn(),
    refreshExternalMcpToken: vi.fn(async () => "refreshed" as const),
    ...overrides,
  };
}

/** The mock behind a session the manager handed out (every one is a FakeSession here). */
function fake(session: unknown): FakeSession {
  return session as FakeSession;
}

/** Let `ticks` rounds of already-queued promise callbacks run (no timers). */
async function flushMicrotasks(ticks = 5): Promise<void> {
  for (let i = 0; i < ticks; i++) await Promise.resolve();
}

beforeEach(() => {
  vi.clearAllMocks();
  mockState.instances = [];
  mockState.sendImpl = null;
  mockState.mcpSetCalls = [];
  mockState.mcpSetImpl = null;
  mockState.compactTriggered = false;
  mockState.sessionContexts = [];
  mockState.buildContext = null;
  mockState.onInterrupt = null;
  mockState.closeGate = null;
  mockState.onReadMcpStatus = null;
  mockState.reconnectGate = null;
  mockState.resumes = [];
  mockState.groupCompactStyle = "lcm";
  mockState.skillReloads = [];
  mockState.reloadSkillsImpl = null;
  delete mockConfig.workspaceDir;
  mockConfig.liveSessionIdleTimeoutMs = 60 * 60 * 1000;
});

describe("LiveSessionManager session lifecycle", () => {
  it("hands a resumed session its persisted usage baseline, and a fresh one nothing", async () => {
    const baseline = {
      sdkSessionId: "sdk-resumed", totalCostUsd: 275.47,
      tokens: { input: 1, output: 2, cacheRead: 3, cacheCreated: 4 },
    };
    const manager = new LiveSessionManager(makeDeps({
      getSdkSessionId: vi.fn((key: string) => (key === "telegram:resumed" ? "sdk-resumed" : undefined)),
      getUsageBaseline: vi.fn((key: string) => (key === "telegram:resumed" ? baseline : undefined)),
    }));

    await manager.getOrCreateLiveSession("telegram:resumed");
    await manager.getOrCreateLiveSession("telegram:fresh");
    const [resumed, fresh] = mockState.instances;
    expect(resumed.settings.resumeFrom).toEqual({ sdkSessionId: "sdk-resumed", baseline });
    expect(fresh.settings.resumeFrom).toBeUndefined();
  });

  it("reuses an alive session and dedupes concurrent creation", async () => {
    let releaseBuild!: () => void;
    const buildGate = new Promise<void>((r) => { releaseBuild = r; });
    let buildCalls = 0;
    const manager = new LiveSessionManager(makeDeps({
      buildExternalMcpServers: async () => { buildCalls++; await buildGate; return {}; },
    }));

    const p1 = manager.getOrCreateLiveSession("telegram:1");
    const p2 = manager.getOrCreateLiveSession("telegram:1");
    releaseBuild();
    const [s1, s2] = await Promise.all([p1, p2]);

    expect(s2).toBe(s1);
    expect(buildCalls).toBe(1);
    expect(await manager.getOrCreateLiveSession("telegram:1")).toBe(s1);
    expect(mockState.instances).toHaveLength(1);
  });

  it("retires idle sessions immediately when the system prompt changes", async () => {
    mockState.groupCompactStyle = "sdk";
    let prompt = "v1";
    const manager = new LiveSessionManager(makeDeps({ buildIdentityPrompt: () => prompt }));

    await manager.getOrCreateLiveSession("telegram:-1");
    const first = mockState.instances[0];

    prompt = "v2";
    const second = fake(await manager.getOrCreateLiveSession("telegram:-2"));

    expect(first.closed).toBe(true);
    expect(second).not.toBe(first);
    // telegram:-1 gets a fresh session with the new prompt on next use
    const replacement = fake(await manager.getOrCreateLiveSession("telegram:-1"));
    expect(replacement).not.toBe(first);
  });

  // The same key asks again after the identity prompt changed: the check runs
  // on reuse too, not only when another key builds a session.
  it("still retires a group session that compacts in-process when SOUL/AGENT/IDENTITY or the harness rules change, even when its key would just reuse it", async () => {
    mockState.groupCompactStyle = "sdk";
    let identity = "identity-v1";
    const manager = new LiveSessionManager(makeDeps({
      buildIdentityPrompt: () => identity,
      promptContextSnapshot: () => ({ memory: [], people: [] }),
    }));
    const first = fake(await manager.getOrCreateLiveSession("telegram:-1"));
    identity = "identity-v2";
    const second = fake(await manager.getOrCreateLiveSession("telegram:-1"));
    expect(first.closed).toBe(true);
    expect(second).not.toBe(first);
  });

  // The SDK resends the conversation's recorded prompt on every resume, and
  // an LCM compaction reloads into a new process anyway: retiring a session
  // LCM compacts would only cut its work and its MCP connections.
  it("does not retire sessions LCM compacts (the owner's DM, a default-style group) when the identity prompt changes", async () => {
    let identity = "identity-v1";
    const manager = new LiveSessionManager(makeDeps({
      buildIdentityPrompt: () => identity,
      promptContextSnapshot: () => ({ memory: [], people: [] }),
    }));
    const dm = fake(await manager.getOrCreateLiveSession("dm:owner"));
    const group = fake(await manager.getOrCreateLiveSession("telegram:-1"));
    dm.background = true; // a subagent the owner's last turn launched
    identity = "identity-v2";
    expect(await manager.getOrCreateLiveSession("dm:owner")).toBe(dm);
    expect(await manager.getOrCreateLiveSession("telegram:-1")).toBe(group);
    await flushMicrotasks();
    expect(dm.closed).toBe(false);
    expect(group.closed).toBe(false);
    expect(dm.bgWaits).toHaveLength(0);
    // Nothing is parked on them: the idle reaper treats them as usual.
    dm.background = false;
    expect(manager.reapIdleSessions(dm.lastActivityAt() + 2 * 60 * 60 * 1000)).toEqual(expect.arrayContaining(["dm:owner", "telegram:-1"]));
  });

  it("splits one identity change: the sdk-style group retires, the DM and the task stay", async () => {
    mockState.groupCompactStyle = "sdk";
    let identity = "identity-v1";
    const manager = new LiveSessionManager(makeDeps({ buildIdentityPrompt: () => identity }));
    const dm = fake(await manager.getOrCreateLiveSession("dm:owner"));
    const group = fake(await manager.getOrCreateLiveSession("telegram:-1"));
    const task = fake(await manager.getOrCreateLiveSession("task:s1"));
    identity = "identity-v2";
    expect(await manager.getOrCreateLiveSession("dm:owner")).toBe(dm);
    expect(group.closed).toBe(true);
    expect(dm.closed).toBe(false);
    expect(task.closed).toBe(false);
    expect(await manager.getOrCreateLiveSession("task:s1")).toBe(task);
  });

  it("does not read the cache-boundary marker as a prompt change", async () => {
    mockState.groupCompactStyle = "sdk";
    const BOUNDARY = "__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__";
    let prompt: string | string[] = "v1";
    const manager = new LiveSessionManager(makeDeps({ buildIdentityPrompt: () => prompt }));

    const first = fake(await manager.getOrCreateLiveSession("telegram:-1"));

    // Same workspace content, now handed over as blocks around the marker.
    prompt = ["v1", BOUNDARY];
    expect(await manager.getOrCreateLiveSession("telegram:-1")).toBe(first);
    expect(first.isAlive()).toBe(true);

    // A real content change still retires it.
    prompt = ["v2", BOUNDARY];
    const second = fake(await manager.getOrCreateLiveSession("telegram:-1"));
    expect(first.isAlive()).toBe(false);
    expect(second).not.toBe(first);
  });

  it("keeps a busy session serving its in-flight conversation across a prompt change", async () => {
    mockState.groupCompactStyle = "sdk";
    let prompt = "v1";
    const manager = new LiveSessionManager(makeDeps({ buildIdentityPrompt: () => prompt }));

    await manager.getOrCreateLiveSession("telegram:-1");
    const busySession = mockState.instances[0];
    busySession.busy = true;

    prompt = "v2";
    await manager.getOrCreateLiveSession("telegram:-2");

    // Not retired mid-turn: still alive, still the target for its key so
    // mid-turn messages steer into the running conversation instead of
    // spawning a parallel fresh session.
    expect(busySession.closed).toBe(false);
    expect(manager.isAlive("telegram:-1")).toBe(true);
    expect(await manager.getOrCreateLiveSession("telegram:-1")).toBe(busySession);

    // Retired at its idle boundary; the next message gets a fresh session.
    busySession.busy = false;
    busySession.releaseIdle();
    await flushMicrotasks();
    expect(busySession.closed).toBe(true);
    const replacement = fake(await manager.getOrCreateLiveSession("telegram:-1"));
    expect(replacement).not.toBe(busySession);
    expect(replacement.isAlive()).toBe(true);
  });

  it("does not retire sessions created after the change — they already have the fresh prompt", async () => {
    mockState.groupCompactStyle = "sdk";
    let prompt = "v1";
    const manager = new LiveSessionManager(makeDeps({ buildIdentityPrompt: () => prompt }));

    await manager.getOrCreateLiveSession("telegram:-1");
    prompt = "v2";
    // Old session was idle → retired at this boundary; rebuilt with v2.
    const fresh = fake(await manager.getOrCreateLiveSession("telegram:-1"));

    // Subsequent traffic with an unchanged prompt never touches it.
    await manager.getOrCreateLiveSession("telegram:-2");
    expect(fresh.isAlive()).toBe(true);
    expect(await manager.getOrCreateLiveSession("telegram:-1")).toBe(fresh);
  });

  it("waits for background tasks before retiring an idle prompt-stale session", async () => {
    mockState.groupCompactStyle = "sdk";
    let prompt = "v1";
    const manager = new LiveSessionManager(makeDeps({ buildIdentityPrompt: () => prompt }));

    await manager.getOrCreateLiveSession("telegram:-1");
    const session = mockState.instances[0];
    // Turn over, but a background subagent it launched is still running.
    session.background = true;

    prompt = "v2";
    await manager.getOrCreateLiveSession("telegram:-2");
    await flushMicrotasks();

    expect(session.closed).toBe(false);
    expect(session.bgWaits).toHaveLength(1);
    expect(session.bgWaits[0].timeoutMs).toBeGreaterThan(0);
    expect(session.bgWaits[0].timeoutMs).toBeLessThanOrEqual(PROMPT_RETIRE_BACKGROUND_WAIT_MS);

    // Drained: the follow-up turn reporting the task's result hasn't started yet.
    session.background = false;
    session.awaitingReport = true;
    session.bgWaits[0].resolve(true);
    await flushMicrotasks();
    expect(session.closed).toBe(false);
    expect(session.turnWaits).toHaveLength(1);
    expect(session.turnWaits[0].timeoutMs).toBeLessThanOrEqual(TASK_REPORT_WAIT_MS);

    // It starts, runs, and ends: now the session retires.
    session.awaitingReport = false;
    session.busy = true;
    session.turnWaits[0].resolve(true);
    await flushMicrotasks();
    expect(session.closed).toBe(false);
    session.busy = false;
    session.releaseIdle();
    await flushMicrotasks();
    expect(session.closed).toBe(true);
  });

  it("retires without the report turn once the report wait runs out", async () => {
    mockState.groupCompactStyle = "sdk";
    let prompt = "v1";
    const manager = new LiveSessionManager(makeDeps({ buildIdentityPrompt: () => prompt }));
    await manager.getOrCreateLiveSession("telegram:-1");
    const session = mockState.instances[0];
    // Drained while a turn was running (result folded into it): no follow-up comes.
    session.awaitingReport = true;
    prompt = "v2";
    await manager.getOrCreateLiveSession("telegram:-2");
    await flushMicrotasks();
    expect(session.closed).toBe(false);
    session.turnWaits[0].resolve(false);
    await flushMicrotasks();
    expect(session.closed).toBe(true);
  });

  it("does not close a session whose new turn started while the background wait timed out", async () => {
    mockState.groupCompactStyle = "sdk";
    let prompt = "v1";
    const manager = new LiveSessionManager(makeDeps({ buildIdentityPrompt: () => prompt }));
    await manager.getOrCreateLiveSession("telegram:-1");
    const session = mockState.instances[0];
    session.background = true;
    prompt = "v2";
    await manager.getOrCreateLiveSession("telegram:-2");
    await flushMicrotasks();

    // A user turn starts during the wait, then the cap expires mid-turn.
    session.busy = true;
    session.bgWaits[0].resolve(false);
    await flushMicrotasks();
    expect(session.closed).toBe(false);

    // Retires at the turn's idle boundary, even with the task still live.
    session.busy = false;
    session.releaseIdle();
    await flushMicrotasks();
    expect(session.closed).toBe(true);
  });

  it("starts the background wait cap at foreground idle, not when retirement was scheduled", async () => {
    mockState.groupCompactStyle = "sdk";
    vi.useFakeTimers();
    try {
      let prompt = "v1";
      const manager = new LiveSessionManager(makeDeps({ buildIdentityPrompt: () => prompt }));
      await manager.getOrCreateLiveSession("telegram:-1");
      const session = mockState.instances[0];
      session.busy = true;
      prompt = "v2";
      await manager.getOrCreateLiveSession("telegram:-2");

      // A turn longer than the cap, which launches a subagent just before it ends.
      vi.setSystemTime(Date.now() + PROMPT_RETIRE_BACKGROUND_WAIT_MS + 60_000);
      session.background = true;
      session.busy = false;
      session.releaseIdle();
      await flushMicrotasks();

      expect(session.closed).toBe(false);
      expect(session.bgWaits).toHaveLength(1);
      expect(session.bgWaits[0].timeoutMs).toBe(PROMPT_RETIRE_BACKGROUND_WAIT_MS);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retires a prompt-stale session anyway when background tasks outlive the wait cap", async () => {
    mockState.groupCompactStyle = "sdk";
    let prompt = "v1";
    const manager = new LiveSessionManager(makeDeps({ buildIdentityPrompt: () => prompt }));

    await manager.getOrCreateLiveSession("telegram:-1");
    const session = mockState.instances[0];
    session.background = true;

    prompt = "v2";
    await manager.getOrCreateLiveSession("telegram:-2");
    await flushMicrotasks();
    expect(session.closed).toBe(false);

    // Cap elapsed with the task still live.
    session.bgWaits[0].resolve(false);
    await flushMicrotasks();
    expect(session.closed).toBe(true);
  });

  it("stop() also closes sessions still retiring after a prompt change", async () => {
    mockState.groupCompactStyle = "sdk";
    let prompt = "v1";
    const manager = new LiveSessionManager(makeDeps({ buildIdentityPrompt: () => prompt }));

    await manager.getOrCreateLiveSession("telegram:-1");
    const busySession = mockState.instances[0];
    busySession.busy = true;
    prompt = "v2";
    const current = fake(await manager.getOrCreateLiveSession("telegram:-2"));

    await manager.stop();

    expect(busySession.closed).toBe(true);
    expect(current.isAlive()).toBe(false);
  });

  it("reports busy/alive/lastResult from the mapped session", async () => {
    const manager = new LiveSessionManager(makeDeps());
    expect(manager.isAlive("telegram:1")).toBe(false);
    expect(manager.isBusy("telegram:1")).toBe(false);
    expect(manager.lastResult("telegram:1")).toBeNull();

    await manager.getOrCreateLiveSession("telegram:1");
    const session = mockState.instances[0];
    session.busy = true;
    session.lastResult = { contextUsed: 10, contextMax: 100 };

    expect(manager.isAlive("telegram:1")).toBe(true);
    expect(manager.isBusy("telegram:1")).toBe(true);
    expect(manager.lastResult("telegram:1")).toEqual({ contextUsed: 10, contextMax: 100 });
  });

  it("reports background work by key, counting the report window like retireWhenIdle", async () => {
    const manager = new LiveSessionManager(makeDeps());
    expect(manager.backgroundState("telegram:1")).toEqual({ activeBackgroundTasks: 0, awaitingTaskReport: false, backgroundingInFlight: 0 });
    await manager.getOrCreateLiveSession("telegram:1");
    const s = mockState.instances[0];
    s.background = true;
    expect(manager.backgroundState("telegram:1")).toEqual({ activeBackgroundTasks: 2, awaitingTaskReport: false, backgroundingInFlight: 0 });
    s.background = false;
    s.awaitingReport = true;
    expect(manager.backgroundState("telegram:1")).toEqual({ activeBackgroundTasks: 0, awaitingTaskReport: true, backgroundingInFlight: 0 });
  });

  it("finds the key behind an SDK session id: the live id first, then the registry link", async () => {
    const manager = new LiveSessionManager(makeDeps({
      getSdkSessionId: vi.fn((key: string) => (key === "telegram:2" ? "sdk-linked" : undefined)),
    }));
    await manager.getOrCreateLiveSession("telegram:1");
    await manager.getOrCreateLiveSession("telegram:2");
    mockState.instances[1].sessionId = null; // not captured yet
    expect(manager.keyForSdkSession("sdk-1")).toBe("telegram:1");
    expect(manager.keyForSdkSession("sdk-linked")).toBe("telegram:2");
    expect(manager.keyForSdkSession("sdk-unknown")).toBeUndefined();
  });

  it("refuses a compact while background work runs or its report is due", async () => {
    const manager = new LiveSessionManager(makeDeps());
    await manager.getOrCreateLiveSession("telegram:1");
    const s = mockState.instances[0];
    s.background = true;
    expect(manager.reserveCompact("telegram:1", "sdk-1")).toMatchObject({ ok: false, reason: "background-tasks" });
    s.background = false;
    s.awaitingReport = true;
    expect(manager.reserveCompact("telegram:1", "sdk-1")).toMatchObject({ ok: false, reason: "awaiting-task-report" });
    expect(manager.isCompactPending("telegram:1")).toBe(false);
  });

  it("while a compact is pending, the session's hook denies background launches and the web cannot background a task", async () => {
    const manager = new LiveSessionManager(makeDeps());
    await manager.getOrCreateLiveSession("telegram:1");
    const ctx = mockState.sessionContexts.find((c) => c.sessionKey === "telegram:1")!;
    expect(ctx.backgroundLaunchDenial).toBeTypeOf("function");

    const r = manager.reserveCompact("telegram:1", "sdk-1");
    expect(r.ok).toBe(true);
    expect(manager.isCompactPending("telegram:1")).toBe(true);
    expect(ctx.backgroundLaunchDenial!()).toContain("rollup/compact is pending");
    expect(await manager.backgroundTask("telegram:1", "toolu_1")).toBe(false);

    // No trigger on disk (the suite's sdkSessionsDir): the rewrite did not happen, so
    // finishing releases the mark at once.
    if (r.ok) manager.finishCompact(r);
    expect(manager.isCompactPending("telegram:1")).toBe(false);
    expect(ctx.backgroundLaunchDenial!()).toBeNull();
  });

  it("the spawn gate reads the live session's last turn result (the nudger's reading), per call", async () => {
    const manager = new LiveSessionManager(makeDeps());
    await manager.getOrCreateLiveSession("telegram:1");
    const ctx = mockState.sessionContexts.find((c) => c.sessionKey === "telegram:1")!;
    expect(ctx.spawnDenial).toBeTypeOf("function");
    // No reading yet (a fresh or just-reloaded session): open.
    expect(ctx.spawnDenial!()).toBeNull();
    const session = mockState.instances[0];
    session.lastResult = { contextUsed: 870, contextMax: 1000 };
    expect(ctx.spawnDenial!()).toContain("Context is at 87%");
    // Usage back under the threshold: open again, no latch.
    session.lastResult = { contextUsed: 790, contextMax: 1000 };
    expect(ctx.spawnDenial!()).toBeNull();
    // An SDK compact since the reading was taken: the old number is stale, so
    // unknown — no block — until the next turn's reading replaces it.
    session.lastResult = { contextUsed: 950, contextMax: 1000 };
    expect(ctx.spawnDenial!()).toContain("95%");
    ctx.onCompacted!(); // the PostCompact hook
    expect(ctx.spawnDenial!()).toBeNull();
    session.compactedSinceLastResult = false;
    session.lastResult = { contextUsed: 790, contextMax: 1000 };
    // The threshold is read per call (a config reload applies at once).
    const lcm = mockConfig.lcm;
    lcm.blockSpawnAtPct = 75;
    try {
      expect(ctx.spawnDenial!()).toContain("79%");
    } finally {
      lcm.blockSpawnAtPct = 80;
    }
  });

  it("a move to the background in flight refuses a reservation that arrives meanwhile", async () => {
    const manager = new LiveSessionManager(makeDeps());
    await manager.getOrCreateLiveSession("telegram:1");
    const s = mockState.instances[0];
    const moving = manager.backgroundTask("telegram:1", "toolu_1");
    await flushMicrotasks();
    expect(s.backgroundMoves).toHaveLength(1);
    expect(manager.reserveCompact("telegram:1", "sdk-1")).toMatchObject({ ok: false, reason: "backgrounding" });

    s.backgroundMoves[0](true);
    expect(await moving).toBe(true);
    // Moved: the SDK has yet to report the task, so the settle window holds.
    expect(manager.reserveCompact("telegram:1", "sdk-1")).toMatchObject({ ok: false, reason: "recent-launch" });
  });

  it("after a rewrite, an idle session stays protected until its reload — however long that takes", async () => {
    vi.useFakeTimers();
    const { mkdirSync, writeFileSync, rmSync } = await import("node:fs");
    const sid = `sdk-${Math.random().toString(36).slice(2)}`;
    const trigger = `${mockConfig.sdkSessionsDir}/${sid}.compact-trigger`;
    try {
      const manager = new LiveSessionManager(makeDeps());
      await manager.getOrCreateLiveSession("telegram:1");
      mockState.instances[0].sessionId = sid;
      const r = manager.reserveCompact("telegram:1", sid);
      if (!r.ok) throw new Error("expected approval");
      mkdirSync(mockConfig.sdkSessionsDir, { recursive: true });
      writeFileSync(trigger, "x"); // the rewrite succeeded
      manager.finishCompact(r);
      vi.advanceTimersByTime(48 * 60 * 60 * 1000);
      expect(manager.isCompactPending("telegram:1")).toBe(true);

      // The next turn consumes the trigger and reloads.
      rmSync(trigger, { force: true });
      mockState.compactTriggered = true;
      await manager.runWithRetry({ key: "telegram:1", prompt: "hi" });
      expect(manager.isCompactPending("telegram:1")).toBe(false);
    } finally {
      rmSync(trigger, { force: true });
      vi.useRealTimers();
    }
  });

  it("the compact reload releases the pending mark", async () => {
    const manager = new LiveSessionManager(makeDeps());
    await manager.getOrCreateLiveSession("telegram:1");
    expect(manager.reserveCompact("telegram:1", "sdk-1").ok).toBe(true);
    mockState.compactTriggered = true;
    await manager.runWithRetry({ key: "telegram:1", prompt: "roll up" });
    expect(mockState.instances[0].closed).toBe(true);
    expect(manager.isCompactPending("telegram:1")).toBe(false);
  });

  it("hot-mounts an authenticated server with the complete existing MCP map", async () => {
    const existing = { type: "http" as const, url: "https://existing.example/mcp" };
    const fresh = {
      type: "http" as const,
      url: "https://docs.example/mcp",
      headers: { Authorization: "Bearer fresh" },
    };
    const manager = new LiveSessionManager(makeDeps({
      buildExternalMcpServers: async () => ({ existing }),
    }));
    await manager.getOrCreateLiveSession("telegram:1");

    await manager.mcp.hotMountExternalMcpServer("docs", fresh);

    expect(mockState.mcpSetCalls).toHaveLength(1);
    expect(mockState.mcpSetCalls[0].servers).toMatchObject({
      existing,
      docs: fresh,
      "tomo-internal": expect.any(Object),
    });
    expect(manager.mcp.mountedExternalMcpServers("telegram:1")).toEqual(new Set(["existing", "docs"]));
  });

  it("leaves sub-sessions and spaces out of a hot-mount, on login and on token refresh", async () => {
    const docs = (token: string) => ({
      type: "http" as const,
      url: "https://docs.example/mcp",
      headers: { Authorization: `Bearer ${token}` },
    });
    const manager = new LiveSessionManager(makeDeps({ buildExternalMcpServers: async () => ({}) }));
    for (const key of ["task:s1", "space:c1", "dm:owner", "telegram:-1"]) await manager.getOrCreateLiveSession(key);

    for (const token of ["login", "refreshed"]) {
      mockState.mcpSetCalls.length = 0;
      await manager.mcp.hotMountExternalMcpServer("docs", docs(token));
      // The owner's and the group's session, each with the new token.
      expect(mockState.mcpSetCalls.map((call) => call.servers.docs)).toEqual([docs(token), docs(token)]);
      expect(manager.mcp.mountedExternalMcpServers("task:s1")).toEqual(new Set());
      expect(manager.mcp.mountedExternalMcpServers("space:c1")).toEqual(new Set());
    }
    expect(manager.mcp.mountedExternalMcpServers("dm:owner")).toEqual(new Set(["docs"]));
    expect(manager.mcp.mountedExternalMcpServers("telegram:-1")).toEqual(new Set(["docs"]));
  });

  it("routes a live session's MCP auth error to the host token refresh", async () => {
    const refreshExternalMcpToken = vi.fn();
    const manager = new LiveSessionManager(makeDeps({ refreshExternalMcpToken }));
    await manager.getOrCreateLiveSession("telegram:1");

    const onMcpAuthError = mockState.instances[0].settings.onMcpAuthError as (name: string) => void;
    expect(onMcpAuthError).toBeTypeOf("function");
    onMcpAuthError("cloudflare-api");

    expect(refreshExternalMcpToken).toHaveBeenCalledWith("cloudflare-api");
  });

  it("does not remount a server whose live config is unchanged", async () => {
    const docs = {
      type: "http" as const,
      url: "https://docs.example/mcp",
      headers: { Authorization: "Bearer existing" },
    };
    const manager = new LiveSessionManager(makeDeps({
      buildExternalMcpServers: async () => ({ docs }),
    }));
    await manager.getOrCreateLiveSession("telegram:1");

    await manager.mcp.hotMountExternalMcpServer("docs", { ...docs });

    expect(mockState.mcpSetCalls).toHaveLength(0);
    expect(manager.mcp.mountedExternalMcpServers("telegram:1")).toEqual(new Set(["docs"]));
  });

  // After `/mcp login` the server is already in the session's mounted set: a
  // skipped hot-mount would leave the session on the expired Bearer token
  // until a daemon restart.
  it("re-mounts an already-mounted server when its OAuth header changed", async () => {
    const docs = {
      type: "http" as const,
      url: "https://docs.example/mcp",
      headers: { Authorization: "Bearer expired" },
    };
    const manager = new LiveSessionManager(makeDeps({
      buildExternalMcpServers: async () => ({ docs }),
    }));
    await manager.getOrCreateLiveSession("telegram:1");
    const refreshed = { ...docs, headers: { Authorization: "Bearer refreshed" } };

    await manager.mcp.hotMountExternalMcpServer("docs", refreshed);

    // ONE call, so there is no window in which an in-flight tool call finds
    // the server missing. In the CLI bundle (2.1.251), a name present in both
    // maps whose config fingerprint changed goes on the reconcile's "will
    // replace" list, and the fingerprint covers `headers`.
    expect(mockState.mcpSetCalls).toHaveLength(1);
    expect(mockState.mcpSetCalls[0].servers).toMatchObject({ docs: refreshed });
    expect(manager.mcp.mountedExternalMcpServers("telegram:1")).toEqual(new Set(["docs"]));
    expect(vi.mocked(log.info)).toHaveBeenCalledWith(
      { serverName: "docs", sessions: 1 },
      "External MCP server hot-mounted into live sessions",
    );
  });

  it("never drops the server from any pushed map while re-authenticating", async () => {
    const docs = {
      type: "http" as const,
      url: "https://docs.example/mcp",
      headers: { Authorization: "Bearer expired" },
    };
    const manager = new LiveSessionManager(makeDeps({
      buildExternalMcpServers: async () => ({ docs }),
    }));
    await manager.getOrCreateLiveSession("telegram:1");

    await manager.mcp.hotMountExternalMcpServer("docs", {
      ...docs,
      headers: { Authorization: "Bearer refreshed" },
    });

    // A map without it, even for a moment, fails an in-flight tool call.
    for (const call of mockState.mcpSetCalls) {
      expect(call.servers).toHaveProperty("docs");
    }
  });

  it("refuses new hot-mounts once shutdown has started", async () => {
    const manager = new LiveSessionManager(makeDeps());
    await manager.getOrCreateLiveSession("telegram:1");
    await manager.stop();
    mockState.mcpSetCalls = [];

    await manager.mcp.hotMountExternalMcpServer("docs", { type: "http", url: "https://docs.example/mcp" });

    expect(mockState.mcpSetCalls).toHaveLength(0);
    expect(vi.mocked(log.info)).toHaveBeenCalledWith(
      { serverName: "docs" },
      "Ignoring an external MCP hot-mount during shutdown",
    );
  });

  it("drains an in-flight hot-mount before stop() closes its session", async () => {
    let releaseSet!: () => void;
    const setGate = new Promise<void>((resolve) => { releaseSet = resolve; });
    const order: string[] = [];
    mockState.mcpSetImpl = async () => {
      await setGate;
      order.push("hot-mount");
      return { added: ["docs"], removed: [], errors: {} };
    };
    const manager = new LiveSessionManager(makeDeps());
    await manager.getOrCreateLiveSession("telegram:1");

    const mounting = manager.mcp.hotMountExternalMcpServer("docs", {
      type: "http",
      url: "https://docs.example/mcp",
    });
    await flushMicrotasks();

    const stopping = manager.stop().then(() => order.push("stop"));
    // A stop() that does not drain first resolves inside this window, and —
    // because the fake's close() invalidates the outstanding control request,
    // as the real one does — the hot-mount then fails instead of completing.
    await flushMicrotasks(50);
    releaseSet();
    await stopping;
    await mounting;

    expect(order).toEqual(["hot-mount", "stop"]);
    // The mount completed against a live session, so it was never recorded
    // as a failure.
    expect(vi.mocked(log.warn)).not.toHaveBeenCalledWith(
      expect.objectContaining({ serverName: "docs" }),
      "External MCP hot-mount failed for live sessions; a later session will retry",
    );
  });

  it("discards a hot-mount result when its session was replaced in flight", async () => {
    let releaseSet!: () => void;
    const setGate = new Promise<void>((resolve) => { releaseSet = resolve; });
    mockState.mcpSetImpl = async () => {
      await setGate;
      return { added: ["docs"], removed: [], errors: {} };
    };
    const manager = new LiveSessionManager(makeDeps());
    const original = fake(await manager.getOrCreateLiveSession("telegram:1"));

    const mounting = manager.mcp.hotMountExternalMcpServer("docs", {
      type: "http",
      url: "https://docs.example/mcp",
    });
    await flushMicrotasks();
    expect(mockState.mcpSetCalls).toHaveLength(1);

    manager.closeLiveSession("telegram:1");
    const replacement = fake(await manager.getOrCreateLiveSession("telegram:1"));
    expect(replacement).not.toBe(original);
    releaseSet();
    await mounting;

    expect(manager.mcp.mountedExternalMcpServers("telegram:1")).toEqual(new Set());
    mockState.mcpSetImpl = null;
    await manager.mcp.hotMountExternalMcpServer("docs", {
      type: "http",
      url: "https://docs.example/mcp",
    });
    expect(mockState.mcpSetCalls).toHaveLength(2);
    expect(mockState.mcpSetCalls[1].session).toBe(replacement);
  });

  it("serializes simultaneous hot-mounts so neither replacement drops the other", async () => {
    const manager = new LiveSessionManager(makeDeps());
    await manager.getOrCreateLiveSession("telegram:1");

    await Promise.all([
      manager.mcp.hotMountExternalMcpServer("alpha", { type: "http", url: "https://alpha.example/mcp" }),
      manager.mcp.hotMountExternalMcpServer("beta", { type: "http", url: "https://beta.example/mcp" }),
    ]);

    expect(mockState.mcpSetCalls).toHaveLength(2);
    expect(mockState.mcpSetCalls[0].servers).toHaveProperty("alpha");
    expect(mockState.mcpSetCalls[1].servers).toMatchObject({
      alpha: expect.any(Object),
      beta: expect.any(Object),
      "tomo-internal": expect.any(Object),
    });
    expect(manager.mcp.mountedExternalMcpServers("telegram:1")).toEqual(new Set(["alpha", "beta"]));
  });

  it("waits for an already-started session creation before hot-mounting", async () => {
    let releaseBuild!: () => void;
    const buildGate = new Promise<void>((resolve) => { releaseBuild = resolve; });
    const manager = new LiveSessionManager(makeDeps({
      buildExternalMcpServers: async () => {
        await buildGate;
        return {};
      },
    }));

    const creating = manager.getOrCreateLiveSession("telegram:1");
    const mounting = manager.mcp.hotMountExternalMcpServer("docs", {
      type: "http",
      url: "https://docs.example/mcp",
    });
    await flushMicrotasks();
    expect(mockState.mcpSetCalls).toHaveLength(0);

    releaseBuild();
    await creating;
    await mounting;
    expect(mockState.mcpSetCalls).toHaveLength(1);
    expect(manager.mcp.mountedExternalMcpServers("telegram:1")).toContain("docs");
  });

  it("keeps next-session fallback when the runtime lacks MCP updates", async () => {
    mockState.mcpSetImpl = async () => null;
    const manager = new LiveSessionManager(makeDeps());
    await manager.getOrCreateLiveSession("telegram:1");

    await manager.mcp.hotMountExternalMcpServer("docs", {
      type: "http",
      url: "https://docs.example/mcp",
    });

    expect(manager.mcp.mountedExternalMcpServers("telegram:1")).not.toContain("docs");
    expect(log.warn).toHaveBeenCalledWith(
      { serverName: "docs", sessions: 1 },
      "Agent SDK does not support live MCP updates; a later session will mount the server",
    );
  });

  it("keeps bookkeeping unchanged and logs once when the control request fails", async () => {
    mockState.mcpSetImpl = async () => { throw new Error("control unavailable"); };
    const manager = new LiveSessionManager(makeDeps());
    await manager.getOrCreateLiveSession("telegram:1");

    await manager.mcp.hotMountExternalMcpServer("docs", {
      type: "http",
      url: "https://docs.example/mcp",
    });

    expect(manager.mcp.mountedExternalMcpServers("telegram:1")).not.toContain("docs");
    const failureMessage = "External MCP hot-mount failed for live sessions; a later session will retry";
    expect(log.warn).toHaveBeenCalledWith(
      { serverName: "docs", failures: [{ key: "telegram:1", error: "control unavailable" }] },
      failureMessage,
    );
    expect(vi.mocked(log.warn).mock.calls.filter(([, message]) => message === failureMessage)).toHaveLength(1);
  });
});

describe("LiveSessionManager idle reaper", () => {
  const HOUR = 60 * 60 * 1000;

  async function idleSession(key = "telegram:-100") {
    const manager = new LiveSessionManager(makeDeps());
    const session = await manager.getOrCreateLiveSession(key);
    const fake = mockState.instances[mockState.instances.length - 1];
    return { manager, session, fake, key };
  }

  it("closes a session idle past the timeout, and the next message builds a fresh one", async () => {
    const { manager, fake, key } = await idleSession();
    expect(manager.reapIdleSessions(fake.lastActivityAt() + HOUR - 1)).toEqual([]);
    expect(fake.closed).toBe(false);

    expect(manager.reapIdleSessions(fake.lastActivityAt() + HOUR)).toEqual([key]);
    expect(fake.closed).toBe(true);
    expect(manager.isAlive(key)).toBe(false);

    const next = await manager.getOrCreateLiveSession(key);
    expect(next).not.toBe(fake);
    expect(mockState.instances).toHaveLength(2);
  });

  it("measures idleness from the last hand-out, not from creation", async () => {
    vi.useFakeTimers();
    try {
      const { manager, fake, key } = await idleSession();
      const created = fake.lastActivityAt();
      vi.advanceTimersByTime(HOUR - 1000);
      await manager.getOrCreateLiveSession(key); // a turn reuses it
      expect(manager.reapIdleSessions(created + HOUR + 1)).toEqual([]);
      expect(fake.closed).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["a turn is running", (f: FakeSession) => { f.busy = true; }],
    ["background tasks are live", (f: FakeSession) => { f.background = true; }],
    ["an ambient watcher is live", (f: FakeSession) => { f.ambient = true; }],
    ["a task report is still due", (f: FakeSession) => { f.awaitingReport = true; }],
  ])("keeps an idle-looking session while %s, and restarts its clock", async (_label, arrange) => {
    const { manager, fake } = await idleSession();
    arrange(fake);
    const later = fake.lastActivityAt() + 2 * HOUR;
    expect(manager.reapIdleSessions(later)).toEqual([]);
    expect(fake.closed).toBe(false);
    // The clock restarted at that sweep: settling down does not reap at once.
    Object.assign(fake, { busy: false, background: false, ambient: false, awaitingReport: false });
    expect(manager.reapIdleSessions(fake.lastActivityAt() + 1000)).toEqual([]);
    expect(fake.closed).toBe(false);
  });

  it("stops waiting for a task report once the report window has passed", async () => {
    // The report was folded into a turn that was already running, so the flag
    // never clears: past the window it must not keep the session alive.
    const { manager, fake, key } = await idleSession();
    Object.assign(fake, { awaitingReport: true, awaitingReportAgeMs: TASK_REPORT_WAIT_MS });
    expect(manager.reapIdleSessions(fake.lastActivityAt() + HOUR)).toEqual([key]);
    expect(fake.closed).toBe(true);
  });

  it("keeps a session whose SDK id the registry has not stored yet, and restarts its clock", async () => {
    // The registry refused the link after a turn: the live session holds the
    // only usable id, and closing it would resume an older one or start fresh.
    const deps = makeDeps();
    deps.setSdkSessionId = vi.fn(() => { throw new Error("session registry could not be read"); });
    const manager = new LiveSessionManager(deps);
    mockState.sendImpl = async () => "hello";
    await manager.runWithRetry({ key: "telegram:1", prompt: "hi" });
    const fake = mockState.instances[0];
    const later = fake.lastActivityAt() + 2 * HOUR;
    expect(manager.reapIdleSessions(later)).toEqual([]);
    expect(fake.closed).toBe(false);
    expect(manager.reapIdleSessions(fake.lastActivityAt() + 1000)).toEqual([]);
  });

  it("keeps a session whose compact is waiting on its reload", async () => {
    const { manager, fake, key } = await idleSession();
    expect(manager.reserveCompact(key, "sdk-1").ok).toBe(true);
    expect(manager.reapIdleSessions(fake.lastActivityAt() + 2 * HOUR)).toEqual([]);
    expect(fake.closed).toBe(false);
  });

  it("leaves a prompt-stale session to its own retirement", async () => {
    mockState.groupCompactStyle = "sdk";
    let prompt = "v1";
    const manager = new LiveSessionManager(makeDeps({ buildIdentityPrompt: () => prompt }));
    await manager.getOrCreateLiveSession("telegram:-1");
    const stale = mockState.instances[0];
    stale.busy = true;
    prompt = "v2";
    await manager.getOrCreateLiveSession("telegram:-2");
    stale.busy = false; // idle, but retireWhenIdle is still parked on waitForIdle
    expect(manager.reapIdleSessions(stale.lastActivityAt() + 2 * HOUR)).not.toContain("telegram:-1");
  });

  it("does nothing when the timeout is 0", async () => {
    mockConfig.liveSessionIdleTimeoutMs = 0;
    const { manager, fake } = await idleSession();
    expect(manager.reapIdleSessions(fake.lastActivityAt() + 100 * HOUR)).toEqual([]);
    expect(fake.closed).toBe(false);
  });

  it("a message that arrives while a reaped session is still exiting waits for it, then resumes", async () => {
    let exited!: () => void;
    mockState.closeGate = new Promise<void>((r) => { exited = r; });
    try {
      const { manager, fake, key } = await idleSession();
      expect(manager.reapIdleSessions(fake.lastActivityAt() + HOUR)).toEqual([key]);
      let resumed = false;
      const next = manager.getOrCreateLiveSession(key).then((s) => { resumed = true; return s; });
      await flushMicrotasks();
      await new Promise((r) => setTimeout(r, 10));
      // The old CLI may still append exit-time records: no second child on the same transcript yet.
      expect(resumed).toBe(false);
      expect(mockState.instances).toHaveLength(1);
      exited();
      const session = await next;
      expect(session).not.toBe(fake);
      expect(mockState.instances).toHaveLength(2);
    } finally {
      mockState.closeGate = null;
    }
  });

  it("a rewind that starts while a reaped session is exiting still holds the key", async () => {
    let exited!: () => void;
    mockState.closeGate = new Promise<void>((r) => { exited = r; });
    const { manager, fake, key } = await idleSession();
    expect(manager.reapIdleSessions(fake.lastActivityAt() + HOUR)).toEqual([key]);
    let resumed = false;
    const next = manager.getOrCreateLiveSession(key).then((s) => { resumed = true; return s; });
    await flushMicrotasks(); // parked on the reap close
    const suspending = manager.suspendForRewind(key); // takes the hold now, then waits on the same close
    exited();
    const { release } = await suspending;
    await new Promise((r) => setTimeout(r, 10));
    // Woken by the close, it must see the rewind's hold: nothing built on the pre-rewind conversation.
    expect(resumed).toBe(false);
    expect(mockState.instances).toHaveLength(1);
    release();
    expect(await next).not.toBe(fake);
    expect(mockState.instances).toHaveLength(2);
  });

  it("waits out a child that takes until the SDK's SIGKILL to exit", async () => {
    vi.useFakeTimers();
    try {
      // close → ~2s grace → SIGTERM → 5s → SIGKILL: a child can take ~7s.
      mockState.closeGate = new Promise<void>((r) => { setTimeout(r, SDK_CLI_KILL_MS + 500); });
      const { manager, fake, key } = await idleSession();
      expect(manager.reapIdleSessions(fake.lastActivityAt() + HOUR)).toEqual([key]);
      let resumed = false;
      const next = manager.getOrCreateLiveSession(key).then((s) => { resumed = true; return s; });
      await vi.advanceTimersByTimeAsync(SDK_CLI_KILL_MS + 400);
      expect(resumed).toBe(false);
      expect(mockState.instances).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(100);
      expect(await next).not.toBe(fake);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a rewind of a reaped key waits for its CLI to exit before snapshotting", async () => {
    let exited!: () => void;
    mockState.closeGate = new Promise<void>((r) => { exited = r; });
    const { manager, fake, key } = await idleSession();
    expect(manager.reapIdleSessions(fake.lastActivityAt() + HOUR)).toEqual([key]);
    let suspended = false;
    const suspend = manager.suspendForRewind(key).then((r) => { suspended = true; return r; });
    await new Promise((r) => setTimeout(r, 10));
    expect(suspended).toBe(false); // the old CLI may still be writing the transcript being forked
    exited();
    (await suspend).release();
    expect(suspended).toBe(true);
  });

  it("refuses a compact reservation while a reaped session is exiting, and approves it once it is gone", async () => {
    let exited!: () => void;
    mockState.closeGate = new Promise<void>((r) => { exited = r; });
    const { manager, fake, key } = await idleSession();
    expect(manager.reapIdleSessions(fake.lastActivityAt() + HOUR)).toEqual([key]);
    // The CLI rollup would rename the transcript the old child is still writing.
    expect(manager.reserveCompact(key, "sdk-1")).toMatchObject({ ok: false, reason: "session-closing" });
    exited();
    await flushMicrotasks();
    expect(manager.reserveCompact(key, "sdk-1").ok).toBe(true); // the retry
  });

  it("keeps the closing entry where the next lookup finds it", async () => {
    let exited!: () => void;
    mockState.closeGate = new Promise<void>((r) => { exited = r; });
    const { manager, fake, key } = await idleSession();
    manager.reapIdleSessions(fake.lastActivityAt() + HOUR);
    expect(manager.keyForSdkSession("sdk-1")).toBe(key);
    manager.closeLiveSession(key); // e.g. a model switch: must not drop the closing entry
    let resumed = false;
    const next = manager.getOrCreateLiveSession(key).then((s) => { resumed = true; return s; });
    await new Promise((r) => setTimeout(r, 10));
    expect(resumed).toBe(false);
    exited();
    expect(await next).not.toBe(fake);
  });

  it("gives up waiting on a reaped session that never finishes exiting", async () => {
    vi.useFakeTimers();
    mockState.closeGate = new Promise<void>(() => {});
    try {
      const { manager, fake, key } = await idleSession();
      expect(manager.reapIdleSessions(fake.lastActivityAt() + HOUR)).toEqual([key]);
      const next = manager.getOrCreateLiveSession(key);
      await vi.advanceTimersByTimeAsync(IDLE_REAP_CLOSE_WAIT_MS);
      expect(await next).not.toBe(fake);
    } finally {
      mockState.closeGate = null;
      vi.useRealTimers();
    }
  });

  it("keeps a session while an explicit MCP reconnect is running on it", async () => {
    let done!: () => void;
    mockState.reconnectGate = new Promise<void>((r) => { done = r; });
    try {
      const { manager, fake, key } = await idleSession();
      const reconnect = manager.mcp.reconnectMcpServer(key, "github");
      await flushMicrotasks();
      expect(manager.reapIdleSessions(fake.lastActivityAt() + 2 * HOUR)).toEqual([]);
      expect(fake.closed).toBe(false);
      done();
      await reconnect;
    } finally {
      mockState.reconnectGate = null;
    }
  });

  it("stops its timer once no session is alive, even if a dead one is still in the map", async () => {
    vi.useFakeTimers();
    try {
      mockConfig.liveSessionIdleTimeoutMs = 5 * IDLE_REAP_SWEEP_MS;
      const { fake } = await idleSession();
      fake.closed = true; // died on its own (crash, error path): nothing reaps it
      vi.advanceTimersByTime(IDLE_REAP_SWEEP_MS);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("runs on its own timer, and stop() ends it", async () => {
    vi.useFakeTimers();
    try {
      mockConfig.liveSessionIdleTimeoutMs = 5 * IDLE_REAP_SWEEP_MS;
      const { manager, fake } = await idleSession();
      vi.advanceTimersByTime(5 * IDLE_REAP_SWEEP_MS);
      expect(fake.closed).toBe(true);
      await flushMicrotasks(); // the (bounded) wait for the closed CLI to exit settles
      expect(vi.getTimerCount()).toBe(0); // nothing left to watch: the timer stops itself

      await manager.getOrCreateLiveSession("telegram:2");
      expect(vi.getTimerCount()).toBe(1);
      await manager.stop();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("LiveSessionManager memory change notes", () => {
  type Lines = { memory: string[]; people: string[] };
  /** Prompt build and the before-turn re-read see the same files by default;
   *  `strictRead` overrides what the strict re-read returns (or throws). */
  function setup(initial: Lines, opts: { strictRead?: () => Lines; identity?: () => string } = {}) {
    let files = initial;
    mockState.buildContext = () => files;
    const manager = new LiveSessionManager(makeDeps({
      ...(opts.identity ? { buildIdentityPrompt: opts.identity } : {}),
      promptContextSnapshot: (_key, { strict }) => (strict && opts.strictRead ? opts.strictRead() : files),
    }));
    return { manager, set: (next: Lines) => { files = next; } };
  }
  const mem = (...memory: string[]): Lines => ({ memory, people: [] });

  it("tells each live session a small added line once, and keeps it", async () => {
    const { manager, set } = setup(mem("- [Travel](travel.md)"));
    const dm = fake(await manager.getOrCreateLiveSession("dm:owner"));
    const group = fake(await manager.getOrCreateLiveSession("telegram:-1"));
    expect(manager.promptNotes.take("dm:owner")).toBeUndefined();

    set(mem("- [Travel](travel.md)", "- [Coffee](coffee.md)"));
    expect(await manager.getOrCreateLiveSession("dm:owner")).toBe(dm);
    const ticket = manager.promptNotes.take("dm:owner")!;
    expect(ticket.prefix).toContain('<tomo-event type="memory" name="changed"');
    expect(ticket.prefix).toContain("+ - [Coffee](coffee.md)");
    expect(ticket.prefix.endsWith("\n\n")).toBe(true);
    manager.promptNotes.settle(ticket);
    expect(manager.promptNotes.take("dm:owner")).toBeUndefined();
    expect(manager.promptNotes.take("telegram:-1")?.prefix).toContain("Coffee");
    expect(dm.closed).toBe(false);
    expect(group.closed).toBe(false);
    // No live session for the key: the next one is built with the current text.
    expect(manager.promptNotes.take("telegram:2")).toBeUndefined();
  });

  it("snapshots the lines the prompt was built from, not a second read", async () => {
    let built = mem("- a");
    mockState.buildContext = () => built;
    const manager = new LiveSessionManager(makeDeps({
      promptContextSnapshot: () => mem("- a", "- b"),
    }));
    await manager.getOrCreateLiveSession("dm:owner");
    built = mem("- a", "- b");
    // The prompt holds only "- a": "- b" must be told.
    expect(manager.promptNotes.take("dm:owner")?.prefix).toContain("+ - b");
  });

  it("tells a change again when its turn did not complete; stale tickets cross nothing", async () => {
    const { manager, set } = setup(mem("- a"));
    await manager.getOrCreateLiveSession("dm:owner");
    set(mem("- a", "- b"));
    const t1 = manager.promptNotes.take("dm:owner")!;
    manager.promptNotes.restore(t1);
    const t2 = manager.promptNotes.take("dm:owner")!;
    expect(t2.prefix).toContain("+ - b");
    set(mem("- a", "- b", "- c"));
    // One note in flight: a steered turn gets none, and t1's late settle
    // does not release t2.
    manager.promptNotes.settle(t1);
    expect(manager.promptNotes.take("dm:owner")).toBeUndefined();
    manager.promptNotes.settle(t2);
    const t3 = manager.promptNotes.take("dm:owner")!;
    expect(t3.prefix).toContain("+ - c");
    expect(t3.prefix).not.toContain("+ - b");
    // A stale restore must not roll t3 back to the snapshot before b.
    manager.promptNotes.restore(t1);
    manager.promptNotes.restore(t2);
    manager.promptNotes.settle(t3);
    expect(manager.promptNotes.take("dm:owner")).toBeUndefined();
  });

  it("a ticket from a replaced session does not touch its replacement", async () => {
    const { manager, set } = setup(mem("- a"));
    const old = fake(await manager.getOrCreateLiveSession("dm:owner"));
    set(mem("- a", "- b"));
    const stale = manager.promptNotes.take("dm:owner")!;
    old.closed = true;
    await manager.getOrCreateLiveSession("dm:owner");
    set(mem("- a", "- b", "- c"));
    const fresh = manager.promptNotes.take("dm:owner")!;
    expect(fresh.prefix).toContain("+ - c");
    expect(fresh.prefix).not.toContain("+ - b");
    manager.promptNotes.settle(stale);
    manager.promptNotes.restore(fresh);
    expect(manager.promptNotes.take("dm:owner")?.prefix).toContain("+ - c");
  });

  it.each([
    ["lines reordered", mem("## Work", "- a", "## Home"), mem("## Work", "## Home", "- a")],
    ["a heading added", mem("- a"), mem("## New", "- a")],
    ["a heading removed", mem("## Work", "- a"), mem("- a")],
    ["more lines than a note may carry", mem("- a"),
      mem("- a", ...Array.from({ length: 11 }, (_, i) => `- n${i}`))],
  ])("tells the session to read its memory again for %s, once, and keeps it", async (_what, before, after) => {
    const { manager, set } = setup(before);
    const first = fake(await manager.getOrCreateLiveSession("dm:owner"));
    set(after);
    const ticket = manager.promptNotes.take("dm:owner")!;
    expect(ticket.prefix).toContain("read the current version: memory_read for MEMORY.md and private/MEMORY.md");
    expect(ticket.prefix).not.toContain("- a");
    manager.promptNotes.settle(ticket);
    expect(manager.promptNotes.take("dm:owner")).toBeUndefined();
    expect(first.closed).toBe(false);
    expect(await manager.getOrCreateLiveSession("dm:owner")).toBe(first);
  });

  it("does not point a group session at private memory", async () => {
    const { manager, set } = setup(mem("- a"));
    await manager.getOrCreateLiveSession("telegram:-1");
    set(mem("- a", "# Heading"));
    const { prefix } = manager.promptNotes.take("telegram:-1")!;
    expect(prefix).toContain("read the current version");
    expect(prefix).not.toContain("private/");
  });

  it("gives a summoned group's turn on the dm: session no note, and keeps the change for the owner's next turn", async () => {
    let own = true;
    let files = mem("- a");
    mockState.buildContext = () => files;
    const manager = new LiveSessionManager(makeDeps({
      isOwnAudienceTurn: () => own,
      promptContextSnapshot: () => files,
    }));
    await manager.getOrCreateLiveSession("dm:owner");
    files = mem("- a", "- [Secret](private/secret.md)");
    own = false;
    expect(manager.promptNotes.take("dm:owner")).toBeUndefined();
    own = true;
    expect(manager.promptNotes.take("dm:owner")?.prefix).toContain("+ - [Secret](private/secret.md)");
  });

  it("notes up to the line limit", async () => {
    const { manager, set } = setup(mem("- a"));
    const first = fake(await manager.getOrCreateLiveSession("dm:owner"));
    set(mem("- a", ...Array.from({ length: 10 }, (_, i) => `- n${i}`)));
    expect(manager.promptNotes.take("dm:owner")?.prefix).toContain("+ - n9");
    expect(first.closed).toBe(false);
  });

  it("tells it to read again when the turn that carried that note did not complete", async () => {
    const { manager, set } = setup(mem("- a"));
    await manager.getOrCreateLiveSession("dm:owner");
    set(mem("- a", "# Heading"));
    manager.promptNotes.restore(manager.promptNotes.take("dm:owner")!);
    expect(manager.promptNotes.take("dm:owner")?.prefix).toContain("read the current version");
  });

  // A prompt-stale session takes no note (it is about to be replaced). An
  // identity change does not mark the DM stale, so its notes are not held
  // behind a retirement that waits on background work.
  it("keeps telling the DM about memory changes after an identity change, background work running", async () => {
    let identity = "identity-v1";
    const { manager, set } = setup(mem("- a"), { identity: () => identity });
    const dm = fake(await manager.getOrCreateLiveSession("dm:owner"));
    dm.background = true;
    identity = "identity-v2";
    expect(await manager.getOrCreateLiveSession("dm:owner")).toBe(dm);
    set(mem("- a", "- b"));
    expect(manager.promptNotes.take("dm:owner")?.prefix).toContain("+ - b");
  });

  describe("when the strict re-read fails", () => {
    const failing = () => { throw new Error("EACCES"); };

    it("sends no note, and keeps the session when a rebuilt prompt would be the same", async () => {
      const { manager } = setup(mem("- a"), { strictRead: failing });
      const first = fake(await manager.getOrCreateLiveSession("dm:owner"));
      expect(manager.promptNotes.take("dm:owner")).toBeUndefined();
      expect(manager.promptNotes.take("dm:owner")).toBeUndefined();
      expect(first.closed).toBe(false);
    });

    it("lists nothing and says to read again, once, when a rebuilt prompt would differ", async () => {
      const { manager, set } = setup(mem("- a"), { strictRead: failing });
      const first = fake(await manager.getOrCreateLiveSession("dm:owner"));
      set(mem("- a", "- b"));
      const ticket = manager.promptNotes.take("dm:owner")!;
      expect(ticket.prefix).toContain("read the current version");
      expect(ticket.prefix).not.toContain("- b");
      manager.promptNotes.settle(ticket);
      expect(manager.promptNotes.take("dm:owner")).toBeUndefined();
      expect(first.closed).toBe(false);
    });
  });

  describe("on a session that gets replaced", () => {
    function recordSends() {
      const sent: Array<{ prompt: string; session: unknown }> = [];
      return sent;
    }

    it("keeps the note when the turn runs on the session it was written for", async () => {
      const { manager, set } = setup(mem("- a"));
      await manager.getOrCreateLiveSession("dm:owner");
      set(mem("- a", "- b"));
      const ticket = manager.promptNotes.take("dm:owner")!;
      const sent = recordSends();
      mockState.sendImpl = async (prompt, session) => { sent.push({ prompt, session }); return "ok"; };
      await manager.runWithRetry({ key: "dm:owner", prompt: `${ticket.prefix}hi`, contextNote: ticket });
      expect(sent.map((x) => x.prompt)).toEqual([`${ticket.prefix}hi`]);
    });

    it("drops it when an identity change retires the session before the turn reaches it", async () => {
      mockState.groupCompactStyle = "sdk";
      let identity = "identity-v1";
      const { manager, set } = setup(mem("- a"), { identity: () => identity });
      const old = fake(await manager.getOrCreateLiveSession("telegram:-1"));
      set(mem("- a", "- b"));
      identity = "identity-v2";
      const ticket = manager.promptNotes.take("telegram:-1")!;
      const sent = recordSends();
      mockState.sendImpl = async (prompt, session) => { sent.push({ prompt, session }); return "ok"; };
      await manager.runWithRetry({ key: "telegram:-1", prompt: `${ticket.prefix}hi`, contextNote: ticket });
      expect(sent).toHaveLength(1);
      expect(sent[0].session).not.toBe(old);
      expect(sent[0].prompt).toBe("hi");
    });

    it("drops it from the retry after a session error", async () => {
      const { manager, set } = setup(mem("- a"));
      await manager.getOrCreateLiveSession("dm:owner");
      set(mem("- a", "- b"));
      const ticket = manager.promptNotes.take("dm:owner")!;
      const sent = recordSends();
      mockState.sendImpl = async (prompt, session) => {
        sent.push({ prompt, session });
        if (sent.length === 1) throw new Error("Session is closed");
        return "ok";
      };
      await manager.runWithRetry({ key: "dm:owner", prompt: `${ticket.prefix}hi`, contextNote: ticket });
      expect(sent).toHaveLength(2);
      expect(sent[0].prompt).toBe(`${ticket.prefix}hi`);
      expect(sent[1].session).not.toBe(sent[0].session);
      expect(sent[1].prompt).toBe("hi");
    });
  });
});

describe("LiveSessionManager.runWithRetry", () => {
  it("records the new SDK session id, stats, and context nudge on success", async () => {
    const deps = makeDeps();
    const manager = new LiveSessionManager(deps);
    mockState.sendImpl = async (_prompt, session) => {
      session.lastResult = { contextUsed: 5, contextMax: 100 };
      return "hello";
    };

    const response = await manager.runWithRetry({ key: "telegram:1", prompt: "hi" });

    expect(response).toBe("hello");
    expect(deps.setSdkSessionId).toHaveBeenCalledWith("telegram:1", "sdk-1");
    expect(deps.updateStats).toHaveBeenCalledWith("telegram:1", { contextUsed: 5, contextMax: 100 });
    expect(deps.maybeNudgeCompact).toHaveBeenCalledWith("telegram:1", { contextUsed: 5, contextMax: 100 });
    expect(deps.handleTurnComplete).toHaveBeenCalledWith("telegram:1");
  });

  it("signals turn completion even when the turn compacted (deferred restarts must not be stranded)", async () => {
    const deps = makeDeps();
    const manager = new LiveSessionManager(deps);
    mockState.compactTriggered = true;
    mockState.sendImpl = async () => "hello";

    await manager.runWithRetry({ key: "telegram:1", prompt: "hi" });

    // The compact path returns early — before the context-pressure check —
    // but a turn still ended, so the end-of-turn restart fallback must fire.
    expect(deps.handleTurnComplete).toHaveBeenCalledWith("telegram:1");
    expect(deps.maybeNudgeCompact).not.toHaveBeenCalled();
  });

  // Every way a turn can end in an error still ends a turn: a restart deferred
  // to the end of this turn must fire. The timeout path retires the session
  // and rethrows from `dispatchTurn`, never reaching `recordTurnCompletion`.
  it.each([
    ["an SDK result error", () => new SdkResultError("boom", "error_during_execution"), "throws"],
    ["a query timeout", () => new Error("Query timed out after 10 minutes"), "throws"],
    ["an unrecoverable session error", () => new Error("something entirely unrecognised"), "throws"],
  ] as const)("signals turn completion when the turn ends in %s", async (_label, error, outcome) => {
    const deps = makeDeps();
    const manager = new LiveSessionManager(deps);
    mockState.sendImpl = async () => { throw error(); };

    const run = manager.runWithRetry({ key: "telegram:1", prompt: "hi" });
    if (outcome === "throws") await expect(run).rejects.toThrow();
    else await expect(run).resolves.toBeDefined();

    expect(deps.handleTurnComplete).toHaveBeenCalledWith("telegram:1");
  });

  it("signals turn completion for a turn refused during shutdown", async () => {
    const deps = makeDeps();
    const manager = new LiveSessionManager(deps);

    await manager.stop();
    expect(await manager.runWithRetry({ key: "telegram:1", prompt: "hi" })).toBe(SHUTDOWN_NOT_PROCESSED);

    expect(deps.handleTurnComplete).toHaveBeenCalledWith("telegram:1");
  });

  it("keeps the answer when the registry refuses the link, and persists it on a later turn", async () => {
    // setSdkSessionId throws while the registry file is unreadable
    // (SessionRegistryReadError). That happens AFTER the model answered, so
    // it must not fail the turn — and it must be retried even once the
    // registry's last-good state reports some other (stale) link for the
    // key, which the plain "no link yet" guard would treat as done.
    const deps = makeDeps();
    let refuse = true;
    deps.setSdkSessionId = vi.fn(() => { if (refuse) throw new Error("session registry could not be read"); });
    deps.getSdkSessionId = vi.fn(() => undefined);
    const manager = new LiveSessionManager(deps);
    mockState.sendImpl = async () => "hello";

    await expect(manager.runWithRetry({ key: "telegram:1", prompt: "hi" })).resolves.toBe("hello");
    expect(deps.setSdkSessionId).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ key: "telegram:1", sessionId: "sdk-1" }),
      expect.stringContaining("will retry"),
    );

    // Still refusing: another turn, another attempt, still a good answer.
    await expect(manager.runWithRetry({ key: "telegram:1", prompt: "again" })).resolves.toBe("hello");
    expect(deps.setSdkSessionId).toHaveBeenCalledTimes(2);

    // Registry readable again — but its last-good state names a stale link.
    refuse = false;
    deps.getSdkSessionId = vi.fn(() => "sdk-stale");
    await expect(manager.runWithRetry({ key: "telegram:1", prompt: "third" })).resolves.toBe("hello");
    expect(deps.setSdkSessionId).toHaveBeenCalledTimes(3);
    expect(deps.setSdkSessionId).toHaveBeenLastCalledWith("telegram:1", "sdk-1");
    expect(log.info).toHaveBeenCalledWith({ sessionId: "sdk-1", key: "telegram:1" }, "Session ID persisted on retry");

    // Persisted: a fourth turn does not touch the link again.
    await manager.runWithRetry({ key: "telegram:1", prompt: "fourth" });
    expect(deps.setSdkSessionId).toHaveBeenCalledTimes(3);
  });

  describe("a new conversation's link is stored when its first turn starts (the SDK's init), not only at its result", () => {
    function linked() {
      const links = new Map<string, string>();
      const deps = makeDeps({
        getSdkSessionId: vi.fn((key: string) => links.get(key)),
        setSdkSessionId: vi.fn((key: string, id: string) => { links.set(key, id); }),
      });
      return { links, deps, manager: new LiveSessionManager(deps) };
    }
    const plannedId = () => (mockState.sessionContexts.find((c) => c.sessionKey === "telegram:1") as { newSdkSessionId?: string }).newSdkSessionId;
    const init = () => (mockState.instances.at(-1)!.settings.onInit as () => void)();
    const writeTranscript = async (id: string) => {
      const { writeFileSync } = await import("node:fs");
      const { join } = await import("node:path");
      writeFileSync(join(mockConfig.sdkSessionsDir, `${id}.jsonl`), "{}\n");
    };

    it("the id is chosen here and given to the SDK; a turn that dies with no result leaves the conversation linked", async () => {
      const { links, manager } = linked();
      let linkedDuringTurn: string | undefined;
      mockState.sendImpl = async () => {
        await writeTranscript(plannedId()!); // the CLI, before it says init
        init();
        linkedDuringTurn = links.get("telegram:1");
        throw new Error("the daemon died here");
      };
      await expect(manager.runWithRetry({ key: "telegram:1", prompt: "hi" })).rejects.toThrow();
      expect(plannedId()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(linkedDuringTurn).toBe(plannedId());
      expect(links.get("telegram:1")).toBe(plannedId());
    });

    it("stores nothing at init while no transcript is written (no link to a conversation that does not exist)", async () => {
      const { links, deps, manager } = linked();
      mockState.sendImpl = async () => { init(); throw new Error("died before writing"); };
      await expect(manager.runWithRetry({ key: "telegram:1", prompt: "hi" })).rejects.toThrow();
      expect(links.has("telegram:1")).toBe(false);
      expect(deps.setSdkSessionId).not.toHaveBeenCalled();
    });

    it("a registry that refuses the write at init does not fail the turn; the result stores the link", async () => {
      const { deps, manager } = linked();
      let refuse = true;
      deps.setSdkSessionId = vi.fn(() => { if (refuse) { refuse = false; throw new Error("session registry could not be read"); } });
      mockState.sendImpl = async () => { await writeTranscript(plannedId()!); init(); return "hello"; };
      await expect(manager.runWithRetry({ key: "telegram:1", prompt: "hi" })).resolves.toBe("hello");
      expect(deps.setSdkSessionId).toHaveBeenCalledTimes(2);
    });

    it("corrects the link in place when the SDK ran the conversation under another id than it was given", async () => {
      const { links, deps, manager } = linked();
      mockState.sendImpl = async () => { await writeTranscript(plannedId()!); init(); return "ok"; }; // the fake session reports "sdk-1"
      await manager.runWithRetry({ key: "telegram:1", prompt: "hi" });
      expect(deps.setSdkSessionId).toHaveBeenLastCalledWith("telegram:1", "sdk-1", plannedId());
      expect(links.get("telegram:1")).toBe("sdk-1");
    });

    it("a resumed conversation gets no new id, and its init stores nothing", async () => {
      const deps = makeDeps({ getSdkSessionId: vi.fn(() => "sdk-1") });
      const manager = new LiveSessionManager(deps);
      mockState.sendImpl = async () => { init(); return "ok"; };
      await manager.runWithRetry({ key: "telegram:1", prompt: "hi" });
      expect(plannedId()).toBeUndefined();
      expect(deps.setSdkSessionId).not.toHaveBeenCalled();
    });
  });

  it("skips per-turn bookkeeping when a steered message merges (STEER_MERGED)", async () => {
    const deps = makeDeps();
    const manager = new LiveSessionManager(deps);
    mockState.sendImpl = async () => "";

    const response = await manager.runWithRetry({ key: "telegram:1", prompt: "hi", steer: true });

    expect(response).toBe("");
    expect(deps.setSdkSessionId).not.toHaveBeenCalled();
    expect(deps.maybeNudgeCompact).not.toHaveBeenCalled();
    // The owning turn does this session's bookkeeping, including the restart
    // fallback — a merged steer must not fire it a second time.
    expect(deps.handleTurnComplete).not.toHaveBeenCalled();
  });

  it("clears the persisted SDK session id and retries once on 'No conversation found'", async () => {
    const deps = makeDeps();
    const manager = new LiveSessionManager(deps);
    let calls = 0;
    mockState.sendImpl = async () => {
      calls++;
      if (calls === 1) throw new Error("No conversation found with session ID abc");
      return "recovered";
    };

    const response = await manager.runWithRetry({ key: "telegram:1", prompt: "hi" });

    expect(response).toBe("recovered");
    expect(deps.clearSdkSessionId).toHaveBeenCalledWith("telegram:1");
    expect(mockState.instances).toHaveLength(2);
    expect(mockState.instances[0].closed).toBe(true);
  });

  it("retries once when the SDK reports the missing conversation as an error result", async () => {
    // The SDK does not throw on a failed resume: it yields an
    // error_during_execution result with turns 0 and puts the reason in
    // `errors`, while the message is our generic execution-error text. Without
    // this retry, a group whose stored session was archived fails every turn.
    const deps = makeDeps();
    const manager = new LiveSessionManager(deps);
    let calls = 0;
    mockState.sendImpl = async () => {
      calls++;
      if (calls === 1) {
        throw new SdkResultError("Something went wrong", "error_during_execution", [
          "No conversation found with session ID: 5a54ee9f-67d2-4ea7-963d-22f68076c89b",
        ], 0);
      }
      return "recovered";
    };

    await expect(manager.runWithRetry({ key: "imessage:group", prompt: "hi" })).resolves.toBe("recovered");
    expect(deps.clearSdkSessionId).toHaveBeenCalledWith("imessage:group");
    expect(mockState.instances).toHaveLength(2);
    expect(mockState.instances[0].closed).toBe(true);
  });

  it("does not retry a missing-conversation result from a turn that ran", async () => {
    // Only a zero-turn result proves nothing ran; anything else may have run
    // tools, and re-running it would repeat them.
    const deps = makeDeps();
    const manager = new LiveSessionManager(deps);
    mockState.sendImpl = async () => {
      throw new SdkResultError("Something went wrong", "error_during_execution", ["No conversation found with session ID: x"], 3);
    };

    await expect(manager.runWithRetry({ key: "imessage:group", prompt: "hi" })).rejects.toThrow();
    expect(deps.clearSdkSessionId).not.toHaveBeenCalled();
    expect(mockState.instances).toHaveLength(1);
  });

  it("counts a retried failed resume as one turn", async () => {
    const deps = makeDeps();
    const manager = new LiveSessionManager(deps);
    let calls = 0;
    mockState.sendImpl = async () => {
      calls++;
      if (calls === 1) throw new SdkResultError("x", "error_during_execution", ["No conversation found with session ID: y"], 0);
      return "recovered";
    };
    const statsBefore = vi.mocked(deps.updateStats).mock.calls.length;

    await manager.runWithRetry({ key: "imessage:group", prompt: "hi" });

    expect(deps.maybeNudgeCompact).toHaveBeenCalledTimes(1);
    expect(vi.mocked(deps.updateStats).mock.calls.length - statsBefore).toBeLessThanOrEqual(1);
  });

  it("does not retry other SDK error results, even ones that mention a closed session", async () => {
    // An error result usually means the turn ran; re-running it would repeat
    // its side effects. Only the missing-conversation reason is retried.
    const deps = makeDeps();
    const manager = new LiveSessionManager(deps);
    mockState.sendImpl = async () => {
      throw new SdkResultError("Something went wrong", "error_during_execution", ["Session is closed"], 0);
    };

    await expect(manager.runWithRetry({ key: "imessage:group", prompt: "hi" })).rejects.toThrow();
    expect(deps.clearSdkSessionId).not.toHaveBeenCalled();
    expect(mockState.instances).toHaveLength(1);
  });

  /**
   * Delivery is IRREVERSIBLE, so the retry policy has to know about it.
   *
   * A recoverable session error re-runs the whole prompt. With per-block
   * delivery a turn can die AFTER putting text on the owner's phone, and the
   * re-run regenerates that text: asked the same question twice, the model
   * says the same thing twice.
   *
   * Skipping the retry's first N blocks by index would not do: the retry is a
   * fresh sampling, not a replay, so index is not identity. Refusing to retry
   * cannot double-send by construction, which is the property that matters.
   */
  it("refuses to retry once a block has shipped, so the owner receives it exactly once", async () => {
    const deps = makeDeps();
    const manager = new LiveSessionManager(deps);
    const received: string[] = [];
    let shipped = false;
    let attempts = 0;

    mockState.sendImpl = async (_prompt, _session, onBlock) => {
      attempts++;
      // Both attempts would produce the same first block — the whole hazard.
      await onBlock?.("A");
      if (attempts === 1) throw new Error("process exited");
      return "A";
    };

    const outcome = await manager.runWithRetry({
      key: "telegram:1",
      prompt: "hi",
      // The real sink (TurnRunner.makeBlockSink) marks the turn shipped as it
      // attempts each send; mirrored here.
      onBlock: async (b: string) => { shipped = true; received.push(b); },
      hasShipped: () => shipped,
    } as never).then(() => "resolved", (e: Error) => `rejected: ${e.message}`);

    // THE assertion: the owner has exactly one copy of A. Without the guard
    // this reads ["A", "A"].
    expect(received).toEqual(["A"]);
    expect(attempts).toBe(1);
    // The failure is surfaced instead: he already has A, and an error note
    // beats a duplicate he cannot tell apart from the original.
    expect(outcome).toBe("rejected: process exited");
  });

  it("still retries a recoverable error that happens before anything shipped", async () => {
    // The overwhelmingly common case: the child dies while starting or
    // resuming, before any content block exists. The guard is about DELIVERY,
    // not about failure, so this one still retries.
    const deps = makeDeps();
    const manager = new LiveSessionManager(deps);
    const received: string[] = [];
    let attempts = 0;

    mockState.sendImpl = async (_prompt, _session, onBlock) => {
      attempts++;
      if (attempts === 1) throw new Error("Session is closed");
      await onBlock?.("A");
      return "A";
    };

    const response = await manager.runWithRetry({
      key: "telegram:1",
      prompt: "hi",
      onBlock: async (b: string) => { received.push(b); },
      hasShipped: () => received.length > 0,
    } as never);

    expect(response).toBe("A");
    expect(attempts).toBe(2);
    expect(received).toEqual(["A"]);
  });

  it("a retry's superseded block is named past the blocks the first attempt handed over", async () => {
    const deps = makeDeps();
    const manager = new LiveSessionManager(deps);
    const retracted: number[] = [];
    let attempts = 0;
    mockState.sendImpl = async (_prompt, session, onBlock) => {
      attempts++;
      // Handed over and filtered by the sink: nothing shipped, so it retries.
      await onBlock?.("API Error: 500 internal");
      if (attempts === 1) throw new Error("Session is closed");
      await onBlock?.("draft");
      const args = session.sendArgs;
      // The retry's session counts its own calls: "draft" is its second (seq 1).
      await args.at(-1)!.onBlockRetract?.("draft", "draft", 1);
      return "draft";
    };
    await manager.runWithRetry({
      key: "telegram:1",
      prompt: "hi",
      onBlock: async () => {},
      onBlockRetract: async (_b: string, _o: string, seq: number) => { retracted.push(seq); },
      hasShipped: () => false,
    } as never);
    expect(attempts).toBe(2);
    expect(retracted).toEqual([2]);
  });

  it("a /rewind interrupt stops the running turn without retrying it, and holds new turns until released", async () => {
    const deps = makeDeps();
    const manager = new LiveSessionManager(deps);
    const prompts: string[] = [];
    mockState.sendImpl = (prompt, session) => {
      prompts.push(prompt);
      if (prompt !== "stuck") return Promise.resolve("next answer");
      session.busy = true;
      return new Promise<string>((_resolve, reject) => {
        mockState.onInterrupt = (err) => { session.busy = false; reject(err); };
      });
    };

    const stuck = manager.runWithRetry({ key: "dm:owner", prompt: "stuck", hasShipped: () => false });
    await vi.waitFor(() => expect(manager.isBusy("dm:owner")).toBe(true));
    const suspension = await manager.suspendForRewind("dm:owner");
    expect(suspension.stoppedTurn).toBe(true);
    await expect(stuck).rejects.toMatchObject({ name: "TurnInterruptedError" });
    // Not retried: one prompt, one session, and nothing reset.
    expect(prompts).toEqual(["stuck"]);
    expect(mockState.instances).toHaveLength(1);
    expect(deps.clearSdkSessionId).not.toHaveBeenCalled();

    // A turn arriving during the rewind waits, then runs on a fresh session.
    const next = manager.runWithRetry({ key: "dm:owner", prompt: "after" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(prompts).toEqual(["stuck"]);
    expect(mockState.instances).toHaveLength(1);
    suspension.release();
    await expect(next).resolves.toBe("next answer");
    expect(prompts).toEqual(["stuck", "after"]);
    expect(mockState.instances).toHaveLength(2);
  });

  it("/new ends the running turn without running it again in the new session", async () => {
    const manager = new LiveSessionManager(makeDeps());
    const prompts: string[] = [];
    mockState.sendImpl = (prompt, session) => {
      prompts.push(prompt);
      if (prompt !== "old") return Promise.resolve("new answer");
      session.busy = true;
      return new Promise<string>((_resolve, reject) => {
        mockState.onInterrupt = (err) => { session.busy = false; reject(err); };
      });
    };
    const onRewound = vi.fn();
    const old = manager.runWithRetry({ key: "dm:owner", prompt: "old", hasShipped: () => false, onRewound });
    await vi.waitFor(() => expect(manager.isBusy("dm:owner")).toBe(true));

    manager.closeForNewSession("dm:owner");

    await expect(old).rejects.toMatchObject({ name: "TurnInterruptedError" });
    // Settles its inbox record: a restart must not replay it either.
    expect(onRewound).toHaveBeenCalledOnce();
    await expect(manager.runWithRetry({ key: "dm:owner", prompt: "new" })).resolves.toBe("new answer");
    expect(prompts).toEqual(["old", "new"]);
  });

  it("keeps the SDK session id on 'Session is closed' errors and retries once", async () => {
    const deps = makeDeps();
    const manager = new LiveSessionManager(deps);
    let calls = 0;
    mockState.sendImpl = async () => {
      calls++;
      if (calls === 1) throw new Error("Session is closed");
      return "recovered";
    };

    const response = await manager.runWithRetry({ key: "telegram:1", prompt: "hi" });

    expect(response).toBe("recovered");
    expect(deps.clearSdkSessionId).not.toHaveBeenCalled();
    expect(mockState.instances).toHaveLength(2);
  });

  describe("the retry after a session error", () => {
    const key = "telegram:1";
    /** A first attempt that dies (its prompt taken or not), with the old CLI still exiting until `exit`. */
    function dying(deps: Deps, opts: { taken?: boolean } = {}) {
      const manager = new LiveSessionManager(deps);
      let exit!: () => void;
      mockState.closeGate = new Promise<void>((r) => { exit = r; });
      let calls = 0;
      mockState.sendImpl = async (_prompt, session) => {
        calls += 1;
        if (calls > 1) return "recovered";
        if (opts.taken) session.sendArgs[0].onPromptHandedOff!();
        throw new Error("Session is closed");
      };
      return { manager, exit: () => exit(), calls: () => calls };
    }

    it("waits for the old CLI to exit, and carries the reply context and the hand-off hook", async () => {
      const d = dying(makeDeps());
      const replyContext = { turnId: "t1" };
      const onPromptHandedOff = vi.fn();
      const turn = d.manager.runWithRetry({ key, prompt: "hi", replyContext, onPromptHandedOff } as never);
      await flushMicrotasks(30);
      expect(mockState.instances).toHaveLength(1);
      d.exit();
      await expect(turn).resolves.toBe("recovered");
      const { replyContext: context, onPromptHandedOff: handedOff } = mockState.instances[1].sendArgs[0];
      expect(context).toBe(replyContext);
      handedOff!();
      expect(onPromptHandedOff).toHaveBeenCalledOnce();
    });

    it("is not sent once /rewind stopped the turn", async () => {
      const d = dying(makeDeps());
      const turn = d.manager.runWithRetry({ key, prompt: "hi" });
      const ended = expect(turn).rejects.toMatchObject({ name: "TurnInterruptedError" });
      await flushMicrotasks(30);
      const suspending = d.manager.suspendForRewind(key);
      d.exit();
      (await suspending).release();
      await ended;
      expect(d.calls()).toBe(1);
    });

    for (const taken of [false, true]) {
      it(`is not sent once shutdown began: ${taken ? "cut short, as its prompt had reached the SDK" : "not processed, as nothing ran"}`, async () => {
        const d = dying(makeDeps(), { taken });
        const onShutdownInterrupted = vi.fn();
        const turn = d.manager.runWithRetry({ key, prompt: "hi", onShutdownInterrupted } as never);
        await flushMicrotasks(30);
        const stopping = d.manager.stop();
        d.exit();
        await stopping;
        await expect(turn).resolves.toBe(taken ? "NO_REPLY" : SHUTDOWN_NOT_PROCESSED);
        expect(onShutdownInterrupted).toHaveBeenCalledTimes(taken ? 1 : 0);
        expect(d.calls()).toBe(1);
      });
    }

    it("closed by shutdown before it took the prompt is not processed, not cut short", async () => {
      const manager = new LiveSessionManager(makeDeps());
      let calls = 0;
      let die!: () => void;
      const gate = new Promise<void>((r) => { die = r; });
      mockState.sendImpl = async () => {
        calls += 1;
        if (calls === 2) await gate;
        throw new Error("Session is closed");
      };
      const onShutdownInterrupted = vi.fn();
      const turn = manager.runWithRetry({ key, prompt: "hi", onShutdownInterrupted } as never);
      await vi.waitFor(() => expect(calls).toBe(2));
      const stopping = manager.stop();
      die();
      await stopping;
      await expect(turn).resolves.toBe(SHUTDOWN_NOT_PROCESSED);
      expect(onShutdownInterrupted).not.toHaveBeenCalled();
    });

    it("leaves a session another request's retry, or a turn after /new, already built", async () => {
      const links = new Map<string, string>([[key, "sdk-1"]]);
      const manager = new LiveSessionManager(makeDeps({ getSdkSessionId: vi.fn((k: string) => links.get(k)) }));
      let fail!: () => void;
      const gate = new Promise<void>((r) => { fail = r; });
      mockState.sendImpl = async (prompt, session) => {
        if (session !== mockState.instances[0]) return `ok ${prompt}`;
        await gate;
        throw new Error("Session is closed");
      };
      const turn = manager.runWithRetry({ key, prompt: "a" });
      await flushMicrotasks(20);
      // /new: closed and unlinked; then another turn builds the next session.
      manager.closeLiveSession(key);
      links.delete(key);
      await manager.getOrCreateLiveSession(key);
      fail();
      await flushMicrotasks(20);
      await expect(turn).resolves.toBe("ok a");
      expect(mockState.instances).toHaveLength(2);
      expect(mockState.instances[1].closed).toBe(false);
    });
  });

  it("a model switch stores an id the registry lacks, and the next turn resumes it once the old CLI has exited", async () => {
    const key = "telegram:1";
    const links = new Map<string, string>();
    const manager = new LiveSessionManager(makeDeps({
      getSdkSessionId: vi.fn((k: string) => links.get(k)),
      setSdkSessionId: vi.fn((k: string, id: string) => { links.set(k, id); }),
    }));
    await manager.getOrCreateLiveSession(key);
    let exit!: () => void;
    mockState.closeGate = new Promise<void>((r) => { exit = r; });
    manager.closeToResume(key);
    expect(links.get(key)).toBe("sdk-1");
    expect(mockState.instances[0].closed).toBe(true);
    const next = manager.runWithRetry({ key, prompt: "hi" });
    await flushMicrotasks(30);
    expect(mockState.instances).toHaveLength(1);
    exit();
    await next;
    expect(mockState.resumes).toEqual([undefined, "sdk-1"]);
  });

  it("rethrows without retrying when an error merely mentions a session", async () => {
    // Retrying re-runs the whole turn (duplicating its side effects), so only
    // genuine session-lifecycle failures may trip the reset-and-retry branch —
    // not any MCP/tool/API error whose message happens to contain "session".
    const deps = makeDeps();
    const manager = new LiveSessionManager(deps);
    mockState.sendImpl = async () => { throw new Error("MCP tool failed: invalid session parameter"); };

    await expect(manager.runWithRetry({ key: "telegram:1", prompt: "hi" }))
      .rejects.toThrow("MCP tool failed");

    expect(deps.clearSdkSessionId).not.toHaveBeenCalled();
    expect(mockState.instances).toHaveLength(1);
    expect(mockState.instances[0].closed).toBe(false);
  });

  describe("query timeouts keep the conversation (s58 2026-11-28, s62 2026-11-29)", () => {
    // A registry with one link per key, so an unlink really drops it and the
    // next session really starts without it, as in the store.
    function linkedDeps() {
      const links = new Map<string, string>([["task:s1", "sdk-1"]]);
      const unlinked: string[] = [];
      const unlink = (key: string) => { unlinked.push(key); links.delete(key); };
      const deps = makeDeps({ getSdkSessionId: vi.fn((key: string) => links.get(key)), clearSdkSessionId: vi.fn(unlink) });
      return { deps, links, unlinked };
    }
    const timeout = (): never => { throw new Error("Query timed out after 10 minutes"); };

    it("a timeout closes the live session but keeps the link; the next turn resumes the same conversation", async () => {
      const { deps, links, unlinked } = linkedDeps();
      const manager = new LiveSessionManager(deps);
      mockState.sendImpl = async () => timeout();
      await expect(manager.runWithRetry({ key: "task:s1", prompt: "wake" })).rejects.toThrow("Query timed out after 10 minutes");

      expect(mockState.instances[0].closed).toBe(true);
      expect(unlinked).toEqual([]);
      // What the sub-session service asks before its next turn (hasSdkSession).
      expect(links.get("task:s1")).toBe("sdk-1");

      mockState.sendImpl = async () => "back";
      await expect(manager.runWithRetry({ key: "task:s1", prompt: "a background task reported back" })).resolves.toBe("back");
      expect(mockState.instances).toHaveLength(2);
      expect(mockState.resumes).toEqual(["sdk-1", "sdk-1"]);
    });

    it("a timeout mid tool_use (the transcript ends in an unanswered tool call) still resumes, once the old child has exited", async () => {
      // The CLI child is killed with a tool call in flight; resuming such a
      // transcript is the CLI's to repair (it pairs the dangling tool_use on
      // load: checked against claude-agent-sdk 0.3.332). Here: the manager
      // must neither unlink it nor resume before that child has exited, or
      // two children would write one transcript.
      const { deps, unlinked } = linkedDeps();
      const manager = new LiveSessionManager(deps);
      let exited!: () => void;
      mockState.closeGate = new Promise<void>((r) => { exited = r; });
      mockState.sendImpl = async () => timeout();
      await expect(manager.runWithRetry({ key: "task:s1", prompt: "run the simulator tests" })).rejects.toThrow("Query timed out");

      mockState.sendImpl = async () => "resumed";
      const next = manager.runWithRetry({ key: "task:s1", prompt: "continue" });
      await flushMicrotasks(20);
      expect(mockState.instances).toHaveLength(1);
      exited();
      await expect(next).resolves.toBe("resumed");
      expect(mockState.resumes).toEqual(["sdk-1", "sdk-1"]);
      expect(unlinked).toEqual([]);
    });

    it("timeouts in a row never unlink the conversation (a sub-session's fail streak pauses it instead)", async () => {
      const { deps, links, unlinked } = linkedDeps();
      const manager = new LiveSessionManager(deps);
      mockState.sendImpl = async () => timeout();
      for (let i = 0; i < 4; i++) await expect(manager.runWithRetry({ key: "task:s1", prompt: "go" })).rejects.toThrow("Query timed out");
      expect(unlinked).toEqual([]);
      expect(links.get("task:s1")).toBe("sdk-1");
      expect(mockState.resumes).toEqual(["sdk-1", "sdk-1", "sdk-1", "sdk-1"]);
    });

    it("one timeout that rejects the owner AND a steered message closes the session once and unlinks nothing", async () => {
      const { deps, unlinked } = linkedDeps();
      const manager = new LiveSessionManager(deps);
      let fire!: () => void;
      const gate = new Promise<void>((r) => { fire = r; });
      mockState.sendImpl = async () => { await gate; return timeout(); };
      const owner = manager.runWithRetry({ key: "task:s1", prompt: "go" });
      await flushMicrotasks(20);
      const steer = manager.runWithRetry({ key: "task:s1", prompt: "and this", steer: true });
      await flushMicrotasks(20);
      fire();
      await expect(owner).rejects.toThrow("Query timed out");
      await expect(steer).rejects.toThrow("Query timed out");
      expect(mockState.instances).toHaveLength(1);
      expect(unlinked).toEqual([]);
    });

    it("a timeout persists the live session's id when the registry has none yet, so the next turn can resume it", async () => {
      const links = new Map<string, string>();
      const deps = makeDeps({
        getSdkSessionId: vi.fn((key: string) => links.get(key)),
        setSdkSessionId: vi.fn((key: string, id: string) => { links.set(key, id); }),
      });
      const manager = new LiveSessionManager(deps);
      mockState.sendImpl = async () => timeout();
      await expect(manager.runWithRetry({ key: "task:s1", prompt: "go" })).rejects.toThrow("Query timed out");
      expect(links.get("task:s1")).toBe("sdk-1");
      mockState.sendImpl = async () => "ok";
      await expect(manager.runWithRetry({ key: "task:s1", prompt: "continue" })).resolves.toBe("ok");
      expect(mockState.resumes).toEqual([undefined, "sdk-1"]);
    });

    it("a timeout on the recovery retry is closed the same way: the next turn waits for that child", async () => {
      const { deps, unlinked } = linkedDeps();
      const manager = new LiveSessionManager(deps);
      let exited!: () => void;
      let calls = 0;
      mockState.sendImpl = async () => {
        calls += 1;
        if (calls === 1) throw new Error("Session is closed");
        // The first child exited at once; this one does not.
        mockState.closeGate = new Promise<void>((r) => { exited = r; });
        throw new Error("Query timed out after 10 minutes");
      };
      await expect(manager.runWithRetry({ key: "task:s1", prompt: "go" })).rejects.toThrow("Query timed out");
      expect(mockState.instances).toHaveLength(2);
      expect(mockState.instances[1].closed).toBe(true);

      mockState.sendImpl = async () => "ok";
      const next = manager.runWithRetry({ key: "task:s1", prompt: "continue" });
      await flushMicrotasks(20);
      expect(mockState.instances).toHaveLength(2);
      exited();
      await expect(next).resolves.toBe("ok");
      expect(unlinked).toEqual([]);
    });
  });

  it("refuses a turn admitted after stop(), instead of building a session and running it", async () => {
    // NO_REPLY alone does not prove a refusal: a send that throws "Session is
    // closed" gets the same answer from the shutdown CONVERSION. A real
    // newly-constructed LiveSession has a live SDK child and would run the
    // turn to completion while the daemon exits, so admission is what has to
    // close: the reply is SHUTDOWN_NOT_PROCESSED, and no session is built.
    const deps = makeDeps();
    const manager = new LiveSessionManager(deps);
    let ran = false;
    mockState.sendImpl = async () => { ran = true; return "ran anyway"; };

    await manager.stop();
    const response = await manager.runWithRetry({ key: "telegram:1", prompt: "hi" });

    expect(response).toBe(SHUTDOWN_NOT_PROCESSED);
    expect(ran).toBe(false);
    expect(deps.clearSdkSessionId).not.toHaveBeenCalled();
    // NO session: the turn never reached one.
    expect(mockState.instances).toHaveLength(0);
  });

  it("flushes a refused turn's block transcript so nothing delivered is lost", async () => {
    const manager = new LiveSessionManager(makeDeps());
    const events: string[] = [];

    await manager.stop();
    const response = await manager.runWithRetry({
      key: "telegram:1",
      prompt: "hi",
      flushOnShutdown: () => { events.push("flush"); return false; },
    });

    expect(events).toEqual(["flush"]);
    expect(response).toBe(SHUTDOWN_NOT_PROCESSED);
  });

  it("closes a session built after stop() began instead of publishing it", async () => {
    // The turn was admitted BEFORE stop() and is parked inside
    // buildExternalMcpServers when shutdown sweeps the map. Without the
    // post-await re-check it publishes a brand-new, ALIVE session into the map
    // stop() has already cleared, and runs its turn past the daemon's exit.
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const manager = new LiveSessionManager(makeDeps({
      buildExternalMcpServers: async () => { await gate; return {}; },
    }));
    let ran = false;
    let flushed = false;
    mockState.sendImpl = async () => { ran = true; return "ran anyway"; };

    const turn = manager.runWithRetry({
      key: "telegram:1",
      prompt: "hi",
      flushOnShutdown: () => { flushed = true; return false; },
    });
    await flushMicrotasks();

    const stopping = manager.stop();
    release();
    await stopping;

    expect(await turn).toBe(SHUTDOWN_NOT_PROCESSED);
    expect(ran).toBe(false);
    expect(mockState.instances).toHaveLength(1);
    expect(mockState.instances[0].closed).toBe(true);
    expect(manager.isAlive("telegram:1")).toBe(false);
    expect(flushed).toBe(true);
  });

  it("flushes the turn's block transcript BEFORE converting a shutdown rejection to NO_REPLY", async () => {
    // Resolving with NO_REPLY makes this a successful turn, which skips
    // TurnRunner's rejection flush and records the fabricated NO_REPLY as the
    // turn's outcome. Anything already delivered has to reach the transcript
    // first, or the shutdown reads back as silence.
    const manager = new LiveSessionManager(makeDeps());
    let release!: () => void;
    const parked = new Promise<void>((r) => { release = r; });
    // The CLI took the prompt: closed under it by shutdown, it is cut short.
    mockState.sendImpl = async (_prompt, session) => { session.sendArgs[0].onPromptHandedOff!(); await parked; throw new Error("Session is closed"); };
    const events: string[] = [];

    const turn = manager.runWithRetry({
      key: "telegram:1",
      prompt: "hi",
      flushOnShutdown: () => { events.push("flush"); return true; },
    });
    await flushMicrotasks();

    const stopping = manager.stop();
    release();
    await stopping;
    events.push(`resolved:${await turn}`);

    expect(events).toEqual(["flush", "resolved:NO_REPLY"]);
  });

  it("a first attempt shutdown closes before the CLI took its prompt is not processed, not cut short", async () => {
    const manager = new LiveSessionManager(makeDeps());
    let release!: () => void;
    const parked = new Promise<void>((r) => { release = r; });
    mockState.sendImpl = async () => { await parked; throw new Error("Session is closed"); };
    const events: string[] = [];
    const turn = manager.runWithRetry({
      key: "telegram:1",
      prompt: "hi",
      flushOnShutdown: () => { events.push("flush"); return false; },
      onShutdownInterrupted: () => { events.push("cut short"); },
    });
    await flushMicrotasks();
    const stopping = manager.stop();
    release();
    await stopping;
    events.push(`resolved:${await turn}`);
    expect(events).toEqual(["flush", `resolved:${SHUTDOWN_NOT_PROCESSED}`]);
    expect(mockState.instances).toHaveLength(1);
  });

  it("keeps draining turns that join the in-flight set after the first snapshot", async () => {
    // Admission is closed, so a late arrival should be unreachable — this
    // is defence in depth, and it is injected directly for exactly that
    // reason: the drain must not depend on the set being COMPLETE at snapshot
    // time, so that a future path which finds a way in is still waited on
    // rather than abandoned mid-flush.
    const manager = new LiveSessionManager(makeDeps());
    const inFlight = (manager as unknown as { inFlightTurns: Set<Promise<string>> }).inFlightTurns;

    let releaseFirst!: () => void;
    const first = new Promise<void>((r) => { releaseFirst = r; });
    let releaseLate!: () => void;
    const late = new Promise<void>((r) => { releaseLate = r; });
    let lateFlushed = false;
    mockState.sendImpl = async (_prompt, session) => { session.sendArgs[0].onPromptHandedOff!(); await first; throw new Error("Session is closed"); };

    const turn = manager.runWithRetry({
      key: "telegram:1",
      prompt: "hi",
      // Lands DURING the first turn's flush — after stop() took its snapshot.
      flushOnShutdown: () => {
        inFlight.add(late.then(() => { lateFlushed = true; return "NO_REPLY"; }));
        return true;
      },
    });
    await flushMicrotasks();

    let stopped = false;
    const stopping = manager.stop().then(() => { stopped = true; });
    await flushMicrotasks();
    expect(stopped).toBe(false);

    releaseFirst();
    expect(await turn).toBe("NO_REPLY");
    // A real timer tick, not just microtasks: a snapshot-once drain resolves
    // here, and only a macrotask yield is slow enough to catch it doing so.
    await new Promise((r) => setTimeout(r, 5));
    // The first turn is done; the late arrival is not, and stop() must still
    // be waiting on it rather than having exited on the stale snapshot.
    expect(lateFlushed).toBe(false);
    expect(stopped).toBe(false);

    releaseLate();
    await stopping;
    expect(lateFlushed).toBe(true);
    expect(log.warn).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining("Gave up waiting for in-flight turns"),
    );
  });

  it("waits for an in-flight turn to settle before stop() resolves", async () => {
    const manager = new LiveSessionManager(makeDeps());
    let release!: () => void;
    const parked = new Promise<void>((r) => { release = r; });
    let flushed = false;
    mockState.sendImpl = async (_prompt, session) => { session.sendArgs[0].onPromptHandedOff!(); await parked; throw new Error("Session is closed"); };

    const turn = manager.runWithRetry({
      key: "telegram:1",
      prompt: "hi",
      flushOnShutdown: () => { flushed = true; return true; },
    });
    await flushMicrotasks();

    let stopped = false;
    const stopping = manager.stop().then((settled) => { stopped = settled; });
    await flushMicrotasks();
    expect(stopped).toBe(false);

    release();
    await stopping;
    expect(stopped).toBe(true);
    expect(flushed).toBe(true);
    expect(await turn).toBe("NO_REPLY");
  });

  it("gives up on a turn that never settles instead of blocking the exit", async () => {
    vi.useFakeTimers();
    try {
      const manager = new LiveSessionManager(makeDeps());
      mockState.sendImpl = () => new Promise<string>(() => {}); // never settles

      void manager.runWithRetry({ key: "telegram:1", prompt: "hi" });
      await flushMicrotasks();

      const stopping = manager.stop();
      await vi.advanceTimersByTimeAsync(SHUTDOWN_FLUSH_TIMEOUT_MS);
      await expect(stopping).resolves.toBe(false);
      expect(log.warn).toHaveBeenCalledWith(
        expect.objectContaining({ turns: 1 }),
        expect.stringContaining("Gave up waiting for in-flight turns"),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("records a turn that ended on an SDK error result, then rethrows without retrying", async () => {
    const deps = makeDeps();
    const manager = new LiveSessionManager(deps);
    mockState.sendImpl = async (_prompt, session) => {
      session.lastResult = { costUsd: 0.2, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0, contextUsed: 0, contextMax: 0 };
      throw new SdkResultError("Something went wrong while I was working on that and the turn stopped early.", "error_during_execution", ["the CLI died"]);
    };

    await expect(manager.runWithRetry({ key: "telegram:1", prompt: "hi" })).rejects.toMatchObject({ subtype: "error_during_execution" });

    // Not a session error: no reset, no second attempt.
    expect(mockState.instances).toHaveLength(1);
    expect(mockState.instances[0].closed).toBe(false);
    // The turn happened: its SDK session id and stats are recorded like a
    // completed turn's, so a first turn that fails is still resumable.
    expect(deps.setSdkSessionId).toHaveBeenCalledWith("telegram:1", expect.any(String));
    expect(deps.updateStats).toHaveBeenCalledWith("telegram:1", expect.objectContaining({ costUsd: 0.2 }));
  });

  it("records nothing for a turn Stop ended before the runtime took its prompt: the last result is the previous turn's (OpenCode's stop-before-send too)", async () => {
    const deps = makeDeps();
    const manager = new LiveSessionManager(deps);
    const previous = { costUsd: 0.4, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0, contextUsed: 0, contextMax: 0 };
    mockState.sendImpl = async (_prompt, session) => { session.lastResult = previous; return "first"; };
    await expect(manager.runWithRetry({ key: "telegram:1", prompt: "one" })).resolves.toBe("first");
    expect(deps.updateStats).toHaveBeenCalledTimes(1);
    vi.mocked(deps.setSdkSessionId).mockClear();

    // Stopped while still queued: resolved stopped, the prompt never handed off.
    const replyContext: { stopped?: boolean } = {};
    mockState.sendImpl = async () => { replyContext.stopped = true; return "NO_REPLY"; };
    await expect(manager.runWithRetry({ key: "telegram:1", prompt: "two", replyContext } as never)).resolves.toBe("NO_REPLY");
    expect(deps.updateStats).toHaveBeenCalledTimes(1);
    expect(deps.setSdkSessionId).not.toHaveBeenCalled();

    // Stopped after the hand-off: the turn ran, and its result is recorded.
    const ranContext: { stopped?: boolean } = {};
    mockState.sendImpl = async (_prompt, session) => {
      session.sendArgs.at(-1)!.onPromptHandedOff!();
      session.lastResult = { ...previous, costUsd: 0.1 };
      ranContext.stopped = true;
      return "NO_REPLY";
    };
    await expect(manager.runWithRetry({ key: "telegram:1", prompt: "three", replyContext: ranContext } as never)).resolves.toBe("NO_REPLY");
    expect(deps.updateStats).toHaveBeenCalledTimes(2);
    expect(deps.updateStats).toHaveBeenLastCalledWith("telegram:1", expect.objectContaining({ costUsd: 0.1 }));
  });

  it("records a retry attempt that ends on an SDK error result", async () => {
    const deps = makeDeps();
    const manager = new LiveSessionManager(deps);
    let attempt = 0;
    mockState.sendImpl = async (_prompt, session) => {
      attempt++;
      if (attempt === 1) throw new Error("Session is closed");
      session.sessionId = "sdk-retry";
      session.lastResult = { costUsd: 0.3, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0, contextUsed: 0, contextMax: 0 };
      throw new SdkResultError("Something went wrong while I was working on that and the turn stopped early.", "error_during_execution");
    };

    await expect(manager.runWithRetry({ key: "telegram:1", prompt: "hi" })).rejects.toMatchObject({ subtype: "error_during_execution" });

    // One reset-and-retry, then the typed error propagates — and the retry's
    // NEW session id and stats are kept, exactly as on the first attempt.
    expect(mockState.instances).toHaveLength(2);
    expect(deps.setSdkSessionId).toHaveBeenCalledWith("telegram:1", "sdk-retry");
    expect(deps.updateStats).toHaveBeenCalledWith("telegram:1", expect.objectContaining({ costUsd: 0.3 }));
  });

  it("defers the post-compact reload past a busy (steered) turn", async () => {
    const deps = makeDeps();
    const manager = new LiveSessionManager(deps);
    mockState.compactTriggered = true;
    mockState.sendImpl = async (_prompt, session) => {
      session.busy = true; // a promoted steered turn is still running
      return "done";
    };

    await manager.runWithRetry({ key: "telegram:1", prompt: "hi" });
    const session = mockState.instances[0];
    expect(session.closed).toBe(false);

    session.busy = false;
    session.releaseIdle();
    await flushMicrotasks();
    expect(session.closed).toBe(true);
    expect(manager.isAlive("telegram:1")).toBe(false);
  });

  it("reloads immediately after a compact when the session is idle", async () => {
    const manager = new LiveSessionManager(makeDeps());
    mockState.compactTriggered = true;
    mockState.sendImpl = async () => "done";

    await manager.runWithRetry({ key: "telegram:1", prompt: "hi" });

    expect(mockState.instances[0].closed).toBe(true);
    expect(manager.isAlive("telegram:1")).toBe(false);
  });

  it("reloads an idle session whose file was rewritten from elsewhere BEFORE its next turn", async () => {
    const onCompacted = vi.fn();
    const manager = new LiveSessionManager(makeDeps({ getSdkSessionId: vi.fn(() => "sdk-1"), onCompacted }));
    const ranOn: FakeSession[] = [];
    mockState.sendImpl = async (_prompt, session) => { ranOn.push(session); return "done"; };
    await manager.runWithRetry({ key: "telegram:1", prompt: "one" });
    await manager.runWithRetry({ key: "telegram:1", prompt: "two" });
    expect(mockState.instances).toHaveLength(1);

    // Another session runs `tomo lcm compact` on this one while it is idle.
    const { existsSync, rmSync, writeFileSync } = await import("node:fs");
    const { getCompactTriggerPath } = await import("../src/lcm/compact.js");
    const { checkAndClearCompactTrigger } = await import("../src/lcm/index.js");
    const trigger = getCompactTriggerPath("sdk-1", mockConfig.sdkSessionsDir);
    vi.mocked(checkAndClearCompactTrigger).mockImplementation(() => {
      const had = existsSync(trigger);
      rmSync(trigger, { force: true });
      return had;
    });
    try {
      writeFileSync(trigger, "compact now\n");
      await manager.runWithRetry({ key: "telegram:1", prompt: "three" });
    } finally {
      rmSync(trigger, { force: true });
      vi.mocked(checkAndClearCompactTrigger).mockImplementation(() => mockState.compactTriggered);
    }

    expect(mockState.instances).toHaveLength(2);
    expect(ranOn).toEqual([mockState.instances[0], mockState.instances[0], mockState.instances[1]]);
    expect(mockState.instances[0].closed).toBe(true);
    // Reloaded once: the turn's end finds no trigger left.
    expect(mockState.instances[1].closed).toBe(false);
    expect(onCompacted).toHaveBeenCalledTimes(1);
  });

  it("reloads an idle session BEFORE its next turn when a rewrite here published but could not write its trigger", async () => {
    const onCompacted = vi.fn();
    const manager = new LiveSessionManager(makeDeps({ getSdkSessionId: vi.fn(() => "sdk-1"), onCompacted }));
    const ranOn: FakeSession[] = [];
    mockState.sendImpl = async (_prompt, session) => { ranOn.push(session); return "done"; };
    await manager.runWithRetry({ key: "telegram:1", prompt: "one" });

    const r = manager.reserveCompact("telegram:1", "sdk-1");
    if (!r.ok) throw new Error("expected approval");
    manager.finishCompact(r, { sdkSessionId: "sdk-1", kind: "compact" });
    // Held like a rewrite whose trigger is on disk: a background launch now would die in the reload.
    expect(manager.isCompactPending("telegram:1")).toBe(true);

    await manager.runWithRetry({ key: "telegram:1", prompt: "two" });
    expect(mockState.instances).toHaveLength(2);
    expect(ranOn).toEqual([mockState.instances[0], mockState.instances[1]]);
    expect(mockState.instances[0].closed).toBe(true);
    // Taken once: the turn's end finds nothing left to reload for.
    expect(mockState.instances[1].closed).toBe(false);
    expect(onCompacted).toHaveBeenCalledTimes(1);
    expect(manager.isCompactPending("telegram:1")).toBe(false);
  });

  it("reloads after the turn whose tool published a prune without its trigger", async () => {
    const onCompacted = vi.fn();
    const manager = new LiveSessionManager(makeDeps({ getSdkSessionId: vi.fn(() => "sdk-1"), onCompacted }));
    mockState.sendImpl = async () => {
      const r = manager.reserveCompact("telegram:1", "sdk-1");
      if (r.ok) manager.finishCompact(r, { sdkSessionId: "sdk-1", kind: "prune" });
      return "pruned";
    };
    await manager.runWithRetry({ key: "telegram:1", prompt: "prune" });
    expect(mockState.instances[0].closed).toBe(true);
    expect(manager.isCompactPending("telegram:1")).toBe(false);
    // A prune is not a compact: the nudger's compaction bookkeeping is not touched.
    expect(onCompacted).not.toHaveBeenCalled();
  });

  it("re-links records orphaned by a compact before it resumes the session", async () => {
    const { readFileSync, rmSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const path = join(mockConfig.sdkSessionsDir, "sdk-1.jsonl");
    const summary = { type: "user", uuid: "summary", parentUuid: null, isCompactSummary: true, compactedTail: ["gone"] };
    writeFileSync(path, [summary, { type: "user", uuid: "late", parentUuid: "gone" }].map((e) => JSON.stringify(e) + "\n").join(""));
    try {
      const manager = new LiveSessionManager(makeDeps({ getSdkSessionId: vi.fn(() => "sdk-1") }));
      await manager.runWithRetry({ key: "telegram:1", prompt: "hi" });
      expect(JSON.parse(readFileSync(path, "utf8").split("\n")[1])).toMatchObject({ uuid: "late", parentUuid: "summary" });
    } finally {
      rmSync(path, { force: true });
    }
  });

  it("skips the context-pressure check on the turn that compacted", async () => {
    // The compact/prune rewrote the file mid-turn, but this turn's context
    // reading was measured against the old in-memory session — it's stale-high.
    // Nudging on it would falsely escalate the ladder (e.g. queue a daily
    // rollup right after a prune that already freed enough space).
    const deps = makeDeps();
    const manager = new LiveSessionManager(deps);
    mockState.compactTriggered = true;
    mockState.sendImpl = async () => "done";

    await manager.runWithRetry({ key: "telegram:1", prompt: "hi" });

    expect(deps.maybeNudgeCompact).not.toHaveBeenCalled();
  });
});

describe("LiveSessionManager forced compaction", () => {
  it("asks onContextOverflow after every turn and skips the nudge when a forced compaction started", async () => {
    const onContextOverflow = vi.fn(() => true);
    const deps = makeDeps({ onContextOverflow });
    const manager = new LiveSessionManager(deps);
    mockState.sendImpl = async (_p, session) => { session.lastResult = { contextUsed: 96, contextMax: 100 }; return "ok"; };
    await manager.runWithRetry({ key: "telegram:-1", prompt: "hi" });
    expect(onContextOverflow).toHaveBeenCalledWith("telegram:-1", { contextUsed: 96, contextMax: 100 }, "threshold");
    expect(deps.maybeNudgeCompact).not.toHaveBeenCalled();

    onContextOverflow.mockReturnValue(false);
    await manager.runWithRetry({ key: "telegram:-1", prompt: "again" });
    expect(deps.maybeNudgeCompact).toHaveBeenCalledTimes(1);
  });

  it("reports a turn the CLI refused with \"Prompt is too long\" as prompt-too-long", async () => {
    const onContextOverflow = vi.fn<NonNullable<Deps["onContextOverflow"]>>(() => false);
    const manager = new LiveSessionManager(makeDeps({ onContextOverflow }));
    mockState.sendImpl = async () => { throw new SdkResultError("Prompt is too long", "success"); };
    await expect(manager.runWithRetry({ key: "dm:owner", prompt: "hi" })).rejects.toThrow("Prompt is too long");
    expect(onContextOverflow.mock.calls).toEqual([["dm:owner", null, "prompt-too-long"]]);

    onContextOverflow.mockClear();
    mockState.sendImpl = async () => { throw new SdkResultError("API Error: 500 overloaded", "success"); };
    await expect(manager.runWithRetry({ key: "dm:owner", prompt: "hi" })).rejects.toThrow("overloaded");
    // Reported once, as what it was: neither a normal end nor a size refusal.
    expect(onContextOverflow.mock.calls.map((c) => c[2])).toEqual(["turn-failed"]);
  });

  it("holds the key: a turn waits, the live session is closed after beforeClose, and the turn runs on a new session after release", async () => {
    const manager = new LiveSessionManager(makeDeps());
    await manager.runWithRetry({ key: "dm:owner", prompt: "first" });
    const first = mockState.instances[0];
    first.background = true;

    const hold = manager.holdForForceCompact("dm:owner")!;
    expect(hold).not.toBeNull();
    const sent: string[] = [];
    mockState.sendImpl = async (prompt) => { sent.push(prompt); return "ok"; };
    const queued = manager.runWithRetry({ key: "dm:owner", prompt: "queued" });
    await flushMicrotasks(20);
    expect(sent).toEqual([]);

    const order: string[] = [];
    const beforeClose = vi.fn(() => { order.push(first.closed ? "closed" : "open"); return true; });
    const sid = await manager.quiesceForForceCompact(hold, beforeClose);
    expect(sid).toBe("sdk-1");
    // The background work was recorded while the session (and its tasks) still ran, then it was closed.
    expect(order).toEqual(["open"]);
    expect(first.closed).toBe(true);
    await flushMicrotasks(20);
    expect(sent).toEqual([]);

    hold.release();
    await queued;
    expect(sent).toEqual(["queued"]);
    expect(mockState.instances.length).toBe(2);
  });

  it("rewrites nothing while the closed session's CLI has not exited (bounded wait, then null)", async () => {
    const manager = new LiveSessionManager(makeDeps());
    await manager.runWithRetry({ key: "dm:owner", prompt: "first" });
    let exit!: () => void;
    mockState.closeGate = new Promise<void>((r) => { exit = r; });
    vi.useFakeTimers();
    let hold!: NonNullable<ReturnType<typeof manager.holdForForceCompact>>;
    try {
      hold = manager.holdForForceCompact("dm:owner")!;
      const result = manager.quiesceForForceCompact(hold, () => true);
      await vi.advanceTimersByTimeAsync(IDLE_REAP_CLOSE_WAIT_MS + 10);
      expect(await result).toBeNull();
      expect(mockState.instances[0].closed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
    // Released, but the key stays held until that CLI is really gone.
    hold.release();
    const sent: string[] = [];
    mockState.sendImpl = async (prompt) => { sent.push(prompt); return "ok"; };
    const next = manager.runWithRetry({ key: "dm:owner", prompt: "after" });
    await flushMicrotasks(20);
    expect(sent).toEqual([]);
    expect(manager.holdForForceCompact("dm:owner")).toBeNull();
    exit();
    await next;
    expect(sent).toEqual(["after"]);
  });

  it("records the background work BEFORE interrupting a turn that would not end (interrupting empties the task set)", async () => {
    const manager = new LiveSessionManager(makeDeps());
    await manager.runWithRetry({ key: "dm:owner", prompt: "first" });
    const first = mockState.instances[0];
    first.busy = true;
    const hold = manager.holdForForceCompact("dm:owner")!;
    const seen: Array<boolean> = [];
    const sid = await manager.quiesceForForceCompact(hold, () => { seen.push(first.interruptedWith === null && !first.closed); return true; }, 5);
    expect(seen).toEqual([true]);
    expect(first.interruptedWith).not.toBeNull();
    expect(sid).toBe("sdk-1");
    hold.release();
  });

  it("does not compact a session whose SDK id the registry has not stored (the next session could not resume it)", async () => {
    const setSdkSessionId = vi.fn(() => { throw new Error("registry unreadable"); });
    const manager = new LiveSessionManager(makeDeps({ setSdkSessionId }));
    await manager.runWithRetry({ key: "dm:owner", prompt: "first" });
    const hold = manager.holdForForceCompact("dm:owner")!;
    const beforeClose = vi.fn(() => true);
    expect(await manager.quiesceForForceCompact(hold, beforeClose)).toBeNull();
    expect(beforeClose).not.toHaveBeenCalled();
    expect(mockState.instances[0].closed).toBe(false);
    hold.release();
  });

  it("aborts with the session untouched when beforeClose refuses", async () => {
    const manager = new LiveSessionManager(makeDeps());
    await manager.runWithRetry({ key: "dm:owner", prompt: "first" });
    const hold = manager.holdForForceCompact("dm:owner")!;
    expect(await manager.quiesceForForceCompact(hold, () => false)).toBeNull();
    expect(mockState.instances[0].closed).toBe(false);
    hold.release();
  });

  it("never runs two rewrites of a session at once: forced and normal reservations exclude each other", async () => {
    const manager = new LiveSessionManager(makeDeps());
    await manager.runWithRetry({ key: "dm:owner", prompt: "first" });
    // A `tomo lcm` rewrite in flight blocks a forced compaction…
    const normal = manager.reserveCompact("dm:owner", "sdk-1");
    expect(normal.ok).toBe(true);
    expect(manager.holdForForceCompact("dm:owner")).toBeNull();
    if (normal.ok) manager.finishCompact(normal);

    // …and a forced one blocks every other rewrite (and a second forced one) until released.
    const hold = manager.holdForForceCompact("dm:owner")!;
    expect(hold).not.toBeNull();
    expect(manager.holdForForceCompact("dm:owner")).toBeNull();
    const refused = manager.reserveCompact("dm:owner", "sdk-1");
    expect(refused).toMatchObject({ ok: false, reason: "already-pending" });
    hold.release();
    expect(manager.reserveCompact("dm:owner", "sdk-1").ok).toBe(true);
  });

  it("is not blocked by background work (that is what it stops)", async () => {
    const manager = new LiveSessionManager(makeDeps());
    await manager.runWithRetry({ key: "dm:owner", prompt: "first" });
    mockState.instances[0].background = true;
    expect(manager.reserveCompact("dm:owner", "sdk-1")).toMatchObject({ ok: false, reason: "background-tasks" });
    const hold = manager.holdForForceCompact("dm:owner");
    expect(hold).not.toBeNull();
    hold!.release();
  });
});

describe("LiveSessionManager prompt variants (the dm: session's full and shared prompt)", () => {
  type Need = { shared: boolean; required: boolean };
  const FULL: Need = { shared: false, required: false };
  /** The owner's own turn while a group is summoned in: wants shared, runs on either. */
  const OWNER_WANTS_SHARED: Need = { shared: true, required: false };
  /** A turn a group is steering: only ever on the shared prompt. */
  const GROUP: Need = { shared: true, required: true };

  function setup(overrides: Partial<Deps> = {}) {
    let need = FULL;
    let sdkId: string | undefined;
    const sent: Array<{ prompt: string; session: FakeSession; steered: boolean }> = [];
    mockState.sendImpl = async (prompt, session) => { sent.push({ prompt, session, steered: false }); return "ok"; };
    const deps = makeDeps({
      promptVariant: () => need,
      getSdkSessionId: () => sdkId,
      setSdkSessionId: (_key: string, id: string) => { sdkId = id; },
      ...overrides,
    });
    const manager = new LiveSessionManager(deps);
    return { manager, deps, sent, want: (next: Need) => { need = next; } };
  }
  /** Which variant each session built so far was built with, in order. */
  const builtShared = () => mockState.sessionContexts.map((c) => c.sharedPrompt === true);

  it("builds a session with the variant the turn needs, and says which one is live", async () => {
    const { manager, want } = setup();
    expect(manager.hasSharedPrompt("dm:owner")).toBeUndefined();
    want(GROUP);
    await manager.runWithRetry({ key: "dm:owner", prompt: "from the group" });
    expect(builtShared()).toEqual([true]);
    expect(manager.hasSharedPrompt("dm:owner")).toBe(true);
  });

  it("without the dep every session has the full prompt, and nothing is ever reloaded", async () => {
    const manager = new LiveSessionManager(makeDeps());
    await manager.runWithRetry({ key: "dm:owner", prompt: "one" });
    await manager.runWithRetry({ key: "dm:owner", prompt: "two" });
    expect(builtShared()).toEqual([false]);
    expect(manager.hasSharedPrompt("dm:owner")).toBe(false);
  });

  it("reloads an idle full session as shared BEFORE a group's turn, and back for the owner's next one; every prompt runs once, on the right one", async () => {
    const { manager, sent, want } = setup();
    await manager.runWithRetry({ key: "dm:owner", prompt: "owner 1" });
    const full = mockState.instances[0];

    want(GROUP);
    await manager.runWithRetry({ key: "dm:owner", prompt: "group 1" });
    expect(full.closed).toBe(true);
    const shared = mockState.instances[1];
    expect(builtShared()).toEqual([false, true]);

    want(FULL);
    await manager.runWithRetry({ key: "dm:owner", prompt: "owner 2" });
    expect(shared.closed).toBe(true);
    expect(builtShared()).toEqual([false, true, false]);

    expect(sent.map((s) => [s.prompt, mockState.instances.indexOf(s.session)])).toEqual([
      ["owner 1", 0], ["group 1", 1], ["owner 2", 2],
    ]);
  });

  it("keeps the session when the variant already matches", async () => {
    const { manager, want } = setup();
    want(GROUP);
    await manager.runWithRetry({ key: "dm:owner", prompt: "group 1" });
    want(OWNER_WANTS_SHARED);
    await manager.runWithRetry({ key: "dm:owner", prompt: "owner, summon still on" });
    await manager.runWithRetry({ key: "dm:owner", prompt: "group 2" });
    expect(mockState.instances).toHaveLength(1);
    expect(mockState.instances[0].closed).toBe(false);
  });

  it("resumes only after the closed session's CLI has exited", async () => {
    const { manager, sent, want } = setup();
    await manager.runWithRetry({ key: "dm:owner", prompt: "owner 1" });
    let exited!: () => void;
    mockState.closeGate = new Promise<void>((resolve) => { exited = resolve; });
    want(GROUP);
    const turn = manager.runWithRetry({ key: "dm:owner", prompt: "group 1" });
    await flushMicrotasks(20);
    expect(mockState.instances[0].closed).toBe(true);
    expect(mockState.instances).toHaveLength(1);
    expect(sent.map((s) => s.prompt)).toEqual(["owner 1"]);
    exited();
    await turn;
    expect(builtShared()).toEqual([false, true]);
    expect(sent.at(-1)).toMatchObject({ prompt: "group 1", session: mockState.instances[1] });
  });

  it("the owner's own turn runs on the live session when it cannot be closed (background work is never stopped for a variant)", async () => {
    const { manager, sent, want } = setup();
    await manager.runWithRetry({ key: "dm:owner", prompt: "owner 1" });
    mockState.instances[0].background = true;
    want(OWNER_WANTS_SHARED);
    await manager.runWithRetry({ key: "dm:owner", prompt: "owner 2" });
    expect(mockState.instances).toHaveLength(1);
    expect(mockState.instances[0].closed).toBe(false);
    expect(sent.map((s) => s.prompt)).toEqual(["owner 1", "owner 2"]);

    // ...and likewise going back to full from a shared session it cannot close.
    mockState.instances[0].background = false;
    want(GROUP);
    await manager.runWithRetry({ key: "dm:owner", prompt: "group 1" });
    mockState.instances[1].ambient = true;
    want(FULL);
    await manager.runWithRetry({ key: "dm:owner", prompt: "owner 3" });
    expect(mockState.instances).toHaveLength(2);
    expect(mockState.instances[1].closed).toBe(false);
    expect(sent.at(-1)).toMatchObject({ prompt: "owner 3", session: mockState.instances[1] });
  });

  it.each<[string, (s: FakeSession) => void]>([
    ["background tasks", (s) => { s.background = true; }],
    ["an ambient watcher", (s) => { s.ambient = true; }],
    ["a task report still due", (s) => { s.awaitingReport = true; }],
    ["a running turn", (s) => { s.busy = true; }],
  ])("a group's turn waits while the full session has %s, never running on it, then reloads and runs", async (_label, block) => {
    vi.useFakeTimers();
    try {
      const { manager, sent, want } = setup();
      await manager.runWithRetry({ key: "dm:owner", prompt: "owner 1" });
      const full = mockState.instances[0];
      block(full);
      want(GROUP);
      const turn = manager.runWithRetry({ key: "dm:owner", prompt: "group 1" });
      await vi.advanceTimersByTimeAsync(PROMPT_VARIANT_SWITCH_POLL_MS * 3);
      expect(full.closed).toBe(false);
      expect(sent.map((s) => s.prompt)).toEqual(["owner 1"]);

      full.background = false; full.ambient = false; full.awaitingReport = false; full.busy = false;
      full.releaseIdle();
      await vi.advanceTimersByTimeAsync(PROMPT_VARIANT_SWITCH_POLL_MS);
      await turn;
      expect(full.closed).toBe(true);
      expect(builtShared()).toEqual([false, true]);
      expect(sent.at(-1)).toMatchObject({ prompt: "group 1", session: mockState.instances[1] });
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses a group's turn once the wait runs out: nothing reaches the model, and the full session and its work are untouched", async () => {
    vi.useFakeTimers();
    try {
      const { manager, deps, sent, want } = setup();
      await manager.runWithRetry({ key: "dm:owner", prompt: "owner 1" });
      const full = mockState.instances[0];
      full.background = true;
      want(GROUP);
      const turn = manager.runWithRetry({ key: "dm:owner", prompt: "group 1" });
      const outcome = turn.then(() => "ran", (err: unknown) => err);
      await vi.advanceTimersByTimeAsync(PROMPT_VARIANT_SWITCH_WAIT_MS - PROMPT_VARIANT_SWITCH_POLL_MS);
      expect(sent.map((s) => s.prompt)).toEqual(["owner 1"]);
      await vi.advanceTimersByTimeAsync(PROMPT_VARIANT_SWITCH_POLL_MS * 2);
      const err = await outcome;
      expect(err).toBeInstanceOf(SharedPromptUnavailableError);
      expect((err as Error).message).toContain("background tasks are running");
      expect(sent.map((s) => s.prompt)).toEqual(["owner 1"]);
      expect(full.closed).toBe(false);
      expect(mockState.instances).toHaveLength(1);
      // The turn is over for whoever waits on the key (a deferred restart).
      expect(deps.handleTurnComplete).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps waiting, without spinning, when shutdown begins while the full session is still alive", async () => {
    vi.useFakeTimers();
    try {
      const { manager, sent, want } = setup();
      await manager.runWithRetry({ key: "dm:owner", prompt: "owner 1" });
      mockState.instances[0].background = true;
      want(GROUP);
      const outcome = manager.runWithRetry({ key: "dm:owner", prompt: "group 1" }).then(() => "ran", (err: unknown) => err);
      await vi.advanceTimersByTimeAsync(PROMPT_VARIANT_SWITCH_POLL_MS);
      // stop() has set the flag but not yet closed the sessions (it drains hot-mounts first).
      (manager as unknown as { stopping: boolean }).stopping = true;
      await vi.advanceTimersByTimeAsync(PROMPT_VARIANT_SWITCH_WAIT_MS + PROMPT_VARIANT_SWITCH_POLL_MS);
      expect(await outcome).toBeInstanceOf(SharedPromptUnavailableError);
      expect(sent.map((s) => s.prompt)).toEqual(["owner 1"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("declines a group's steer into a session with the full prompt: nothing is injected, and it is not a turn ending", async () => {
    const { manager, deps, sent, want } = setup();
    await manager.runWithRetry({ key: "dm:owner", prompt: "owner 1" });
    const full = mockState.instances[0];
    full.busy = true;
    vi.mocked(deps.handleTurnComplete!).mockClear();
    want(GROUP);
    await expect(manager.runWithRetry({ key: "dm:owner", prompt: "group 1", steer: true })).rejects.toBeInstanceOf(SteerDeclinedError);
    // Idle, too: a steer never reloads a session itself.
    full.busy = false;
    await expect(manager.runWithRetry({ key: "dm:owner", prompt: "group 1", steer: true })).rejects.toBeInstanceOf(SteerDeclinedError);
    expect(sent.map((s) => s.prompt)).toEqual(["owner 1"]);
    expect(full.closed).toBe(false);
    expect(deps.handleTurnComplete).not.toHaveBeenCalled();
  });

  it("lets a steer join when the variant is right, or when the turn is the owner's own", async () => {
    const { manager, sent, want } = setup();
    await manager.runWithRetry({ key: "dm:owner", prompt: "owner 1" });
    mockState.instances[0].busy = true;
    want(OWNER_WANTS_SHARED);
    await manager.runWithRetry({ key: "dm:owner", prompt: "owner steer", steer: true });
    expect(mockState.instances[0].closed).toBe(false);

    mockState.instances[0].busy = false;
    want(GROUP);
    await manager.runWithRetry({ key: "dm:owner", prompt: "group 1" });
    mockState.instances[1].busy = true;
    await manager.runWithRetry({ key: "dm:owner", prompt: "group steer", steer: true });
    want(FULL);
    await manager.runWithRetry({ key: "dm:owner", prompt: "owner steer into shared", steer: true });
    expect(mockState.instances).toHaveLength(2);
    expect(mockState.instances[1].closed).toBe(false);
    expect(sent.map((s) => s.prompt)).toEqual(["owner 1", "owner steer", "group 1", "group steer", "owner steer into shared"]);
  });

  it("does not close a session another turn is starting on", async () => {
    const { manager, sent, want } = setup();
    await manager.runWithRetry({ key: "dm:owner", prompt: "owner 1" });
    let finish!: (r: string) => void;
    mockState.sendImpl = (prompt, session) => {
      sent.push({ prompt, session, steered: false });
      return prompt === "hangs" ? new Promise<string>((resolve) => { finish = resolve; }) : Promise.resolve("ok");
    };
    const hanging = manager.runWithRetry({ key: "dm:owner", prompt: "hangs", steer: true });
    await flushMicrotasks(20);
    want(OWNER_WANTS_SHARED);
    await manager.runWithRetry({ key: "dm:owner", prompt: "owner 2" });
    expect(mockState.instances).toHaveLength(1);
    expect(mockState.instances[0].closed).toBe(false);
    finish("ok");
    await hanging;
  });

  it("checks again right before the prompt is handed over: a group that joined the key meanwhile gets the shared prompt", async () => {
    // The dep answers FULL while the session is picked, and GROUP from the
    // check that follows the pre-turn waits on.
    let calls = 0;
    const { manager, sent } = setup({ promptVariant: () => (++calls <= 2 ? FULL : GROUP) });
    await manager.runWithRetry({ key: "dm:owner", prompt: "mixed" });
    expect(builtShared()).toEqual([false, true]);
    expect(mockState.instances[0].closed).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ prompt: "mixed", session: mockState.instances[1] });
  });

  it("a session-error retry never lands a group's turn on a session built with the full prompt", async () => {
    // The retry's replacement is built while the key's need reads FULL (as a
    // build started for another turn would be); by the time it is ready the
    // group's turn is asking again.
    let need = GROUP;
    let builds = 0;
    const { manager, sent } = setup({
      promptVariant: () => need,
      buildExternalMcpServers: async () => { if (++builds === 2) need = GROUP; return {}; },
    });
    await manager.runWithRetry({ key: "dm:owner", prompt: "group 1" });
    mockState.sendImpl = async (prompt, session) => {
      if (session === mockState.instances[0]) { need = FULL; throw new Error("Session is closed"); }
      sent.push({ prompt, session, steered: false });
      return "ok";
    };
    // The original session error, not a refusal: the first attempt may have reached the model.
    const err = await manager.runWithRetry({ key: "dm:owner", prompt: "group 2" }).then(() => undefined, (e: unknown) => e);
    expect(err).not.toBeInstanceOf(SharedPromptUnavailableError);
    expect((err as Error).message).toBe("Session is closed");
    expect(builtShared()).toEqual([true, false]);
    expect(sent.map((s) => s.prompt)).toEqual(["group 1"]);
  });

  it("stores the live SDK id before reloading, and does not reload when the registry refuses it", async () => {
    let sdkId: string | undefined = "older-id";
    let refuse = true;
    const { manager, want } = setup({
      getSdkSessionId: () => sdkId,
      setSdkSessionId: (_key: string, id: string) => { if (refuse) throw new Error("registry unreadable"); sdkId = id; },
    });
    await manager.runWithRetry({ key: "dm:owner", prompt: "owner 1" });
    want(OWNER_WANTS_SHARED);
    await manager.runWithRetry({ key: "dm:owner", prompt: "owner 2" });
    expect(mockState.instances).toHaveLength(1);
    expect(mockState.instances[0].closed).toBe(false);

    refuse = false;
    await manager.runWithRetry({ key: "dm:owner", prompt: "owner 3" });
    expect(sdkId).toBe("sdk-1");
    expect(mockState.instances[0].closed).toBe(true);
    expect(builtShared()).toEqual([false, true]);
  });

  it("a session on the shared variant is told no memory change and is not retired for one", async () => {
    let files = { memory: ["- a"], people: [] as string[] };
    mockState.buildContext = () => files;
    const { manager, want } = setup({ promptContextSnapshot: () => files });
    want(GROUP);
    await manager.runWithRetry({ key: "dm:owner", prompt: "group 1" });
    want(OWNER_WANTS_SHARED);
    // Small enough to note, then far too large to: neither reaches it.
    files = { memory: ["- a", "- [Secret](private/secret.md)"], people: [] };
    expect(manager.promptNotes.take("dm:owner")).toBeUndefined();
    files = { memory: Array.from({ length: 40 }, (_, i) => `- line ${i}`), people: [] };
    expect(manager.promptNotes.take("dm:owner")).toBeUndefined();
    await manager.runWithRetry({ key: "dm:owner", prompt: "owner, summon still on" });
    expect(mockState.instances).toHaveLength(1);
    expect(mockState.instances[0].closed).toBe(false);

    // Back on the full prompt it is built from the files as they are, and noted from there.
    want(FULL);
    await manager.runWithRetry({ key: "dm:owner", prompt: "owner 2" });
    expect(builtShared()).toEqual([true, false]);
    expect(manager.promptNotes.take("dm:owner")).toBeUndefined();
    files = { memory: [...files.memory, "- one more"], people: [] };
    expect(manager.promptNotes.take("dm:owner")?.prefix).toContain("+ - one more");
  });

  it("after a switch to shared and back, the owner is told what changed since the full prompt, the dropped note's lines included", async () => {
    let files = { memory: ["- a"], people: [] as string[] };
    mockState.buildContext = () => files;
    const { manager, want } = setup({ promptContextSnapshot: () => files });
    await manager.runWithRetry({ key: "dm:owner", prompt: "owner 1" });
    files = { memory: ["- a", "- b"], people: [] };
    const dropped = manager.promptNotes.take("dm:owner")!;
    want(OWNER_WANTS_SHARED);
    await manager.runWithRetry({ key: "dm:owner", prompt: `${dropped.prefix}owner 2`, contextNote: dropped });
    manager.promptNotes.settle(dropped);
    files = { memory: ["- a", "- b", "- c"], people: [] };
    want(FULL);
    await manager.runWithRetry({ key: "dm:owner", prompt: "owner 3" });
    expect(builtShared()).toEqual([false, true, false]);
    const told = manager.promptNotes.take("dm:owner")!;
    expect(told.prefix).toContain("+ - b");
    expect(told.prefix).toContain("+ - c");
    manager.promptNotes.settle(told);
    expect(manager.promptNotes.take("dm:owner")).toBeUndefined();
  });

  it("a conversation replaced while on the shared variant is not compared with the old one's prompt", async () => {
    let files = { memory: ["- a"], people: [] as string[] };
    mockState.buildContext = () => files;
    const { manager, deps, want } = setup({ promptContextSnapshot: () => files });
    await manager.runWithRetry({ key: "dm:owner", prompt: "owner 1" });
    want(OWNER_WANTS_SHARED);
    await manager.runWithRetry({ key: "dm:owner", prompt: "owner 2" });
    files = { memory: ["- a", "- b"], people: [] };
    manager.closeLiveSession("dm:owner");
    deps.setSdkSessionId("dm:owner", "another-conversation");
    want(FULL);
    await manager.runWithRetry({ key: "dm:owner", prompt: "owner 3" });
    expect(manager.promptNotes.take("dm:owner")).toBeUndefined();
  });

  it("a memory note written for the full session is dropped when the turn is reloaded onto the shared one", async () => {
    let files = { memory: ["- a"], people: [] as string[] };
    mockState.buildContext = () => files;
    const { manager, sent, want } = setup({ promptContextSnapshot: () => files });
    await manager.runWithRetry({ key: "dm:owner", prompt: "owner 1" });
    files = { memory: ["- a", "- [Secret](private/secret.md)"], people: [] };
    const ticket = manager.promptNotes.take("dm:owner")!;
    expect(ticket.prefix).toContain("private/secret.md");
    want(OWNER_WANTS_SHARED);
    await manager.runWithRetry({ key: "dm:owner", prompt: `${ticket.prefix}owner 2`, contextNote: ticket });
    expect(sent.at(-1)).toMatchObject({ prompt: "owner 2", session: mockState.instances[1] });
  });
});

describe("skills reload between turns", () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync, chmodSync, utimesSync } = require("node:fs") as typeof import("node:fs");
  const { join } = require("node:path") as typeof import("node:path");
  const { tmpdir } = require("node:os") as typeof import("node:os");
  let workspace: string;
  let skills: string;
  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), "tomo-lsm-skills-"));
    skills = join(workspace, ".claude", "skills");
    mkdirSync(join(skills, "tomo-system"), { recursive: true });
    writeFileSync(join(skills, "tomo-system", "SKILL.md"), "---\nname: tomo-system\n---\n");
    mockConfig.workspaceDir = workspace;
  });
  afterEach(() => { chmodSync(skills, 0o755); rmSync(workspace, { recursive: true, force: true }); });
  const addSkill = (name: string) => {
    mkdirSync(join(skills, name), { recursive: true });
    writeFileSync(join(skills, name, "SKILL.md"), `---\nname: ${name}\ndescription: test\n---\n`);
  };
  /** A session that has finished its first turn (lastResult set), as after any real turn. */
  async function warmSession(key = "telegram:1") {
    const manager = new LiveSessionManager(makeDeps());
    await manager.runWithRetry({ key, prompt: "first" });
    const session = mockState.instances.at(-1)!;
    session.lastResult = { ok: true };
    return { manager, session, key };
  }

  it("reloads once before the next turn when a skill is added, and not again while nothing changes", async () => {
    const { manager, session, key } = await warmSession();
    await manager.runWithRetry({ key, prompt: "nothing changed" });
    expect(mockState.skillReloads).toEqual([]);
    addSkill("weekly-review");
    await manager.runWithRetry({ key, prompt: "new skill" });
    expect(mockState.skillReloads).toEqual([{ session, busy: false }]);
    await manager.runWithRetry({ key, prompt: "again" });
    expect(mockState.skillReloads).toHaveLength(1);
  });

  it("reloads when a SKILL.md is edited, for sub-sessions and groups too", async () => {
    for (const [i, key] of ["task:abc", "telegram:-100"].entries()) {
      mockState.skillReloads = [];
      const { manager } = await warmSession(key);
      const later = new Date(Date.now() + (i + 1) * 60_000);
      writeFileSync(join(skills, "tomo-system", "SKILL.md"), "---\nname: tomo-system\ndescription: edited\n---\n");
      utimesSync(join(skills, "tomo-system", "SKILL.md"), later, later);
      await manager.runWithRetry({ key, prompt: "edited" });
      expect(mockState.skillReloads, key).toHaveLength(1);
    }
  });

  it("never reloads on a session's first turn, nor for a steer into a running turn", async () => {
    const manager = new LiveSessionManager(makeDeps());
    await manager.getOrCreateLiveSession("telegram:1");
    addSkill("weekly-review");
    await manager.runWithRetry({ key: "telegram:1", prompt: "first" });
    expect(mockState.skillReloads).toEqual([]);
    const session = mockState.instances.at(-1)!;
    session.lastResult = { ok: true };
    session.busy = true;
    await manager.runWithRetry({ key: "telegram:1", prompt: "steer", steer: true });
    expect(mockState.skillReloads).toEqual([]);
    session.busy = false;
    await manager.runWithRetry({ key: "telegram:1", prompt: "next" });
    expect(mockState.skillReloads).toHaveLength(1);
  });

  it("does not reload when the folder cannot be read (unreadable is not empty)", async () => {
    if (process.getuid?.() === 0) return; // root reads anything
    const { manager, key } = await warmSession();
    addSkill("weekly-review");
    chmodSync(skills, 0o000);
    await manager.runWithRetry({ key, prompt: "unreadable" });
    expect(mockState.skillReloads).toEqual([]);
  });

  it("a failed reload only logs and is tried again before the next turn; a hung one lets the turn go ahead, and no second one starts", async () => {
    const { manager, key, session } = await warmSession();
    mockState.reloadSkillsImpl = () => Promise.reject(new Error("boom"));
    addSkill("a-skill");
    await expect(manager.runWithRetry({ key, prompt: "failing" })).resolves.toBe("ok");
    expect(vi.mocked(log.warn)).toHaveBeenCalledWith(expect.objectContaining({ key }),
      "Reloading skills failed; the session keeps the skills it had, and it is tried again before the next turn");
    mockState.reloadSkillsImpl = null;
    await manager.runWithRetry({ key, prompt: "retried" });
    expect(mockState.skillReloads).toHaveLength(2);
    await manager.runWithRetry({ key, prompt: "settled" });
    expect(mockState.skillReloads).toHaveLength(2);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      mockState.reloadSkillsImpl = () => new Promise<boolean>(() => {});
      addSkill("b-skill");
      const turn = manager.runWithRetry({ key, prompt: "hung" });
      while (mockState.skillReloads.length < 3) await new Promise((resolve) => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(SKILLS_RELOAD_WAIT_MS);
      await expect(turn).resolves.toBe("ok");
      // Still out: the next turn does not start another one, even after another change.
      addSkill("c-skill");
      await manager.runWithRetry({ key, prompt: "while hung" });
    } finally { vi.useRealTimers(); }
    expect(session.sendArgs.map((a) => a.text)).toEqual(["first", "failing", "retried", "settled", "hung", "while hung"]);
    expect(mockState.skillReloads).toHaveLength(3);
  });
});

describe("Claude subscription selection at a turn boundary", () => {
  let root: string;
  let monitorSpy: { mockRestore(): void } | undefined;
  const key = "dm:owner";
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "tomo-profiles-")); });
  afterEach(() => {
    monitorSpy?.mockRestore();
    delete mockConfig.auth;
    delete mockConfig.model;
    delete mockConfig.experimental;
    delete (mockConfig as { dbPath?: string }).dbPath;
    rmSync(root, { recursive: true, force: true });
  });

  async function setup(opts: { failover?: boolean; names?: string[]; flag?: boolean; loads?: Record<string, number> } = {}) {
    const api = await import("../src/agent/subscription-profiles.js");
    const profiles = (opts.names ?? ["primary", "backup"]).map((name) => ({ name, configDir: join(root, name) }));
    mockConfig.experimental = { subscriptionProfiles: opts.flag ?? true, subscriptionFailover: opts.failover ?? false };
    const loads: Record<string, number> = { primary: 30, backup: 30, ...opts.loads };
    for (const profile of profiles) {
      const projects = join(profile.configDir, "projects");
      mkdirSync(projects, { recursive: true });
      symlinkSync(mockConfig.sdkSessionsDir, join(projects, basename(mockConfig.sdkSessionsDir)));
    }
    mockConfig.auth = { method: "subscription", profiles };
    mockConfig.model = "sonnet";
    (mockConfig as { dbPath?: string }).dbPath = join(root, "tomo.db");
    let primaryPercent = 30;
    let unreadable = new Set<string>();
    const monitor = new api.SubscriptionProfileMonitor(profiles, { read: async (profile) => {
      if (unreadable.has(profile.name)) return {};
      return { fiveHour: { percent: profile.name === "primary" ? primaryPercent : loads[profile.name] ?? 30 }, weekly: { percent: 20 } };
    } });
    monitorSpy = vi.spyOn(api, "getSubscriptionProfileMonitor").mockReturnValue(monitor);
    let sid: string | undefined;
    const deps = makeDeps({
      getSdkSessionId: () => sid, setSdkSessionId: (_key, id) => { sid = id; },
      clearSdkSessionId: vi.fn(() => { sid = undefined; }),
    });
    const manager = new LiveSessionManager(deps);
    return {
      manager, profiles, monitor, deps, loads, restart: () => new LiveSessionManager(deps),
      setPrimaryPercent: (percent: number) => { primaryPercent = percent; },
      setUnreadable: (...names: string[]) => { unreadable = new Set(names); },
    };
  }

  it("a live owner's next prompt runs once on the backup and resumes the same SDK conversation", async () => {
    const { manager, monitor } = await setup({ failover: true });
    await manager.runWithRetry({ key, prompt: "first" });
    mockState.instances[0].sessionId = "original";
    monitor.reject("primary", "seven_day", Date.now() + 86_400_000);
    await manager.runWithRetry({ key, prompt: "second" });
    expect(mockState.sessionContexts.map((c) => c.subscriptionProfile?.name)).toEqual(["primary", "backup"]);
    expect(mockState.resumes[1]).toBe("original");
    expect(mockState.instances.map((s) => s.sendArgs.map((r) => r.text))).toEqual([["first"], ["second"]]);
  });

  it("a stuck old CLI cannot write beside the replacement, even after the normal close deadline", async () => {
    vi.useFakeTimers();
    try {
      const { manager, monitor } = await setup({ failover: true });
      await manager.runWithRetry({ key, prompt: "first" });
      let exited!: () => void;
      mockState.closeGate = new Promise<void>((resolve) => { exited = resolve; });
      monitor.reject("primary", "five_hour", Date.now() + 3_600_000);
      const stopped = expect(manager.runWithRetry({ key, prompt: "blocked" })).rejects.toThrow(/safely resume/);
      await vi.advanceTimersByTimeAsync(IDLE_REAP_CLOSE_WAIT_MS + 1);
      await stopped;
      expect(mockState.instances).toHaveLength(1);
      exited();
      await flushMicrotasks();
      await manager.runWithRetry({ key, prompt: "after exit" });
      expect(mockState.instances[1].sendArgs.map((r) => r.text)).toEqual(["after exit"]);
    } finally { vi.useRealTimers(); }
  });

  it("never swaps under a running background task, and the turn still runs on the current account", async () => {
    const { manager, monitor } = await setup({ failover: true });
    await manager.runWithRetry({ key, prompt: "first" });
    mockState.instances[0].background = true;
    monitor.reject("primary", "five_hour", Date.now() + 3_600_000);
    await expect(manager.runWithRetry({ key, prompt: "second" })).resolves.toBe("ok");
    expect(mockState.instances).toHaveLength(1);
    expect(mockState.instances[0].closed).toBe(false);
    expect(mockState.instances[0].sendArgs.map((r) => r.text)).toEqual(["first", "second"]);
  });

  it("without the failover flag a conversation stays on its account even when that account is full", async () => {
    const { manager, monitor } = await setup();
    await manager.runWithRetry({ key, prompt: "first" });
    monitor.reject("primary", "seven_day", Date.now() + 86_400_000);
    await manager.runWithRetry({ key, prompt: "second" });
    expect(mockState.sessionContexts.map((c) => c.subscriptionProfile?.name)).toEqual(["primary"]);
    expect(mockState.instances).toHaveLength(1);
  });

  it("after a restart a conversation stays on its account and the CLI is not told it may switch (failover off)", async () => {
    const { manager, restart, loads } = await setup({ loads: { backup: 5 } });
    await manager.runWithRetry({ key, prompt: "first" });
    mockState.instances[0].sessionId = "original";
    expect(mockState.sessionContexts[0].subscriptionProfile?.name).toBe("backup");
    loads.backup = 90; loads.primary = 5; // the other account is now the emptier one
    const after = restart();
    await after.runWithRetry({ key, prompt: "second" });
    const ctx = mockState.sessionContexts.at(-1)!;
    expect(mockState.resumes.at(-1)).toBeTruthy();
    expect(ctx.subscriptionProfile?.name).toBe("backup");
    expect(ctx.allowAccountSwitch).toBeFalsy();
  });

  it("a conversation bound to an account that was removed or renamed is adopted by a configured one", async () => {
    const { manager, restart } = await setup({ loads: { backup: 5 } });
    await manager.runWithRetry({ key, prompt: "first" });
    mockState.instances[0].sessionId = "original";
    writeFileSync(join(root, "profile-bindings.json"), JSON.stringify({ [key]: "ghost" }));
    await restart().runWithRetry({ key, prompt: "second" });
    const ctx = mockState.sessionContexts.at(-1)!;
    expect(["primary", "backup"]).toContain(ctx.subscriptionProfile?.name);
    expect(ctx.allowAccountSwitch).toBe(true);
  });

  it("a session discarded before it is registered leaves no account binding", async () => {
    const { manager, deps } = await setup();
    deps.buildExternalMcpServers = vi.fn(async () => { (manager as unknown as { stopping: boolean }).stopping = true; return {}; });
    await manager.runWithRetry({ key, prompt: "hi" });
    expect((manager as unknown as { profileBinding: { get(k: string): string | undefined } }).profileBinding.get(key)).toBeUndefined();
    expect(existsSync(join(root, "profile-bindings.json"))).toBe(false);
  });

  it("with failover on, a resumed conversation may be moved by the CLI", async () => {
    const { manager, restart } = await setup({ failover: true });
    await manager.runWithRetry({ key, prompt: "first" });
    mockState.instances[0].sessionId = "original";
    await restart().runWithRetry({ key, prompt: "second" });
    expect(mockState.sessionContexts.at(-1)!.allowAccountSwitch).toBe(true);
  });

  it("never fails or switches a turn just to go back to a recovered primary, busy or not", async () => {
    const { manager, monitor, setPrimaryPercent } = await setup({ failover: true });
    await manager.runWithRetry({ key, prompt: "first" });
    monitor.reject("primary", "five_hour", Date.now() + 40);
    await manager.runWithRetry({ key, prompt: "second" }); // moved to backup
    setPrimaryPercent(5);
    await new Promise((r) => setTimeout(r, 60)); // the primary's window has reset
    await monitor.refresh();
    expect(monitor.rows()[0].state).toBe("available");
    mockState.instances.at(-1)!.background = true;
    await expect(manager.runWithRetry({ key, prompt: "third" })).resolves.toBe("ok");
    expect(mockState.sessionContexts.map((c) => c.subscriptionProfile?.name)).toEqual(["primary", "backup"]);
    expect(mockState.instances.at(-1)!.closed).toBe(false);
  });

  it("an unreadable usage probe keeps the current profile and still serves a new conversation", async () => {
    const { manager, monitor, setUnreadable } = await setup({ failover: true });
    setUnreadable("primary", "backup");
    await monitor.refresh();
    expect(monitor.rows().map((r) => r.state)).toEqual(["unknown", "unknown"]);
    await manager.runWithRetry({ key, prompt: "first" });
    await manager.runWithRetry({ key, prompt: "second" });
    await manager.runWithRetry({ key: "telegram:group", prompt: "other" });
    expect(mockState.sessionContexts.map((c) => c.subscriptionProfile?.name)).toEqual(["primary", "primary"]);
    expect(mockState.instances[0].sendArgs).toHaveLength(2);
  });

  it("a lost conversation still resets and retries on a profile (No conversation found)", async () => {
    const { manager, deps } = await setup();
    let calls = 0;
    mockState.sendImpl = async () => {
      calls++;
      if (calls === 1) throw new Error("No conversation found with session ID abc");
      return "recovered";
    };
    await expect(manager.runWithRetry({ key, prompt: "hi" })).resolves.toBe("recovered");
    expect(deps.clearSdkSessionId).toHaveBeenCalledWith(key);
    expect(mockState.instances).toHaveLength(2);
  });

  it("a transport loss after the prompt was handed over resets and retries on a profile too", async () => {
    const { manager } = await setup();
    let calls = 0;
    mockState.sendImpl = async () => {
      calls++;
      if (calls === 1) throw new Error("Session is closed");
      return "recovered";
    };
    await expect(manager.runWithRetry({ key, prompt: "hi" })).resolves.toBe("recovered");
    expect(mockState.instances).toHaveLength(2);
  });

  it("a steered message is declined, not retried, when its account has to change", async () => {
    const { manager, monitor } = await setup({ failover: true });
    await manager.runWithRetry({ key, prompt: "first" });
    monitor.reject("primary", "five_hour", Date.now() + 3_600_000);
    await expect(manager.runWithRetry({ key, prompt: "steer", steer: true })).rejects.toThrow(/Steer|decline/i);
    expect(mockState.instances).toHaveLength(1);
    expect(mockState.instances[0].closed).toBe(false);
  });

  it("re-checks the account after the pre-turn waits: a limit hit in the meantime moves the turn before it is sent", async () => {
    const { manager, monitor } = await setup({ failover: true });
    await manager.runWithRetry({ key, prompt: "first" });
    mockState.instances[0].lastResult = { contextUsed: 1, contextMax: 100 };
    mockState.onReadMcpStatus = () => { monitor.reject("primary", "five_hour", Date.now() + 3_600_000); };
    await manager.runWithRetry({ key, prompt: "second" });
    expect(mockState.instances[0].sendArgs.map((r) => r.text)).toEqual(["first"]);
    expect(mockState.sessionContexts.map((c) => c.subscriptionProfile?.name)).toEqual(["primary", "backup"]);
    expect(mockState.instances[1].sendArgs.map((r) => r.text)).toEqual(["second"]);
  });

  it("with the experiment off the default login is used and no profile is chosen", async () => {
    const { manager } = await setup({ flag: false });
    await manager.runWithRetry({ key, prompt: "first" });
    expect(mockState.sessionContexts.map((c) => c.subscriptionProfile)).toEqual([undefined]);
  });

  it("with the experiment turned off again, a binding left from before is neither read nor written", async () => {
    const { manager, restart } = await setup({ flag: false });
    // Turning the experiment off strips the accounts from the config.
    mockConfig.auth = { method: "subscription" } as typeof mockConfig.auth;
    await manager.runWithRetry({ key, prompt: "first" });
    mockState.instances[0].sessionId = "original";
    const file = join(root, "profile-bindings.json");
    const warnings = () => vi.mocked(log.warn).mock.calls.map(([, message]) => String(message));
    writeFileSync(file, JSON.stringify({ [key]: "primary" }));
    await restart().runWithRetry({ key, prompt: "second" });
    expect(warnings().filter((m) => m.includes("no longer configured"))).toEqual([]);
    writeFileSync(file, "{not json");
    await restart().runWithRetry({ key, prompt: "third" });
    expect(warnings().filter((m) => m.includes("bindings are unreadable"))).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe("{not json");
    expect(mockState.sessionContexts.map((c) => c.subscriptionProfile)).toEqual([undefined, undefined, undefined]);
  });

  it("assigns each new conversation the least-used of N accounts and keeps it there", async () => {
    const { manager, monitor, loads } = await setup({ names: ["a", "b", "c"], loads: { a: 50, b: 10, c: 30 } });
    Object.assign(loads, { primary: 0 });
    await manager.runWithRetry({ key: "dm:one", prompt: "x" });
    monitor.reject("b", "five_hour", Date.now() + 3_600_000); // b is now full
    await manager.runWithRetry({ key: "dm:two", prompt: "x" });
    loads.a = 0; // a becomes the least used, but dm:one stays where it started
    await monitor.refresh();
    await manager.runWithRetry({ key: "dm:one", prompt: "y" });
    expect(mockState.sessionContexts.map((c) => [c.sessionKey, c.subscriptionProfile?.name])).toEqual([["dm:one", "b"], ["dm:two", "c"]]);
    expect(mockState.instances).toHaveLength(2);
  });

  it("fails over across N accounts in least-used order and reports when all are full", async () => {
    const { manager, monitor } = await setup({ failover: true, names: ["a", "b", "c"], loads: { a: 10, b: 60, c: 20 } });
    await manager.runWithRetry({ key, prompt: "1" });
    monitor.reject("a", "five_hour", Date.now() + 3_600_000);
    await manager.runWithRetry({ key, prompt: "2" });
    monitor.reject("c", "five_hour", Date.now() + 3_600_000);
    await manager.runWithRetry({ key, prompt: "3" });
    monitor.reject("b", "five_hour", Date.now() + 3_600_000);
    await expect(manager.runWithRetry({ key, prompt: "4" })).rejects.toThrow(/out of quota/);
    expect(mockState.sessionContexts.map((c) => c.subscriptionProfile?.name)).toEqual(["a", "c", "b"]);
  });

  it("refuses even the primary when the second directory cannot resume the owner's history", async () => {
    const { manager, profiles } = await setup();
    unlinkSync(join(profiles[1].configDir, "projects", basename(mockConfig.sdkSessionsDir)));
    await expect(manager.runWithRetry({ key, prompt: "one" })).rejects.toThrow(/session history/);
    expect(mockState.instances).toHaveLength(0);
  });

  it("refuses two aliases of the same Claude login directory", async () => {
    const { manager, profiles } = await setup();
    const alias = join(root, "alias");
    symlinkSync(profiles[0].configDir, alias);
    profiles[1].configDir = alias;
    await expect(manager.runWithRetry({ key, prompt: "one" })).rejects.toThrow(/same configuration directory/);
    expect(mockState.instances).toHaveLength(0);
  });

  it("reuses the unwritten id of a first turn refused before any work", async () => {
    const { manager, deps } = await setup({ failover: true });
    mockState.sendImpl = async (_prompt, session) => {
      if (session === mockState.instances[1]) return "ok";
      session.sessionId = mockState.sessionContexts[0].newSdkSessionId!;
      (session.settings.onSubscriptionLimit as (kind: string, reset: number) => void)("seven_day", Date.now() + 86_400_000);
      throw new SdkResultError("quota", "error_during_execution", [], 0, { kind: "rate_limit", nothingRan: true });
    };
    await expect(manager.runWithRetry({ key, prompt: "first" })).resolves.toBe("ok");
    expect(mockState.resumes).toEqual([undefined, undefined]);
    expect(mockState.sessionContexts[1].newSdkSessionId).toBe(mockState.sessionContexts[0].newSdkSessionId);
    expect(deps.clearSdkSessionId).not.toHaveBeenCalled();
  });

  it.each([true, false])("an empty 429 without a window event needs a confirmed exhausted window (%s)", async (exhausted) => {
    const { manager, setPrimaryPercent } = await setup({ failover: true });
    mockState.sendImpl = async (_prompt, session) => {
      if (session === mockState.instances[1]) return "ok";
      if (exhausted) setPrimaryPercent(100);
      throw new SdkResultError("quota", "success", [], 1, { kind: "rate_limit", nothingRan: true });
    };
    const turn = manager.runWithRetry({ key, prompt: "first" });
    if (exhausted) await expect(turn).resolves.toBe("ok");
    else await expect(turn).rejects.toThrow("quota");
    expect(mockState.instances).toHaveLength(exhausted ? 2 : 1);
  });

  it.each([false, true])("a /new landing while an empty 429 asks the account's windows ends the turn rewound, with no second CLI (window exhausted: %s) [I1] (F12)", async (exhausted) => {
    const { manager, monitor, setPrimaryPercent } = await setup({ failover: true });
    const refresh = monitor.refresh.bind(monitor);
    let failed = false;
    monitor.refresh = async () => {
      if (failed) manager.closeForNewSession(key);
      await refresh();
    };
    mockState.sendImpl = async (_prompt, session) => {
      if (session !== mockState.instances[0]) return "retried";
      if (exhausted) setPrimaryPercent(100);
      failed = true;
      throw new SdkResultError("quota", "error_during_execution", [], 1, { kind: "rate_limit", nothingRan: true });
    };
    const onRewound = vi.fn();
    await expect(manager.runWithRetry({ key, prompt: "x", onRewound })).rejects.toMatchObject({ name: "TurnInterruptedError" });
    expect(onRewound).toHaveBeenCalledOnce();
    expect(mockState.instances).toHaveLength(1);
  });

  it("an empty 429 on the R1 retry is never a quota move: the windows are not asked, it fails with the 429, no third CLI [R1]", async () => {
    const { manager, monitor, setPrimaryPercent } = await setup({ failover: true });
    const refresh = monitor.refresh.bind(monitor);
    // Counted from the retry's 429: its session's build asks them on its own.
    let askedAfter429 = 0;
    let failed = false;
    monitor.refresh = async () => { if (failed) askedAfter429++; await refresh(); };
    mockState.sendImpl = async (_prompt, session) => {
      if (session === mockState.instances[0]) throw new Error("Session is closed");
      setPrimaryPercent(100);
      failed = true;
      throw new SdkResultError("quota", "error_during_execution", [], 1, { kind: "rate_limit", nothingRan: true });
    };
    await expect(manager.runWithRetry({ key, prompt: "x" })).rejects.toThrow("quota");
    expect(askedAfter429).toBe(0);
    expect(mockState.instances).toHaveLength(2);
  });

  it("a quota retry whose session cannot leave the full account (a background task runs) is not run there: the turn fails with the 429 [R1]", async () => {
    const { manager } = await setup({ failover: true });
    const sent: string[] = [];
    mockState.sendImpl = async (_prompt, session) => {
      sent.push(mockState.sessionContexts.at(-1)?.subscriptionProfile?.name ?? "?");
      session.sessionId = "original";
      session.background = true;
      (session.settings.onSubscriptionLimit as (kind: string, reset: number) => void)("five_hour", Date.now() + 3_600_000);
      throw new SdkResultError("quota", "error_during_execution", [], 1, { kind: "rate_limit", nothingRan: true });
    };
    await expect(manager.runWithRetry({ key, prompt: "x" })).rejects.toThrow("quota");
    expect(sent).toEqual(["primary"]);
    expect(mockState.instances).toHaveLength(1);
  });

  it.each([true, false])("retries a rejected window once only when the SDK confirms no work ran (%s)", async (nothingRan) => {
    const { manager, deps } = await setup({ failover: true });
    const sent: string[] = [];
    mockState.sendImpl = async (_prompt, session) => {
      const name = mockState.sessionContexts.at(-1)?.subscriptionProfile?.name;
      sent.push(name!);
      if (name === "backup") return "ok";
      session.sessionId = "original";
      (session.settings.onSubscriptionLimit as (kind: string, reset: number) => void)("five_hour", Date.now() + 3_600_000);
      throw new SdkResultError("quota", "error_during_execution", [], 1, { kind: "rate_limit", nothingRan });
    };
    const turn = manager.runWithRetry({ key, prompt: "only once" });
    if (nothingRan) {
      await expect(turn).resolves.toBe("ok");
      expect(sent).toEqual(["primary", "backup"]);
      expect(deps.clearSdkSessionId).not.toHaveBeenCalled();
      expect(mockState.resumes[1]).toBe("original");
    } else {
      await expect(turn).rejects.toThrow("quota");
      expect(sent).toEqual(["primary"]);
    }
  });
});

// A runtime whose sessions have the required core only: no `tasks`, no
// `tooling`. Every capability call site in the manager takes its fallback.
describe("a session without the optional capabilities (no background tasks, no tooling)", () => {
  class BareSession implements RuntimeSession {
    closed = false;
    busy = false;
    lastResult: RuntimeSession["lastResult"] = null;
    compactedSinceLastResult = false;
    lastActivity = Date.now();
    sent: string[] = [];
    stops = 0;
    interruptedWith: Error | null = null;
    async send(options: { text: string }) { this.sent.push(options.text); return "ok"; }
    async steer(options: { text: string }) { this.sent.push(options.text); return "steered"; }
    async stop() { this.stops++; return "stopped" as const; }
    interrupt(err: Error) { this.interruptedWith = err; this.closed = true; }
    close() { this.closed = true; }
    whenClosed() { return Promise.resolve(); }
    whenEventLoopDone() { return Promise.resolve(); }
    isAlive() { return !this.closed; }
    isBusy() { return this.busy; }
    isInteractiveTurn() { return false; }
    getSessionId() { return "bare-1"; }
    takeUndeliveredReply() { return false; }
    waitForIdle() { return Promise.resolve(); }
    waitForTurnStart() { return Promise.resolve(true); }
    noteActivity() { this.lastActivity = Date.now(); }
    lastActivityAt() { return this.lastActivity; }
    steeredRequestCount() { return 0; }
    turnSignal() { return new AbortController().signal; }
    suspendTimeout() { return () => {}; }
  }

  function bareManager(overrides: Partial<Deps> = {}) {
    const opened: BareSession[] = [];
    const runtime: ClaudeSessionRuntime = {
      name: "bare",
      prepareResume: () => {},
      open: () => { const session = new BareSession(); opened.push(session); return session; },
    };
    return { manager: new LiveSessionManager(makeDeps(overrides), runtime), opened };
  }
  const warnings = () => [...vi.mocked(log.warn).mock.calls, ...vi.mocked(log.error).mock.calls].map(([, message]) => message);

  // The order the manager promises its runtime (claude-runtime.ts): the
  // runtime's record is repaired before the first await, and the session is
  // opened after the last one.
  it("prepares a resume before the external MCP setup and the usage baseline, and opens the session after both", async () => {
    const order: string[] = [];
    const runtime: ClaudeSessionRuntime = {
      name: "ordered",
      prepareResume: ({ key, resumeId }) => { order.push(`prepareResume ${key} ${resumeId}`); },
      open: ({ resumeId }) => { order.push(`open ${resumeId}`); return new BareSession(); },
    };
    const manager = new LiveSessionManager(makeDeps({
      // Each read of the stored id queues a microtask: one that runs before
      // prepareResume means the manager yielded between choosing the session
      // to resume and repairing it.
      getSdkSessionId: () => { order.push("getSdkSessionId"); queueMicrotask(() => order.push("yield")); return "stored-1"; },
      buildExternalMcpServers: async () => { order.push("buildExternalMcpServers"); await Promise.resolve(); order.push("buildExternalMcpServers done"); return {}; },
      getUsageBaseline: async () => { order.push("getUsageBaseline"); await Promise.resolve(); order.push("getUsageBaseline done"); return undefined; },
    }), runtime);

    await expect(manager.runWithRetry({ key: "telegram:1", prompt: "hello" })).resolves.toBe("ok");

    const prepared = order.indexOf("prepareResume telegram:1 stored-1");
    expect(order[prepared - 1]).toBe("getSdkSessionId");
    // Nothing but id reads (and their microtasks) before it: no MCP setup, no baseline.
    expect(order.slice(0, prepared).filter((step) => step !== "yield" && step !== "getSdkSessionId")).toEqual([]);
    expect(order.slice(prepared).filter((step) => step !== "yield" && step !== "getSdkSessionId")).toEqual([
      "prepareResume telegram:1 stored-1",
      "buildExternalMcpServers", "buildExternalMcpServers done",
      "getUsageBaseline", "getUsageBaseline done",
      "open stored-1",
    ]);
    expect(order.filter((step) => step.startsWith("prepareResume"))).toHaveLength(1);
  });

  it("does not prepare a resume for a conversation with no stored session", async () => {
    const order: string[] = [];
    const runtime: ClaudeSessionRuntime = {
      name: "ordered",
      prepareResume: () => { order.push("prepareResume"); },
      open: () => { order.push("open"); return new BareSession(); },
    };
    const manager = new LiveSessionManager(makeDeps({
      buildExternalMcpServers: async () => { order.push("buildExternalMcpServers"); return {}; },
    }), runtime);

    await manager.runWithRetry({ key: "telegram:1", prompt: "hello" });

    expect(order).toEqual(["buildExternalMcpServers", "open"]);
  });

  it("runs a turn, and the pre-turn MCP and skills checks of the next one are skipped without a warning", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = require("node:fs") as typeof import("node:fs");
    const { join } = require("node:path") as typeof import("node:path");
    const workspace = mkdtempSync(join(require("node:os").tmpdir(), "tomo-lsm-bare-"));
    const addSkill = (name: string) => {
      mkdirSync(join(workspace, ".claude", "skills", name), { recursive: true });
      writeFileSync(join(workspace, ".claude", "skills", name, "SKILL.md"), `---\nname: ${name}\n---\n`);
    };
    try {
      addSkill("one");
      mockConfig.workspaceDir = workspace;
      const { manager, opened } = bareManager();
      await expect(manager.runWithRetry({ key: "telegram:1", prompt: "first" })).resolves.toBe("ok");
      // Past its first turn, with the skills folder changed: a session with tooling would reload here.
      opened[0].lastResult = { ok: true } as unknown as RuntimeSession["lastResult"];
      addSkill("two");
      await expect(manager.runWithRetry({ key: "telegram:1", prompt: "second" })).resolves.toBe("ok");
      expect(opened).toHaveLength(1);
      expect(opened[0].sent).toEqual(["first", "second"]);
      expect(warnings()).toEqual([]);
    } finally { rmSync(workspace, { recursive: true, force: true }); }
  });

  it("is reaped when idle and retired on a prompt change at once, with no background work to wait for", async () => {
    mockState.groupCompactStyle = "sdk";
    let identity = "v1";
    const key = "telegram:-100";
    const { manager, opened } = bareManager({ buildIdentityPrompt: () => identity });
    const first = await manager.getOrCreateLiveSession(key);
    expect(manager.backgroundState(key)).toEqual({ activeBackgroundTasks: 0, awaitingTaskReport: false, backgroundingInFlight: 0 });

    identity = "v2";
    const second = await manager.getOrCreateLiveSession(key);
    expect(first.isAlive()).toBe(false);
    expect(second).not.toBe(first);
    expect(opened).toHaveLength(2);

    expect(manager.reapIdleSessions(opened[1].lastActivityAt() + 60 * 60 * 1000)).toEqual([key]);
    expect(second.isAlive()).toBe(false);
    expect(warnings()).toEqual([]);
  });

  it("answers the task, MCP and skills calls with their empty answers", async () => {
    const key = "dm:owner";
    const { manager, opened } = bareManager();
    await manager.getOrCreateLiveSession(key);

    expect(await manager.stopTask(key, "t1")).toBe(false);
    expect(await manager.backgroundTask(key, "tool-1")).toBe(false);
    expect(manager.backgroundState(key).backgroundingInFlight).toBe(0);
    expect(await manager.taskOutput(key, "t1")).toBeUndefined();
    expect(manager.toolCommand(key, "tool-1")).toBeUndefined();

    expect(await manager.mcp.readMcpStatus(key)).toBeNull();
    expect(await manager.mcp.readMcpStatuses()).toEqual([{ key, connections: null }]);
    expect(await manager.readSkills(key)).toBeNull();
    expect(await manager.mcp.reconnectMcpServer(key, "notion")).toBe("failed");
    expect(manager.hasTurnInFlight(key)).toBe(false);

    // A hot-mount finds a session it cannot update: counted as unsupported, nothing mounted.
    await expect(manager.mcp.hotMountExternalMcpServer("notion", { type: "http", url: "https://example.test/mcp" })).resolves.toBeUndefined();
    expect(manager.mcp.mountedExternalMcpServers(key).size).toBe(0);
    expect(vi.mocked(log.warn)).toHaveBeenCalledWith({ serverName: "notion", sessions: 1 },
      "Agent SDK does not support live MCP updates; a later session will mount the server");
    expect(opened[0].isAlive()).toBe(true);
  });

  it("stops a running turn softly, closes on /new, and closes everything at shutdown", async () => {
    const { manager, opened } = bareManager();
    await manager.getOrCreateLiveSession("dm:owner");
    expect(await manager.stopTurn("dm:owner")).toBe("nothing-running");
    opened[0].busy = true;
    expect(await manager.stopTurn("dm:owner")).toBe("stopped");
    expect(opened[0].stops).toBe(1);
    expect(opened[0].isAlive()).toBe(true);
    opened[0].busy = false;

    manager.closeForNewSession("dm:owner");
    expect(opened[0].isAlive()).toBe(false);
    expect(opened[0].interruptedWith?.message).toBe("Turn stopped by /new.");
    expect(manager.isAlive("dm:owner")).toBe(false);

    await manager.getOrCreateLiveSession("telegram:-5");
    await manager.stop();
    expect(opened[1].isAlive()).toBe(false);
    await expect(manager.runWithRetry({ key: "telegram:-5", prompt: "late" })).resolves.toBe(SHUTDOWN_NOT_PROCESSED);
  });
});

describe("LiveSessionManager: the runtime of a published session", () => {
  const runtimeOf = (manager: InstanceType<typeof LiveSessionManager>) => (manager as unknown as { runtimeOf: WeakMap<object, string> }).runtimeOf;

  it("is Claude for every session it publishes, and the link is stored as before", async () => {
    const deps = makeDeps();
    const manager = new LiveSessionManager(deps);
    await manager.runWithRetry({ key: "telegram:1", prompt: "hi" });
    await manager.runWithRetry({ key: "dm:owner", prompt: "hi" });
    expect(mockState.instances).toHaveLength(2);
    for (const session of mockState.instances) expect(runtimeOf(manager).get(session)).toBe("claude");
    // No runtime argument: setSdkSessionId gets the key and the id only, a plain Claude link.
    expect(vi.mocked(deps.setSdkSessionId).mock.calls.map(([key, id]) => [key, id])).toEqual([["telegram:1", "sdk-1"], ["dm:owner", "sdk-1"]]);
    expect(vi.mocked(deps.setSdkSessionId).mock.calls.every((call) => call.length <= 3)).toBe(true);
    await manager.stop();
  });

  it("is not recorded for a session discarded instead of published", async () => {
    const deps = makeDeps();
    const manager = new LiveSessionManager(deps);
    // Shutdown begins while the session is being built.
    deps.buildExternalMcpServers = vi.fn(async () => { (manager as unknown as { stopping: boolean }).stopping = true; return {}; });
    await expect(manager.runWithRetry({ key: "telegram:1", prompt: "hi" })).resolves.toBe(SHUTDOWN_NOT_PROCESSED);
    expect(mockState.instances).toHaveLength(1);
    expect(mockState.instances[0].isAlive()).toBe(false);
    expect(runtimeOf(manager).has(mockState.instances[0])).toBe(false);
    expect(manager.hasLiveSession("telegram:1")).toBe(false);
  });
});
