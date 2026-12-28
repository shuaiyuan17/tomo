import { canonicalTimeZone } from "../timezone.js";
import { systemTimeZone } from "../usage/local-time.js";
import type { SdkSignal } from "./sdk-signals.js";

/**
 * When to try again after a usage limit, best source first: the reset time
 * the SDK's rate_limit event gave, else the one the CLI's error line names
 * ("You've hit your 5-hour limit · resets 10:30pm (America/Los_Angeles)",
 * "… · resets Dec 28, 6am (…)", "… · resets 5pm"), else a wait at a guess.
 * The event is exact; the line is to the minute and its day is worked out.
 */

/**
 * What a usage-limit hook armed for the failed turn, for the owner notice:
 * the group's one wake (usage-limit-wakes.ts), or the task wake's retries
 * (subsessions/wakes.ts).
 */
export type ArmedWake = "group" | "task";

/** Told when a turn failed on a usage limit or transient trouble (TurnErrorPolicy.onUsageLimit). */
export type UsageLimitHook = (hit: UsageLimitHit) => ArmedWake | void;

/** What a turn that failed on a usage limit knows about it. */
export interface UsageLimitHit {
  /** The error line, as the CLI wrote it. */
  detail: string;
  /** When the limit resets (ms epoch), from the SDK's rate_limit event, when one was in force. */
  resetsAt?: number;
  /** The window that event named (`five_hour`, `seven_day`, `seven_day_opus`, …); absent with no event. */
  window?: string;
  /**
   * Not a limit: a short rate limit, an overload or a server error, which the
   * CLI had already retried (api-errors.ts "transient"). One wake after
   * `TRANSIENT_WAKE_DELAY_MS`, and none for that wake's own failure.
   */
  transient?: true;
}

/** After transient trouble: when the one wake runs. The CLI's own retries took a few minutes already. */
export const TRANSIENT_WAKE_DELAY_MS = 10 * 60_000;

/** Past the reset time the account's window has opened, give or take a clock. */
export const RESET_MARGIN_MS = 60_000;
/** Two reset times closer than this are one: the SDK's is to the second, the error line's to the minute. */
export const SAME_RESET_MS = 2 * 60_000;
/** With no reset time known: the wait before each try. After the last, no more. */
export const GUESS_DELAYS_MS: readonly number[] = [15 * 60_000, 30 * 60_000, 60 * 60_000, 2 * 60 * 60_000];

/** The reset time of the limit a turn failed on: the SDK's, else the error line's; undefined when neither names one. */
export function usageLimitResetOf(hit: Pick<UsageLimitHit, "detail" | "resetsAt">, now: number): number | undefined {
  return hit.resetsAt !== undefined && Number.isFinite(hit.resetsAt) ? hit.resetsAt : usageLimitResetAt(hit.detail, now);
}

/**
 * A window every model and every session of the account shares: one session
 * told of it speaks for the others. A per-model window (`seven_day_opus`), or
 * one this does not know, says nothing about a session on another model.
 */
export function isAccountWideLimit(window: string | undefined): boolean {
  return window === "five_hour" || window === "seven_day";
}

/** Does `window` hold back `model`? All do but one model's own (`seven_day_opus`); a model not known is held back by every one. */
function limitCovers(window: string, model: string | undefined): boolean {
  const family = /^seven_day_(opus|sonnet)$/.exec(window)?.[1];
  return family === undefined || model === undefined || model.toLowerCase().includes(family);
}

/**
 * The usage windows one CLI has said reject calls, from its rate_limit
 * events. It says so once per window, not with each failure after it, so each
 * is kept until the CLI says that same window allows calls again, or a turn
 * works. An event about another window ends none: a weekly warning can come
 * while the five-hour window rejects. Nor does one that names no window,
 * except a rejection that named none either: to forget a reset time costs
 * tries that fail, to keep it only a wait.
 */
export class RejectedWindows {
  /** The reset time (ms epoch) by window; `""` for a rejection that named none. */
  private readonly resets = new Map<string, number>();

  observe(signal: Extract<SdkSignal, { kind: "rate_limit" }>): void {
    const window = signal.limit ?? "";
    if (signal.status === "rejected" && signal.resetsAt !== undefined) this.resets.set(window, signal.resetsAt);
    else this.resets.delete(window);
  }

  turnWorked(): void {
    this.resets.clear();
  }

  /** The one that holds `model` back longest; undefined with none, or with every reset time past (an earlier limit's). */
  longest(model: string | undefined, now: number): { resetsAt: number; window?: string } | undefined {
    let longest: { resetsAt: number; window?: string } | undefined;
    for (const [window, resetsAt] of this.resets) {
      if (resetsAt <= now || !limitCovers(window, model) || (longest && longest.resetsAt >= resetsAt)) continue;
      longest = { resetsAt, ...(window ? { window } : {}) };
    }
    return longest;
  }
}

/**
 * When to try again what has to go on trying (a sub-session's note): just
 * past the reset; a minute from now when that has gone by, since the limit
 * has most likely lifted, but once for each such reset (`triedPast`: the last
 * one tried so); else at a guess, longer after each one before it (`guesses`)
 * and then every two hours.
 */
export function usageLimitRetryAt(resetsAt: number | undefined, now: number, triedPast?: number, guesses = 0): { at: number; guessed: boolean } {
  if (resetsAt !== undefined && resetsAt > now) return { at: resetsAt + RESET_MARGIN_MS, guessed: false };
  const spent = resetsAt === undefined || (triedPast !== undefined && Math.abs(resetsAt - triedPast) <= SAME_RESET_MS);
  return { at: now + (spent ? GUESS_DELAYS_MS[Math.min(guesses, GUESS_DELAYS_MS.length - 1)]! : RESET_MARGIN_MS), guessed: spent };
}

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
 * The reset time (ms epoch) an error line names, or undefined when it names
 * none this reads. A time with no date is today's in the zone the text gives (the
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
