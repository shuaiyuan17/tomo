import * as fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { MESSAGE_WAKE_RETRY_BASE_MS, MESSAGE_WAKE_RETRY_CAP_MS, SubsessionWakes } from "../src/agent/subsessions/wakes.js";
import type { SubsessionService } from "../src/agent/subsessions/service.js";
import { CLOCK_CHECK_MS, type BackoffTimers } from "../src/agent/keyed-backoff.js";
import { GUESS_DELAYS_MS, RESET_MARGIN_MS } from "../src/agent/usage-limit-reset.js";
import { watchBus } from "../src/watch/bus.js";

// The owning session's wakes, with every collaborator faked: a serial turn
// queue per session, a note table, and retry timers the test fires by hand.
// docs/subsessions-invariants.md: "a wake is retried until a turn reads the
// note". This checks the wake side of it: whatever the turns do (throw, end
// without reading, never run), another wake comes until a turn ran that read
// the note. That such a turn's prompt carries the note is the turn runner's
// half, checked through the real Agent in subsessions-via-main-agent.test.ts.

/** What one wake's turn does: reads the note, throws, ends without reading it, or never runs (the queue rejects). */
type Outcome = "read" | "throw" | "unread" | "reject";

type Timer = { fn: () => void; ms: number; cleared: boolean; fired: boolean };

interface World {
  wakes: SubsessionWakes;
  /** Unread message notes per session. */
  notes: Map<string, number>;
  /** Owner words a mirror round has not shown yet, per session. */
  unseenOwnerWords: Set<string>;
  mirrorAllowed: boolean;
  /** Mirror note text per session (takeMirrorNote). */
  mirror: Map<string, { text: string; upTo: number }>;
  audienceOk: (key: string) => boolean;
  outcomes: Outcome[];
  turns: Array<{ key: string; kind: string; outcome: Outcome; prompt: string }>;
  timers: Timer[];
  stopping: boolean;
  enabled: boolean;
  activeKeys: string[];
  models: Map<string, string>;
  /** Sessions whose automated turns are held for a full context. */
  contextBlocked: Set<string>;
  /** Runs queued work and fires due retry timers until nothing is left. */
  drain(): Promise<void>;
}

function world(opts: { outcomes?: Outcome[] } = {}): World {
  const queues = new Map<string, Promise<unknown>>();
  let inFlight = 0;
  const w = {
    notes: new Map<string, number>(),
    unseenOwnerWords: new Set<string>(),
    mirrorAllowed: true,
    mirror: new Map<string, { text: string; upTo: number }>(),
    audienceOk: () => true,
    outcomes: [...(opts.outcomes ?? [])],
    turns: [],
    timers: [],
    stopping: false,
    enabled: true,
    activeKeys: [],
    models: new Map<string, string>(),
    contextBlocked: new Set<string>(),
  } as unknown as World;
  const service = {
    hasWakeNote: (k: string) => (w.notes.get(k) ?? 0) > 0,
    hasUnseenOwnerWords: (k: string) => w.unseenOwnerWords.has(k),
    mirrorTurnAllowed: () => w.mirrorAllowed,
    mirrorNote: (k: string) => w.mirror.get(k),
    waitingReport: () => undefined,
    wakeIsQuiet: () => false,
    modelFor: (k: string) => w.models.get(k),
  } as unknown as SubsessionService;
  const next = (): Outcome => w.outcomes.shift() ?? "read";
  w.wakes = new SubsessionWakes({
    enqueue: (key, task) => {
      inFlight++;
      const prev = queues.get(key) ?? Promise.resolve();
      const run = prev.then(async () => {
        // The outcome of a queue that rejects is decided when the task would start.
        if (w.outcomes[0] === "reject") {
          w.outcomes.shift();
          w.turns.push({ key, kind: "rejected", outcome: "reject", prompt: "" });
          throw new Error("queue rejected");
        }
        return task();
      });
      const settled = run.then(() => {}, () => {}).finally(() => { inFlight--; });
      queues.set(key, settled);
      return run;
    },
    subsessions: () => (w.enabled ? service : undefined),
    isStopping: () => w.stopping,
    isOwnAudienceTurn: (key) => w.audienceOk(key),
    listActiveEntries: () => w.activeKeys.map((channelKey) => ({ channelKey })),
    modelOverrides: w.models,
    onClaude: (key) => !key.startsWith("dm:elsewhere"),
    contextBlocked: (key) => w.contextBlocked.has(key),
    runRelayTurn: async (prompt, key, turnKind) => {
      const outcome = next();
      const kind = String(turnKind);
      w.turns.push({ key, kind, outcome, prompt });
      if (outcome === "throw") throw new Error("API down");
      if (outcome === "unread") return;
      // A turn reads every note pending for its session (they ride in as its prefix).
      w.notes.delete(key);
      w.unseenOwnerWords.delete(key);
    },
  });
  const timerApi: BackoffTimers = {
    set: (fn, ms) => { const t: Timer = { fn, ms, cleared: false, fired: false }; w.timers.push(t); return t; },
    clear: (h) => { (h as Timer).cleared = true; },
  };
  (w.wakes as unknown as { retry: { timerApi: BackoffTimers } }).retry.timerApi = timerApi;
  const settle = async () => {
    for (let i = 0; i < 50; i++) await Promise.resolve();
    while (inFlight > 0) await new Promise((r) => setTimeout(r, 0));
    for (let i = 0; i < 50; i++) await Promise.resolve();
  };
  w.drain = async () => {
    for (let guard = 0; guard < 500; guard++) {
      await settle();
      const due = w.timers.find((t) => !t.cleared && !t.fired);
      if (!due) return;
      due.fired = true;
      due.fn();
    }
    throw new Error("wakes never went quiet");
  };
  return w;
}

