import { existsSync } from "node:fs";
import { getSdkSessionPath } from "../sessions/index.js";
import { compactionArchivePath } from "../sessions/transcript-names.js";
import { log } from "../logger.js";
import { errorMessage } from "../error-text.js";
import { textOfContent, type TranscriptEvent } from "../sessions/transcript-event.js";
import { compactSessionChecked, type ChainCheckOptions } from "./chain-check.js";
import { checkAndClearCompactTrigger } from "./compact.js";
import { globalFreshTailStartIdx, loadSdkEvents, localDateTag } from "./blocks.js";
import { pruneTools } from "./prune-tools.js";
import { computeContextStatsFromEvents, estimateTokens } from "./stats.js";
import { capStaleUsageInFile } from "./stale-usage.js";
import { summaryStamp, toolCallText, toolResultText } from "./summary-input.js";
import { withoutHeaderForMerge } from "./summary-reader.js";

/**
 * Forced compaction, the disk half (the daemon half, which stops the session
 * and its background work first, is `src/agent/force-compactor.ts`).
 *
 * The normal path asks the session's own model to roll its history up. That
 * fails exactly when it matters: a session at the edge of its window has no
 * room left to write a summary, and one past it cannot run a turn at all
 * ("Prompt is too long"). Here the harness does it without the session:
 *
 *   1. prune-tools — purely mechanical; stop if the estimate is now under the
 *      safe line.
 *   2. Summarize the oldest raw stretch (one local day, or a prefix of it when
 *      that day alone is over `maxInputTokens`) with a separate, clean model
 *      call fed only that stretch's original text, and publish it through the
 *      same checked rewrite as `tomo lcm daily` (`compactSessionChecked`: the
 *      SDK's own loader must see an intact chain, or nothing is written). The
 *      block is tagged `daily <day>`, so a later rollup of that day rebuilds it
 *      in place like any other daily block. Repeat while over the safe line.
 *   3. When the summary call or its validation fails: archive the stretch
 *      instead, through the same checked rewrite with a one-line placeholder. The
 *      raw events go to the session's archive file like any compacted range
 *      and stay searchable (`tomo lcm search`). When even that rewrite is
 *      refused, stop: fail closed, the file stays as it is.
 *   4. Cap stale usage readings (`stale-usage.ts`), so the CLI's local window
 *      check reads the rewritten session and not the last pre-compaction
 *      reply's usage.
 *
 * Estimates: the content of the active chain
 * (`computeContextStatsFromEvents(activeChain(…))`) plus an `overhead` for
 * what the file does not hold (system prompt, tools). With a real reading
 * (`contextUsed`) the overhead is what that reading had on top of the content,
 * measured once (at most half the window); without one it is a fixed guess
 * (20% of the window, at most 40K). Either way it is carried over unchanged.
 */

/** Estimated usage a forced compaction aims to get under, % of the window. */
export const FORCE_COMPACT_SAFE_PCT = 70;
/** Most original text one summary call is fed. */
export const FORCE_COMPACT_MAX_INPUT_TOKENS = 150_000;
/** Summary rounds per forced compaction. */
export const FORCE_COMPACT_MAX_ROUNDS = 8;
/** Fresh tail kept when the configured one leaves nothing older to compact. */
export const FORCE_COMPACT_MIN_TAIL = 4;
/** A summary longer than this (estimated tokens) is refused and the stretch archived instead. */
const FORCE_SUMMARY_MAX_TOKENS = 8_000;

interface Ev extends TranscriptEvent {
  type: string;
  uuid?: string;
  timestamp?: string;
  isCompactSummary?: boolean;
  blockTag?: string;
  subtype?: string;
  message?: { role?: string; content?: unknown; id?: string; model?: string };
  [k: string]: unknown;
}

/** What the summary call is given. */
export interface StretchForSummary {
  /** Local "YYYY-MM-DD HH:MM" of the first and last event. */
  from: string;
  to: string;
  events: number;
  /** "whole day 2026-11-24" or "part of 2026-11-24". */
  label: string;
  /** The stretch's original text, rendered. */
  text: string;
}

interface Stretch extends StretchForSummary {
  /** Undefined: written untagged (a same-day block elsewhere would be absorbed by the day's tag). */
  blockTag?: string;
  /** The run's first and last record: the rewrite range, by uuid. */
  firstUuid: string;
  lastUuid: string;
  /** The text of an existing block with the same tag, absorbed by the rewrite. */
  existingBlock?: string;
}

