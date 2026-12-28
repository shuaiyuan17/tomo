import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../src/logger.js", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import type { Channel } from "../src/channels/types.js";
import { rawSessionKey } from "../src/sessions/keys.js";
import { closeSharedTomoDbs, relaxDurabilityForTests, sharedTomoDb } from "../src/db/index.js";
import { setMeta } from "../src/db/legacy.js";
import type { TurnOutcome } from "../src/agent/turn-outcome.js";
import { GUESS_DELAYS_MS, RESET_MARGIN_MS, TRANSIENT_WAKE_DELAY_MS, type UsageLimitHit } from "../src/agent/usage-limit-reset.js";
import {
  UsageLimitWakeStore,
  UsageLimitWakes,
  usageLimitWakePrompt,
  type UsageLimitWakesDeps,
} from "../src/agent/usage-limit-wakes.js";

relaxDurabilityForTests();

const GROUP_A = "imessage:iMessage;+;group-a";
const GROUP_B = "imessage:iMessage;+;group-b";
const GROUP_C = "telegram:-100777";
/** 2026-12-25 19:02 PST. */
const T0 = Date.parse("2026-12-26T03:02:00Z");
const RESET_1 = Date.parse("2026-12-26T06:30:00Z");
const RESET_2 = Date.parse("2026-12-26T11:30:00Z");
const LIMIT_1 = "You've hit your 5-hour limit · resets 10:30pm (America/Los_Angeles)";
const LIMIT_2 = "You've hit your 5-hour limit · resets 3:30am (America/Los_Angeles)";
const MINUTE = 60_000;

type WakeRun = { key: string; prompt: string; chatId: string; channel: string; at: number };

interface World {
  wakes: UsageLimitWakes;
  store: UsageLimitWakeStore;
  runs: WakeRun[];
  /** What the next wake turns do: true ran, false did not, "cut" a stop cut it short, a hit: failed on the limit. */
  outcomes: Array<boolean | "cut" | UsageLimitHit>;
  /** Runs while a wake waits on its session's queue. */
  whileQueued: { run?: () => void };
  state: { stopping: boolean; paused: Set<string>; unknownPause: Set<string>; allowed: boolean; summoned: Set<string>; reachable: boolean; saveFails: boolean; contextFull: Set<string> };
}

const ended = (end: TurnOutcome["end"], facts: Partial<TurnOutcome> = {}): TurnOutcome => ({ end, empty: false, stopped: false, cutShort: false, ...facts });

let dir: string;
let dbPath: string;

function world(): World {
  const store = new UsageLimitWakeStore(dbPath);
  const state: World["state"] = { stopping: false, paused: new Set(), unknownPause: new Set(), allowed: true, summoned: new Set(), reachable: true, saveFails: false, contextFull: new Set() };
  const runs: WakeRun[] = [];
  const outcomes: World["outcomes"] = [];
  const whileQueued: World["whileQueued"] = {};
  const channel = (name: string) => ({ name, reachable: () => state.reachable }) as unknown as Channel;
  const deps: UsageLimitWakesDeps = {
    store: {
      load: () => store.load(),
      save: (key, mark) => !state.saveFails && store.save(key, mark),
      delete: (key) => store.delete(key),
    },
    router: { isAllowed: () => state.allowed },
    pauses: { state: (key) => (state.paused.has(key) ? "paused" : state.unknownPause.has(key) ? "unknown" : "clear") },
    getChannel: (name) => (name === "imessage" || name === "telegram" ? channel(name) : undefined),
    summonedDmKeyForGroupSession: (key) => (state.summoned.has(key) ? "dm:owner" : undefined),
    enqueueForSession: async (_key, task) => { whileQueued.run?.(); await task(); },
    runWakeTurn: async (key, prompt, target, onUsageLimit) => {
      runs.push({ key, prompt, chatId: target.chatId, channel: target.channel.name, at: Date.now() });
      const outcome = outcomes.shift() ?? true;
      if (outcome === "cut") return ended("silent", { cutShort: true });
      if (typeof outcome === "boolean") return ended(outcome ? "delivered" : "failed");
      onUsageLimit(outcome);
      return ended("failed");
    },
    contextBlocked: (key) => state.contextFull.has(key),
    isStopping: () => state.stopping,
  };
  return { wakes: new UsageLimitWakes(deps), store, runs, outcomes, whileQueued, state };
}

const from = (key: string, addressed = true) => ({ target: { channelName: key.slice(0, key.indexOf(":")), chatId: key.slice(key.indexOf(":") + 1) }, addressed });
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "limit-wakes-"));
  dbPath = join(dir, "tomo.db");
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});

