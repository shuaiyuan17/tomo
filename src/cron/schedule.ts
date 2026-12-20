/** Schedule math: next fire, staleness windows, parsing and validating schedule strings. Pure, no store I/O. */
import { Cron } from "croner";
import type { CronJob, CronSchedule, InterruptedRun } from "./types.js";
import { errorMessage } from "../error-text.js";
import { isTaskSessionKey } from "../sessions/keys.js";

/** Covers a restart or short outage without delivering yesterday's reminder today. */
export const ONE_SHOT_STALE_AFTER_MS = 2 * 3_600_000;
/** Under the 30 s scan an on-time one-shot could be skipped, and it has no next slot. */
const ONE_SHOT_STALE_MIN_MS = 60_000;

/**
 * Recurring: half the period (a missed run is worth firing while nearer its
 * own slot than the next), clamped to 5 min .. 12 h, so a daily backup
 * survives a half-day outage but the morning brief does not arrive at night.
 * A period over CATCH_UP_PERIOD_MS (a day, DST included) or unknown always
 * catches up: skipping would drop a whole week or month. `staleAfterMs`
 * overrides (0 = always catch up).
 */
const STALE_WINDOW_MAX_MS = 12 * 3_600_000;
const STALE_WINDOW_MIN_MS = 5 * 60_000;
const CATCH_UP_PERIOD_MS = 25 * 3_600_000;

/** From `slotMs` (default: now) to the next occurrence, so a weekday cron missed on a Friday has 72 h. Null for one-shots or unevaluable. */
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

/** 0 means always catch up. `slotMs` defaults to the job's nextRunAt. */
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

/** Only word spellings take a plural "s" (the callers' regexes), so "5ms" is refused, not 5 minutes. */
function unitMs(unit: string): number {
  const u = unit.toLowerCase();
  return u.startsWith("s") ? 1000
    : u.startsWith("m") ? 60_000
    : u.startsWith("h") ? 3_600_000
    : 86_400_000;
}

/** "0", or a whole number with s, m, h or d. Null when unusable. */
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

/** Equals POLL_INTERVAL_MS (a test pins them): nothing fires faster than the scan, and 0 would fire every poll forever. */
export const MIN_EVERY_MS = 30_000;

/** Past this, `nextRunAt` can overflow into a time no clock reaches: stored enabled and silently inert. */
export const MAX_EVERY_MS = 366 * 86_400_000;

/** Phrased to slot into the creation surfaces' refusal template. */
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

/** The slots a downtime swallowed (not caught up), for the owner report; undefined when none. */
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
 * Owed by every creation surface: a schedule with no next run would land
 * enabled with `nextRunAt: null`, reported scheduled and never picked up. Not
 * enforced in `add()`, which must store spent one-shots; only an out-of-range
 * `every` is refused there. May throw for a malformed expression.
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

/** Neither failure should reach the user as a croner stack trace. */
export type CreatableSchedule =
  | { kind: "ok"; schedule: CronSchedule }
  /** croner rejected the expression; `detail` is its message. */
  | { kind: "unparseable"; detail: string }
  /** Well-formed, but with no future occurrence (see `unschedulableReason`). */
  | { kind: "unschedulable"; reason: string };

/** A typo parses as `kind: "cron"` and croner throws only on evaluation, so this trial run is the validation (not `store.add`). */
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

/** Resolved by croner: a spring-forward gap moves to the first real minute. Null for a nonexistent date. */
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