const pendingTimers = (w: World) => w.timers.filter((t) => !t.cleared && !t.fired);
const messageTurns = (w: World, key: string) => w.turns.filter((t) => t.key === key && t.kind !== "rejected" && t.prompt.includes("subsession-message"));

describe("SubsessionWakes: message wakes", () => {
  it("a wake for an unread note is followed by a turn that reads it", async () => {
    const w = world();
    w.notes.set("dm:owner", 1);
    w.wakes.message("dm:owner");
    await w.drain();
    expect(w.notes.has("dm:owner")).toBe(false);
    expect(messageTurns(w, "dm:owner")).toHaveLength(1);
    expect(messageTurns(w, "dm:owner")[0].prompt).toContain('type="subsession-message"');
    expect(w.timers).toHaveLength(0);
  });

  it("a turn that throws, ends without reading, or is rejected by the queue is woken again with backoff until one reads the note", async () => {
    const w = world({ outcomes: ["throw", "unread", "reject", "throw"] });
    w.notes.set("dm:owner", 1);
    w.wakes.message("dm:owner");
    await w.drain();
    expect(w.notes.has("dm:owner")).toBe(false);
    expect(w.turns.map((t) => t.outcome)).toEqual(["throw", "unread", "reject", "throw", "read"]);
    const base = MESSAGE_WAKE_RETRY_BASE_MS;
    expect(w.timers.map((t) => t.ms)).toEqual([base, 2 * base, 4 * base, 8 * base]);
  });

  it("no turn when another turn already read the note, and no retry", async () => {
    const w = world();
    w.wakes.message("dm:owner");
    await w.drain();
    expect(w.turns).toHaveLength(0);
    expect(w.timers).toHaveLength(0);
  });

  it("wakes asked for while one is queued merge into it", async () => {
    const w = world();
    w.notes.set("dm:owner", 3);
    w.wakes.message("dm:owner");
    w.wakes.message("dm:owner");
    w.wakes.message("dm:owner");
    await w.drain();
    expect(messageTurns(w, "dm:owner")).toHaveLength(1);
    expect(w.notes.has("dm:owner")).toBe(false);
  });

  it("wakeUnread wakes every non-task session holding a note, and a failure in the registry is swallowed", async () => {
    const w = world();
    w.activeKeys = ["dm:owner", "telegram:-1001", "task:s1", "dm:quiet"];
    w.notes.set("dm:owner", 1);
    w.notes.set("telegram:-1001", 1);
    w.notes.set("task:s1", 1);
    w.wakes.wakeUnread();
    await w.drain();
    expect(w.turns.map((t) => t.key).sort()).toEqual(["dm:owner", "telegram:-1001"]);
    expect(w.notes.get("task:s1")).toBe(1);

    const broken = world();
    broken.wakes["deps"].listActiveEntries = () => { throw new Error("registry unreadable"); };
    expect(() => broken.wakes.wakeUnread()).not.toThrow();
  });

  it("stop() drops a pending retry, and a stopping agent runs no wake turn and arms no retry", async () => {
    const w = world({ outcomes: ["throw"] });
    w.notes.set("dm:owner", 1);
    w.wakes.message("dm:owner");
    for (let i = 0; i < 50; i++) await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(pendingTimers(w)).toHaveLength(1);
    w.stopping = true;
    w.wakes.stop();
    expect(w.timers[0].cleared).toBe(true);
    w.wakes.message("dm:owner");
    await w.drain();
    expect(w.turns).toHaveLength(1);
    expect(w.timers).toHaveLength(1);
  });

  it("with sub-sessions off, a wake does nothing", async () => {
    const w = world();
    w.enabled = false;
    w.notes.set("dm:owner", 1);
    w.wakes.message("dm:owner");
    w.wakes.wakeUnread();
    await w.drain();
    expect(w.turns).toHaveLength(0);
    expect(w.timers).toHaveLength(0);
  });

  it("property: whatever the turns do and whenever new notes come, every wake is followed by a turn that reads the note, with at most one retry timer per session", async () => {
    const outcome = fc.constantFrom<Outcome>("read", "throw", "unread", "reject");
    const step = fc.record({ key: fc.constantFrom("dm:owner", "telegram:-1001"), outcomes: fc.array(outcome, { maxLength: 3 }) });
    await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 6 }), async (steps) => {
      const w = world();
      let maxPending = 0;
      const origSet = w.wakes["retry"]["timerApi"].set;
      w.wakes["retry"]["timerApi"].set = (fn, ms) => {
        const h = origSet(fn, ms);
        maxPending = Math.max(maxPending, pendingTimers(w).length);
        return h;
      };
      for (const s of steps) {
        w.outcomes.push(...s.outcomes);
        // A task hands the session a note and asks for its wake, as the service does.
        w.notes.set(s.key, (w.notes.get(s.key) ?? 0) + 1);
        w.wakes.message(s.key);
        await Promise.resolve();
      }
      await w.drain();
      // One retry timer per session at most: never more pending than sessions.
      expect(maxPending).toBeLessThanOrEqual(new Set(steps.map((s) => s.key)).size);
      for (const s of steps) expect(w.notes.has(s.key)).toBe(false);
      for (const key of new Set(steps.map((s) => s.key))) {
        const last = messageTurns(w, key).at(-1);
        expect(last?.outcome).toBe("read");
      }
      expect(pendingTimers(w)).toHaveLength(0);
    }), { numRuns: 200 });
  });

  it("retries with no attempt limit: the short backoff to its cap, then slower, then hourly", async () => {
    const failures = 13;
    const w = world({ outcomes: Array<Outcome>(failures).fill("throw") });
    w.notes.set("dm:owner", 1);
    w.wakes.message("dm:owner");
    await w.drain();
    expect(w.notes.has("dm:owner")).toBe(false);
    const MIN = 60_000;
    expect(w.timers.map((t) => t.ms)).toEqual([
      ...[1, 2, 4, 8, 16].map((n) => n * MESSAGE_WAKE_RETRY_BASE_MS), MESSAGE_WAKE_RETRY_CAP_MS,
      15 * MIN, 30 * MIN, 60 * MIN, 120 * MIN, 60 * MIN, 60 * MIN, 60 * MIN,
    ]);
  });
});