afterEach(() => {
  vi.useRealTimers();
  closeSharedTomoDbs();
  rmSync(dir, { recursive: true, force: true });
});

describe("UsageLimitWakes: arming", () => {
  it("a group turn that fails on a usage limit gets one wake, a minute after the reset the SDK named", async () => {
    const w = world();
    w.wakes.missed(GROUP_A, { detail: LIMIT_1, resetsAt: RESET_1, window: "five_hour" }, from(GROUP_A, true));
    expect(w.store.load().get(GROUP_A)).toMatchObject({ dueAt: RESET_1 + RESET_MARGIN_MS, resetsAt: RESET_1, window: "five_hour", addressed: true, firstMissedAt: T0 });

    await advance(RESET_1 + RESET_MARGIN_MS - T0 - 1);
    expect(w.runs).toEqual([]);
    await advance(1);
    expect(w.runs).toHaveLength(1);
    expect(w.runs[0]).toMatchObject({ key: GROUP_A, channel: "imessage", chatId: "iMessage;+;group-a" });
    // It ran: nothing is left to wake, now or later.
    expect(w.store.load().size).toBe(0);
    await advance(24 * 60 * MINUTE);
    expect(w.runs).toHaveLength(1);
  });

  it("reads the reset time from the error line when the SDK named none", async () => {
    const w = world();
    w.wakes.missed(GROUP_A, { detail: LIMIT_1 }, from(GROUP_A));
    expect(w.store.load().get(GROUP_A)).toMatchObject({ dueAt: RESET_1 + RESET_MARGIN_MS, resetsAt: RESET_1 });
  });

  it("thirteen failures in one episode arm one wake, and it runs once", async () => {
    const w = world();
    for (let i = 0; i < 13; i++) {
      w.wakes.missed(GROUP_A, { detail: LIMIT_1 }, from(GROUP_A, i === 0));
      await advance(15_000);
    }
    const mark = w.store.load().get(GROUP_A)!;
    expect(mark).toMatchObject({ firstMissedAt: T0, lastMissedAt: T0 + 12 * 15_000, addressed: true, dueAt: RESET_1 + RESET_MARGIN_MS });
    expect(vi.getTimerCount()).toBe(1);

    await advance(4 * 60 * MINUTE);
    expect(w.runs).toHaveLength(1);
  });

  it("the owner's session, a task and a space are never armed", () => {
    const w = world();
    for (const key of ["dm:owner", "task:abc", "space:xyz"]) w.wakes.missed(key, { detail: LIMIT_1 }, from(GROUP_A));
    expect(w.store.load().size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a legacy DM key, live while the owner's adoption of it is deferred, is never armed either, as dm: is not", () => {
    const w = world();
    const legacy = rawSessionKey("telegram", "12345");
    w.wakes.missed(legacy, { detail: LIMIT_1 }, from(legacy));
    expect(w.store.load().size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("with no reset time anywhere, waits at a guess, longer each time, and then stops", async () => {
    const w = world();
    const blind: UsageLimitHit = { detail: "API Error: 429 rate limited" };
    w.outcomes.push(blind, blind, blind, blind);
    w.wakes.missed(GROUP_A, blind, from(GROUP_A));
    // A second failure while one is armed does not push it out.
    await advance(5 * MINUTE);
    w.wakes.missed(GROUP_A, blind, from(GROUP_A));
    expect(w.store.load().get(GROUP_A)).toMatchObject({ dueAt: T0 + GUESS_DELAYS_MS[0]! });

    await advance(10 * 24 * 60 * MINUTE);
    expect(w.runs).toHaveLength(GUESS_DELAYS_MS.length);
    const gaps = w.runs.map((run, i) => run.at - (i === 0 ? T0 : w.runs[i - 1]!.at));
    expect(gaps).toEqual([...GUESS_DELAYS_MS]);
    expect(w.store.load().get(GROUP_A)?.dueAt).toBeUndefined();
  });
});

describe("UsageLimitWakes: the wake hits the limit again", () => {
  it("is armed again for the new reset time, and runs once more then", async () => {
    const w = world();
    w.wakes.missed(GROUP_A, { detail: LIMIT_1, resetsAt: RESET_1 }, from(GROUP_A));
    w.outcomes.push({ detail: LIMIT_2, resetsAt: RESET_2 });

    await advance(RESET_1 + RESET_MARGIN_MS - T0);
    expect(w.runs).toHaveLength(1);
    expect(w.store.load().get(GROUP_A)).toMatchObject({ triedResetsAt: RESET_1, resetsAt: RESET_2, dueAt: RESET_2 + RESET_MARGIN_MS, firstMissedAt: T0, lastMissedAt: T0 });

    await advance(RESET_2 - RESET_1 - 1);
    expect(w.runs).toHaveLength(1);
    await advance(1);
    expect(w.runs).toHaveLength(2);
    // The second wake says how long ago the messages came, not when the first wake failed.
    expect(w.runs[1]!.prompt).toContain("about 8 hours ago");
    expect(w.store.load().size).toBe(0);
  });

  it("is never run twice for one reset time: the same reset named again arms nothing", async () => {
    const w = world();
    w.wakes.missed(GROUP_A, { detail: LIMIT_1 }, from(GROUP_A));
    // The wake at 10:31pm is told "resets 10:30pm" still, by the SDK and by the line.
    w.outcomes.push({ detail: LIMIT_1, resetsAt: RESET_1 + 5_000 });

    await advance(RESET_1 + RESET_MARGIN_MS - T0);
    expect(w.runs).toHaveLength(1);
    expect(w.store.load().get(GROUP_A)).toMatchObject({ triedResetsAt: RESET_1 });
    expect(w.store.load().get(GROUP_A)?.dueAt).toBeUndefined();

    // Messages that fail after it, naming the same reset, arm nothing either.
    w.wakes.missed(GROUP_A, { detail: LIMIT_1 }, from(GROUP_A));
    w.wakes.missed(GROUP_A, { detail: LIMIT_1, resetsAt: RESET_1 }, from(GROUP_A));
    await advance(48 * 60 * MINUTE);
    expect(w.runs).toHaveLength(1);
  });

  it("a message that names a later reset after that arms the wake for it, once", async () => {
    const w = world();
    w.wakes.missed(GROUP_A, { detail: LIMIT_1 }, from(GROUP_A));
    w.outcomes.push({ detail: LIMIT_1, resetsAt: RESET_1 }, { detail: LIMIT_2, resetsAt: RESET_2 });
    await advance(RESET_1 + RESET_MARGIN_MS - T0);
    expect(w.runs).toHaveLength(1);

    await advance(40 * MINUTE);
    w.wakes.missed(GROUP_A, { detail: LIMIT_2, resetsAt: RESET_2 }, from(GROUP_A));
    await advance(RESET_2 - RESET_1);
    expect(w.runs).toHaveLength(2);
    // That one failed on the limit with the same reset: no third.
    await advance(48 * 60 * MINUTE);
    expect(w.runs).toHaveLength(2);
  });

  it("a wake that fails some other way is not tried again", async () => {
    const w = world();
    w.wakes.missed(GROUP_A, { detail: LIMIT_1 }, from(GROUP_A));
    w.outcomes.push(false);
    await advance(48 * 60 * MINUTE);
    expect(w.runs).toHaveLength(1);
  });
});

describe("UsageLimitWakes: after transient API trouble (a short rate limit, an overload, a server error)", () => {
  const BUSY: UsageLimitHit = { detail: "API Error: 529 Overloaded.", transient: true };

  it("arms one wake at a short fixed delay, says so to the caller, and its prompt names API trouble, not a limit", async () => {
    const w = world();
    expect(w.wakes.missed(GROUP_A, BUSY, from(GROUP_A))).toBe(true);
    expect(w.store.load().get(GROUP_A)).toMatchObject({ dueAt: T0 + TRANSIENT_WAKE_DELAY_MS, transient: true, guesses: 0 });
    // Chatter nobody addressed to Tomo owes nothing.
    expect(w.wakes.missed(GROUP_B, BUSY, from(GROUP_B, false))).toBe(false);

    await advance(TRANSIENT_WAKE_DELAY_MS - 1);
    expect(w.runs).toEqual([]);
    await advance(1);
    expect(w.runs).toHaveLength(1);
    expect(w.runs[0]!.prompt).toContain("busy or limiting requests");
    expect(w.runs[0]!.prompt).not.toContain("usage limit");
    expect(w.store.load().size).toBe(0);
  });

  it("a wake that fails on transient trouble again arms nothing: no loop", async () => {
    const w = world();
    w.wakes.missed(GROUP_A, BUSY, from(GROUP_A));
    w.outcomes.push(BUSY);
    await advance(TRANSIENT_WAKE_DELAY_MS);
    expect(w.runs).toHaveLength(1);
    await advance(48 * 60 * MINUTE);
    expect(w.runs).toHaveLength(1);
    // Spent without using a guess, which a usage limit with no reset time still has whole.
    expect(w.store.load().get(GROUP_A)).toMatchObject({ guesses: 0 });
    expect(w.store.load().get(GROUP_A)?.dueAt).toBeUndefined();
  });

  it("a limit's wake already armed is kept; a limit after transient trouble takes the wake over", async () => {
    const w = world();
    w.wakes.missed(GROUP_A, { detail: LIMIT_1, resetsAt: RESET_1 }, from(GROUP_A));
    expect(w.wakes.missed(GROUP_A, BUSY, from(GROUP_A))).toBe(true);
    expect(w.store.load().get(GROUP_A)).toMatchObject({ dueAt: RESET_1 + RESET_MARGIN_MS, resetsAt: RESET_1 });
    expect(w.store.load().get(GROUP_A)?.transient).toBeUndefined();

    w.wakes.missed(GROUP_B, BUSY, from(GROUP_B));
    w.wakes.missed(GROUP_B, { detail: LIMIT_1, resetsAt: RESET_1 }, from(GROUP_B));
    expect(w.store.load().get(GROUP_B)).toMatchObject({ dueAt: RESET_1 + RESET_MARGIN_MS });
    expect(w.store.load().get(GROUP_B)?.transient).toBeUndefined();
  });
});

describe("UsageLimitWakes: which groups, in what order", () => {
  it("wakes the longest silent first", async () => {
    const w = world();
    w.wakes.missed(GROUP_B, { detail: LIMIT_1 }, from(GROUP_B));
    await advance(MINUTE);
    w.wakes.missed(GROUP_C, { detail: LIMIT_1 }, from(GROUP_C));
    await advance(MINUTE);
    w.wakes.missed(GROUP_A, { detail: LIMIT_1 }, from(GROUP_A));

    await advance(4 * 60 * MINUTE);
    expect(w.runs.map((r) => r.key)).toEqual([GROUP_B, GROUP_C, GROUP_A]);
  });

  it("a group nobody addressed Tomo in is not armed, and not woken", async () => {
    const w = world();
    for (let i = 0; i < 5; i++) w.wakes.missed(GROUP_A, { detail: LIMIT_1, resetsAt: RESET_1 }, from(GROUP_A, false));
    expect(w.store.load().size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    await advance(24 * 60 * MINUTE);
    expect(w.runs).toEqual([]);
  });

  it("once someone addresses Tomo in the episode, the group is woken, and chatter after it does not undo that", async () => {
    const w = world();
    w.wakes.missed(GROUP_A, { detail: LIMIT_1 }, from(GROUP_A, false));
    await advance(MINUTE);
    w.wakes.missed(GROUP_A, { detail: LIMIT_1 }, from(GROUP_A, true));
    await advance(MINUTE);
    w.wakes.missed(GROUP_A, { detail: LIMIT_1 }, from(GROUP_A, false));
    expect(w.store.load().get(GROUP_A)).toMatchObject({ addressed: true, firstMissedAt: T0 + MINUTE, lastMissedAt: T0 + 2 * MINUTE });
    await advance(4 * 60 * MINUTE);
    expect(w.runs).toHaveLength(1);
  });

  it("a mark left for a group nobody addressed is dropped, not run", async () => {
    const w = world();
    w.store.save(GROUP_A, { target: from(GROUP_A).target, addressed: false, firstMissedAt: T0, lastMissedAt: T0, guesses: 0, dueAt: T0 + MINUTE, resetsAt: T0 });
    w.wakes.start();
    await advance(10 * MINUTE);
    expect(w.runs).toEqual([]);
    expect(w.store.load().size).toBe(0);
  });

  it.each(["five_hour", "seven_day"])("when a wake hits the account-wide %s limit again, the others wait for that reset without being run", async (window) => {
    const w = world();
    w.wakes.missed(GROUP_C, { detail: LIMIT_1 }, from(GROUP_C));
    w.wakes.missed(GROUP_A, { detail: LIMIT_1 }, from(GROUP_A));
    w.wakes.missed(GROUP_B, { detail: LIMIT_1 }, from(GROUP_B));
    w.outcomes.push({ detail: LIMIT_2, resetsAt: RESET_2, window });

    await advance(RESET_1 + RESET_MARGIN_MS - T0);
    expect(w.runs.map((r) => r.key)).toEqual([GROUP_C]);
    const marks = w.store.load();
    expect(marks.get(GROUP_C)).toMatchObject({ window, resetsAt: RESET_2, triedResetsAt: RESET_1 });
    expect(marks.get(GROUP_A)).toMatchObject({ dueAt: RESET_2 + RESET_MARGIN_MS, resetsAt: RESET_2, window });
    expect(marks.get(GROUP_A)?.triedResetsAt).toBeUndefined();
    expect(marks.get(GROUP_B)).toMatchObject({ dueAt: RESET_2 + RESET_MARGIN_MS });

    await advance(RESET_2 - RESET_1);
    expect(w.runs.map((r) => r.key)).toEqual([GROUP_C, GROUP_C, GROUP_A, GROUP_B]);
  });

  it.each<[string, UsageLimitHit]>([
    ["a per-model weekly limit", { detail: "You've hit your weekly limit · resets Jan 2, 6am (America/Los_Angeles)", resetsAt: RESET_2 + 5 * 24 * 60 * MINUTE, window: "seven_day_opus" }],
    ["another per-model window", { detail: LIMIT_2, resetsAt: RESET_2, window: "seven_day_sonnet" }],
    ["a window this does not know", { detail: LIMIT_2, resetsAt: RESET_2, window: "some_new_window" }],
    ["a limit whose window the SDK did not name", { detail: LIMIT_2 }],
    ["a limit with no reset time at all", { detail: "API Error: 429 rate limited" }],
  ])("group A hitting %s does not delay group B", async (_name, hit) => {
    const w = world();
    w.wakes.missed(GROUP_A, { detail: LIMIT_1 }, from(GROUP_A));
    await advance(MINUTE);
    w.wakes.missed(GROUP_B, { detail: LIMIT_1 }, from(GROUP_B));
    w.outcomes.push(hit, true);

    await advance(RESET_1 + RESET_MARGIN_MS - Date.now());
    // A's wake failed on its own limit; B's ran in the same pass, at the first reset.
    expect(w.runs.map((r) => r.key)).toEqual([GROUP_A, GROUP_B]);
    expect(w.runs[1]!.at).toBe(RESET_1 + RESET_MARGIN_MS);
    const marks = w.store.load();
    expect(marks.has(GROUP_B)).toBe(false);
    // Only A waits, for its own reset (or its own guess).
    expect(marks.get(GROUP_A)?.dueAt).toBeGreaterThan(RESET_1 + RESET_MARGIN_MS);
    if (hit.window) expect(marks.get(GROUP_A)).toMatchObject({ window: hit.window, resetsAt: hit.resetsAt });
    else expect(marks.get(GROUP_A)?.window).toBeUndefined();
  });

  it("the window is the SDK's only: a reset time read from the error line carries none, and so moves nobody else", () => {
    const w = world();
    w.wakes.missed(GROUP_A, { detail: LIMIT_1, resetsAt: RESET_1, window: "five_hour" }, from(GROUP_A));
    expect(w.store.load().get(GROUP_A)).toMatchObject({ window: "five_hour" });
    // A later failure with no event: the line's time replaces the event's, and the window goes with it.
    w.wakes.missed(GROUP_A, { detail: LIMIT_2 }, from(GROUP_A));
    expect(w.store.load().get(GROUP_A)).toMatchObject({ resetsAt: RESET_2 });
    expect(w.store.load().get(GROUP_A)?.window).toBeUndefined();
  });

  it.each<[string, (w: World) => void]>([
    ["paused", (w) => w.state.paused.add(GROUP_A)],
    ["no longer allowlisted", (w) => { w.state.allowed = false; }],
    ["summoned into the owner's session", (w) => w.state.summoned.add(GROUP_A)],
  ])("a group that is %s by then is not woken, and its mark is dropped", async (_name, change) => {
    const w = world();
    w.wakes.missed(GROUP_A, { detail: LIMIT_1 }, from(GROUP_A));
    change(w);
    await advance(4 * 60 * MINUTE);
    expect(w.runs).toEqual([]);
    expect(w.store.load().size).toBe(0);
  });

  it.each<[string, (w: World) => void]>([
    ["paused", (w) => w.state.paused.add(GROUP_A)],
    ["taken off the allowlist", (w) => { w.state.allowed = false; }],
    ["summoned into the owner's session", (w) => w.state.summoned.add(GROUP_A)],
    ["settled", (w) => w.wakes.settled(GROUP_A)],
  ])("a group %s while its wake waits in the queue is not woken, and nothing is left owed", async (_name, change) => {
    const w = world();
    w.wakes.missed(GROUP_A, { detail: LIMIT_1 }, from(GROUP_A));
    w.whileQueued.run = () => change(w);
    await advance(4 * 60 * MINUTE);
    expect(w.runs).toEqual([]);
    expect(w.store.load().size).toBe(0);
  });

  it("a turn that hits a later limit while the wake waits in the queue moves the wake to that reset", async () => {
    const w = world();
    w.wakes.missed(GROUP_A, { detail: LIMIT_1 }, from(GROUP_A));
    w.whileQueued.run = () => { w.whileQueued.run = undefined; w.wakes.missed(GROUP_A, { detail: LIMIT_2, resetsAt: RESET_2 }, from(GROUP_A)); };
    await advance(RESET_1 + RESET_MARGIN_MS - T0);
    expect(w.runs).toEqual([]);
    await advance(RESET_2 - RESET_1);
    expect(w.runs).toHaveLength(1);
  });

  it("a session settled since the limit is not woken", async () => {
    const w = world();
    w.wakes.missed(GROUP_A, { detail: LIMIT_1 }, from(GROUP_A));
    await advance(RESET_1 - T0 + 10_000);
    // Someone wrote just after the reset, and that turn read everything.
    w.wakes.settled(GROUP_A);
    expect(w.store.load().size).toBe(0);
    await advance(60 * MINUTE);
    expect(w.runs).toEqual([]);
  });

  it("a channel still reconnecting holds the wake without using it up", async () => {
    const w = world();
    w.wakes.missed(GROUP_A, { detail: LIMIT_1 }, from(GROUP_A));
    w.state.reachable = false;
    await advance(RESET_1 + RESET_MARGIN_MS - T0);
    expect(w.runs).toEqual([]);
    expect(w.store.load().get(GROUP_A)?.triedResetsAt).toBeUndefined();
    w.state.reachable = true;
    await advance(6 * MINUTE);
    expect(w.runs).toHaveLength(1);
  });
});

describe("UsageLimitWakes: across a restart", () => {
  it("a wake armed before a restart runs at its time after it", async () => {
    const before = world();
    before.wakes.missed(GROUP_A, { detail: LIMIT_1 }, from(GROUP_A, true));
    before.wakes.stop();
    await advance(30 * MINUTE);

    const after = world();
    after.wakes.start();
    await advance(RESET_1 + RESET_MARGIN_MS - Date.now() - 1);
    expect(after.runs).toEqual([]);
    await advance(1);
    expect(after.runs).toHaveLength(1);
    expect(before.runs).toEqual([]);
  });

  it("a group whose pause is unknown (pauses.json unreadable) is not woken this run, and its mark is kept for a start that can read the file", async () => {
    const before = world();
    before.wakes.missed(GROUP_A, { detail: LIMIT_1 }, from(GROUP_A, true));
    before.wakes.stop();
    await advance(6 * 60 * MINUTE);

    const unreadable = world();
    unreadable.state.unknownPause.add(GROUP_A);
    unreadable.wakes.start();
    await advance(60 * MINUTE);
    expect(unreadable.runs).toEqual([]);
    // Not retried this run: the mark left the schedule, and stays on disk unspent.
    expect(unreadable.store.load().get(GROUP_A)?.dueAt).toBeDefined();
    unreadable.wakes.stop();

    const readable = world();
    readable.wakes.start();
    await advance(MINUTE);
    expect(readable.runs).toHaveLength(1);
  });

  it("a wake whose time passed while Tomo was down runs shortly after the start, once", async () => {
    const before = world();
    before.wakes.missed(GROUP_A, { detail: LIMIT_1 }, from(GROUP_A));
    before.wakes.stop();
    await advance(6 * 60 * MINUTE);

    const after = world();
    after.wakes.start();
    expect(after.runs).toEqual([]);
    await advance(MINUTE);
    expect(after.runs).toHaveLength(1);
    expect(after.runs[0]!.prompt).toContain("about 6 hours ago");

    const again = world();
    again.wakes.start();
    await advance(24 * 60 * MINUTE);
    expect(again.runs).toEqual([]);
  });

  it("a restart does not let a reset already tried be tried again", async () => {
    const before = world();
    before.wakes.missed(GROUP_A, { detail: LIMIT_1 }, from(GROUP_A));
    before.outcomes.push({ detail: LIMIT_1, resetsAt: RESET_1 });
    await advance(RESET_1 + RESET_MARGIN_MS - T0);
    expect(before.runs).toHaveLength(1);
    before.wakes.stop();

    const after = world();
    after.wakes.start();
    after.wakes.missed(GROUP_A, { detail: LIMIT_1 }, from(GROUP_A));
    await advance(24 * 60 * MINUTE);
    expect(after.runs).toEqual([]);
  });

  it("a session settled before the marks are loaded is not woken either", async () => {
    const before = world();
    before.wakes.missed(GROUP_A, { detail: LIMIT_1 }, from(GROUP_A));
    before.wakes.stop();
    const after = world();
    after.wakes.settled(GROUP_A);
    after.wakes.start();
    await advance(24 * 60 * MINUTE);
    expect(after.runs).toEqual([]);
  });

  it.each(["cut", false] as const)("a wake a clean stop cut short is kept for the next start; one that took Tomo down is not (turn ends: %s)", async (end) => {
    const cut = world();
    cut.wakes.missed(GROUP_A, { detail: LIMIT_1 }, from(GROUP_A));
    cut.outcomes.push(end);
    // The stop begins while the wake turn is running.
    const deps = (cut.wakes as unknown as { deps: UsageLimitWakesDeps }).deps;
    const run = deps.runWakeTurn;
    deps.runWakeTurn = async (...args) => { cut.state.stopping = true; return run(...args); };
    await advance(RESET_1 + RESET_MARGIN_MS - T0);
    expect(cut.runs).toHaveLength(1);
    // Due again at once, but not looked at while the stop is under way.
    expect(vi.getTimerCount()).toBe(0);
    cut.wakes.stop();
    expect(cut.store.load().get(GROUP_A)).toMatchObject({ dueAt: RESET_1 + RESET_MARGIN_MS, resetsAt: RESET_1 });
    expect(cut.store.load().get(GROUP_A)?.triedResetsAt).toBeUndefined();

    const next = world();
    next.wakes.start();
    await advance(MINUTE);
    expect(next.runs).toHaveLength(1);

    // A kill mid-wake: the mark on disk is the spent one, written before the turn.
    const killed = world();
    killed.wakes.missed(GROUP_B, { detail: LIMIT_2 }, from(GROUP_B));
    const killedDeps = (killed.wakes as unknown as { deps: UsageLimitWakesDeps }).deps;
    let onDisk: unknown;
    killedDeps.runWakeTurn = async () => { onDisk = killed.store.load().get(GROUP_B); return new Promise<TurnOutcome>(() => {}); };
    await advance(RESET_2 + RESET_MARGIN_MS - Date.now());
    expect(onDisk).toMatchObject({ triedResetsAt: RESET_2 });
    expect((onDisk as { dueAt?: number }).dueAt).toBeUndefined();
  });

  it("a wake cut short is run once more, told so, and never a third time", async () => {
    const first = world();
    first.wakes.missed(GROUP_A, { detail: LIMIT_1 }, from(GROUP_A));
    const prompts: string[] = [];
    let w = first;
    for (let start = 0; start < 4; start++) {
      if (start > 0) { w = world(); w.wakes.start(); }
      w.outcomes.push("cut");
      await advance(4 * 60 * MINUTE);
      prompts.push(...w.runs.map((r) => r.prompt));
      w.wakes.stop();
    }
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).not.toContain("a restart cut that turn short");
    expect(prompts[1]).toContain("a restart cut that turn short");

    // A message missed later is owed a wake of its own, which nothing has cut short yet.
    const later = world();
    later.wakes.start();
    later.wakes.missed(GROUP_A, { detail: LIMIT_1, resetsAt: Date.now() + 60 * MINUTE }, from(GROUP_A));
    expect(later.store.load().get(GROUP_A)?.cutOnce).toBeUndefined();
    await advance(2 * 60 * MINUTE);
    expect(later.runs).toHaveLength(1);
    expect(later.runs[0]!.prompt).not.toContain("a restart cut that turn short");
  });

  it("a wake cut short before the stop is known here is not run again in this process", async () => {
    const w = world();
    w.wakes.missed(GROUP_A, { detail: LIMIT_1 }, from(GROUP_A));
    w.outcomes.push("cut");
    await advance(24 * 60 * MINUTE);
    expect(w.state.stopping).toBe(false);
    expect(w.runs).toHaveLength(1);
    expect(w.store.load().get(GROUP_A)?.dueAt).toBe(RESET_1 + RESET_MARGIN_MS);
  });

  it("a mark that cannot be written spent is not run; it is looked at again later, by timer", async () => {
    const w = world();
    w.wakes.missed(GROUP_A, { detail: LIMIT_1 }, from(GROUP_A));
    w.state.saveFails = true;
    await advance(RESET_1 + RESET_MARGIN_MS - T0);
    expect(w.runs).toEqual([]);
    await advance(MINUTE);
    expect(w.runs).toEqual([]);
    w.state.saveFails = false;
    await advance(5 * MINUTE);
    expect(w.runs).toHaveLength(1);
  });

  it("a mark that does not parse is left as it is and read as none", () => {
    const db = sharedTomoDb(dbPath);
    db.transaction(() => setMeta(db, `limit_wake:${GROUP_A}`, "{not json"));
    const w = world();
    w.wakes.start();
    expect(w.store.load().size).toBe(0);
    expect(db.get<{ value: string }>("SELECT value FROM meta WHERE key = ?", `limit_wake:${GROUP_A}`)?.value).toBe("{not json");
  });

  it("a spent mark long past its episode is cleared at a start", async () => {
    const w = world();
    w.wakes.missed(GROUP_A, { detail: LIMIT_1 }, from(GROUP_A));
    w.outcomes.push(false);
    await advance(4 * 60 * MINUTE);
    expect(w.store.load().has(GROUP_A)).toBe(true);
    w.wakes.stop();
    await advance(9 * 24 * 60 * MINUTE);
    const later = world();
    later.wakes.start();
    expect(later.store.load().size).toBe(0);
  });
});

describe("usageLimitWakePrompt", () => {
  it("says the limit has reset, how old the messages are, where they are, and that NO_REPLY is fine", () => {
    const prompt = usageLimitWakePrompt({ firstMissedAt: T0, lastMissedAt: T0 + 3 * MINUTE }, RESET_1 + RESET_MARGIN_MS);
    expect(prompt).toContain('<tomo-event type="inbox" name="limit-wake"');
    expect(prompt).toContain("has reset");
    expect(prompt).toContain("about 3 hours ago");
    expect(usageLimitWakePrompt({ firstMissedAt: T0, lastMissedAt: T0 + 150 * MINUTE }, T0 + 300 * MINUTE)).toContain("between about 5 hours and 3 hours ago");
    expect(prompt).toContain("already in your conversation above");
    expect(prompt).toContain("not repeated here");
    expect(prompt).toContain("NO_REPLY");
    // No message text rides in it: only the two times.
    expect(usageLimitWakePrompt({ firstMissedAt: T0, lastMissedAt: T0 }, T0 + 20 * MINUTE)).toContain("about 20 minutes ago");
  });
});

describe("UsageLimitWakes: a session whose context is full (agent/context-block.ts)", () => {
  it("the wake stays owed, unspent, with no turn and no timer, and runs once the session takes turns again", async () => {
    const w = world();
    let queued = 0;
    w.whileQueued.run = () => { queued++; };
    w.state.contextFull.add(GROUP_A);
    w.wakes.missed(GROUP_A, { detail: LIMIT_1, resetsAt: RESET_1, window: "five_hour" }, from(GROUP_A, true));
    await advance(RESET_1 + RESET_MARGIN_MS - T0);
    expect(w.runs).toEqual([]);
    // Not taken at all, so not spent on disk even for a moment: a crash now still leaves it owed.
    expect(queued).toBe(0);
    const owed = w.store.load().get(GROUP_A)!;
    expect(owed).toMatchObject({ dueAt: RESET_1 + RESET_MARGIN_MS, resetsAt: RESET_1 });
    expect(owed.triedResetsAt).toBeUndefined();
    // Nothing looks at it again by itself: no retry loop while the session is full.
    expect(vi.getTimerCount()).toBe(0);
    await advance(24 * 60 * MINUTE);
    expect(w.runs).toEqual([]);

    w.state.contextFull.delete(GROUP_A);
    w.wakes.reopened(GROUP_A);
    await advance(0);
    expect(w.runs).toHaveLength(1);
    expect(w.store.load().size).toBe(0);
  });

  it("the context fills while the wake waits in the session's queue: it is given back unspent", async () => {
    const w = world();
    w.whileQueued.run = () => { w.state.contextFull.add(GROUP_A); };
    w.wakes.missed(GROUP_A, { detail: LIMIT_1, resetsAt: RESET_1, window: "five_hour" }, from(GROUP_A, true));
    await advance(RESET_1 + RESET_MARGIN_MS - T0);
    expect(w.runs).toEqual([]);
    const owed = w.store.load().get(GROUP_A)!;
    expect(owed).toMatchObject({ dueAt: RESET_1 + RESET_MARGIN_MS, resetsAt: RESET_1 });
    expect(owed.triedResetsAt).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);

    w.whileQueued.run = undefined;
    w.state.contextFull.delete(GROUP_A);
    w.wakes.reopened(GROUP_A);
    await advance(0);
    expect(w.runs).toHaveLength(1);
    expect(w.store.load().size).toBe(0);
  });

  it("another group's wake is not held by it, and a session that was never held is not woken early by a reopening", async () => {
    const w = world();
    w.state.contextFull.add(GROUP_A);
    w.wakes.missed(GROUP_A, { detail: LIMIT_1, resetsAt: RESET_1, window: "five_hour" }, from(GROUP_A, true));
    w.wakes.missed(GROUP_B, { detail: LIMIT_2, resetsAt: RESET_2, window: "seven_day_opus" }, from(GROUP_B, true));
    await advance(RESET_1 + RESET_MARGIN_MS - T0);
    expect(w.runs).toEqual([]);
    w.wakes.reopened(GROUP_B);
    await advance(0);
    expect(w.runs).toEqual([]);
    await advance(RESET_2 - RESET_1);
    expect(w.runs.map((r) => r.key)).toEqual([GROUP_B]);
  });
});
