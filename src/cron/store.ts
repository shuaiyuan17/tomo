import { isRecord, isUnknownArray } from "../is-record.js";
import { randomUUID } from "node:crypto";
import { readFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CronJob, CronOutcome, CronSchedule, InterruptNotice, InterruptedRun, InterruptedSkip, SkipNotice } from "./types.js";
import { closeSharedTomoDbs, DbDamagedError, sharedTomoDb, type TomoDb } from "../db/index.js";
import { deleteMeta, digestOf, isPlaceholder, keepAside, metaValue, setMeta, writePlaceholder } from "../db/legacy.js";
import { writeJsonAtomicSync, isEnoent } from "../fs-utils.js";
import { log } from "../logger.js";
import { defaultRuntimePaths } from "../runtime-paths.js";
import { computeNextRun, everyIntervalReason, isSingleFire, missedSlots, staleWindowMs, unschedulableReason, type StaleSkip } from "./schedule.js";
import { errorMessage } from "../error-text.js";

/** Failed one-shot ("at") jobs retry this many times before being disabled. */
export const ONE_SHOT_MAX_RETRIES = 2;
/** Delay before a failed one-shot job's retry. */
export const ONE_SHOT_RETRY_DELAY_MS = 5 * 60_000;

/** Creation surfaces refuse earlier (`parseCreatableSchedule`); reaching this is a caller that skipped validation. */
export class InvalidScheduleError extends Error {
  constructor(reason: string) {
    super(`invalid schedule: ${reason}`);
    this.name = "InvalidScheduleError";
  }
}

/** What `CronStore.update` may change: a job's intent, never its session or run state. */
export interface CronJobEdit {
  name?: string;
  message?: string;
  schedule?: CronSchedule;
  deleteAfterRun?: boolean;
}

/**
 * The cron jobs (`cron_jobs`), for every process. Each change is one
 * `BEGIN IMMEDIATE` transaction (read, change, write back), so no process
 * writes in between. The record is JSON with queryable fields mirrored as
 * generated columns. The old `data/cron/jobs.json` is imported once at start
 * and replaced by a placeholder; while a real jobs file sits there, every
 * call refuses ({@link CronStoreReadError}): it is newer than the table.
 */
export class CronStore {
  readonly dbPath: string;

  constructor(dbPath = defaultRuntimePaths.dbPath) {
    this.dbPath = dbPath;
  }

  /** The legacy jobs file this store's database replaced. */
  get legacyPath(): string {
    return legacyCronJobsPath(this.dbPath);
  }

  list(): CronJob[] {
    return readJobs(this.open());
  }

  get(id: string): CronJob | undefined {
    const row = this.open().get<{ job: string }>("SELECT job FROM cron_jobs WHERE id = ?", id);
    return row ? (JSON.parse(row.job) as CronJob) : undefined;
  }

  /** The database, ready for this store; throws CronStoreReadError when it is not. */
  private open(): TomoDb {
    let db: TomoDb;
    try {
      db = sharedDb(this.dbPath);
    } catch (err) {
      throw new CronStoreReadError(this.dbPath, err, err instanceof DbDamagedError ? "the database is damaged; stop Tomo and run `tomo db repair`" : undefined);
    }
    assertLegacyImported(db, this.legacyPath);
    return db;
  }

  /** Writes back what `fn` changed: updates, inserts, deletes. */
  private mutate<T>(fn: (jobs: CronJob[]) => T): T {
    const db = this.open();
    return db.transaction(() => {
      // Again under the lock: a rollback export may have committed since open().
      assertLegacyImported(db, this.legacyPath);
      // One read: the rows as stored (to tell what changed) and, from the same
      // rows in seq order, the jobs `fn` works on.
      const rows = db.all<{ id: string; job: string }>("SELECT id, job FROM cron_jobs ORDER BY seq");
      const before = new Map(rows.map((r) => [r.id, r.job]));
      const jobs = rows.map((r) => JSON.parse(r.job) as CronJob);
      const result = fn(jobs);
      const kept = new Set(jobs.map((j) => j.id));
      for (const id of before.keys()) if (!kept.has(id)) db.run("DELETE FROM cron_jobs WHERE id = ?", id);
      for (const job of jobs) {
        const json = JSON.stringify(job);
        const prev = before.get(job.id);
        if (prev === undefined) db.run("INSERT INTO cron_jobs (id, job) VALUES (?, ?)", job.id, json);
        else if (prev !== json) db.run("UPDATE cron_jobs SET job = ? WHERE id = ?", json, job.id);
      }
      return result;
    });
  }

  add(opts: {
    name: string;
    schedule: CronSchedule;
    message: string;
    sessionKey: string;
    deleteAfterRun?: boolean;
    staleAfterMs?: number;
  }): CronJob {
    return this.insert(opts, false) as CronJob;
  }

  /** For someone asking for a new job: a run after now is required, checked in the insert's transaction. */
  addSchedulable(opts: Parameters<CronStore["add"]>[0]): CronJob | "unschedulable" {
    return this.insert(opts, true);
  }