describe("SubsessionWakes: a usage limit", () => {
  const KEY = "dm:owner";
  const HOUR = 3_600_000;
  const START = 1_800_000_000_000;
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"], now: START }); });
  afterEach(() => { vi.useRealTimers(); watchBus.reset(); });

  const ended = (sessionKey: string, ok: boolean, durationMs = 0) => { watchBus.publish({ type: "turn.end", sessionKey, source: "user", ok, durationMs }); };
  const tick = async () => { for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0)); };
  const at = (ms: number) => { vi.setSystemTime(START + ms); };

  /** A world whose message turns hit the limit while `limit` is set. */
  function limited(resetsAt: number | undefined, { window = "five_hour", text = "You've hit your limit" } = {}) {
    const w = world();
    const state = { w, limit: { resetsAt } as { resetsAt: number | undefined } | null };
    const run = w.wakes["deps"].runRelayTurn;
    w.wakes["deps"].runRelayTurn = async (prompt, key, kind, opts) => {
      if (state.limit) w.outcomes.unshift("unread");
      await run(prompt, key, kind, opts);
      if (state.limit) opts?.onUsageLimit?.({ detail: text, ...(state.limit.resetsAt !== undefined ? { resetsAt: state.limit.resetsAt, window } : {}) });
      ended(key, state.limit === null);
    };
    w.notes.set(KEY, 1);
    return state;
  }
  /** Fire the pending timers until one that is due has run, as time passes; how long that took. */
  async function untilTurn(w: World): Promise<number> {
    const from = Date.now(), turns = w.turns.length;
    for (let guard = 0; w.turns.length === turns && guard < 1000; guard++) {
      const [timer, ...rest] = pendingTimers(w);
      expect(rest).toEqual([]);
      vi.setSystemTime(Date.now() + timer.ms);
      timer.fired = true;
      timer.fn();
      await tick();
    }
    return Date.now() - from;
  }

  it("tries again just past the reset, not every few minutes, however long that is", async () => {
    const { w } = limited(START + 5 * HOUR);
    w.wakes.message(KEY);
    await tick();
    expect(w.turns).toHaveLength(1);
    expect(pendingTimers(w)[0].ms).toBeLessThanOrEqual(CLOCK_CHECK_MS);
    const waited = await untilTurn(w);
    expect(waited).toBeGreaterThan(5 * HOUR);
    expect(waited).toBeLessThan(5 * HOUR + 5 * 60_000);
    expect(w.turns).toHaveLength(2);
  });

  it("a limit hit again waits for the new reset; once it is gone the note is read and nothing is left pending", async () => {
    const state = limited(START + HOUR);
    const { w } = state;
    w.wakes.message(KEY);
    await tick();
    const second = START + 7 * HOUR;
    state.limit = { resetsAt: second };
    await untilTurn(w);
    expect(w.turns).toHaveLength(2);
    state.limit = null;
    await untilTurn(w);
    expect(Date.now()).toBeGreaterThan(second);
    expect(w.notes.has(KEY)).toBe(false);
    expect(pendingTimers(w)).toEqual([]);
  });

  it("with no reset time it is a slow retry; with one already past, a minute from now, once for that reset", async () => {
    const state = limited(undefined);
    const { w } = state;
    w.wakes.message(KEY);
    await tick();
    expect(await untilTurn(w)).toBe(GUESS_DELAYS_MS[0]);
    state.limit = { resetsAt: START - HOUR };
    await untilTurn(w);
    expect(await untilTurn(w)).toBe(RESET_MARGIN_MS);
    // The same reset, as the error line rounds it.
    state.limit = { resetsAt: START - HOUR + 30_000 };
    for (let i = 0; i < 3; i++) expect(await untilTurn(w)).toBe(GUESS_DELAYS_MS[i]);
    // Another one gone by has its own try.
    state.limit = { resetsAt: START };
    await untilTurn(w);
    expect(await untilTurn(w)).toBe(RESET_MARGIN_MS);
    expect(await untilTurn(w)).toBe(GUESS_DELAYS_MS[0]);
    // Once the session has worked, a past reset is a new matter.
    state.limit = null;
    await untilTurn(w);
    state.limit = { resetsAt: START };
    w.notes.set(KEY, 1);
    w.wakes.message(KEY);
    await tick();
    expect(await untilTurn(w)).toBe(RESET_MARGIN_MS);
  });

  it("with no reset time, each try waits longer, up to two hours, without end; a named reset or a turn that worked starts over", async () => {
    const state = limited(undefined);
    const { w } = state;
    w.wakes.message(KEY);
    await tick();
    const minutes = async (n: number) => { const out: number[] = []; for (let i = 0; i < n; i++) out.push(await untilTurn(w) / 60_000); return out; };
    expect(await minutes(6)).toEqual([15, 30, 60, 120, 120, 120]);
    state.limit = { resetsAt: Date.now() + 10 * HOUR };
    await untilTurn(w);
    state.limit = { resetsAt: undefined };
    await untilTurn(w);
    expect(await minutes(2)).toEqual([15, 30]);
    state.limit = null;
    await untilTurn(w);
    state.limit = { resetsAt: undefined };
    w.notes.set(KEY, 1);
    w.wakes.message(KEY);
    await tick();
    expect(await minutes(2)).toEqual([15, 30]);
  });

  it("with no word from the CLI but the error's, it waits for the time that names", async () => {
    const { w } = limited(undefined, { text: `You've hit your weekly limit · resets ${new Date(START + 9 * HOUR).toLocaleString("en-US", { timeZone: "Asia/Tokyo", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })} (Asia/Tokyo)` });
    w.wakes.message(KEY);
    await tick();
    const waited = await untilTurn(w);
    expect(waited).toBeGreaterThan(8.9 * HOUR);
    expect(waited).toBeLessThan(9.1 * HOUR);
  });

  it("a turn on a model that a window does not hold back says nothing of one that it does", async () => {
    const { w } = limited(START + 50 * HOUR, { window: "seven_day_opus" });
    w.models.set(KEY, "claude-opus-5-6").set("telegram:-1", "claude-sonnet-5-6").set("telegram:-2", "claude-opus-5-6");
    w.wakes.message(KEY);
    await tick();
    at(60_000);
    ended("telegram:-1", true, 1000);
    ended("task:t9", true, 1000); // Model not known: a task the service has no model for.
    await tick();
    expect(w.turns).toHaveLength(1);
    ended("telegram:-2", true, 1000);
    await tick();
    expect(w.turns).toHaveLength(2);
  });

  it.each([
    ["on the same model is tried on", "claude-opus-5-6", "claude-opus-5-6", 2],
    ["on another is not", "claude-opus-5-6", "claude-sonnet-5-6", 1],
    ["is not when the other's model is not known (a task the service has no model for)", "claude-opus-5-6", undefined, 1],
  ])("a limit whose window is not named: a session working %s", async (_name, mine, other, turns) => {
    const { w } = limited(undefined);
    const working = other ? "telegram:-1" : "task:t9";
    if (mine) w.models.set(KEY, mine);
    if (other) w.models.set(working, other);
    w.wakes.message(KEY);
    await tick();
    at(60_000);
    ended(working, true, 1000);
    await tick();
    expect(w.turns).toHaveLength(turns);
  });

  it("a session that worked again has its one early try back", async () => {
    const state = limited(undefined);
    const { w } = state;
    w.models.set(KEY, "claude-opus-5-6").set("telegram:-1", "claude-opus-5-6");
    for (let episode = 0; episode < 2; episode++) {
      const before = w.turns.length;
      state.limit = { resetsAt: undefined };
      w.notes.set(KEY, 1);
      w.wakes.message(KEY);
      await tick();
      at(60_000 * (2 * episode + 1));
      ended("telegram:-1", true, 1000);
      await tick();
      expect(w.turns).toHaveLength(before + 2);
      state.limit = null;
      at(60_000 * (2 * episode + 2));
      ended(KEY, true);
      await tick();
      expect(w.notes.has(KEY)).toBe(false);
    }
  });

  it("a new note does not wake the session before the reset either", async () => {
    const { w } = limited(START + HOUR);
    w.wakes.message(KEY);
    await tick();
    for (let i = 0; i < 5; i++) { w.wakes.message(KEY); await tick(); }
    expect(w.turns).toHaveLength(1);
    expect(pendingTimers(w)).toHaveLength(1);
  });

  it("the session's own turn working ends the wait: a note that came meanwhile is woken for at once", async () => {
    const state = limited(START + HOUR);
    const { w } = state;
    w.wakes.message(KEY);
    await tick();
    state.limit = null;
    at(1000);
    ended(KEY, true);
    await tick();
    expect(w.notes.has(KEY)).toBe(false);
    expect(w.turns).toHaveLength(2);
    expect(pendingTimers(w)).toEqual([]);
  });

  it("another session's turn working is tried on once per reset time; one that began before the limit, failed, or was not on Claude is not", async () => {
    const { w } = limited(START + 5 * HOUR);
    w.wakes.message(KEY);
    await tick();
    at(60_000);
    ended("telegram:-1", true, 120_000);
    ended("telegram:-1", false, 1000);
    ended("dm:elsewhere", true, 1000);
    await tick();
    expect(w.turns).toHaveLength(1);
    ended("telegram:-1", true, 1000);
    await tick();
    expect(w.turns).toHaveLength(2);
    // Still limited, for this session: not again on that word.
    at(120_000);
    ended("telegram:-1", true, 1000);
    await tick();
    expect(w.turns).toHaveLength(2);
    expect(pendingTimers(w)).toHaveLength(1);
  });

  it("another failure keeps the short backoff", async () => {
    const w = world({ outcomes: ["throw"] });
    w.notes.set(KEY, 1);
    w.wakes.message(KEY);
    await tick();
    expect(pendingTimers(w).map((t) => t.ms)).toEqual([MESSAGE_WAKE_RETRY_BASE_MS]);
  });

  it("stop() lets go of the watch bus", () => {
    const unsubscribed = vi.fn();
    const subscribe = vi.spyOn(watchBus, "subscribe").mockImplementation(() => unsubscribed);
    try {
      const w = world();
      expect(subscribe).toHaveBeenCalledTimes(1);
      w.wakes.stop();
      expect(unsubscribed).toHaveBeenCalledTimes(1);
    } finally {
      subscribe.mockRestore();
    }
  });

  it("transient trouble is no limit: it keeps the short backoff", async () => {
    const w = world({ outcomes: ["unread"] });
    const run = w.wakes["deps"].runRelayTurn;
    w.wakes["deps"].runRelayTurn = async (prompt, key, kind, opts) => {
      await run(prompt, key, kind, opts);
      opts?.onUsageLimit?.({ detail: "API Error: 529 Overloaded.", transient: true });
    };
    w.notes.set(KEY, 1);
    w.wakes.message(KEY);
    await tick();
    expect(pendingTimers(w).map((t) => t.ms)).toEqual([MESSAGE_WAKE_RETRY_BASE_MS]);
  });

  describe("a session both waiting for a usage limit and blocked for a full context", () => {
    it("blocked during the wait: the reset's try is skipped and arms nothing, and the wake comes when the session may take turns", async () => {
      const state = limited(START + HOUR);
      const { w } = state;
      w.wakes.message(KEY);
      await tick();
      expect(w.turns).toHaveLength(1);
      w.contextBlocked.add(KEY);
      state.limit = null;
      // Past the reset: the wait is over, the block holds the wake.
      for (let guard = 0; pendingTimers(w).length > 0 && guard < 100; guard++) {
        const [timer] = pendingTimers(w);
        vi.setSystemTime(Date.now() + timer.ms);
        timer.fired = true;
        timer.fn();
        await tick();
      }
      expect(Date.now()).toBeGreaterThan(START + HOUR);
      expect(w.turns).toHaveLength(1);
      expect(pendingTimers(w)).toEqual([]);
      w.contextBlocked.delete(KEY);
      w.wakes.reopened(KEY);
      await tick();
      expect(w.turns).toHaveLength(2);
      expect(w.notes.has(KEY)).toBe(false);
      expect(pendingTimers(w)).toEqual([]);
    });

    it("reopened during the wait: no turn before the reset, and the reset's try still comes", async () => {
      const state = limited(START + HOUR);
      const { w } = state;
      w.wakes.message(KEY);
      await tick();
      w.contextBlocked.add(KEY);
      w.wakes.reopened(KEY);
      await tick();
      w.contextBlocked.delete(KEY);
      w.wakes.reopened(KEY);
      await tick();
      expect(w.turns).toHaveLength(1);
      expect(pendingTimers(w)).toHaveLength(1);
      state.limit = null;
      const waited = await untilTurn(w);
      expect(waited).toBeGreaterThan(HOUR);
      expect(w.turns).toHaveLength(2);
      expect(w.notes.has(KEY)).toBe(false);
    });
  });

  it("stop() drops the wait and stops listening", async () => {
    const { w } = limited(START + HOUR);
    w.wakes.message(KEY);
    await tick();
    w.wakes.stop();
    ended(KEY, true);
    await tick();
    expect(w.turns).toHaveLength(1);
    expect(pendingTimers(w)).toEqual([]);
  });
});

