import { CronStore } from "./store.js";
import { isSingleFire, type StaleSkip } from "./schedule.js";
import type { CronJob, CronOutcome, InterruptedRun } from "./types.js";
import { log } from "../logger.js";
import type { Agent } from "../agent.js";
import { formatTomoEvent, neutralizeTomoEventTags } from "../tomo-event.js";
import { watchBus } from "../watch/bus.js";
import { formatDuration } from "./format.js";
import { formatDateTime, joinText, ownerT, type OwnerText } from "../i18n/index.js";
import { truncateLine } from "../truncate.js";

/**
 * Due-scan cadence, and so the floor on how often a job can fire:
 * `MIN_EVERY_MS` in schedule.ts mirrors it, and a test pins the two together.
 */
export const POLL_INTERVAL_MS = 30_000;
/**
 * How many times an outcome write is retried before the job is parked. The
 * turn already ran; what is failing is bookkeeping, so retrying is cheap and
 * giving up must not look like "never ran".
 */
const ACK_MAX_ATTEMPTS = 3;
/** Retry cadence for an owner report that could not be delivered. */
export const OWNER_REPORT_RETRY_MS = 10 * 60_000;
/** How much of a job's message a skipped or parked notice quotes. */
const JOB_EXCERPT_MAX = 120;

interface PendingAck {
  outcome: CronOutcome;
  runId: string;
  attempts: number;
}

export class CronScheduler {
  private store: CronStore;
  private agent: Agent;
  private timer: ReturnType<typeof setInterval> | null = null;
  // Jobs currently running an agent turn. A run can outlast the poll and
  // nextRunAt only advances after it completes, so due-scans skip these, and
  // only these: a whole-tick guard would make one slow job delay every job
  // that becomes due while it runs.
  private inFlight = new Set<string>();
  /**
   * Runs whose turn finished but whose outcome could not be written. Their
   * nextRunAt is still in the past, so the next scan would dispatch them
   * again. Held out of the scan and retried on every tick.
   */
  private pendingAcks = new Map<string, PendingAck>();
  /** Interrupted-run recovery has completed (once per process). */
  private recovered = false;
  /** Earliest time the next owner report may be attempted. */
  private nextOwnerReportAt = 0;
  private reportingToOwner = false;

  constructor(agent: Agent, store: CronStore = new CronStore()) {
    this.store = store;
    this.agent = agent;
  }

  start(): void {
    log.info("Cron scheduler started");
    // The first tick runs recovery before it scans (see tick()).
    void this.tick();
    this.timer = setInterval(() => void this.tick(), POLL_INTERVAL_MS);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    log.info("Cron scheduler stopped");
  }

  private async tick(): Promise<void> {
    // Outcome writes that failed earlier come first: until one lands, its job
    // still looks due on disk.
    this.flushPendingAcks();

    // Settling runs the previous daemon left in flight is a precondition for
    // scanning. The in-flight guard is memory-only and nextRunAt only advances
    // when a run completes, so a scan before recovery would re-fire whatever
    // was mid-turn when the daemon went down (commonly `tomo restart` from
    // inside a cron turn), which CronStore.recoverInterrupted forbids. If
    // recovery cannot persist, skip the scan and retry next tick: a late job
    // beats a duplicated one.
    if (!this.ensureRecovered()) return;

    // Lateness before the due-scan: runs missed by more than their staleness
    // window do not fire (a recurring job moves to its next slot, a one-shot
    // is parked). Before the owner report, so an outage's skips and parked
    // one-shots go out as one message.
    try {
      const busy = new Set([...this.inFlight, ...this.pendingAcks.keys()]);
      const skipped = this.store.skipStaleRuns(busy);
      for (const skip of skipped) logStaleSkip(skip);
      if (skipped.length > 0) this.nextOwnerReportAt = 0;
    } catch (err) {
      log.error({ err }, "Cron staleness check failed");
    }

    // Tell the owner what will not happen on its own: on the first tick,
    // whenever something new happens, and every OWNER_REPORT_RETRY_MS until a
    // report goes through.
    this.reportToOwnerIfDue();

    // The scan-and-dispatch below is synchronous (execute() marks the job
    // in-flight before its first await), so overlapping ticks cannot
    // double-dispatch a job.
    let dueJobs: CronJob[];
    try {
      dueJobs = this.store
        .getDueJobs()
        .filter((job) => !this.inFlight.has(job.id) && !this.pendingAcks.has(job.id));
    } catch (err) {
      // An unhandled rejection here would kill the daemon.
      log.error({ err }, "Cron tick failed");
      return;
    }
    // Dispatch due jobs concurrently: a turn can take minutes, and running
    // them serially would delay every other due job by that much. Jobs on the
    // same session still serialize through the agent's per-session queue;
    // each markRun is one synchronous write transaction.
    await Promise.allSettled(dueJobs.map((job) => this.execute(job.id)));
  }

