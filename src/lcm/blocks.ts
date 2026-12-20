import { existsSync, statSync } from "node:fs";
import { getSdkSessionPath } from "../sessions/index.js";
import { config } from "../config.js";
import { readJsonlFileSync } from "../jsonl.js";
import { textOfContent, type TranscriptEvent } from "../sessions/transcript-event.js";
import { estimateTokens } from "./stats.js";
import { stripLeadingTomoEvents } from "../tomo-event.js";

/**
 * Hierarchical rollup block tags live on compact summary events. Each level
 * consumes the one below:
 *   daily YYYY-MM-DD   ← raw user/assistant events for that local-tz day
 *   weekly YYYY-Www    ← daily blocks for that ISO week
 *   monthly YYYY-MM    ← weekly blocks whose ISO week falls in that month
 *   yearly YYYY        ← monthly blocks for that year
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

/**
 * How many of the newest raw events a daily rollup leaves out of its range, so
 * a mid-day compact keeps warm short-term texture. Weekly and up consume block
 * summaries, not raw events.
 */
function dailyFreshTail(): number {
  return config.lcm.dailyFreshTail;
}

function extractText(e: BlockScanEvent): string {
  return textOfContent(e.message?.content, "", { missing: "empty", nonString: "stringify" });
}

/**
 * Whether an event is a conversational turn (something the user said, or an
 * assistant text reply) rather than a harness injection (cron, heartbeat) or
 * tool machinery (tool_result user turns, tool_use-only assistant turns).
 *
 * It counts the global fresh tail (the newest N such turns). Retention is
 * positional from the Nth-newest candidate, so non-candidates inside the kept
 * suffix stay too (chain continuity); they just do not advance the count.
 *
 * Classification, against real SDK session shapes:
 *   - real user msg:   "[imessage · Fri 06/05 22:18 PDT] 🧱做好了"            → candidate
 *   - coalesced msgs:  "[imessage · …] [User sent 2 messages in quick succ…]" → candidate (real text)
 *   - cron:            "[imessage · …] <tomo-event type=\"cron\" …>…"          → NOT (harness event)
 *   - continuity beat: "<tomo-event type=\"heartbeat\" …>It is Fri …"          → NOT (harness event)
 *   - legacy cron:     "[imessage · …] System: Scheduled task …"             → NOT (System: after prefix)
 *   - legacy beat:     "System: It is Fri … Weather …"                       → NOT (raw System:)
 *   - tool_result turn: user event with no text block                        → NOT (machinery)
 *   - tool_use-only assistant turn: no text                                  → NOT (machinery)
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
  // Strip every leading bracketed prefix and <tomo-event> envelope; what is
  // left is the conversational payload. Harness events are <tomo-event>
  // envelopes, or System:-prefixed text in old transcripts (never migrated).
  // It loops because a cron turn with a pending note prepended looks like
  //   "<tomo-event …>…</tomo-event>\n\n[imessage · …] <tomo-event type=\"cron\" …>…"
  // (or the old "[System: <note>]\n\n[imessage · …] System: Scheduled task …"),
  // and one strip would classify it as conversation. Coalesced real messages
  //   "[imessage · …] [User sent 2 messages …] real text"
  // strip down to "real text", still a candidate.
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
  // Empty after stripping is a pure harness injection only when the last thing
  // stripped was a harness event ("[stamp] <tomo-event type=cron …>…", a bare
  // heartbeat envelope). A real message that strips to empty through generic
  // brackets alone ("[ok]", "[stamp] [ok]") stays a candidate.
  if (stripped.trim().length === 0) return !lastStrippedWasHarness;
  return true;
}

/**
 * Index of the Nth-newest warm-tail candidate: everything from here on
 * (candidates and the machinery between them) is the kept suffix.
 * events.length when there is nothing to keep (n <= 0 or no candidates).
 */