  private insert(opts: Parameters<CronStore["add"]>[0], requireNextRun: boolean): CronJob | "unschedulable" {
    // The one schedule check the store itself owes: an unusable `every`
    // interval is not a state it may represent (unlike a past `at` time, which
    // every fired one-shot is), whoever skipped `parseCreatableSchedule`.
    if (opts.schedule.kind === "every") {
      const bad = everyIntervalReason(opts.schedule.everyMs);
      if (bad !== null) throw new InvalidScheduleError(bad);
    }
    return this.mutate((jobs) => {
      const now = Date.now();
      let nextRunAt: number | null;
      // croner throws on an expression it cannot read: a bad schedule, not a store failure.
      try { nextRunAt = computeNextRun(opts.schedule, now); } catch (err) { throw new InvalidScheduleError(errorMessage(err)); }
      if (requireNextRun && nextRunAt === null) return "unschedulable";
      const job: CronJob = {
        id: randomUUID().slice(0, 8),
        name: opts.name,
        enabled: true,
        schedule: opts.schedule,
        message: opts.message,
        sessionKey: opts.sessionKey,
        deleteAfterRun: opts.deleteAfterRun ?? (opts.schedule.kind === "at"),
        createdAt: now,
        nextRunAt,
        lastRunAt: null,
        lastStatus: null,
        lastStartedAt: null,
        lastRunId: null,
        lastCompletedRunId: null,
        ...(opts.staleAfterMs !== undefined ? { staleAfterMs: opts.staleAfterMs } : {}),
      };
      jobs.push(job);
      return job;
    });
  }

  /** Rewrite sessionKey on all jobs matching oldKey. Returns count changed. */
  rewriteSessionKey(oldKey: string, newKey: string): number {
    return this.mutate((jobs) => {
      let count = 0;
      for (const job of jobs) {
        if (job.sessionKey === oldKey) {
          job.sessionKey = newKey;
          count++;
        }
      }
      return count;
    });
  }

  /**
   * Enabling recomputes the next run; a passed one-shot fires next poll with
   * its retries reset (a manual retry). `guard` runs inside the transaction;
   * `"refused"` differs from `undefined` (not found). `"unschedulable"`, job
   * unchanged, when enabling would leave no next run (a recurring kind with no
   * future occurrence).
   */
  setEnabled(id: string, enabled: boolean): CronJob | undefined | "unschedulable";
  setEnabled(id: string, enabled: boolean, guard: (job: CronJob) => boolean): CronJob | undefined | "refused" | "unschedulable";
  setEnabled(id: string, enabled: boolean, guard?: (job: CronJob) => boolean): CronJob | undefined | "refused" | "unschedulable" {
    return this.mutate((jobs) => {
      const job = jobs.find((j) => j.id === id);
      if (!job) return undefined;
      if (guard && !guard(job)) return "refused";
      if (job.enabled === enabled) return job;
      if (enabled) {
        const next = computeNextRun(job.schedule, Date.now());
        if (next === null && job.schedule.kind !== "at") return "unschedulable";
      }
      job.enabled = enabled;
      if (enabled) {
        const now = Date.now();
        const next = computeNextRun(job.schedule, now);
        job.nextRunAt = job.schedule.kind === "at" && next === null ? now : next;
        if (job.schedule.kind === "at") delete job.retryCount;
        // A skipped one-shot someone turned back on is not a skipped one any more.
        if (isSingleFire(job) && job.lastSkippedAt != null) {
          job.lastSkippedAt = null;
          job.skipNotice = null;
        }
        // Whoever re-enabled it has seen it; a later interruption is news again.
        if (job.interruptNotifiedAt != null) job.interruptNotifiedAt = null;
        // Re-enabling resolves an interruption recovery already settled (status
        // interrupted and token acknowledged). A live run's token is left alone,
        // or its interruption would hide from the next restart.
        if (job.lastStatus === "interrupted" && !isInterrupted(job)) {
          job.lastStatus = null;
          job.lastCompletedRunId = job.lastRunId ?? null;
          if (job.interruptedAt != null) job.interruptedAt = null;
          delete job.resumeAttempts;
        }
      } else {
        // Otherwise list and detail views would show a "next run" that never fires.
        job.nextRunAt = null;
      }
      return job;
    });
  }

  /**
   * Name, message, schedule; never the target session. A passed time is
   * refused (`"unschedulable"`): this is always someone asking. A new schedule
   * moves an enabled job's next run and drops a one-shot's retries and hold; a
   * paused job stays paused; a run in flight finishes and then follows the new
   * schedule.
   */
  update(id: string, edit: CronJobEdit): CronJob | undefined | "unschedulable" | "running";
  update(id: string, edit: CronJobEdit, guard: (job: CronJob) => boolean): CronJob | undefined | "refused" | "unschedulable" | "running";
  update(id: string, edit: CronJobEdit, guard?: (job: CronJob) => boolean): CronJob | undefined | "refused" | "unschedulable" | "running" {
    if (edit.schedule?.kind === "every") {
      const bad = everyIntervalReason(edit.schedule.everyMs);
      if (bad !== null) throw new InvalidScheduleError(bad);
    }
    // Checked, computed and written in one transaction: what is checked is what is written.
    return this.mutate((jobs) => {
      const job = jobs.find((j) => j.id === id);
      if (!job) return undefined;
      if (guard && !guard(job)) return "refused";
      const reschedule = !!edit.schedule && JSON.stringify(edit.schedule) !== JSON.stringify(job.schedule);
      const relifecycle = edit.deleteAfterRun !== undefined && edit.deleteAfterRun !== job.deleteAfterRun;
      // A run in flight is completed by markRun against the job's schedule and
      // lifecycle: changing them under it would advance an interval twice, or
      // delete or park the job. Its name and message do not matter to it.
      if ((reschedule || relifecycle) && isInterrupted(job)) return "running";
      const now = Date.now();
      let nextRunAt = job.nextRunAt;
      if (reschedule) {
        let reason: string | null;
        try { reason = unschedulableReason(edit.schedule!, now); } catch (err) { throw new InvalidScheduleError(errorMessage(err)); }
        if (reason !== null) return "unschedulable";
        if (job.enabled) {
          try { nextRunAt = computeNextRun(edit.schedule!, now); } catch (err) { throw new InvalidScheduleError(errorMessage(err)); }
          if (nextRunAt === null) return "unschedulable";
        }
      }
      if (edit.name !== undefined) job.name = edit.name;
      if (edit.message !== undefined) job.message = edit.message;
      if (edit.deleteAfterRun !== undefined) job.deleteAfterRun = edit.deleteAfterRun;
      if (reschedule) {
        job.schedule = edit.schedule!;
        delete job.retryCount;
        if (job.heldAt != null) job.heldAt = null;
        job.nextRunAt = nextRunAt;
      }
      return job;
    });
  }

