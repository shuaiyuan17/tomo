import { existsSync, statSync } from "node:fs";
import { getSdkSessionPath } from "../sessions/index.js";
import { config } from "../config.js";
import { readJsonlFileSync } from "../jsonl.js";
import { textOfContent, type TranscriptEvent } from "../sessions/transcript-event.js";
import { estimateTokens } from "./stats.js";
import { stripLeadingTomoEvents } from "../tomo-event.js";

/**
 * Rollup tags on summary events, each level consuming the one below: daily
 * (raw events of a local day), weekly (ISO week's dailies), monthly (weeklies
 * whose week falls in it), yearly.
 */
export type BlockLevel = "daily" | "weekly" | "monthly" | "yearly";

/** How the `period` of a rollup is written: shown in the error when one matches nothing. */
export const BLOCK_PERIOD_HINTS: Record<BlockLevel, string> = {
  daily: "YYYY-MM-DD (defaults to today, local time)",
  weekly: "YYYY-Www, ISO week (defaults to the last completed week)",
  monthly: "YYYY-MM (defaults to the last completed month)",
  yearly: "YYYY (defaults to the last completed year)",
};

/** Soft token budgets per rollup level, quoted in the runner.ts nudge text. */
export const BLOCK_SUMMARY_TOKEN_BUDGETS: Record<BlockLevel, number> = {
  daily: 1500,
  weekly: 1000,
  monthly: 1000,
  yearly: 1000,
};

export function summaryBudgetCheck(level: BlockLevel, summary: string): {
  tokens: number;
  budget: number;
  overBudget: boolean;
} {
  const tokens = estimateTokens(summary);
  const budget = BLOCK_SUMMARY_TOKEN_BUDGETS[level];
  return {
    tokens,
    budget,
    overBudget: tokens > budget,
  };
}

/** What a written rollup says of its summary's size, wherever it was asked for (the two `lcm_rollup` tools, `tomo lcm`). */
export function summaryBudgetReport(level: BlockLevel, check: ReturnType<typeof summaryBudgetCheck>): { summaryTokens: number; summaryBudget: number; warning?: string } {
  return {
    summaryTokens: check.tokens,
    summaryBudget: check.budget,
    ...(check.overBudget ? {
      warning: `summary is ~${check.tokens} tokens (budget ${check.budget} for ${level}); ` +
        "if the period genuinely has irreducible texture this is fine, otherwise compress harder next time",
    } : {}),
  };
}

export interface ResolvedRange {
  /** e.g. "daily 2026-04-17" */
  blockTag: string;
  /** Inclusive range among conversation (user/assistant) events. */
  fromIdx: number;
  toIdx: number;
  /** uuids of the range's first and last events, so a shifted file is detected. */
  firstUuid?: string;
  lastUuid?: string;
  /** What gets compacted, for the CLI and tool output. */
  description: string;
}

/** One record as the block logic reads it: `type`, `timestamp`, `uuid`, `message.content`, `blockTag`, `isCompactSummary`. */
export interface BlockScanEvent extends TranscriptEvent {
  type: string;
  blockTag?: string;
  [k: string]: unknown;
}

/** The SDK transcript's records, [] when it does not exist. Lines that are JSON but not an object are skipped (`isJsonlRecord`). */
export function loadSdkEvents<T = BlockScanEvent>(sdkSessionId: string, sdkSessionsDir: string): T[] {
  const path = getSdkSessionPath(sdkSessionId, sdkSessionsDir);
  return existsSync(path) ? readJsonlFileSync<T>(path) : [];
}

