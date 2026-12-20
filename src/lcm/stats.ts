import { existsSync } from "node:fs";
import { getSdkSessionPath } from "../sessions/index.js";
import { readJsonlFileSync } from "../jsonl.js";
import type { TranscriptEvent } from "../sessions/transcript-event.js";

export interface ResolvedTimeRange {
  fromIdx: number;
  toIdx: number;
  firstUuid?: string;
  lastUuid?: string;
}

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303F\uFF00-\uFFEF]/u;
const CJK_TOKEN_WEIGHT = 0.76;

/**
 * Estimate tokens for mixed-script text. Latin/ASCII is roughly 4 chars/token;
 * CJK (Han/Hiragana/Katakana/Hangul plus CJK punctuation/fullwidth forms) is
 * roughly 1 token per 1.3 chars. chars/4 alone underestimates Chinese by ~3x.
 */
export function estimateTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    if (CJK_RE.test(ch)) cjk++;
    else other++;
  }
  return Math.ceil(cjk * CJK_TOKEN_WEIGHT + other / 4);
}

/**
 * Parses an agent-provided timestamp as local time. A datetime without a
 * timezone ("2026-03-28T16:29") already parses as local, but a date alone
 * ("2026-03-28") parses as UTC midnight, so it is taken as the local day's
 * start for a range start and its end for a range end (`--to-time 2026-03-28`
 * includes that whole day).
 */
function parseLocalTimeBoundary(value: string, edge: "start" | "end"): number {
  const trimmed = value.trim();
  if (DATE_ONLY_RE.test(trimmed)) {
    const suffix = edge === "start" ? "T00:00:00.000" : "T23:59:59.999";
    return new Date(trimmed + suffix).getTime();
  }
  return new Date(trimmed).getTime();
}

/**
 * Resolve a time range to conversation event indices in the SDK JSONL.
 * Returns the first and last user/assistant event indices within the range.
 */
export function resolveTimeRange(
  sdkSessionId: string,
  fromTime: string,
  toTime: string,
  sdkSessionsDir: string,
): ResolvedTimeRange | null {
  const path = getSdkSessionPath(sdkSessionId, sdkSessionsDir);
  if (!existsSync(path)) return null;

  const fromMs = parseLocalTimeBoundary(fromTime, "start");
  const toMs = parseLocalTimeBoundary(toTime, "end");
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) return null;

  const events = readJsonlFileSync<TranscriptEvent>(path);
  let convIdx = 0;
  let firstIdx = -1;
  let lastIdx = -1;
  let firstUuid: string | undefined;
  let lastUuid: string | undefined;

  for (const e of events) {
    // The reader already skips lines that are not objects (`isJsonlRecord`).
    if (e === null || typeof e !== "object" || Array.isArray(e)) continue;
    if (e.type !== "user" && e.type !== "assistant") continue;

    const tsMs = e.timestamp ? new Date(e.timestamp).getTime() : NaN;
    if (Number.isFinite(tsMs) && tsMs >= fromMs && tsMs <= toMs) {
      if (firstIdx === -1) {
        firstIdx = convIdx;
        firstUuid = e.uuid;
      }
      lastIdx = convIdx;
      lastUuid = e.uuid;
    }
    convIdx++;
  }

  if (firstIdx === -1) return null;
  return { fromIdx: firstIdx, toIdx: lastIdx, firstUuid, lastUuid };
}

export interface ContextSection {
  /** 1-based. */
  id: number;
  /**
   * Indices into the message sequence this report walks (user/assistant
   * messages with content, one entry each). Not JSONL line numbers, which
   * also count tool metadata, summary blocks and unparseable lines, and not
   * the conversation indices `resolveTimeRange`/`compactSession` use either.
   */
  fromIdx: number;
  toIdx: number;
  /** Estimated. */
  tokens: number;
  messageCount: number;
  type: "conversation" | "tool_ops" | "mixed";
  earliestAt: string;
  latestAt: string;
  /** `name:count` entries, the most used first. */
  toolsUsed: string[];
  toolCallCount: number;
}

export interface ContextStatsResult {
  totalMessages: number;
  totalTokens: number;
  sections: ContextSection[];
}

interface ParsedEvent {
  type: string;
  timestamp: string;
  /** "tool": an assistant message with a tool_use, or a user message with a
   *  tool_result. "conversation": text or thinking only, or user input. */
  activity: "conversation" | "tool";
  tokens: number;
  /** Every tool this one message called. An assistant message can carry
   *  several tool_use blocks; it is still one message with one token count. */
  toolNames?: string[];
}

/** An SDK session file's messages, segmented by activity, with token counts. */
export function computeContextStats(
  sdkSessionId: string,
  sdkSessionsDir: string,
): ContextStatsResult | null {
  const path = getSdkSessionPath(sdkSessionId, sdkSessionsDir);
  if (!existsSync(path)) return null;

  return computeContextStatsFromEvents(readJsonlFileSync<TranscriptEvent>(path));
}

/** Same estimator for the CLI and bounded readers (web Study): no second counting method. */
export function computeContextStatsFromEvents(sdkEvents: Iterable<TranscriptEvent>): ContextStatsResult {
  const events: ParsedEvent[] = [];
  for (const e of sdkEvents) {
    const event = parseEvent(e);
    if (event) events.push(event);
  }
  return {
    totalMessages: events.length,
    totalTokens: events.reduce((sum, e) => sum + e.tokens, 0),
    sections: mergeSmallSections(splitSections(events)),
  };
}