describe("SubsessionWakes: mirror", () => {
  it("a mirror wake runs one silent turn while there are owner words it has not shown", async () => {
    const w = world();
    w.unseenOwnerWords.add("dm:owner");
    w.wakes.mirror("dm:owner");
    w.wakes.mirror("dm:owner");
    await w.drain();
    expect(w.turns).toHaveLength(1);
    expect(w.turns[0].prompt).toContain('type="subsession-activity"');
    // Nothing unseen: no turn.
    w.wakes.mirror("dm:owner");
    await w.drain();
    expect(w.turns).toHaveLength(1);
  });

  it("a mirror wake is held back when the quota does not allow it, and is not retried", async () => {
    const w = world();
    w.unseenOwnerWords.add("dm:owner");
    w.mirrorAllowed = false;
    w.wakes.mirror("dm:owner");
    await w.drain();
    expect(w.turns).toHaveLength(0);
    expect(w.timers).toHaveLength(0);
  });

  it("takeMirrorNote: one note in flight per session until released, and none for another audience's turn", () => {
    const w = world();
    w.mirror.set("dm:owner", { text: "MIRROR", upTo: 7 });
    expect(w.wakes.takeMirrorNote("dm:owner")).toEqual({ key: "dm:owner", prefix: "MIRROR\n\n", upTo: 7 });
    expect(w.wakes.takeMirrorNote("dm:owner")).toBeUndefined();
    w.wakes.releaseMirror("dm:owner");
    expect(w.wakes.takeMirrorNote("dm:owner")).toEqual({ key: "dm:owner", prefix: "MIRROR\n\n", upTo: 7 });
    w.wakes.releaseMirror("dm:owner");
    w.audienceOk = () => false;
    expect(w.wakes.takeMirrorNote("dm:owner")).toBeUndefined();
    w.audienceOk = () => true;
    w.mirror.clear();
    // No note: nothing is held in flight.
    expect(w.wakes.takeMirrorNote("dm:owner")).toBeUndefined();
    w.mirror.set("dm:owner", { text: "LATER", upTo: 9 });
    expect(w.wakes.takeMirrorNote("dm:owner")?.upTo).toBe(9);
  });
});