  /** `null` restores the default; 0 always catches up. */
  setStaleAfter(id: string, ms: number | null): CronJob | undefined;
  setStaleAfter(id: string, ms: number | null, guard: (job: CronJob) => boolean): CronJob | undefined | "refused";
  setStaleAfter(id: string, ms: number | null, guard?: (job: CronJob) => boolean): CronJob | undefined | "refused" {
    if (ms !== null && !(Number.isSafeInteger(ms) && ms >= 0)) throw new RangeError(`invalid staleAfterMs: ${ms}`);
    return this.mutate((jobs) => {
      const job = jobs.find((j) => j.id === id);
      if (!job) return undefined;
      if (guard && !guard(job)) return "refused";
      if (ms === null) delete job.staleAfterMs;
      else job.staleAfterMs = ms;
      return job;
    });
  }

  /** `"refused"` differs from `false` (not found). */
  remove(id: string): boolean;
  remove(id: string, guard: (job: CronJob) => boolean): boolean | "refused";
  remove(id: string, guard?: (job: CronJob) => boolean): boolean | "refused" {
    return this.mutate((jobs) => {
      const i = jobs.findIndex((j) => j.id === id);
      const job = jobs[i];
      if (job === undefined) return false;
      if (guard && !guard(job)) return "refused";
      jobs.splice(i, 1);
      return true;
    });
  }

  /**
   * The run token, written before dispatch: nextRunAt advances only on
   * completion and the in-flight guard is memory-only, so a restart would
   * otherwise fire twice. With `dueBy`, the job must still be enabled and due
   * in this transaction (the scan read earlier, and the owner may have stopped
   * it since). Undefined, nothing written, when gone or no longer due.
   */
  markStarted(id: string, dueBy?: number): string | undefined {
    return this.mutate((jobs) => {
      const job = jobs.find((j) => j.id === id);
      if (!job) return undefined;
      if (dueBy !== undefined && !(job.enabled && job.nextRunAt !== null && job.nextRunAt <= dueBy)) return undefined;
      const runId = randomUUID().slice(0, 8);
      job.lastStartedAt = Date.now();
      job.lastRunId = runId;
      // A legacy resume marker goes, with its status: this run's outcome is next.
      if (job.interruptedAt != null) {
        job.interruptedAt = null;
        if (job.lastStatus === "interrupted") job.lastStatus = null;
      }
      return runId;
    });
  }

  /**
   * For a run that never reached the model: token acknowledged, overwritten
   * fields restored, the job still due (lateness for a one-shot counted from
   * `heldAt`). A no-op if another dispatch took the token.
   */
  rollbackStarted(
    id: string,
    runId: string,
    prior: { lastStartedAt: number | null; interruptedAt: number | null; lastStatus: CronJob["lastStatus"] },
  ): void {
    this.mutate((jobs) => {
      const job = jobs.find((j) => j.id === id);
      if (!job || job.lastRunId !== runId) return;
      job.lastCompletedRunId = runId;
      job.lastStartedAt = prior.lastStartedAt;
      if (isSingleFire(job)) job.heldAt = Date.now();
      if (prior.interruptedAt != null) {
        job.interruptedAt = prior.interruptedAt;
        job.lastStatus = prior.lastStatus;
      }
    });
  }

  /** Settled as recovery settles any interrupted run. A no-op if another dispatch took the token. */
  markInterruptedByShutdown(id: string, runId: string): void {
    this.mutate((jobs) => {
      const job = jobs.find((j) => j.id === id);
      if (!job || job.lastRunId !== runId) return;
      const now = Date.now();
      settleInterruptedRun(job, now, now);
    });
  }

  /**
   * The owner's Stop ended the run before anything ran (src/cron/AGENTS.md).
   * A one-shot is parked as for any Stop, but already reported: the owner
   * pressed Stop, and "may have partly run" would be untrue. A recurring job
   * moves to its next slot with no notice, its last run and status untouched.
   * A no-op if another dispatch took the token.
   */
  markStoppedBeforeRun(id: string, runId: string, priorStartedAt: number | null): void {
    this.mutate((jobs) => {
      const job = jobs.find((j) => j.id === id);
      if (!job || job.lastRunId !== runId) return;
      const now = Date.now();
      if (isSingleFire(job)) {
        settleInterruptedRun(job, now, now);
        job.interruptNotifiedAt = now;
        return;
      }
      job.lastCompletedRunId = runId;
      job.lastStartedAt = priorStartedAt;
      if (job.enabled) advancePastSlot(job, now);
    });
  }

