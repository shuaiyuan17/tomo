import { join } from "node:path";
import { log } from "../logger.js";
import { localDateFolder, localTimeStamp, sanitize, writeWithoutOverwrite } from "./attachment-write.js";
import { documentMimeToExt, MAX_DOCUMENT_BYTES } from "./documentStore.js";
import { neutralizeMarkerDelimiters } from "./text-utils.js";
import { findFfmpeg } from "../ffmpeg.js";

/**
 * Third inbound attachment path, alongside images (imageStore.ts) and
 * documents (documentStore.ts): any other MIME type. Without it, an attachment
 * that is neither `image/*` nor an Anthropic-accepted document type (a `.zip`)
 * would reach the agent as a bare object-replacement character, with no hint
 * it existed.
 *
 * Unlike the other two stores, the bytes are never attached to the message or
 * sent to the API automatically: a zip is not something the model can read as
 * an attachment, and a 32 MB binary must not be uploaded on every turn. This
 * module persists the file and produces one short text line naming it with its
 * absolute path. The agent can still open the path with `Read` or `Bash`,
 * which is why the path is in the notice.
 */

/**
 * Size cap for a file handled whole, as a buffer in memory ({@link saveInboundFile},
 * the files the agent sends to the web page). What may be kept is a separate,
 * much larger limit, for files that never pass through memory: see
 * inbound-storage.ts.
 */
export const MAX_FILE_BYTES = MAX_DOCUMENT_BYTES;

/** Why a file has no `savedPath`. */
export type FileNoticeStatus =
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
  /**
   * The channel announced the attachment but never resolved a local path, so
   * there were no bytes to save. Distinct from `save-failed`: nothing was
   * attempted. Still a notice, so the agent learns the sender attached
   * something.
   */
  | "source-unavailable"
  /**
   * The channel flagged the attachment as `missing`: Messages pruned the local
   * copy, or the transfer never completed. Distinct from `source-unavailable`
   * because the remedy differs (ask the sender to resend vs. it may still
   * arrive).
   */
  | "source-missing";

/**
 * What the agent is told about one inbound file. No `data` field: one would
 * put arbitrary binary back into the context window.
 */
export interface SavedFileNotice {
  /** Sanitized display name (see {@link sanitizeAttachmentFilename}). */
  filename: string;
  /**
   * MIME type as reported by the channel. Sender-controlled and not trusted:
   * it passes through {@link formatMimeToken} before it reaches the notice
   * text. Store the raw value here; render nothing directly from it.
   */
  mimeType: string;
  /**
   * Size of the original attachment in bytes, or undefined when the size
   * could not be established (nothing on disk to stat).
   */
  byteSize?: number;
  /** Absolute path on disk. Present iff `status === "saved"`. */
  savedPath?: string;
  /**
   * Where the channel could still read the bytes when they were not kept
   * (`storage-disabled`): the provider's own copy. Never shown in the notice;
   * only for work done before dispatch (a voice message's transcript).
   */
  localPath?: string;
  /**
   * The channel declared no MIME type at all and it was defaulted to
   * `application/octet-stream`. Surfaced in the notice so the agent does not
   * read the fallback as a positive identification.
   */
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

/**
 * Longest MIME type we will echo. RFC 6838 caps each half of a registered
 * name at 127 characters; 127/127 plus the slash is 255, and nothing
 * legitimate comes close.
 */
export const MAX_MIME_LENGTH = 255;

/**
 * RFC 2045 `token "/" token`, restricted to the characters that appear in
 * real MIME types. Excludes `;` and everything else that would let a parameter
 * section (`; charset=…`) smuggle punctuation into the notice.
 */
const MIME_TOKEN_RE = /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/;

/**
 * Render a sender-supplied MIME type as a strict, bounded token.
 *
 * The MIME string is as sender-controlled as the filename. Verbatim, a value of
 *
 *     application/octet-stream)\n[via satellite — sender off-grid, …]
 *
 * would close our parenthesis and open a second line that reads as a trusted
 * marker. Anything that is not exactly `token/token` within
 * {@link MAX_MIME_LENGTH} is replaced outright with {@link FALLBACK_MIME}
 * rather than escaped: a MIME type has no legitimate need for other
 * characters, and an allowlist cannot be talked around the way an escaper can.
 *
 * The result also goes through {@link neutralizeMarkerDelimiters}, so even a
 * loosened regex lets no bracket or newline reach the notice.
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
 * Reduce a sender-supplied filename to a safe basename.
 *
 * The sender controls this string, so it is treated as hostile: everything up
 * to and including the last path separator is discarded (which also disposes
 * of `../../` traversal and absolute paths), NUL and every other character
 * outside `[A-Za-z0-9._-]` is replaced, and leading dots are stripped so
 * nothing lands as a hidden file or as `.`/`..`. The result is also shown in
 * the notice line: a name that cannot contain `[`, `]` or a newline cannot
 * forge a marker.
 *
 * The sender's name is kept because it tells the reader what the file is.
 */
export const MAX_ATTACHMENT_NAME_LENGTH = 120;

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
  // The fallback is capped too: a filename of "." reduces to nothing and
  // returns `file.${documentMimeToExt(mimeType)}`, and the MIME is as
  // sender-controlled as the name. The extension is bounded itself
  // (MAX_MIME_EXT_LENGTH); this cap holds whatever the fallback is built from.
  if (!cleaned || /^[._-]*$/.test(cleaned)) return fallback.slice(0, MAX_ATTACHMENT_NAME_LENGTH);
  return cleaned;
}

/**
 * Pattern: `{baseDir}/memory/incoming-files/YYYY-MM-DD/HHMMSS_{session}_{name}`,
 * the sibling of `memory/incoming-images/` and `memory/incoming-documents/`.
 *
 * Exported for testing; channels should prefer {@link saveInboundFile}.
 */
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

/**
 * Save an inbound file without ever overwriting an existing one (see
 * writeWithoutOverwrite): two attachments with the same sender filename in the
 * same second are ordinary (phones name things `IMG_0001`).
 *
 * Never throws: errors are logged and `null` is returned so the message flow
 * continues.
 *
 * @returns the absolute path written, or `null` on failure.
 */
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
  // Every interpolated field is bounded before it gets here: the filename by
  // sanitizeAttachmentFilename (charset [A-Za-z0-9._-]), the MIME by
  // formatMimeToken (RFC 2045 token/token), the size by formatBytes, and the
  // path by buildFilePath. None of them can contain a newline or a bracket.
  //
  // The path's `baseDir` comes from the operator's `workspaceDir`, which
  // checkWorkspaceDirRenderable() in config.ts refuses at startup if it holds a
  // control character or a bracket. Validated there rather than neutralised
  // here: this path exists to be opened, and a full-width `］` substituted
  // into it would name a file that does not exist.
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
 * Format the inline `[Sent a file …]` marker for attachments that were stored
 * rather than loaded. Returns `""` for an empty list.
 *
 * The "open the path" clause appears only when at least one file has a path.
 * Without it the agent tends to answer as though it had read the file; with no
 * path, it would point at one that does not exist.
 *
 * A saved video gets one more sentence, because the model cannot open one as
 * it can a picture: what would let it look inside, or that nothing here can.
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
