import { canonicalTimeZone } from "../timezone.js";
import { systemTimeZone } from "../usage/local-time.js";

/**
 * When a usage limit resets, read from the CLI's own line for it ("You've hit
 * your 5-hour limit · resets 10:30pm (America/Los_Angeles)", "… · resets Dec
 * 28, 6am (…)", "… · resets 5pm"). The fallback for a failure that ended
 * before the SDK's rate_limit event said when: that event is exact, this is
 * to the minute and guesses the day.
 */

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

const RESET_RE = new RegExp(
  "\\bresets\\s+(?:at\\s+)?"
  + "(?:(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(?:at\\s+)?)?"
  + "(\\d{1,2})(?::(\\d{2}))?\\s*(am|pm)\\b"
  + "(?:\\s*\\(([A-Za-z_]+(?:/[A-Za-z0-9_+-]+)+)\\))?",
  "i",
);

/**
 * A time of day already past by no more than this is the reset that just
 * happened (the CLI can still name it for a moment), not tomorrow's.
 */
const JUST_PASSED_MS = 30 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

/** `ts` as a wall clock in `timeZone`, read as if it were UTC. Throws on a zone `Intl` does not know. */
function wallClock(ts: number, timeZone: string): number {
  const parts: Record<string, number> = {};
  const format = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  for (const part of format.formatToParts(new Date(ts))) parts[part.type] = Number(part.value);
  return Date.UTC(parts.year!, parts.month! - 1, parts.day, parts.hour, parts.minute);
}

/** The instant a wall-clock time in `timeZone` names. In a DST gap or overlap, one of the two it could be. */
function zonedTime(year: number, month: number, day: number, hour: number, minute: number, timeZone: string): number {
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  let ts = wall;
  // Twice: the offset at the first guess may not be the offset at the answer.
  for (let i = 0; i < 2; i++) ts += wall - wallClock(ts, timeZone);
  return ts;
}

/**
 * The reset time (ms epoch) the text names, or undefined when it names none
 * this reads. A time with no date is today's in the zone the text gives (the
 * machine's when it gives none), or tomorrow's once today's is well past; a
 * date with no year is this year's, or next year's once that is well past.
 */
export function usageLimitResetAt(text: string, now: number, fallbackZone: string = systemTimeZone()): number | undefined {
  const m = RESET_RE.exec(text);
  if (!m) return undefined;
  const [, monthName, dayText, hourText, minuteText, meridiem, zoneText] = m;
  const hour12 = Number(hourText);
  const minute = minuteText === undefined ? 0 : Number(minuteText);
  if (hour12 < 1 || hour12 > 12 || minute > 59) return undefined;
  const hour = (hour12 % 12) + (meridiem!.toLowerCase() === "pm" ? 12 : 0);
  // A zone the runtime does not know would silently read as another: no guess.
  const timeZone = zoneText === undefined ? fallbackZone : canonicalTimeZone(zoneText);
  if (!timeZone) return undefined;
  let today: Date;
  try {
    today = new Date(wallClock(now, timeZone));
  } catch {
    return undefined;
  }
  const [year, month, day] = [today.getUTCFullYear(), today.getUTCMonth() + 1, today.getUTCDate()];
  if (monthName !== undefined) {
    const namedMonth = MONTHS.indexOf(monthName.toLowerCase().slice(0, 3)) + 1;
    const namedDay = Number(dayText);
    if (namedMonth < 1 || namedDay < 1 || namedDay > 31) return undefined;
    const thisYear = zonedTime(year, namedMonth, namedDay, hour, minute, timeZone);
    // A usage window is at most days long: a date months back is next year's.
    return thisYear >= now - 180 * DAY_MS ? thisYear : zonedTime(year + 1, namedMonth, namedDay, hour, minute, timeZone);
  }
  const sameDay = zonedTime(year, month, day, hour, minute, timeZone);
  if (sameDay >= now - JUST_PASSED_MS) return sameDay;
  const next = new Date(Date.UTC(year, month - 1, day + 1));
  return zonedTime(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), hour, minute, timeZone);
}
