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
import { SummaryCallError, errorInPlaceOfSummary, type SummaryRetry } from "./summary-failure.js";
import { withoutHeaderForMerge } from "./summary-reader.js";

/**
 * Forced compaction, the disk half (rules in src/lcm/AGENTS.md; the daemon
 * half is `src/agent/force-compactor.ts`). A session at the edge of its window
 * cannot summarize itself, so: prune; then summarize the oldest raw stretch
 * with a clean model call and publish it through `compactSessionChecked`,
 * tagged `daily <day>` so a later rollup rebuilds it in place. A summary that
 * cannot be had now ends the rounds and leaves the stretch as it is; one that
 * never can (summary-failure.ts) archives it behind a placeholder; a refused
 * rewrite stops. Last, cap stale usage (`stale-usage.ts`).
 *
 * The estimate is the active chain's content plus an `overhead` for what the
 * file lacks: measured once from a real reading (at most half the window),
 * else 20% of the window, at most 40K. It counts four characters a token, far
 * too few for ids, paths and hashes, so a refusal that a run with current usage
 * readings did not cure (`provenOver`) overrules it: the conversation is then
 * at least the whole window, and the content's estimate is scaled up to that.
 * A ratio, not a larger overhead: what is missing sits in the content and
 * leaves with it.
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
  /** Refused for size although a forced compaction had capped the stale readings: the conversation really fills the window. */
  provenOver?: boolean;
  /** Runs before this one stopped on a summary failure of unclear cause: archive one such stretch, so that it cannot block the session for good. */
  archiveUnclear?: boolean;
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
  /** The usage pass ran to its end: no reading above the estimate is left for the CLI to refuse on. */
  usageCurrent: boolean;
  /** The rounds ended because no summary could be had now; the stretch was left as it is. */
  summaryUnavailable?: { reason: string; resetsAt?: number; unclear: boolean };
  /** The estimate ended at or under the safe line. */
  reachedSafe: boolean;
  /** No rewrite refused, no summary owed and stale usage capped; false is a failure the owner must hear of. */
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
 * `parentUuid` walked back from the newest conversation record, cut at the
 * newest SDK compact boundary, oldest first: what the CLI loads, and the one
 * coordinate system for everything here. Abandoned branches take no part.
 */
function activeChain(events: readonly Ev[]): Ev[] {
  return resolveActiveChain(events).chain;
}

/** `complete`: the walk ended at a root or boundary; a missing parent or cycle means the SDK may load something else. */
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
 * Contiguous raw chain records of one local day, opening a turn, stopping
 * before the fresh tail, any summary block, or `maxInputTokens` (at least one
 * record). The end moves so the kept side never starts with an orphaned tool
 * result or mid-message; a run that cannot be cut safely is skipped.
 * Abandoned-branch records inside the span are archived with it; a span
 * holding a chain record outside the run is never returned.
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
  // Every chain record in the file span must be the run's, in order.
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

  // The rewrite absorbs every block with the given tag and the span between,
  // so the day's tag is used only when every same-tag block is on the chain
  // directly in front of the run (its text then merged into the input).
  // Otherwise the block is untagged and nothing outside the range is absorbed.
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


/** The stretch's summary, or why there is none: a failed call, or an answer that cannot stand in for the stretch. */
async function summaryOf(o: ForceCompactOptions, stretch: StretchForSummary): Promise<{ text: string } | { why: string; retry: SummaryRetry; resetsAt?: number }> {
  try {
    const summary = await o.summarize(stretch);
    const error = errorInPlaceOfSummary(summary);
    if (error) throw error;
    const why = summaryRejection(summary);
    return why ? { why, retry: "never" } : { text: summary.trim() };
  } catch (err) {
    const known = err instanceof SummaryCallError ? err : undefined;
    return { why: errorMessage(err), retry: known?.retry ?? "unclear", ...(known?.resetsAt !== undefined ? { resetsAt: known.resetsAt } : {}) };
  }
}

/** Fixed part plus content: `overhead + scale * content`. */
interface SizeModel { overhead: number; scale: number }

function sizeModel(o: Pick<ForceCompactOptions, "contextUsed" | "contextMax" | "provenOver">, content: number): SizeModel {
  const window = o.contextMax;
  const read = o.contextUsed ?? 0;
  const fixed = Math.min(40_000, Math.floor(window * 0.2));
  if (o.provenOver) {
    const size = Math.max(read, window);
    return { overhead: fixed, scale: content > 0 ? Math.max(1, (size - fixed) / content) : 1 };
  }
  return { overhead: read > 0 ? Math.min(Math.max(0, read - content), Math.floor(window * 0.5)) : fixed, scale: 1 };
}

/** Why a run that changed nothing found nothing to do. */
function nothingDoneReason(after: number, safeTokens: number, window: number, freshTail: number): string {
  const share = (n: number) => `${Math.round((n / window) * 100)}%`;
  return after <= safeTokens
    ? `nothing done: nothing was pruned, and the estimate (${after} of ${window} tokens, ${share(after)}) is already under the ${share(safeTokens)} line, so nothing was summarized`
    : `nothing done: nothing was pruned, and no stretch older than the last ${Math.min(freshTail, FORCE_COMPACT_MIN_TAIL)} messages can be summarized (estimate ${after} of ${window} tokens, ${share(after)})`;
}