  /**
   * The outcome could not be written: acknowledged and parked, so a one-shot
   * that did its work never comes back through the retry path.
   */
  markUnacked(id: string, status: CronOutcome): void {
    this.mutate((jobs) => {
      const job = jobs.find((j) => j.id === id);
      if (!job) return;
      job.lastRunAt = Date.now();
      job.lastStatus = status;
      job.lastCompletedRunId = job.lastRunId ?? null;
      job.enabled = false;
      job.nextRunAt = null;
    });
  }

  /**
   * Runs dispatched but never acknowledged, before the first scan; each goes
   * through settleInterruptedRun. Also settles a legacy resume marker.
   */
  recoverInterrupted(): { parked: InterruptedSkip[]; recurring: CronJob[] } {
    return this.mutate((jobs) => {
      const now = Date.now();
      const parked: InterruptedSkip[] = [];
      const recurring: CronJob[] = [];
      for (const job of jobs) {
        const legacyResume = !isInterrupted(job) && job.interruptedAt != null;
        if (!isInterrupted(job) && !legacyResume) continue;
        const wasEnabled = job.enabled;
        // Either way the moment of the interruption is unknown here (the
        // daemon was not alive to see it), so it is not invented.
        settleInterruptedRun(job, now, null);
        if (isSingleFire(job)) {
          parked.push({ job: { ...job }, reason: wasEnabled ? "once-interrupted" : "once-disabled" });
        } else {
          recurring.push({ ...job });
        }
      }
      return { parked, recurring };
    });
  }

  markRun(id: string, status: CronOutcome): void {
    this.mutate((jobs) => {
      const i = jobs.findIndex((j) => j.id === id);
      const job = jobs[i];
      if (job === undefined) return;

      const now = Date.now();
      job.lastRunAt = now;
      job.lastStatus = status;
      // Acknowledge the dispatch token: this is what makes the run "completed"
      // for isInterrupted.
      job.lastCompletedRunId = job.lastRunId ?? null;
      // The legacy resume counter (see CronJob.resumeAttempts).
      if (status !== "error") delete job.resumeAttempts;

      if (status !== "error" && job.deleteAfterRun) {
        jobs.splice(i, 1);
        return;
      }

      // Disabled while it ran: no next run (enabling it again computes one).
      if (!job.enabled) {
        job.nextRunAt = null;
        return;
      }

      if (job.schedule.kind === "every") {
        // From the scheduled time, not completion, or durations drift; a slot
        // already past restarts the cadence from now, no burst.
        const scheduled = job.nextRunAt ?? now;
        const next = scheduled + job.schedule.everyMs;
        job.nextRunAt = next > now ? next : nextRunOrTurnOff(job, now);
      } else if (job.schedule.kind !== "at") {
        job.nextRunAt = nextRunOrTurnOff(job, now);
      } else if (status === "error" && (job.retryCount ?? 0) < ONE_SHOT_MAX_RETRIES) {
        // A one-shot is the deliverable (usually a reminder): a failed run gets
        // a bounded number of delayed retries instead of being silently
        // disabled. A recurring job's next slot is its retry.
        job.retryCount = (job.retryCount ?? 0) + 1;
        job.nextRunAt = now + ONE_SHOT_RETRY_DELAY_MS;
      } else {
        job.enabled = false;
        job.nextRunAt = null;
      }
    });
  }

  /**
   * Due runs past their window (src/cron/AGENTS.md). Never skipped: `exclude`
   * (in flight or awaiting an outcome write), and a one-shot awaiting the
   * retry of a run that did fire.
   */
  skipStaleRuns(exclude: ReadonlySet<string> = new Set(), now = Date.now()): StaleSkip[] {
    return this.mutate((jobs) => {
      const skipped: StaleSkip[] = [];
      for (const job of jobs) {
        if (exclude.has(job.id)) continue;
        const skip = skipIfStale(job, now);
        if (skip) skipped.push(skip);
      }
      return skipped;
    });
  }

  /**
   * The same rule for one run given back unrun that is about to be claimed
   * again (it waited in memory, out of the scan): past its window it is
   * skipped as the scan skips it, notice and all, and not run late.
   */
  skipStaleRun(id: string, now = Date.now()): StaleSkip | undefined {
    return this.mutate((jobs) => {
      const job = jobs.find((j) => j.id === id);
      return job ? skipIfStale(job, now) ?? undefined : undefined;
    });
  }

  /** Including ones older versions parked silently. */
  unreportedParkedOneShots(): CronJob[] {
    return this.list().filter((job) =>
      !job.enabled && job.lastStatus === "interrupted" && isSingleFire(job) && job.interruptNotifiedAt == null);
  }

  /** Recurring jobs with an interrupted run the owner has not been told about. */
  unreportedInterruptedRecurring(): CronJob[] {
    return this.list().filter((job) => job.interruptNotice != null);
  }

