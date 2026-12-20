export type CronSchedule =
  | { kind: "at"; at: string }         // ISO-8601 or relative ("20m", "2h")
  | { kind: "every"; everyMs: number } // Fixed interval in ms
  | { kind: "cron"; expr: string; tz?: string }; // Cron expression

/** `interrupted`: may have done all, some or none of its work; neither success nor failure. */
export type CronRunStatus = "ok" | "empty" | "error" | "interrupted";
/** "empty": no reply text, not by choice. Scheduled like "ok" (re-running could repeat work), reported apart. */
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
  /** Written before the turn starts; for display and reports. Interruption is decided by run tokens. */
  lastStartedAt?: number | null;
  /** Id of the run `lastStartedAt` records; correlates logs and events. */
  lastRunId?: string | null;
  /** `lastRunId !== lastCompletedRunId` defines an interrupted run. */
  lastCompletedRunId?: string | null;
  /** Legacy resume marker: never set; cleared on dispatch, re-enable and settling, restored by rollbackStarted. */
  interruptedAt?: number | null;
  /** Failed runs of a one-shot ("at") job so far; bounds the retry loop. */
  retryCount?: number;
  /** Legacy; only ever deleted. */
  resumeAttempts?: number;
  /** Absent: the default (staleWindowMs); 0: always catch up. */
  staleAfterMs?: number;
  /** When a run of this job was last skipped as stale (informational). Cleared when a one-shot is turned back on. */
  lastSkippedAt?: number | null;
  /** A one-shot given back unrun; its lateness counts from here. */
  heldAt?: number | null;
  /** `seq` lets an acknowledgement clear only what was reported. */
  skipNotice?: SkipNotice | null;
  /** Set once, so the notice is not repeated each restart. */
  interruptNotifiedAt?: number | null;
  /** Kept after later runs, unlike `lastStatus`. */
  lastInterruptedAt?: number | null;
  /** Durable, survives a failed DM; `seq` as for skipNotice. */
  interruptNotice?: InterruptNotice | null;
  /** Why the job was turned off, until the owner is told. */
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
  /** Absent when none. */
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
  /** `once-disabled`: disabled while its run was in flight. */
  reason: "once-interrupted" | "once-disabled";
}
