/**
 * How a message's meta line words its channel and time, and where the
 * conversation gets a day divider. Pure, so it is unit-tested.
 */
import { i18n, formatLocale as activeLocale } from "./i18n/index.js";
import { formatDate } from "./i18n/format.js";
import { matchLocale } from "../../src/i18n/locales.js";

const CHANNEL_NAMES: Record<string, string> = { web: "Web", telegram: "Telegram", imessage: "iMessage" };

/** "imessage" → "iMessage", "telegram" → "Telegram"; an unknown channel is capitalised. */
export function channelLabel(channel: string | undefined): string {
  if (!channel) return "";
  return CHANNEL_NAMES[channel.toLowerCase()] ?? channel.charAt(0).toUpperCase() + channel.slice(1);
}

const TIME: Intl.DateTimeFormatOptions = { hour: "numeric", minute: "2-digit" };
const DATE_TIME: Intl.DateTimeFormatOptions = { weekday: "long", year: "numeric", month: "long", day: "numeric", hour: "numeric", minute: "2-digit" };
const formatters = new Map<string, Intl.DateTimeFormat>();
/**
 * One Intl formatter per shape and locale. `toLocaleTimeString` /
 * `toLocaleString` with these options format exactly the same, but build a
 * new formatter on every call, which a long history's meta lines would pay for.
 *
 * A formatter keeps the time zone it was made in, while the day dividers
 * read the live local clock: at most once a minute the system time zone is
 * read again (that read builds a formatter itself, so not per call) and a
 * change drops the cache.
 */
let zone: { name: string; checked: number } | undefined;
const ZONE_CHECK_MS = 60_000;
function formatter(shape: "time" | "dateTime", locale: string = activeLocale()): Intl.DateTimeFormat {
  const now = Date.now();
  if (!zone || now - zone.checked >= ZONE_CHECK_MS || now < zone.checked) {
    const name = new Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (zone && zone.name !== name) formatters.clear();
    zone = { name, checked: now };
  }
  const key = `${shape}\n${locale ?? ""}`;
  let found = formatters.get(key);
  if (!found) { found = new Intl.DateTimeFormat(locale, shape === "time" ? TIME : DATE_TIME); formatters.set(key, found); }
  return found;
}

/** "6:32 AM" (no leading zero; 24-hour locales keep their own form). */
export function messageTime(timestamp: number, locale?: string): string {
  return formatter("time", locale).format(timestamp);
}

/** The full date and time, for the timestamp's tooltip. */
export function messageDateTime(timestamp: number, locale?: string): string {
  return formatter("dateTime", locale).format(timestamp);
}

/** A message's time shows again once this long has passed since the message before it. */
const META_TIME_GAP_MS = 5 * 60_000;
export interface MetaStamp { timestamp: number; channel?: string }
/**
 * What a message's meta line shows outright: its time after a pause (or a new day, or as the first
 * message), its channel when it differs from the message before. What is left out still shows on
 * hover or focus, and the full date stays in the time's tooltip.
 */
export function metaShown(previous: MetaStamp | undefined, current: MetaStamp): { time: boolean; channel: boolean } {
  if (!previous) return { time: true, channel: true };
  const gap = current.timestamp - previous.timestamp;
  return { time: gap >= META_TIME_GAP_MS || gap < 0 || differentDay(previous.timestamp, current.timestamp),
    channel: channelLabel(previous.channel) !== channelLabel(current.channel) };
}

/**
 * For each message, the last one before it that is shown (a tapback said by its pill, or Tomo's
 * silence after one, shows nothing): a meta line repeats or not against what the reader sees above it.
 */
export function previousShown<T>(messages: readonly T[], hidden: (index: number) => boolean): Array<T | undefined> {
  let last: T | undefined;
  return messages.map((message, index) => { const before = last; if (!hidden(index)) last = message; return before; });
}

function dayStart(timestamp: number): number {
  const d = new Date(timestamp); d.setHours(0, 0, 0, 0); return d.getTime();
}

/** True when two timestamps fall on different local calendar days. */
export function differentDay(a: number, b: number): boolean {
  return dayStart(a) !== dayStart(b);
}

/** "Today", "Yesterday", "Wednesday" (within the week), "Sat, Nov 8", or with the year once it is not this year's. */
export function dayLabel(timestamp: number, now = Date.now(), locale: string = activeLocale()): string {
  const days = Math.round((dayStart(now) - dayStart(timestamp)) / 86_400_000);
  if (days === 0) return i18n.t("chat:day.today", { lng: matchLocale(locale) ?? undefined });
  if (days === 1) return i18n.t("chat:day.yesterday", { lng: matchLocale(locale) ?? undefined });
  const date = new Date(timestamp);
  if (days > 1 && days < 7) return formatDate(date, { weekday: "long" }, locale);
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  return formatDate(date, { weekday: "short", month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }) }, locale);
}

/**
 * A scroller row's time. `late` rows (pending / live, always rendered after the history) never date
 * earlier than the row before them. `empty`: a row that shows nothing (a silence with no tool rows)
 * announces no day of its own; it takes the day of the row before it, or, first, of the shown row after it.
 */
export interface DayStamp { at?: number; late?: boolean; empty?: boolean }

/**
 * Day labels for the chat's rows, placed so no row ever changes at its top
 * (rows may only grow at their ends; see chat-rows.ts):
 * `first` names the first row's day and sits above the rows (outside them);
 * `after[i]` is the divider at the end of row i, naming the day row i+1 starts.
 * A row without a time takes the next timed row's day (else `now`). A late
 * row (an old interrupted request is kept, and shown, after newer history)
 * is moved up to the previous row's day instead of announcing an earlier one,
 * and so is an `empty` row (nothing on screen to announce). An `empty` first row
 * takes the day of the first row that shows (so `first` names that one, and no
 * divider follows the empty row); a page of nothing but empty rows has no `first`.
 */
export function dayDividers(stamps: readonly DayStamp[], now = Date.now(), locale?: string): { first: string | null; after: (string | null)[] } {
  let upcoming = now;
  const timed = [...stamps].reverse().map((stamp) => { if (!stamp.empty) upcoming = stamp.at ?? upcoming; return { stamp, day: upcoming }; }).reverse();
  const days: number[] = [];
  let previous: number | undefined;
  for (const { stamp, day } of timed) {
    previous = previous !== undefined && ((stamp.late && day < previous) || stamp.empty) ? previous : day;
    days.push(previous);
  }
  const [firstDay] = days;
  return {
    first: firstDay !== undefined && stamps.some((stamp) => !stamp.empty) ? dayLabel(firstDay, now, locale) : null,
    after: days.map((day, i) => { const next = days[i + 1]; return next !== undefined && differentDay(day, next) ? dayLabel(next, now, locale) : null; }),
  };
}