export interface ForceCompactOptions {
  /** Shutdown: no rewrite starts once this is aborted (the summary call is cut short too). */
  signal?: AbortSignal;
  sdkSessionId: string;
  sdkSessionsDir: string;
  /** Tomo's sessions dir: the archive (`_archive_<id>.jsonl`) lives there. */
  sessionsDir: string;
  /** The workspace the SDK resolves the session under (chain check). */
  workspaceDir: string;
  /** Last real context reading (tokens), if any: calibrates the estimate. */
  contextUsed?: number;
  /** The window (tokens). */
  contextMax: number;
  freshTail: number;
  summarize: (stretch: StretchForSummary) => Promise<string>;
  safePct?: number;
  maxInputTokens?: number;
  maxRounds?: number;
  /** @internal test seam for the chain check's loader. */
  loadChain?: ChainCheckOptions["loadChain"];
}

interface ForceCompactStep {
  from: string;
  to: string;
  events: number;
  blockTag?: string;
}

export interface ForceCompactReport {
  /** Estimated tokens before / after (the "before" is the real reading when there was one). */
  beforeTokens: number;
  afterTokens: number;
  contextMax: number;
  pruned: { entries: number; chars: number } | null;
  summarized: ForceCompactStep[];
  archived: ForceCompactStep[];
  usageCapped: number;
  /** The estimate ended at or under the safe line. */
  reachedSafe: boolean;
  /**
   * The run left the session usable: no rewrite was refused and the stale
   * usage readings were capped. False means a failure the owner must hear of,
   * whatever else was done.
   */
  ok: boolean;
  /** Anything that failed along the way (a refused rewrite stops the run). */
  errors: string[];
}

/** One event as the summary call reads it. Exported for tests. */
export function renderEventForSummary(e: Ev): string {
  const stamp = `[${summaryStamp(e.timestamp)}]`;
  const content = e.message?.content;
  if (e.isCompactSummary) return `${stamp} [earlier summary]\n${textOfContent(content, "\n")}`;
  const parts: string[] = [];
  if (typeof content === "string") parts.push(content);
  else if (Array.isArray(content)) {
    for (const block of content as Array<Record<string, unknown>>) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
      else if (block.type === "tool_use") {
        parts.push(toolCallText(block.name, block.input));
      } else if (block.type === "tool_result") {
        const c = block.content;
        const text = typeof c === "string" ? c : Array.isArray(c) ? textOfContent(c, "\n") : "";
        parts.push(toolResultText(text, !!block.is_error));
      } else if (block.type === "image") parts.push("[image]");
      else if (block.type === "document") parts.push("[document]");
    }
  }
  const body = parts.join("\n").trim();
  return body ? `${stamp} ${e.type}: ${body}` : "";
}

function isToolResultTurn(e: Ev | undefined): boolean {
  return !!e && e.type === "user" && Array.isArray(e.message?.content)
    && (e.message!.content as Array<{ type?: string }>).some((b) => b?.type === "tool_result");
}

/**
 * The active chain: parentUuid walked back from the newest conversation
 * record (not a sidechain one), cut at the newest SDK compact boundary on it,
 * returned oldest first. This is the conversation the CLI loads, and the one
 * coordinate system a forced compaction works in: selection, the summary
 * input, the estimate and the rewrite range (by uuid) all come from it.
 * Records off it (an abandoned branch after a rewind or an edit) take part in
 * none of that. Exported for tests.
 */
function activeChain(events: readonly Ev[]): Ev[] {
  return resolveActiveChain(events).chain;
}

/**
 * The same, and whether the walk ended where a chain may end: at a root
 * (no parentUuid) or an SDK compact boundary. A missing parent or a cycle
 * means the parent walk does not tell what the SDK will load (it may stitch
 * by timestamp), and nothing computed on a partial chain can be trusted.
 */
function resolveActiveChain(events: readonly Ev[]): { chain: Ev[]; complete: boolean } {
  const byUuid = new Map<string, Ev>();
  for (const e of events) if (e.uuid) byUuid.set(e.uuid, e);
  let leaf: Ev | undefined;
  for (const e of events) {
    if ((e.type === "user" || e.type === "assistant") && e.uuid && e.isSidechain !== true) leaf = e;
  }
  const chain: Ev[] = [];
  const seen = new Set<string>();
  let complete = true;
  for (let e = leaf; e;) {
    if (!e.uuid || seen.has(e.uuid)) { complete = !e.uuid; break; }
    seen.add(e.uuid);
    if (e.type === "system" && e.subtype === "compact_boundary") break;
    chain.push(e);
    if (!e.parentUuid) break;
    const parent = byUuid.get(e.parentUuid as string);
    if (!parent) { complete = false; break; }
    e = parent;
  }
  return { chain: chain.reverse(), complete };
}

