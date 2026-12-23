import { describe, expect, it, vi } from "vitest";
import { readAhead } from "../src/agent/model-holds.js";

vi.mock("../src/logger.js", () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

/** As the SDK's Query: `return()` waits behind a `next()` already asked for, and `close()` ends that one. */
function source() {
  const queue: number[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
  let failure: Error | undefined;
  const stats = { reads: 0, returned: 0, closed: 0 };
  async function* events(): AsyncGenerator<number> {
    try {
      for (;;) {
        while (queue.length === 0 && !closed && !failure) await new Promise<void>((resolve) => { wake = resolve; });
        if (failure) throw failure;
        if (closed) return;
        stats.reads++;
        yield queue.shift()!;
      }
    } finally {
      stats.returned++;
    }
  }
  return {
    stats, events: events(),
    push: (...values: number[]) => { queue.push(...values); wake?.(); },
    fail: (err: Error) => { failure = err; wake?.(); },
    close: () => { stats.closed++; closed = true; wake?.(); },
  };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

describe("readAhead", () => {
  it("shows each event as it arrives and hands them over in order", async () => {
    const s = source();
    const arrived: number[] = [];
    const ended = vi.fn();
    const events = readAhead(s.events, { arrived: (n) => { arrived.push(n); }, ended, close: s.close });
    s.push(1);
    expect(await events.next()).toEqual({ done: false, value: 1 });
    s.push(2, 3);
    await settle();
    expect(arrived).toEqual([1, 2, 3]);
    expect(await events.next()).toEqual({ done: false, value: 2 });
    s.fail(new Error("boom"));
    await settle();
    expect(ended).toHaveBeenCalledTimes(1);
    // What came before the failure is still handed over.
    expect(await events.next()).toEqual({ done: false, value: 3 });
    await expect(events.next()).rejects.toThrow("boom");
    expect(s.stats.closed).toBe(0);
  });

  it.each<[string, (events: AsyncGenerator<number>) => Promise<unknown>]>([
    ["throws", async (events) => { for await (const n of events) throw new Error(`cannot handle ${n}`); }],
    ["returns", async (events) => { for await (const n of events) return n; return undefined; }],
  ])("a consumer that %s closes the source, which is read no further", async (_name, consume) => {
    const s = source();
    const arrived = vi.fn();
    s.push(1);
    await consume(readAhead(s.events, { arrived, ended: () => {}, close: s.close })).catch(() => {});
    s.push(2, 3);
    await settle();
    expect(s.stats).toEqual({ reads: 1, returned: 1, closed: 1 });
    expect(arrived).toHaveBeenCalledTimes(1);
  });

  it("a hook that throws loses no event, nor the end, and leaves no rejection", async () => {
    const s = source();
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const got: number[] = [];
      const boom = () => { throw new Error("hook"); };
      const reading = (async () => { for await (const n of readAhead(s.events, { arrived: boom, ended: boom, close: s.close })) got.push(n); })();
      s.push(1, 2);
      await settle();
      expect(got).toEqual([1, 2]);
      s.close();
      await reading;
      await settle();
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("closing neither holds the consumer up nor throws at it, whatever the source does", async () => {
    const stuck: AsyncIterable<number> = { [Symbol.asyncIterator]: () => {
      let first = true;
      return {
        next: () => (first ? (first = false, Promise.resolve({ done: false, value: 1 })) : new Promise<IteratorResult<number>>((_, reject) => { setTimeout(() => reject(new Error("late")), 2); })),
        return: () => Promise.reject(new Error("no return")),
      };
    } };
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      await expect((async () => {
        for await (const n of readAhead(stuck, { arrived: () => {}, ended: () => {}, close: () => { throw new Error("no close"); } })) throw new Error(`cannot handle ${n}`);
      })()).rejects.toThrow("cannot handle 1");
      await settle();
      await settle();
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });
});