  /** True when it is safe to scan for due jobs. Retried on every tick. */
  private ensureRecovered(): boolean {
    if (this.recovered) return true;
    let outcome: ReturnType<CronStore["recoverInterrupted"]>;
    try {
      outcome = this.store.recoverInterrupted();
    } catch (err) {
      log.error(
        { err },
        "Cron interrupted-run recovery failed; skipping the due-scan until it succeeds",
      );
      return false;
    }
    this.recovered = true;
    // Never re-run automatically (see CronStore.recoverInterrupted): both
    // kinds are reported to the owner by reportToOwner.
    for (const { job, reason } of outcome.parked) {
      log.warn(
        { jobId: job.id, name: job.name, startedAt: job.lastStartedAt, runId: job.lastRunId, reason },
        reason === "once-disabled"
          ? "Cron one-shot was interrupted while disabled; parked, owner will be told"
          : "Cron one-shot was interrupted before it finished; parked (not re-run), owner will be asked",
      );
    }
    for (const job of outcome.recurring) {
      log.warn(
        { jobId: job.id, name: job.name, startedAt: job.lastStartedAt, runId: job.lastRunId, nextRunAt: job.nextRunAt },
        "Cron run was interrupted before it finished; recorded as interrupted, waiting for the next normal slot (no catch-up)",
      );
    }
    return true;
  }

  /** Starts an owner report when one is due and none is in flight. */
  private reportToOwnerIfDue(): void {
    if (this.reportingToOwner || Date.now() < this.nextOwnerReportAt) return;
    this.nextOwnerReportAt = Date.now() + OWNER_REPORT_RETRY_MS;
    this.reportingToOwner = true;
    // Caught here: reportToOwner handles its expected failures itself, but
    // anything unexpected must not become an unhandled rejection that takes
    // the daemon down. What it would have reported stays pending on disk.
    void this.reportToOwner()
      .catch((err: unknown) => { log.error({ err }, "Cron owner report failed unexpectedly; will retry"); })
      .finally(() => { this.reportingToOwner = false; });
  }