  /** By sequence number, so an interruption during the DM is not lost. */
  markRecurringInterruptNoticesSent(sent: ReadonlyArray<{ id: string; notice: InterruptNotice }>): void {
    if (sent.length === 0) return;
    this.mutate((jobs) => {
      for (const { id, notice } of sent) {
        const job = jobs.find((j) => j.id === id);
        const current = job?.interruptNotice;
        if (!job || current == null) continue;
        if (current.seq <= notice.seq) {
          job.interruptNotice = null;
        } else {
          // Interrupted again while the DM was in flight: drop only what was
          // reported, keep the newer ones (they are appended after it).
          const newer = current.seq - notice.seq;
          job.interruptNotice = {
            seq: current.seq,
            count: Math.max(1, current.count - notice.count),
            runs: current.runs.slice(-newer),
          };
        }
      }
    });
  }

  /** Jobs turned off for a schedule that can't be evaluated, which the owner has not been told about. */
  unreportedScheduleErrors(): CronJob[] {
    return this.list().filter((job) => job.scheduleErrorNotice != null);
  }

  markScheduleErrorsSent(ids: readonly string[]): void {
    if (ids.length === 0) return;
    this.mutate((jobs) => { for (const job of jobs) if (ids.includes(job.id)) job.scheduleErrorNotice = null; });
  }

  /** Jobs with a stale skip the owner has not been told about. */
  unreportedSkips(): CronJob[] {
    return this.list().filter((job) => job.skipNotice != null);
  }

  /** Exactly the notices sent; newer skips stay. */
  markSkipNoticesSent(sent: ReadonlyArray<{ id: string; notice: SkipNotice }>): void {
    if (sent.length === 0) return;
    this.mutate((jobs) => {
      for (const { id, notice } of sent) {
        const job = jobs.find((j) => j.id === id);
        const current = job?.skipNotice;
        if (!job || current == null) continue;
        if (current.seq <= notice.seq) job.skipNotice = null;
        else job.skipNotice = { ...current, count: Math.max(1, current.count - notice.count) };
      }
    });
  }

  /** Record that the owner was told about these parked one-shots. */
  markInterruptNotified(ids: readonly string[], now = Date.now()): void {
    if (ids.length === 0) return;
    this.mutate((jobs) => {
      for (const job of jobs) if (ids.includes(job.id)) job.interruptNotifiedAt = now;
    });
  }

  getDueJobs(): CronJob[] {
    const now = Date.now();
    return this.list().filter((j) => j.enabled && j.nextRunAt !== null && j.nextRunAt <= now);
  }
}

function readJobs(db: TomoDb): CronJob[] {
  return db.all<{ job: string }>("SELECT job FROM cron_jobs ORDER BY seq").map((r) => JSON.parse(r.job) as CronJob);
}

// --- Connections --------------------------------------------------------------

/** See sharedTomoDb (src/db): one connection per database per process. */
function sharedDb(path: string): TomoDb {
  return sharedTomoDb(path);
}

/** Close the shared connections (tests that remove their database). */
export function closeCronStoreConnections(): void {
  closeSharedTomoDbs();
}

// --- The legacy jobs file -------------------------------------------------------

/** `data/cron/jobs.json`, beside the database's `data/` directory. */
export function legacyCronJobsPath(dbPath: string): string {
  return join(dirname(dbPath), "cron", "jobs.json");
}

/**
 * Digest of the last jobs file imported: a file with it is never imported
 * again (a crash before the placeholder, a backup restored around the first
 * import). The export's file carries `exportedAt`, so it never matches.
 */
export const CRON_IMPORTED_KEY = "legacy_cron_jobs_imported";

/**
 * Set by the rollback export: the legacy file now continues from the table,
 * so store calls refuse and its import REPLACES the table (an older Tomo may
 * have removed jobs). Unset, a jobs file there started fresh and is MERGED.
 * Cleared by that import, or a start that finds only the placeholder.
 */
export const CRON_EXPORTED_KEY = "legacy_cron_jobs_exported";

/** No `jobs` array: an older Tomo refuses it as unreadable instead of seeing a fresh install. */
function cronPlaceholder(dbPath: string): { movedToDatabase: string; note: string } {
  return {
    movedToDatabase: dbPath,
    note: "Tomo keeps its scheduled tasks in its database now (table cron_jobs). This file is deliberately not a jobs file, "
      + "so an older Tomo refuses to schedule instead of seeing no tasks. To go back to an older Tomo: "
      + "`tomo stop && tomo db export cron`, then install it.",
  };
}

type LegacyState =
  | { kind: "absent" }
  | { kind: "placeholder" }
  | { kind: "jobs"; jobs: CronJob[]; digest: string; raw: string }
  | { kind: "unreadable"; error: CronStoreReadError };

function readLegacy(path: string): LegacyState {
  let raw: Buffer;
  try {
    raw = readFileSync(path);
  } catch (err) {
    if (isEnoent(err)) return { kind: "absent" };
    return { kind: "unreadable", error: new CronStoreReadError(path, err) };
  }
  try {
    const data = JSON.parse(raw.toString("utf-8")) as Record<string, unknown> | null;
    if (isPlaceholder(data, ["jobs"])) {
      return { kind: "placeholder" };
    }
  } catch {
    /* parseCronStore below says why */
  }
  try {
    const { jobs } = parseCronStore(path, raw.toString("utf-8"));
    return { kind: "jobs", jobs, digest: digestOf(raw), raw: raw.toString("utf-8") };
  } catch (err) {
    return { kind: "unreadable", error: err as CronStoreReadError };
  }
}

