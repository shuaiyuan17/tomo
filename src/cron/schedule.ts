/**
 * Schedule math for cron jobs: when a schedule next fires, how long a missed
 * run stays worth catching up, and parsing / validating the schedule strings
 * the creation surfaces accept. Pure functions over a schedule, no store I/O.
 */
import { Cron } from "croner";
import type { CronJob, CronSchedule, InterruptedRun } from "./types.js";
import { errorMessage } from "../error-text.js";
import { isTaskSessionKey } from "../sessions/keys.js";

/**
 * Default staleness window for a one-shot (see staleWindowMs). A one-shot has
 * no period to scale against; it is usually a reminder or a hand-off someone
 * is waiting on, and two hours still covers a restart, an update or a short
 * outage without delivering yesterday's reminder today. (An interrupted
 * one-shot is never retried automatically, however fresh: see
 * settleInterruptedRun.)
 */
export const ONE_SHOT_STALE_AFTER_MS = 2 * 3_600_000;
/**
 * The shortest window a one-shot can have. The due-scan runs every 30 s, so
 * with a window under that an on-time one-shot would be skipped by the scan
 * that should fire it, and unlike a recurring job it has no next slot.
 */
const ONE_SHOT_STALE_MIN_MS = 60_000;

/**
 * Default staleness window for recurring jobs, scaled to the job's period.
 *
 * A missed run is worth firing late while it is still closer to its own slot
 * than to the next one, so the window is half the period, clamped:
 *
 * - at most STALE_WINDOW_MAX_MS (12h): a daily job (backup, health check,
 *   brief) still catches up after an outage of up to half a day (skipping a
 *   backup is worse than running it late), while a longer outage does not end
 *   with the morning's brief arriving in the evening, right before the next.
 * - at least STALE_WINDOW_MIN_MS (5 min): a short-interval job is not skipped
 *   over a scan that ran a little late (a busy event loop, a lock wait).
 *
 * A job whose period is longer than CATCH_UP_PERIOD_MS (a little over a day,
 * so a 25-hour DST day still counts as daily) always catches up by default:
 * skipping it would silently drop a whole week, month, quarter or year.
 * Likewise when the period cannot be determined.
 *
 * Per job: `staleAfterMs` overrides all of this (0 = always catch up).
 */
const STALE_WINDOW_MAX_MS = 12 * 3_600_000;
const STALE_WINDOW_MIN_MS = 5 * 60_000;
const CATCH_UP_PERIOD_MS = 25 * 3_600_000;

/**
 * The gap from a run's slot to the one after it: the interval for `every`;
 * for a cron expression, from `slotMs` (an occurrence, typically the missed
 * one) to the next occurrence. So a weekday cron missed on a Thursday has a
 * 24h period and one missed on a Friday a 72h one, and a DST day is 23 or
 * 25h. Without `slotMs`, the next occurrence after now is the slot. Null for
 * one-shots and for anything that cannot be evaluated.
 */
function schedulePeriodMs(schedule: CronSchedule, slotMs?: number): number | null {
  if (schedule.kind === "every") return everyIntervalReason(schedule.everyMs) === null ? schedule.everyMs : null;
  if (schedule.kind !== "cron") return null;
  try {
    const cron = new Cron(schedule.expr, { timezone: schedule.tz });
    const slot = slotMs ?? cron.nextRun()?.getTime();
    if (slot === undefined) return null;
    const next = cron.nextRun(new Date(slot));
    return next ? next.getTime() - slot : null;
  } catch {
    return null;
  }
}

/**
 * The job's staleness window in ms; 0 means "never stale" (always catch up).
 * `slotMs` is the run being judged (defaults to the job's nextRunAt).
 */
export function staleWindowMs(
  job: Pick<CronJob, "staleAfterMs" | "schedule" | "deleteAfterRun"> & { nextRunAt?: number | null; sessionKey?: string },
  slotMs: number | undefined = job.nextRunAt ?? undefined,
): number {
  const own = job.staleAfterMs;
  if (typeof own === "number" && Number.isFinite(own) && own >= 0) {
    return own > 0 && isSingleFire(job) ? Math.max(own, ONE_SHOT_STALE_MIN_MS) : own;
  }
  // A sub-session's check-back is no reminder for a person: it wakes a task that
  // waits, and late it still does its work. Skipped, the task could sleep on.
  if (isSingleFire(job)) return isTaskSessionKey(job.sessionKey ?? "") ? 0 : ONE_SHOT_STALE_AFTER_MS;
  const period = schedulePeriodMs(job.schedule, slotMs);
  if (period === null || period > CATCH_UP_PERIOD_MS) return 0;
  return Math.min(STALE_WINDOW_MAX_MS, Math.max(STALE_WINDOW_MIN_MS, Math.floor(period / 2)));
}

/**
 * Milliseconds in one schedule unit, keyed by its first letter: s/sec, m/min,
 * h/hr, d/day, any case. The callers' regexes decide which spellings reach
 * here: only the word spellings take a plural "s" (secs, mins, hrs, days), so
 * "5ms" and "3ss" are refused instead of read as 5 minutes and 3 seconds.
 */
