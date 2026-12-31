import type { WebCost, WebCostCategory, WebCostDay, WebCostModel, WebCostPlace, WebCostTurn } from "../../src/web/protocol.js";
import { OTHER_SCHEDULED } from "../../src/usage/other-scheduled.js";
import { i18n, registerNamespace } from "./i18n/index.js";
import { cost as enCost } from "./i18n/catalogs/en/cost.js";
import { cost as zhCost } from "./i18n/catalogs/zh-Hans/cost.js";
import { formatDate, formatNumber } from "./i18n/format.js";
import { modelLabel } from "./tasks.js";

registerNamespace("cost", enCost, zhCost);

/**
 * Pure helpers for the Study's Cost page (cost-page.tsx). Every dollar figure
 * is the SDK's estimate at API list prices, never a bill; dates are the
 * owner's local `YYYY-MM-DD` as the API sends them.
 */

/** Who started a turn; `label` and `hint` are read in the active locale. */
export const CATEGORIES: { readonly key: WebCostCategory; readonly label: string; readonly hint: string; readonly color: string }[] = [
  { key: "you", get label() { return i18n.t("cost:category.you"); }, get hint() { return i18n.t("cost:category.youHint"); }, color: "var(--series-1)" },
  { key: "background", get label() { return i18n.t("cost:category.background"); }, get hint() { return i18n.t("cost:category.backgroundHint"); }, color: "var(--series-2)" },
  { key: "scheduled", get label() { return i18n.t("cost:category.scheduled"); }, get hint() { return i18n.t("cost:category.scheduledHint"); }, color: "var(--series-3)" },
  { key: "tasks", get label() { return i18n.t("cost:category.tasks"); }, get hint() { return i18n.t("cost:category.tasksHint"); }, color: "var(--series-4)" },
];
export const categoryOf = (key: WebCostCategory) => CATEGORIES.find((c) => c.key === key)!;

export const CALENDAR_WEEKS = 10;
/** Heatmap bin edges in dollars: bin 0 is $0, bin 5 is $200 and up. */
export const BINS = [0.01, 25, 50, 100, 200];
export const bin = (value: number) => Math.min(5, BINS.filter((edge) => value >= edge).length);

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const isDate = (value: string): value is Day => DATE.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`))
  && new Date(`${value}T00:00:00Z`).toISOString().startsWith(value);

type Day = `${number}-${number}-${number}`;
/** The time the page shows: a range up to today, or one day of the calendar. */
export type CostPeriod = "today" | "7" | "30" | Day;
export const RANGES = ["today", "7", "30"] as const satisfies readonly CostPeriod[];
export const isDay = (period: string): period is Day => isDate(period);
/** What the page's address says: the time picked and the place open. */
export interface CostView { period: CostPeriod; place: string | null }

/** `#study/cost/<today | 7 | 30 | YYYY-MM-DD>[.<place>]`; what is not a range or a real past day is today. */
export function costView(focus: string | null, today: string): CostView {
  const [when = "", place] = (focus ?? "").split(".", 2);
  const range = RANGES.find((each) => each === when);
  return { period: range ?? (isDate(when) && when < today ? when : "today"), place: place || null };
}
export const costHash = ({ period, place }: CostView): string => (place ? `#study/cost/${period}.${place}` : period === "today" ? "#study/cost" : `#study/cost/${period}`);

/** The first and last day of a period. */
export const spanOf = (period: CostPeriod, today: string): [string, string] => (isDay(period) ? [period, period] : [period === "today" ? today : addDays(today, period === "7" ? -6 : -29), today]);

