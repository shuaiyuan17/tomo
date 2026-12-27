import { describe, expect, it, vi } from "vitest";

vi.mock("../src/logger.js", () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const { log } = await import("../src/logger.js");
const {
  ContextBlock, CONTEXT_BLOCK_GROUP_TURN_GAP_MS, CONTEXT_BLOCK_MAX_HELD, CONTEXT_BLOCK_MAX_SILENT_PROBES, CONTEXT_BLOCK_PROBE_GAP_MS, CONTEXT_BLOCK_RETRY_BASE_MS, CONTEXT_BLOCK_RETRY_CAP_MS,
} = await import("../src/agent/context-block.js");
import type { ContextBlockDeps } from "../src/agent/context-block.js";
import type { TurnEnd } from "../src/agent/deferred-group-turns.js";

type Timer = { fn: () => void; at: number; cleared: boolean; fired: boolean };

/** A gate over a serial queue per key, a clock the test moves, and timers it fires by moving it. */
function world(over: Partial<ContextBlockDeps> = {}) {
  let now = 1_000_000;
  const timers: Timer[] = [];
  const queues = new Map<string, Promise<unknown>>();
  const retryCompaction = vi.fn<ContextBlockDeps["retryCompaction"]>(() => "started");
  const gate = new ContextBlock({
    enqueue: (key, task) => {
      const run = (queues.get(key) ?? Promise.resolve()).then(task);
      queues.set(key, run.catch(() => {}));
      return run;
    },
    retryCompaction,
    now: () => now,
    timers: {
      set: (fn, ms) => { const t: Timer = { fn, at: now + ms, cleared: false, fired: false }; timers.push(t); return t; },
      clear: (h) => { (h as Timer).cleared = true; },
    },
    ...over,
  });
  const settle = async () => { for (let i = 0; i < 100; i++) await Promise.resolve(); };
  return {
    gate, retryCompaction, timers,
    now: () => now,
    settle,
    /** Move the clock and fire what came due, oldest first. */
    advance: async (ms: number) => {
      now += ms;
      for (;;) {
        const due = timers.filter((t) => !t.cleared && !t.fired && t.at <= now).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        due.fired = true;
        due.fn();
        await settle();
      }
      await settle();
    },
  };
}

const KEY = "dm:owner";

/** An automated turn that records when it ran. */
function turn(ran: string[], name: string, result: TurnEnd = true) {
  return vi.fn(async (held: boolean) => { ran.push(held ? `${name}(held)` : name); return result; });
}

const deferredOf = (end: TurnEnd): Promise<boolean> => {
  if (typeof end === "boolean") throw new Error(`expected a held turn, got ${end}`);
  return end.deferred;
};

describe("ContextBlock: an open session", () => {
  it("runs an automated turn at once", async () => {
    const { gate } = world();
    const ran: string[] = [];
    expect(await gate.through(KEY, { kind: "heartbeat" }, turn(ran, "a"))).toBe(true);
    expect(ran).toEqual(["a"]);
    expect(gate.isBlocked(KEY)).toBe(false);
  });

  it("never blocks a sub-session or a space: their turns are not held here", () => {
    const { gate } = world();
    expect(gate.block("task:s1", "gave-up", 0)).toBe(false);
    expect(gate.block("space:abc", "gave-up", 0)).toBe(false);
    expect(gate.isBlocked("task:s1")).toBe(false);
    expect(gate.isBlocked("space:abc")).toBe(false);
  });
});

describe("ContextBlock: blocked", () => {
  it("starts one block per episode: the second give-up is not a new one", () => {
    const { gate, now } = world();
    expect(gate.block(KEY, "gave-up", now() + 60_000)).toBe(true);
    expect(gate.block(KEY, "gave-up", now() + 60_000)).toBe(false);
    expect(gate.block(KEY, "failed", now() + 60_000)).toBe(false);
    expect(gate.state(KEY)).toMatchObject({ phase: "blocked", reason: "gave-up" });
  });

  it("holds each automated turn without running it, and runs them in order once the session takes a turn again", async () => {
    const { gate, now, settle } = world();
    gate.block(KEY, "gave-up", now() + 3_600_000);
    const ran: string[] = [];
    const onHeld = vi.fn();
    const a = turn(ran, "cron"), b = turn(ran, "relay"), c = turn(ran, "notice");
    const ends = [
      await gate.through(KEY, { kind: 'scheduled job "x"', onHeld }, a),
      await gate.through(KEY, { kind: "task-relay: subsession-report" }, b),
      await gate.through(KEY, { kind: "system notice: credential" }, c),
    ];
    await settle();
    expect(ran).toEqual([]);
    expect(onHeld).toHaveBeenCalledOnce();
    expect(gate.state(KEY)?.held).toEqual(['scheduled job "x"', "task-relay: subsession-report", "system notice: credential"]);

    gate.open(KEY, "a turn reached the model");
    expect(await Promise.all(ends.map(deferredOf))).toEqual([true, true, true]);
    expect(ran).toEqual(["cron(held)", "relay(held)", "notice(held)"]);
    expect(gate.isBlocked(KEY)).toBe(false);
  });

  it("says in the log which kind of turn it held, once per kind", async () => {
    const { gate, now } = world();
    vi.mocked(log.info).mockClear();
    gate.block(KEY, "gave-up", now() + 3_600_000);
    await gate.through(KEY, { kind: 'scheduled job "morning"' }, async () => true);
    await gate.through(KEY, { kind: "task-relay: subsession-message" }, async () => true);
    await gate.through(KEY, { kind: "task-relay: subsession-message" }, async () => true);
    const held = vi.mocked(log.info).mock.calls.filter((c) => /held without a model call/.test(String(c[1])));
    expect(held.map((c) => (c[0] as { turn: string }).turn)).toEqual(['scheduled job "morning"', "task-relay: subsession-message"]);
    expect(held.every((c) => (c[0] as { sessionKey: string }).sessionKey === KEY)).toBe(true);
  });

  it("keeps one heartbeat, on the newest prompt, where the first one waited", async () => {
    const { gate, now } = world();
    gate.block(KEY, "gave-up", now() + 3_600_000);
    const ran: string[] = [];
    const first = await gate.through(KEY, { kind: "heartbeat", coalesce: "heartbeat" }, turn(ran, "beat-1"));
    await gate.through(KEY, { kind: 'scheduled job "x"' }, turn(ran, "cron"));
    const second = await gate.through(KEY, { kind: "heartbeat", coalesce: "heartbeat" }, turn(ran, "beat-2"));
    expect(gate.state(KEY)?.held).toEqual(["heartbeat", 'scheduled job "x"']);
    gate.open(KEY, "test");
    expect(await deferredOf(first)).toBe(true);
    expect(await deferredOf(second)).toBe(true);
    expect(ran).toEqual(["beat-2(held)", "cron(held)"]);
  });

  it("skips a turn whose producer asks again by itself, keeping nothing", async () => {
    const { gate, now } = world();
    gate.block(KEY, "gave-up", now() + 3_600_000);
    const run = vi.fn(async () => true);
    expect(await gate.through(KEY, { kind: "system notice: context-nudge", whenBlocked: "skip" }, run)).toBe(false);
    expect(run).not.toHaveBeenCalled();
    expect(gate.state(KEY)?.held).toEqual([]);
  });

  it("refuses, loudly, one turn more than it keeps", async () => {
    const { gate, now } = world();
    gate.block(KEY, "gave-up", now() + 3_600_000);
    for (let i = 0; i < CONTEXT_BLOCK_MAX_HELD; i++) await gate.through(KEY, { kind: "system notice: permission" }, async () => true);
    vi.mocked(log.error).mockClear();
    expect(await gate.through(KEY, { kind: "system notice: permission" }, async () => true)).toBe(false);
    expect(log.error).toHaveBeenCalledOnce();
  });

  it("holds the rest again when the session fills up while they run", async () => {
    const { gate, now, settle } = world();
    gate.block(KEY, "gave-up", now() + 3_600_000);
    const ran: string[] = [];
    const a = await gate.through(KEY, { kind: "a" }, async () => { ran.push("a"); gate.block(KEY, "gave-up", now() + 3_600_000); return false; });
    const b = await gate.through(KEY, { kind: "b" }, turn(ran, "b"));
    const c = await gate.through(KEY, { kind: "c" }, turn(ran, "c"));
    gate.open(KEY, "test");
    expect(await deferredOf(a)).toBe(false);
    await settle();
    expect(ran).toEqual(["a"]);
    expect(gate.state(KEY)?.held).toEqual(["b", "c"]);
    gate.open(KEY, "test");
    expect(await Promise.all([deferredOf(b), deferredOf(c)])).toEqual([true, true]);
    expect(ran).toEqual(["a", "b(held)", "c(held)"]);
  });

  it("answers what the turn itself deferred to", async () => {
    const { gate, now } = world();
    gate.block(KEY, "gave-up", now() + 3_600_000);
    const end = await gate.through(KEY, { kind: "a" }, async () => ({ deferred: Promise.resolve(false) }));
    gate.open(KEY, "test");
    expect(await deferredOf(end)).toBe(false);
  });

  it("at shutdown gives every held turn back unrun", async () => {
    const { gate, now } = world();
    gate.block(KEY, "gave-up", now() + 3_600_000);
    const run = vi.fn(async () => true);
    const onShutdown = vi.fn();
    const end = await gate.through(KEY, { kind: 'scheduled job "x"', onShutdown }, run);
    gate.stop();
    expect(await deferredOf(end)).toBe(false);
    expect(onShutdown).toHaveBeenCalledOnce();
    expect(run).not.toHaveBeenCalled();
    expect(gate.isBlocked(KEY)).toBe(false);
  });

  it("at shutdown returns what nothing on disk will run after the restart, with what it was", async () => {
    const { gate, now } = world();
    gate.block(KEY, "gave-up", now() + 3_600_000);
    gate.block("imessage:g", "gave-up", now() + 3_600_000);
    const run = vi.fn(async () => true);
    await gate.through(KEY, { kind: 'scheduled job "x"', kept: true }, run);
    await gate.through(KEY, { kind: "heartbeat", category: "heartbeat" }, run);
    await gate.through("imessage:g", { kind: "task-relay", category: "subsessionReport" }, run);
    await gate.through("imessage:g", { kind: "something" }, run);
    expect(gate.stop()).toEqual([
      { key: KEY, category: "heartbeat" },
      { key: "imessage:g", category: "subsessionReport" },
      { key: "imessage:g", category: "other" },
    ]);
    expect(run).not.toHaveBeenCalled();
  });
});

describe("ContextBlock: the compaction retry and the probe", () => {
  it("asks for the compaction again when the compactor's cooldown is over, not before", async () => {
    const { gate, now, advance, retryCompaction } = world();
    gate.block(KEY, "gave-up", now() + 3_600_000);
    await advance(3_599_000);
    expect(retryCompaction).not.toHaveBeenCalled();
    await advance(1_000);
    expect(retryCompaction).toHaveBeenCalledExactlyOnceWith(KEY);
  });

  it("asks again after a gap while the compaction cannot start", async () => {
    const busy = world();
    busy.retryCompaction.mockReturnValue("busy");
    busy.gate.block(KEY, "gave-up", busy.now() + 1_000);
    await busy.advance(1_000);
    await busy.advance(CONTEXT_BLOCK_PROBE_GAP_MS);
    expect(busy.retryCompaction).toHaveBeenCalledTimes(2);
  });

  // The deadlock this guards: the compactor is asked again only at a turn's
  // end, and with every automated turn held no turn would ever end.
  describe("when no compaction can be started from here, the schedule lets one turn through instead", () => {
    it("blocked, time passes, one probe goes through and fails: closed again, and no second probe before the next time", async () => {
      const { gate, now, advance, settle, retryCompaction } = world();
      retryCompaction.mockReturnValue("off");
      gate.block(KEY, "waiting-for-summary", now() + 3_600_000);
      const ran: string[] = [];
      // Each held turn, when it runs, is refused for size (what the compactor tells the gate at its end).
      const refusedTurn = (name: string) => async () => { ran.push(name); gate.refused(KEY); return false; };
      const a = await gate.through(KEY, { kind: "a" }, refusedTurn("a"));
      await gate.through(KEY, { kind: "b" }, refusedTurn("b"));

      await advance(3_599_000);
      expect(ran).toEqual([]);
      await advance(1_000);
      expect(ran).toEqual(["a"]);
      expect(await deferredOf(a)).toBe(false);
      expect(gate.state(KEY)).toMatchObject({ phase: "blocked", held: ["b"] });

      // A new arrival is held, not a second probe; nor does the gap between probes let one through.
      await gate.through(KEY, { kind: "c" }, refusedTurn("c"));
      await advance(CONTEXT_BLOCK_PROBE_GAP_MS);
      await advance(CONTEXT_BLOCK_RETRY_BASE_MS - CONTEXT_BLOCK_PROBE_GAP_MS - 1_000);
      await settle();
      expect(ran).toEqual(["a"]);
      // The next time: exactly one more.
      await advance(1_000);
      expect(ran).toEqual(["a", "b"]);
      expect(gate.state(KEY)).toMatchObject({ phase: "blocked", held: ["c"] });
    });

    it("blocked, time passes, the probe gets through: the gate opens and what waited runs, in order", async () => {
      const { gate, now, advance, retryCompaction } = world();
      retryCompaction.mockReturnValue("off");
      gate.block(KEY, "waiting-for-summary", now() + 3_600_000);
      const ran: string[] = [];
      const a = await gate.through(KEY, { kind: "a" }, async () => { ran.push("a"); gate.open(KEY, "a turn reached the model"); return true; });
      const b = await gate.through(KEY, { kind: "b" }, turn(ran, "b"));
      const c = await gate.through(KEY, { kind: "c" }, turn(ran, "c"));
      await advance(3_600_000);
      expect(await Promise.all([deferredOf(a), deferredOf(b), deferredOf(c)])).toEqual([true, true, true]);
      expect(ran).toEqual(["a", "b(held)", "c(held)"]);
      expect(gate.isBlocked(KEY)).toBe(false);
    });
  });

  describe("the compactor's own word (blockedBy)", () => {
    it("closes the gate on the first automated turn after the compactor says it cannot make the session fit, in any of its states", async () => {
      const compactor: { says?: { reason: "gave-up" | "waiting-for-summary"; until?: number } } = {};
      const onBlocked = vi.fn();
      const { gate, now, advance, retryCompaction } = world({ blockedBy: () => compactor.says, onBlocked });
      const ran: string[] = [];
      expect(await gate.through(KEY, { kind: "a" }, turn(ran, "a"))).toBe(true);
      expect(onBlocked).not.toHaveBeenCalled();

      compactor.says = { reason: "waiting-for-summary", until: now() + 10 * 60_000 };
      const held = await gate.through(KEY, { kind: "b" }, turn(ran, "b"));
      expect(ran).toEqual(["a"]);
      expect(gate.state(KEY)).toMatchObject({ phase: "blocked", reason: "waiting-for-summary", held: ["b"] });
      // Told once, as the block begins; not asked again while it lasts.
      await gate.through(KEY, { kind: "c" }, turn(ran, "c"));
      expect(onBlocked).toHaveBeenCalledExactlyOnceWith(KEY, "waiting-for-summary");
      // Its `until` is when the compaction is tried again.
      await advance(10 * 60_000 - 1);
      expect(retryCompaction).not.toHaveBeenCalled();
      await advance(1);
      expect(retryCompaction).toHaveBeenCalledOnce();
      void held;
    });

    it("a producer that asks before sending is told to wait when the compactor reports a block the gate has not begun: the block begins there", async () => {
      const onBlocked = vi.fn();
      const { gate, now, timers } = world({ blockedBy: () => ({ reason: "failed" }), onBlocked });
      expect(gate.wouldHold(KEY)).toBe(true);
      expect(gate.isBlocked(KEY)).toBe(true);
      expect(onBlocked).toHaveBeenCalledExactlyOnceWith(KEY, "failed");
      expect(timers.some((t) => !t.cleared && !t.fired && t.at === now() + CONTEXT_BLOCK_RETRY_BASE_MS)).toBe(true);
      // Asked again: the same block, told once.
      expect(gate.wouldHold(KEY)).toBe(true);
      expect(onBlocked).toHaveBeenCalledOnce();
    });

    it("never asks about a sub-session or a space", async () => {
      const blockedBy = vi.fn(() => ({ reason: "gave-up" as const }));
      const { gate } = world({ blockedBy });
      expect(await gate.through("task:s1", { kind: "a" }, async () => true)).toBe(true);
      expect(gate.isBlocked("task:s1")).toBe(false);
    });
  });

  describe("a timer is armed for as long as the block lasts, held turns or not", () => {
    const armed = (timers: Array<{ cleared: boolean; fired: boolean }>) => timers.filter((t) => !t.cleared && !t.fired).length;

    it("a retry whose compaction never reports back (its run threw) is asked for again on the schedule, waiting longer each time", async () => {
      const { gate, now, advance, retryCompaction, timers } = world();
      gate.block(KEY, "gave-up", now() + 3_600_000);
      await advance(3_600_000);
      expect(retryCompaction).toHaveBeenCalledTimes(1);
      expect(armed(timers)).toBe(1);
      const at: number[] = [];
      const from = now();
      for (let i = 0; i < 5; i++) {
        const before = retryCompaction.mock.calls.length;
        while (retryCompaction.mock.calls.length === before && now() - from <= 24 * 3_600_000) await advance(60_000);
        at.push(now() - from);
      }
      const B = CONTEXT_BLOCK_RETRY_BASE_MS;
      expect(at).toEqual([B, 2 * B, 4 * B, 8 * B, 8 * B + CONTEXT_BLOCK_RETRY_CAP_MS]);
      // A day of runs that never report: a handful, not one every half hour.
      await advance(24 * 3_600_000 - (now() - from));
      expect(retryCompaction.mock.calls.length).toBeLessThan(12);
    });

    it("with nothing held after a compaction that changed something: the producers that skipped are told one turn may try, and the first to come is the probe", async () => {
      const { gate, now, advance, retryCompaction, timers } = world();
      const told: string[] = [];
      gate.onMayRun((key) => told.push(key));
      gate.block(KEY, "gave-up", now() + 3_600_000);
      expect(gate.wouldHold(KEY)).toBe(true);
      await advance(3_600_000);
      gate.compacted(KEY, true);
      expect(told).toEqual([KEY]);
      expect(gate.wouldHold(KEY)).toBe(false);
      expect(gate.isBlocked(KEY)).toBe(true);
      expect(armed(timers)).toBe(1);

      // Nobody came: a step later they are told again, and nothing is compacted blind meanwhile.
      await advance(CONTEXT_BLOCK_RETRY_BASE_MS);
      expect(told).toEqual([KEY, KEY]);
      expect(retryCompaction).toHaveBeenCalledTimes(1);
      expect(armed(timers)).toBe(1);

      // A turn whose producer would skip it is the probe; it reached the model, so the gate opens.
      const ran: string[] = [];
      expect(await gate.through(KEY, { kind: "usage-limit wake", whenBlocked: "skip" }, async () => {
        ran.push("wake");
        expect(gate.wouldHold(KEY)).toBe(true);
        gate.open(KEY, "a turn reached the model");
        return true;
      })).toBe(true);
      expect(ran).toEqual(["wake"]);
      expect(gate.isBlocked(KEY)).toBe(false);
      expect(armed(timers)).toBe(0);
    });

    it("a compaction published by hand while nothing arrives is noticed at the schedule's next step, without compacting again", async () => {
      let pending = false;
      const { gate, now, advance, retryCompaction } = world({ compactPending: () => pending });
      const told: string[] = [];
      gate.onMayRun((key) => told.push(key));
      gate.block(KEY, "gave-up", now() + 3_600_000);
      pending = true;
      await advance(3_600_000);
      expect(retryCompaction).not.toHaveBeenCalled();
      expect(told).toEqual([KEY]);
      expect(gate.wouldHold(KEY)).toBe(false);
    });

    it("the schedule's step while a probe is still running waits for its result, and counts no attempt", async () => {
      const { gate, now, advance, settle, retryCompaction } = world();
      gate.block(KEY, "gave-up", now() + 1_000);
      await advance(1_000);
      let finish!: () => void;
      await gate.through(KEY, { kind: "a" }, async () => {
        await new Promise<void>((r) => { finish = r; });
        gate.refused(KEY);
        return false;
      });
      gate.compacted(KEY, true);
      await settle();
      expect(gate.state(KEY)?.held).toEqual([]);
      // The probe is still running when the step comes: no compaction, and asked again shortly.
      await advance(CONTEXT_BLOCK_RETRY_BASE_MS);
      expect(retryCompaction).toHaveBeenCalledTimes(1);
      finish();
      await settle();
      // Refused: one attempt that did not help, so the first step of the schedule.
      await advance(CONTEXT_BLOCK_RETRY_BASE_MS);
      expect(retryCompaction).toHaveBeenCalledTimes(2);
    });

    it("a compaction that changed nothing while no probe runs keeps the schedule going", async () => {
      const { gate, now, advance, retryCompaction, timers } = world();
      retryCompaction.mockReturnValue("off");
      gate.block(KEY, "gave-up", now() + 1_000);
      await advance(1_000);
      expect(gate.state(KEY)?.phase).toBe("probing");
      gate.compacted(KEY, false);
      expect(armed(timers)).toBe(1);
    });
  });

  it("waits longer after each compaction that changed nothing, up to the cap, with one turn let check the session between two", async () => {
    const { gate, now, advance, retryCompaction } = world();
    const told: number[] = [];
    gate.onMayRun(() => told.push(now()));
    gate.block(KEY, "failed", now() + 1_000);
    const waits: number[] = [];
    const checks: number[] = [];
    for (let i = 0; i < 6; i++) {
      const before = retryCompaction.mock.calls.length;
      const from = now();
      const toldBefore = told.length;
      // Each retry ends without a change. Bounded: a schedule that stopped fails here, not by hanging.
      while (retryCompaction.mock.calls.length === before && now() - from <= 3 * CONTEXT_BLOCK_RETRY_CAP_MS) await advance(60_000);
      expect(retryCompaction.mock.calls.length, `retry ${i} never came`).toBe(before + 1);
      waits.push(now() - from);
      // Between two compactions, one check: the producers that skip are told one turn may try (nobody came).
      if (i > 0) checks.push(told.length - toldBefore);
      gate.compacted(KEY, false);
    }
    const B = CONTEXT_BLOCK_RETRY_BASE_MS;
    const CAP = CONTEXT_BLOCK_RETRY_CAP_MS;
    // The check comes one delay after the compaction, the next compaction one delay after the check.
    expect(waits.slice(1)).toEqual([B + B, 4 * B + 4 * B, CAP + CAP, CAP + CAP, CAP + CAP]);
    expect(checks).toEqual([1, 1, 1, 1, 1]);
    expect(gate.state(KEY)?.phase).toBe("blocked");
  });

  it("after a compaction that changed nothing, the turn let check the session opens the gate when it gets an answer", async () => {
    const { gate, now, advance, retryCompaction } = world();
    gate.block(KEY, "failed", now() + 1_000);
    const ran: string[] = [];
    const held = await gate.through(KEY, { kind: "job" }, async () => { ran.push("job"); gate.open(KEY, "a turn reached the model"); return true; });
    await advance(1_000);
    expect(retryCompaction).toHaveBeenCalledTimes(1);
    gate.compacted(KEY, false);
    await advance(CONTEXT_BLOCK_RETRY_BASE_MS - 1_000);
    expect(ran).toEqual([]);
    await advance(1_000);
    expect(ran).toEqual(["job"]);
    expect(await deferredOf(held)).toBe(true);
    expect(gate.isBlocked(KEY)).toBe(false);
    expect(retryCompaction).toHaveBeenCalledTimes(1);
  });

  it("after a compaction that changed something lets ONE held turn try; the rest wait for its result", async () => {
    const { gate, now, settle } = world();
    gate.block(KEY, "gave-up", now() + 3_600_000);
    const ran: string[] = [];
    let finishProbe!: (ok: boolean) => void;
    const a = await gate.through(KEY, { kind: "a" }, async () => { ran.push("a"); return new Promise<boolean>((r) => { finishProbe = r; }); });
    const b = await gate.through(KEY, { kind: "b" }, turn(ran, "b"));
    gate.compacted(KEY, true);
    await settle();
    expect(ran).toEqual(["a"]);
    expect(gate.state(KEY)).toMatchObject({ phase: "probing", held: ["b"] });
    // A turn arriving meanwhile is no second probe.
    const c = await gate.through(KEY, { kind: "c" }, turn(ran, "c"));
    await settle();
    expect(ran).toEqual(["a"]);

    // The probe reached the model: the compactor opens the gate as its turn ends.
    gate.open(KEY, "a turn reached the model");
    finishProbe(true);
    expect(await Promise.all([deferredOf(a), deferredOf(b), deferredOf(c)])).toEqual([true, true, true]);
    expect(ran).toEqual(["a", "b(held)", "c(held)"]);
  });

  it("a probe refused for size closes the gate again, with one probe spent and a longer wait", async () => {
    const { gate, now, settle, advance, retryCompaction } = world();
    gate.block(KEY, "gave-up", now() + 1_000);
    const ran: string[] = [];
    const a = await gate.through(KEY, { kind: "a" }, async () => { ran.push("a"); expect(gate.refused(KEY)).toBe("wait"); return false; });
    const b = await gate.through(KEY, { kind: "b" }, turn(ran, "b"));
    gate.compacted(KEY, true);
    expect(await deferredOf(a)).toBe(false);
    await settle();
    expect(ran).toEqual(["a"]);
    expect(gate.state(KEY)).toMatchObject({ phase: "blocked", held: ["b"] });
    void b;

    // No compaction on a refused turn before the schedule says so.
    expect(gate.refused(KEY)).toBe("wait");
    await advance(CONTEXT_BLOCK_RETRY_BASE_MS - 1_000);
    expect(retryCompaction).not.toHaveBeenCalled();
    await advance(1_000);
    expect(retryCompaction).toHaveBeenCalledOnce();
    expect(ran).toEqual(["a"]);
  });

  it("with nothing held, the next automated turn to arrive is the probe", async () => {
    const { gate, now } = world();
    gate.block(KEY, "gave-up", now() + 3_600_000);
    gate.compacted(KEY, true);
    const ran: string[] = [];
    expect(await gate.through(KEY, { kind: "heartbeat" }, async () => { ran.push("probe"); gate.open(KEY, "a turn reached the model"); return true; })).toBe(true);
    expect(ran).toEqual(["probe"]);
    expect(gate.isBlocked(KEY)).toBe(false);
  });

  it("a probe that failed for another reason says nothing about size: another turn tries after a gap", async () => {
    const { gate, now, settle, advance } = world();
    gate.block(KEY, "gave-up", now() + 3_600_000);
    const ran: string[] = [];
    await gate.through(KEY, { kind: "a" }, turn(ran, "a", false));
    await gate.through(KEY, { kind: "b" }, turn(ran, "b", false));
    await gate.through(KEY, { kind: "c" }, turn(ran, "c", false));
    gate.compacted(KEY, true);
    await settle();
    expect(ran).toEqual(["a(held)"]);
    await advance(CONTEXT_BLOCK_PROBE_GAP_MS - 1);
    expect(ran).toEqual(["a(held)"]);
    await advance(1);
    expect(ran).toEqual(["a(held)", "b(held)"]);
    expect(gate.state(KEY)).toMatchObject({ phase: "probing", held: ["c"] });
  });

  it("a compaction run by hand that waits to be loaded counts as one: the next turn tries it", async () => {
    let pending = false;
    const { gate, now } = world({ compactPending: () => pending });
    gate.block(KEY, "gave-up", now() + 3_600_000);
    const ran: string[] = [];
    const held = await gate.through(KEY, { kind: "a" }, turn(ran, "a"));
    expect(ran).toEqual([]);
    pending = true;
    const b = await gate.through(KEY, { kind: "b" }, turn(ran, "b"));
    // The oldest waiting turn is the probe; the newcomer waits behind it.
    await vi.waitFor(() => expect(ran).toEqual(["a(held)"]));
    expect(gate.state(KEY)).toMatchObject({ phase: "probing", held: ["b"] });
    void held; void b;
  });

  it("a refused turn on a blocked session starts no compaction before the schedule says so", async () => {
    const { gate, now, advance } = world();
    expect(gate.refused(KEY)).toBe("go");
    gate.block(KEY, "gave-up", now() + 3_600_000);
    expect(gate.refused(KEY)).toBe("wait");
    await advance(3_599_000);
    expect(gate.refused(KEY)).toBe("wait");
  });

  it("tells its listeners when a block ends, so producers that skipped can ask again", () => {
    const { gate, now } = world();
    const opened = vi.fn();
    gate.onMayRun(opened);
    gate.open(KEY, "nothing was blocked");
    expect(opened).not.toHaveBeenCalled();
    gate.block(KEY, "gave-up", now() + 1_000);
    gate.open(KEY, "the session started over");
    expect(opened).toHaveBeenCalledExactlyOnceWith(KEY);
  });
});

describe("ContextBlock: the schedule's numbers", () => {
  const armedAt = (timers: Array<{ at: number; cleared: boolean; fired: boolean }>) => timers.filter((t) => !t.cleared && !t.fired).map((t) => t.at);

  it("each probe refused for size waits longer before the next compaction", async () => {
    const { gate, now, advance, retryCompaction } = world();
    gate.block(KEY, "gave-up", now() + 1_000);
    await advance(1_000);
    const starts: number[] = [];
    for (let i = 0; i < 3; i++) {
      // The compaction changed something; the turn let try is refused.
      gate.compacted(KEY, true);
      await gate.through(KEY, { kind: `t${i}` }, async () => { gate.refused(KEY); return false; });
      const from = now();
      const before = retryCompaction.mock.calls.length;
      while (retryCompaction.mock.calls.length === before && now() - from <= 2 * CONTEXT_BLOCK_RETRY_CAP_MS) await advance(60_000);
      starts.push(now() - from);
    }
    expect(starts).toEqual([CONTEXT_BLOCK_RETRY_BASE_MS, 2 * CONTEXT_BLOCK_RETRY_BASE_MS, 4 * CONTEXT_BLOCK_RETRY_BASE_MS]);
  });

  it("while nothing comes to try a compaction that changed something, the producers are told again, each time later", async () => {
    const { gate, now, advance } = world();
    const told: number[] = [];
    gate.onMayRun(() => told.push(now()));
    gate.block(KEY, "gave-up", now() + 3_600_000);
    const from = now();
    gate.compacted(KEY, true);
    for (let i = 0; i < 4 * 60; i++) await advance(60_000);
    const B = CONTEXT_BLOCK_RETRY_BASE_MS;
    expect(told.map((t) => t - from)).toEqual([0, B, 2 * B, 4 * B, 8 * B]);
  });

  it("a step that finds a probe still running asks again after the probe gap", async () => {
    const { gate, now, advance, timers } = world();
    gate.block(KEY, "gave-up", now() + 1_000);
    await advance(1_000);
    void gate.through(KEY, { kind: "a" }, () => new Promise<boolean>(() => {}));
    gate.compacted(KEY, true);
    await advance(CONTEXT_BLOCK_RETRY_BASE_MS);
    expect(armedAt(timers)).toContain(now() + CONTEXT_BLOCK_PROBE_GAP_MS);
  });

  it("with real timers, a retry weeks away is armed within what setTimeout keeps", () => {
    vi.useFakeTimers();
    try {
      const gate = new ContextBlock({ enqueue: async (_k, task) => task(), retryCompaction: () => "started" });
      const spy = vi.spyOn(globalThis, "setTimeout");
      gate.block(KEY, "gave-up", Date.now() + 40 * 24 * 3_600_000);
      expect(Math.max(...spy.mock.calls.map((c) => c[1] as number))).toBe(2 ** 31 - 1);
      gate.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads the clock when asked, not as it was when built", () => {
    const gate = new ContextBlock({ enqueue: async (_k, task) => task(), retryCompaction: () => "started" });
    vi.useFakeTimers({ now: new Date("2031-05-01T10:00:00Z") });
    try {
      gate.block(KEY, "gave-up", Date.now() + 1_000);
      expect(gate.state(KEY)?.since).toBe(Date.parse("2031-05-01T10:00:00Z"));
      gate.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("ContextBlock: turns whose result says nothing about size", () => {
  it("a check step after a compaction that changed nothing costs one try: a silent result closes the gate as a refusal does", async () => {
    const { gate, now, advance, settle, retryCompaction } = world();
    retryCompaction.mockImplementation((key) => { queueMicrotask(() => gate.compacted(key, false)); return "started"; });
    gate.block(KEY, "failed", now() + CONTEXT_BLOCK_RETRY_BASE_MS);
    const at: number[] = [];
    for (let i = 0; i < 200; i++) void gate.through(KEY, { kind: `relay-${i}` }, async () => { at.push(now()); return true; });
    await settle();
    for (let t = 0; t < 24 * 60; t++) await advance(60_000);
    // One try per check step; the steps back off to four hours, with a compaction between two.
    expect(at.length).toBeGreaterThan(0);
    expect(at.length).toBeLessThanOrEqual(6);
    for (let i = 1; i < at.length; i++) expect(at[i]! - at[i - 1]!).toBeGreaterThanOrEqual(2 * CONTEXT_BLOCK_RETRY_BASE_MS);
    expect(gate.state(KEY)?.phase).toBe("blocked");
  });

  it(`after a compaction that changed something, ${CONTEXT_BLOCK_MAX_SILENT_PROBES} silent results in a row close the gate, and the schedule compacts again`, async () => {
    const { gate, now, advance, settle, retryCompaction } = world();
    gate.block(KEY, "gave-up", now() + 3_600_000);
    const ran: string[] = [];
    for (let i = 0; i < 10; i++) void gate.through(KEY, { kind: `t${i}` }, async () => { ran.push(`t${i}`); return true; });
    await settle();
    gate.compacted(KEY, true);
    await settle();
    for (let t = 0; t < 60; t++) await advance(60_000);
    expect(ran).toEqual(["t0", "t1", "t2"]);
    expect(gate.state(KEY)).toMatchObject({ phase: "blocked" });
    expect(gate.state(KEY)?.held).toHaveLength(7);
    // The next step is a compaction, not another try.
    const calls = retryCompaction.mock.calls.length;
    for (let t = 0; t < 4 * 60 && retryCompaction.mock.calls.length === calls; t++) await advance(60_000);
    expect(retryCompaction.mock.calls.length).toBe(calls + 1);
    expect(ran).toHaveLength(3);
  });

  it("closing again after silent results counts as a try that did not help: the next compaction waits longer, from then", async () => {
    const { gate, now, advance, settle, retryCompaction } = world();
    gate.block(KEY, "gave-up", now() + 3_600_000);
    // One refused probe first: one failure on the schedule.
    let refuse = true;
    const ran: number[] = [];
    for (let i = 0; i < 10; i++) {
      void gate.through(KEY, { kind: `t${i}` }, async () => { ran.push(now()); if (refuse) { refuse = false; gate.refused(KEY); } return true; });
    }
    await settle();
    gate.compacted(KEY, true);
    await settle();
    expect(gate.state(KEY)?.phase).toBe("blocked");
    for (let t = 0; t < 60 && retryCompaction.mock.calls.length === 0; t++) await advance(60_000);
    expect(retryCompaction).toHaveBeenCalledOnce();
    gate.compacted(KEY, true);
    const from = now();
    for (let t = 0; t < 15; t++) await advance(60_000);
    expect(ran).toHaveLength(4);
    const closedAt = ran.at(-1)!;
    expect(gate.state(KEY)?.phase).toBe("blocked");
    for (let t = 0; t < 5 * 60 && retryCompaction.mock.calls.length === 1; t++) await advance(60_000);
    // Two failures now: twice the base, counted from when it closed, not from the compaction.
    expect(now() - closedAt).toBe(2 * CONTEXT_BLOCK_RETRY_BASE_MS);
    expect(closedAt - from).toBeLessThan(CONTEXT_BLOCK_RETRY_BASE_MS);
  });

  it("a new compaction that changed something starts the count again", async () => {
    const { gate, now, advance, settle } = world();
    gate.block(KEY, "gave-up", now() + 3_600_000);
    const ran: string[] = [];
    for (let i = 0; i < 10; i++) void gate.through(KEY, { kind: `t${i}` }, async () => { ran.push(`t${i}`); return true; });
    await settle();
    gate.compacted(KEY, true);
    for (let t = 0; t < 20; t++) await advance(60_000);
    expect(ran).toHaveLength(3);
    gate.compacted(KEY, true);
    for (let t = 0; t < 20; t++) await advance(60_000);
    expect(ran).toHaveLength(6);
  });
});

describe("ContextBlock: what a block's end reports (onEnded)", () => {
  /** A gate whose session queue is busy until `release`, so resumed turns wait for their slot. */
  function busyWorld() {
    let release!: () => void;
    const busy = new Promise<void>((r) => { release = r; });
    const w = world({ enqueue: (_key, task) => busy.then(task) });
    const ended = vi.fn();
    w.gate.onEnded(ended);
    return { ...w, release, ended };
  }

  it("counts the probe still waiting in the queue when the block opens", async () => {
    const { gate, now, settle, release, ended } = busyWorld();
    gate.block(KEY, "gave-up", now() + 3_600_000);
    await gate.through(KEY, { kind: "a" }, async () => true);
    await gate.through(KEY, { kind: "b" }, async () => true);
    // The compaction lets "a" try; it waits behind the busy queue while a person's turn opens the block.
    gate.compacted(KEY, true);
    gate.open(KEY, "a turn reached the model");
    release();
    await settle();
    expect(ended.mock.calls).toEqual([[KEY, { ran: 2, late: 0 }]]);
  });

  it("counts as ran only what ran to a result: one that threw or failed is in neither count, one too late is counted as late", async () => {
    const { gate, now, settle } = world();
    const onEnded = vi.fn();
    gate.onEnded(onEnded);
    gate.block(KEY, "gave-up", now() + 3_600_000);
    await gate.through(KEY, { kind: "ok" }, async () => true);
    await gate.through(KEY, { kind: "threw" }, async () => { throw new Error("boom"); });
    await gate.through(KEY, { kind: "failed" }, async () => false);
    // Even one that reports success is not counted as ran when it says it was too late.
    await gate.through(KEY, { kind: "late", late: () => true }, async () => true);
    gate.open(KEY, "a turn reached the model");
    await settle();
    expect(onEnded.mock.calls).toEqual([[KEY, { ran: 1, late: 1 }]]);
  });

  it("blocked again while one of the last block's turns is still running: the one end counts it", async () => {
    const { gate, now, settle } = world();
    const onEnded = vi.fn();
    gate.onEnded(onEnded);
    gate.block(KEY, "gave-up", now() + 3_600_000);
    let finish!: () => void;
    await gate.through(KEY, { kind: "a" }, () => new Promise<boolean>((r) => { finish = () => r(true); }));
    gate.open(KEY, "first end");
    await settle();
    gate.block(KEY, "gave-up", now() + 3_600_000);
    await gate.through(KEY, { kind: "b" }, async () => true);
    finish();
    await settle();
    expect(onEnded).not.toHaveBeenCalled();
    gate.open(KEY, "second end");
    await settle();
    expect(onEnded.mock.calls).toEqual([[KEY, { ran: 2, late: 0 }]]);
  });

  it("blocked again before what it held got its slot: one block, one end, told when the second ends", async () => {
    const { gate, now, settle, release, ended } = busyWorld();
    gate.block(KEY, "gave-up", now() + 3_600_000);
    await gate.through(KEY, { kind: "a" }, async () => true);
    gate.open(KEY, "first end");
    gate.block(KEY, "gave-up", now() + 3_600_000);
    release();
    await settle();
    expect(gate.state(KEY)?.held).toEqual(["a"]);
    expect(ended).not.toHaveBeenCalled();
    await gate.through(KEY, { kind: "b" }, async () => true);
    gate.open(KEY, "second end");
    await settle();
    expect(ended.mock.calls).toEqual([[KEY, { ran: 2, late: 0 }]]);
  });

  it("tells no end once shutdown has begun", async () => {
    const { gate, now, settle, release, ended } = busyWorld();
    gate.block(KEY, "gave-up", now() + 3_600_000);
    await gate.through(KEY, { kind: "a" }, async () => true);
    gate.open(KEY, "a turn reached the model");
    gate.stop();
    release();
    await settle();
    expect(ended).not.toHaveBeenCalled();
  });
});


describe("ContextBlock: one group turn per window where every group text is addressed (groupTurnMayStart)", () => {
  const GROUP = "imessage:chat-book-club";

  it("open: every turn may start, and no timer is armed", () => {
    const { gate, timers } = world();
    const end = vi.fn();
    expect(gate.groupTurnMayStart(GROUP, end)).toBe(true);
    expect(gate.groupTurnMayStart(GROUP, end)).toBe(true);
    expect(timers).toEqual([]);
  });

  it("blocked: the first starts the window, the next inside it waits, and the window's end is told once", async () => {
    const { gate, now, advance } = world();
    gate.block(GROUP, "gave-up", now() + 3_600_000);
    const end = vi.fn();
    expect(gate.groupTurnMayStart(GROUP, end)).toBe(true);
    await advance(60_000);
    expect(gate.groupTurnMayStart(GROUP, end)).toBe(false);
    expect(gate.groupTurnMayStart(GROUP, end)).toBe(false);
    await advance(CONTEXT_BLOCK_GROUP_TURN_GAP_MS - 60_000 - 1);
    expect(end).not.toHaveBeenCalled();
    await advance(1);
    expect(end).toHaveBeenCalledOnce();
    // The turn the window's end starts may run, and starts the next window.
    expect(gate.groupTurnMayStart(GROUP, end)).toBe(true);
    expect(gate.groupTurnMayStart(GROUP, end)).toBe(false);
  });

  it("blocked: with nothing inside the window, the next after it may start, and nothing is told", async () => {
    const { gate, now, advance } = world();
    gate.block(GROUP, "gave-up", now() + 3_600_000);
    const end = vi.fn();
    expect(gate.groupTurnMayStart(GROUP, end)).toBe(true);
    await advance(CONTEXT_BLOCK_GROUP_TURN_GAP_MS);
    expect(gate.groupTurnMayStart(GROUP, end)).toBe(true);
    await advance(CONTEXT_BLOCK_GROUP_TURN_GAP_MS);
    expect(end).not.toHaveBeenCalled();
  });

  it("the block ends inside the window: its timer goes, onMayRun tells instead, and turns may start again", async () => {
    const { gate, now, advance } = world();
    gate.block(GROUP, "gave-up", now() + 3_600_000);
    const end = vi.fn();
    const mayRun = vi.fn();
    gate.onMayRun(mayRun);
    expect(gate.groupTurnMayStart(GROUP, end)).toBe(true);
    expect(gate.groupTurnMayStart(GROUP, end)).toBe(false);
    gate.open(GROUP, "a turn reached the model");
    expect(mayRun).toHaveBeenCalledWith(GROUP);
    expect(gate.groupTurnMayStart(GROUP, end)).toBe(true);
    expect(gate.groupTurnMayStart(GROUP, end)).toBe(true);
    await advance(CONTEXT_BLOCK_GROUP_TURN_GAP_MS);
    expect(end).not.toHaveBeenCalled();
  });

  it("a clock set back counts as the window over", async () => {
    const { gate, now, advance } = world();
    gate.block(GROUP, "gave-up", now() + 3_600_000);
    const end = vi.fn();
    expect(gate.groupTurnMayStart(GROUP, end)).toBe(true);
    await advance(60_000);
    expect(gate.groupTurnMayStart(GROUP, end)).toBe(false);
    await advance(-120_000);
    expect(gate.groupTurnMayStart(GROUP, end)).toBe(true);
    expect(gate.groupTurnMayStart(GROUP, end)).toBe(false);
  });

  it("a new block starts with no window, and shutdown clears the timer", async () => {
    const { gate, now, advance } = world();
    gate.block(GROUP, "gave-up", now() + 3_600_000);
    const end = vi.fn();
    expect(gate.groupTurnMayStart(GROUP, end)).toBe(true);
    gate.open(GROUP, "a turn reached the model");
    gate.block(GROUP, "gave-up", now() + 3_600_000);
    expect(gate.groupTurnMayStart(GROUP, end)).toBe(true);
    expect(gate.groupTurnMayStart(GROUP, end)).toBe(false);
    gate.stop();
    await advance(CONTEXT_BLOCK_GROUP_TURN_GAP_MS);
    expect(end).not.toHaveBeenCalled();
  });
});
