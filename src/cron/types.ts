export type CronSchedule =
  | { kind: "at"; at: string }         // ISO-8601 or relative ("20m", "2h")
  | { kind: "every"; everyMs: number } // Fixed interval in ms
  | { kind: "cron"; expr: string; tz?: string }; // Cron expression

/**
 * Outcome of a run. `interrupted`: the daemon went away between dispatch and
 * completion (a restart, a crash). The turn may have done all, some or none of
 * its work, so it is never equated with success or failure.
 */
export type CronRunStatus = "ok" | "empty" | "error" | "interrupted";
/**
 * How a finished run is recorded. "empty": the turn ran but ended with no
 * reply text and not by the model's choice (EMPTY_REPLY). It is scheduled like
 * "ok" (the turn may have done its work; re-running could repeat it), but not
 * reported as one.
 */
export type CronOutcome = "ok" | "empty" | "error";

export interface CronJob {
  id: string;
  name: string;
  enabled: boolean;
  schedule: CronSchedule;
  message: string;
  /** Session key to deliver the triggered message to */
  sessionKey: string;
  /** Auto-delete after successful run (for one-shots) */
  deleteAfterRun: boolean;
  createdAt: number;
  /** Runtime state. */
  nextRunAt: number | null;
  lastRunAt: number | null;
  lastStatus: CronRunStatus | null;
  /**
   * When the most recent run was *dispatched*, written before the agent turn
   * starts (CronStore.markStarted). Shown to people, and the start time an
   * interruption report uses. Whether a run was interrupted is decided by the
   * run tokens (`lastRunId` vs `lastCompletedRunId`, see isInterrupted), not
   * by this timestamp.
   */
  lastStartedAt?: number | null;
  /** Id of the run `lastStartedAt` records; correlates logs and events. */
  lastRunId?: string | null;
  /**
   * The run id last acknowledged (completed, or settled by recovery).
   * `lastRunId !== lastCompletedRunId` defines an interrupted run. Tokens, not
   * timestamps, so a clock that steps backwards mid-run cannot make a finished
   * run look unfinished.
   */
  lastCompletedRunId?: string | null;
  /**
   * Legacy: a marker older stores carry to resume an interrupted run. Nothing
   * sets it (interrupted runs are never re-run). An existing one is cleared on
   * dispatch (markStarted), on re-enable and by settleInterruptedRun;
   * rollbackStarted puts it back when shutdown refuses a dispatch that cleared
   * it.
   */
  interruptedAt?: number | null;
  /** Failed runs of a one-shot ("at") job so far; bounds the retry loop. */
  retryCount?: number;
  /**
   * Legacy: an automatic-resume counter in older stores. Nothing resumes or
   * counts; the field is only ever deleted.
   */
  resumeAttempts?: number;
  /**
   * How late a missed run may still fire, in ms past its slot. A run missed
   * by more (the daemon was down, the store unreadable) does not fire: a
   * recurring job moves to its next slot, a one-shot is turned off and kept.
   * Absent = the default (see staleWindowMs in schedule.ts); 0 = never stale
   * (always catch up).
   */
  staleAfterMs?: number;
  /** When a run of this job was last skipped as stale (informational). Cleared when a one-shot is turned back on. */
  lastSkippedAt?: number | null;
  /**
   * When a one-shot's dispatched run was last given back unrun (it waits for
   * a busy session, or a shutdown refused it: CronStore.rollbackStarted). Its
   * lateness counts from here: up to then Tomo had it in hand, so that time
   * was not missed.
   */
  heldAt?: number | null;
  /**
   * Stale skips the owner has not been told about yet: how many, details of
   * the latest, and a sequence number so an acknowledgement clears only what
   * was actually reported (a skip landing while the DM is in flight stays).
   */
  skipNotice?: SkipNotice | null;
  /**
   * When the owner was told this interrupted one-shot will not run again on
   * its own. Set once, so the notice is not repeated on every restart.
   */
  interruptNotifiedAt?: number | null;
  /**
   * When a run of this job was last interrupted (restart, crash, kill).
   * Unlike `lastStatus`, kept after later runs.
   */
  lastInterruptedAt?: number | null;
  /**
   * A recurring job's interrupted runs the owner has not been told about yet.
   * Durable, so the report survives a failed DM or another restart; `seq`
   * makes an acknowledgement clear only what was actually reported.
   */
  interruptNotice?: InterruptNotice | null;
  /**
   * Its schedule could not be evaluated, so the job was turned off; why, until
   * the owner has been told.
   */
  scheduleErrorNotice?: string | null;
}

export interface InterruptNotice {
  seq: number;
  /** Interruptions not yet reported: a running total, never overwritten. */
  count: number;
  /** Each unreported interruption, oldest first (the newest
   *  MAX_INTERRUPT_NOTICE_RUNS are kept; `count` stays exact). */
  runs: InterruptedRun[];
}

export interface InterruptedRun {
  startedAt: number | null;
  /** Null when the daemon was not alive to see it (crash / kill). */
  interruptedAt: number | null;
  /**
   * Later slots of this job that fell inside the downtime and were not run
   * (no catch-up): how many, and the first and last of them. Absent when none.
   */
  missed?: { count: number; from: number; to: number };
}

export interface SkipNotice {
  seq: number;
  count: number;
  lateByMs: number;
  windowMs: number;
  /** A one-shot's skip: when it was due. */
  dueAt?: number;
}

/** A single-fire job recovery parked, and why. */
export interface InterruptedSkip {
  job: CronJob;
  /**
   * `once-interrupted`: a single-fire job whose run was interrupted: parked,
   *   never re-run automatically; the owner is asked.
   * `once-disabled`: the same, for one disabled while its run was in flight.
   */
  reason: "once-interrupted" | "once-disabled";
}
