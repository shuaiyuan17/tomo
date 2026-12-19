import { describe, expect, it, vi } from "vitest";
import { fetchUsage, usageWindows, type UsageResult } from "../src/agent/usage.js";
import { USAGE_BACKOFF_MAX_MS, USAGE_BACKOFF_MIN_MS, USAGE_DEADLINE_MS, USAGE_FAILURE_TTL_MS, USAGE_REFRESH_MIN_MS, USAGE_TIMEOUT_RETRY_MS, USAGE_TTL_MS, UsageCache } from "../src/web/usage.js";
import { USAGE_RPC_TIMEOUT_MS } from "../src/web/protocol.js";
import { SOCKET_TIMEOUT_MS } from "../src/web/http.js";
import { formatSpan, isWarn, localizeUsage, nextUsageDelay, planName, RequestGate, USAGE_MARGIN_MS, USAGE_MIN_GAP_MS, USAGE_RETRY_MS, resetLabel, splitWindows, updatedLabel, usageNotice, windowTitle } from "../web/src/usage.js";
import type { WebUsage, WebUsageWindow } from "../src/web/protocol.js";

const NOW = Date.parse("2026-07-27T22:36:00.000Z");
const CREDS = { claudeAiOauth: { accessToken: "test-token", expiresAt: NOW + 3_600_000, subscriptionType: "max_20x" } };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("fetchUsage (the reader /usage uses) classifies failures", () => {
  const run = (deps: Parameters<typeof fetchUsage>[0]) => fetchUsage({ now: () => NOW, loadCredentials: async () => CREDS, ...deps });
  it("ok, with the plan", async () => {
    const result = await run({ fetchImpl: async () => json({ five_hour: { utilization: 10 } }) });
    expect(result).toMatchObject({ ok: true, subscriptionType: "max_20x" });
  });
  it.each([
    ["api_key", { authMethod: "api-key" as const }],
    ["no_token", { loadCredentials: async () => ({}) }],
    ["network", { fetchImpl: async () => { throw new Error("socket"); } }],
    ["http_error", { fetchImpl: async () => json({}, 500) }],
    ["unauthorized", { fetchImpl: async () => json({}, 403) }],
    ["bad_response", { fetchImpl: async () => new Response("not json", { status: 200 }) }],
    ["timeout", { fetchImpl: async () => { const e = new Error("t"); e.name = "TimeoutError"; throw e; } }],
  ])("%s", async (reason, deps) => {
    const result = await run(deps as never);
    expect(result).toMatchObject({ ok: false, reason });
  });
});

describe("usageWindows", () => {
  it("prefers the limits array, sorted session → weekly, scoped rows flagged", () => {
    const windows = usageWindows({ limits: [
      { kind: "weekly_scoped", group: "weekly", percent: 61, resets_at: "2026-08-01T00:00:00Z", scope: { model: { display_name: "Opus" } }, is_active: true },
      { kind: "session", group: "session", percent: 42, resets_at: "2026-07-28T01:00:00Z", severity: "normal" },
      { kind: "weekly_all", group: "weekly", percent: 85, severity: "warning" },
      "junk" as never,
    ] });
    expect(windows.map((w) => [w.label, w.group, w.scoped, w.percent, w.elevated])).toEqual([
      ["Session (5h)", "session", false, 42, false], ["Weekly · Opus", "weekly", true, 61, false], ["Weekly (all)", "weekly", false, 85, true]]);
    expect(windows[0].resetsAt).toBe(Date.parse("2026-07-28T01:00:00Z"));
  });
  it("falls back to the legacy windows, and tolerates garbage", () => {
    expect(usageWindows({ five_hour: { utilization: 2.6, resets_at: "bad" }, seven_day_opus: { utilization: "x" as never } }).map((w) => [w.id, w.percent, w.resetsAt, w.scoped]))
      .toEqual([["five_hour", 2.6, null, false], ["seven_day_opus", null, null, true]]);
    expect(usageWindows(null)).toEqual([]);
  });
});