describe("SubsessionWakes: a session whose context is full (ContextBlock)", () => {
  it("runs no turn and arms no retry while it is blocked; the note stays unread", async () => {
    const w = world();
    w.notes.set("dm:owner", 1);
    w.unseenOwnerWords.add("dm:owner");
    w.contextBlocked.add("dm:owner");
    w.wakes.message("dm:owner");
    w.wakes.mirror("dm:owner");
    w.wakes.message("dm:owner");
    await w.drain();
    expect(w.turns).toEqual([]);
    expect(w.timers).toEqual([]);
    expect(w.notes.get("dm:owner")).toBe(1);
  });

  it("wakes once for what it skipped when the session takes turns again", async () => {
    const w = world();
    w.notes.set("dm:owner", 1);
    w.contextBlocked.add("dm:owner");
    w.wakes.message("dm:owner");
    await w.drain();
    expect(w.turns).toEqual([]);

    w.contextBlocked.delete("dm:owner");
    w.wakes.reopened("dm:owner");
    await w.drain();
    expect(messageTurns(w, "dm:owner")).toHaveLength(1);
    expect(w.notes.has("dm:owner")).toBe(false);
    expect(pendingTimers(w)).toEqual([]);
  });

  it("a reopened session with nothing unread gets no turn", async () => {
    const w = world();
    w.wakes.reopened("dm:owner");
    await w.drain();
    expect(w.turns).toEqual([]);
  });

  it("drops a backoff already running when the session becomes blocked, instead of retrying into it", async () => {
    const w = world({ outcomes: ["unread"] });
    w.notes.set("dm:owner", 1);
    w.wakes.message("dm:owner");
    for (let i = 0; i < 50; i++) await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    expect(pendingTimers(w)).toHaveLength(1);
    w.contextBlocked.add("dm:owner");
    await w.drain();
    expect(messageTurns(w, "dm:owner")).toHaveLength(1);
    expect(pendingTimers(w)).toEqual([]);
  });
});