/** After a rollback export, or while an unimported or unreadable jobs file sits at the legacy path. */
function assertLegacyImported(db: TomoDb, legacyPath: string): void {
  if (metaValue(db, CRON_EXPORTED_KEY) !== undefined) {
    throw new CronStoreReadError(legacyPath, null, "the jobs were exported for a rollback (`tomo db export cron`); Tomo imports that file when it starts");
  }
  // Not existsSync: it says "absent" for a file it cannot reach too (a
  // directory without search permission). readLegacy tells ENOENT apart.
  const state = readLegacy(legacyPath);
  if (state.kind === "absent" || state.kind === "placeholder") return;
  if (state.kind === "unreadable") throw state.error;
  if (metaValue(db, CRON_IMPORTED_KEY) === state.digest) return;
  throw new CronStoreReadError(legacyPath, null, "this jobs file has not been imported into the database yet; Tomo imports it when it starts");
}

export type CronImportOutcome =
  | { kind: "none" }
  | { kind: "imported"; jobs: number; aside: string | null }
  | { kind: "unreadable"; error: CronStoreReadError };

/**
 * At daemon start, before anything schedules: one transaction imports the
 * legacy file (replacing the table after a rollback export, else merging, the
 * file winning per id) and records its digest; then the placeholder. Bad
 * `every` intervals come in disabled. An unreadable file stays, and every
 * store call refuses until it is fixed.
 */
export function importLegacyCronJobs(dbPath: string): CronImportOutcome {
  const path = legacyCronJobsPath(dbPath);
  const state = readLegacy(path);
  if (state.kind === "unreadable") {
    log.error({ err: state.error.cause ?? state.error, file: path }, "Cron jobs file could not be read; not imported, and scheduled tasks stay off until it is fixed");
    return { kind: "unreadable", error: state.error };
  }
  const db = sharedDb(dbPath);
  if (state.kind === "absent" || state.kind === "placeholder") {
    if (state.kind === "absent") writePlaceholder(path, cronPlaceholder(dbPath));
    // A rollback export that marked the table but never wrote its file (it
    // failed or was killed): the table is still the truth.
    if (deleteMeta(db, CRON_EXPORTED_KEY) > 0) {
      log.warn({ file: path }, "A cron rollback export never wrote its file; the jobs stay in the database");
    }
    return { kind: "none" };
  }
  const imported = db.transaction(() => {
    if (metaValue(db, CRON_IMPORTED_KEY) === state.digest) {
      // Already in the table. Beside an export mark it is not the export
      // (that one never has an imported digest): the export never landed in
      // this state of things (a restored backup), and the table is the truth.
      deleteMeta(db, CRON_EXPORTED_KEY);
      return null;
    }
    const replace = metaValue(db, CRON_EXPORTED_KEY) !== undefined;
    const before = Number(db.get<{ n: number }>("SELECT count(*) AS n FROM cron_jobs")?.n ?? 0);
    if (replace) db.run("DELETE FROM cron_jobs");
    const seen = new Set<string>();
    for (const job of state.jobs) {
      if (seen.has(job.id)) {
        log.warn({ jobId: job.id, name: job.name }, "Cron jobs file has two jobs with one id; importing the first");
        continue;
      }
      seen.add(job.id);
      holdBadInterval(job, path);
      db.run("INSERT INTO cron_jobs (id, job) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET job = excluded.job", job.id, JSON.stringify(job));
    }
    setMeta(db, CRON_IMPORTED_KEY, state.digest);
    deleteMeta(db, CRON_EXPORTED_KEY);
    return { jobs: seen.size, before, replace };
  });
  if (imported) {
    log.info({ file: path, jobs: imported.jobs, replaced: imported.replace }, "Imported the cron jobs file into the database");
    if (imported.before > 0) {
      log.warn({ inTable: imported.before }, imported.replace
        ? "The imported cron jobs file (an older Tomo continued from the rollback export) replaced the jobs in the database"
        : "Merged a cron jobs file an older Tomo started into the jobs already in the database (none removed)");
    }
  } else {
    log.info({ file: path }, "The cron jobs file is already in the database; replacing it with the placeholder");
  }
  // Never leaving the path empty (read as a fresh install): a copy aside, then
  // the placeholder renamed over. A crash between leaves a matching digest.
  let aside: string | null = null;
  try {
    aside = keepAside(path, state.raw);
    writePlaceholder(path, cronPlaceholder(dbPath));
  } catch (err) {
    log.warn({ err, file: path }, "Imported the cron jobs file but could not replace it with the placeholder; will retry next start");
  }
  return { kind: "imported", jobs: imported?.jobs ?? state.jobs.length, aside };
}

/** Firing it would spin the scheduler; `setEnabled` refuses to re-arm it. */
function holdBadInterval(job: CronJob, path: string): void {
  if (job.schedule.kind !== "every") return;
  const bad = everyIntervalReason(job.schedule.everyMs);
  if (bad === null) return;
  job.enabled = false;
  job.nextRunAt = null;
  log.warn({ jobId: job.id, name: job.name, schedule: job.schedule, reason: bad, file: path }, "Cron job has an unusable interval; imported it disabled");
}

