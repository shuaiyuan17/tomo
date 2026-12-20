import type { WebCronJob } from "../../src/web/protocol.js";
import { i18n } from "./i18n/index.js";
import { formatDate, formatList } from "./i18n/format.js";

/**
 * A cron job's schedule in words, the way the Tasks rail talks about the same
 * jobs: "Every day at 8:30 AM", "Fridays at 6:00 PM", "Every 3 hours",
 * "Once". A cron expression this does not know how to say comes back as
 * itself (`raw`: set it in mono); the expression is always kept in `title`
 * for a hover. `locale` is for tests.
 */
export function describeSchedule(schedule: WebCronJob["schedule"], locale?: string): { text: string; title?: string; raw?: true } {
  switch (schedule.kind) {
    case "at": return { text: i18n.t("cron:scheduleWords.once") };
    case "every": return { text: everyText(schedule.everyMs) };
    case "cron": {
      const title = schedule.tz ? `${schedule.expr} (${schedule.tz})` : schedule.expr;
      const said = cronText(schedule.expr, locale);
      if (!said) return { text: title, title, raw: true };
      // The time is the job's zone's: name the zone when it is not the reader's own.
      return { text: schedule.tz && schedule.tz !== localZone() ? i18n.t("cron:scheduleWords.inZone", { schedule: said, zone: schedule.tz }) : said, title };
    }
  }
}

const MINUTE_MS = 60_000;
/** An interval in its largest whole unit: "Every day", "Every 3 hours", "Every 90 minutes". */
function everyText(ms: number): string {
  if (ms >= 1440 * MINUTE_MS && ms % (1440 * MINUTE_MS) === 0) return i18n.t("cron:scheduleWords.everyDays", { count: ms / (1440 * MINUTE_MS) });
  if (ms >= 60 * MINUTE_MS && ms % (60 * MINUTE_MS) === 0) return i18n.t("cron:scheduleWords.everyHours", { count: ms / (60 * MINUTE_MS) });
  if (ms >= MINUTE_MS && ms % MINUTE_MS === 0) return i18n.t("cron:scheduleWords.everyMinutes", { count: ms / MINUTE_MS });
  return i18n.t("cron:scheduleWords.everySeconds", { count: Math.max(1, Math.round(ms / 1000)) });
}

function localZone(): string | undefined {
  try { return new Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { return undefined; }
}

const int = (field: string, max: number): number | undefined => /^\d{1,2}$/.test(field) && Number(field) <= max ? Number(field) : undefined;
/**
 * `*∕N` in a field that counts to `cycle` (60 minutes, 24 hours). A step restarts at the
 * field's boundary (`*∕40` runs at :00 and :40), so it is an even "every N" only when N
 * divides the cycle; otherwise undefined (the expression is shown as itself).
 */
const step = (field: string, cycle: number): number | undefined => {
  const m = /^\*\/(\d{1,2})$/.exec(field);
  const n = m ? Number(m[1]) : 0;
  return n > 0 && cycle % n === 0 ? n : undefined;
};

/**
 * The common five-field shapes, said in words; undefined for any other.
 * Daily, weekdays, given days of the week, every N minutes, every N hours,
 * hourly at a minute.
 */
function cronText(expr: string, locale?: string): string | undefined {
  const [minute, hour, dom, month, dow, ...extra] = expr.trim().split(/\s+/);
  if (minute === undefined || hour === undefined || dow === undefined || extra.length || dom !== "*" || month !== "*") return undefined;
  if (dow === "*" && hour === "*") {
    const every = step(minute, 60);
    if (every) return i18n.t("cron:scheduleWords.everyMinutes", { count: every });
    const at = int(minute, 59);
    if (at === 0) return i18n.t("cron:scheduleWords.everyHours", { count: 1 });
    if (at !== undefined) return i18n.t("cron:scheduleWords.hourlyAt", { minute: String(at).padStart(2, "0") });
    return undefined;
  }
  if (dow === "*" && int(minute, 59) === 0 && step(hour, 24)) return i18n.t("cron:scheduleWords.everyHours", { count: step(hour, 24)! });
  const h = int(hour, 23), m = int(minute, 59);
  if (h === undefined || m === undefined) return undefined;
  const time = formatDate(new Date(2026, 0, 1, h, m), { hour: "numeric", minute: "2-digit" }, locale);
  if (dow === "*") return i18n.t("cron:scheduleWords.daily", { time });
  if (dow === "1-5") return i18n.t("cron:scheduleWords.weekdays", { time });
  const days = dow.split(",").map((d) => int(d, 7));
  if (!days.length || days.some((d) => d === undefined)) return undefined;
  const unique = [...new Set(days.map((d) => d! % 7))].sort((a, b) => a - b);
  // 4 Jan 2026 is a Sunday (cron's day 0).
  const name = (d: number, weekday: "long" | "short") => formatDate(new Date(2026, 0, 4 + d), { weekday }, locale);
  const [only, ...others] = unique;
  if (only !== undefined && !others.length) return i18n.t("cron:scheduleWords.weekly", { day: name(only, "long"), time });
  return i18n.t("cron:scheduleWords.days", { days: formatList(unique.map((d) => name(d, "short"))), time });
}
