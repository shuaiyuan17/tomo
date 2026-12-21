import { statSync } from "node:fs";
import { homedir } from "node:os";

export function isSilentReply(text: string): boolean {
  return /^\s*NO_REPLY\s*$/i.test(text);
}

/**
 * Peel trailing bare-NO_REPLY lines off a response and report whether any
 * were present. Only trailing lines count, so prose that mentions NO_REPLY
 * inline never trips the flag. Delivery paths treat `hadTrailingNoReply` as
 * "suppress the whole response"; the watch TUI shows `visible` so housekeeping
 * narration stays readable locally.
 */
export function stripTrailingNoReply(response: string): { visible: string; hadTrailingNoReply: boolean } {
  const lines = response.split("\n");
  let hadTrailingNoReply = false;

  while (lines.length > 0) {
    while (lines.at(-1)?.trim() === "") lines.pop();
    if (!isSilentReply(lines[lines.length - 1] ?? "")) break;
    lines.pop();
    hadTrailingNoReply = true;
  }

  return {
    visible: hadTrailingNoReply ? lines.join("\n").trim() : response,
    hadTrailingNoReply,
  };
}

/**
 * True iff the text's final non-empty line(s) are bare NO_REPLY: the response
 * is not for the channel and is suppressed whole. False for inline mentions and
 * for an empty or whitespace-only string.
 */
export function endsWithTrailingNoReply(text: string): boolean {
  return stripTrailingNoReply(text).hadTrailingNoReply;
}

/**
 * A `MEDIA:` / `STICKER:` tag the senders act on. Only one that opens a line
 * (indentation allowed), in capitals, outside fenced code, counts: anything
 * else is prose about the tags and goes out as written. Its value is quoted or
 * runs to the next whitespace; the rest of the line stays text.
 */
export interface AttachmentTag {
  kind: "media" | "sticker";
  /** Offset of the tag's `M`/`S` in the text. */
  index: number;
  /** The tag as written, from its name to the end of its value. */
  text: string;
  /** The path or sticker id as written, trimmed. */
  value: string;
}

/** Is `path` (absolute or `~/`) to be sent as an attachment? */
export type AttachableCheck = (path: string) => boolean;

const TAG_LINE = /^([ \t]*)(MEDIA|STICKER):[ \t]*(?:"([^"\n]+)"|([^\s"]+))/;
/** A fence may sit in a list item or a quote; its own indentation is not limited to three spaces. */
const FENCE_OPEN = /^[ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+|>[ \t]?)*(`{3,}|~{3,})/;
/** A Telegram sticker `file_id`. */
const STICKER_FILE_ID = /^[A-Za-z0-9_-]+$/;
const ABSOLUTE = /^(?:\/|~\/)/;

/** A leading `~/` as the home directory. */
function expandHome(path: string): string {
  return path.startsWith("~/") ? `${homedir().replace(/\/+$/, "")}${path.slice(1)}` : path;
}

/** A regular file there now (links followed). */
export function isExistingFile(path: string): boolean {
  try { return statSync(expandHome(path)).isFile(); } catch { return false; }
}

/**
 * Every tag the senders act on, in order: see {@link AttachmentTag}. A `MEDIA:`
 * value must be absolute (or `~/`) and pass `attachable`; a `STICKER:` value is
 * either such a path or a Telegram `file_id`. `attachable` defaults to "a file
 * is there"; a guard that must see every tag that could become one passes
 * `() => true`. Every reader of one text must use the same check, or they
 * disagree on what is caption and what is attachment.
 */
export function findAttachmentTags(text: string, attachable: AttachableCheck = isExistingFile): AttachmentTag[] {
  const tags: AttachmentTag[] = [];
  let fence: { char: string; length: number } | null = null;
  let offset = 0;
  for (const line of text.split("\n")) {
    const lineStart = offset;
    offset += line.length + 1;
    if (fence) {
      const close = /^[ \t]*(?:>[ \t]?)*(`{3,}|~{3,})[ \t]*$/.exec(line)?.[1];
      if (close && close[0] === fence.char && close.length >= fence.length) fence = null;
      continue;
    }
    const open = FENCE_OPEN.exec(line)?.[1];
    if (open) {
      fence = { char: open[0]!, length: open.length };
      continue;
    }
    const m = TAG_LINE.exec(line);
    if (!m) continue;
    const value = String(m[3] ?? m[4]).trim();
    const kind = m[2] === "MEDIA" ? "media" : "sticker";
    const ok = ABSOLUTE.test(value) ? attachable(value) : kind === "sticker" && STICKER_FILE_ID.test(value);
    if (!ok) continue;
    const indent = m[1]!.length;
    tags.push({ kind, index: lineStart + indent, text: m[0].slice(indent), value });
  }
  return tags;
}

/**
 * Every value written after a `MEDIA:` / `STICKER:` anywhere in the text, any
 * case, fenced or not: a superset of {@link findAttachmentTags}' values for a
 * guard that refuses a whole call, so it never depends on where the tag sits
 * or whether the file exists.
 */
export function tagShapedValues(text: string): string[] {
  return [...text.matchAll(/\b(?:MEDIA|STICKER):\s*(?:"([^"\n]+)"|([^\s"]+))/gi)].map((m) => String(m[1] ?? m[2]).trim());
}

/** Does the text hold a tag that may attach a file or send a sticker? Wider than {@link findAttachmentTags}: any value, or none (words added later would be its value), fenced code included. */
export function hasAttachmentTag(text: string): boolean {
  return /^[ \t]*(?:MEDIA|STICKER):/m.test(text);
}

/** The same words with no line opening on an attachment tag ("MEDIA:/a.png" → "MEDIA - /a.png"). Nothing is dropped. */
export function defuseAttachmentTags(text: string): string {
  return text.replace(/^([ \t]*)(MEDIA|STICKER):[^\S\n]*/gm, "$1$2 - ");
}

/**
 * Stands in for a removed attachment tag until the text is cleaned up, to tell
 * a line that held nothing but a tag (dropped, or the caption grows a blank
 * line) from one with a tag at the end of a sentence (line kept, tag dropped).
 */
const TAG_PLACEHOLDER = "\u0000";

function dropTagOnlyLines(text: string): string {
  return text
    .split("\n")
    .filter((line) => !(line.includes(TAG_PLACEHOLDER) && line.replaceAll(TAG_PLACEHOLDER, "").trim() === ""))
    .join("\n")
    .replaceAll(TAG_PLACEHOLDER, "")
    .trim();
}

export function extractAttachments(
  text: string,
  attachable: AttachableCheck = isExistingFile,
): { cleanText: string; mediaPaths: string[]; stickerIds: string[] } {
  const mediaPaths: string[] = [];
  const stickerIds: string[] = [];
  let clean = "";
  let from = 0;
  for (const tag of findAttachmentTags(text, attachable)) {
    (tag.kind === "media" ? mediaPaths : stickerIds).push(tag.value);
    clean += text.slice(from, tag.index) + TAG_PLACEHOLDER;
    from = tag.index + tag.text.length;
  }
  if (from === 0) return { cleanText: text.trim(), mediaPaths, stickerIds };
  return { cleanText: dropTagOnlyLines(clean + text.slice(from)), mediaPaths, stickerIds };
}
