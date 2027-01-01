import { join } from "node:path";
import { log } from "../logger.js";
import { localDateFolder, localTimeStamp, sanitize } from "./attachment-write.js";
import { documentMimeToExt, MAX_DOCUMENT_BYTES } from "./documentStore.js";
import { neutralizeMarkerDelimiters } from "./text-utils.js";
import { findFfmpeg } from "../ffmpeg.js";

/**
 * The inbound path for any MIME type that is neither image nor accepted
 * document (a `.zip`): the file is persisted and the agent gets one line with
 * its absolute path to open, never the bytes (the model cannot read a zip, and
 * a large binary must not ride every turn).
 */

/** For a file handled whole in memory; what may be kept on disk is a much larger, separate limit (inbound-storage.ts). */
export const MAX_FILE_BYTES = MAX_DOCUMENT_BYTES;

/** Why a file has no `savedPath`. */
type FileNoticeStatus =
  /** Bytes are on disk at `savedPath`. */
  | "saved"
  /** Over the limit (`limitBytes`, else {@link MAX_FILE_BYTES}); nothing was written. */
  | "too-large"
  /** The messaging service does not let Tomo download a file this large (`limitBytes`); nothing was fetched. */
  | "source-limit"
  /** Keeping it would leave too little free disk space; nothing was written. */
  | "no-space"
  /** The chat has stored its share for today (`limitBytes`); nothing was written. */
  | "over-day-limit"
  /** Not complete on disk yet; the channel is watching and will send it as a follow-up. */
  | "downloading"
  /** Inbound attachment storage is turned off (no baseDir configured). */
  | "storage-disabled"
  /** A read/write error; already logged. */
  | "save-failed"
  /** No local path was ever resolved, so nothing was attempted; still a notice. */
  | "source-unavailable"
  /** Pruned or never completed; the remedy differs (ask for a resend). */
  | "source-missing";

/** No `data` field: it would put arbitrary binary back into the context. */
export interface SavedFileNotice {
  /** The name as people read it (see {@link displayAttachmentFilename}); the stored file's own name is in `savedPath`. */
  filename: string;
  /** Sender-controlled: rendered only through {@link formatMimeToken}. */
  mimeType: string;
  /** Undefined when there was nothing on disk to stat. */
  byteSize?: number;
  /** Absolute path on disk. Present iff `status === "saved"`. */
  savedPath?: string;
  /** The provider's own copy when not kept (`storage-disabled`). Never shown; only for work before dispatch (a transcript). */
  localPath?: string;
  /** Defaulted to `application/octet-stream`, so the notice does not read the fallback as an identification. */
  mimeUnknown?: boolean;
  /** The limit a `too-large` (default {@link MAX_FILE_BYTES}) or `over-day-limit` or `source-limit` attachment is over. */
  limitBytes?: number;
  /** Free disk space when a file was refused for `no-space`, if it could be read. */
  freeBytes?: number;
  status: FileNoticeStatus;
}

export interface FileSaveMeta {
  /** Logical session or chat identifier (e.g. "dm_alex", "tg_12345"). */
  sessionKey?: string;
  /** Original filename if the channel provided one. */
  filename?: string;
  /** Defaults to now. */
  timestamp?: Date;
}

/** What an unrecognisable or absent MIME type is reported as. */
export const FALLBACK_MIME = "application/octet-stream";

/** Each RFC 6838 half is at most 127 characters. */
export const MAX_MIME_LENGTH = 255;

/** No `;`, so no parameter section can smuggle punctuation into the notice. */
const MIME_TOKEN_RE = /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/;

/**
 * Sender-controlled: anything but `token/token` within {@link MAX_MIME_LENGTH}
 * becomes {@link FALLBACK_MIME} outright (an allowlist cannot be talked round
 * like an escaper), so no `)\n[…]` can forge a line; neutralised again for
 * safety.
 */
export function formatMimeToken(mimeType: string | undefined): string {
  const raw = (mimeType ?? "").trim();
  if (!raw) return FALLBACK_MIME;
  if (raw.length > MAX_MIME_LENGTH || !MIME_TOKEN_RE.test(raw)) {
    log.warn(
      { mimeType: raw.slice(0, MAX_MIME_LENGTH), length: raw.length },
      "Rejected malformed inbound MIME type; reporting as %s",
      FALLBACK_MIME,
    );
    return FALLBACK_MIME;
  }
  return neutralizeMarkerDelimiters(raw);
}

/** Human-readable byte count for the notice line ("4.2 KB", "32.0 MB"). */
export function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return "unknown size";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
}

/**
 * The name a stored file gets on disk. Hostile input: everything up to the
 * last separator goes (traversal and absolute paths with it), anything outside
 * `[A-Za-z0-9._-]` is replaced and leading dots stripped. ASCII on purpose:
 * the path is parsed back out of markers, matched by the web's file gates and
 * typed into shells. What people read is {@link displayAttachmentFilename}.
 */
