import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Agent } from "../src/agent.js";
import { config } from "../src/config.js";
import { staleWindowMs } from "../src/cron/schedule.js";
import { CronScheduler, OWNER_REPORT_RETRY_MS } from "../src/cron/scheduler.js";
import { closeCronStoreConnections, CronStore } from "../src/cron/store.js";
import type { CronJob } from "../src/cron/types.js";
import { formatDateTime } from "../src/i18n/index.js";
import { addAt, tick, waitFor, type NewJob } from "./helpers/cron.js";

vi.mock("../src/logger.js", () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const TEST_DIR = mkdtempSync(join(tmpdir(), "tomo-test-cron-stale-"));
afterAll(() => rmSync(TEST_DIR, { recursive: true, force: true }));
const TEST_PATH = join(TEST_DIR, "data", "tomo.db");
const MIN = 60_000;
const HOUR = 60 * MIN;
const START = Date.parse("2026-06-10T12:00:00Z");

/** One process lifetime of Tomo: a scheduler over the same database, and what it fired and told the owner. */
function boot(opts: { turn?: () => Promise<boolean>; delivered?: boolean } = {}) {
  const fired = vi.fn(opts.turn ?? (async () => true));
  const told: string[] = [];
  const notifyOwner = vi.fn(async (text: string) => { told.push(text); return opts.delivered ?? true; });
  const agent: Partial<Agent> = { handleCronMessage: fired, notifyOwner };
  const scheduler = new CronScheduler(agent as Agent, new CronStore(TEST_PATH));
  return { fired, told, notifyOwner, poll: () => tick(scheduler) };
}
const job = (): CronJob | undefined => new CronStore(TEST_PATH).list()[0];
/** The owner report runs beside the tick; give it time to finish (or not to come). */
const settle = () => new Promise((r) => setTimeout(r, 15));

describe("a one-shot missed while Tomo was down", () => {
  const locale = config.locale;
  beforeEach(() => {
    mkdirSync(TEST_DIR, { recursive: true });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(START);
  });
  afterEach(() => {
    config.locale = locale;
    vi.useRealTimers();
    closeCronStoreConnections();
    rmSync(TEST_DIR, { recursive: true, force: true });
  });

  /** Due an hour from START, then Tomo comes back `lateBy` after that. */
  const missedBy = (lateBy: number, over: Partial<NewJob> = {}) => {
    addAt(new CronStore(TEST_PATH), HOUR, { name: "call", message: "call the dentist", ...over });
    vi.setSystemTime(START + HOUR + lateBy);
  };

  it.each<[string, number, number | undefined, boolean]>([
    ["exactly at the default window", 2 * HOUR, undefined, true],
    ["one ms past the default window", 2 * HOUR + 1, undefined, false],
    ["a day late", 24 * HOUR, undefined, false],
    ["a month late with the window off", 30 * 24 * HOUR, 0, true],
    ["inside a longer window", 5 * HOUR, 6 * HOUR, true],
    ["outside a longer window", 6 * HOUR + 1, 6 * HOUR, false],
    ["outside a shorter window", 11 * MIN, 10 * MIN, false],
    // The scan runs every 30 s: a window under that must not skip an on-time job.
    ["on time, with a window shorter than the scan", 29_000, 1_000, true],
  ])("%s", async (_name, lateBy, staleAfterMs, fires) => {
    missedBy(lateBy, staleAfterMs === undefined ? {} : { staleAfterMs });
    const tomo = boot();
    await tomo.poll();
    await settle();
    expect(tomo.fired).toHaveBeenCalledTimes(fires ? 1 : 0);
    expect(tomo.told).toHaveLength(fires ? 0 : 1);
    if (fires) expect(job()).toBeUndefined();
    else expect(job()).toMatchObject({ enabled: false, nextRunAt: null, lastStatus: null, lastSkippedAt: Date.now() });
  });

  it.each([
    ["en" as const, "A scheduled one-time task was missed", "was due"],
    ["zh-Hans" as const, "一次性定时任务错过的时间超过了补跑窗口", "原定"],
  ])("names the job and when it was due (%s), once, across restarts", async (language, headline, due) => {
    config.locale = language;
    missedBy(24 * HOUR);
    const first = boot();
    await first.poll();
    await waitFor(() => expect(job()!.skipNotice ?? null).toBeNull());
    expect(first.told).toHaveLength(1);
    expect(first.told[0]).toContain(headline);
    expect(first.told[0]).toContain(`${due} ${formatDateTime(START + HOUR)}`);
    expect(first.told[0]).toMatch(/call.*call the dentist/);

    vi.setSystemTime(Date.now() + OWNER_REPORT_RETRY_MS);
    await first.poll();
    const second = boot();
    await second.poll();
    await settle();
    expect(first.told).toHaveLength(1);
    expect(second.told).toHaveLength(0);
    expect(second.fired).not.toHaveBeenCalled();
  });

  it("a notice that could not be delivered is sent after the next restart", async () => {
    missedBy(24 * HOUR);
    const offline = boot({ delivered: false });
    await offline.poll();
    await settle();
    expect(job()!.skipNotice).toMatchObject({ dueAt: START + HOUR });
    const online = boot();
    await online.poll();
    await waitFor(() => expect(online.told).toHaveLength(1));
    expect(online.fired).not.toHaveBeenCalled();
  });

  it("turned back on, it runs at the next poll, and a notice not yet sent is dropped", async () => {
    missedBy(24 * HOUR);
    await boot({ delivered: false }).poll();
    await settle();
    new CronStore(TEST_PATH).setEnabled(job()!.id, true);
    const tomo = boot();
    await tomo.poll();
    await settle();
    expect(tomo.fired).toHaveBeenCalledTimes(1);
    expect(tomo.told).toHaveLength(0);
    expect(job()).toBeUndefined();
  });

  it("run after all and kept (once: false), it no longer reads as skipped", async () => {
    missedBy(24 * HOUR, { deleteAfterRun: false });
    await boot().poll();
    await settle();
    expect(job()!.lastSkippedAt).toBeGreaterThan(0);
    new CronStore(TEST_PATH).setEnabled(job()!.id, true);
    await boot().poll();
    expect(job()).toMatchObject({ enabled: false, lastStatus: "ok", lastSkippedAt: null });
  });

  it("a sub-session's check-back still wakes its task, however late, unless it was given a window", async () => {
    missedBy(24 * HOUR, { sessionKey: "task:s1" });
    const tomo = boot();
    await tomo.poll();
    expect(tomo.fired).toHaveBeenCalledTimes(1);
    vi.setSystemTime(START);
    missedBy(24 * HOUR, { sessionKey: "task:s1", staleAfterMs: HOUR });
    const again = boot();
    await again.poll();
    expect(again.fired).not.toHaveBeenCalled();
  });

  it("a run still going when its window ends is not skipped under itself", async () => {
    missedBy(0);
    let finish = (_ok: boolean): void => {};
    const tomo = boot({ turn: () => new Promise((resolve) => { finish = resolve; }) });
    const running = tomo.poll();
    await waitFor(() => expect(tomo.fired).toHaveBeenCalledTimes(1));
    vi.setSystemTime(Date.now() + 3 * HOUR);
    await tomo.poll();
    await settle();
    expect(job()).toMatchObject({ enabled: true });
    expect(tomo.told).toHaveLength(0);
    finish(true);
    await running;
    expect(tomo.fired).toHaveBeenCalledTimes(1);
    expect(job()).toBeUndefined();
  });

  it("a failed run's retry is not a missed run: it still comes, however late Tomo is back", async () => {
    missedBy(0);
    await boot({ turn: async () => false }).poll();
    expect(job()).toMatchObject({ enabled: true, retryCount: 1 });
    vi.setSystemTime(Date.now() + 24 * HOUR);
    const tomo = boot();
    await tomo.poll();
    await settle();
    expect(tomo.fired).toHaveBeenCalledTimes(1);
    expect(tomo.told).toHaveLength(0);
  });

  it.each([
    ["a restart right after runs it", 5 * MIN, true],
    ["a day down after it does not", 24 * HOUR, false],
  ])("a run shutdown refused after a long wait for a busy session: %s", async (_name, down, fires) => {
    missedBy(0);
    const store = new CronStore(TEST_PATH);
    const { id } = job()!;
    const runId = store.markStarted(id, Date.now())!;
    vi.setSystemTime(Date.now() + 3 * HOUR);
    store.rollbackStarted(id, runId, { lastStartedAt: null, interruptedAt: null, lastStatus: null });
    vi.setSystemTime(Date.now() + down);
    const tomo = boot();
    await tomo.poll();
    expect(tomo.fired).toHaveBeenCalledTimes(fires ? 1 : 0);
  });

  it.each([
    // 00:30 → 03:30 on the wall, two hours of real time.
    ["spring forward", "2026-03-08T04:00:00Z", "30 0 8 3 *", "2026-03-08T05:30:00Z", "2026-03-08T07:30:00Z"],
    // 00:30 → 01:30 (the second one) on the wall, two hours of real time.
    ["fall back", "2026-11-01T04:00:00Z", "30 0 1 11 *", "2026-11-01T04:30:00Z", "2026-11-01T06:30:00Z"],
  ])("the window is real time across a DST change (%s)", async (_name, created, expr, due, edge) => {
    vi.setSystemTime(Date.parse(created));
    const add = () => new CronStore(TEST_PATH).add({
      name: "dst", message: "x", sessionKey: "dm:alice", deleteAfterRun: true, schedule: { kind: "cron", expr, tz: "America/New_York" },
    });
    expect(add().nextRunAt).toBe(Date.parse(due));
    vi.setSystemTime(Date.parse(edge));
    const inside = boot();
    await inside.poll();
    expect(inside.fired).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.parse(created));
    add();
    vi.setSystemTime(Date.parse(edge) + 1);
    const outside = boot();
    await outside.poll();
    expect(outside.fired).not.toHaveBeenCalled();
    expect(job()).toMatchObject({ enabled: false, nextRunAt: null });
  });

  it("reports the window it applies", () => {
    expect(staleWindowMs({ schedule: { kind: "at", at: "2026-06-10T13:00Z" }, deleteAfterRun: true, staleAfterMs: 1_000 })).toBe(MIN);
    expect(staleWindowMs({ schedule: { kind: "at", at: "2026-06-10T13:00Z" }, deleteAfterRun: true, staleAfterMs: 0 })).toBe(0);
    expect(staleWindowMs({ schedule: { kind: "every", everyMs: HOUR }, deleteAfterRun: false, staleAfterMs: 1_000 })).toBe(1_000);
  });
});
