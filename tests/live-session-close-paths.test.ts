import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Every path that closes a live session, as one table: what each one clears,
// whether it stores an SDK id the registry has not stored yet, what it does
// when that write fails, and whether the key stays mapped as "closing" until
// the CLI child has exited. A characterization test: the cells describe what
// the code does, gaps included, so a refactor that changes one shows up here.

interface FakeSession {
  closed: boolean;
  busy: boolean;
  sessionId: string | null;
  interruptedWith: Error | null;
  lastActivity: number;
}

const { mockState } = vi.hoisted(() => ({
  mockState: {
    instances: [] as FakeSession[],
    /** When set, every closed session's whenClosed() waits on it (the CLI child still exiting). */
    closeGate: null as null | Promise<void>,
    /** The resume id each built session was given (sdkOptions' second argument). */
    resumes: [] as unknown[],
    /** When set, setMcpServers() answers only once it resolves (a hot-mount in flight). */
    mcpGate: null as null | Promise<void>,
    /** When set, stop() is a soft stop the CLI did not take: it falls back to the hard stop. */
    hardStop: false,
  },
}));

vi.mock("../src/agent/live-session.js", () => {
  class FakeLiveSession implements FakeSession {
    // RuntimeSession's capability groups, as the real LiveSession: its own methods.
    get tasks() { return this; }
    get tooling() { return this; }
    closed = false;
    busy = false;
    lastResult: unknown = null;
    sessionId: string | null = "sdk-1";
    interruptedWith: Error | null = null;
    lastActivity = Date.now();
    constructor() { mockState.instances.push(this); }
    isAlive() { return !this.closed; }
    isBusy() { return this.busy; }
    hasActiveBackgroundTasks() { return false; }
    hasAnyLiveTasks() { return false; }
    isAwaitingTaskReport() { return false; }
    isAwaitingTaskReportWithin() { return false; }
    noteActivity() { this.lastActivity = Date.now(); }
    lastActivityAt() { return this.lastActivity; }
    close() { this.closed = true; }
    interrupt(err: Error) { this.interruptedWith = err; this.closed = true; }
    async stop() {
      if (mockState.hardStop) this.interrupt(new Error("Turn stopped by the owner."));
      return true;
    }
    whenEventLoopDone() { return Promise.resolve(); }
    whenClosed() { return mockState.closeGate ?? Promise.resolve(); }
    steeredRequestCount() { return 0; }
    waitForIdle() { return new Promise<void>(() => {}); }
    getSessionId() { return this.sessionId; }
    async setMcpServers(servers: Record<string, unknown>) {
      await mockState.mcpGate;
      return { added: Object.keys(servers), removed: [], errors: {} };
    }
  }
  return {
    LiveSession: FakeLiveSession,
    QUERY_TIMEOUT_ERROR_PREFIX: "Query timed out after",
    STEER_MERGED: "",
    DELIVERY_TIMEOUT_MS: 60_000,
    TurnInterruptedError: class TurnInterruptedError extends Error {
      constructor(message = "Turn stopped by /rewind.") {
        super(message);
        this.name = "TurnInterruptedError";
      }
    },
    SdkResultError: class SdkResultError extends Error {},
  };
});

vi.mock("../src/agent/sdk-options.js", () => ({
  // As with lcm.groupCompactStyle "sdk": a group compacts in-process, so an
  // identity change retires it (the "prompt-change retire" row).
  usesLcmCompact: (key: string) => !key.startsWith("task:") && !key.startsWith("telegram:-"),
  sdkOptions: (_server: unknown, resume: unknown) => {
    mockState.resumes.push(resume);
    return { model: "test-model" };
  },
}));

vi.mock("../src/config.js", async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  return {
    config: { sdkSessionsDir: mkdtempSync(join(tmpdir(), "tomo-lsm-close-")), liveSessionTimeoutMs: 1000, liveSessionIdleTimeoutMs: 60 * 60 * 1000, lcm: { blockSpawnAtPct: 80 } },
  };
});

