import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NOTIFY_WAKE_WINDOW_MS, NotifyWakeLimiter } from "../src/agent/subsessions/notify-wake.js";

/** A message note on the owning session's queue, named as messageNoteNameOf reads it. */
const note = (name: string) => `<tomo-event type="subsession-message" name="${name}">news</tomo-event>`;

function harness() {
  let open = true;
  const queue = new Map<string, string[]>();
  const wakes: string[] = [];
  const limiter = new NotifyWakeLimiter({
    now: () => Date.now(),
    open: () => open,
    hasPendingNote: (key, match) => (queue.get(key) ?? []).some((n) => match(n)),
    wakeForMessages: (key) => { wakes.push(key); },
  });
  const hand = (name: string) => { queue.set("dm:owner", [...(queue.get("dm:owner") ?? []), note(name)]); };
  const readAll = () => { queue.set("dm:owner", []); };
  const handTo = (key: string, name: string) => { queue.set(key, [...(queue.get(key) ?? []), note(name)]); };
  return { limiter, wakes, hand, handTo, readAll, close: () => { open = false; } };
}

const task = { id: "s1", parentKey: "dm:owner" };

describe("NotifyWakeLimiter", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-12-01T10:00:00Z")); });
  afterEach(() => { vi.useRealTimers(); });

  it("wakes at once for the first message, holds the next ones to the window's end, then wakes once for them", () => {
    const h = harness();
    h.hand("a");
    expect(h.limiter.wake(task, "a")).toBeUndefined();
    expect(h.wakes).toEqual(["dm:owner"]);
    h.readAll();

    vi.advanceTimersByTime(60_000);
    h.hand("b");
    const until = h.limiter.wake(task, "b");
    expect(until).toBe(Date.now() - 60_000 + NOTIFY_WAKE_WINDOW_MS);
    h.hand("c");
    expect(h.limiter.wake(task, "c")).toBe(until);
    expect(h.limiter.heldAt("s1", "b")).toBe(until);
    expect(h.limiter.heldAt("s1", "a")).toBeUndefined();
    expect(h.limiter.isHeldNote(note("c"))).toBe(true);
    expect(h.limiter.isHeldNote(note("a"))).toBe(false);
    expect(h.limiter.isHeldNote("not a message note")).toBe(false);
    expect(h.wakes).toHaveLength(1);

    vi.advanceTimersByTime(NOTIFY_WAKE_WINDOW_MS);
    expect(h.wakes).toEqual(["dm:owner", "dm:owner"]);
    expect(h.limiter.isHeldNote(note("c"))).toBe(false);
  });

  it("does not wake at the window's end when the held messages were read, and the next one wakes at once", () => {
    const h = harness();
    h.hand("a");
    h.limiter.wake(task, "a");
    h.hand("b");
    expect(h.limiter.wake(task, "b")).toBeDefined();
    h.readAll();
    vi.advanceTimersByTime(NOTIFY_WAKE_WINDOW_MS);
    expect(h.wakes).toHaveLength(1);
    h.hand("c");
    expect(h.limiter.wake(task, "c")).toBeUndefined();
    expect(h.wakes).toHaveLength(2);
  });

  it("the same words twice in one turn ride with the first one's wake", () => {
    const h = harness();
    h.hand("a");
    h.hand("a");
    expect(h.limiter.wake(task, "a")).toBeUndefined();
    expect(h.wakes).toEqual([]);
  });

  it("a held wake follows a task that moved: the end of its window wakes the conversation it answers to now", () => {
    const h = harness();
    h.hand("a");
    h.limiter.wake(task, "a");
    h.readAll();
    h.hand("b");
    expect(h.limiter.wake(task, "b")).toBeDefined();
    // The task moves, and its unread note with it.
    h.readAll();
    h.handTo("space:c1", "b");
    h.limiter.moved("s1", "space:c1");
    h.limiter.moved("s9", "space:c1");
    vi.advanceTimersByTime(NOTIFY_WAKE_WINDOW_MS);
    expect(h.wakes).toEqual(["dm:owner", "space:c1"]);
  });

  it("windows are per task", () => {
    const h = harness();
    h.hand("a");
    h.limiter.wake(task, "a");
    h.hand("b");
    expect(h.limiter.wake({ id: "s2", parentKey: "dm:owner" }, "b")).toBeUndefined();
    expect(h.wakes).toHaveLength(2);
  });

  it("a held wake does not fire once dispatch is closed", () => {
    const h = harness();
    h.hand("a");
    h.limiter.wake(task, "a");
    h.hand("b");
    h.limiter.wake(task, "b");
    h.close();
    vi.advanceTimersByTime(NOTIFY_WAKE_WINDOW_MS);
    expect(h.wakes).toHaveLength(1);
  });

  it("stop drops the held timers and starts every window over", () => {
    const h = harness();
    h.hand("a");
    h.limiter.wake(task, "a");
    h.hand("b");
    h.limiter.wake(task, "b");
    h.limiter.stop();
    expect(h.limiter.isHeldNote(note("b"))).toBe(false);
    h.readAll();
    // Still inside the old window, but it is gone: the next message wakes at once.
    h.hand("c");
    expect(h.limiter.wake(task, "c")).toBeUndefined();
    expect(h.wakes).toHaveLength(2);
    // And the dropped timer never fires.
    h.hand("b");
    vi.advanceTimersByTime(NOTIFY_WAKE_WINDOW_MS);
    expect(h.wakes).toHaveLength(2);
  });
});
