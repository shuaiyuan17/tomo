import { describe, expect, it, vi } from "vitest";
import { fetchUsage, usageWindows, type UsageResult } from "../src/agent/usage.js";
import { USAGE_BACKOFF_MAX_MS, USAGE_BACKOFF_MIN_MS, USAGE_DEADLINE_MS, USAGE_FAILURE_TTL_MS, USAGE_REFRESH_MIN_MS, USAGE_TIMEOUT_RETRY_MS, USAGE_TTL_MS, UsageCache } from "../src/web/usage.js";
import { USAGE_RPC_TIMEOUT_MS } from "../src/web/protocol.js";
import { SOCKET_TIMEOUT_MS } from "../src/web/http.js";

const NOW = Date.parse("2026-07-27T22:36:00.000Z");
const CREDS = { claudeAiOauth: { accessToken: "test-token", expiresAt: NOW + 3_600_000, subscriptionType: "max_20x" } };
/** A failed read as the reader returns one (`render` is the localized message; nothing here reads it). */
const failure = (reason: Extract<UsageResult, { ok: false }>["reason"], message: string): UsageResult => ({ ok: false, reason, message, render: () => message as never });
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
    const results: UsageResult[] = [ok(40), failure("network", "m"), { ok: true, data: {} }];
    const cache = new UsageCache(async () => results.shift()!, () => now);
    await cache.get();
    now += USAGE_REFRESH_MIN_MS;
    const failed = await cache.get(true);
    expect(failed).toMatchObject({ state: "network", stale: true, windows: [{ percent: 40 }], updatedAt: 0, fetchedAt: USAGE_REFRESH_MIN_MS });
    now += USAGE_REFRESH_MIN_MS;
    expect(await cache.get(true)).toMatchObject({ state: "empty", windows: [] });
    const fresh = new UsageCache(async () => failure("no_token", "no"), () => 0);
    expect(await fresh.get()).toMatchObject({ state: "no_token", windows: [], updatedAt: null });
  });
});

describe("usage deadlines", () => {
  it("the server keeps the endpoint to one read in ten minutes, whatever the pages ask", () => {
    expect(USAGE_TTL_MS).toBe(10 * 60_000);
  });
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

describe("failed reads", () => {
  it("the server caches a failed read as long as a good one, never shorter", async () => {
    expect(USAGE_FAILURE_TTL_MS).toBeGreaterThanOrEqual(USAGE_TTL_MS);
    let now = 0, calls = 0;
    const cache = new UsageCache(async () => { calls++; return failure("network", "m"); }, () => now);
    const first = await cache.get();
    expect(first.expiresAt).toBe(USAGE_FAILURE_TTL_MS);
    now = USAGE_FAILURE_TTL_MS - 1; await cache.get();
    expect(calls).toBe(1);
    now = USAGE_FAILURE_TTL_MS; await cache.get();
    expect(calls).toBe(2);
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
});