/**
 * Writes the old jobs-file format, fsynced. `mark` (the rollback): the table
 * is marked exported in the same transaction. Returns the count.
 */
export function exportCronJobsToFile(db: TomoDb, out: string, opts: { mark: boolean }): number {
  const write = (jobs: CronJob[]): number => {
    mkdirSync(dirname(out), { recursive: true });
    // `exportedAt` is ignored by an older Tomo; it keeps this file's digest
    // from ever matching a file imported before (CRON_IMPORTED_KEY).
    writeJsonAtomicSync(out, { version: 1, revision: 1, exportedAt: new Date().toISOString(), jobs }, { fsync: true });
    return jobs.length;
  };
  if (!opts.mark) return write(readJobs(db));
  // Snapshot and mark commit together before the file: from the mark on every
  // call refuses, and a file without the mark would be merged, reviving
  // deleted jobs. A mark whose file never landed is undone below or at start.
  const jobs = db.transaction(() => {
    setMeta(db, CRON_EXPORTED_KEY, new Date().toISOString());
    return readJobs(db);
  });
  try {
    return write(jobs);
  } catch (err) {
    // Only when the file did not land: a landed file without the mark would be
    // merged on import instead of replacing the table.
    if (legacyCronFileReplaceable(out)) {
      try { deleteMeta(db, CRON_EXPORTED_KEY); } catch { /* the next start undoes it */ }
    }
    throw err;
  }
}

/** Is the file at `path` absent, or only the placeholder (safe for a rollback export to replace)? */
export function legacyCronFileReplaceable(path: string): boolean {
  const state = readLegacy(path);
  return state.kind === "absent" || state.kind === "placeholder";
}

/** Never "no jobs": recovery would "succeed" with nothing to recover. `path`: the database or the file in the way. */
export class CronStoreReadError extends Error {
  readonly path: string;
  /** What is wrong, in a phrase the CLI can print. */
  readonly detail: string | undefined;

  constructor(path: string, cause: unknown, detail?: string) {
    super(`cron store could not be read: ${path}${detail ? ` (${detail})` : cause ? ` (${(cause as Error)?.message ?? cause})` : ""}`, { cause });
    this.name = "CronStoreReadError";
    this.path = path;
    this.detail = detail ?? (cause ? String((cause as Error)?.message ?? cause) : undefined);
  }
}

/** No I/O. */
export function parseCronStore(path: string, raw: string): { jobs: CronJob[] } {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    throw new CronStoreReadError(path, err);
  }
  if (!isRecord(data) || !isUnknownArray(data.jobs)) {
    throw new CronStoreReadError(path, new Error("missing or malformed `jobs` array"));
  }
  // Each entry has to be a job record: a `null` or a truncated object would
  // otherwise surface later as a TypeError in the scheduler's due-scan, never
  // recognised as the read failure it is.
  const jobs: CronJob[] = [];
  for (const [index, entry] of data.jobs.entries()) {
    if (!isJobRecord(entry)) throw new CronStoreReadError(path, new Error(`jobs[${index}] is not a job record`));
    jobs.push(entry);
  }
  return { jobs };
}

const SCHEDULE_KINDS: ReadonlySet<string> = new Set(["at", "every", "cron"]);

/** Required fields only; optional bookkeeping fields predate some records. */
function isJobRecord(entry: unknown): entry is CronJob {
  if (entry === null || typeof entry !== "object") return false;
  const j = entry as Record<string, unknown>;
  const schedule = j.schedule as Record<string, unknown> | null | undefined;
  return (
    typeof j.id === "string" &&
    typeof j.name === "string" &&
    typeof j.enabled === "boolean" &&
    schedule !== null && typeof schedule === "object" &&
    typeof schedule.kind === "string" && SCHEDULE_KINDS.has(schedule.kind) &&
    typeof j.message === "string" &&
    // Absent is a real state (`canManageJob` assigns such orphans to the
    // owner); a non-string is not.
    (j.sessionKey === undefined || typeof j.sessionKey === "string") &&
    typeof j.deleteAfterRun === "boolean" &&
    typeof j.createdAt === "number" &&
    (j.nextRunAt === null || typeof j.nextRunAt === "number") &&
    (j.lastRunAt === null || typeof j.lastRunAt === "number") &&
    (j.lastStatus === null || typeof j.lastStatus === "string")
  );
}

/** An unevaluable schedule, or one with no run left (unless its last is still due), turns that job off with a notice, not the whole write. */
function nextRunOrTurnOff(job: CronJob, now: number, lastRunDue = false): number | null {
  try {
    // computeNextRun answers null, not an error, for an interval out of bounds.
    const reason = job.schedule.kind === "every" ? everyIntervalReason(job.schedule.everyMs) : null;
    if (reason !== null) throw new Error(reason);
    const next = computeNextRun(job.schedule, now);
    if (next === null && !lastRunDue) throw new Error("it has no run left");
    return next;
  } catch (err) {
    job.enabled = false;
    job.scheduleErrorNotice = errorMessage(err);
    log.error({ err, jobId: job.id, name: job.name }, "Cron job's schedule can't be evaluated; turned off, owner will be told");
    return null;
  }
}

/**
 * The never-auto-re-run policy, for shutdown and recovery alike: token
 * acknowledged, `lastStatus` and `lastInterruptedAt` set (`interruptedAt`
 * null: the run's start stands in), the legacy marker cleared. A single-fire
 * job is parked unreported, so the owner report asks; a recurring job moves
 * to its next slot from now with an `interruptNotice`.
 */