const isConvRecord = (e: Ev) => e.type === "user" || e.type === "assistant";

/**
 * The oldest raw stretch of the active chain to compact, or null. Exported for tests.
 *
 * A run is contiguous raw (non-summary) conversation records of the chain:
 * it starts at the oldest record that opens a turn (never a tool result,
 * never the second record of one split assistant message), covers that one
 * local day, and stops before the fresh tail, before any summary block, and
 * before the rendered text passes `maxInputTokens` (at least one record is
 * always taken). Its end is moved so the kept side does not begin with a
 * tool result whose call was removed, or in the middle of one assistant
 * message: back first, forward if backing off empties it. A run that cannot
 * be cut safely is skipped for the next one.
 *
 * The rewrite removes the file span from the run's first record to its last.
 * Records of an abandoned branch that sit inside that span go to the archive
 * with it (they are not summarized: not the conversation); a run whose span
 * holds a chain record outside the run is never returned.
 */
export function selectOldestStretch(events: Ev[], opts: { freshTail: number; maxInputTokens: number }): Stretch | null {
  const chain = activeChain(events);
  const tailStart = globalFreshTailStartIdx(chain as never, opts.freshTail);
  const filePos = new Map<Ev, number>();
  events.forEach((e, i) => filePos.set(e, i));
  for (let from = 0; from < tailStart;) {
    const r = selectRunFrom(events, chain, filePos, from, tailStart, opts.maxInputTokens);
    if (r === null) return null;
    if ("skipTo" in r) { from = r.skipTo; continue; }
    return r;
  }
  return null;
}

/** A chain record and its position on the chain. */
interface ChainRec { i: number; e: Ev }

