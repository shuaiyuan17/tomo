import { existsSync } from "node:fs";
import { getSdkSessionPath } from "../sessions/index.js";
import { readJsonlFileSync } from "../jsonl.js";
import { isRecord } from "../is-record.js";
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

/** About 4 chars per token for Latin, 1.3 for CJK; chars/4 alone undercounts Chinese about 3x. */
export function estimateTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    if (CJK_RE.test(ch)) cjk++;
    else other++;
  }
  return Math.ceil(cjk * CJK_TOKEN_WEIGHT + other / 4);
}

/** A bare date parses as UTC midnight, so it becomes the local day's start (or end, so `--to-time` includes the day). */
function parseLocalTimeBoundary(value: string, edge: "start" | "end"): number {
  const trimmed = value.trim();
  if (DATE_ONLY_RE.test(trimmed)) {
    const suffix = edge === "start" ? "T00:00:00.000" : "T23:59:59.999";
    return new Date(trimmed + suffix).getTime();
  }
  return new Date(trimmed).getTime();
}

/** First and last user/assistant event indices within the range. */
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
  /** Into this report's message sequence: neither JSONL lines nor the indices `compactSession` uses. */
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

/** One per message, not per tool_use: that would multiply a parallel-tool turn's tokens. */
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

  const blocks = content.filter(isRecord);
  return type === "assistant" ? assistantEvent(timestamp, blocks) : userEvent(timestamp, blocks);
}

/** An assistant message: a tool message when it calls one, else conversation if it says anything. */
function assistantEvent(timestamp: string, blocks: readonly Record<string, unknown>[]): ParsedEvent | null {
  const type = "assistant";
  let tokens = 0;
  const toolNames: string[] = [];
  for (const c of blocks) {
    if (c.type === "text") tokens += tokensOf(c.text);
    else if (c.type === "tool_use") {
      tokens += estimateTokens(JSON.stringify(c.input || {}));
      toolNames.push(c.name ? String(c.name) : "unknown");
    }
    else if (c.type === "thinking") tokens += tokensOf(c.thinking);
  }
  if (toolNames.length > 0) return { type, timestamp, activity: "tool", tokens, toolNames };
  // A thinking-only assistant message counts: its tokens are in the window.
  const says = blocks.some((c) => (c.type === "text" && hasText(c.text)) || (c.type === "thinking" && hasText(c.thinking)));
  return says ? { type, timestamp, activity: "conversation", tokens } : null;
}

/** A user message is what the user wrote or the results of tools; with a result, only the results count. */
function userEvent(timestamp: string, blocks: readonly Record<string, unknown>[]): ParsedEvent {
  const type = "user";
  if (blocks.some((c) => c.type === "tool_result")) {
    return { type, timestamp, activity: "tool", tokens: blocks.reduce((sum, c) => sum + toolResultTokens(c.content), 0) };
  }
  let tokens = 0;
  for (const c of blocks) {
    if (c.type === "text") tokens += tokensOf(c.text);
  }
  return { type, timestamp, activity: "conversation", tokens };
}

/** A tool result's content: a string, or blocks of which only the text ones count. */
function toolResultTokens(result: unknown): number {
  if (typeof result === "string") return estimateTokens(result);
  if (!Array.isArray(result)) return 0;
  let tokens = 0;
  for (const inner of result) {
    if (isRecord(inner) && inner.type === "text") tokens += tokensOf(inner.text);
  }
  return tokens;
}

/** A block's text field as the SDK writes it: a string, or absent. Anything else counts nothing. */
function tokensOf(text: unknown): number {
  return typeof text === "string" ? estimateTokens(text) : 0;
}

function hasText(text: unknown): boolean {
  return typeof text === "string" && text.trim() !== "";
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

/** At real activity changes; text between two tool calls belongs to the chain. */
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

/** A small one of another type joins the one before, which becomes "mixed". */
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
