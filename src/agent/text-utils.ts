import { statSync } from "node:fs";
import { homedir } from "node:os";
import { inCode, markdownRegions } from "../markdown-regions.js";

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
    visible: hadTrailingNoReply ? trimBlock(lines.join("\n")) : response,
    hadTrailingNoReply,
  };
}

/** The turn's joined response, judged once after it returned. */
export interface JoinedResponse {
  /** As logged and checked for errors: `NO_REPLY` for an empty reply. */
  response: string;
  /** What the chat would show: trailing bare NO_REPLY lines cut. */
  deliverText: string;
  hadTrailingNoReply: boolean;
  /** Nothing to send: trailing bare NO_REPLY lines silence the whole response, one mid-line does not. */
  silent: boolean;
}

/**
 * Trailing bare NO_REPLY lines silence the whole response (narrated
 * housekeeping); one mid-line does not. A real reply ending that way is lost,
 * accepted. `response` stays unstripped for the error checks.
 */
export function judgeResponse(response: string, silentMatcher: (response: string) => boolean): JoinedResponse {
  const { visible: deliverText, hadTrailingNoReply } = stripTrailingNoReply(response);
  const silent = hadTrailingNoReply || deliverText.length === 0 || silentMatcher(deliverText);
  return { response, deliverText, hadTrailingNoReply, silent };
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
 * A `MEDIA:` / `STICKER:` tag the senders act on. Only one in capitals that
 * opens a line (at most three spaces before it: four make a code block),
 * outside code by a CommonMark parse (markdownRegions), counts: anything else is prose about the
 * tags and goes out as written. One per line: its value is quoted or runs to
 * the next whitespace, and the rest of the line, a second tag included, is text.
 */
export interface AttachmentTag {
  kind: "media" | "sticker";
  /** Offset of the tag's `M`/`S` in the text. */
  index: number;
  /** The tag as written, from its name to the end of its value. */
  text: string;
  /** The path (a leading `~/` expanded) or the sticker id. */
  value: string;
}

/**
 * A block of model text without the blank space around it, except its first
 * line's indentation when that makes the line code (four spaces, or a tab
 * within the first four columns): {@link findAttachmentTags} reads a tag there
 * as words, and a plain trim would make it one. A shorter indent means nothing
 * to the syntax and is trimmed.
 */
export function trimBlock(text: string): string {
  const body = text.replace(/\s+$/, "").replace(/^\s*\n/, "");
  return /^(?: {4}| {0,3}\t)/.test(body) ? body : body.trimStart();
}

/** Is `path` (absolute) to be sent as an attachment? */
export type AttachableCheck = (path: string) => boolean;

const TAG_LINE = /^( {0,3})(MEDIA|STICKER):[ \t]*(?:"([^"\n]+)"|([^\s"]+))/;
const MAY_HOLD_TAG = /^ {0,3}(?:MEDIA|STICKER):/m;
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
 * is there"; a reader that must see every tag that could have been one passes
 * `() => true`. Every reader of one text must use the same check, or they
 * disagree on what is caption and what is attachment. Text too long or too
 * odd to parse holds no tags: it goes out whole, as words.
 */
export function findAttachmentTags(text: string, attachable: AttachableCheck = isExistingFile): AttachmentTag[] {
  if (!MAY_HOLD_TAG.test(text)) return [];
  const regions = markdownRegions(text);
  if (!regions) return [];
  const tags: AttachmentTag[] = [];
  let lineStart = 0;
  for (const line of text.split("\n")) {
    const start = lineStart;
    lineStart += line.length + 1;
    const m = TAG_LINE.exec(line);
    if (!m) continue;
    const index = start + m[1]!.length;
    if (inCode(regions, index)) continue;
    const written = String(m[3] ?? m[4]).trim();
    const kind = m[2] === "MEDIA" ? "media" : "sticker";
    const value = ABSOLUTE.test(written) ? expandHome(written) : written;
    const ok = ABSOLUTE.test(written) ? attachable(value) : kind === "sticker" && STICKER_FILE_ID.test(written);
    if (!ok) continue;
    tags.push({ kind, index, text: m[0].slice(m[1]!.length), value });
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