function selectRunFrom(
  events: Ev[], chain: Ev[], filePos: ReadonlyMap<Ev, number>, from: number, tailStart: number, maxInputTokens: number,
): Stretch | { skipTo: number } | null {
  const isRaw = (e: Ev) => isConvRecord(e) && !e.isCompactSummary;
  // The nearest raw record before / after a chain position.
  const rawBefore = (before: number): Ev | undefined => {
    for (let i = before - 1; i >= 0; i--) {
      const e = chain[i];
      if (e !== undefined && isRaw(e)) return e;
    }
    return undefined;
  };
  const nextRaw = (after: number): Ev | undefined => {
    for (let i = after + 1; i < chain.length; i++) {
      const e = chain[i];
      if (e !== undefined && isRaw(e)) return e;
    }
    return undefined;
  };

  let start: ChainRec | undefined;
  for (const [k, e] of chain.slice(from, tailStart).entries()) {
    if (!isRaw(e) || isToolResultTurn(e)) continue;
    // A block between the two records of one split assistant message does not
    // make the second one a turn start.
    const prev = rawBefore(from + k);
    if (e.type === "assistant" && prev?.type === "assistant" && !!e.message?.id && prev.message?.id === e.message.id) continue;
    start = { i: from + k, e };
    break;
  }
  if (start === undefined) return null;
  const day = start.e.timestamp ? localDateTag(new Date(start.e.timestamp)) : undefined;
  if (!day) return null;
  const blockTag = `daily ${day}`;

  const included: ChainRec[] = [];
  let tokens = 0;
  let wholeDay = true;
  for (const [k, e] of chain.slice(start.i, tailStart).entries()) {
    if (!isConvRecord(e)) continue;
    if (e.isCompactSummary) { wholeDay = false; break; } // a run of raw records only: stop at any block
    if (e.timestamp && localDateTag(new Date(e.timestamp)) !== day) break;
    const t = estimateTokens(renderEventForSummary(e));
    if (included.length > 0 && tokens + t > maxInputTokens) { wholeDay = false; break; }
    included.push({ i: start.i + k, e });
    tokens += t;
  }
  const lastIncluded = included.at(-1);
  if (lastIncluded === undefined) return null;
  if (lastIncluded.i < tailStart - 1) {
    // Did the day end, or did something cut it short? A later record of the same day still ahead means a partial day.
    const next = nextRaw(lastIncluded.i);
    if (next?.timestamp && localDateTag(new Date(next.timestamp)) === day) wholeDay = false;
  } else if (tailStart < chain.length) {
    wholeDay = false;
  }

  // A summary block in between does not pair anything, so a tool result
  // behind it is still orphaned by removing its call.
  const badCut = (end: ChainRec): boolean => {
    const next = nextRaw(end.i);
    if (isToolResultTurn(next)) return true;
    const id = end.e.message?.id;
    return !!next && next.type === "assistant" && !!id && next.message?.id === id;
  };
  let chosen = [...included];
  for (let end = chosen.at(-1); end !== undefined && badCut(end); end = chosen.at(-1)) chosen.pop();
  if (chosen.length === 0) {
    // Back-off emptied it: extend forward over the tool round instead (the
    // input cap is soft; tool results are clipped when rendered anyway).
    chosen = [...included];
    let end = lastIncluded;
    for (let guard = 0; badCut(end) && guard < 10_000; guard++) {
      let next: ChainRec | undefined;
      for (let i = end.i + 1; i < tailStart && next === undefined; i++) {
        const e = chain[i];
        if (e !== undefined && isConvRecord(e)) next = { i, e };
      }
      if (next === undefined) return null;
      if (next.e.isCompactSummary) return { skipTo: next.i + 1 };
      chosen.push(next);
      end = next;
    }
    if (badCut(end)) return { skipTo: end.i + 1 };
    wholeDay = false;
  } else if (chosen.length < included.length) {
    wholeDay = false;
  }

  const first = chosen[0];
  const last = chosen.at(-1);
  if (first === undefined || last === undefined) return null;
  const skip = { skipTo: last.i + 1 };
  // The rewrite removes the file span firstPos..lastPos. Every chain record
  // in it must be one of the run's, in the run's order (chain order follows
  // file order in every file the CLI or the rewriter writes; this is the
  // check that it does).
  let firstPos: number | undefined;
  let lastPos = -1;
  for (const c of chosen) {
    const pos = filePos.get(c.e);
    if (pos === undefined || pos < lastPos) return skip;
    firstPos ??= pos;
    lastPos = pos;
  }
  if (firstPos === undefined) return null;
  const chosenSet = new Set(chosen.map((c) => c.e));
  const onChain = new Set(chain);
  for (const e of events.slice(firstPos, lastPos + 1)) {
    if (onChain.has(e) && isConvRecord(e) && !chosenSet.has(e)) return skip;
  }

  // No extension, ever: the range is exactly the raw run the summary call
  // reads. But the rewrite absorbs every block in the file carrying the tag it
  // is given (and the whole file span between it and the range). So the
  // day's tag is used only when every same-tag block is on the chain and sits
  // directly in front of the run in the file, with no conversation record but
  // other such blocks in between; then its text is merged into the input.
  // Anywhere else (one on an abandoned branch included) the block is written
  // untagged, and nothing outside the range can be absorbed.
  const isSameDayBlock = (e: Ev) => !!e.isCompactSummary && e.blockTag === blockTag;
  const sameDay = [...events.entries()].filter(([, e]) => isSameDayBlock(e));
  const adjacent = sameDay.every(([b, block]) =>
    b <= firstPos && onChain.has(block)
    && events.slice(b + 1, firstPos).every((e) => !isConvRecord(e) || isSameDayBlock(e)));
  const tag = adjacent ? blockTag : undefined;
  const existingBlock = (tag ? sameDay : [])
    .map(([, block]) => withoutHeaderForMerge(textOfContent(block.message?.content, "\n")).trim())
    .filter(Boolean).join("\n\n") || undefined;
  const lines = chosen.map((c) => renderEventForSummary(c.e)).filter(Boolean);
  if (existingBlock) lines.unshift(`[earlier summary of ${day}, to be merged into the new block]\n${existingBlock}`);
  const firstUuid = first.e.uuid;
  const lastUuid = last.e.uuid;
  if (firstUuid === undefined || lastUuid === undefined) return null;
  return {
    blockTag: tag,
    firstUuid,
    lastUuid,
    from: summaryStamp(first.e.timestamp),
    to: summaryStamp(last.e.timestamp),
    events: chosen.length,
    label: wholeDay ? `whole day ${day}` : `part of ${day}`,
    text: lines.join("\n\n"),
    ...(existingBlock ? { existingBlock } : {}),
  };
}