function unitMs(unit: string): number {
  const u = unit.toLowerCase();
  return u.startsWith("s") ? 1000
    : u.startsWith("m") ? 60_000
    : u.startsWith("h") ? 3_600_000
    : 86_400_000;
}

/**
 * Parse a `--stale-after` value: "0", or a whole number with a unit
 * (s, m, h, d). Null when unusable.
 */
export function parseStaleAfter(text: string): number | null {
  const trimmed = text.trim();
  if (trimmed === "0") return 0;
  const [, digits, unit] = /^(\d+)\s*(s|secs?|m|mins?|h|hrs?|d|days?)$/i.exec(trimmed) ?? [];
  if (digits === undefined || unit === undefined) return null;
  const ms = Number(digits) * unitMs(unit);
  return Number.isSafeInteger(ms) ? ms : null;
}

/** Single-fire: every `at` schedule, and anything that deletes itself after a run. */
export function isSingleFire(job: Pick<CronJob, "deleteAfterRun" | "schedule">): boolean {
  return job.deleteAfterRun || job.schedule.kind === "at";
}

/** A run skipped because its slot was too far in the past. `job` is as the skip left it. */
export interface StaleSkip {
  job: CronJob;
  /** How late the run would have been, in ms. */
  lateByMs: number;
  windowMs: number;
}

/**
 * Floor for a recurring ("every") interval, in ms. Equal to the scheduler's
 * `POLL_INTERVAL_MS` (a test pins the two together): a job cannot fire more
 * often than the scan that dispatches it. Zero would be due again the instant
 * `markRun` records the run it just finished, and fire on every poll forever.
 */
export const MIN_EVERY_MS = 30_000;

/**
 * Ceiling for a recurring interval (~1 year). `every 99999999999999d`
 * multiplies past `Number.MAX_SAFE_INTEGER`, and the job would be stored
 * enabled with a `nextRunAt` no clock reaches: scheduled as far as every
 * surface can tell, and silently inert.
 */
export const MAX_EVERY_MS = 366 * 86_400_000;

/**
 * Why this recurring interval cannot be scheduled, or null when it is usable.
 * The phrasing slots into the refusal templates both creation surfaces use
 * (`Cannot schedule "...": <reason>, so the job could never fire.`).
 */
export function everyIntervalReason(everyMs: unknown): string | null {
  if (typeof everyMs !== "number" || !Number.isSafeInteger(everyMs)) {
    return "its interval is not a whole number of milliseconds";
  }
  if (everyMs < MIN_EVERY_MS) {
    return `an interval of ${everyMs}ms is below the ${MIN_EVERY_MS / 1000}s minimum`;
  }
  if (everyMs > MAX_EVERY_MS) {
    return `an interval of ${everyMs}ms is above the ${MAX_EVERY_MS / 86_400_000}-day maximum`;
  }
  return null;
}

/** Upper bound on slots walked when counting a cron-expression job's gap. */
const MAX_MISSED_SLOT_WALK = 100_000;

/**
 * The recurring slots strictly after the interrupted run's own `slot` and up
 * to `now`: the runs a downtime swallowed, which are not caught up. Count plus
 * the first and last, for the owner report; undefined when there are none
 * (the usual graceful restart).
 */
export function missedSlots(schedule: CronSchedule, slot: number, now: number): InterruptedRun["missed"] {
  if (schedule.kind === "every") {
    if (everyIntervalReason(schedule.everyMs) !== null) return undefined;
    const count = Math.floor(Math.max(0, now - slot) / schedule.everyMs);
    if (count === 0) return undefined;
    return { count, from: slot + schedule.everyMs, to: slot + count * schedule.everyMs };
  }
  if (schedule.kind !== "cron") return undefined;
  // croner directly: computeNextRun's cron branch always answers "after now".
  const cron = new Cron(schedule.expr, { timezone: schedule.tz });
  let count = 0;
  let from = 0;
  let to = 0;
  let t = cron.nextRun(new Date(slot))?.getTime() ?? null;
  while (t !== null && t <= now && count < MAX_MISSED_SLOT_WALK) {
    if (count === 0) from = t;
    to = t;
    count++;
    t = cron.nextRun(new Date(t))?.getTime() ?? null;
  }
  return count > 0 ? { count, from, to } : undefined;
}

/**
 * Why this schedule can never fire, or null when it can: the check every
 * job-creation surface owes its caller.
 *
 * `computeNextRun` returning null is normal on an existing job (a fired
 * one-shot has no next run), but at creation it means the job would land
 * enabled with `nextRunAt: null`: reported as scheduled, never picked up by
 * the scan. croner only throws for a syntactically bad expression, so this
 * needs its own check.
 *
 * Not enforced inside `add()`: the store must represent a one-shot whose time
 * has passed (every fired `at` job still stored, and what `setEnabled`
 * re-arms). The refusal belongs where someone asks for a new job. The
 * exception is an `every` interval outside `MIN_EVERY_MS`..`MAX_EVERY_MS`,
 * which is unrepresentable, not spent: `add()` rejects that outright.
 *
 * May throw for a malformed cron expression.
 */