function settleInterruptedRun(job: CronJob, now: number, interruptedAt: number | null): void {
  const startedAt = job.lastStartedAt ?? null;
  job.lastCompletedRunId = job.lastRunId ?? null;
  job.lastRunAt = interruptedAt ?? startedAt ?? now;
  job.lastStatus = "interrupted";
  job.lastInterruptedAt = interruptedAt ?? startedAt ?? now;
  if (job.interruptedAt != null) job.interruptedAt = null;
  if (job.resumeAttempts !== undefined) delete job.resumeAttempts;
  if (isSingleFire(job)) {
    job.enabled = false;
    job.nextRunAt = null;
    // A new incident: the owner has not been told about this one.
    if (job.interruptNotifiedAt != null) job.interruptNotifiedAt = null;
    return;
  }
  const missed = job.enabled ? advancePastSlot(job, now) : undefined;
  job.interruptNotice = withInterruptedRun(job.interruptNotice ?? null, { startedAt, interruptedAt, ...(missed ? { missed } : {}) });
}

/** An enabled recurring job's run slot passed without a re-run: its next slot, and the slots missed meanwhile. */
function advancePastSlot(job: CronJob, now: number): InterruptedRun["missed"] {
  const slot = job.nextRunAt;
  const every = job.schedule.kind === "every" ? job.schedule.everyMs : null;
  if (every !== null && everyIntervalReason(every) === null && job.nextRunAt !== null) {
    // Keep the job's own grid: advance the run's slot by whole periods to the
    // first one in the future, however long the downtime, rather than
    // re-anchoring the cadence at recovery time.
    const scheduled = job.nextRunAt;
    job.nextRunAt = scheduled + (Math.floor(Math.max(0, now - scheduled) / every) + 1) * every;
  } else {
    job.nextRunAt = nextRunOrTurnOff(job, now);
  }
  return slot !== null && job.enabled ? missedSlots(job.schedule, slot, now) : undefined;
}

/**
 * The notice with one more run. Accumulated, never overwritten: a job
 * interrupted again before the owner heard about the first keeps both.
 */
function withInterruptedRun(prior: InterruptNotice | null, run: InterruptedRun): InterruptNotice {
  const runs = [...(prior?.runs ?? []), run].slice(-MAX_INTERRUPT_NOTICE_RUNS);
  return { seq: (prior?.seq ?? 0) + 1, count: (prior?.count ?? 0) + 1, runs };
}

/** Per-job cap on the interruption details kept for the owner report. */
export const MAX_INTERRUPT_NOTICE_RUNS = 10;

/**
 * Dispatched and never acknowledged: in flight, or at scheduler start, died
 * mid-run. Tokens, not timestamps, so a clock stepping back cannot re-fire
 * work. Records without `lastRunId` read as never interrupted.
 */
export function isInterrupted(job: CronJob): boolean {
  const runId = job.lastRunId;
  if (runId == null) return false;
  return (job.lastCompletedRunId ?? null) !== runId;
}

/** Moves `job` past a due run missed by more than its window (`skipStaleRuns`), with its durable notice; null when it is not one. */
function skipIfStale(job: CronJob, now: number): StaleSkip | null {
  if (!job.enabled || job.nextRunAt === null) return null;
  // A legacy resume marker is not a missed slot; recoverInterrupted settles it.
  if (job.interruptedAt != null) return null;
  const singleFire = isSingleFire(job);
  if (singleFire && (job.retryCount ?? 0) > 0) return null;
  const dueAt = job.nextRunAt;
  const windowMs = staleWindowMs(job, dueAt);
  const lateByMs = now - (singleFire ? Math.max(dueAt, job.heldAt ?? dueAt) : dueAt);
  if (windowMs === 0 || lateByMs <= windowMs) return null;
  if (singleFire) {
    job.enabled = false;
    job.nextRunAt = null;
    job.lastSkippedAt = now;
    job.skipNotice = { seq: (job.skipNotice?.seq ?? 0) + 1, count: 1, lateByMs, windowMs, dueAt };
    return { job: { ...job }, lateByMs, windowMs };
  }
  // `every`: keep the phase, the next slot on the job's own grid, not
  // `now + interval` (a 09:00 daily job skipped at 16:00 stays a 09:00 job).
  const next = job.schedule.kind === "every" && everyIntervalReason(job.schedule.everyMs) === null
    ? dueAt + (Math.floor(lateByMs / job.schedule.everyMs) + 1) * job.schedule.everyMs
    : nextRunOrTurnOff(job, now, true);
  // No future slot: leave it due rather than store the dead shape
  // `enabled: true, nextRunAt: null` that nothing ever fires.
  if (next === null) {
    if (!job.enabled) job.nextRunAt = null;
    return null;
  }
  job.nextRunAt = next;
  job.lastSkippedAt = now;
  // Durable, so the owner still hears about it after a restart or a
  // failed DM; cleared by markSkipNoticesSent.
  const prior = job.skipNotice ?? null;
  job.skipNotice = { seq: (prior?.seq ?? 0) + 1, count: (prior?.count ?? 0) + 1, lateByMs, windowMs };
  return { job: { ...job }, lateByMs, windowMs };
}
