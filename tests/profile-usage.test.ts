import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SubscriptionProfileMonitor } from "../src/agent/subscription-profiles.js";
import { profileQuotaReading, profileUsageReport, profileUsageViews } from "../src/agent/profile-usage.js";
import { LimitsLog, newestOAuthSampleAt, readLatestLimitSample, readQuotaGateReading } from "../src/usage/limits-log.js";
import { profileWebUsage } from "../src/web/usage.js";

const primary = { name: "primary", configDir: "/private/test-primary" };
const backup = { name: "backup", configDir: "/private/test-backup" };
const now = Date.parse("2026-05-02T19:00:00Z");
const reset = now + 300_000;
const both = (five: number, week: number) => ({
  fiveHour: { percent: five, resetsAt: reset }, weekly: { percent: week, resetsAt: reset + 1_000_000 },
});
const profiles = (a?: ReturnType<typeof both>, b?: ReturnType<typeof both>) =>
  new SubscriptionProfileMonitor([primary, backup], { now: () => now, read: async (p) => (p === primary ? a : b) ?? {} });

describe("usage across the owner's Claude profiles", () => {
  afterEach(() => vi.useRealTimers());

  it("shows both quotas and selects a rested backup in the owner report, web and task gate", async () => {
    vi.useFakeTimers({ now });
    const monitor = profiles(both(13, 100), both(14, 21));
    await monitor.refresh();
    expect(profileUsageReport(monitor)).toMatch(/primary · limit reached[\s\S]*13%[\s\S]*100%[\s\S]*backup · next turn[\s\S]*14%[\s\S]*21%/);
    expect(profileQuotaReading(monitor)).toEqual({ window: "weekly", percent: 21, resetsAt: reset + 1_000_000 });
    const refresh = vi.spyOn(monitor, "refresh");
    const get = profileWebUsage(monitor);
    const data = await get();
    expect(refresh).not.toHaveBeenCalled();
    expect(data.profiles?.map((p) => [p.name, p.selected, p.windows.map((w) => w.percent)])).toEqual([
      ["primary", false, [13, 100]], ["backup", true, [14, 21]],
    ]);
    expect(JSON.stringify(data)).not.toContain("/private");
    // On the server's clock: the page moves it onto its own (web-usage-card.test.ts).
    expect(data.serverNow).toBe(now);
    expect(data.profiles?.[0].windows[0].resetsAt).toBe(reset);
    await get(true); await get(true);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("distinguishes unknown from full and waits for the earliest profile that could recover", async () => {
    const unknown = profiles(undefined, both(10, 12));
    await unknown.refresh();
    expect(profileUsageReport(unknown)).toContain("primary · usage unknown");
    // An unreadable primary does not block: new work goes to the readable account.
    expect(profileQuotaReading(unknown)).toEqual({ window: "weekly", percent: 12, resetsAt: reset + 1_000_000 });
    expect(profileUsageViews(unknown)[0].windows[0].percent).toBeNull();
    const full = profiles(both(100, 100), both(100, 80));
    await full.refresh();
    expect(profileQuotaReading(full)).toEqual({ window: "five_hour", percent: 100, resetsAt: reset });
  });

  it("persists named observations, excludes private paths, and separates them from a single login's quota history", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tomo-profile-usage-"));
    try {
      const log = new LimitsLog(dir, () => now);
      const monitor = profiles(both(100, 88), both(19, 38));
      await monitor.refresh();
      await log.recordOAuthUsage({ five_hour: { utilization: 99 } });
      await log.recordProfiles(profileUsageViews(monitor));
      await log.recordProfiles(profileUsageViews(monitor));
      const history = await readFile(log.path, "utf8");
      expect(history.trim().split("\n")).toHaveLength(2);
      expect(history).not.toContain("/private");
      expect(readLatestLimitSample(log.path)?.profiles?.map((p) => p.name)).toEqual(["primary", "backup"]);
      expect(readLatestLimitSample(log.path)?.windows.map((w) => w.percent)).toEqual([19, 38]);
      expect(readQuotaGateReading(log.path, now)).toBeUndefined();
      expect(newestOAuthSampleAt(log.path)).toBeUndefined();
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