export function unschedulableReason(schedule: CronSchedule, fromMs: number): string | null {
  // Ahead of computeNextRun, so the caller gets the actual defect ("below the
  // 30s minimum") rather than the generic no-occurrence line.
  if (schedule.kind === "every") {
    const bad = everyIntervalReason(schedule.everyMs);
    if (bad !== null) return bad;
  }
  if (computeNextRun(schedule, fromMs) !== null) return null;
  if (schedule.kind === "at") {
    return Number.isNaN(parseAtSchedule(schedule.at))
      ? `"${schedule.at}" is not a date/time that can be parsed`
      : `${schedule.at} is in the past`;
  }
  return "it has no future occurrence";
}

/**
 * The outcome of validating a `--schedule` / `schedule` string on a surface
 * that creates a job: the parsed schedule, or which of two ways it is
 * unusable. Neither should reach the user as a croner stack trace.
 */
export type CreatableSchedule =
  | { kind: "ok"; schedule: CronSchedule }
  /** croner rejected the expression; `detail` is its message. */
  | { kind: "unparseable"; detail: string }
  /** Well-formed, but with no future occurrence (see `unschedulableReason`). */
  | { kind: "unschedulable"; reason: string };

/**
 * Parse and validate a schedule string for a job-creation surface
 * (`schedule_create`, `tomo cron add`).
 *
 * `parseScheduleString` takes any unrecognized string as `kind: "cron"` and
 * croner only throws when the expression is evaluated, so the validation is
 * this trial run, not `store.add`, whose failures are about the store and
 * must not be reported as a bad schedule.
 */
export function parseCreatableSchedule(text: string, fromMs = Date.now()): CreatableSchedule {
  let schedule: CronSchedule;
  let reason: string | null;
  try {
    schedule = parseScheduleString(text);
    reason = unschedulableReason(schedule, fromMs);
  } catch (err) {
    return { kind: "unparseable", detail: errorMessage(err) };
  }
  return reason === null ? { kind: "ok", schedule } : { kind: "unschedulable", reason };
}

export function computeNextRun(schedule: CronSchedule, fromMs: number): number | null {
  switch (schedule.kind) {
    case "at": {
      const ts = parseAtSchedule(schedule.at);
      return ts > fromMs ? ts : null;
    }
    case "every":
      // An interval outside the bounds has no next run: 0 would be due
      // forever, a value past MAX_SAFE_INTEGER never.
      return everyIntervalReason(schedule.everyMs) === null ? fromMs + schedule.everyMs : null;
    case "cron": {
      const cron = new Cron(schedule.expr, { timezone: schedule.tz });
      const next = cron.nextRun();
      return next ? next.getTime() : null;
    }
  }
}

export function parseScheduleString(input: string): CronSchedule {
  // "in 20m", "in 2h", "in 1d"
  const [, inDigits, inUnit] = /^in\s+(\d+)\s*(s|secs?|m|mins?|h|hrs?|d|days?)$/i.exec(input) ?? [];
  if (inDigits !== undefined && inUnit !== undefined) {
    const ms = Number(inDigits) * unitMs(inUnit);
    return { kind: "at", at: new Date(Date.now() + ms).toISOString() };
  }

  // "every 30m", "every 2h"
  const [, everyDigits, everyUnit] = /^every\s+(\d+)\s*(s|secs?|m|mins?|h|hrs?|d|days?)$/i.exec(input) ?? [];
  if (everyDigits !== undefined && everyUnit !== undefined) {
    const ms = Number(everyDigits) * unitMs(everyUnit);
    return { kind: "every", everyMs: ms };
  }

  // ISO-8601 date
  if (/^\d{4}-\d{2}-\d{2}/.test(input)) {
    return { kind: "at", at: input };
  }

  // Assume cron expression
  return { kind: "cron", expr: input, tz: defaultCronZone() };
}

/** The zone a cron expression is pinned to when its creator gave none: this machine's, fixed at creation. */
export function defaultCronZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/**
 * The instant a wall-clock time ("YYYY-MM-DDTHH:mm") names in `tz`, as an ISO
 * string, resolved by croner as cron expressions are: a time in a spring-forward
 * gap moves forward to the first real minute after it. Null when croner cannot
 * place it, or when the date does not exist (Feb 30).
 */
export function localTimeIn(local: string, tz: string): string | null {
  const [, y, mo, d, h, mi] = (/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(local) ?? []).map(Number);
  if (y === undefined || mo === undefined || d === undefined || h === undefined || mi === undefined) return null;
  const day = new Date(Date.UTC(y, mo - 1, d));
  if (day.getUTCMonth() !== mo - 1 || day.getUTCDate() !== d || h > 23 || mi > 59) return null;
  try {
    const next = new Cron(`${local}:00`, { timezone: tz }).nextRun(new Date(0));
    return next ? next.toISOString() : null;
  } catch {
    return null;
  }
}

function parseAtSchedule(at: string): number {
  return new Date(at).getTime();
}