  /**
   * One DM to the owner (direct, no model turn) covering everything that will
   * not happen on its own:
   *
   * - jobs turned off because their schedule cannot be evaluated;
   * - recurring runs skipped as stale, so an outage is not discovered weeks
   *   later as "the backup never ran that night";
   * - one-shots skipped as stale, each named with the time it was due;
   * - one-shots parked after an interruption (each reported once:
   *   interruptNotifiedAt);
   * - recurring runs that were interrupted.
   *
   * All of it is pending on disk (scheduleErrorNotice, skipNotice,
   * interruptNotifiedAt, interruptNotice), so a failed DM or a restart loses
   * nothing; a failed attempt is retried after OWNER_REPORT_RETRY_MS.
   */
  private async reportToOwner(): Promise<void> {
    let parked: CronJob[];
    let skips: CronJob[];
    let interrupted: CronJob[];
    let broken: CronJob[];
    try {
      parked = this.store.unreportedParkedOneShots();
      skips = this.store.unreportedSkips();
      interrupted = this.store.unreportedInterruptedRecurring();
      broken = this.store.unreportedScheduleErrors();
    } catch (err) {
      log.error({ err }, "Could not read skipped or parked cron jobs to report");
      return;
    }
    if (parked.length === 0 && skips.length === 0 && interrupted.length === 0 && broken.length === 0) return;

    const t = ownerT("notices");
    const at = (ms: number) => formatDateTime(ms);
    const next = (job: CronJob) => job.nextRunAt ? t("cron.next", { at: at(job.nextRunAt) }) : "";
    const sections: OwnerText[] = [];
    if (broken.length > 0) {
      sections.push(joinText([
        t("cron.broken", { count: broken.length }),
        ...broken.map((job) => t("cron.brokenItem", { name: job.name, id: job.id, reason: job.scheduleErrorNotice! })),
        t("cron.brokenFooter"),
      ]));
    }
    const skippedOnce = skips.filter(isSingleFire);
    const skippedRecurring = skips.filter((job) => !isSingleFire(job));
    if (skippedOnce.length > 0) {
      sections.push(joinText([
        t("cron.skippedOnce", { count: skippedOnce.length }),
        ...skippedOnce.map((job) => {
          const { lateByMs, dueAt } = job.skipNotice!;
          return t("cron.skippedOnceItem", {
            name: job.name, id: job.id, due: at(dueAt ?? (job.lastSkippedAt ?? Date.now()) - lateByMs), excerpt: truncateLine(job.message, JOB_EXCERPT_MAX),
          });
        }),
        t("cron.skippedOnceFooter"),
      ]));
    }
    if (skippedRecurring.length > 0) {
      sections.push(joinText([
        t("cron.skipped", { count: skippedRecurring.length }),
        ...skippedRecurring.map((job) => {
          const { lateByMs, windowMs, count } = job.skipNotice!;
          return t("cron.skipItem", {
            name: job.name, id: job.id, times: count > 1 ? t("cron.skipTimes", { count }) : "",
            late: formatDuration(lateByMs), window: formatDuration(windowMs), next: next(job),
          });
        }),
        t("cron.skipFooter"),
      ]));
    }
    if (parked.length > 0) {
      sections.push(joinText([
        t("cron.parked", { count: parked.length }),
        ...parked.map((job) => {
          const started = job.lastStartedAt ?? job.lastRunAt;
          const interrupted = job.lastRunAt != null && job.lastRunAt !== started ? job.lastRunAt : null;
          const when = !started ? ""
            : interrupted ? t("cron.parkedStartedInterrupted", { started: at(started), interrupted: at(interrupted) })
            : t("cron.parkedStarted", { started: at(started) });
          return t("cron.parkedItem", { name: job.name, id: job.id, when, excerpt: truncateLine(job.message, JOB_EXCERPT_MAX) });
        }),
        t("cron.parkedFooter"),
      ]));
    }
    if (interrupted.length > 0) {
      sections.push(joinText([
        t("cron.interrupted", { count: interrupted.length }),
        ...interrupted.map((job) => {
          const { count, runs } = job.interruptNotice!;
          const describe = ({ startedAt, interruptedAt, missed }: InterruptedRun) => t("cron.run", {
            started: startedAt ? t("cron.runStarted", { at: at(startedAt) }) : "",
            stopped: interruptedAt ? t("cron.runStopped", { at: at(interruptedAt) }) : t("cron.runStoppedUnknown"),
            gap: missed && missed.count > 0
              ? t("cron.runGap", { count: missed.count, range: missed.count === 1 ? at(missed.from) : t("cron.runGapRange", { from: at(missed.from), to: at(missed.to) }) })
              : "",
          });
          const times = count <= 1 ? ""
            : runs.length < count ? t("cron.interruptedTimesShown", { count, shown: runs.length })
            : t("cron.interruptedTimes", { count });
          return t("cron.interruptedItem", { name: job.name, id: job.id, times, runs: joinText(runs.map(describe), t("cron.runSeparator")), next: next(job) });
        }),
        t("cron.interruptedFooter"),
      ]));
    }
    const ids = {
      skipped: skips.map((job) => job.id),
      parked: parked.map((job) => job.id),
      interrupted: interrupted.map((job) => job.id),
      broken: broken.map((job) => job.id),
    };
    const sentSkips = skips.map((job) => ({ id: job.id, notice: { ...job.skipNotice! } }));
    const sentInterrupts = interrupted.map((job) => ({
      id: job.id,
      notice: { ...job.interruptNotice!, runs: [...job.interruptNotice!.runs] },
    }));
    let delivered: boolean;
    try {
      // Owner only: the excerpts may come from any session's jobs.
      delivered = await this.agent.notifyOwner(joinText(sections, "\n\n"));
    } catch (err) {
      log.error({ err, ...ids }, "Could not tell the owner about skipped or interrupted cron runs; will retry");
      return;
    }
    if (!delivered) {
      // Nothing was delivered; it all stays pending on disk for a later try.
      log.warn(ids, "No owner DM to report skipped or interrupted cron runs to; will retry");
      return;
    }
    log.info(ids, "Told the owner about skipped or interrupted cron runs");
    // Each acknowledgement on its own: one failing must not re-send the other.
    try { this.store.markScheduleErrorsSent(ids.broken); } catch (err) {
      log.error({ err, jobIds: ids.broken }, "Could not record that cron jobs turned off for their schedule were reported");
    }
    try { this.store.markSkipNoticesSent(sentSkips); } catch (err) {
      log.error({ err, jobIds: ids.skipped }, "Could not record that skipped cron runs were reported");
    }
    try { this.store.markInterruptNotified(ids.parked); } catch (err) {
      log.error({ err, jobIds: ids.parked }, "Could not record that interrupted cron one-shots were reported");
    }
    try { this.store.markRecurringInterruptNoticesSent(sentInterrupts); } catch (err) {
      log.error({ err, jobIds: ids.interrupted }, "Could not record that interrupted recurring cron runs were reported");
    }
  }

