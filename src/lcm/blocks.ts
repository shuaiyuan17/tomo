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

/** Soft token budgets per rollup level (matches the guidance in runner.ts nudge text). */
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
  /** The block tag that will be written (e.g. "daily 2026-04-17") */
  blockTag: string;
  /** Inclusive range in conversation (user/assistant) index space */
  fromIdx: number;
  toIdx: number;
  /** UUIDs of the first/last events of the resolved range, for drift detection. */
  firstUuid?: string;
  lastUuid?: string;
  /** Human-readable explanation of what gets compacted */
  description: string;
}

/** One record as the block logic reads it: `type`, `timestamp`, `uuid`, `message.content`, `blockTag`, `isCompactSummary`. */
export interface BlockScanEvent extends TranscriptEvent {
  type: string;
  blockTag?: string;
  [k: string]: any;
}

function loadEvents(sdkSessionId: string, sdkSessionsDir: string): BlockScanEvent[] {
  const path = getSdkSessionPath(sdkSessionId, sdkSessionsDir);
  if (!existsSync(path)) return [];
  // Lines that are valid JSON but not an object (`null`, an array) are skipped
  // by the reader itself (`isJsonlRecord`).
  return readJsonlFileSync<BlockScanEvent>(path);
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

/** Local-tz YYYY-MM-DD for a Date. */
export function localDateTag(d: Date): string {
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

/** Local-tz YYYY-MM for a Date. */
function localMonthTag(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

/**
 * For daily rollups, keep the most recent N raw events outside the
 * compacted range so mid-day compacts don't wipe warm short-term texture.
 * Weekly+ consume block summaries (not raw events), so this doesn't apply.
 * Override via config.lcm.dailyFreshTail.
 */
function dailyFreshTail(): number {
  return config.lcm.dailyFreshTail;
}

/** Concatenate text-block content from an event (SDK or simple shape). */
function extractText(e: BlockScanEvent): string {
  return textOfContent(e.message?.content, "", { missing: "empty", nonString: "stringify" });
}

/**
 * Is this event a real CONVERSATIONAL turn — something the user actually said,
 * or an assistant text reply — as opposed to a system/heartbeat/cron injection
 * or pure tool machinery (tool_result user turns, tool_use-only assistant turns)?
 *
 * Used to COUNT the global fresh tail window (the newest N such turns). Retention
 * is positional from the Nth-newest candidate, so non-candidate events that fall
 * inside the retained suffix are still kept (chain continuity) — they just don't
 * advance the count.
 *
 * Classification (verified against real SDK session shapes 2026-06-05):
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
    // A real reply has text; pure tool_use turns are machinery.
    const trimmed = text.trim();
    if (!trimmed) return false;
    // Housekeeping cron/rollup/heartbeat turns often resolve silently.
    if (/^NO_REPLY$/i.test(trimmed)) return false;
    return true;
  }
  // user event
  if (!text) return false; // tool_result-only turn = machinery
  // Strip ALL leading bracketed prefixes and <tomo-event> envelopes (+
  // whitespace); what's left is the conversational payload. Harness events
  // arrive as <tomo-event> envelopes (new) or System:-prefixed text (legacy
  // transcripts — never migrated, so both must be recognized). Looping
  // matters: a cron turn with a pending note prepended looks like
  //   "<tomo-event …>…</tomo-event>\n\n[imessage · …] <tomo-event type=\"cron\" …>…"
  // (or the legacy "[System: <note>]\n\n[imessage · …] System: Scheduled task …")
  // so stripping just one prefix would misclassify the cron as
  // conversational. Coalesced real msgs
  //   "[imessage · …] [User sent 2 messages …] real text"
  // strip down to "real text" → still correctly a candidate.
  let stripped = text;
  // Whether the LAST thing stripped was specifically a harness event
  // (<tomo-event> envelope or legacy [System: ...] note) as opposed to a
  // generic bracketed prefix (channel stamp, "[User sent N messages …]",
  // or a real message that just looks like "[ok]").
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
  // Empty after stripping: the turn is pure harness injection ONLY when the
  // final stripped element was a harness event (e.g. "[stamp] <tomo-event
  // type=cron …>…" or a bare heartbeat envelope). A real message that strips
  // to empty via generic brackets alone — "[ok]", "[stamp] [ok]" — is still
  // conversation and must stay a candidate.
  if (stripped.trim().length === 0) return !lastStrippedWasHarness;
  return true;
}

/**
 * Global index where the warm tail begins: the index of the Nth-newest
 * warm-tail-candidate event. Everything at this index or later (candidates plus
 * interleaved machinery/system events) is the retained contiguous suffix.
 * Returns events.length when there's nothing to keep (n<=0 or no candidates) so
 * callers treat the tail as empty.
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
 * Periods that still own raw events inside the global warm suffix — i.e. periods
 * that are only *partially* eligible for promotion right now. `days` is the
 * period itself (a day with warm raw cannot be rolled up completely); weeks /
 * months / years are the parent periods that inherit that partialness.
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

/**
 * Resolve the event range for a given rollup level + optional explicit period.
 * Returns null if there's nothing to compact (no matching events / children).
 */
export function resolveBlockRange(
  sdkSessionId: string,
  level: BlockLevel,
  period: string | undefined,
  sdkSessionsDir: string,
): ResolvedRange | null {
  return resolveBlockRangeIn(loadEvents(sdkSessionId, sdkSessionsDir), level, period);
}

/** `resolveBlockRange` over records already read, in file order: what another store builds from its own history. */
export function resolveBlockRangeIn(events: BlockScanEvent[], level: BlockLevel, period: string | undefined): ResolvedRange | null {
  if (events.length === 0) return null;
  const convIdxOf = (globalIdx: number): number | null => {
    // Map global index → conversation index (null if not a u/a event)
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

  // Find source events to compact for this level.
  const matches: number[] = []; // global indices
  for (let i = 0; i < events.length; i++) {
    if (matchesLevelPeriod(events[i], level, resolvedPeriod)) matches.push(i);
  }

  if (matches.length === 0) {
    return null;
  }

  // Daily rollup only: preserve a fresh tail of the most recent raw events.
  // The existing daily block (if any) and any earlier raw events still get
  // compacted — we just stop short of the last `tail` matches.
  //
  // The fresh tail only applies to *today*'s rollup (mid-day compacts shouldn't
  // wipe warm short-term texture). Past days are already cold — compact them
  // in full, regardless of event count. Without this distinction, any past day
  // with ≤ tail raw events can never be rolled up and stays forever in the
  // hot context as un-promoted raw events.
  let effectiveMatches = matches;
  if (level === "daily" && config.lcm.globalFreshTail) {
    // Global fresh tail: keep the newest N conversational turns warm across ALL
    // days (not just today), so a new day doesn't cold-start with summaries only.
    // The tail start is a session-global boundary; this day's raw is compacted
    // only up to (not into) that boundary. When the boundary later advances past
    // this day's leftovers, a rebuild rollup (triggered by findDuePromotions,
    // which uses the same boundary) absorbs them — that's the "GC" path.
    const tailStart = globalFreshTailStartIdx(events, dailyFreshTail());
    const rawOutsideTail = matches.filter(
      (idx) => !events[idx].isCompactSummary && idx < tailStart,
    );
    if (rawOutsideTail.length === 0) {
      // All of this day's raw is within the global warm tail → nothing to promote.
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
      // Nothing outside the fresh tail to compact (and no existing block to rebuild).
      if (!matches.some((idx) => events[idx].isCompactSummary)) {
        return null;
      }
      // Existing block exists but all raw is within fresh tail → compact just the block.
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

  // Describe what we're compacting for the CLI/skill output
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
      // last completed ISO week = 7 days ago
      const d = new Date(now.getTime() - 7 * 86400000);
      return isoWeekTag(d);
    }
    case "monthly": {
      // last completed month: mid-month (the 15th) of the previous month
      const d = new Date(now.getFullYear(), now.getMonth() - 1, 15);
      return localMonthTag(d);
    }
    case "yearly":
      return String(now.getFullYear() - 1);
  }
}

function matchesLevelPeriod(e: BlockScanEvent, level: BlockLevel, period: string): boolean {
  // Include events that either (a) already carry the target blockTag (rebuild),
  // or (b) are source material for this level's rollup.
  const targetTag = `${level} ${period}`;
  if (e.isCompactSummary && e.blockTag === targetTag) return true;

  switch (level) {
    case "daily": {
      // Raw user/assistant events on this local-tz day.
      if (e.type !== "user" && e.type !== "assistant") return false;
      if (e.isCompactSummary) return false; // don't absorb non-matching summaries
      if (!e.timestamp) return false;
      const d = new Date(e.timestamp);
      return localDateTag(d) === period;
    }
    case "weekly": {
      // daily blocks whose date falls in this ISO week.
      if (!e.isCompactSummary || !e.blockTag) return false;
      const m = DAILY_TAG_RE.exec(e.blockTag);
      if (!m) return false;
      const d = new Date(m[1] + "T12:00:00"); // noon local to avoid tz edge cases
      return isoWeekTag(d) === period;
    }
    case "monthly": {
      // weekly blocks whose ISO week has ≥4 days in this month.
      // Use the Thursday of the ISO week as representative (ISO spec).
      if (!e.isCompactSummary || !e.blockTag) return false;
      const m = WEEKLY_TAG_RE.exec(e.blockTag);
      if (!m) return false;
      return monthOfIsoWeek(Number(m[1]), Number(m[2])) === period;
    }
    case "yearly": {
      // monthly blocks for this year.
      if (!e.isCompactSummary || !e.blockTag) return false;
      const m = MONTHLY_TAG_RE.exec(e.blockTag);
      if (!m) return false;
      return m[1] === period;
    }
  }
}

/** Date of the Thursday (local) for a given ISO year + week. */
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
 * A rollup that is due — a completed calendar unit with un-promoted children
 * (`findDuePromotions`). The hourly RollupRunner (runner.ts) nudges the agent
 * with these.
 */
export interface DuePromotion {
  level: BlockLevel;
  period: string;
  childCount: number;
  /** True when this promotion rebuilds and replaces an existing tagged block. */
  replacesExistingBlock: boolean;
}

/**
 * The last answer per session file, and what it was computed from.
 *
 * WHY: the rollup runner asks this every hour for every active session, and
 * answering means reading and parsing the whole SDK JSONL synchronously on
 * the daemon's only thread — a file that grows with every tool result. Most
 * sessions did not change in that hour, so most of those parses produced the
 * answer they produced last time.
 *
 * WHAT THE ANSWER DEPENDS ON, and so what the signature holds: the file's
 * bytes (inode, size, and modification and change times, in ns — an append
 * or an atomic rewrite changes at least one, and ctime catches a same-length
 * in-place rewrite inside mtime's granularity or with mtime put back, as the
 * registry cache in web/data.ts does), today's local date (week, month and year derive from
 * it) and the `lcm` config (fresh-tail settings). Nothing else is read.
 *
 * Read-only callers only. `resolveBlockRange` is NOT cached: the compact path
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
  return duePromotionsIn(loadEvents(sdkSessionId, sdkSessionsDir));
}

/** `findDuePromotions` over records already read, in file order, uncached. */
export function duePromotionsIn(events: BlockScanEvent[]): DuePromotion[] {
  if (events.length === 0) return [];

  const now = new Date();
  const currentDay = localDateTag(now);
  const currentWeek = isoWeekTag(now);
  const currentMonth = localMonthTag(now);
  const currentYear = String(now.getFullYear());

  // Existing block tags already present
  const haveTags = new Set<string>();
  for (const e of events) {
    if (e.isCompactSummary && e.blockTag) haveTags.add(e.blockTag);
  }

  // Global fresh tail boundary (events.length when the flag is off → inert).
  const tailStart = config.lcm.globalFreshTail
    ? globalFreshTailStartIdx(events, dailyFreshTail())
    : events.length;

  // Parent periods that still contain raw events INSIDE the global warm suffix.
  // Child blocks in such periods are partial *by design* (their newest turns are
  // intentionally kept warm, not yet summarized), so they must NOT be promoted
  // upward — else the parent would summarize an incomplete child and never
  // re-run (haveTags) after the child later rebuilds to absorb the aged-out raw.
  //
  // Scope to in-suffix raw ONLY (not all raw): aged-out leftover raw must NOT
  // block weekly, or we'd deadlock — the daily path suppresses sub-floor
  // (<FLOOR_WITH_BLOCK) rebuilds, so a day with a block + 2 aged-out raw would
  // be neither daily-due nor weekly-eligible. Sub-floor aged-out residue is
  // tolerated (weekly promotes a near-complete block) exactly as in the
  // today-only path. Under flag-off, tailStart=length → this set is empty →
  // default behavior fully preserved.
  const warmPeriods = warmSuffixPeriods(events, tailStart);

  // Candidate periods: for each source block, derive its parent period.
  const weeklyChildrenByWeek = new Map<string, number>();
  const monthlyChildrenByMonth = new Map<string, number>();
  const yearlyChildrenByYear = new Map<string, number>();

  for (const e of events) {
    if (!e.isCompactSummary || !e.blockTag) continue;
    const tag = e.blockTag;

    let m = DAILY_TAG_RE.exec(tag);
    if (m) {
      const wk = isoWeekTag(new Date(m[1] + "T12:00:00"));
      // Skip the whole week while any raw in that week is still warm-by-design.
      if (warmPeriods.weeks.has(wk)) continue;
      if (wk !== currentWeek) {
        weeklyChildrenByWeek.set(wk, (weeklyChildrenByWeek.get(wk) ?? 0) + 1);
      }
      continue;
    }
    m = WEEKLY_TAG_RE.exec(tag);
    if (m) {
      const month = monthOfIsoWeek(Number(m[1]), Number(m[2]));
      // Skip the whole month while any raw in a child week is still warm.
      if (warmPeriods.months.has(month)) continue;
      if (month !== currentMonth) {
        monthlyChildrenByMonth.set(month, (monthlyChildrenByMonth.get(month) ?? 0) + 1);
      }
      continue;
    }
    m = MONTHLY_TAG_RE.exec(tag);
    if (m) {
      const year = m[1];
      // Skip the whole year while any raw in a child month is still warm.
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

  // Nudge for any past day that has raw (non-summary) user/assistant events
  // sitting in the chain. Two scenarios to catch:
  //   1. No `daily <day>` block exists yet — agent forgot to write one.
  //   2. `daily <day>` block exists BUT extra raw events leaked past it, e.g.
  //      fresh-tail leftovers from when that day was "today", or a partial
  //      early-day compact that never got re-run. Rebuild semantics absorb
  //      these cleanly when the agent re-runs `tomo lcm daily --date <day>`.
  // Small raw-tail floors avoid spamming nudges for one or two orphaned
  // metadata/attachment residuals.
  const FLOOR_WITH_BLOCK = 8;              // block exists — nudge only for meaningful leftover total
  const CONV_FLOOR_WITHOUT_BLOCK = 1;      // no block — any real conversational turn is due
  const MACHINERY_ONLY_FLOOR = 12;         // no block — large machinery-only days still get absorbed

  // With the global fresh tail on, raw events inside the warm-tail suffix are
  // intentionally kept un-promoted — they must NOT trigger a daily nudge (else
  // we'd re-nudge forever while they sit warm). Once the boundary advances past
  // them, they fall outside the suffix and DO get counted → the rollup rebuild
  // absorbs them. So the `i >= tailStart` check (tailStart computed above) is
  // both the no-nudge guard and the GC trigger.
  const rawDays = new Map<string, { total: number; conversational: number }>();
  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    if (e.type !== "user" && e.type !== "assistant") continue;
    if (e.isCompactSummary) continue;
    if (!e.timestamp) continue;
    if (i >= tailStart) continue; // inside the global warm tail → not due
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
    // A day that ALREADY has a block but still owns raw inside the warm suffix
    // is only partially eligible: a rollup now absorbs the aged-out slice and
    // leaves the warm slice behind, so the next tick — with the boundary a
    // little further along — finds a fresh slice and nudges again. That is a
    // re-nudge loop, and every lap makes the model rewrite the WHOLE day
    // (`tomo lcm daily --summary` overrides, it does not append). Observed
    // 2026-08-29: four nudges in one day for `daily 2026-08-28` (193 / 46 / 44
    // / 71 leftover events), four identical ~1.4k-token summaries.
    //
    // So: once a block exists, wait until the day's raw has aged out of the
    // suffix ENTIRELY. Then one sweep absorbs all of it, the day is left with
    // zero raw events, and it can never come due again (a past day's event set
    // is closed). Nudges per day are bounded at two — the first one that
    // creates the block (which still runs immediately, keeping the bulk of the
    // day out of the hot context) and the final sweep.
    //
    // Flag-off: warmPeriods is empty by construction → guard inert.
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

  // A week whose own daily children are still due cannot be rolled up yet.
  //
  // The weekly candidate list is built from daily BLOCKS, and a day can own a
  // block and still be due: the block covers part of the day and enough raw
  // has aged out behind it to clear FLOOR_WITH_BLOCK, so the day needs a
  // rebuild. Promote the week first and `resolveBlockRange("weekly")` consumes
  // that half-finished block; the day's leftover raw then re-creates
  // `daily D`, which can never be promoted again because `haveTags` now
  // contains `weekly W` — so the week's summary is permanently missing the
  // rest of that day, and every pass spends a model turn re-writing a daily
  // block that goes nowhere. Waiting costs one hourly check: the daily sorts
  // first (LEVEL_ORDER in runner.ts), and once it lands the week is due with a
  // complete child. This is the aged-out counterpart of the warm-suffix
  // `warmPeriods.weeks` gate above, which only covers raw kept warm by design.
  //
  // And it has to be TRANSITIVE, or it only moves the gap up a level. A week
  // withheld for a due daily usually has no block of its own yet, so it is not
  // even in `due` — nothing stopped `monthly M` from being promoted in the
  // same pass, consuming M's finished weeks and landing `monthly M` in
  // haveTags. The withheld week is then written and can never reach its month:
  // the same permanent gap, one level up. (Reproduced DUE, pre-fix:
  // ["monthly 2026-04", "daily 2026-04-08"].) So a parent waits while any
  // child of its is due OR withheld, all the way up: daily → weekly →
  // monthly → yearly. Each wait costs one hourly check, because the runner picks
  // the lowest due level first (LEVEL_ORDER) and the chain drains bottom-up.
  const weeksWithDueDaily = new Set(
    due.filter((d) => d.level === "daily")
      .map((d) => isoWeekTag(new Date(`${d.period}T12:00:00`))),
  );
  // Weeks that will not reach their month this pass — due ones and withheld
  // ones alike. `monthForIsoWeekTag` is the same week→month mapping the
  // candidate loop above uses, so a week is charged to exactly one month.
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
      default: return true; // daily — nothing below it to wait for
    }
  });

  // Oldest-first so the agent works chronologically
  promotable.sort((a, b) => a.period.localeCompare(b.period));
  return promotable;
}
