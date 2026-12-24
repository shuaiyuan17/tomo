import { describe, expect, it } from "vitest";
import { paceLabel, runsOutIn, formatSpan, isWarn, localizeUsage, nextUsageDelay, planName, RequestGate, USAGE_MARGIN_MS, USAGE_MIN_GAP_MS, USAGE_RETRY_MS, resetLabel, splitWindows, updatedLabel, usageNotice, windowTitle } from "../web/src/usage.js";
import type { WebUsage, WebUsageWindow } from "../src/web/protocol.js";

/** The server's cache of a good read (USAGE_TTL_MS, pinned in web-usage.test.ts). */
const SERVER_TTL_MS = 10 * 60_000;

describe("failed reads and request ordering", () => {
  it("the card asks again about a failed read when the server's cache of it expires, not sooner", () => {
    const failedAnswer: WebUsage = { state: "http_error", windows: [], fetchedAt: 0, updatedAt: null, nextRefreshAt: 0, expiresAt: 10 * 60_000, serverNow: 0 };
    expect(nextUsageDelay({ usage: failedAnswer, failed: false, lastAttemptAt: 0 }, 0)).toBe(10 * 60_000 + USAGE_MARGIN_MS);
  });
  it("one request at a time; only the latest answer counts", () => {
    const gate = new RequestGate();
    const a = gate.begin()!;
    expect(gate.begin()).toBeNull();
    gate.supersede();
    const b = gate.begin()!;
    expect([gate.current(a), gate.current(b)]).toEqual([false, true]);
    gate.end();
    expect(gate.begin()).not.toBeNull();
  });
});

describe("Plan usage scheduling", () => {
  const answer = (o: Partial<WebUsage>): WebUsage => ({ state: "ok", windows: [], fetchedAt: 0, updatedAt: 0, nextRefreshAt: 0, expiresAt: 0, serverNow: 0, ...o });
  it("asks again at the server's expiry plus a margin, never on a clock of its own", () => {
    // The server's cache was filled 2 minutes before this request: it expires in 8.
    const local = localizeUsage(answer({ serverNow: 2 * 60_000, expiresAt: SERVER_TTL_MS }), 2 * 60_000);
    expect(nextUsageDelay({ usage: local, failed: false, lastAttemptAt: 2 * 60_000 }, 2 * 60_000)).toBe(8 * 60_000 + USAGE_MARGIN_MS);
    expect(nextUsageDelay({ usage: answer({ expiresAt: 30_000 }), failed: false, lastAttemptAt: 0 }, 0)).toBe(30_000 + USAGE_MARGIN_MS);
  });
  it("moves each profile's windows and reading onto the browser's clock too", () => {
    const window: WebUsageWindow = { id: "w", label: "5-hour", group: "session", scoped: false, percent: 13, resetsAt: 1_300_000, active: true, elevated: false };
    const local = localizeUsage(answer({ serverNow: 1_000_000, profiles: [{ name: "primary", selected: true, state: "available", observedAt: 990_000, windows: [window] }] }), 1_009_000);
    expect(local.profiles?.[0]).toMatchObject({ observedAt: 999_000, windows: [{ resetsAt: 1_309_000 }] });
  });
  it.each([60_000, -60_000])("is unaffected by a browser clock off by %i ms", (skew) => {
    const server = 1_000_000;
    const browser = server + skew;
    const local = localizeUsage(answer({ serverNow: server, expiresAt: server + 600_000, updatedAt: server - 120_000,
      windows: [{ id: "s", label: "Session (5h)", group: "session", scoped: false, percent: 1, resetsAt: server + 3_600_000, active: false, elevated: false }] }), browser);
    expect(nextUsageDelay({ usage: local, failed: false, lastAttemptAt: browser }, browser)).toBe(600_000 + USAGE_MARGIN_MS);
    expect(nextUsageDelay({ usage: { ...local, expiresAt: local.expiresAt - 600_000 + 20_000 }, failed: false, lastAttemptAt: browser }, browser)).toBe(20_000 + USAGE_MARGIN_MS);
    expect(updatedLabel(local.updatedAt, browser)).toBe("Updated 2m ago");
    expect(resetLabel(local.windows[0], browser)).toBe("Resets in 1h 0m");
  });
  it("a tab back after the expiry reads at once; before it, waits only until then", () => {
    const usage = answer({ expiresAt: 1_000 });
    expect(nextUsageDelay({ usage, failed: false, lastAttemptAt: 0 }, 50_000)).toBe(0);
    expect(nextUsageDelay({ usage: answer({ expiresAt: 100_000 }), failed: false, lastAttemptAt: 0 }, 50_000)).toBe(50_000 + USAGE_MARGIN_MS);
    expect(nextUsageDelay({ usage: answer({ expiresAt: 40_000 }), failed: false, lastAttemptAt: 0 }, 30_000)).toBe(10_000 + USAGE_MARGIN_MS);
  });
  it("never asks again sooner than the minimum gap, even if the cache already expired", () => {
    expect(nextUsageDelay({ usage: answer({ expiresAt: 0 }), failed: false, lastAttemptAt: 10_000 }, 10_000)).toBe(USAGE_MIN_GAP_MS);
  });
  it("after a failure: 60 s after that attempt; a tab back later than that retries at once", () => {
    expect(nextUsageDelay({ failed: true, lastAttemptAt: 0 }, 0)).toBe(USAGE_RETRY_MS);
    expect(nextUsageDelay({ failed: true, lastAttemptAt: 0 }, 45_000)).toBe(USAGE_RETRY_MS - 45_000);
    expect(nextUsageDelay({ usage: answer({ expiresAt: 1e12 }), failed: true, lastAttemptAt: 0 }, 5 * 60_000)).toBe(0);
  });
});