  private async execute(jobId: string): Promise<void> {
    const job = this.store.get(jobId);
    if (!job) return;

    // `job` is read once, before markStarted changes the stored row.
    const { name, message, sessionKey } = job;
    const interruptedAt = job.interruptedAt ?? null;
    // What markStarted overwrites, for rolling it back if shutdown refuses the
    // turn before it ever reaches the model.
    const prior = { lastStartedAt: job.lastStartedAt ?? null, interruptedAt, lastStatus: job.lastStatus };

    // Everything past this point is inside the try, so no failure (a
    // markStarted write error included) can leave the job wedged in
    // `inFlight`, invisible to every later scan in this process.
    this.inFlight.add(jobId);
    try {
      // Persist "this run started" before dispatching, in the same synchronous
      // stretch as the in-flight guard: a daemon killed at any point from here
      // on leaves an unacknowledged run token, which recovery settles on the
      // next start as interrupted.
      let runId = this.store.markStarted(jobId, Date.now());
      if (runId === undefined) {
        // Removed, disabled or moved to a later slot between the due-scan and
        // dispatch (a concurrent CLI, web or tool call): nothing to run.
        log.info({ jobId, name }, "Cron job no longer due at dispatch; not run");
        return;
      }
      log.info({ jobId, name, runId }, "Cron triggered: %s", message);
      watchBus.publish({ type: "cron.fired", jobId, name });

      const cronMessage = formatTomoEvent(
        "cron",
        neutralizeTomoEventTags(`Scheduled task "${name}" triggered. ${message}`),
        { name },
      );
      // The turn's outcome and the recording of it are separate failures with
      // opposite handling: a turn that reports failure earns a retry, while a
      // write that fails after a successful turn must never be recorded as a
      // failure (a completed one-shot would run twice). So the outcome is
      // captured first and persisted second, by a path that cannot invent an
      // error.
      let ok: boolean;
      let shutdown: "refused" | "interrupted" | undefined;
      let empty = false;
      let stopped = false;
      let gone = false;
      try {
        // handleCronMessage never rejects: it reports the turn's outcome, so
        // agent failures land in lastStatus instead of reading as "ok".
        // waitForHandoff makes a run handed to a summoned session resolve when
        // that turn completes, not when it is queued.
        ok = await this.agent.handleCronMessage(cronMessage, sessionKey, {
          waitForHandoff: true,
          jobId,
          jobName: name,
          onShutdown: (kind) => { shutdown = kind; },
          // Waiting for the owner's session, the run has not started: on disk
          // the job is due (after a crash it runs if still inside its window,
          // and is not parked as interrupted), and this process keeps it out
          // of the scan through `inFlight`.
          whileWaiting: {
            release: () => {
              try {
                this.store.rollbackStarted(jobId, runId!, prior);
              } catch (err) {
                log.error({ err, jobId, runId }, "Could not give back the claim of a waiting cron run; after a crash it reads as interrupted");
              }
            },
            claim: () => {
              try {
                const again = this.store.markStarted(jobId, Date.now());
                gone = again === undefined;
                if (again !== undefined) runId = again;
              } catch (err) {
                log.error({ err, jobId }, "Could not claim a waiting cron run; it stays due");
                gone = true;
              }
              return !gone;
            },
          },
          onEmpty: () => { empty = true; },
          onStopped: () => { stopped = true; },
        });
      } catch (err) {
        // Unreachable by contract; a broken contract must not read as success.
        log.error({ err, jobId, runId }, "Cron turn rejected");
        ok = false;
      }
      if (gone) {
        log.info({ jobId, name }, "Cron run dropped while it waited: the job is no longer due, or could not be claimed");
        return;
      }
      // Graceful shutdown is not an outcome: acked "ok", a one-shot would be
      // deleted with nothing delivered, and a half-done recurring run
      // recorded as complete.
      //
      // - Refused before it reached the model: nothing happened, so
      //   markStarted is rolled back and the job runs after the restart, as
      //   scheduled.
      // - Cut short mid-turn (whoever asked for the restart, the job's own
      //   turn included): it may have partly run, so it is never re-run
      //   automatically. A one-shot is parked and the owner is asked after the
      //   restart; a recurring job records "interrupted" and waits for its
      //   next normal slot.
      if (shutdown === "refused") {
        try {
          this.store.rollbackStarted(jobId, runId, prior);
          log.warn({ jobId, runId }, "Cron run refused by shutdown before it started; left due for after the restart");
        } catch (err) {
          log.error({ err, jobId, runId }, "Could not roll back a cron run refused by shutdown; recovery will treat it as interrupted");
        }
        return;
      }
      if (shutdown === "interrupted") {
        try {
          this.store.markInterruptedByShutdown(jobId, runId);
          log.warn({ jobId, runId }, "Cron run cut short by shutdown; recorded as interrupted, will not be re-run automatically");
        } catch (err) {
          // The token stays unacknowledged; restart recovery settles it.
          log.error({ err, jobId, runId }, "Could not record a cron run cut short by shutdown; restart recovery will settle it");
        }
        watchBus.publish({ type: "cron.done", jobId, name, ok: false });
        return;
      }
      // Stopped by the owner is not an outcome either. Stop in the web UI ends
      // whichever turn is running in the owner conversation, which can be
      // this job's, and the turn settles cleanly. Settled as a shutdown
      // mid-turn is, except that the owner is told right away.
      if (stopped) {
        try {
          this.store.markInterruptedByShutdown(jobId, runId);
          log.warn({ jobId, runId }, "Cron run stopped by the owner; recorded as interrupted, will not be re-run automatically");
        } catch (err) {
          // The token stays unacknowledged; restart recovery settles it.
          log.error({ err, jobId, runId }, "Could not record a cron run stopped by the owner; restart recovery will settle it");
        }
        // The owner pressed Stop a moment ago: say now what became of the job, not at the next poll.
        this.nextOwnerReportAt = 0;
        this.reportToOwnerIfDue();
        watchBus.publish({ type: "cron.done", jobId, name, ok: false });
        return;
      }
      const outcome: CronOutcome = !ok ? "error" : empty ? "empty" : "ok";
      watchBus.publish({ type: "cron.done", jobId, name, ok: outcome === "ok" });
      if (outcome === "ok") {
        log.info({ jobId, runId }, "Cron completed successfully");
      } else if (outcome === "empty") {
        log.warn({ jobId, runId }, "Cron run ended with no reply text; recorded as empty");
      } else {
        log.warn({ jobId, runId }, "Cron run completed with errors");
      }
      this.ackRun(jobId, outcome, runId);
    } catch (err) {
      // Only reachable before the turn was dispatched (markStarted or event
      // formatting). Nothing ran, so nothing is recorded: the job stays due
      // and the next tick tries again.
      log.error({ err, jobId }, "Cron dispatch failed");
    } finally {
      this.inFlight.delete(jobId);
    }
  }

