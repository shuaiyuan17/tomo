import { formatLocale, i18n } from "./index.js";

/**
 * Numbers, durations, dates and relative times in the active locale, all
 * through cached `Intl` formatters (never hand-built: "2h 14m" is "2小时14分钟"
 * in Chinese). Formatter construction resolves ICU locale data and is slow on
 * hot render paths (charts, task lists, message rows), so instances are cached
 * by `(locale, options)`.
 */

const CACHE_LIMIT = 96;
const ZONE_CHECK_MS = 60_000;

function optionsKey(options: object | undefined): string {
  if (!options) return "";
  const entries = Object.entries(options).filter(([, v]) => v !== undefined);
  if (!entries.length) return "";
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return entries.map(([k, v]) => `${k}=${String(v)}`).join("&");
}

function cached<T>(map: Map<string, T>, key: string, create: () => T): T {
  let found = map.get(key);
  if (!found) {
    if (map.size >= CACHE_LIMIT) map.clear();
    found = create();
    map.set(key, found);
  }
  return found;
}

const numberFormatters = new Map<string, Intl.NumberFormat>();
const dateFormatters = new Map<string, Intl.DateTimeFormat>();
const relativeFormatters = new Map<string, Intl.RelativeTimeFormat>();
const listFormatters = new Map<string, Intl.ListFormat>();

let localZone: { name: string; checked: number } | undefined;
function checkLocalZone(): void {
  const now = Date.now();
  if (!localZone || now - localZone.checked >= ZONE_CHECK_MS || now < localZone.checked) {
    const name = new Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (localZone && localZone.name !== name) dateFormatters.clear();
    localZone = { name, checked: now };
  }
}

/** 1234 → "1,234". */
export function formatNumber(value: number, options?: Intl.NumberFormatOptions, locale = formatLocale()): string {
  return cached(numberFormatters, `${locale}\n${optionsKey(options)}`, () => new Intl.NumberFormat(locale, options)).format(value);
}

/** 12_345 → "12.3K" / "1.2万". */
export function formatCompact(value: number, maximumFractionDigits = 1): string {
  return formatNumber(value, { notation: "compact", maximumFractionDigits });
}

/** 2, "hour" → "2h" / "2小时". */
export function formatUnit(value: number, unit: "week" | "day" | "hour" | "minute" | "second" | "millisecond", unitDisplay: "narrow" | "short" | "long" = "narrow", minimumIntegerDigits?: number): string {
  return formatNumber(value, { style: "unit", unit, unitDisplay, ...(minimumIntegerDigits ? { minimumIntegerDigits } : {}) });
}

/** How long ago, in whole minutes, as the largest whole unit up to weeks: "11m", "3h", "1d", "2w" / "11分钟". */
export function formatAge(minutes: number): string {
  if (minutes < 60) return formatUnit(minutes, "minute");
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return formatUnit(hours, "hour");
  const days = Math.floor(hours / 24);
  return days < 7 ? formatUnit(days, "day") : formatUnit(Math.floor(days / 7), "week");
}

/** Two units of one span ("2h 14m" / "2小时14分钟"). */
export function formatUnitPair(first: string, second: string): string {
  return i18n.t("common:format.unitPair", { first, second });
}

/** A date or time in the active (or given) locale. */
export function formatDate(value: number | Date, options?: Intl.DateTimeFormatOptions, locale = formatLocale()): string {
  if (!options?.timeZone) checkLocalZone();
  return cached(dateFormatters, `${locale}\n${optionsKey(options)}`, () => new Intl.DateTimeFormat(locale, options)).format(value);
}

/** Formats a relative value in a specific unit (e.g. -1, "day" → "yesterday"). */
export function formatRelativeUnit(value: number, unit: Intl.RelativeTimeFormatUnit, style: Intl.RelativeTimeFormatStyle = "long", locale = formatLocale()): string {
  return cached(relativeFormatters, `${locale}\n${style}`, () => new Intl.RelativeTimeFormat(locale, { numeric: "auto", style })).format(value, unit);
}

const RELATIVE_UNITS: [Intl.RelativeTimeFormatUnit, number][] = [["day", 86_400_000], ["hour", 3_600_000], ["minute", 60_000], ["second", 1_000]];
/** `ms` from now (negative: in the past) as "2 minutes ago" / "2分钟前", in the largest whole unit. */
export function formatRelative(ms: number, style: Intl.RelativeTimeFormatStyle = "long"): string {
  const locale = formatLocale();
  const format = cached(relativeFormatters, `${locale}\n${style}`, () => new Intl.RelativeTimeFormat(locale, { numeric: "auto", style }));
  for (const [unit, size] of RELATIVE_UNITS) if (Math.abs(ms) >= size || unit === "second") return format.format(Math.trunc(ms / size), unit);
  return format.format(0, "second");
}

/** ["a", "b", "c"] → "a, b, and c" / "a、b和c". */
export function formatList(items: readonly string[], type: Intl.ListFormatType = "conjunction"): string {
  const locale = formatLocale();
  return cached(listFormatters, `${locale}\n${type}`, () => new Intl.ListFormat(locale, { style: "long", type })).format(items);
}
