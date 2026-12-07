export type CronSchedule =
  | { kind: "at"; at: string }         // ISO-8601 or relative ("20m", "2h")
  | { kind: "every"; everyMs: number } // Fixed interval in ms
  | { kind: "cron"; expr: string; tz?: string }; // Cron expression

/**
 * Outcome of a run. `interrupted` means the daemon went away between dispatch
 * and completion (a restart, a crash) — the turn may have done all, some, or
 * none of its work, so it is never silently equated with success or failure.
 */
export type CronRunStatus = "ok" | "empty" | "error" | "interrupted";
/**
 * How a finished run is recorded. "empty": the turn ran but ended with no
 * reply text and not by the model's choice (EMPTY_REPLY) — scheduled like
 * "ok" (the turn may have done its work; re-running could repeat it), but
 * not reported as one.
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
  /** Runtime state */
  nextRunAt: number | null;
  lastRunAt: number | null;
  lastStatus: CronRunStatus | null;
  /**
   * When the most recent run was *dispatched*. Written (and flushed to disk)
   * before the agent turn starts, so a daemon that dies mid-run leaves
   * `lastStartedAt > lastRunAt` behind — the only durable evidence that a run
   * was interrupted rather than never attempted. See CronStore.markStarted.
   */
  lastStartedAt?: number | null;
  /** Id of the run recorded by `lastStartedAt` — correlates logs/events. */
  lastRunId?: string | null;
  /**
   * The run id that was last *acknowledged* (completed, or settled by
   * recovery). `lastRunId !== lastCompletedRunId` is the definition of an
   * interrupted run — a token comparison rather than a timestamp one, so a
   * clock that steps backwards mid-run cannot make a finished run look
   * unfinished (and get it re-fired).
   */
  lastCompletedRunId?: string | null;
  /**
   * Set by recovery when a dispatched run never reported completion (daemon
   * restart mid-run). Persisted rather than kept in memory so the marker
   * survives further restarts; cleared on the next dispatch.
   */
  interruptedAt?: number | null;
  /** Failed runs of a one-shot ("at") job so far — bounds the retry loop. */
  retryCount?: number;
  /**
   * How many times this recurring job has been resumed after an interruption.
   * Cumulative, NOT a count of back-to-back restarts: it is reset only by a
   * run that reaches a successful outcome, or by an operator re-enabling a
   * settled interrupted job — so interruptions separated by weeks of failed
   * (but completed) runs still add up. Bounds a crash loop: a turn that
   * reliably kills the daemon would otherwise earn a fresh resume on every
   * restart, forever.
   */
  resumeAttempts?: number;
  /**
   * How late a missed run may still fire, in ms past its slot. A recurring
   * run missed by more (the daemon was down, the store unreadable) is skipped
   * to the next slot instead of firing late; an interrupted one-shot older
   * than this is not retried. Absent = the default, which scales with the
   * job's period (see staleWindowMs in schedule.ts); 0 = never stale (always
   * catch up, always retry once).
   */
  staleAfterMs?: number;
  /** When a run of this job was last skipped as stale (informational). */
  lastSkippedAt?: number | null;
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
   * Unlike `lastStatus`, kept after later runs — the history of the
   * interruption.
   */
  lastInterruptedAt?: number | null;
  /**
   * A RECURRING job's interrupted run the owner has not been told about yet.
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
  /** Interruptions not yet reported — a running total, never overwritten. */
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
   * Later slots of this job that fell inside the downtime and were NOT run
   * (no catch-up): how many, and the first and last of them. Absent when none.
   */
  missed?: { count: number; from: number; to: number };
}

export interface SkipNotice {
  seq: number;
  count: number;
  lateByMs: number;
  windowMs: number;
}

/** A single-fire job recovery parked, and why. */
export interface InterruptedSkip {
  job: CronJob;
  /**
   * `once-interrupted`: a single-fire job whose run was interrupted — parked,
   *   never re-run automatically; the owner is asked.
   * `once-disabled`: the same, for one disabled while its run was in flight.
   */
  reason: "once-interrupted" | "once-disabled";
}
