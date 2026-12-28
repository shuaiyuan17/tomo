import { afterAll, describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  CronStore,
  CronStoreReadError,
  InvalidScheduleError,
  isInterrupted,
  MAX_INTERRUPT_NOTICE_RUNS,
  importLegacyCronJobs,
  ONE_SHOT_MAX_RETRIES,
  ONE_SHOT_RETRY_DELAY_MS,
} from "../src/cron/store.js";
import type { CronJob } from "../src/cron/types.js";
import { MAX_EVERY_MS, MIN_EVERY_MS, parseScheduleString, unschedulableReason } from "../src/cron/schedule.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readCronJobsSafely } from "../src/cli/cron-errors.js";
import { addAt, addEvery, editJobs } from "./helpers/cron.js";
import { openTomoDb } from "../src/db/index.js";
import { join } from "node:path";
import { tmpdir } from "node:os";


/** The job `setEnabled` hands back; anything else fails the test. */
function enabledJob(result: ReturnType<CronStore["setEnabled"]>): CronJob {
  if (result === undefined || typeof result === "string") throw new Error(`setEnabled returned ${String(result)}`);
  return result;
}

const TEST_DIR = mkdtempSync(join(tmpdir(), "tomo-test-cron-"));
// The root is unique to this run, so nothing else will clean it up.
afterAll(() => rmSync(TEST_DIR, { recursive: true, force: true }));
const TEST_PATH = join(TEST_DIR, "data", "tomo.db");
/** The old jobs file beside it (what an older Tomo, or `tomo db export cron`, writes). */
const LEGACY = join(TEST_DIR, "data", "cron", "jobs.json");
function writeLegacy(contents: string): void {
  mkdirSync(join(TEST_DIR, "data", "cron"), { recursive: true });
  writeFileSync(LEGACY, contents);
}
/** Put these raw records in the database the way an upgrade does: an old jobs file, imported. */
function seedLegacy(file: { version?: number; jobs: unknown[] }): void {
  writeLegacy(JSON.stringify(file));
  importLegacyCronJobs(TEST_PATH);
}