/**
 * One event per message, whatever it contains. One per tool_use, each with the
 * whole message's token count, would multiply a parallel-tool turn's tokens by
 * its tool count, and `tomo lcm stats` would point compaction at the wrong
 * ranges. The per-tool detail is in `toolNames`, which the section's tool
 * tally reads. Null for a record that is no message, or an assistant message
 * with no blocks, or none that says anything.
 */
function parseEvent(e: TranscriptEvent): ParsedEvent | null {
  if (e === null || typeof e !== "object" || Array.isArray(e)) return null;
  if (e.type !== "user" && e.type !== "assistant") return null;
  if (!e.message) return null;
  const { type } = e;
  const content = e.message.content;
  const timestamp = e.timestamp || "";

  if (typeof content === "string") {
    return type === "user" ? { type, timestamp, activity: "conversation", tokens: estimateTokens(content) } : null;
  }
  if (!Array.isArray(content)) return null;

  let tokens = 0;
  if (type === "assistant") {
    const toolNames: string[] = [];
    for (const c of content) {
      if (c?.type === "text") tokens += estimateTokens(c.text ?? "");
      else if (c?.type === "tool_use") {
        tokens += estimateTokens(JSON.stringify(c.input || {}));
        toolNames.push(c.name || "unknown");
      }
      else if (c?.type === "thinking") tokens += estimateTokens(c.thinking ?? "");
    }
    if (toolNames.length > 0) return { type, timestamp, activity: "tool", tokens, toolNames };
    // A thinking-only assistant message counts: its tokens are in the window.
    const says = content.some((c) => (c?.type === "text" && c.text?.trim()) || (c?.type === "thinking" && c.thinking?.trim()));
    return says ? { type, timestamp, activity: "conversation", tokens } : null;
  }

  // A user message is what the user wrote or the results of tools.
  if (content.some((c) => c?.type === "tool_result")) {
    for (const c of content) {
      const result = c?.content;
      if (typeof result === "string") tokens += estimateTokens(result);
      else if (Array.isArray(result)) {
        for (const inner of result) {
          if (inner?.type === "text") tokens += estimateTokens(inner.text ?? "");
        }
      }
    }
    return { type, timestamp, activity: "tool", tokens };
  }
  for (const c of content) {
    if (c?.type === "text") tokens += estimateTokens(c.text ?? "");
  }
  return { type, timestamp, activity: "conversation", tokens };
}

/** `name:count` entries added up by name, the most used first. */
function tallyTools(entries: Iterable<readonly [name: string, count: number]>): string[] {
  const counts = new Map<string, number>();
  for (const [name, count] of entries) counts.set(name, (counts.get(name) || 0) + count);
  return [...counts].sort((a, b) => b[1] - a[1]).map(([name, count]) => `${name}:${count}`);
}

function toolEntry(used: string): [name: string, count: number] {
  const sep = used.lastIndexOf(":");
  if (sep < 0) return [used, 0];
  return [used.slice(0, sep), parseInt(used.slice(sep + 1) || "0")];
}

/** The section of `events` from `fromIdx` to `toIdx`, both included; null when that is empty. Its `id` is given once the sections are merged. */
function sectionOf(events: readonly ParsedEvent[], fromIdx: number, toIdx: number): ContextSection | null {
  const slice = events.slice(fromIdx, toIdx + 1);
  const first = slice[0];
  const last = slice.at(-1);
  if (first === undefined || last === undefined) return null;
  const toolNames = slice.flatMap((ev) => ev.toolNames ?? []);
  const toolRatio = slice.filter((e) => e.activity === "tool").length / slice.length;
  return {
    id: 0,
    fromIdx,
    toIdx,
    tokens: slice.reduce((sum, e) => sum + e.tokens, 0),
    messageCount: slice.length,
    type: toolRatio > 0.6 ? "tool_ops" : toolRatio < 0.2 ? "conversation" : "mixed",
    earliestAt: first.timestamp,
    latestAt: last.timestamp,
    toolsUsed: tallyTools(toolNames.map((name) => [name, 1])),
    toolCallCount: toolNames.length,
  };
}

/**
 * Cuts where the activity changes for real: the assistant starts using tools,
 * or the user writes again after a tool chain. The assistant's own text
 * between two tool calls is part of the chain.
 */
function splitSections(events: readonly ParsedEvent[]): ContextSection[] {
  const starts = [0];
  let startActivity = events[0]?.activity;
  for (const [i, { activity, type }] of events.entries()) {
    if (activity === startActivity) continue;
    if (activity === "tool" || type === "user") {
      starts.push(i);
      startActivity = activity;
    }
  }
  return starts.flatMap((from, k) => sectionOf(events, from, (starts[k + 1] ?? events.length) - 1) ?? []);
}

/** Fewer than 10 messages and under 2K tokens. */
const isSmall = (section: ContextSection): boolean => section.messageCount < 10 && section.tokens < 2000;

/**
 * Merges small adjacent sections to reduce fragmentation: two of one type when
 * either is small, and a small one of another type into the section before it,
 * which is "mixed" from then on.
 */
function mergeSmallSections(sections: readonly ContextSection[]): ContextSection[] {
  const merged: ContextSection[] = [];
  for (const section of sections) {
    const prev = merged.at(-1);
    const sameType = prev?.type === section.type;
    if (!prev || !(isSmall(section) || (sameType && isSmall(prev)))) {
      merged.push({ ...section, id: merged.length + 1 });
      continue;
    }
    if (!sameType) prev.type = "mixed";
    prev.toIdx = section.toIdx;
    prev.tokens += section.tokens;
    prev.messageCount += section.messageCount;
    prev.latestAt = section.latestAt;
    prev.toolCallCount += section.toolCallCount;
    prev.toolsUsed = tallyTools([...prev.toolsUsed, ...section.toolsUsed].map(toolEntry));
  }
  return merged;
}