describe("UsageCache", () => {
  const ok = (percent: number): UsageResult => ({ ok: true, data: { five_hour: { utilization: percent } } });
  it("serves from cache for 10 minutes; refresh is debounced to once per 30 s; one request at a time", async () => {
    let now = 0, calls = 0;
    const cache = new UsageCache(async () => { calls++; return ok(calls * 10); }, () => now);
    const [a, b] = await Promise.all([cache.get(), cache.get()]);
    expect(calls).toBe(1);
    expect(a).toMatchObject({ state: "ok", windows: [{ percent: 10 }] });
    expect(b).toEqual(a);
    now += USAGE_REFRESH_MIN_MS - 1;
    expect((await cache.get(true)).windows[0].percent).toBe(10); // debounced
    expect(calls).toBe(1);
    now += 1;
    expect((await cache.get(true)).windows[0].percent).toBe(20);
    now += USAGE_TTL_MS - 1;
    expect((await cache.get()).windows[0].percent).toBe(20);
    now += 1;
    expect((await cache.get()).windows[0].percent).toBe(30);
  });
  it("names each failure, keeps the last good windows as stale, and says empty when there are none", async () => {
    let now = 0;
    const results: UsageResult[] = [ok(40), { ok: false, reason: "network", message: "m" }, { ok: true, data: {} }];
    const cache = new UsageCache(async () => results.shift()!, () => now);
    await cache.get();
    now += USAGE_REFRESH_MIN_MS;
    const failed = await cache.get(true);
    expect(failed).toMatchObject({ state: "network", stale: true, windows: [{ percent: 40 }], updatedAt: 0, fetchedAt: USAGE_REFRESH_MIN_MS });
    now += USAGE_REFRESH_MIN_MS;
    expect(await cache.get(true)).toMatchObject({ state: "empty", windows: [] });
    const fresh = new UsageCache(async () => ({ ok: false, reason: "no_token", message: "no" }), () => 0);
    expect(await fresh.get()).toMatchObject({ state: "no_token", windows: [], updatedAt: null });
  });
});

describe("usage deadlines", () => {
  it("the daemon deadline < the RPC deadline < the HTTP socket timeout", () => {
    expect(USAGE_DEADLINE_MS).toBeLessThan(USAGE_RPC_TIMEOUT_MS);
    expect(USAGE_RPC_TIMEOUT_MS).toBeLessThanOrEqual(25_000);
    expect(USAGE_RPC_TIMEOUT_MS).toBeLessThan(SOCKET_TIMEOUT_MS);
  });
  it("a slow read answers 'timeout' at the deadline, then lands in the cache", async () => {
    vi.useFakeTimers({ now: 0 });
    try {
      let finish!: (r: UsageResult) => void;
      const cache = new UsageCache(() => new Promise<UsageResult>((r) => { finish = r; }), () => Date.now());
      const pending = cache.get();
      await vi.advanceTimersByTimeAsync(USAGE_DEADLINE_MS);
      const late = await pending;
      expect(late).toMatchObject({ state: "timeout", windows: [] });
      expect(late.expiresAt).toBe(USAGE_DEADLINE_MS + USAGE_TIMEOUT_RETRY_MS);
      finish({ ok: true, data: { five_hour: { utilization: 33 } } });
      await vi.advanceTimersByTimeAsync(0);
      expect(await cache.get()).toMatchObject({ state: "ok", windows: [{ percent: 33 }], expiresAt: USAGE_DEADLINE_MS + USAGE_TTL_MS });
    } finally { vi.useRealTimers(); }
  });
});

