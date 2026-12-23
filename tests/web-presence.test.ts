// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PRESENCE_TTL_MS } from "../src/push/presence.js";
import { IDLE_MS, REPORT_EVERY_MS, watchPresence } from "../web/src/presence.js";

let reports: boolean[];
let visible: DocumentVisibilityState;
let focused: boolean;
let stop: () => void;

beforeEach(() => {
  vi.useFakeTimers();
  reports = []; visible = "visible"; focused = true;
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visible);
  vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
  stop = watchPresence((active) => reports.push(active));
});
afterEach(() => { stop(); vi.restoreAllMocks(); vi.useRealTimers(); });

const touch = (type = "pointermove") => document.body.dispatchEvent(new Event(type, { bubbles: true }));

describe("is somebody at the page", () => {
  it("says nothing before the first touch, then reports at once and every 30 seconds until two minutes without one", () => {
    vi.advanceTimersByTime(300_000);
    expect(reports).toEqual([]);
    touch();
    expect(reports).toEqual([true]);
    vi.advanceTimersByTime(REPORT_EVERY_MS * 3);
    expect(reports).toEqual([true, true, true, true]);
    vi.advanceTimersByTime(IDLE_MS - REPORT_EVERY_MS * 3);
    expect(reports).toEqual([true, true, true, true, false]);
    vi.advanceTimersByTime(300_000);
    expect(reports).toHaveLength(5);
    // One report may be lost or late without the daemon losing sight of the page.
    expect(REPORT_EVERY_MS).toBeLessThan(PRESENCE_TTL_MS);
  });

  it.each(["pointerdown", "pointermove", "keydown", "wheel", "touchstart"])("%s keeps it in use, without a report of its own", (type) => {
    touch(type);
    for (let i = 0; i < 10; i++) { vi.advanceTimersByTime(60_000); touch(type); }
    expect(reports.every(Boolean)).toBe(true);
    expect(reports).toHaveLength(1 + 600_000 / REPORT_EVERY_MS);
  });

  it("ends at once, and once, when the tab is hidden, the window loses focus or the page goes", () => {
    const leave: Array<() => void> = [
      () => { visible = "hidden"; document.dispatchEvent(new Event("visibilitychange")); },
      () => { focused = false; window.dispatchEvent(new Event("blur")); },
      () => { window.dispatchEvent(new Event("pagehide")); },
    ];
    for (const go of leave) {
      visible = "visible"; focused = true; reports.length = 0;
      vi.advanceTimersByTime(IDLE_MS);
      touch();
      go();
      expect(reports).toEqual([true, false]);
      go();
      expect(reports).toEqual([true, false]);
    }
  });

  it("is in use again when the owner comes back within the two minutes", () => {
    touch();
    focused = false;
    window.dispatchEvent(new Event("blur"));
    vi.advanceTimersByTime(5_000);
    focused = true;
    window.dispatchEvent(new Event("focus"));
    expect(reports).toEqual([true, false, true]);
  });
});