/** `date` moved by `days`, calendar arithmetic only (no time zone). */
export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
/** Monday = 0 … Sunday = 6. */
export const weekday = (date: string) => (new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7;
/** The browser's own local date: only a first guess, the API's `glance.today` decides. */
export function localDate(now = Date.now()): string {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** The calendar's first day: the Monday CALENDAR_WEEKS - 1 weeks before the one holding `today`. */
export const calendarStart = (today: string) => addDays(today, -weekday(today) - 7 * (CALENDAR_WEEKS - 1));

/**
 * Columns of seven (Mon–Sun) from calendarStart to `today`; days after today
 * are null, and so is any day the API did not send.
 */
export function calendarWeeks(days: readonly WebCostDay[], today: string): (WebCostDay | null)[][] {
  const byDate = new Map(days.map((d) => [d.date, d]));
  const start = calendarStart(today);
  return Array.from({ length: CALENDAR_WEEKS }, (_, week) => Array.from({ length: 7 }, (_, day) => {
    const date = addDays(start, week * 7 + day);
    return date > today ? null : byDate.get(date) ?? null;
  }));
}

/** The month over each week's column where one starts, and over the first; not over the first where the next column's would run into it. */
export function monthLabels(weeks: readonly (readonly (WebCostDay | null)[])[]): (string | null)[] {
  const starts = weeks.map((week, index) => { const first = week.find((day) => day !== null); return first && (Number(first.date.slice(8)) <= 7 || index === 0) ? first.date : null; });
  return starts.map((date, index) => (date === null || (index === 0 && starts[1]) ? null : monthOf(date)));
}

/** Dollars in the active locale's digits ("$1,234", "$3.46"); always US dollars, the SDK's unit. */
const dollars = (value: number, digits: number) => formatNumber(value, { style: "currency", currency: "USD", currencyDisplay: "narrowSymbol",
  minimumFractionDigits: digits, maximumFractionDigits: digits });
export function usd(value: number, precise = false): string {
  if (value === 0) return dollars(0, 0);
  if (Math.abs(value) < 0.005) return i18n.t("cost:lessThan", { value: dollars(0.01, 2) });
  if (precise || value < 10) return dollars(value, 2);
  return dollars(Math.round(value), 0);
}
const atNoon = (date: string) => new Date(`${date}T12:00:00Z`);
export const shortDay = (date: string) => formatDate(atNoon(date), { month: "short", day: "numeric", timeZone: "UTC" });
export const longDay = (date: string) => formatDate(atNoon(date), { weekday: "long", month: "long", day: "numeric", timeZone: "UTC" });
/** The day picked, in a line with more after it that must not wrap on a phone. */
export const pickedDay = (date: string) => formatDate(atNoon(date), { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
const monthOf = (date: string) => formatDate(atNoon(date), { month: "short", timeZone: "UTC" });
/** A short weekday name, Monday = 0 (2024-01-01 was a Monday). */
export const weekdayName = (day: number) => formatDate(atNoon(addDays("2024-01-01", day)), { weekday: "short", timeZone: "UTC" });
/** A turn's clock time on the owner's clock (the zone the days are split in). */
function clock(ts: number, timeZone: string): string {
  try { return formatDate(ts, { hour: "numeric", minute: "2-digit", timeZone }); }
  catch { return formatDate(ts, { hour: "numeric", minute: "2-digit" }); }
}

/** "1.7× a typical day", "40% below a typical day", "About a typical day". */
export function versusTypical(cost: number, typical: number | undefined): string | undefined {
  if (!typical || typical <= 0) return undefined;
  const ratio = cost / typical;
  const digits = ratio >= 10 ? 0 : 1;
  if (ratio >= 1.15) return i18n.t("cost:typical.above", { ratio: formatNumber(ratio, { minimumFractionDigits: digits, maximumFractionDigits: digits }) });
  if (ratio <= 0.85) return i18n.t("cost:typical.below", { percent: Math.round((1 - ratio) * 100) });
  return i18n.t("cost:typical.about");
}

/** The start of an hour of the day ("8:00 AM", "20:00" where the locale counts to 24), in the locale's hour cycle. `locale` is for tests. */
export const hourLabel = (hour: number, locale?: string) => formatDate(new Date(2026, 0, 1, hour), { hour: "numeric", minute: "2-digit" }, locale);

/** A part of a whole; under a hundred dollars in all to the cent, so the parts are seen to add up. */
export const partOf = (value: number, whole: number) => usd(value, whole < 100);

/** The total against what is usual: a day against a typical one, 7 or 30 days against as many before them, where those can be compared. */
export function comparison(period: CostPeriod, cost: Pick<WebCost, "from" | "totals">, calendar: Pick<WebCost, "days" | "glance">): string | undefined {
  if (period !== "7" && period !== "30") return versusTypical(cost.totals.costUsd, calendar.glance.typicalDay?.costUsd);
  const days = Number(period);
  const before = calendar.days.filter((d) => d.date >= addDays(cost.from, -days) && d.date < cost.from);
  const sum = before.reduce((total, d) => total + d.costUsd, 0);
  if (before.length < days || sum <= 0 || before.some((d) => !d.recorded || d.overcounted)) return undefined;
  const change = cost.totals.costUsd / sum - 1;
  if (Math.abs(change) < 0.05) return i18n.t("cost:total.same", { days });
  const percent = formatNumber(Math.abs(change), { style: "percent", maximumFractionDigits: 0 });
  return change > 0 ? i18n.t("cost:total.up", { days, percent }) : i18n.t("cost:total.down", { days, percent });
}

/** Nothing but cloud tasks: money really billed, though the total, an estimate, is zero. */
export const cloudOnly = ({ totals, cloud }: Pick<WebCost, "totals" | "cloud">) => totals.turns === 0 && cloud.costUsd > 0;

export function placeName(place: Pick<WebCostPlace, "kind" | "label">): string {
  switch (place.kind) {
    case "main": return i18n.t("cost:places.main");
    case "other": return i18n.t("cost:places.other");
    case "cleared": return i18n.t("cost:places.cleared");
    case "group": return place.label || i18n.t("cost:places.group");
    case "project": return place.label || i18n.t("cost:places.project");
    case "space": return place.label || i18n.t("cost:places.space");
  }
}

interface CostLine { key: string; name: string; detail?: string; value: number }
/** Sub-sessions by title; those whose records were cleared have none left and share a line, as does what was spent on several at once. */
export function taskLines({ tasks }: Pick<WebCost, "tasks">): CostLine[] {
  const unnamed = tasks.list.filter((task) => task.title === undefined);
  return [...tasks.list.flatMap((task) => (task.title === undefined ? [] : [{ key: task.id, name: task.title, value: task.costUsd }])),
    ...(unnamed.length ? [{ key: "unnamed", name: i18n.t("cost:unnamed", { count: unnamed.length }), value: unnamed.reduce((sum, task) => sum + task.costUsd, 0) }] : []),
    ...(tasks.unattributedRelayCostUsd > 0 ? [{ key: "several", name: i18n.t("cost:several"), value: tasks.unattributedRelayCostUsd }] : [])];
}
export const cronLines = ({ crons }: Pick<WebCost, "crons">): CostLine[] => crons.map((cron) => ({ key: cron.jobId ?? `name:${cron.name}`,
  name: cron.jobId === null && cron.name === OTHER_SCHEDULED ? i18n.t("cost:turn.scheduled") : cron.name, detail: i18n.t("cost:runs", { count: cron.runs }), value: cron.costUsd }));
/** The costliest turns: when each was (its time in a day's report, its date in a longer one) and what it cost. */
export const turnLines = ({ topTurns, days, timeZone }: Pick<WebCost, "topTurns" | "days" | "timeZone">): CostLine[] => topTurns.map((turn, index) => ({
  key: `${turn.ts}:${index}`, name: turnTitle(turn), detail: days.length > 1 ? shortDay(turn.date) : clock(turn.ts, timeZone), value: turn.costUsd }));

/** What a turn was about: its trigger, else what started it. */
export function turnTitle(turn: WebCostTurn): string {
  if (turn.trigger) return turn.trigger;
  if (turn.jobName) return turn.jobName;
  switch (turn.source) {
    case "heartbeat": return i18n.t("cost:turn.heartbeat");
    case "background": return i18n.t("cost:turn.background");
    case "restart": return i18n.t("cost:turn.restart");
    case "delegate": return i18n.t("cost:turn.delegate");
    case "cron": return i18n.t("cost:turn.cron");
    default: return turn.category === "scheduled" ? i18n.t("cost:turn.scheduled") : i18n.t("cost:turn.other");
  }
}

/** "Opus 5.5 71% · Fable 5.2 22%": the models that did most of the work, in one line. */
export function modelLine(cost: Pick<WebCost, "totals" | "models" | "unsplitCostUsd" | "unsplitTurns" | "unsplitByCategory">, most: number): string {
  const total = cost.totals.costUsd;
  return modelRows(cost).models.filter((model) => total > 0 && model.costUsd / total >= 0.01).slice(0, most).map((model) => `${model.name} ${shareText(model.costUsd, total)}`).join(" · ");
}

/** A recorded day's share of a whole, rounded; 0 for an empty whole. */
const share = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 100) : 0);

/** A share in words: "62%", "<1%" for a part too small to round to one, "0%" only for nothing. */
export function shareText(part: number, whole: number): string {
  const percent = share(part, whole);
  return percent === 0 && part > 0 && whole > 0 ? i18n.t("cost:lessThan", { value: formatNumber(0.01, { style: "percent" }) }) : formatNumber(percent / 100, { style: "percent" });
}

/** One row of "By model"; `model` is null for the turns whose row names none. */
export interface ModelRow extends Omit<WebCostModel, "model" | "tokens"> { model: string | null; name: string; tokens?: WebCostModel["tokens"] }

/**
 * The models of a report, costliest first, then what no model can be named
 * for: a row of its own, so the list adds up to the total (but for a ledger
 * row whose models claim more than it cost; none is known). Turns that name no
 * model and cost nothing get that row only when there is nothing else to list.
 */
export function modelRows(cost: Pick<WebCost, "models" | "unsplitCostUsd" | "unsplitTurns" | "unsplitByCategory">): { models: ModelRow[]; unsplit?: ModelRow } {
  const names = cost.models.map((m) => modelLabel(m.model));
  // Two ids can read the same ("claude-sonnet-5" and "claude-sonnet-5[1m]"): then each says its id.
  const models = cost.models.map((m) => { const name = modelLabel(m.model); return { ...m, name: names.indexOf(name) === names.lastIndexOf(name) ? name : m.model }; });
  return { models, ...(cost.unsplitCostUsd > 0 || (!models.length && cost.unsplitTurns > 0) ? {
    unsplit: { model: null, name: i18n.t("cost:byModel.unknown"), costUsd: cost.unsplitCostUsd, turns: cost.unsplitTurns, byCategory: cost.unsplitByCategory },
  } : {}) };
}

export function niceMax(value: number): number {
  if (!(value > 0)) return 1;
  const pow = 10 ** Math.floor(Math.log10(value));
  for (const step of [1, 1.5, 2, 3, 4, 5, 6, 8, 10]) if (step * pow >= value) return step * pow;
  return 10 * pow;
}
