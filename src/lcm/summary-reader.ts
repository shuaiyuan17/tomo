import { readJsonlFileSync } from "../jsonl.js";
import { getSdkSessionPath } from "../sessions/index.js";

/**
 * `[<blockTag> — N events summarized]` (or `[Compacted section — …]`), a
 * blank line, then the summary. Three readers accept different things; none
 * may be tightened or widened, as old blocks would read differently.
 */
function summaryHeader(eventCount: number, blockTag?: string): string {
  return blockTag
    ? `[${blockTag} — ${eventCount} events summarized]`
    : `[Compacted section — ${eventCount} events summarized]`;
}

/** A summary event's whole text: the header, a blank line, the summary. */
export function summaryEventText(summary: string, eventCount: number, blockTag?: string): string {
  return `${summaryHeader(eventCount, blockTag)}\n\n${summary}`;
}

/** The widest reader: label optional, `event` may be singular, only the start matched. */
function summarizedEventCount(content: string): number | undefined {
  const count = /^\[(?:[^\]]+? — )?(\d+) events? summarized\]/.exec(content)?.[1];
  return count === undefined ? undefined : parseInt(count, 10);
}

/** Any bracketed first line(s), only when exactly a blank line follows. */
export function withoutHeaderForPreview(content: string): string {
  return content.replace(/^\[[^\]]+\]\n\n/, "");
}

/** The bracket must close on its first line; whitespace after goes too. */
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
    blocks.push({ tag, level: tag === "legacy" ? "legacy" : tag.replace(/ .*$/s, ""),
      timestamp: typeof e.timestamp === "string" ? e.timestamp : "",
      eventsSummarized: summarizedEventCount(content) ?? 0, content });
  }
  return blocks;
}

export function readSummaryBlocks(sdkSessionId: string, sdkSessionsDir: string): SummaryBlock[] {
  return summaryBlocksFromEvents(readJsonlFileSync(getSdkSessionPath(sdkSessionId, sdkSessionsDir)));
}
