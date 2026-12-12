import { readJsonlFileSync } from "../jsonl.js";
import { getSdkSessionPath } from "../sessions/index.js";

/**
 * The header a summary event's text starts with, written in one place
 * (compact.ts) and read in three that accept different things. Each reader
 * is kept exactly as it was: blocks already on disk were written by older
 * code, and tightening or widening a reader would change how those read.
 *
 * Written: `[<blockTag> — N events summarized]`, or
 * `[Compacted section — N events summarized]` with no tag, then a blank line,
 * then the summary.
 */
export function summaryHeader(eventCount: number, blockTag?: string): string {
  return blockTag
    ? `[${blockTag} — ${eventCount} events summarized]`
    : `[Compacted section — ${eventCount} events summarized]`;
}

/** A summary event's whole text: the header, a blank line, the summary. */
export function summaryEventText(summary: string, eventCount: number, blockTag?: string): string {
  return `${summaryHeader(eventCount, blockTag)}\n\n${summary}`;
}

/**
 * The count of events a header says it summarized (`tomo lcm blocks`, the
 * web Study). The widest reader: the label before ` — ` is optional and
 * `event` may be singular. Only the header's start is matched; what follows
 * it does not matter.
 */
export function summarizedEventCount(content: string): number | undefined {
  const match = content.match(/^\[(?:[^\]]+? — )?(\d+) events? summarized\]/);
  return match ? parseInt(match[1], 10) : undefined;
}

/**
 * The text without its header, for the `tomo lcm blocks` preview. Takes any
 * bracketed first line(s) but only when EXACTLY a blank line follows; any
 * other text is shown whole.
 */
export function withoutHeaderForPreview(content: string): string {
  return content.replace(/^\[[^\]]+\]\n\n/, "");
}

/**
 * The text without its header, for forced compaction merging an earlier
 * block of the same day into the new summary's input. The bracket must close
 * on its first line; any whitespace after it goes too.
 */
export function withoutHeaderForMerge(content: string): string {
  return content.replace(/^\[[^\]\n]*\]\s*/, "");
}

/** One LCM rollup / legacy compact summary as recorded in an SDK session. */
export interface SummaryBlock { tag: string; level: string; timestamp: string; eventsSummarized: number; content: string }

/** The summary blocks among `events`, in file order. Shared by `tomo lcm blocks` and the web Study. */
export function summaryBlocksFromEvents(events: Iterable<unknown>): SummaryBlock[] {
  const blocks: SummaryBlock[] = [];
  for (const event of events) {
    if (!event || typeof event !== "object" || Array.isArray(event)) continue;
    const e = event as Record<string, unknown>;
    if (!e.isCompactSummary) continue;
    const message = e.message as { content?: unknown } | undefined;
    const content = typeof message?.content === "string" ? message.content : "";
    const tag = typeof e.blockTag === "string" ? e.blockTag : "legacy";
    blocks.push({ tag, level: tag === "legacy" ? "legacy" : tag.split(" ")[0],
      timestamp: typeof e.timestamp === "string" ? e.timestamp : "",
      eventsSummarized: summarizedEventCount(content) ?? 0, content });
  }
  return blocks;
}

export function readSummaryBlocks(sdkSessionId: string, sdkSessionsDir: string): SummaryBlock[] {
  return summaryBlocksFromEvents(readJsonlFileSync(getSdkSessionPath(sdkSessionId, sdkSessionsDir)));
}
