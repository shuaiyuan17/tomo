import { join } from "node:path";
import { log } from "../logger.js";
import { localDateFolder, localTimeStamp, sanitize, writeWithoutOverwrite } from "./attachment-write.js";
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
  /** Sanitized display name (see {@link sanitizeAttachmentFilename}). */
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
 * Hostile input: everything up to the last separator goes (traversal and
 * absolute paths with it), anything outside `[A-Za-z0-9._-]` is replaced and
 * leading dots stripped. Shown in the notice, so no bracket or newline can
 * forge a marker; kept because it says what the file is.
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

/** Never overwrites (`IMG_0001` twice in a second is ordinary) and never throws: null on failure. */
export async function saveInboundFile(
  buffer: Buffer,
  mimeType: string | undefined,
  meta: FileSaveMeta,
  baseDir: string,
): Promise<string | null> {
  try {
    const { dir, filename } = buildFilePath(baseDir, mimeType, meta);
    const written = await writeWithoutOverwrite(dir, filename, buffer);
    if (!written) {
      log.error({ dir, filename }, "Gave up finding a free filename for inbound file");
      return null;
    }
    log.info(
      { path: written, bytes: buffer.length, mimeType },
      "Saved inbound file",
    );
    return written;
  } catch (err) {
    log.error({ err, mimeType, bytes: buffer.length }, "Failed to save inbound file");
    return null;
  }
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

function videoHint(ffmpeg: boolean): string {
  return ffmpeg
    ? " To look inside a video, extract frames with ffmpeg and read those; its audio track can be extracted the same way and transcribed."
    : " ffmpeg is not installed on this machine, so a video's frames and audio cannot be extracted here.";
}
