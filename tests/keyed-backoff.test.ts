import { describe, expect, it, vi } from "vitest";
import { CLOCK_CHECK_MS, KeyedBackoff, backoffDelay, type BackoffTimers } from "../src/agent/keyed-backoff.js";

function fakeTimers(): BackoffTimers & { live: Array<{ fn: () => void; ms: number; cleared: boolean }> } {
  const live: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  return {
    live,
    set: (fn, ms) => { const t = { fn, ms, cleared: false }; live.push(t); return t; },
    clear: (h) => { (h as { cleared: boolean }).cleared = true; },
  };
}

describe("backoffDelay", () => {
  it("doubles from the base and stops at the cap, even for huge attempts", () => {
    expect([1, 2, 3, 4].map((n) => backoffDelay(n, 10, 50))).toEqual([10, 20, 40, 50]);
    expect(backoffDelay(5000, 10, 50)).toBe(50);
  });
});

describe("KeyedBackoff", () => {
  it("arms one timer per key, counts attempts across fires, and flags the first capped attempt", () => {
    const timers = fakeTimers();
    const fired: string[] = [];
    const b = new KeyedBackoff(10, 40, (k) => fired.push(k), timers);
    expect(b.schedule("a")).toEqual({ attempt: 1, delayMs: 10, capped: false, slowed: false });
    expect(b.schedule("a")).toBeUndefined();
    expect(b.isPending("a")).toBe(true);
    timers.live[0].fn();
    expect(fired).toEqual(["a"]);
    expect(b.isPending("a")).toBe(false);
    expect(b.schedule("a")).toEqual({ attempt: 2, delayMs: 20, capped: false, slowed: false });
    timers.live[1].fn();
    expect(b.schedule("a")).toEqual({ attempt: 3, delayMs: 40, capped: true, slowed: false });
    timers.live[2].fn();
    expect(b.schedule("a")).toEqual({ attempt: 4, delayMs: 40, capped: false, slowed: false });
    // Another key is independent.
    expect(b.schedule("b")).toEqual({ attempt: 1, delayMs: 10, capped: false, slowed: false });
  });

  it("after SlowerAfter.attempts, waits its delays instead, keeps the last, and a reset starts from the base", () => {
    const timers = fakeTimers();
    const b = new KeyedBackoff(10, 40, () => {}, timers, { attempts: 3, delaysMs: [100, 200] });
    const delays = () => { const next = b.schedule("a")!; timers.live.at(-1)!.fn(); return [next.delayMs, next.capped, next.slowed]; };
    expect(Array.from({ length: 6 }, delays)).toEqual([[10, false, false], [20, false, false], [40, true, false], [100, false, true], [200, false, false], [200, false, false]]);
    b.reset("a");
    expect(b.schedule("a")).toEqual({ attempt: 1, delayMs: 10, capped: false, slowed: false });
  });

  it("scheduleAt replaces a pending timer, checks the clock in steps, and is no attempt", () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 1_000_000 });
    try {
      const timers = fakeTimers();
      const fired: string[] = [];
      const b = new KeyedBackoff(10, 40, (k) => fired.push(k), timers);
      b.schedule("a");
      b.scheduleAt("a", Date.now() + CLOCK_CHECK_MS + 5);
      expect(timers.live.map((t) => [t.ms, t.cleared])).toEqual([[10, true], [CLOCK_CHECK_MS, false]]);
      // The timer ran out with the clock short of the time (a step, or a timer that ran early).
      vi.setSystemTime(Date.now() + CLOCK_CHECK_MS);
      timers.live[1].fn();
      expect(fired).toEqual([]);
      expect(timers.live[2].ms).toBe(5);
      vi.setSystemTime(Date.now() + 5);
      timers.live[2].fn();
      expect(fired).toEqual(["a"]);
      expect(b.isPending("a")).toBe(false);
      expect(b.schedule("a")).toMatchObject({ attempt: 2 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("reset clears the pending timer and the attempt count", () => {
    const timers = fakeTimers();
    const b = new KeyedBackoff(10, 40, () => {}, timers);
    b.schedule("a");
    timers.live[0].fn();
    b.schedule("a");
    b.reset("a");
    expect(timers.live[1].cleared).toBe(true);
    expect(b.isPending("a")).toBe(false);
    expect(b.schedule("a")).toMatchObject({ attempt: 1, delayMs: 10 });
  });

  it("stop clears every pending timer", () => {
    const timers = fakeTimers();
    const b = new KeyedBackoff(10, 40, () => {}, timers);
    b.schedule("a");
    b.schedule("b");
    b.stop();
    expect(timers.live.every((t) => t.cleared)).toBe(true);
    expect(b.isPending("a") || b.isPending("b")).toBe(false);
  });
});