vi.mock("../src/sessions/repair.js", () => ({
  repairSdkSessionForResume: vi.fn(() => ({})),
}));

vi.mock("../src/lcm/index.js", () => ({
  checkAndClearCompactTrigger: vi.fn(() => false),
}));

vi.mock("../src/logger.js", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const { config: mockConfig } = await import("../src/config.js") as unknown as { config: { sdkSessionsDir: string } };
const { LiveSessionManager, IDLE_REAP_CLOSE_WAIT_MS } = await import("../src/agent/live-session-manager.js");
type Manager = InstanceType<typeof LiveSessionManager>;
type Deps = ConstructorParameters<typeof LiveSessionManager>[0];

/** The manager's per-session state, read directly: the table is about exactly these. */
interface Internals {
  liveSessions: Map<string, unknown>;
  closing: WeakMap<object, Promise<void>>;
  promptRetirement: { promptStale: Set<unknown> };
  mcp: {
    externalMcpServersBySession: Map<string, unknown>;
    mcpServerConfigsBySession: Map<string, unknown>;
    mcpHealth: { sessionClosed(key: string): void };
  };
  promptNotes: { fullPromptContext: Map<string, unknown> };
  linkStore: { unpersistedLinks: Set<string> };
  sessionForTurn(key: string, steer: boolean, token: { interrupted: boolean }): Promise<unknown>;
}

/** A group whose compaction runs in-process (see the sdk-options mock). */
const KEY = "telegram:-100";
const LIVE_ID = "sdk-live";

/**
 * - stored: the registry holds the live session's id.
 * - unstored: it does not; an earlier write was refused (`unpersistedLinks`),
 *   which is how a live session comes to hold the only usable id.
 * - unstored-write-fails: the same, and the registry refuses the write again.
 */
type Link = "stored" | "unstored" | "unstored-write-fails";
type Child = "exited" | "running";

interface World {
  manager: Manager;
  internals: Internals;
  session: FakeSession;
  setSdkSessionId: ReturnType<typeof vi.fn>;
  setIdentity(text: string): void;
  needShared(): void;
}

async function flush(): Promise<void> {
  for (let i = 0; i < 30; i++) await Promise.resolve();
}

async function world(link: Link, opts: { rebuild?: boolean } = {}): Promise<World> {
  let registry: string | undefined = link === "stored" ? LIVE_ID : undefined;
  let identity = "identity-v1";
  let need = { shared: false, required: false };
  let builds = 0;
  const setSdkSessionId = vi.fn((_key: string, id: string) => {
    if (link === "unstored-write-fails") throw new Error("session registry could not be read");
    registry = id;
  });
  const deps: Deps = {
    buildIdentityPrompt: () => identity,
    getSdkSessionId: () => registry,
    setSdkSessionId,
    clearSdkSessionId: vi.fn(),
    getUsageBaseline: vi.fn(() => undefined),
    updateStats: vi.fn(),
    getSessionMessages: () => [],
    getModelOverride: () => undefined,
    createInternalMcpServer: () => ({} as ReturnType<Deps["createInternalMcpServer"]>),
    // Only the first build finishes: a replacement session never publishes,
    // so what the table reads is what the close left behind.
    buildExternalMcpServers: async () => {
      if (builds++ > 0 && !opts.rebuild) await new Promise<never>(() => {});
      return {};
    },
    buildGroupContext: () => undefined,
    isOwnAudienceTurn: () => true,
    scopedCallerKey: (key: string) => key,
    handleMcpElicitation: async () => ({ action: "decline" as const }),
    createUnownedTurnRequest: () => undefined,
    maybeNudgeCompact: vi.fn(),
    handleTurnComplete: vi.fn(),
    refreshExternalMcpToken: vi.fn(async () => "refreshed" as const),
    promptVariant: () => need,
  };
  const manager = new LiveSessionManager(deps);
  const session = await manager.getOrCreateLiveSession(KEY) as unknown as FakeSession;
  session.sessionId = LIVE_ID;
  const internals = manager as unknown as Internals;
  if (link !== "stored") internals.linkStore.unpersistedLinks.add(KEY);
  return {
    manager, internals, session, setSdkSessionId,
    setIdentity: (text) => { identity = text; },
    needShared: () => { need = { shared: true, required: false }; },
  };
}

interface Row {
  name: string;
  /** Seed the session as prompt-stale first (not for paths a stale session would skip). */
  seedStale: boolean;
  /** Runs the close path; may return a promise that settles later, and its result. */
  act(w: World): Promise<string> | string | void;
}

const ROWS: Row[] = [
  { name: "idle reap", seedStale: false,
    act: (w) => (w.manager.reapIdleSessions(Date.now() + 2 * 60 * 60 * 1000).length ? "reaped" : "skipped") },
  { name: "prompt-change retire (retireWhenIdle)", seedStale: false,
    act: (w) => { w.setIdentity("identity-v2"); void w.manager.getOrCreateLiveSession(KEY); } },
  { name: "rewind suspend", seedStale: true,
    act: async (w) => { const s = await w.manager.suspendForRewind(KEY); s.release(); } },
  { name: "forced-compact quiesce", seedStale: true,
    act: async (w) => {
      const hold = w.manager.holdForForceCompact(KEY)!;
      const id = await w.manager.quiesceForForceCompact(hold, () => true);
      return `${id ?? "null"}${hold.untilExit ? ", held until exit" : ""}`;
    } },
  { name: "prompt-variant switch", seedStale: false,
    act: (w) => { w.needShared(); void w.internals.sessionForTurn(KEY, false, { interrupted: false }); } },
  { name: "closeToResume (timeout, model switch, compact reload, retry)", seedStale: true,
    act: (w) => { w.manager.closeToResume(KEY); } },
  { name: "Stop that fell back to the hard stop", seedStale: true,
    act: async (w) => {
      w.session.busy = true;
      mockState.hardStop = true;
      return String(await w.manager.stopTurn(KEY));
    } },
  { name: "closeLiveSession (stopped task, lost conversation)", seedStale: true,
    act: (w) => { w.manager.closeLiveSession(KEY); } },
  { name: "closeForNewSession (/new)", seedStale: true,
    act: (w) => { w.manager.closeForNewSession(KEY); } },
  { name: "stop()", seedStale: true,
    act: async (w) => { await w.manager.stop(); } },
];

interface Cell {
  /** open | closed | interrupted */
  ended: string;
  /** The key's map entry right after the close: mapped | closing | dropped. */
  entry: string;
  /** With the child still running, once IDLE_REAP_CLOSE_WAIT_MS has passed ("-" when it exited at once). */
  entryAtCap: string;
  /** cleared | kept | - (not seeded) */
  promptStale: string;
  /** externalMcpServersBySession, mcpServerConfigsBySession and mcpHealth.sessionClosed together: cleared | kept. */
  mcp: string;
  fullPromptContext: string;
  /** none | stored | write-failed */
  persist: string;
  /** For a write that failed: refused (the session stays) | logged-and-continued (it closes anyway); "-" otherwise. */
  failedPersist: string;
  /** The key is still in unpersistedLinks afterwards. */
  unpersisted: boolean;
  result: string;
}

async function runCell(row: Row, link: Link, child: Child): Promise<Cell> {
  let exit: (() => void) | undefined;
  if (child === "running") mockState.closeGate = new Promise<void>((r) => { exit = r; });
  const w = await world(link);
  const { internals, session } = w;
  if (row.seedStale) internals.promptRetirement.promptStale.add(session);
  internals.promptNotes.fullPromptContext.set(KEY, { sdkSessionId: LIVE_ID, lines: { memory: [], people: [] } });
  const sessionClosed = vi.spyOn(internals.mcp.mcpHealth, "sessionClosed");
  w.setSdkSessionId.mockClear();

  let result = "-";
  const acted = Promise.resolve(row.act(w)).then((r) => { if (typeof r === "string") result = r; });
  await flush();

  const entryOf = () => {
    const mapped = internals.liveSessions.get(KEY);
    if (mapped !== session) return "dropped";
    return internals.closing.has(session) ? "closing" : "mapped";
  };
  const entry = entryOf();
  const ended = session.interruptedWith ? "interrupted" : session.closed ? "closed" : "open";
  const ext = internals.mcp.externalMcpServersBySession.has(KEY);
  const cfg = internals.mcp.mcpServerConfigsBySession.has(KEY);
  const health = sessionClosed.mock.calls.some(([k]) => k === KEY);
  const mcp = !ext && !cfg && health ? "cleared" : ext && cfg && !health ? "kept" : `mixed(ext=${ext},cfg=${cfg},health=${health})`;
  const promptStale = row.seedStale || row.name.startsWith("prompt-change")
    ? (internals.promptRetirement.promptStale.has(session) ? "kept" : "cleared")
    : "-";
  const fullPromptContext = internals.promptNotes.fullPromptContext.has(KEY) ? "kept" : "cleared";
  const writes = w.setSdkSessionId.mock.calls.filter(([k, id]) => k === KEY && id === LIVE_ID).length;
  const persist = writes === 0 ? "none" : link === "unstored-write-fails" ? "write-failed" : "stored";
  const failedPersist = persist === "write-failed" ? (ended === "open" ? "refused" : "logged-and-continued") : "-";
  const unpersisted = internals.linkStore.unpersistedLinks.has(KEY);

  let entryAtCap = "-";
  if (child === "running") {
    await vi.advanceTimersByTimeAsync(IDLE_REAP_CLOSE_WAIT_MS + 1);
    entryAtCap = entryOf();
    exit!();
  } else {
    await vi.advanceTimersByTimeAsync(IDLE_REAP_CLOSE_WAIT_MS + 1);
  }
  await flush();
  // Settled by now, except the paths that go on to build a replacement (never published here).
  void acted;
  return { ended, entry, entryAtCap, promptStale, mcp, fullPromptContext, persist, failedPersist, unpersisted, result };
}

// The table: each row starts from a base cell set and overrides what differs
// per (link, child).

const closedNow = (over: Partial<Cell> = {}): Cell => ({
  ended: "closed", entry: "dropped", entryAtCap: "-", promptStale: "cleared", mcp: "cleared",
  fullPromptContext: "kept", persist: "none", failedPersist: "-", unpersisted: false, result: "-", ...over,
});

/** Untouched: the path left the session alone. */
const untouched = (child: Child, over: Partial<Cell> = {}): Cell => ({
  ended: "open", entry: "mapped", entryAtCap: child === "running" ? "mapped" : "-", promptStale: "-", mcp: "kept",
  fullPromptContext: "kept", persist: "none", failedPersist: "-", unpersisted: true, result: "-", ...over,
});

/** Closed and kept mapped as closing until the CLI child exits, bounded by IDLE_REAP_CLOSE_WAIT_MS. */
const closedClosing = (child: Child, over: Partial<Cell> = {}): Cell => closedNow({
  entry: child === "running" ? "closing" : "dropped",
  entryAtCap: child === "running" ? "dropped" : "-",
  ...over,
});

const dropAtCap = (child: Child): Partial<Cell> => (child === "running" ? { entryAtCap: "dropped" } : {});

type Expect = (link: Link, child: Child) => Cell;

const EXPECTED: Record<string, Expect> = {
  // Never persists; refuses (skips) a session whose id is unstored.
  "idle reap": (link, child) => link === "stored"
    ? closedClosing(child, { promptStale: "-", result: "reaped" })
    : untouched(child, { result: "skipped" }),
  // Closed like closeToResume: stores an unstored id (a refused write is
  // logged and it closes anyway) and keeps the entry as closing. Skipping
  // either lets the next session resume the registry's id (here none) next
  // to a CLI child still writing.
  "prompt-change retire (retireWhenIdle)": (link, child) => closedClosing(child, {
    persist: link === "stored" ? "none" : link === "unstored" ? "stored" : "write-failed",
    failedPersist: link === "unstored-write-fails" ? "logged-and-continued" : "-",
    unpersisted: link === "unstored-write-fails",
  }),
  // Interrupts (not close), drops at once; the caller waits for the
  // transcript to go quiet. Never persists.
  "rewind suspend": (link, child) => closedNow({
    ended: "interrupted", unpersisted: link !== "stored", ...dropAtCap(child),
  }),
  // Stores an unstored id or REFUSES (nothing closed); drops the entry, but
  // its hold keeps the key until the child has exited, and a child that
  // outlives the wait aborts the compaction.
  "forced-compact quiesce": (link, child) => link === "unstored-write-fails"
    ? untouched(child, { promptStale: "kept", persist: "write-failed", failedPersist: "refused", result: "null" })
    : closedNow({
      fullPromptContext: "cleared",
      persist: link === "stored" ? "none" : "stored",
      result: child === "running" ? "null, held until exit" : LIVE_ID,
      ...dropAtCap(child),
    }),
  // Stores an unstored id or REFUSES to switch (the turn runs on the old
  // session); closes keeping the entry as closing.
  "prompt-variant switch": (link, child) => link === "unstored-write-fails"
    ? untouched(child, { persist: "write-failed", failedPersist: "refused" })
    : closedClosing(child, { promptStale: "-", persist: link === "stored" ? "none" : "stored" }),
  // Stores an unstored id, or logs the failure and closes anyway.
  "closeToResume (timeout, model switch, compact reload, retry)": (link, child) => closedClosing(child, {
    persist: link === "stored" ? "none" : link === "unstored" ? "stored" : "write-failed",
    failedPersist: link === "unstored-write-fails" ? "logged-and-continued" : "-",
    unpersisted: link === "unstored-write-fails",
  }),
  // The session closed itself; the manager then closes it as closeToResume does.
  "Stop that fell back to the hard stop": (link, child) => closedClosing(child, {
    ended: "interrupted",
    persist: link === "stored" ? "none" : link === "unstored" ? "stored" : "write-failed",
    failedPersist: link === "unstored-write-fails" ? "logged-and-continued" : "-",
    unpersisted: link === "unstored-write-fails",
    result: "true",
  }),
  // Drop now, no persist.
  "closeLiveSession (stopped task, lost conversation)": (link, child) => closedNow({
    unpersisted: link !== "stored", ...dropAtCap(child),
  }),
  "closeForNewSession (/new)": (link, child) => closedNow({
    ended: "interrupted", unpersisted: link !== "stored", ...dropAtCap(child),
  }),
  "stop()": (link, child) => closedNow({
    unpersisted: link !== "stored", ...dropAtCap(child),
  }),
};

beforeEach(() => {
  vi.useFakeTimers();
  mockState.instances = [];
  mockState.closeGate = null;
  mockState.resumes = [];
  mockState.mcpGate = null;
  mockState.hardStop = false;
});

afterEach(() => {
  mockState.closeGate = null;
  vi.useRealTimers();
});

afterEach(async () => {
  const { rmSync, mkdirSync } = await import("node:fs");
  rmSync(mockConfig.sdkSessionsDir, { recursive: true, force: true });
  mkdirSync(mockConfig.sdkSessionsDir, { recursive: true });
});

const LINKS: Link[] = ["stored", "unstored", "unstored-write-fails"];
const CHILDREN: Child[] = ["exited", "running"];

describe("live session close paths", () => {
  it("every row has expectations", () => {
    expect(Object.keys(EXPECTED).sort()).toEqual(ROWS.map((r) => r.name).sort());
  });

  for (const row of ROWS) {
    describe(row.name, () => {
      for (const link of LINKS) {
        for (const child of CHILDREN) {
          it(`SDK id ${link}, CLI child ${child}`, async () => {
            expect(await runCell(row, link, child)).toEqual(EXPECTED[row.name](link, child));
          });
        }
      }
    });
  }
});

describe("prompt-change retire, end to end", () => {
  it("the key's next session starts only once the retired CLI child has exited, and resumes the id it stored", async () => {
    let exit!: () => void;
    mockState.closeGate = new Promise<void>((r) => { exit = r; });
    const w = await world("unstored", { rebuild: true });
    w.setIdentity("identity-v2");
    let next: unknown;
    const asked = w.manager.getOrCreateLiveSession(KEY).then((s) => { next = s; });
    await flush();
    expect(w.session.closed).toBe(true);
    // No second child on a transcript the first may still be writing.
    expect(mockState.instances).toHaveLength(1);
    expect(next).toBeUndefined();
    exit();
    await asked;
    expect(mockState.instances).toHaveLength(2);
    expect(next).toBe(mockState.instances[1]);
    expect(mockState.resumes).toEqual([undefined, LIVE_ID]);
  });
});

describe("a Stop that fell back to the hard stop, end to end", () => {
  it("the key's next session starts only once the stopped CLI child has exited", async () => {
    let exit!: () => void;
    mockState.closeGate = new Promise<void>((r) => { exit = r; });
    const w = await world("stored", { rebuild: true });
    w.internals.promptRetirement.promptStale.add(w.session);
    w.session.busy = true;
    mockState.hardStop = true;
    expect(await w.manager.stopTurn(KEY)).toBe(true);
    expect(w.session.interruptedWith).not.toBeNull();
    expect(w.internals.closing.has(w.session)).toBe(true);
    expect(w.internals.promptRetirement.promptStale.has(w.session)).toBe(false);
    expect(w.internals.mcp.externalMcpServersBySession.has(KEY)).toBe(false);
    let next: unknown;
    const asked = w.manager.getOrCreateLiveSession(KEY).then((s) => { next = s; });
    await flush();
    expect(mockState.instances).toHaveLength(1);
    expect(next).toBeUndefined();
    exit();
    await asked;
    expect(mockState.instances).toHaveLength(2);
    expect(next).toBe(mockState.instances[1]);
    expect(mockState.resumes.at(-1)).toBe(LIVE_ID);
  });
});

describe("a hot-mount answered while a retired session is closing", () => {
  it("does not put the closed session's MCP state back", async () => {
    let exit!: () => void;
    mockState.closeGate = new Promise<void>((r) => { exit = r; });
    let answer!: () => void;
    mockState.mcpGate = new Promise<void>((r) => { answer = r; });
    const w = await world("stored");
    const mount = w.manager.mcp.hotMountExternalMcpServer("srv", { type: "http", url: "https://example.invalid/mcp" });
    await flush();
    w.setIdentity("identity-v2");
    void w.manager.getOrCreateLiveSession(KEY);
    await flush();
    expect(w.internals.closing.has(w.session)).toBe(true);
    answer();
    await mount;
    expect(w.internals.mcp.externalMcpServersBySession.has(KEY)).toBe(false);
    expect(w.internals.mcp.mcpServerConfigsBySession.has(KEY)).toBe(false);
    exit();
  });
});

describe("a retire that lands between the hot-mount's bookkeeping and its caller", () => {
  it("does not put the closed session's MCP state back either", async () => {
    let exit!: () => void;
    mockState.closeGate = new Promise<void>((r) => { exit = r; });
    const w = await world("stored");
    const ext = w.internals.mcp.externalMcpServersBySession;
    const set = ext.set.bind(ext);
    let retired = false;
    // pushMcpServers records its result, and the session retires right
    // after, before applyExternalMcpHotMount resumes from its await.
    ext.set = (key: string, value: unknown) => {
      set(key, value);
      if (!retired) {
        retired = true;
        w.setIdentity("identity-v2");
        void w.manager.getOrCreateLiveSession(KEY);
      }
      return ext;
    };
    await w.manager.mcp.hotMountExternalMcpServer("srv", { type: "http", url: "https://example.invalid/mcp" });
    expect(retired).toBe(true);
    expect(w.internals.closing.has(w.session)).toBe(true);
    expect(ext.has(KEY)).toBe(false);
    exit();
  });
});