/** Why a summary is refused (then the stretch is archived instead), or null. Exported for tests. */
export function summaryRejection(summary: string | null | undefined): string | null {
  const s = (summary ?? "").trim();
  if (s.length < 40) return "summary empty or too short";
  if (/^(API Error|Prompt is too long|Error:)/i.test(s)) return "summary call returned an error text";
  if (estimateTokens(s) > FORCE_SUMMARY_MAX_TOKENS) return `summary over ${FORCE_SUMMARY_MAX_TOKENS} tokens`;
  return null;
}

export function forceArchivePlaceholder(stretch: Pick<Stretch, "events" | "from" | "to" | "existingBlock">): string {
  const line = `[force-archived ${stretch.events} events from ${stretch.from} to ${stretch.to}; use \`tomo lcm search\` to recall]`;
  return stretch.existingBlock ? `${line}\n\nEarlier summary of this day, kept as it was:\n${stretch.existingBlock}` : line;
}


export async function forceCompactSession(o: ForceCompactOptions): Promise<ForceCompactReport> {
  const window = o.contextMax;
  if (!existsSync(getSdkSessionPath(o.sdkSessionId, o.sdkSessionsDir))) {
    return {
      beforeTokens: o.contextUsed ?? 0, afterTokens: o.contextUsed ?? 0, contextMax: window, pruned: null,
      summarized: [], archived: [], usageCapped: 0, reachedSafe: false, ok: false, errors: ["session file not found"],
    };
  }
  // Fail closed on a broken chain: the estimate, the selection and the usage
  // ceilings would all be computed on a partial conversation, and a too-low
  // estimate would cap a stale reading under what the CLI really loads.
  if (!resolveActiveChain(loadSdkEvents<Ev>(o.sdkSessionId, o.sdkSessionsDir)).complete) {
    log.warn({ sessionId: o.sdkSessionId }, "Forced compaction refused: the active chain does not resolve (missing parent or cycle)");
    return {
      beforeTokens: o.contextUsed ?? 0, afterTokens: o.contextUsed ?? 0, contextMax: window, pruned: null,
      summarized: [], archived: [], usageCapped: 0, reachedSafe: false, ok: false,
      errors: ["active chain broken (a missing parent or a cycle): not compacted"],
    };
  }
  const safeTokens = Math.floor(window * (o.safePct ?? FORCE_COMPACT_SAFE_PCT) / 100);
  // The active chain only (from the last SDK compact boundary on): abandoned branches are not the conversation.
  const fileEstimate = () => computeContextStatsFromEvents(activeChain(loadSdkEvents<Ev>(o.sdkSessionId, o.sdkSessionsDir))).totalTokens;
  const est0 = fileEstimate();
  const overhead = o.contextUsed && o.contextUsed > 0
    ? Math.min(Math.max(0, o.contextUsed - est0), Math.floor(window * 0.5))
    : Math.min(40_000, Math.floor(window * 0.2));
  const estimate = () => overhead + fileEstimate();
  const report: ForceCompactReport = {
    beforeTokens: o.contextUsed && o.contextUsed > 0 ? o.contextUsed : overhead + est0,
    afterTokens: 0,
    contextMax: window,
    pruned: null,
    summarized: [],
    archived: [],
    usageCapped: 0,
    reachedSafe: false,
    ok: false,
    errors: [],
  };
  const archivePath = compactionArchivePath(o.sessionsDir, o.sdkSessionId);
  const chainOpts: ChainCheckOptions = {
    workspaceDir: o.workspaceDir,
    ...(o.signal ? { signal: o.signal } : {}),
    ...(o.loadChain ? { loadChain: o.loadChain } : {}),
  };

  const aborted = () => {
    if (!o.signal?.aborted) return false;
    if (!report.errors.includes("aborted (shutdown)")) report.errors.push("aborted (shutdown)");
    return true;
  };

  // 1. Prune: mechanical, no model.
  if (!aborted()) try {
    const pr = pruneTools({ sdkSessionId: o.sdkSessionId, sdkSessionsDir: o.sdkSessionsDir, archivePath });
    if (pr.success) {
      if (pr.pruned.length > 0) report.pruned = { entries: pr.pruned.length, chars: pr.totalCharsRemoved };
    } else report.errors.push(`prune: ${pr.error ?? "failed"}`);
  } catch (err) {
    report.errors.push(`prune: ${errorMessage(err)}`);
  }

  // 2. / 3. Summarize (or archive) the oldest stretch until under the safe line.
  let stopped = false;
  for (let round = 0; round < (o.maxRounds ?? FORCE_COMPACT_MAX_ROUNDS) && !stopped && !aborted() && estimate() > safeTokens; round++) {
    const events = loadSdkEvents<Ev>(o.sdkSessionId, o.sdkSessionsDir);
    const maxInputTokens = o.maxInputTokens ?? FORCE_COMPACT_MAX_INPUT_TOKENS;
    const stretch = selectOldestStretch(events, { freshTail: o.freshTail, maxInputTokens })
      ?? (o.freshTail > FORCE_COMPACT_MIN_TAIL ? selectOldestStretch(events, { freshTail: FORCE_COMPACT_MIN_TAIL, maxInputTokens }) : null);
    if (!stretch) break;
    const step: ForceCompactStep = { from: stretch.from, to: stretch.to, events: stretch.events, blockTag: stretch.blockTag };
    const range = {
      sdkSessionId: o.sdkSessionId,
      sdkSessionsDir: o.sdkSessionsDir,
      // By uuid: the stretch was chosen on the active chain, and positions
      // among all records (abandoned branches included) would not match.
      fromIdx: -1,
      toIdx: -1,
      fromUuid: stretch.firstUuid,
      toUuid: stretch.lastUuid,
      transcriptPath: archivePath,
      blockTag: stretch.blockTag,
      dropUnparseable: false,
    };

    let summary: string | null = null;
    try {
      summary = await o.summarize(stretch);
    } catch (err) {
      report.errors.push(`summary ${stretch.from}–${stretch.to}: ${errorMessage(err)}`);
    }
    const rejection = summary === null ? "summary call failed" : summaryRejection(summary);
    if (summary !== null && rejection) report.errors.push(`summary ${stretch.from}–${stretch.to}: ${rejection}`);
    if (aborted()) break;
    if (!rejection) {
      const text = `(Forced compaction: written by a separate summary model from the original messages, ${stretch.from} → ${stretch.to}.)\n\n${summary!.trim()}`;
      const res = await compactSessionChecked({ ...range, summary: text }, chainOpts);
      if (res.success) {
        report.summarized.push(step);
        continue;
      }
      report.errors.push(`summary rewrite ${stretch.from}–${stretch.to}: ${res.error ?? "failed"}`);
    }
    // 3. Fallback: archive the stretch with a one-line placeholder.
    if (aborted()) break;
    const res = await compactSessionChecked({ ...range, summary: forceArchivePlaceholder(stretch) }, chainOpts);
    if (res.success) {
      report.archived.push(step);
    } else {
      report.errors.push(`archive rewrite ${stretch.from}–${stretch.to}: ${res.error ?? "failed"}`);
      stopped = true; // fail closed: the same rewrite would be refused again
    }
  }

  // 4. Stale usage: the CLI must not read the pre-compaction reply's usage.
  // Capped at the honest estimate of what is left (never below it), and not
  // at all after a refused rewrite or a shutdown: that would only hide a
  // session that is still too big from the CLI's check.
  const after = estimate();
  report.afterTokens = after;
  report.reachedSafe = after <= safeTokens;
  if (!stopped && !aborted()) {
    const capped = capStaleUsageInFile({ sdkSessionId: o.sdkSessionId, sdkSessionsDir: o.sdkSessionsDir, overhead });
    if (capped.success) {
      report.usageCapped = capped.capped;
      // A run that changed nothing did not recover anything.
      report.ok = !!report.pruned || report.summarized.length > 0 || report.archived.length > 0 || capped.capped > 0;
      if (!report.ok) report.errors.push("nothing could be compacted");
    } else report.errors.push(`usage cap: ${capped.error ?? "failed"}`);
  }

  // The live session is already closed and resumes from disk: a trigger left
  // by the rewrites above would only close the NEXT session after its first turn.
  try {
    checkAndClearCompactTrigger(o.sdkSessionId, o.sdkSessionsDir);
  } catch (err) {
    report.errors.push(`trigger: ${errorMessage(err)}`);
  }
  log.info({
    sessionId: o.sdkSessionId,
    beforeTokens: report.beforeTokens,
    afterTokens: report.afterTokens,
    pruned: report.pruned,
    summarized: report.summarized.length,
    archived: report.archived.length,
    usageCapped: report.usageCapped,
    errors: report.errors,
  }, "Forced compaction finished");
  return report;
}
