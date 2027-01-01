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
 * tags and goes out as written. One per line. Its value is quoted (`\"` for a
 * quote in the name), or else the whole rest of the line when that names a file
 * (a name with spaces; it wins over a file named by the first word), or else
 * runs to the next whitespace, and what follows, a second tag included, is text.
 */
export interface AttachmentTag {
  kind: "media" | "sticker";
  /** Offset of the tag's `M`/`S` in the text. */
  index: number;
  /** The tag as written, from its name to the end of its value. */
  text: string;
  /** The path (a leading `~/` expanded) or the sticker id. */
  value: string;
  /** The path as written, when it is unquoted and a reader that cannot see the file could take another part of the line for it ({@link quoteBareTags}). */
  bare?: string;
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

/**
 * Is `path` (absolute) to be sent as an attachment? "unseen": yes, but not
 * because a file was seen there. It says nothing of where an unquoted path
 * ends, so the words decide that ({@link ONE_PATH}).
 * "barred": the same of a path the turn may not read; unless its first word
 * has an extension the whole line is withheld, so no half of a private name
 * goes out as words.
 */
export type AttachableCheck = (path: string) => boolean | "unseen" | "barred";

/** For a reader of text already sent, or not to be sent: every tag that could have been one. */
export const UNSEEN: AttachableCheck = () => "unseen";

const QUOTED = String.raw`"((?:\\"|[^"\n])+)"`;
const TAG_LINE = new RegExp(String.raw`^( {0,3})(MEDIA|STICKER):[ \t]*(?:${QUOTED}|([^\s"]+))`);
const unescapeQuotes = (quoted: string): string => quoted.replaceAll('\\"', '"');
/** A line that is plainly one path: a word with no extension, then one more that ends in a picture's, a video's or a PDF's. Anything less plain is a path and words. */
const ONE_PATH = /^\S*\/[^\s./]+\s\S+\.(?:png|jpe?g|gif|webp|heic|pdf|mp4|mov)$/i;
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

/** Where a path ends: at its first whitespace (`first`) or with its line (`whole`; the same string when nothing follows). `bare`: only the file could tell. Null when neither is to be sent. */
function pathEnd(first: string, whole: string, attachable: AttachableCheck): { path: string; takesLine: boolean; bare: boolean } | null {
  const word = attachable(expandHome(first));
  const line = whole !== first && attachable(expandHome(whole));
  const onePath = whole !== first && ONE_PATH.test(whole);
  const takesLine = line === true || (line !== false && word !== true && (onePath || !word || (line === "barred" && !/\.\w+$/.test(first))));
  return takesLine || word ? { path: takesLine ? whole : first, takesLine, bare: takesLine || onePath } : null;
}

/**
 * Every tag the senders act on, in order: see {@link AttachmentTag}. A `MEDIA:`
 * value must be absolute (or `~/`) and pass `attachable`; a `STICKER:` value is
 * either such a path or a Telegram `file_id`. `attachable` defaults to "a file
 * is there"; a reader that must see every tag that could have been one passes
 * {@link UNSEEN}. Every reader of one text must use the same check, or they
 * disagree on what is caption and what is attachment; a sender settles where
 * its paths end for the readers after it ({@link quoteBareTags}). Text too long
 * or too odd to parse holds no tags: it goes out whole, as words.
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
    const kind = m[2] === "MEDIA" ? "media" : "sticker";
    const written = (m[3] === undefined ? m[4]! : unescapeQuotes(m[3])).trim();
    if (!ABSOLUTE.test(written)) {
      if (kind === "sticker" && STICKER_FILE_ID.test(written)) tags.push({ kind, index, text: m[0].slice(m[1]!.length), value: written });
      continue;
    }
    const end = pathEnd(written, m[3] === undefined ? line.slice(m[0].length - written.length).trimEnd() : written, attachable);
    if (!end) continue;
    tags.push({
      kind, index, value: expandHome(end.path),
      text: end.takesLine ? line.slice(m[1]!.length).trimEnd() : m[0].slice(m[1]!.length),
      ...(end.bare ? { bare: end.path } : {}),
    });
  }
  return tags;
}

/** A tag naming `path`, quoted. */
export function quotedTag(kind: AttachmentTag["kind"], path: string): string {
  return `${kind === "media" ? "MEDIA" : "STICKER"}:"${path.replaceAll('"', '\\"')}"`;
}

/** An unquoted path with something after it on its line. */
const MAY_HOLD_BARE_TAG = /^ {0,3}(?:MEDIA|STICKER):[ \t]*~?\/[^\s"]*(?:"|[^\S\n]+\S)/m;

/**
 * `text` as the sender reads it, with each path quoted whose end only the file
 * could tell. What is sent and what is recorded are both this text, so a later
 * reader ({@link UNSEEN}: the file may be gone) finds the same attachments and
 * the same words. A name quotes cannot hold (a backslash before a quote or at
 * its end) stays as written.
 */
export function quoteBareTags(text: string, attachable: AttachableCheck): string {
  if (!MAY_HOLD_BARE_TAG.test(text)) return text;
  let out = "";
  let from = 0;
  for (const tag of findAttachmentTags(text, attachable)) {
    if (tag.bare === undefined || /\\(?:"|$)/.test(tag.bare)) continue;
    out += text.slice(from, tag.index) + quotedTag(tag.kind, tag.bare);
    from = tag.index + tag.text.length;
  }
  return out + text.slice(from);
}

const TAG_SHAPED = new RegExp(String.raw`\b(?:MEDIA|STICKER):(?=\s*(?:${QUOTED}|([^\s"]+)([^\n]*)))`, "gi");

/**
 * Every value written after a `MEDIA:` / `STICKER:` anywhere in the text, any
 * case, fenced or not: a superset of {@link findAttachmentTags}' values for a
 * guard that refuses a whole call, so it never depends on where the tag sits
 * or whether the file exists. An unquoted path counts both ways it can be read:
 * to the next whitespace, and to the end of its line. Each tag is read on its
 * own (a lookahead), so none hides in the value of the one before.
 */
export function tagShapedValues(text: string): string[] {
  return [...text.matchAll(TAG_SHAPED)].flatMap((m) => {
    if (m[1] !== undefined) return [unescapeQuotes(m[1]).trim()];
    const first = m[2]!;
    const whole = `${first}${m[3]!}`.trimEnd();
    return whole !== first && ABSOLUTE.test(first) ? [first, whole] : [first];
  });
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