export async function forceCompactSession(o: ForceCompactOptions): Promise<ForceCompactReport> {
  const window = o.contextMax;
  if (!existsSync(getSdkSessionPath(o.sdkSessionId, o.sdkSessionsDir))) {
    return {
      beforeTokens: o.contextUsed ?? 0, afterTokens: o.contextUsed ?? 0, contextMax: window, pruned: null,
      summarized: [], archived: [], usageCapped: 0, usageCurrent: false, reachedSafe: false, ok: false, errors: ["session file not found"],
    };
  }
  // Fail closed on a broken chain: the estimate, the selection and the usage
  // ceilings would all be computed on a partial conversation, and a too-low
  // estimate would cap a stale reading under what the CLI really loads.
  if (!resolveActiveChain(loadSdkEvents<Ev>(o.sdkSessionId, o.sdkSessionsDir)).complete) {
    log.warn({ sessionId: o.sdkSessionId }, "Forced compaction refused: the active chain does not resolve (missing parent or cycle)");
    return {
      beforeTokens: o.contextUsed ?? 0, afterTokens: o.contextUsed ?? 0, contextMax: window, pruned: null,
      summarized: [], archived: [], usageCapped: 0, usageCurrent: false, reachedSafe: false, ok: false,
      errors: ["active chain broken (a missing parent or a cycle): not compacted"],
    };
  }
  const safeTokens = Math.floor(window * (o.safePct ?? FORCE_COMPACT_SAFE_PCT) / 100);
  // The active chain only (from the last SDK compact boundary on): abandoned branches are not the conversation.
  const fileEstimate = () => computeContextStatsFromEvents(activeChain(loadSdkEvents<Ev>(o.sdkSessionId, o.sdkSessionsDir))).totalTokens;
  const est0 = fileEstimate();
  const { overhead, scale } = sizeModel(o, est0);
  const sizeOf = (content: number) => Math.floor(overhead + scale * content);
  const estimate = () => sizeOf(fileEstimate());
  const report: ForceCompactReport = {
    beforeTokens: o.contextUsed && o.contextUsed > 0 ? o.contextUsed : sizeOf(est0),
    afterTokens: 0,
    contextMax: window,
    pruned: null,
    summarized: [],
    archived: [],
    usageCapped: 0,
    usageCurrent: false,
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
  let archiveUnclear = o.archiveUnclear === true;
  for (let round = 0; round < (o.maxRounds ?? FORCE_COMPACT_MAX_ROUNDS) && !stopped && !aborted() && estimate() > safeTokens; round++) {
    const events = loadSdkEvents<Ev>(o.sdkSessionId, o.sdkSessionsDir);
    // Counted with the same estimate as the content, so an estimate known to be low lowers it.
    const maxInputTokens = Math.floor((o.maxInputTokens ?? FORCE_COMPACT_MAX_INPUT_TOKENS) / scale);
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

    const summary = await summaryOf(o, stretch);
    if ("why" in summary) report.errors.push(`summary ${stretch.from}–${stretch.to}: ${summary.why}`);
    if (aborted()) break;
    if ("why" in summary && summary.retry !== "never") {
      const unclear = summary.retry === "unclear";
      if (!unclear || !archiveUnclear) {
        report.summaryUnavailable = { reason: summary.why, unclear, ...(summary.resetsAt !== undefined ? { resetsAt: summary.resetsAt } : {}) };
        report.errors.push("summary temporarily unavailable: stopped, the stretch left as it is");
        break;
      }
      archiveUnclear = false;
    }
    if ("text" in summary) {
      const text = `(Forced compaction: written by a separate summary model from the original messages, ${stretch.from} → ${stretch.to}.)\n\n${summary.text}`;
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

  // Capped at the honest estimate, never below; not at all after a refused
  // rewrite or shutdown, which would hide a session still too big.
  const after = estimate();
  report.afterTokens = after;
  report.reachedSafe = after <= safeTokens;
  if (!stopped && !aborted()) {
    const capped = capStaleUsageInFile({
      sdkSessionId: o.sdkSessionId, sdkSessionsDir: o.sdkSessionsDir, overhead, scale,
      // The scaled size is a deduction. Short of the safe line, it must not make
      // the CLI refuse locally: the API has to judge what is left.
      ...(o.provenOver ? { max: safeTokens } : {}),
    });
    if (capped.success) {
      report.usageCapped = capped.capped;
      report.usageCurrent = true;
      // A run that changed nothing did not recover anything.
      const changed = !!report.pruned || report.summarized.length > 0 || report.archived.length > 0 || capped.capped > 0;
      report.ok = changed && !report.summaryUnavailable;
      if (!changed && !report.summaryUnavailable) report.errors.push(nothingDoneReason(after, safeTokens, window, o.freshTail));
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
    provenOver: !!o.provenOver,
    estimateScale: Math.round(scale * 100) / 100,
    pruned: report.pruned,
    summarized: report.summarized.length,
    archived: report.archived.length,
    usageCapped: report.usageCapped,
    summaryUnavailable: report.summaryUnavailable,
    errors: report.errors,
  }, "Forced compaction finished");
  return report;
}
