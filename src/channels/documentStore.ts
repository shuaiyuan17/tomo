import { join } from "node:path";
import { log } from "../logger.js";
import {
  localDateFolder,
  localTimeStamp,
  sanitize,
  shortGuid,
  writeWithoutOverwrite,
} from "./attachment-write.js";
import { formatSavedAndPending } from "./imageStore.js";

export interface DocumentSaveMeta {
  /** Logical session or chat identifier (e.g. "dm_alex", "tg_12345"). */
  sessionKey?: string;
  /** Upstream attachment identifier (iMessage/chat.db guid, Telegram file_id, etc.). */
  guid?: string;
  /** Original filename if provided by the channel. */
  filename?: string;
  /** Defaults to now. */
  timestamp?: Date;
}

/**
 * Anthropic's PDF input cap is 32 MB per request: a larger attachment would
 * only be rejected by the API, so it is refused early, which also bounds
 * memory and disk use.
 */
export const MAX_DOCUMENT_BYTES = 32 * 1024 * 1024;

/** MIME types ingested as `document` attachments and sent as document content blocks. */
export const SUPPORTED_DOCUMENT_MIME_TYPES: ReadonlyArray<string> = [
  "application/pdf",
];

export function isSupportedDocumentMime(mimeType: string | undefined): boolean {
  if (!mimeType) return false;
  return SUPPORTED_DOCUMENT_MIME_TYPES.includes(mimeType.toLowerCase());
}

/**
 * Longest extension derived from a MIME subtype. The subtype is
 * sender-controlled and unbounded (`text/` + 100 KB of letters survives the
 * `[^a-z0-9]` strip), and the result is used in an on-disk filename and, via
 * `sanitizeAttachmentFilename`'s fallback, in the notice shown to the model.
 * Sixteen clears every real extension.
 */
export const MAX_MIME_EXT_LENGTH = 16;

/** Filesystem extension (no leading dot) for a MIME type; "bin" when unknown. */
export function documentMimeToExt(mimeType: string | undefined): string {
  if (!mimeType) return "bin";
  const m = mimeType.toLowerCase();
  if (m === "application/pdf") return "pdf";
  if (m === "text/plain") return "txt";
  if (m === "text/markdown") return "md";
  if (m === "text/csv") return "csv";
  if (m === "application/json") return "json";
  if (m.startsWith("application/") || m.startsWith("text/")) {
    const sub = m.split("/")[1] ?? "";
    return sub.replace(/[^a-z0-9]/g, "").slice(0, MAX_MIME_EXT_LENGTH) || "bin";
  }
  return "bin";
}

/**
 * Sanitize a user-supplied filename to a safe basename (no extension, no path
 * traversal). Returns null if nothing usable remains.
 */
function sanitizeFilenameStem(filename: string | undefined): string | null {
  if (!filename) return null;
  const base = filename.replace(/^.*[\\/]/, "");
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const cleaned = stem.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 60);
  return cleaned.length > 0 ? cleaned : null;
}

/**
 * Pattern: `{baseDir}/memory/incoming-documents/YYYY-MM-DD/HHMMSS_{session}_{guid8}[_name].{ext}`
 *
 * Exported for testing; channels should prefer {@link saveInboundDocument}.
 */
export function buildDocumentPath(
  baseDir: string,
  mimeType: string,
  meta: DocumentSaveMeta,
): { dir: string; filename: string; fullPath: string } {
  const ts = meta.timestamp ?? new Date();
  const dir = join(baseDir, "memory", "incoming-documents", localDateFolder(ts));
  const session = sanitize(meta.sessionKey, "session");
  const guid = sanitize(shortGuid(meta.guid), "unknown");
  const ext = documentMimeToExt(mimeType);
  const stem = sanitizeFilenameStem(meta.filename);
  const namePart = stem ? `_${stem}` : "";
  const filename = `${localTimeStamp(ts)}_${session}_${guid}${namePart}.${ext}`;
  return { dir, filename, fullPath: join(dir, filename) };
}

/**
 * Format the inline `[Sent a document …]` marker prepended to the user-visible
 * text of a document-bearing channel message. `intendedCount` is the number of
 * document attachments the channel observed (regardless of download success);
 * `savedPaths` lists absolute disk paths for documents that were also persisted
 * locally. Returns `""` when `intendedCount === 0`.
 */
export function formatDocumentMarker(intendedCount: number, savedPaths: string[], pendingCount = 0): string {
  if (intendedCount <= 0) return "";
  const noun = intendedCount === 1 ? "a document" : `${intendedCount} documents`;
  return `[Sent ${noun}${formatSavedAndPending(savedPaths, pendingCount, intendedCount)}]`;
}

/**
 * Read a `fetch` response body into a Buffer with a hard size cap. Returns
 * `null` once the body grows past `maxBytes`: chunks are kept only up to the
 * cap, so a malicious or mis-declared payload cannot exhaust memory, and the
 * stream is cancelled so the socket is freed promptly.
 *
 * Use this in addition to any declared size (Telegram's `file_size`, an
 * attachment row's byte size, `Content-Length`), which can be missing or wrong.
 */
export async function readBodyWithCap(
  res: Response,
  maxBytes: number,
): Promise<Buffer | null> {
  if (!res.body) {
    // No streaming body: arrayBuffer with a post-check.
    const buf = Buffer.from(await res.arrayBuffer());
    return buf.length > maxBytes ? null : buf;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch { /* best-effort */ }
        return null;
      }
      chunks.push(value);
    }
  } finally {
    try { reader.releaseLock(); } catch { /* best-effort */ }
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)));
}

/**
 * Save an inbound document to disk. Never throws: errors are logged and `null`
 * is returned so the message flow continues.
 *
 * @returns the absolute path written, or `null` on failure.
 */
export async function saveInboundDocument(
  buffer: Buffer,
  mimeType: string,
  meta: DocumentSaveMeta,
  baseDir: string,
): Promise<string | null> {
  try {
    const { dir, filename } = buildDocumentPath(baseDir, mimeType, meta);
    // Never a plain write (see attachment-write.ts). The path returned is the
    // path written, not the path attempted.
    const written = await writeWithoutOverwrite(dir, filename, buffer);
    if (!written) {
      log.error({ dir, filename }, "Gave up finding a free filename for inbound document");
      return null;
    }
    log.info(
      { path: written, bytes: buffer.length, mimeType },
      "Saved inbound document",
    );
    return written;
  } catch (err) {
    log.error({ err, mimeType, bytes: buffer.length }, "Failed to save inbound document");
    return null;
  }
}
