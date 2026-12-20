import type { WebCronJob, WebCronScheduleInput } from "../../src/web/protocol.js";

/**
 * The Cron page's schedule form, apart from its view: a job's schedule as the
 * fields a person fills in, and those fields back as what the server takes.
 *
 * - once: a date and time in the reader's own zone, sent with its offset, so
 *   it is the instant they picked wherever the daemon runs;
 * - days: a time on chosen days of the week (every day, weekdays, some),
 *   a five-field cron expression;
 * - every: an interval in minutes, hours or days;
 * - custom: any cron expression, as typed.
 *
 * A cron job's zone (`tz`) is kept as it was; a new one has none (the
 * daemon's zone), as `schedule_create` makes them.
 */
export const SCHEDULE_MODES = ["days", "every", "once", "custom"] as const;
export type ScheduleMode = (typeof SCHEDULE_MODES)[number];
export const EVERY_UNITS = ["minutes", "hours", "days"] as const;
export type EveryUnit = (typeof EVERY_UNITS)[number];
/** Monday first, as a week is read; cron's numbers (0 is Sunday). */
export const WEEK = [1, 2, 3, 4, 5, 6, 0] as const;

export interface ScheduleDraft {
  mode: ScheduleMode;
  /** `YYYY-MM-DDTHH:mm`, as a datetime-local field holds it. */
  at: string;
  /** `HH:mm`. */
  time: string;
  /** Days of the week, cron numbers 0–6. */
  days: number[];
  every: string;
  unit: EveryUnit;
  expr: string;
  /** A cron job's own zone, carried through. */
  tz?: string;
}

/** Why the fields do not make a schedule; worded by the view. */
export type ScheduleProblem = "at" | "past" | "time" | "days" | "every" | "expr";

const MINUTE = 60_000;
const UNIT_MS: Record<EveryUnit, number> = { minutes: MINUTE, hours: 60 * MINUTE, days: 1440 * MINUTE };
/** As the scheduler bounds an interval (MIN_EVERY_MS is 30 s; a minute is the smallest the form offers). */
const MAX_EVERY_MS = 366 * 1440 * MINUTE;

const pad = (n: number) => String(n).padStart(2, "0");
/** A date as a datetime-local field writes it, in the reader's zone. */
export function localDateTime(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
/** The reader's offset at that moment, as ISO 8601 writes it (`-08:00`). */
function offsetAt(date: Date): string {
  const minutes = -date.getTimezoneOffset();
  const sign = minutes < 0 ? "-" : "+";
  return `${sign}${pad(Math.floor(Math.abs(minutes) / 60))}:${pad(Math.abs(minutes) % 60)}`;
}

/** cron's day-of-week field as day numbers, or undefined for a shape the day chips cannot show. */
function daysOf(field: string): number[] | undefined {
  if (field === "*") return [0, 1, 2, 3, 4, 5, 6];
  const days = new Set<number>();
  for (const part of field.split(",")) {
    const range = /^(\d)-(\d)$/.exec(part);
    if (range) {
      const [from, to] = [Number(range[1]), Number(range[2])];
      if (from > to || to > 7) return undefined;
      for (let d = from; d <= to; d++) days.add(d % 7);
    } else if (/^\d$/.test(part) && Number(part) <= 7) days.add(Number(part) % 7);
    else return undefined;
  }
  return [...days].sort((a, b) => a - b);
}

/** The day-of-week field for these days: `*` for all, `1-5` for weekdays, else a list. */
function dowOf(days: readonly number[]): string {
  const set = [...new Set(days)].sort((a, b) => a - b);
  if (set.length === 7) return "*";
  if (set.join(",") === "1,2,3,4,5") return "1-5";
  return set.join(",");
}

/** The fields for a job's schedule; a new job's defaults when there is none. `now`: for tests. */
export function draftOf(schedule?: WebCronJob["schedule"], now = new Date()): ScheduleDraft {
  const soon = new Date(now.getTime() + 60 * MINUTE);
  soon.setMinutes(0, 0, 0);
  const draft: ScheduleDraft = { mode: "days", at: localDateTime(soon), time: "09:00", days: [0, 1, 2, 3, 4, 5, 6], every: "1", unit: "hours", expr: "" };
  if (!schedule) return draft;
  if (schedule.kind === "at") {
    // An instant (an offset or Z) in the reader's zone; a date-time without one is the daemon's, shown as written.
    const instant = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(schedule.at) ? Date.parse(schedule.at) : NaN;
    const at = !Number.isNaN(instant) ? localDateTime(new Date(instant)) : /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(schedule.at) ? schedule.at.slice(0, 16) : draft.at;
    return { ...draft, mode: "once", at };
  }
  if (schedule.kind === "every") {
    const unit = [...EVERY_UNITS].reverse().find((u) => schedule.everyMs >= UNIT_MS[u] && schedule.everyMs % UNIT_MS[u] === 0);
    // Under a whole minute (only an older tool could set one): shown in minutes, sent only if changed.
    return unit ? { ...draft, mode: "every", unit, every: String(schedule.everyMs / UNIT_MS[unit]) } : { ...draft, mode: "every", unit: "minutes", every: String(schedule.everyMs / MINUTE) };
  }
  const base = { ...draft, expr: schedule.expr, ...(schedule.tz ? { tz: schedule.tz } : {}) };
  const fields = schedule.expr.trim().split(/\s+/);
  if (fields.length === 5 && fields[2] === "*" && fields[3] === "*" && /^\d{1,2}$/.test(fields[0]) && /^\d{1,2}$/.test(fields[1])
    && Number(fields[0]) < 60 && Number(fields[1]) < 24) {
    const days = daysOf(fields[4]);
    if (days?.length) return { ...base, mode: "days", time: `${pad(Number(fields[1]))}:${pad(Number(fields[0]))}`, days };
  }
  return { ...base, mode: "custom" };
}

/** The fields as the server's schedule, or what is wrong with them. `now`: for tests. */
export function scheduleOfDraft(draft: ScheduleDraft, now = Date.now()): { schedule: WebCronScheduleInput } | { problem: ScheduleProblem } {
  const zone = draft.tz ? { tz: draft.tz } : {};
  switch (draft.mode) {
    case "once": {
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(draft.at)) return { problem: "at" };
      const date = new Date(draft.at);
      if (Number.isNaN(date.getTime())) return { problem: "at" };
      if (date.getTime() <= now) return { problem: "past" };
      return { schedule: { kind: "at", at: `${draft.at}:00${offsetAt(date)}` } };
    }
    case "days": {
      const time = /^(\d{2}):(\d{2})$/.exec(draft.time);
      if (!time || Number(time[1]) > 23 || Number(time[2]) > 59) return { problem: "time" };
      if (!draft.days.length) return { problem: "days" };
      return { schedule: { kind: "cron", expr: `${Number(time[2])} ${Number(time[1])} * * ${dowOf(draft.days)}`, ...zone } };
    }
    case "every": {
      const count = /^\d{1,6}$/.test(draft.every.trim()) ? Number(draft.every.trim()) : NaN;
      const everyMs = count * UNIT_MS[draft.unit];
      if (!(count >= 1) || everyMs > MAX_EVERY_MS) return { problem: "every" };
      return { schedule: { kind: "every", everyMs } };
    }
    case "custom": {
      const expr = draft.expr.trim().replace(/\s+/g, " ");
      if (!/^[0-9A-Za-z*/,?#LW-]+(?: [0-9A-Za-z*/,?#LW-]+){4,5}$/.test(expr)) return { problem: "expr" };
      return { schedule: { kind: "cron", expr, ...zone } };
    }
  }
}