describe("Plan usage card helpers", () => {
  const w = (o: Partial<WebUsageWindow>): WebUsageWindow => ({ id: "x", label: "Weekly · Opus", group: "weekly", scoped: true, percent: 10, resetsAt: null, active: false, elevated: false, ...o });
  it("warns at 80% or an elevated severity; splits and titles windows", () => {
    expect([isWarn(w({ percent: 79.9 })), isWarn(w({ percent: 80 })), isWarn(w({ percent: 5, elevated: true })), isWarn(w({ percent: null }))]).toEqual([false, true, true, false]);
    const list = [w({ id: "s", group: "session", scoped: false, label: "Session (5h)" }), w({ id: "d", scoped: false, label: "Weekly (all)" }), w({ id: "o" })];
    expect(splitWindows(list).main.map(windowTitle)).toEqual(["5-hour", "7-day"]);
    expect(splitWindows(list).scoped.map(windowTitle)).toEqual(["Opus"]);
  });
  it("formats resets and freshness", () => {
    expect([formatSpan(0), formatSpan(30_000), formatSpan(47 * 60_000), formatSpan(134 * 60_000), formatSpan((4 * 24 + 6) * 3_600_000)]).toEqual(["now", "1m", "47m", "2h 14m", "4d 6h"]);
    expect(resetLabel(w({ resetsAt: 1_000 + 134 * 60_000 }), 1_000)).toBe("Resets in 2h 14m");
    expect(resetLabel(w({ resetsAt: null }), 0)).toBeUndefined();
    expect([updatedLabel(null, 0), updatedLabel(0, 59_000), updatedLabel(0, 5 * 60_000), updatedLabel(0, 3 * 3_600_000)])
      .toEqual(["Not updated yet", "Updated just now", "Updated 5m ago", "Updated 3h ago"]);
  });
  it("has a distinct notice per failure", () => {
    const base = { windows: [], fetchedAt: 0, updatedAt: null, nextRefreshAt: 0, expiresAt: 0, serverNow: 0 };
    const states: WebUsage["state"][] = ["empty", "no_token", "credentials_unreadable", "token_expired", "refresh_pending", "unauthorized", "network", "timeout", "http_error", "bad_response", "unavailable"];
    const notices = states.map((state) => usageNotice({ ...base, state }));
    expect(new Set(notices).size).toBe(states.length);
    expect([usageNotice({ ...base, state: "ok" }), usageNotice({ ...base, state: "api_key" })]).toEqual([undefined, undefined]);
  });
});

describe("running out before the reset", () => {
  const H = 3_600_000, WEEK = 7 * 24 * H;
  const week = (percent: number | null, o: Partial<WebUsageWindow> = {}): WebUsageWindow => ({ id: "w", label: "", group: "weekly", scoped: false, percent, resetsAt: WEEK, active: true, elevated: false, ...o });
  /** Read and looked at `hours` into the week. */
  const at = (hours: number, percent: number | null, o?: Partial<WebUsageWindow>) => runsOutIn(week(percent, o), hours * H, hours * H);

  it("projects the pace so far: half gone in a quarter of the week is out in another quarter", () => {
    expect(at(42, 50)! / H).toBeCloseTo(42);
    expect(at(99, 82)! / H).toBeCloseTo(21.73, 1);
  });
  it("says nothing on pace or slower, nor within an hour of the reset", () => {
    expect([at(84, 49), at(84, 50)]).toEqual([undefined, undefined]);
    // 100 hours in: out at 167 h is an hour early, a hair slower is not.
    expect(at(100, 100 * 100 / 167)! / H).toBeCloseTo(67);
    expect(at(100, 100 * 100 / 167.1)).toBeUndefined();
  });
  it("says nothing in the first day, however fast it went", () => {
    expect(at(23.9, 60)).toBeUndefined();
    expect(at(24, 60)! / H).toBeCloseTo(16);
  });
  it("says nothing with nothing used, all of it used, no number, no reset, a reset passed, or another kind of window", () => {
    expect([at(84, 0), at(84, 100), at(84, null), at(84, 90, { resetsAt: null }), at(169, 90), at(84, 90, { group: "session" })]).toEqual(Array(6).fill(undefined));
  });
  it("counts from when the number was read, and stops once that moment has passed", () => {
    expect(runsOutIn(week(50), 42 * H, 52 * H)! / H).toBeCloseTo(32);
    expect(runsOutIn(week(50), 42 * H, 84 * H)).toBeUndefined();
  });
  it("is worded in whole hours up to two days", () => {
    expect([paceLabel(40 * 60_000), paceLabel(21.7 * H), paceLabel(47.9 * H), paceLabel(51 * H)]).toEqual(["40m", "22h", "48h", "2d 3h"]);
  });
});

describe("planName", () => {
  it("reads the plan as a name: first letter up, the rest kept", () => {
    expect(planName("max")).toBe("Max");
    expect(planName("pro")).toBe("Pro");
    expect(planName("Team Premium")).toBe("Team Premium");
    expect(planName("")).toBe("");
  });
});