const MAX_ATTACHMENT_NAME_LENGTH = 120;

export function sanitizeAttachmentFilename(
  filename: string | undefined,
  mimeType: string | undefined,
): string {
  const fallback = `file.${documentMimeToExt(mimeType)}`;
  // NULs first: a "safe.txt\0.zip" name must not survive as anything usable.
  const raw = (filename ?? "").replace(/\0/g, "");
  // Everything before the last separator is path, not name: "../../etc/passwd"
  // collapses to "passwd".
  const base = raw.split(/[\\/]/).pop() ?? "";
  const cleaned = base
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .replace(/^[.]+/, "")
    .slice(0, MAX_ATTACHMENT_NAME_LENGTH);
  // The fallback is capped too: its extension comes from the sender's MIME.
  if (!cleaned || /^[._-]*$/.test(cleaned)) return fallback.slice(0, MAX_ATTACHMENT_NAME_LENGTH);
  return cleaned;
}

/** A browser saves a download under the shown name: one path component, 255 bytes on every common filesystem. */
const MAX_DISPLAY_NAME_BYTES = 255;
/** Longest extension (the dot counted, in code points) a cut name keeps. */
const MAX_KEPT_EXTENSION = 17;
// Cc: NUL, C0 and C1 controls, line breaks with them. U+2028/2029 break lines too.
const CONTROL_CHARACTERS_RE = /[\p{Cc}\u2028\u2029]/gu;
// Zero-width and direction marks (U+200B-200F, U+061C), bidi embeddings and
// overrides (U+202A-202E), word joiner, invisible operators and bidi isolates
// (U+2060-2069), BOM: none is seen, and U+202E shows "exe.pdf" for "fdp.exe".
const INVISIBLE_CHARACTERS_RE = /[\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;
// With the `u` flag a surrogate matches only when it is not half of a pair.
const LONE_SURROGATE_RE = /[\uD800-\uDFFF]/gu;
const utf8Length = (text: string) => Buffer.byteLength(text, "utf8");

/** The longest prefix of whole code points within both limits. */
function cutToLimits(points: readonly string[], maxPoints: number, maxBytes: number): string {
  let out = "";
  let bytes = 0;
  for (const point of points.slice(0, Math.max(0, maxPoints))) {
    bytes += utf8Length(point);
    if (bytes > maxBytes) break;
    out += point;
  }
  return out;
}

/**
 * The name people and the agent read: in the notice, on the web card, as the
 * download's name. Never a path on Tomo's disk (that is
 * {@link sanitizeAttachmentFilename}), so it keeps the sender's letters, in
 * NFC (macOS hands names over decomposed). Hostile input: controls and
 * invisible direction marks go, then everything up to the last separator;
 * brackets become fullwidth and no ";" stays, so it can neither close the
 * marker nor start a second notice in it; leading dots are stripped. At most
 * 120 code points and 255 UTF-8 bytes, cut between code points with the
 * extension kept.
 */
export function displayAttachmentFilename(
  filename: string | undefined,
  mimeType: string | undefined,
): string {
  const fallback = `file.${documentMimeToExt(mimeType)}`.slice(0, MAX_ATTACHMENT_NAME_LENGTH);
  const visible = (filename ?? "")
    .replace(LONE_SURROGATE_RE, "")
    .normalize("NFC")
    .replace(CONTROL_CHARACTERS_RE, "")
    .replace(INVISIBLE_CHARACTERS_RE, "");
  // After the invisible ones are gone, so none can hide a separator's neighbour.
  const base = visible.split(/[\\/]/).pop() ?? "";
  const cleaned = neutralizeMarkerDelimiters(base)
    .replace(/;/g, "；")
    .replace(/\s+/gu, " ")
    .replace(/^[.\s]+/u, "")
    .trim();
  if (!cleaned || /^[._\- ]*$/.test(cleaned)) return fallback;
  const points = Array.from(cleaned);
  if (points.length <= MAX_ATTACHMENT_NAME_LENGTH && utf8Length(cleaned) <= MAX_DISPLAY_NAME_BYTES) return cleaned;
  const dot = points.lastIndexOf(".");
  const ext = dot > 0 && points.length - dot <= MAX_KEPT_EXTENSION ? points.slice(dot).join("") : "";
  const stem = ext ? points.slice(0, dot) : points;
  const cut = cutToLimits(stem, MAX_ATTACHMENT_NAME_LENGTH - Array.from(ext).length, MAX_DISPLAY_NAME_BYTES - utf8Length(ext)).trimEnd();
  return cut ? cut + ext : fallback;
}

/** `{baseDir}/memory/incoming-files/YYYY-MM-DD/HHMMSS_{session}_{name}`. */
export function buildFilePath(
  baseDir: string,
  mimeType: string | undefined,
  meta: FileSaveMeta,
): { dir: string; filename: string; fullPath: string } {
  const ts = meta.timestamp ?? new Date();
  const dir = join(baseDir, "memory", "incoming-files", localDateFolder(ts));
  const session = sanitize(meta.sessionKey, "session");
  const name = sanitizeAttachmentFilename(meta.filename, mimeType);
  const filename = `${localTimeStamp(ts)}_${session}_${name}`;
  return { dir, filename, fullPath: join(dir, filename) };
}

function describeNotice(notice: SavedFileNotice): string {
    // Every field is bounded before here, so none holds a newline or bracket.
    // The workspace path is validated at startup instead of neutralised: it
    // must name a file that exists.
  const mime = formatMimeToken(notice.mimeType);
  const type = notice.mimeUnknown ? `type unknown, treated as ${mime}` : mime;
  const head = `${notice.filename} (${type}, ${formatBytes(notice.byteSize)})`;
  switch (notice.status) {
    case "saved":
      return `${head} saved to ${notice.savedPath}`;
    case "too-large":
      return `${head} NOT saved — over the ${formatBytes(notice.limitBytes ?? MAX_FILE_BYTES)} limit`;
    case "source-limit":
      return `${head} NOT saved — Telegram does not let a bot download a file over ${formatBytes(notice.limitBytes)}, so it has to come another way (iMessage, the web page, a link) or smaller`;
    case "no-space":
      return `${head} NOT saved — too little free disk space on this machine${notice.freeBytes === undefined ? "" : ` (${formatBytes(notice.freeBytes)} left)`}, and some is always kept free`;
    case "over-day-limit":
      return `${head} NOT saved — this chat has reached its ${formatBytes(notice.limitBytes)} a day of stored files`;
    case "downloading":
      return `${head} NOT here yet — still downloading, it will follow in a separate message once received (if nothing more is said within half an hour, it was lost: ask for it again)`;
    case "storage-disabled":
      return `${head} NOT saved — inbound attachment storage is disabled`;
    case "save-failed":
      return `${head} NOT saved — writing it to disk failed`;
    case "source-unavailable":
      return `${head} NOT saved — the channel never provided a local copy to read`;
    case "source-missing":
      return `${head} NOT saved — the sender attached it but it never downloaded`;
  }
}

/**
 * "Open the path" only when a file has one: without it the agent answers as if
 * it had read the file. A saved video adds what would let the model look
 * inside, or that nothing here can.
 */
export function formatFileMarker(notices: ReadonlyArray<SavedFileNotice>, ffmpeg: () => string | null = findFfmpeg): string {
  if (notices.length === 0) return "";
  const noun = notices.length === 1 ? "a file" : `${notices.length} files`;
  const body = notices.map(describeNotice).join("; ");
  const saved = notices.filter((n) => n.status === "saved" && n.savedPath);
  const video = saved.some((n) => formatMimeToken(n.mimeType).toLowerCase().startsWith("video/"));
  const tail = saved.length > 0
    ? ` Contents not attached to this message — open the path if you need them.${video ? videoHint(ffmpeg() !== null) : ""}`
    : notices.some((n) => n.status === "downloading") ? " There is no path to open yet."
      : " Nothing was stored, so there is no path to open.";
  return `[Sent ${noun}: ${body}.${tail}]`;
}

/**
 * What the sender called each saved file the file markers at the start of a
 * message name, by its stored path: the stored name is ASCII, so only the
 * notice still says it. The name may hold spaces and parentheses, never ";"
 * or "/": it ends at the "(type, size)" before " saved to". Says nothing of
 * which paths may be opened: the web's gates decide that. A typed marker can
 * imitate one, so the name is cleaned again as a sender's is.
 */
export function fileNoticeNames(content: string): Map<string, string> {
  const out = new Map<string, string>();
  const lead = /^(?:\s*\[[^\]]*\])*/.exec(content)?.[0] ?? "";
  for (const match of lead.matchAll(/\[Sent (?:a file|\d+ files)(: [^\]]*)\]/g)) {
    for (const [, name, path] of match[1]?.matchAll(/(?:^:\s*|;\s*)([^;]+?) \([^()]*\) saved to (\/.+?)(?=; |\. Contents |\. Nothing |\.?$)/g) ?? []) {
      if (name !== undefined && path !== undefined) out.set(path, displayAttachmentFilename(name, undefined));
    }
  }
  return out;
}

function videoHint(ffmpeg: boolean): string {
  return ffmpeg
    ? " To look inside a video, extract frames with ffmpeg and read those; its audio track can be extracted the same way and transcribed."
    : " ffmpeg is not installed on this machine, so a video's frames and audio cannot be extracted here.";
}