  /**
   * Record a finished run's outcome. On a write failure the run is queued for
   * retry rather than dropped: an unrecorded outcome leaves the job due, and
   * a completed run would be repeated.
   */
  private ackRun(jobId: string, outcome: CronOutcome, runId: string): void {
    try {
      this.store.markRun(jobId, outcome);
    } catch (err) {
      log.error({ err, jobId, runId, outcome }, "Could not record cron outcome; will retry");
      this.pendingAcks.set(jobId, { outcome, runId, attempts: 1 });
    }
  }

  /** Retry outcome writes that failed on an earlier tick. */
  private flushPendingAcks(): void {
    for (const [jobId, pending] of [...this.pendingAcks]) {
      if (pending.attempts < ACK_MAX_ATTEMPTS) {
        try {
          this.store.markRun(jobId, pending.outcome);
          this.pendingAcks.delete(jobId);
          log.info({ jobId, runId: pending.runId }, "Recorded cron outcome on retry");
        } catch (err) {
          pending.attempts++;
          log.error({ err, jobId, runId: pending.runId, attempts: pending.attempts }, "Cron outcome write failed again");
        }
        continue;
      }
      // Out of retries. Park the job instead of letting it look due: its turn
      // ran, and a one-shot in particular must not come back through the
      // failure-retry path as though it never fired.
      try {
        this.store.markUnacked(jobId, pending.outcome);
        this.pendingAcks.delete(jobId);
        log.warn(
          { jobId, runId: pending.runId, outcome: pending.outcome },
          "Cron outcome could not be recorded; job disabled as finished-but-unacked",
        );
      } catch (err) {
        // The store is unwritable. Keep holding the job out of the scan (this
        // process will not repeat it) and keep trying. A restart in this state
        // leaves the run token unacknowledged, so recovery settles the run as
        // interrupted: the safe reading of "we do not know".
        log.error({ err, jobId, runId: pending.runId }, "Cron job could not be parked after a failed outcome write");
      }
    }
  }
}

function logStaleSkip({ job, lateByMs, windowMs }: StaleSkip): void {
  log.warn(
    { jobId: job.id, name: job.name, lateByMs, windowMs, nextRunAt: job.nextRunAt },
    `Cron run skipped: missed its slot by ${formatDuration(lateByMs)}, more than its ${formatDuration(windowMs)} staleness window; next run ${job.nextRunAt ? new Date(job.nextRunAt).toISOString() : "none"}`,
  );
}