describe("failed reads and request ordering", () => {
  it("the server caches a failed read as long as a good one, never shorter", async () => {
    expect(USAGE_FAILURE_TTL_MS).toBeGreaterThanOrEqual(USAGE_TTL_MS);
    let now = 0, calls = 0;
    const cache = new UsageCache(async () => { calls++; return { ok: false, reason: "network", message: "m" }; }, () => now);
    const first = await cache.get();
    expect(first.expiresAt).toBe(USAGE_FAILURE_TTL_MS);
    now = USAGE_FAILURE_TTL_MS - 1; await cache.get();
    expect(calls).toBe(1);
    now = USAGE_FAILURE_TTL_MS; await cache.get();
    expect(calls).toBe(2);
  });
  it("the card asks again about a failed read when the server's cache of it expires, not sooner", () => {
    const failedAnswer: WebUsage = { state: "http_error", windows: [], fetchedAt: 0, updatedAt: null, nextRefreshAt: 0, expiresAt: 10 * 60_000, serverNow: 0 };
    expect(nextUsageDelay({ usage: failedAnswer, failed: false, lastAttemptAt: 0 }, 0)).toBe(10 * 60_000 + USAGE_MARGIN_MS);
  });
  it("a 429 backs the endpoint off, a forced refresh too: never less than the cache, doubled each time in a row up to 30 minutes, or Retry-After within that; a good read ends it", async () => {
    let now = 0, calls = 0;
    const results: UsageResult[] = [];
    const limited = (retryAfterMs?: number): UsageResult => ({ ok: false, reason: "http_error", message: "429", render: () => "429" as never, rateLimited: retryAfterMs === undefined ? {} : { retryAfterMs } });
    const cache = new UsageCache(async () => { calls++; return results.shift()!; }, () => now);
    const backedOff = async (ms: number) => {
      const start = now;
      expect((await cache.get(true)).expiresAt - start).toBe(ms);
      const seen = calls;
      now = start + ms - 1;
      await cache.get(true);
      expect(calls, "asked inside the backoff").toBe(seen);
      now = start + ms;
    };
    // A 429 never makes the card or the daemon ask sooner than a good read would.
    expect(USAGE_BACKOFF_MIN_MS).toBeGreaterThanOrEqual(USAGE_TTL_MS);
    results.push(limited()); await backedOff(10 * 60_000);
    results.push(limited()); await backedOff(20 * 60_000);
    results.push(limited()); await backedOff(USAGE_BACKOFF_MAX_MS);
    results.push(limited(3 * 3_600_000)); await backedOff(USAGE_BACKOFF_MAX_MS);
    results.push({ ok: true, data: { five_hour: { utilization: 5 } } }); expect(await cache.get(true)).toMatchObject({ state: "ok", expiresAt: now + USAGE_TTL_MS });
    now += USAGE_TTL_MS;
    results.push(limited(15 * 60_000)); await backedOff(15 * 60_000);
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
    const local = localizeUsage(answer({ serverNow: 2 * 60_000, expiresAt: USAGE_TTL_MS }), 2 * 60_000);
    expect(nextUsageDelay({ usage: local, failed: false, lastAttemptAt: 2 * 60_000 }, 2 * 60_000)).toBe(8 * 60_000 + USAGE_MARGIN_MS);
    expect(nextUsageDelay({ usage: answer({ expiresAt: 30_000 }), failed: false, lastAttemptAt: 0 }, 0)).toBe(30_000 + USAGE_MARGIN_MS);
    // The server keeps the endpoint to one read in ten minutes, whatever the pages ask.
    expect(USAGE_TTL_MS).toBe(10 * 60_000);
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
    const states: WebUsage["state"][] = ["empty", "api_key", "no_token", "credentials_unreadable", "token_expired", "refresh_pending", "unauthorized", "network", "timeout", "http_error", "bad_response", "unavailable"];
    const notices = states.map((state) => usageNotice({ ...base, state }));
    expect(new Set(notices).size).toBe(states.length);
    expect(usageNotice({ ...base, state: "ok" })).toBeUndefined();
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