describe("CronStore", () => {
  beforeEach(() => {
    mkdirSync(TEST_DIR, { recursive: true });
  });

  afterEach(() => {
    rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it("rollbackStarted restores what markStarted overwrote and leaves the run un-interrupted", () => {
    const store = new CronStore(TEST_PATH);
    const job = addEvery(store, { name: "r", message: "m" });
    store.markStarted(job.id);
    store.markRun(job.id, "error");
    const before = store.get(job.id)!;
    const prior = { lastStartedAt: before.lastStartedAt ?? null, interruptedAt: null, lastStatus: before.lastStatus };

    const runId = store.markStarted(job.id)!;
    store.rollbackStarted(job.id, runId, prior);

    const after = new CronStore(TEST_PATH).get(job.id)!;
    expect(after.lastStartedAt).toBe(prior.lastStartedAt);
    expect(after.lastStatus).toBe("error");
    expect(after.lastCompletedRunId).toBe(runId);
    expect(isInterrupted(after)).toBe(false);
    const outcome = new CronStore(TEST_PATH).recoverInterrupted();
    expect(outcome.parked).toEqual([]);
    expect(outcome.recurring).toEqual([]);
  });

  it("rollbackStarted is a no-op once another dispatch holds the token", () => {
    const store = new CronStore(TEST_PATH);
    const job = addEvery(store, { name: "r", message: "m" });
    const stale = store.markStarted(job.id)!;
    const current = store.markStarted(job.id)!;
    store.rollbackStarted(job.id, stale, { lastStartedAt: null, interruptedAt: null, lastStatus: null });
    const after = store.get(job.id)!;
    expect(after.lastRunId).toBe(current);
    expect(after.lastCompletedRunId).not.toBe(current);
  });

  it("creates and lists jobs", () => {
    const store = new CronStore(TEST_PATH);
    const job = addEvery(store, { name: "test", message: "hello" });

    expect(job.id).toBeTruthy();
    expect(job.name).toBe("test");
    expect(job.enabled).toBe(true);
    expect(store.list()).toHaveLength(1);
  });

  it("removes jobs", () => {
    const store = new CronStore(TEST_PATH);
    const job = addEvery(store, { name: "test", message: "hello" });

    expect(store.remove(job.id)).toBe(true);
    expect(store.list()).toHaveLength(0);
    expect(store.remove("nonexistent")).toBe(false);
  });

  it("finds due jobs", () => {
    const store = new CronStore(TEST_PATH);
    // "every" job with nextRunAt set to the past
    addEvery(store, { name: "overdue", message: "past" });
    addAt(store, 60_000, { name: "future", message: "later" });

    // Persist an overdue nextRunAt directly (getDueJobs reloads from disk)
    editJobs(TEST_PATH, (jobs) => { jobs.find((j) => j.name === "overdue")!.nextRunAt = Date.now() - 1000; });

    const due = store.getDueJobs();
    expect(due).toHaveLength(1);
    expect(due[0].name).toBe("overdue");
  });

  it("does not make a completed `every` job due again immediately", () => {
    const store = new CronStore(TEST_PATH);
    const job = addEvery(store, { name: "hourly", everyMs: 3_600_000 });
    store.markStarted(job.id);
    store.markRun(job.id, "ok");
    expect(store.getDueJobs()).toHaveLength(0);
    expect(store.get(job.id)!.nextRunAt).toBeGreaterThan(Date.now());
  });

  it("refuses to store an interval the scheduler could never honour", () => {
    const store = new CronStore(TEST_PATH);
    for (const everyMs of [0, MIN_EVERY_MS - 1, Number.NaN, MAX_EVERY_MS + 1, 99999999999999 * 86_400_000]) {
      expect(() => addEvery(store, { name: "hot loop", message: "spin", everyMs }), String(everyMs)).toThrow(InvalidScheduleError);
    }
    expect(store.list()).toHaveLength(0);
    // The boundary itself is a legitimate schedule.
    expect(() => addEvery(store, { name: "every 30s", message: "ok", everyMs: MIN_EVERY_MS })).not.toThrow();
  });

  it("imports a hand-edited zero-interval job disabled instead of firing it every poll", () => {
    // What an older CLI or a text editor could leave behind in the old file.
    writeLegacy(JSON.stringify({ version: 1, jobs: [{
      id: "legacy01", name: "legacy", enabled: true, schedule: { kind: "every", everyMs: 0 }, message: "tick",
      sessionKey: "dm:alice", deleteAfterRun: false, createdAt: 1, nextRunAt: Date.now() - 1000, lastRunAt: null, lastStatus: null,
    }] }));
    importLegacyCronJobs(TEST_PATH);

    const reopened = new CronStore(TEST_PATH);
    expect(reopened.getDueJobs()).toHaveLength(0);
    const held = reopened.get("legacy01")!;
    expect(held.enabled).toBe(false);
    expect(held.nextRunAt).toBeNull();
    // Re-enabling it refuses, and says why, instead of quietly re-arming a spin.
    expect(reopened.setEnabled("legacy01", true)).toBe("unschedulable");
    expect(unschedulableReason(held.schedule, Date.now())).toMatch(/below the 30s minimum$/);
  });

  it("marks run and updates state", () => {
    const store = new CronStore(TEST_PATH);
    const job = addEvery(store, { name: "recurring" });

    store.markRun(job.id, "ok");
    const updated = store.get(job.id)!;
    expect(updated.lastStatus).toBe("ok");
    expect(updated.lastRunAt).toBeTruthy();
    expect(updated.nextRunAt).toBeGreaterThan(Date.now());
  });

  it("advances 'every' schedules from the scheduled due time, not run completion", () => {
    const store = new CronStore(TEST_PATH);
    const job = addEvery(store);

    // Simulate a run that fired 5s late (poll granularity + a slow agent
    // turn). The next slot must be scheduled-time + interval, so the delay
    // doesn't accumulate as drift run over run.
    const scheduledAt = Date.now() - 5_000;
    editJobs(TEST_PATH, ([j]) => { j.nextRunAt = scheduledAt; });

    store.markRun(job.id, "ok");
    expect(store.get(job.id)!.nextRunAt).toBe(scheduledAt + 60_000);
  });

  it("restarts the 'every' cadence from now when the next slot is already past", () => {
    const store = new CronStore(TEST_PATH);
    const job = addEvery(store);

    // Daemon was down for several intervals: don't burst-fire missed runs.
    const scheduledAt = Date.now() - 300_000;
    editJobs(TEST_PATH, ([j]) => { j.nextRunAt = scheduledAt; });

    const before = Date.now();
    store.markRun(job.id, "ok");
    const next = store.get(job.id)!.nextRunAt!;
    expect(next).toBeGreaterThan(before);
    expect(next).toBeLessThanOrEqual(Date.now() + 60_000);
  });

  it("deletes a one-shot job after a successful run", () => {
    const store = new CronStore(TEST_PATH);
    const job = addAt(store, -1000, { name: "once", message: "fire once" });

    store.markRun(job.id, "ok");
    // deleteAfterRun defaults to true for "at" jobs
    expect(store.get(job.id)).toBeUndefined();
  });

  it("schedules a delayed retry when a one-shot job fails", () => {
    const store = new CronStore(TEST_PATH);
    const job = addAt(store, -1000, { name: "reminder", message: "important reminder" });

    const before = Date.now();
    store.markRun(job.id, "error");

    const updated = store.get(job.id)!;
    expect(updated.enabled).toBe(true);
    expect(updated.lastStatus).toBe("error");
    expect(updated.retryCount).toBe(1);
    expect(updated.nextRunAt).toBeGreaterThanOrEqual(before + ONE_SHOT_RETRY_DELAY_MS);
  });

  it("disables a one-shot job only after exhausting its retries", () => {
    const store = new CronStore(TEST_PATH);
    const job = addAt(store, -1000, { name: "reminder", message: "important reminder" });

    for (let i = 0; i < ONE_SHOT_MAX_RETRIES; i++) {
      store.markRun(job.id, "error");
      expect(store.get(job.id)!.enabled).toBe(true);
    }

    // Final failure: retries exhausted, job is disabled (kept for inspection).
    store.markRun(job.id, "error");
    const final = store.get(job.id)!;
    expect(final.enabled).toBe(false);
    expect(final.nextRunAt).toBeNull();
    expect(final.retryCount).toBe(ONE_SHOT_MAX_RETRIES);
  });

  it("still deletes a one-shot job when a retry succeeds", () => {
    const store = new CronStore(TEST_PATH);
    const job = addAt(store, -1000, { name: "reminder", message: "important reminder" });

    store.markRun(job.id, "error");
    expect(store.get(job.id)!.enabled).toBe(true);

    store.markRun(job.id, "ok");
    expect(store.get(job.id)).toBeUndefined();
  });

  it("does not add retry state to failed recurring jobs", () => {
    const store = new CronStore(TEST_PATH);
    const job = addEvery(store);

    store.markRun(job.id, "error");
    const updated = store.get(job.id)!;
    // The next scheduled run IS the retry for recurring jobs.
    expect(updated.enabled).toBe(true);
    expect(updated.retryCount).toBeUndefined();
    expect(updated.nextRunAt).toBeGreaterThan(Date.now());
  });

  // A one-shot is deleted once it ran, a recurring job kept; an explicit value
  // wins either way (a cron pattern meant to fire once, an `at` job kept as a
  // record).
  it.each([
    ["at", undefined, true],
    ["cron", undefined, false],
    ["every", undefined, false],
    ["at", false, false],
    ["cron", true, true],
  ] as const)("deleteAfterRun for a %s schedule given %s is %s", (kind, explicit, expected) => {
    const store = new CronStore(TEST_PATH);
    const schedule = kind === "at" ? { kind, at: new Date(Date.now() + 60_000).toISOString() }
      : kind === "cron" ? { kind, expr: "0 9 * * *" }
      : { kind, everyMs: 60_000 };
    const job = store.add({
      name: `${kind}-${explicit}`,
      schedule,
      message: "x",
      sessionKey: "dm:alice",
      ...(explicit === undefined ? {} : { deleteAfterRun: explicit }),
    });
    expect(job.deleteAfterRun).toBe(expected);
    expect(new CronStore(TEST_PATH).get(job.id)!.deleteAfterRun).toBe(expected);
  });

  it("setEnabled disables and re-enables a recurring job", () => {
    const store = new CronStore(TEST_PATH);
    const job = addEvery(store);

    const disabled = enabledJob(store.setEnabled(job.id, false));
    expect(disabled.enabled).toBe(false);
    // No stale "next run" on a job that will not fire
    expect(disabled.nextRunAt).toBeNull();
    // Persisted, not just in-memory
    expect(new CronStore(TEST_PATH).get(job.id)!.enabled).toBe(false);

    const before = Date.now();
    const enabled = enabledJob(store.setEnabled(job.id, true));
    expect(enabled.enabled).toBe(true);
    expect(enabled.nextRunAt).toBeGreaterThanOrEqual(before + 60_000);
  });

  it("setEnabled re-arms an expired one-shot to fire on the next poll", () => {
    const store = new CronStore(TEST_PATH);
    const job = addAt(store, -1000, { name: "reminder", message: "important reminder" });

    // Exhaust retries so the job ends up disabled
    for (let i = 0; i <= ONE_SHOT_MAX_RETRIES; i++) store.markRun(job.id, "error");
    expect(store.get(job.id)!.enabled).toBe(false);

    const before = Date.now();
    const enabled = enabledJob(store.setEnabled(job.id, true));
    expect(enabled.enabled).toBe(true);
    expect(enabled.retryCount).toBeUndefined();
    expect(enabled.nextRunAt).toBeGreaterThanOrEqual(before);
    expect(enabled.nextRunAt).toBeLessThanOrEqual(Date.now());
  });

  it("setEnabled refuses to re-arm a recurring job with no occurrence left", () => {
    // The other half of the dead-job shape `schedule_create` refuses. `add` is
    // deliberately permissive, and a recurring schedule can also run OUT of
    // occurrences after the job was created. Enabling it then could write
    // `enabled: true, nextRunAt: null`: a job every surface reports as
    // scheduled that the 30s scan can never pick up.
    const store = new CronStore(TEST_PATH);
    const job = store.add({
      name: "feb 30th",
      schedule: parseScheduleString("0 0 30 2 *"),
      message: "never",
      sessionKey: "dm:alice",
    });
    store.setEnabled(job.id, false);

    expect(store.setEnabled(job.id, true)).toBe("unschedulable");
    // And it is a true no-op: still disabled, on disk as well as in memory.
    const after = new CronStore(TEST_PATH).get(job.id)!;
    expect(after.enabled).toBe(false);
    expect(after.nextRunAt).toBeNull();
  });

  it("setEnabled still re-arms a past one-shot — that is not the same thing", () => {
    // `unschedulableReason` calls a past `at` unschedulable, and for CREATION
    // it is. Re-enabling one is the opposite: "run this again now" is exactly
    // what the caller means, and setEnabled arms it for the next poll. The
    // gate must not swallow that.
    const store = new CronStore(TEST_PATH);
    const job = addAt(store, -60_000, { name: "fired reminder", message: "again" });
    store.setEnabled(job.id, false);

    const enabled = store.setEnabled(job.id, true);
    expect(enabled).not.toBe("unschedulable");
    expect((enabled as { enabled: boolean }).enabled).toBe(true);
    expect((enabled as { nextRunAt: number }).nextRunAt).toBeLessThanOrEqual(Date.now());
  });

  it("setEnabled returns undefined for unknown ids and is a no-op when unchanged", () => {
    const store = new CronStore(TEST_PATH);
    expect(store.setEnabled("nope", true)).toBeUndefined();

    const job = addEvery(store);
    const next = job.nextRunAt;
    const same = enabledJob(store.setEnabled(job.id, true));
    expect(same.enabled).toBe(true);
    expect(same.nextRunAt).toBe(next);
  });

  it("rewrites sessionKey in bulk", () => {
    const store = new CronStore(TEST_PATH);
    addEvery(store, { name: "job-a", message: "a", sessionKey: "telegram:12345" });
    addEvery(store, { name: "job-b", message: "b", sessionKey: "telegram:12345" });
    addEvery(store, { name: "job-c", message: "c", sessionKey: "imessage:+15551234567" });

    const count = store.rewriteSessionKey("telegram:12345", "dm:alice");
    expect(count).toBe(2);

    const reloaded = new CronStore(TEST_PATH);
    const jobs = reloaded.list();
    expect(jobs.find((j) => j.name === "job-a")?.sessionKey).toBe("dm:alice");
    expect(jobs.find((j) => j.name === "job-b")?.sessionKey).toBe("dm:alice");
    expect(jobs.find((j) => j.name === "job-c")?.sessionKey).toBe("imessage:+15551234567");
  });

  it("rewriteSessionKey returns 0 when no jobs match", () => {
    const store = new CronStore(TEST_PATH);
    addEvery(store, { name: "j", message: "x" });
    expect(store.rewriteSessionKey("telegram:nothing", "dm:bob")).toBe(0);
  });
});

describe("CronStore interrupted-run recovery", () => {
  beforeEach(() => {
    mkdirSync(TEST_DIR, { recursive: true });
  });

  afterEach(() => {
    rmSync(TEST_DIR, { recursive: true, force: true });
  });

  function addRecurring(store: CronStore) {
    return addEvery(store, { name: "recurring", message: "x" });
  }

  it("markStarted records the dispatch durably, before any completion", () => {
    const store = new CronStore(TEST_PATH);
    const job = addRecurring(store);
    const runId = store.markStarted(job.id);

    expect(runId).toMatch(/^[0-9a-f]{8}$/);
    // Visible to a *different* process reading the same file — that's the
    // whole point: an in-memory flag dies with the daemon.
    const reloaded = new CronStore(TEST_PATH).list()[0];
    expect(reloaded.lastRunId).toBe(runId);
    expect(reloaded.lastStartedAt).toBeGreaterThan(0);
    expect(reloaded.lastRunAt).toBeNull();
    expect(isInterrupted(reloaded)).toBe(true);

    store.markRun(job.id, "ok");
    expect(isInterrupted(new CronStore(TEST_PATH).list()[0])).toBe(false);
  });

  it("markStarted with dueBy claims only a job still enabled and due, and writes nothing otherwise", () => {
    const store = new CronStore(TEST_PATH);
    const job = addRecurring(store);
    const due = store.get(job.id)!.nextRunAt!;
    expect(store.markStarted(job.id, due - 1)).toBeUndefined();
    store.setEnabled(job.id, false);
    expect(store.markStarted(job.id, due + 1)).toBeUndefined();
    const untouched = new CronStore(TEST_PATH).get(job.id)!;
    expect(untouched.lastRunId ?? null).toBeNull();
    expect(untouched.lastStartedAt ?? null).toBeNull();
    store.setEnabled(job.id, true);
    const next = store.get(job.id)!.nextRunAt!;
    expect(store.markStarted(job.id, next)).toMatch(/^[0-9a-f]{8}$/);
  });

  it("a change writes back only the rows it changed, and keeps the jobs in the order they were added", () => {
    const store = new CronStore(TEST_PATH);
    const a = addEvery(store, { name: "a", message: "x" });
    const b = addEvery(store, { name: "b", message: "x" });
    const c = addEvery(store, { name: "c", message: "x" });
    const db = openTomoDb(TEST_PATH);
    try {
      db.exec("CREATE TABLE written (id TEXT)");
      db.exec("CREATE TRIGGER count_writes AFTER UPDATE ON cron_jobs BEGIN INSERT INTO written VALUES (new.id); END");
    } finally { db.close(); }
    store.setEnabled(b.id, false);
    store.remove(a.id);
    const d = addEvery(store, { name: "d", message: "x" });
    const check = openTomoDb(TEST_PATH);
    try {
      expect(check.all<{ id: string }>("SELECT id FROM written").map((r) => r.id)).toEqual([b.id]);
    } finally { check.close(); }
    expect(new CronStore(TEST_PATH).list().map((j) => j.id)).toEqual([b.id, c.id, d.id]);
  });

  it("markStarted on a vanished job reports undefined instead of resurrecting it", () => {
    const store = new CronStore(TEST_PATH);
    const job = addRecurring(store);
    store.remove(job.id);
    expect(store.markStarted(job.id)).toBeUndefined();
    expect(new CronStore(TEST_PATH).list()).toHaveLength(0);
  });

  // An interrupted run (crash, kill, or a graceful shutdown that could not
  // write its status) is NEVER re-run automatically. One-shots are parked and the owner asked; recurring jobs
  // record "interrupted", move to their next normal slot and the owner is
  // told once.
  it("settles an interrupted recurring job: interrupted, next normal slot, one owner notice, no resume", () => {
    const store = new CronStore(TEST_PATH);
    const job = addRecurring(store);
    // Due now, as it is at dispatch.
    editJobs(TEST_PATH, ([j]) => { j.nextRunAt = Date.now() - 1_000; });
    new CronStore(TEST_PATH).markStarted(job.id);

    const first = new CronStore(TEST_PATH).recoverInterrupted();
    expect(first.recurring.map((j) => j.id)).toEqual([job.id]);
    expect(first.parked).toHaveLength(0);

    const after = new CronStore(TEST_PATH).list()[0];
    expect(after.lastStatus).toBe("interrupted");
    expect(after.lastInterruptedAt).toBeGreaterThan(0);
    expect(after.interruptedAt ?? null).toBeNull();
    expect(after.enabled).toBe(true);
    // Not due: no catch-up fire.
    expect(after.nextRunAt).toBeGreaterThan(Date.now());
    expect(new CronStore(TEST_PATH).getDueJobs()).toHaveLength(0);
    expect(new CronStore(TEST_PATH).unreportedInterruptedRecurring().map((j) => j.id)).toEqual([job.id]);
    // Crash: the moment is unknown, not invented.
    expect(after.interruptNotice?.runs[0].interruptedAt).toBeNull();

    // Settled once: a second restart finds nothing new.
    const second = new CronStore(TEST_PATH).recoverInterrupted();
    expect(second.recurring).toHaveLength(0);
  });

  it("keeps the interruption in the history after the next run", () => {
    const store = new CronStore(TEST_PATH);
    const job = addRecurring(store);
    store.markStarted(job.id);
    new CronStore(TEST_PATH).recoverInterrupted();
    const at = new CronStore(TEST_PATH).list()[0].lastInterruptedAt;

    const live = new CronStore(TEST_PATH);
    live.markStarted(job.id);
    live.markRun(job.id, "ok");
    const after = new CronStore(TEST_PATH).list()[0];
    expect(after.lastStatus).toBe("ok");
    expect(after.lastInterruptedAt).toBe(at);
  });

  it("accumulates repeated interruptions — count and each start/interrupt time — and clears only what was reported", () => {
    const store = new CronStore(TEST_PATH);
    const job = addRecurring(store);
    store.markStarted(job.id);
    new CronStore(TEST_PATH).recoverInterrupted();
    const reported = structuredClone(new CronStore(TEST_PATH).unreportedInterruptedRecurring()[0].interruptNotice!);
    expect(reported.count).toBe(1);
    // Interrupted again (twice) before / while the DM was in flight.
    new CronStore(TEST_PATH).markStarted(job.id);
    new CronStore(TEST_PATH).recoverInterrupted();
    const s2 = new CronStore(TEST_PATH);
    const run3 = s2.markStarted(job.id)!;
    s2.markInterruptedByShutdown(job.id, run3);

    const notice = new CronStore(TEST_PATH).unreportedInterruptedRecurring()[0].interruptNotice!;
    expect(notice.count).toBe(3);
    expect(notice.runs).toHaveLength(3);
    for (const run of notice.runs) expect(run.startedAt).toBeGreaterThan(0);
    // Crashes: time unknown; the graceful one: known.
    expect(notice.runs.map((r) => r.interruptedAt === null)).toEqual([true, true, false]);

    new CronStore(TEST_PATH).markRecurringInterruptNoticesSent([{ id: job.id, notice: reported }]);
    const left = new CronStore(TEST_PATH).unreportedInterruptedRecurring()[0].interruptNotice!;
    expect(left.count).toBe(2);
    expect(left.runs).toEqual(notice.runs.slice(1));
    new CronStore(TEST_PATH).markRecurringInterruptNoticesSent([{ id: job.id, notice: left }]);
    expect(new CronStore(TEST_PATH).unreportedInterruptedRecurring()).toHaveLength(0);
  });

  it("keeps at most MAX_INTERRUPT_NOTICE_RUNS run details but an exact count, and an acknowledgement keeps the two consistent", () => {
    const store = new CronStore(TEST_PATH);
    const job = addRecurring(store);
    const crash = () => {
      new CronStore(TEST_PATH).markStarted(job.id);
      new CronStore(TEST_PATH).recoverInterrupted();
    };
    const notice = () => new CronStore(TEST_PATH).get(job.id)!.interruptNotice!;

    for (let i = 0; i < 5; i++) crash();
    // The report went out for the first five; seven more crashes land while it is in flight.
    const reported = structuredClone(notice());
    expect(reported).toMatchObject({ seq: 5, count: 5 });
    for (let i = 0; i < 7; i++) crash();
    const full = notice();
    expect(full.count).toBe(12);
    expect(full.runs).toHaveLength(MAX_INTERRUPT_NOTICE_RUNS);

    // Clearing what was reported leaves exactly the seven newer runs, even
    // though some of the reported ones had already been sliced away.
    new CronStore(TEST_PATH).markRecurringInterruptNoticesSent([{ id: job.id, notice: reported }]);
    const left = notice();
    expect(left.count).toBe(7);
    expect(left.runs).toEqual(full.runs.slice(-7));

    // A report that was itself capped ("12 times, 10 shown"), acknowledged
    // after one more crash, leaves just that one.
    for (let i = 0; i < 5; i++) crash();
    const capped = structuredClone(notice());
    expect(capped.count).toBe(12);
    expect(capped.runs).toHaveLength(MAX_INTERRUPT_NOTICE_RUNS);
    crash();
    const newest = notice().runs.at(-1);
    new CronStore(TEST_PATH).markRecurringInterruptNoticesSent([{ id: job.id, notice: capped }]);
    expect(notice()).toMatchObject({ count: 1, runs: [newest] });
  });

  it("after a long downtime, an `every` job advances from its OWN slot by whole periods, not from recovery time", () => {
    const store = new CronStore(TEST_PATH);
    const hour = 3_600_000;
    const job = addEvery(store, { name: "hourly", message: "x", everyMs: hour });
    // The interrupted run's slot was 5.5h ago (then the daemon stayed down).
    const slot = Date.now() - 5.5 * hour;
    editJobs(TEST_PATH, ([j]) => { j.nextRunAt = slot; });
    new CronStore(TEST_PATH).markStarted(job.id);

    new CronStore(TEST_PATH).recoverInterrupted();
    const next = new CronStore(TEST_PATH).list()[0].nextRunAt!;
    expect(next).toBe(slot + 6 * hour);
    expect(next).toBeGreaterThan(Date.now());
    expect((next - slot) % hour).toBe(0);
    // The five slots the downtime swallowed are recorded for the owner report.
    const run = new CronStore(TEST_PATH).list()[0].interruptNotice!.runs[0];
    expect(run.missed).toEqual({ count: 5, from: slot + hour, to: slot + 5 * hour });
  });

  it("counts the slots a downtime swallowed for a cron-expression job too", () => {
    const store = new CronStore(TEST_PATH);
    // Its hours in UTC, as `top` counts them: in a zone with a half-hour offset the local hours fall at :30 UTC.
    const job = store.add({ name: "hourly-cron", schedule: { kind: "cron", expr: "0 * * * *", tz: "UTC" }, message: "x", sessionKey: "dm:alice" });
    const hour = 3_600_000;
    const top = Math.floor(Date.now() / hour) * hour;
    const slot = top - 3 * hour; // 3 full hours ago, on the hour
    editJobs(TEST_PATH, ([j]) => { j.nextRunAt = slot; });
    new CronStore(TEST_PATH).markStarted(job.id);

    new CronStore(TEST_PATH).recoverInterrupted();
    const run = new CronStore(TEST_PATH).list()[0].interruptNotice!.runs[0];
    expect(run.missed).toEqual({ count: 3, from: slot + hour, to: top });
  });

  it("records no missed slots for an interruption within the job's own slot", () => {
    const store = new CronStore(TEST_PATH);
    const job = addRecurring(store);
    const runId = store.markStarted(job.id)!;
    store.markInterruptedByShutdown(job.id, runId);
    expect(new CronStore(TEST_PATH).list()[0].interruptNotice!.runs[0].missed).toBeUndefined();
  });

  it("parks an interrupted one-shot however fresh — kept, disabled, left for the owner report", () => {
    const store = new CronStore(TEST_PATH);
    const job = addAt(store, 60_000, { message: "place the order" });
    store.markStarted(job.id);

    const first = new CronStore(TEST_PATH).recoverInterrupted();
    expect(first.parked.map((s) => [s.job.id, s.reason])).toEqual([[job.id, "once-interrupted"]]);
    const after = new CronStore(TEST_PATH).list()[0];
    expect(after.enabled).toBe(false);
    expect(after.nextRunAt).toBeNull();
    expect(after.lastStatus).toBe("interrupted");
    expect(after.interruptedAt ?? null).toBeNull();
    expect(new CronStore(TEST_PATH).unreportedParkedOneShots().map((j) => j.id)).toEqual([job.id]);
    expect(new CronStore(TEST_PATH).getDueJobs()).toHaveLength(0);

    // Stays parked across the next restart.
    const second = new CronStore(TEST_PATH).recoverInterrupted();
    expect(second.parked).toHaveLength(0);
    expect(new CronStore(TEST_PATH).list()[0].enabled).toBe(false);
  });

  it("parks an interrupted at-job kept as a record (once: false) too", () => {
    const store = new CronStore(TEST_PATH);
    const job = addAt(store, 60_000, { name: "keep-the-record", message: "place the order", deleteAfterRun: false });
    store.markStarted(job.id);
    const { parked } = new CronStore(TEST_PATH).recoverInterrupted();
    expect(parked.map((s) => s.job.id)).toEqual([job.id]);
    expect(new CronStore(TEST_PATH).list()[0].nextRunAt).toBeNull();
  });

  it("reports, rather than resumes, a one-shot disabled while its run was in flight", () => {
    const store = new CronStore(TEST_PATH);
    const job = addAt(store, 60_000);
    store.markStarted(job.id);
    new CronStore(TEST_PATH).setEnabled(job.id, false);

    const outcome = new CronStore(TEST_PATH).recoverInterrupted();
    expect(outcome.parked.map((s) => s.reason)).toEqual(["once-disabled"]);
    expect(new CronStore(TEST_PATH).unreportedParkedOneShots().map((j) => j.id)).toEqual([job.id]);
  });

  it("a re-enabled one-shot that is interrupted and parked again is reported again", () => {
    const store = new CronStore(TEST_PATH);
    const job = addAt(store, 60_000);
    store.markStarted(job.id);
    new CronStore(TEST_PATH).recoverInterrupted();
    new CronStore(TEST_PATH).markInterruptNotified([job.id]);
    expect(new CronStore(TEST_PATH).unreportedParkedOneShots()).toHaveLength(0);

    new CronStore(TEST_PATH).setEnabled(job.id, true);
    new CronStore(TEST_PATH).markStarted(job.id);
    new CronStore(TEST_PATH).recoverInterrupted();
    expect(new CronStore(TEST_PATH).unreportedParkedOneShots().map((j) => j.id)).toEqual([job.id]);
  });

  it("drops a resume an older version queued: the one-shot is parked, the recurring job moves on", () => {
    const store = new CronStore(TEST_PATH);
    const once = addAt(store, 60_000);
    const rec = addRecurring(store);
    // What an older daemon's recovery left: token acknowledged, marker set,
    // still enabled and due for its [resumed] fire.
    editJobs(TEST_PATH, (jobs) => {
      for (const job of jobs) {
        Object.assign(job, { lastRunId: "r1", lastCompletedRunId: "r1", lastStartedAt: Date.now() - 5_000, interruptedAt: Date.now() - 5_000, lastStatus: "interrupted", nextRunAt: Date.now() - 1_000, resumeAttempts: 1 });
      }
    });

    const outcome = new CronStore(TEST_PATH).recoverInterrupted();
    expect(outcome.parked.map((s) => s.job.id)).toEqual([once.id]);
    expect(outcome.recurring.map((j) => j.id)).toEqual([rec.id]);
    expect(new CronStore(TEST_PATH).getDueJobs()).toHaveLength(0);
    for (const job of new CronStore(TEST_PATH).list()) {
      expect(job.interruptedAt ?? null).toBeNull();
      expect(job.resumeAttempts).toBeUndefined();
    }
  });

  it("a skipped interval job keeps its phase", () => {
    const store = new CronStore(TEST_PATH);
    const job = addEvery(store, { name: "daily", message: "x", everyMs: 86_400_000 });
    const now = Date.now();
    const slot = now - 14 * 3_600_000;
    editJobs(TEST_PATH, ([j]) => { j.nextRunAt = slot; });

    const [skip] = new CronStore(TEST_PATH).skipStaleRuns(new Set(), now);
    expect(skip.job.id).toBe(job.id);
    expect(new CronStore(TEST_PATH).list()[0].nextRunAt).toBe(slot + 86_400_000);
  });

  it("one run given back unrun is held to the same window when it is claimed again (skipStaleRun)", () => {
    const store = new CronStore(TEST_PATH);
    const daily = addEvery(store, { name: "daily", message: "x", everyMs: 86_400_000 });
    const once = addAt(store, 60_000, { name: "once" });
    const now = Date.now();
    const slot = now - 14 * 3_600_000;
    editJobs(TEST_PATH, (jobs) => {
      for (const j of jobs) j.nextRunAt = j.id === daily.id ? slot : now - 3 * 3_600_000 - 1_000;
      // The one-shot was given back unrun just after its slot, three hours ago: late from then.
      jobs.find((j) => j.id === once.id)!.heldAt = now - 3 * 3_600_000;
    });

    // Only the job asked about moves, as the scan would move it.
    const skip = new CronStore(TEST_PATH).skipStaleRun(daily.id, now)!;
    expect(skip).toMatchObject({ job: { id: daily.id }, windowMs: 12 * 3_600_000 });
    const after = new CronStore(TEST_PATH).get(daily.id)!;
    expect(after.nextRunAt).toBe(slot + 86_400_000);
    expect(after.skipNotice).toMatchObject({ seq: 1, count: 1, windowMs: 12 * 3_600_000 });
    expect(new CronStore(TEST_PATH).get(once.id)!.enabled).toBe(true);

    const parked = new CronStore(TEST_PATH).skipStaleRun(once.id, now)!;
    expect(parked.job).toMatchObject({ id: once.id, enabled: false, nextRunAt: null });

    // Within its window: nothing changes.
    const fresh = addEvery(store, { name: "fresh", message: "y", everyMs: 86_400_000 });
    editJobs(TEST_PATH, (jobs) => { jobs.find((j) => j.id === fresh.id)!.nextRunAt = now - 60_000; });
    expect(new CronStore(TEST_PATH).skipStaleRun(fresh.id, now)).toBeUndefined();
    expect(new CronStore(TEST_PATH).get(fresh.id)!.nextRunAt).toBe(now - 60_000);
    expect(new CronStore(TEST_PATH).skipStaleRun("missing", now)).toBeUndefined();
  });

  it("leaves completed and never-run jobs untouched", () => {
    const store = new CronStore(TEST_PATH);
    const done = addRecurring(store);
    store.markStarted(done.id);
    store.markRun(done.id, "ok");
    const fresh = addEvery(store, { name: "fresh", message: "y", sessionKey: "dm:bob" });

    const outcome = new CronStore(TEST_PATH).recoverInterrupted();
    expect(outcome.recurring).toHaveLength(0);
    expect(outcome.parked).toHaveLength(0);
    expect(new CronStore(TEST_PATH).get(fresh.id)?.enabled).toBe(true);
  });

  it("does not retro-flag jobs written before lastStartedAt existed", () => {
    // Pre-upgrade records have no lastStartedAt at all; treating them as
    // interrupted would disable every one-shot on the first upgraded start.
    seedLegacy({
      version: 1,
      jobs: [{
        id: "legacy01",
        name: "legacy",
        enabled: true,
        schedule: { kind: "at", at: new Date(Date.now() - 60_000).toISOString() },
        message: "old",
        sessionKey: "dm:alice",
        deleteAfterRun: true,
        createdAt: Date.now() - 120_000,
        nextRunAt: Date.now() - 60_000,
        lastRunAt: null,
        lastStatus: null,
      }],
    });

    const store = new CronStore(TEST_PATH);
    expect(isInterrupted(store.list()[0])).toBe(false);
    const outcome = store.recoverInterrupted();
    expect(outcome.recurring).toHaveLength(0);
    expect(outcome.parked).toHaveLength(0);
    expect(store.getDueJobs()).toHaveLength(1);
  });
});

describe("CronStore clock independence and unacked outcomes", () => {
  beforeEach(() => {
    mkdirSync(TEST_DIR, { recursive: true });
  });

  afterEach(() => {
    rmSync(TEST_DIR, { recursive: true, force: true });
  });


  it("reads completion from the run token, not the clock", () => {
    // A completed run whose wall clock stepped BACKWARDS mid-turn (NTP
    // correction, VM snapshot resume): lastRunAt is earlier than
    // lastStartedAt. A timestamp comparison calls that interrupted and
    // re-fires finished work; the run token says it completed.
    const started = Date.now();
    seedLegacy({
      version: 1,
      jobs: [{
        id: "clockjmp",
        name: "clock-jumper",
        enabled: true,
        schedule: { kind: "every", everyMs: 60_000 },
        message: "x",
        sessionKey: "dm:alice",
        deleteAfterRun: false,
        createdAt: started - 120_000,
        nextRunAt: started + 60_000,
        lastStartedAt: started,
        lastRunAt: started - 5_000,
        lastRunId: "run-1",
        lastCompletedRunId: "run-1",
        lastStatus: "ok",
      }],
    });

    const store = new CronStore(TEST_PATH);
    expect(isInterrupted(store.list()[0])).toBe(false);
    const outcome = store.recoverInterrupted();
    expect(outcome.recurring).toHaveLength(0);
    expect(outcome.parked).toHaveLength(0);
    expect(new CronStore(TEST_PATH).list()[0].lastStatus).toBe("ok");
  });

  it("still flags a dispatch whose token was never acknowledged, whatever the clock says", () => {
    const started = Date.now();
    seedLegacy({
      version: 1,
      jobs: [{
        id: "clockjm2",
        name: "clock-jumper",
        enabled: true,
        schedule: { kind: "every", everyMs: 60_000 },
        message: "x",
        sessionKey: "dm:alice",
        deleteAfterRun: false,
        createdAt: started - 120_000,
        nextRunAt: started - 1_000,
        lastStartedAt: started,
        // Clock stepped FORWARD after the previous completion, so the naive
        // comparison reads "already finished" and the interrupted run is lost.
        lastRunAt: started + 5_000,
        lastRunId: "run-2",
        lastCompletedRunId: "run-1",
        lastStatus: "ok",
      }],
    });

    expect(isInterrupted(new CronStore(TEST_PATH).list()[0])).toBe(true);
    expect(new CronStore(TEST_PATH).recoverInterrupted().recurring).toHaveLength(1);
  });

  it("markUnacked parks a finished run whose outcome could not be recorded", () => {
    const store = new CronStore(TEST_PATH);
    const job = addAt(store, 60_000, { message: "place the order" });
    store.markStarted(job.id);
    store.markUnacked(job.id, "ok");

    const after = new CronStore(TEST_PATH).list()[0];
    // Not deleted (that write is what failed) but not retriable either, and
    // the run token is acknowledged so recovery leaves it alone.
    expect(after.enabled).toBe(false);
    expect(after.nextRunAt).toBeNull();
    expect(after.lastStatus).toBe("ok");
    expect(isInterrupted(after)).toBe(false);
    expect(new CronStore(TEST_PATH).getDueJobs()).toHaveLength(0);
  });

  it("re-enabling clears the interrupted state so recovery leaves the job alone", () => {
    const store = new CronStore(TEST_PATH);
    const job = addAt(store, 60_000);
    // Interrupted (a crash), then parked by recovery: every interrupted
    // one-shot is, however fresh.
    store.markStarted(job.id);
    new CronStore(TEST_PATH).recoverInterrupted();
    expect(new CronStore(TEST_PATH).list()[0].enabled).toBe(false);

    const reenabled = enabledJob(new CronStore(TEST_PATH).setEnabled(job.id, true));
    expect(reenabled.enabled).toBe(true);
    expect(reenabled.lastStatus).toBeNull();

    // Without clearing the token, the next daemon start would settle this as
    // interrupted all over again and disable the job the operator just fixed.
    const outcome = new CronStore(TEST_PATH).recoverInterrupted();
    expect(outcome.parked).toHaveLength(0);
    expect(new CronStore(TEST_PATH).list()[0].enabled).toBe(true);
  });
});

describe("CronStore unreadable file", () => {
  beforeEach(() => {
    mkdirSync(TEST_DIR, { recursive: true });
  });

  afterEach(() => {
    rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it("treats an absent file as empty and a corrupt one as a failure", () => {
    // No file yet is a normal state — a fresh install has no jobs.
    expect(new CronStore(TEST_PATH).list()).toEqual([]);

    // A corrupt file is not an empty one. Reporting "no jobs" here is what
    // lets interrupted-run recovery believe it has nothing to do.
    writeLegacy("{ not json");
    const store = new CronStore(TEST_PATH);
    expect(() => store.list()).toThrow(CronStoreReadError);
    expect(() => store.recoverInterrupted()).toThrow(CronStoreReadError);
    expect(() => store.getDueJobs()).toThrow(CronStoreReadError);
  });

  it("rejects a file with no jobs array, or one whose entries are not job records", () => {
    // `{"jobs":[null]}` passes an array check alone, then blows up as a
    // TypeError on the first `job.id` in the scheduler's due-scan rather than
    // at load, where nothing recognises it as the unreadable store it is.
    // Any un-imported jobs file at the legacy path refuses, a well-formed one
    // too ("has not been imported"), so each row checks the error is the
    // shape check's own, and the control row (a valid record) is the one that
    // gets past it.
    const record = {
      id: "abc12345",
      name: "x",
      enabled: true,
      schedule: { kind: "every", everyMs: 60_000 },
      message: "x",
      sessionKey: "dm:alice",
      deleteAfterRun: false,
      createdAt: 1,
      nextRunAt: null,
      lastRunAt: null,
      lastStatus: null,
    };
    const shapeError = (store: CronStore): string | undefined => {
      try {
        store.list();
      } catch (err) {
        expect(err).toBeInstanceOf(CronStoreReadError);
        expect(() => store.getDueJobs()).toThrow(CronStoreReadError);
        expect(readCronJobsSafely(store).unreadablePath).toBe(LEGACY);
        return (err as CronStoreReadError).detail;
      }
      return undefined;
    };
    for (const [jobs, detail] of [
      [undefined, "missing or malformed `jobs` array"],
      [[null], "jobs[0] is not a job record"],
      [["water"], "jobs[0] is not a job record"],
      [[{ id: "abc12345" }], "jobs[0] is not a job record"],
      [[{ ...record, schedule: { kind: "weekly" } }], "jobs[0] is not a job record"],
      // Control: a valid record passes the shape check and is refused only
      // because it is not imported yet.
      [[record], "this jobs file has not been imported into the database yet; Tomo imports it when it starts"],
    ] as const) {
      writeLegacy(JSON.stringify({ version: 1, jobs }));
      expect(shapeError(new CronStore(TEST_PATH))).toBe(detail);
    }
    // ...and the daemon's import takes it.
    expect(importLegacyCronJobs(TEST_PATH)).toMatchObject({ kind: "imported", jobs: 1 });
    expect(new CronStore(TEST_PATH).list().map((j) => j.id)).toEqual(["abc12345"]);
  });

  // The legacy check runs on every call, not once per store: one long-lived
  // store (the daemon's) that has already served reads must refuse as soon as
  // an unreadable jobs file appears, and recover once it is gone.
  it("refuses every read once a jobs file appears, not only on a store's first call", () => {
    const store = new CronStore(TEST_PATH);
    addEvery(store, { name: "x", message: "x" });
    expect(store.list()).toHaveLength(1);

    writeLegacy("{ not json");
    expect(() => store.getDueJobs()).toThrow(CronStoreReadError);
    // `list()` feeds the watch snapshot, the metrics scrape and `tomo status`:
    // answering from an earlier read here would report a healthy store.
    expect(() => store.list()).toThrow(CronStoreReadError);
    expect(readCronJobsSafely(store)).toEqual({ jobs: [], unreadablePath: LEGACY });

    rmSync(LEGACY);
    expect(store.getDueJobs()).toEqual([]);
    expect(store.list()).toHaveLength(1);
  });
});

describe("readCronJobsSafely", () => {
  beforeEach(() => {
    mkdirSync(TEST_DIR, { recursive: true });
  });

  afterEach(() => {
    rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it("returns jobs when the store is readable", () => {
    const store = new CronStore(TEST_PATH);
    addEvery(store, { name: "x", message: "x" });
    const result = readCronJobsSafely(new CronStore(TEST_PATH));
    expect(result.jobs).toHaveLength(1);
    expect(result.unreadablePath).toBeUndefined();
  });

  it("degrades to an empty list AND the path when the store is unreadable", () => {
    writeLegacy("{ not json");
    const result = readCronJobsSafely(new CronStore(TEST_PATH));
    // Both halves matter: the caller keeps working (watch snapshot, metrics
    // scrape, status report) and can still say "unreadable" rather than
    // "none": an empty list on its own would claim there are no jobs.
    expect(result.jobs).toEqual([]);
    expect(result.unreadablePath).toBe(LEGACY);
  });

  it("does not swallow errors that are not read failures", () => {
    const exploding = { list(): never { throw new TypeError("boom"); } };
    expect(() => readCronJobsSafely(exploding)).toThrow(TypeError);
  });
});

describe("CronStore stale-run skips", () => {
  beforeEach(() => {
    mkdirSync(TEST_DIR, { recursive: true });
  });

  afterEach(() => {
    rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it("skip notices aggregate, and an acknowledgement clears only what was sent", () => {
    const store = new CronStore(TEST_PATH);
    addEvery(store, { name: "j", message: "x", everyMs: 3_600_000 });
    const stale = () => {
      editJobs(TEST_PATH, ([j]) => { j.nextRunAt = Date.now() - 5 * 3_600_000; });
      new CronStore(TEST_PATH).skipStaleRuns();
    };
    stale();
    const sent = new CronStore(TEST_PATH).unreportedSkips().map((j) => ({ id: j.id, notice: { ...j.skipNotice! } }));
    stale(); // skipped again while that report was in flight
    expect(new CronStore(TEST_PATH).list()[0].skipNotice).toMatchObject({ seq: 2, count: 2 });
    new CronStore(TEST_PATH).markSkipNoticesSent(sent);
    expect(new CronStore(TEST_PATH).list()[0].skipNotice).toMatchObject({ seq: 2, count: 1 });
    new CronStore(TEST_PATH).markSkipNoticesSent(new CronStore(TEST_PATH).unreportedSkips().map((j) => ({ id: j.id, notice: j.skipNotice! })));
    expect(new CronStore(TEST_PATH).list()[0].skipNotice ?? null).toBeNull();
  });

  it("setStaleAfter sets, clears and guards a job's window", () => {
    const store = new CronStore(TEST_PATH);
    const job = addEvery(store, { name: "j", message: "x", everyMs: 3_600_000 });
    expect(new CronStore(TEST_PATH).setStaleAfter(job.id, 0)?.staleAfterMs).toBe(0);
    expect(new CronStore(TEST_PATH).list()[0].staleAfterMs).toBe(0);
    expect(new CronStore(TEST_PATH).setStaleAfter(job.id, null, () => false)).toBe("refused");
    expect(new CronStore(TEST_PATH).setStaleAfter(job.id, null)?.staleAfterMs).toBeUndefined();
    expect("staleAfterMs" in new CronStore(TEST_PATH).list()[0]).toBe(false);
    expect(new CronStore(TEST_PATH).setStaleAfter("nope", 0)).toBeUndefined();
    expect(() => new CronStore(TEST_PATH).setStaleAfter(job.id, -5)).toThrow(RangeError);
  });
});

describe("CronStore.update", () => {
  const dir = mkdtempSync(join(tmpdir(), "tomo-test-cron-update-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  let store: CronStore;
  beforeEach(() => { store = new CronStore(join(dir, `${Math.random().toString(36).slice(2)}.db`)); });

  it("changes the intent it is given and nothing else, never the session", () => {
    const job = store.add({ name: "a", schedule: { kind: "every", everyMs: 3_600_000 }, message: "m", sessionKey: "telegram:-5" });
    const updated = store.update(job.id, { name: "b" });
    expect(updated).toMatchObject({ name: "b", message: "m", sessionKey: "telegram:-5", nextRunAt: job.nextRunAt, schedule: job.schedule });
  });

  it("moves an enabled job's next run to the new schedule and forgets a one-shot's retries and hold", () => {
    const job = store.add({ name: "a", schedule: { kind: "at", at: new Date(Date.now() + 60_000).toISOString() }, message: "m", sessionKey: "dm:o" });
    editJobs(store.dbPath, (jobs) => { jobs[0].retryCount = 2; jobs[0].heldAt = Date.now(); });
    const at = new Date(Date.now() + 7_200_000).toISOString();
    const updated = store.update(job.id, { schedule: { kind: "at", at } });
    expect(updated).toMatchObject({ nextRunAt: Date.parse(at), heldAt: null });
    expect((updated as { retryCount?: number }).retryCount).toBeUndefined();
  });

  it("leaves a paused job without a next run", () => {
    const job = store.add({ name: "a", schedule: { kind: "every", everyMs: 3_600_000 }, message: "m", sessionKey: "dm:o" });
    store.setEnabled(job.id, false);
    expect(store.update(job.id, { schedule: { kind: "every", everyMs: 60_000 } })).toMatchObject({ enabled: false, nextRunAt: null });
  });

  it("refuses, writing nothing: a guard that fails, a schedule with no future run, an interval out of bounds, a bad expression", () => {
    const job = store.add({ name: "a", schedule: { kind: "every", everyMs: 3_600_000 }, message: "m", sessionKey: "dm:o" });
    expect(store.update(job.id, { name: "b" }, () => false)).toBe("refused");
    expect(store.update(job.id, { name: "b", schedule: { kind: "at", at: "2020-01-01T00:00:00Z" } })).toBe("unschedulable");
    expect(store.update(job.id, { name: "b", schedule: { kind: "cron", expr: "0 0 30 2 *" } })).toBe("unschedulable");
    expect(() => store.update(job.id, { schedule: { kind: "every", everyMs: 1_000 } })).toThrow(InvalidScheduleError);
    expect(() => store.update(job.id, { schedule: { kind: "cron", expr: "not a cron" } })).toThrow(InvalidScheduleError);
    expect(store.get(job.id)).toMatchObject({ name: "a", schedule: { kind: "every", everyMs: 3_600_000 } });
    expect(store.update("missing", { name: "b" })).toBeUndefined();
  });

  it("refuses a new schedule or lifecycle while a run is in flight, but takes a new name or message", () => {
    const job = store.add({ name: "a", schedule: { kind: "every", everyMs: 3_600_000 }, message: "m", sessionKey: "dm:o" });
    expect(store.markStarted(job.id)).toBeDefined();
    expect(store.update(job.id, { schedule: { kind: "every", everyMs: 60_000 } })).toBe("running");
    expect(store.update(job.id, { deleteAfterRun: true })).toBe("running");
    expect(store.get(job.id)).toMatchObject({ schedule: { kind: "every", everyMs: 3_600_000 }, deleteAfterRun: false });
    expect(store.update(job.id, { name: "b", message: "n" })).toMatchObject({ name: "b", message: "n" });
    store.markRun(job.id, "ok");
    expect(store.update(job.id, { schedule: { kind: "every", everyMs: 60_000 } })).toMatchObject({ schedule: { kind: "every", everyMs: 60_000 } });
  });

  it("adds a schedulable job with its next run, and adds nothing for one with no future run", () => {
    const added = store.addSchedulable({ name: "a", schedule: { kind: "every", everyMs: 3_600_000 }, message: "m", sessionKey: "dm:o" });
    expect(added).toMatchObject({ enabled: true, nextRunAt: expect.any(Number) });
    expect(store.addSchedulable({ name: "b", schedule: { kind: "at", at: "2020-01-01T00:00:00Z" }, message: "m", sessionKey: "dm:o" })).toBe("unschedulable");
    expect(store.addSchedulable({ name: "c", schedule: { kind: "cron", expr: "0 0 30 2 *" }, message: "m", sessionKey: "dm:o" })).toBe("unschedulable");
    expect(() => store.addSchedulable({ name: "d", schedule: { kind: "cron", expr: "99 99 * * *" }, message: "m", sessionKey: "dm:o" })).toThrow(InvalidScheduleError);
    expect(store.list().map((job) => job.name)).toEqual(["a"]);
  });
});