/** ISO week tag for a Date (YYYY-Www). Matches Python's isocalendar. */
export function isoWeekTag(d: Date): string {
  // https://en.wikipedia.org/wiki/ISO_week_date#Algorithms
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const dayNum = t.getUTCDay() || 7; // Mon=1..Sun=7
  t.setUTCDate(t.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((t.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return `${t.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

/** Local-time YYYY-MM-DD. */
export function localDateTag(d: Date): string {
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

/** Local-time YYYY-MM. */
function localMonthTag(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

/** Newest raw events a daily rollup leaves out, so a mid-day compact keeps warm texture. */
function dailyFreshTail(): number {
  return config.lcm.dailyFreshTail;
}

function extractText(e: BlockScanEvent): string {
  return textOfContent(e.message?.content, "", { missing: "empty", nonString: "stringify" });
}

/**
 * A conversational turn (a user message, an assistant text reply), not a
 * harness event or tool machinery; counts toward the global fresh tail, which
 * keeps everything from the Nth-newest candidate on. A real message after its
 * channel stamp counts, coalesced ones too; a `<tomo-event>` or legacy
 * `System:` body after the stamp does not, nor a turn with no text.
 */
export function isWarmTailCandidate(e: BlockScanEvent): boolean {
  if (e.type !== "user" && e.type !== "assistant") return false;
  if (e.isCompactSummary) return false;
  const text = extractText(e);
  if (e.type === "assistant") {
    const trimmed = text.trim();
    if (!trimmed) return false;
    // Housekeeping cron/rollup/heartbeat turns often resolve silently.
    if (/^NO_REPLY$/i.test(trimmed)) return false;
    return true;
  }
  if (!text) return false; // tool_result-only turn = machinery
  // Strip every leading bracket and envelope, in a loop: a cron turn with a
  // note prepended is several of them, and one strip would call it
  // conversation.
  let stripped = text;
  // Whether the last thing stripped was a harness event (<tomo-event> envelope
  // or old [System: ...] note) rather than a generic bracketed prefix (channel
  // stamp, "[User sent N messages …]", or a real message like "[ok]").
  let lastStrippedWasHarness = false;
  for (let prev = ""; stripped !== prev; ) {
    prev = stripped;
    const isLegacyNote = stripped.startsWith("[System:");
    const afterBracket = stripped.replace(/^\[[^\]]*\]\s*/, "");
    if (afterBracket !== stripped) {
      stripped = afterBracket;
      lastStrippedWasHarness = isLegacyNote;
      continue;
    }
    const afterEnvelope = stripLeadingTomoEvents(stripped);
    if (afterEnvelope !== stripped) {
      stripped = afterEnvelope;
      lastStrippedWasHarness = true;
    }
  }
  if (stripped.startsWith("System:")) return false;
  // Empty after stripping is a harness injection only if the last strip was a
  // harness event; "[ok]" stays a candidate.
  if (stripped.trim().length === 0) return !lastStrippedWasHarness;
  return true;
}

/** Everything from here on is the kept suffix; events.length when nothing is kept. */
export function globalFreshTailStartIdx(events: BlockScanEvent[], n: number): number {
  if (n <= 0) return events.length;
  const candidateIdx: number[] = [];
  for (const [i, e] of events.entries()) {
    if (isWarmTailCandidate(e)) candidateIdx.push(i);
  }
  return candidateIdx[Math.max(0, candidateIdx.length - n)] ?? events.length;
}

function monthForIsoWeekTag(weekTag: string): string | null {
  const m = /^(\d{4})-W(\d{2})$/.exec(weekTag);
  if (!m) return null;
  return monthOfIsoWeek(Number(m[1]), Number(m[2]));
}

/** The local month (`YYYY-MM`) an ISO week belongs to: its Thursday's (the ISO rule). */
function monthOfIsoWeek(isoYear: number, isoWeek: number): string {
  return localMonthTag(isoWeekThursday(isoYear, isoWeek));
}

/** Block tags of the three levels that roll up into a parent (non-global: shared instances keep no state). */
const DAILY_TAG_RE = /^daily (\d{4}-\d{2}-\d{2})$/;
const WEEKLY_TAG_RE = /^weekly (\d{4})-W(\d{2})$/;
const MONTHLY_TAG_RE = /^monthly (\d{4})-\d{2}$/;

/** Days still owning raw events in the warm suffix, and the periods above them. */
interface WarmPeriods {
  days: Set<string>;
  weeks: Set<string>;
  months: Set<string>;
  years: Set<string>;
}

function warmSuffixPeriods(events: BlockScanEvent[], tailStart: number): WarmPeriods {
  const days = new Set<string>();
  const weeks = new Set<string>();
  const months = new Set<string>();
  const years = new Set<string>();

  for (const e of events.slice(tailStart)) {
    if (e.type !== "user" && e.type !== "assistant") continue;
    if (e.isCompactSummary) continue;
    if (!e.timestamp) continue;

    const day = localDateTag(new Date(e.timestamp));
    days.add(day);
    const week = isoWeekTag(new Date(day + "T12:00:00"));
    weeks.add(week);

    const month = monthForIsoWeekTag(week);
    if (month) {
      months.add(month);
      years.add(month.slice(0, 4));
    }
  }

  return { days, weeks, months, years };
}

/** The range a rollup of `level` would compact, or null when there is nothing to compact. */
export function resolveBlockRange(
  sdkSessionId: string,
  level: BlockLevel,
  period: string | undefined,
  sdkSessionsDir: string,
): ResolvedRange | null {
  return resolveBlockRangeIn(loadSdkEvents(sdkSessionId, sdkSessionsDir), level, period);
}

/** `resolveBlockRange` over records already read, in file order: what another store builds from its own history. */
export function resolveBlockRangeIn(events: BlockScanEvent[], level: BlockLevel, period: string | undefined): ResolvedRange | null {
  if (events.length === 0) return null;
  const resolvedPeriod = period ?? defaultPeriod(level);
  const tag = `${level} ${resolvedPeriod}`;
  if (config.lcm.globalFreshTail && level !== "daily" && hasWarmChild(events, level, resolvedPeriod)) return null;

  const matches: BlockMatch[] = [];
  for (const [idx, e] of events.entries()) {
    if (matchesLevelPeriod(e, level, resolvedPeriod)) matches.push({ idx, e });
  }

  // Without the global flag only today keeps a tail: a small past day could
  // otherwise never be rolled up.
  let effectiveMatches: BlockMatch[] | null = matches;
  if (level === "daily" && config.lcm.globalFreshTail) effectiveMatches = outsideGlobalTail(events, matches);
  else if (level === "daily" && resolvedPeriod === localDateTag(new Date())) effectiveMatches = outsideTodaysTail(events, matches);
  if (effectiveMatches === null) return null;

  const first = effectiveMatches[0];
  const last = effectiveMatches.at(-1);
  if (first === undefined || last === undefined) return null;
  const fromConv = conversationIndex(events, first.idx);
  const toConv = conversationIndex(events, last.idx);
  if (fromConv === null || toConv === null) return null;

  const existingBlock = events.find(
    (e) => e.isCompactSummary && e.blockTag === tag,
  );
  const count = effectiveMatches.length;
  const kept = matches.length - effectiveMatches.length;
  const tailSuffix = kept > 0 ? ` (${kept} most-recent events kept raw)` : "";
  const description = existingBlock
    ? `update ${tag}: ${count} events (existing block will be replaced)${tailSuffix}`
    : `create ${tag}: ${count} events${tailSuffix}`;

  return {
    blockTag: tag,
    fromIdx: fromConv,
    toIdx: toConv,
    firstUuid: first.e.uuid,
    lastUuid: last.e.uuid,
    description,
  };
}

/** A record a rollup matched, by its index in the file. */
interface BlockMatch { idx: number; e: BlockScanEvent }

/** The record's index among the conversation records (user and assistant), or null if it is not one. */
function conversationIndex(events: readonly BlockScanEvent[], globalIdx: number): number | null {
  let conv = 0;
  for (const [i, e] of events.entries()) {
    if (e.type === "user" || e.type === "assistant") {
      if (i === globalIdx) return conv;
      conv++;
    }
  }
  return null;
}

/** Has this week, month or year a day still owning raw in the global fresh tail? */
function hasWarmChild(events: BlockScanEvent[], level: Exclude<BlockLevel, "daily">, period: string): boolean {
  const tailStart = globalFreshTailStartIdx(events, dailyFreshTail());
  const warmPeriods = warmSuffixPeriods(events, tailStart);
  return (level === "weekly" && warmPeriods.weeks.has(period))
    || (level === "monthly" && warmPeriods.months.has(period))
    || (level === "yearly" && warmPeriods.years.has(period));
}

/** Only the existing block, when all of a day's raw is kept warm; null when there is none. */
function blockOnly(matches: readonly BlockMatch[]): BlockMatch[] | null {
  if (!matches.some((m) => m.e.isCompactSummary)) return null;
  return matches.filter((m) => m.e.isCompactSummary);
}

/**
 * A day's records outside the global fresh tail, its block kept: the newest N
 * turns stay warm across days; this day is compacted up to that boundary, and
 * a later rebuild absorbs the rest. Null when there is nothing to compact.
 */
function outsideGlobalTail(events: BlockScanEvent[], matches: readonly BlockMatch[]): BlockMatch[] | null {
  const tailStart = globalFreshTailStartIdx(events, dailyFreshTail());
  const rawOutsideTail = matches.filter(
    (m) => !m.e.isCompactSummary && m.idx < tailStart,
  );
  // All of this day's raw is in the warm tail: only an existing block to rebuild.
  if (rawOutsideTail.length === 0) return blockOnly(matches);
  return matches.filter(
    (m) => m.idx < tailStart || m.e.isCompactSummary,
  );
}

/** Today's records but its own fresh tail, its block kept. Null when there is nothing to compact. */
function outsideTodaysTail(events: readonly BlockScanEvent[], matches: readonly BlockMatch[]): BlockMatch[] | null {
  const tail = dailyFreshTail();
  const rawOnly = matches.filter((m) => !m.e.isCompactSummary);
  // All raw is in the fresh tail: only an existing block to rebuild.
  if (rawOnly.length <= tail) return blockOnly(matches);
  // A tail of 0 keeps nothing: the tail starts past the last event.
  const tailStart = rawOnly[rawOnly.length - tail]?.idx ?? events.length;
  return matches.filter((m) => m.idx < tailStart || m.e.isCompactSummary);
}

function defaultPeriod(level: BlockLevel): string {
  const now = new Date();
  switch (level) {
    case "daily":
      return localDateTag(now);
    case "weekly": {
      // The last completed ISO week: 7 days ago.
      const d = new Date(now.getTime() - 7 * 86400000);
      return isoWeekTag(d);
    }
    case "monthly": {
      // The last completed month, taken at its 15th.
      const d = new Date(now.getFullYear(), now.getMonth() - 1, 15);
      return localMonthTag(d);
    }
    case "yearly":
      return String(now.getFullYear() - 1);
  }
}

function matchesLevelPeriod(e: BlockScanEvent, level: BlockLevel, period: string): boolean {
  // The block being rebuilt, or source material for this level.
  const targetTag = `${level} ${period}`;
  if (e.isCompactSummary && e.blockTag === targetTag) return true;

  switch (level) {
    case "daily": {
      // Raw user/assistant events on this local day.
      if (e.type !== "user" && e.type !== "assistant") return false;
      if (e.isCompactSummary) return false; // don't absorb non-matching summaries
      if (!e.timestamp) return false;
      const d = new Date(e.timestamp);
      return localDateTag(d) === period;
    }
    case "weekly": {
      // Daily blocks whose date falls in this ISO week.
      if (!e.isCompactSummary || !e.blockTag) return false;
      const m = DAILY_TAG_RE.exec(e.blockTag);
      if (!m) return false;
      const d = new Date(m[1] + "T12:00:00"); // noon local to avoid tz edge cases
      return isoWeekTag(d) === period;
    }
    case "monthly": {
      // Weekly blocks whose ISO week has at least 4 days in this month, i.e.
      // whose Thursday falls in it (the ISO rule).
      if (!e.isCompactSummary || !e.blockTag) return false;
      const m = WEEKLY_TAG_RE.exec(e.blockTag);
      if (!m) return false;
      return monthOfIsoWeek(Number(m[1]), Number(m[2])) === period;
    }
    case "yearly": {
      // Monthly blocks for this year.
      if (!e.isCompactSummary || !e.blockTag) return false;
      const m = MONTHLY_TAG_RE.exec(e.blockTag);
      if (!m) return false;
      return m[1] === period;
    }
  }
}

/** The Thursday (local) of an ISO week. */
function isoWeekThursday(isoYear: number, isoWeek: number): Date {
  const jan4 = new Date(isoYear, 0, 4);
  const jan4Dow = jan4.getDay() || 7; // Mon=1..Sun=7
  const week1Mon = new Date(jan4);
  week1Mon.setDate(jan4.getDate() - jan4Dow + 1);
  const thursday = new Date(week1Mon);
  thursday.setDate(week1Mon.getDate() + (isoWeek - 1) * 7 + 3);
  return thursday;
}

/** A completed unit with un-promoted children; the hourly runner nudges with these. */
export interface DuePromotion {
  level: BlockLevel;
  period: string;
  childCount: number;
  /** True when this promotion rebuilds and replaces an existing tagged block. */
  replacesExistingBlock: boolean;
}

/**
 * The runner asks hourly per session, and answering parses the whole JSONL on
 * the daemon thread. The signature covers the file (inode, size, mtime and
 * ctime in ns), today's date and the `lcm` config. Read-only callers only:
 * `resolveBlockRange` is not cached, since compact rewrites from its indices.
 */
const duePromotionCache = new Map<string, { signature: string; due: DuePromotion[] }>();
const DUE_PROMOTION_CACHE_MAX = 64;

function duePromotionSignature(path: string, now: Date): string | null {
  try {
    const st = statSync(path, { bigint: true });
    return JSON.stringify([String(st.ino), String(st.size), String(st.mtimeNs), String(st.ctimeNs), localDateTag(now), config.lcm]);
  } catch {
    return null;
  }
}

/** Test hook: forget every cached answer. */
export function clearDuePromotionCache(): void {
  duePromotionCache.clear();
}

export function findDuePromotions(sdkSessionId: string, sdkSessionsDir: string): DuePromotion[] {
  const path = getSdkSessionPath(sdkSessionId, sdkSessionsDir);
  const signature = duePromotionSignature(path, new Date());
  if (signature === null) {
    duePromotionCache.delete(path);
    return computeDuePromotions(sdkSessionId, sdkSessionsDir);
  }
  const hit = duePromotionCache.get(path);
  if (hit && hit.signature === signature) return hit.due.map((p) => ({ ...p }));
  const due = computeDuePromotions(sdkSessionId, sdkSessionsDir);
  duePromotionCache.delete(path);
  if (duePromotionCache.size >= DUE_PROMOTION_CACHE_MAX) {
    const oldest = duePromotionCache.keys().next().value;
    if (oldest !== undefined) duePromotionCache.delete(oldest);
  }
  duePromotionCache.set(path, { signature, due: due.map((p) => ({ ...p })) });
  return due;
}

function computeDuePromotions(sdkSessionId: string, sdkSessionsDir: string): DuePromotion[] {
  return duePromotionsIn(loadSdkEvents(sdkSessionId, sdkSessionsDir));
}

/** `findDuePromotions` over records already read, in file order, uncached. */
export function duePromotionsIn(events: BlockScanEvent[]): DuePromotion[] {
  if (events.length === 0) return [];

  const now = new Date();
  const haveTags = new Set<string>();
  for (const e of events) {
    if (e.isCompactSummary && e.blockTag) haveTags.add(e.blockTag);
  }

  // events.length when the global fresh tail is off, which empties every
  // warm-suffix check below.
  const tailStart = config.lcm.globalFreshTail
    ? globalFreshTailStartIdx(events, dailyFreshTail())
    : events.length;

  // A child with raw in the warm suffix is partial, so not promoted (the
  // parent would never re-run once the child is rebuilt). Only raw inside the
  // suffix counts; aged-out leftovers must not block the week, or it
  // deadlocks.
  const warmPeriods = warmSuffixPeriods(events, tailStart);
  const due = [
    ...dueParents(childrenByParent(events, warmPeriods, now), haveTags),
    ...dueDays(rawDayCounts(events, tailStart, localDateTag(now)), haveTags, warmPeriods),
  ];
  const promotable = withoutUnsettledChildren(due);
  // Oldest first, so the agent works chronologically.
  promotable.sort((a, b) => a.period.localeCompare(b.period));
  return promotable;
}

/** Per parent level, how many child blocks each completed period holds. */
interface ChildCounts {
  weekly: Map<string, number>;
  monthly: Map<string, number>;
  yearly: Map<string, number>;
}

/** Each block's parent period is a candidate: not the current one, nor one with a child still warm. */
function childrenByParent(events: readonly BlockScanEvent[], warmPeriods: WarmPeriods, now: Date): ChildCounts {
  const currentWeek = isoWeekTag(now);
  const currentMonth = localMonthTag(now);
  const currentYear = String(now.getFullYear());
  const counts: ChildCounts = { weekly: new Map(), monthly: new Map(), yearly: new Map() };

  for (const e of events) {
    if (!e.isCompactSummary || !e.blockTag) continue;
    const tag = e.blockTag;

    let m = DAILY_TAG_RE.exec(tag);
    if (m) {
      const wk = isoWeekTag(new Date(m[1] + "T12:00:00"));
      if (warmPeriods.weeks.has(wk)) continue;
      if (wk !== currentWeek) {
        counts.weekly.set(wk, (counts.weekly.get(wk) ?? 0) + 1);
      }
      continue;
    }
    m = WEEKLY_TAG_RE.exec(tag);
    if (m) {
      const month = monthOfIsoWeek(Number(m[1]), Number(m[2]));
      if (warmPeriods.months.has(month)) continue;
      if (month !== currentMonth) {
        counts.monthly.set(month, (counts.monthly.get(month) ?? 0) + 1);
      }
      continue;
    }
    const year = MONTHLY_TAG_RE.exec(tag)?.[1];
    if (year !== undefined) {
      if (warmPeriods.years.has(year)) continue;
      if (year !== currentYear) {
        counts.yearly.set(year, (counts.yearly.get(year) ?? 0) + 1);
      }
    }
  }
  return counts;
}

/** The candidate parents with no block of their own yet, weekly then monthly then yearly. */
function dueParents(counts: ChildCounts, haveTags: ReadonlySet<string>): DuePromotion[] {
  const due: DuePromotion[] = [];
  for (const level of ["weekly", "monthly", "yearly"] as const) {
    for (const [period, count] of counts[level]) {
      if (!haveTags.has(`${level} ${period}`)) {
        due.push({ level, period, childCount: count, replacesExistingBlock: false });
      }
    }
  }
  return due;
}

/**
 * Raw records per past day, and how many of them are conversation. Raw events
 * inside the warm suffix are kept un-promoted on purpose and must not make a
 * day due, or it would be nudged forever. Once the boundary moves past them
 * they count, and the rebuild absorbs them.
 */
function rawDayCounts(events: readonly BlockScanEvent[], tailStart: number, currentDay: string): Map<string, { total: number; conversational: number }> {
  const rawDays = new Map<string, { total: number; conversational: number }>();
  for (const [i, e] of events.entries()) {
    if (e.type !== "user" && e.type !== "assistant") continue;
    if (e.isCompactSummary) continue;
    if (!e.timestamp) continue;
    if (i >= tailStart) continue;
    const day = localDateTag(new Date(e.timestamp));
    if (day !== currentDay) {
      const counts = rawDays.get(day) ?? { total: 0, conversational: 0 };
      counts.total += 1;
      if (isWarmTailCandidate(e)) counts.conversational += 1;
      rawDays.set(day, counts);
    }
  }
  return rawDays;
}

/** Due with no block yet, or with raw leftovers beside its block; the floors skip one or two orphaned metadata records. */
function dueDays(
  rawDays: ReadonlyMap<string, { total: number; conversational: number }>, haveTags: ReadonlySet<string>, warmPeriods: WarmPeriods,
): DuePromotion[] {
  const FLOOR_WITH_BLOCK = 8;              // block exists — nudge only for meaningful leftover total
  const CONV_FLOOR_WITHOUT_BLOCK = 1;      // no block — any real conversational turn is due
  const MACHINERY_ONLY_FLOOR = 12;         // no block — large machinery-only days still get absorbed
  const due: DuePromotion[] = [];
  for (const [day, counts] of rawDays) {
    const hasBlock = haveTags.has(`daily ${day}`);
    // Waits until its warm raw has aged out: a rollup now would leave a slice
    // to nudge again each tick, each lap rewriting the whole day. A day gets at
    // most two nudges: the block, then the final sweep.
    if (hasBlock && warmPeriods.days.has(day)) continue;
    const isDue = hasBlock
      ? counts.total >= FLOOR_WITH_BLOCK
      : counts.conversational >= CONV_FLOOR_WITHOUT_BLOCK || counts.total >= MACHINERY_ONLY_FLOOR;
    if (isDue) {
      due.push({
        level: "daily",
        period: day,
        childCount: counts.total,
        replacesExistingBlock: hasBlock,
      });
    }
  }
  return due;
}

/**
 * A week whose dailies are still due waits: promoting it would consume a
 * half-finished day that can then never be promoted. Transitive, from daily
 * up to yearly, or the gap only moves up a level; the runner takes the
 * lowest level first, so the chain drains bottom-up.
 */
function withoutUnsettledChildren(due: readonly DuePromotion[]): DuePromotion[] {
  const weeksWithDueDaily = new Set(
    due.filter((d) => d.level === "daily")
      .map((d) => isoWeekTag(new Date(`${d.period}T12:00:00`))),
  );
  // Weeks that will not reach their month this pass, due or withheld. The
  // week-to-month mapping is the candidate loop's, so a week is charged to
  // exactly one month.
  const unsettledWeeks = new Set(weeksWithDueDaily);
  for (const d of due) if (d.level === "weekly") unsettledWeeks.add(d.period);
  const monthsWithUnsettledWeek = new Set<string>();
  for (const wk of unsettledWeeks) {
    const month = monthForIsoWeekTag(wk);
    if (month) monthsWithUnsettledWeek.add(month);
  }
  // Months that will not reach their year this pass, same two ways.
  const unsettledMonths = new Set(monthsWithUnsettledWeek);
  for (const d of due) if (d.level === "monthly") unsettledMonths.add(d.period);
  const yearsWithUnsettledMonth = new Set(
    Array.from(unsettledMonths, (m) => m.slice(0, 4)),
  );

  return due.filter((d) => {
    switch (d.level) {
      case "weekly": return !weeksWithDueDaily.has(d.period);
      case "monthly": return !monthsWithUnsettledWeek.has(d.period);
      case "yearly": return !yearsWithUnsettledMonth.has(d.period);
      default: return true; // daily: nothing below it to wait for
    }
  });
}
