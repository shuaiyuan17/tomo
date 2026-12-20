/** The shared shape of one SDK transcript (JSONL) event, and its text extraction. */
import { isTextBlock } from "../agent/content-blocks.js";

/** Fields every reader of an SDK JSONL relies on, all optional: a line is whatever was on disk. */
export interface TranscriptEvent {
  type?: string;
  uuid?: string;
  parentUuid?: string | null;
  timestamp?: string;
  sessionId?: string;
  isCompactSummary?: boolean;
  message?: {
    role?: string;
    content?: unknown;
  };
}

/** Each caller keeps its own reading of malformed but parseable lines. */
export interface TextOfContentOptions {
  /** `text` is null/undefined: "skip" the block (default), or read it as "" ("empty") so it still takes a separator. */
  missing?: "skip" | "empty";
  /** `text` is present but not a string: "drop" the block (default), or "stringify" it. */
  nonString?: "drop" | "stringify";
}

/** A string as-is, or text blocks joined by `sep` (each caller's own, which must stay as it is). */
export function textOfContent(content: unknown, sep: string, opts: TextOfContentOptions = {}): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (isTextBlock(block)) {
      parts.push(block.text);
      continue;
    }
    if (typeof block !== "object" || block === null || (block as { type?: unknown }).type !== "text") continue;
    const text = (block as { text?: unknown }).text;
    if (text === null || text === undefined) {
      if (opts.missing === "empty") parts.push("");
    } else if (opts.nonString === "stringify") {
      parts.push(String(text));
    }
  }
  return parts.join(sep);
}