export function globalFreshTailStartIdx(events: BlockScanEvent[], n: number): number {
  if (n <= 0) return events.length;
  const candidateIdx: number[] = [];
  for (let i = 0; i < events.length; i++) {
    if (isWarmTailCandidate(events[i])) candidateIdx.push(i);
  }
  if (candidateIdx.length === 0) return events.length;
  if (candidateIdx.length <= n) return candidateIdx[0];
  return candidateIdx[candidateIdx.length - n];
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

/**
 * Periods that still own raw events inside the global warm suffix, so are only
 * partly eligible for promotion now: the days themselves, and the weeks,
 * months and years above them.
 */
function warmSuffixPeriods(events: BlockScanEvent[], tailStart: number): {
  days: Set<string>;
  weeks: Set<string>;
  months: Set<string>;
  years: Set<string>;
} {
  const days = new Set<string>();
  const weeks = new Set<string>();
  const months = new Set<string>();
  const years = new Set<string>();

  for (let i = tailStart; i < events.length; i++) {
    const e = events[i];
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
  const convIdxOf = (globalIdx: number): number | null => {
    let conv = 0;
    for (let i = 0; i < events.length; i++) {
      if (events[i].type === "user" || events[i].type === "assistant") {
        if (i === globalIdx) return conv;
        conv++;
      }
    }
    return null;
  };

  const resolvedPeriod = period ?? defaultPeriod(level);
  const tag = `${level} ${resolvedPeriod}`;

  if (config.lcm.globalFreshTail && level !== "daily") {
    const tailStart = globalFreshTailStartIdx(events, dailyFreshTail());
    const warmPeriods = warmSuffixPeriods(events, tailStart);
    if (
      (level === "weekly" && warmPeriods.weeks.has(resolvedPeriod)) ||
      (level === "monthly" && warmPeriods.months.has(resolvedPeriod)) ||
      (level === "yearly" && warmPeriods.years.has(resolvedPeriod))
    ) {
      return null;
    }
  }

  const matches: number[] = []; // global indices
  for (let i = 0; i < events.length; i++) {
    if (matchesLevelPeriod(events[i], level, resolvedPeriod)) matches.push(i);
  }

  if (matches.length === 0) {
    return null;
  }

  // A daily rollup keeps a fresh tail of the newest raw events; the existing
  // block and earlier raw events are still compacted.
  //
  // Without the global flag the tail applies to today only. Past days are
  // compacted in full: otherwise a past day with no more than `tail` raw events
  // could never be rolled up and would stay in the hot context forever.
  let effectiveMatches = matches;
  if (level === "daily" && config.lcm.globalFreshTail) {
    // Global fresh tail: the newest N conversational turns stay warm across all
    // days, so a new day does not cold-start with summaries only. This day's
    // raw is compacted up to, not into, that session-global boundary. Once the
    // boundary moves past the leftovers, a rebuild (findDuePromotions uses the
    // same boundary) absorbs them.
    const tailStart = globalFreshTailStartIdx(events, dailyFreshTail());
    const rawOutsideTail = matches.filter(
      (idx) => !events[idx].isCompactSummary && idx < tailStart,
    );
    if (rawOutsideTail.length === 0) {
      // All of this day's raw is in the warm tail: only an existing block to rebuild.
      if (!matches.some((idx) => events[idx].isCompactSummary)) {
        return null;
      }
      effectiveMatches = matches.filter((idx) => events[idx].isCompactSummary);
    } else {
      effectiveMatches = matches.filter(
        (idx) => idx < tailStart || events[idx].isCompactSummary,
      );
    }
  } else if (level === "daily" && resolvedPeriod === localDateTag(new Date())) {
    const tail = dailyFreshTail();
    const rawOnly = matches.filter((idx) => !events[idx].isCompactSummary);
    if (rawOnly.length <= tail) {
      // All raw is in the fresh tail: only an existing block to rebuild.
      if (!matches.some((idx) => events[idx].isCompactSummary)) {
        return null;
      }
      effectiveMatches = matches.filter((idx) => events[idx].isCompactSummary);
    } else {
      const tailStart = rawOnly[rawOnly.length - tail];
      effectiveMatches = matches.filter((idx) => idx < tailStart || events[idx].isCompactSummary);
    }
  }

  const firstIdx = effectiveMatches[0];
  const lastIdx = effectiveMatches[effectiveMatches.length - 1];
  const fromConv = convIdxOf(firstIdx);
  const toConv = convIdxOf(lastIdx);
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
    firstUuid: events[firstIdx].uuid,
    lastUuid: events[lastIdx].uuid,
    description,
  };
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

/**
 * A rollup that is due: a completed calendar unit with un-promoted children.
 * The hourly RollupRunner (runner.ts) nudges the agent with these.
 */
export interface DuePromotion {
  level: BlockLevel;
  period: string;
  childCount: number;
  /** True when this promotion rebuilds and replaces an existing tagged block. */
  replacesExistingBlock: boolean;
}

/**
 * The last answer per session file, and what it was computed from. The rollup
 * runner asks every hour for every active session, and answering parses the
 * whole SDK JSONL synchronously on the daemon's only thread; most sessions did
 * not change in that hour.
 *
 * The signature holds everything the answer depends on: the file (inode, size,
 * and mtime and ctime in ns; ctime catches a same-length in-place rewrite
 * within mtime's granularity or with mtime put back, as in the registry cache
 * of src/web/data.ts), today's local date (week, month and year derive from
 * it) and the `lcm` config (fresh-tail settings).
 *
 * Read-only callers only. `resolveBlockRange` is not cached: the compact path
 * rewrites the file from the indices it returns.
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
  const currentDay = localDateTag(now);
  const currentWeek = isoWeekTag(now);
  const currentMonth = localMonthTag(now);
  const currentYear = String(now.getFullYear());

  const haveTags = new Set<string>();
  for (const e of events) {
    if (e.isCompactSummary && e.blockTag) haveTags.add(e.blockTag);
  }

  // events.length when the global fresh tail is off, which empties every
  // warm-suffix check below.
  const tailStart = config.lcm.globalFreshTail
    ? globalFreshTailStartIdx(events, dailyFreshTail())
    : events.length;

  // Child blocks in a period with raw events inside the warm suffix are partial
  // by design, so they are not promoted: the parent would summarize an
  // incomplete child and never re-run (haveTags) once the child is rebuilt.
  //
  // Only raw inside the suffix counts. Aged-out leftovers must not block the
  // week, or it deadlocks: the daily path skips rebuilds under
  // FLOOR_WITH_BLOCK, so a day with a block and 2 aged-out raw events would be
  // neither daily-due nor weekly-eligible. That residue is tolerated (the week
  // promotes a near-complete block), as without the global tail.
  const warmPeriods = warmSuffixPeriods(events, tailStart);

  // Each block's parent period is a candidate.
  const weeklyChildrenByWeek = new Map<string, number>();
  const monthlyChildrenByMonth = new Map<string, number>();
  const yearlyChildrenByYear = new Map<string, number>();

  for (const e of events) {
    if (!e.isCompactSummary || !e.blockTag) continue;
    const tag = e.blockTag;

    let m = DAILY_TAG_RE.exec(tag);
    if (m) {
      const wk = isoWeekTag(new Date(m[1] + "T12:00:00"));
      if (warmPeriods.weeks.has(wk)) continue;
      if (wk !== currentWeek) {
        weeklyChildrenByWeek.set(wk, (weeklyChildrenByWeek.get(wk) ?? 0) + 1);
      }
      continue;
    }
    m = WEEKLY_TAG_RE.exec(tag);
    if (m) {
      const month = monthOfIsoWeek(Number(m[1]), Number(m[2]));
      if (warmPeriods.months.has(month)) continue;
      if (month !== currentMonth) {
        monthlyChildrenByMonth.set(month, (monthlyChildrenByMonth.get(month) ?? 0) + 1);
      }
      continue;
    }
    m = MONTHLY_TAG_RE.exec(tag);
    if (m) {
      const year = m[1];
      if (warmPeriods.years.has(year)) continue;
      if (year !== currentYear) {
        yearlyChildrenByYear.set(year, (yearlyChildrenByYear.get(year) ?? 0) + 1);
      }
    }
  }

  const due: DuePromotion[] = [];

  for (const [wk, count] of weeklyChildrenByWeek) {
    if (!haveTags.has(`weekly ${wk}`)) {
      due.push({ level: "weekly", period: wk, childCount: count, replacesExistingBlock: false });
    }
  }
  for (const [m, count] of monthlyChildrenByMonth) {
    if (!haveTags.has(`monthly ${m}`)) {
      due.push({ level: "monthly", period: m, childCount: count, replacesExistingBlock: false });
    }
  }
  for (const [y, count] of yearlyChildrenByYear) {
    if (!haveTags.has(`yearly ${y}`)) {
      due.push({ level: "yearly", period: y, childCount: count, replacesExistingBlock: false });
    }
  }

  // A past day with raw user/assistant events is due when it has no
  // `daily <day>` block yet, or when raw events sit beside its block
  // (fresh-tail leftovers from when it was today, a partial early compact),
  // which a rebuild absorbs. The floors avoid nudging for one or two orphaned
  // metadata or attachment records.
  const FLOOR_WITH_BLOCK = 8;              // block exists — nudge only for meaningful leftover total
  const CONV_FLOOR_WITHOUT_BLOCK = 1;      // no block — any real conversational turn is due
  const MACHINERY_ONLY_FLOOR = 12;         // no block — large machinery-only days still get absorbed

  // Raw events inside the warm suffix are kept un-promoted on purpose and must
  // not make a day due, or it would be nudged forever. Once the boundary moves
  // past them they count, and the rebuild absorbs them.
  const rawDays = new Map<string, { total: number; conversational: number }>();
  for (let i = 0; i < events.length; i++) {
    const e = events[i];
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
  for (const [day, counts] of rawDays) {
    const hasBlock = haveTags.has(`daily ${day}`);
    // A day with a block that still owns raw inside the warm suffix waits until
    // all of it has aged out. A rollup now would absorb the aged-out slice and
    // leave the warm one, so each tick would find a new slice and nudge again,
    // and every lap rewrites the whole day (`tomo lcm daily --summary`
    // replaces, it does not append). Waiting, one sweep leaves the day with no
    // raw events, and a past day's event set is closed. That bounds a day at
    // two nudges: the one that creates the block (still immediate, keeping
    // most of the day out of the hot context) and the final sweep.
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

  // A week whose daily children are still due cannot be rolled up yet. Weekly
  // candidates come from daily blocks, and a day can own a block and still be
  // due (enough raw aged out behind it to clear FLOOR_WITH_BLOCK). Promoting
  // the week first would consume the half-finished block; the leftover raw
  // then re-creates `daily D`, which can never be promoted because `haveTags`
  // holds `weekly W`, so the week misses the rest of that day for good and
  // every pass spends a model turn on a daily block that goes nowhere. This is
  // the aged-out counterpart of the `warmPeriods.weeks` gate above.
  //
  // It is transitive, or the gap only moves up a level: a week withheld for a
  // due daily usually has no block yet, so it is not in `due`, and `monthly M`
  // could be promoted in the same pass and land in haveTags before that week
  // is written. So a parent waits while any child is due or withheld, from
  // daily up to yearly. Each wait costs one hourly check: the runner takes the
  // lowest due level first (LEVEL_ORDER in runner.ts), so the chain drains
  // bottom-up.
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

  const promotable = due.filter((d) => {
    switch (d.level) {
      case "weekly": return !weeksWithDueDaily.has(d.period);
      case "monthly": return !monthsWithUnsettledWeek.has(d.period);
      case "yearly": return !yearsWithUnsettledMonth.has(d.period);
      default: return true; // daily: nothing below it to wait for
    }
  });

  // Oldest first, so the agent works chronologically.
  promotable.sort((a, b) => a.period.localeCompare(b.period));
  return promotable;
}
