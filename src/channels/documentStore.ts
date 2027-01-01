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
import { OPENS } from "../sessions/leading-markers.js";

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

/** Anthropic's PDF cap per request: larger would only be rejected, so it is refused early. */
export const MAX_DOCUMENT_BYTES = 32 * 1024 * 1024;

/** MIME types ingested as `document` attachments and sent as document content blocks. */
const SUPPORTED_DOCUMENT_MIME_TYPES: ReadonlyArray<string> = [
  "application/pdf",
];

export function isSupportedDocumentMime(mimeType: string | undefined): boolean {
  if (!mimeType) return false;
  return SUPPORTED_DOCUMENT_MIME_TYPES.includes(mimeType.toLowerCase());
}

/** The subtype is sender-controlled and unbounded, and ends up in a filename and the notice; 16 clears every real extension. */
const MAX_MIME_EXT_LENGTH = 16;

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

/** No extension, no path; null if nothing usable remains. */
function sanitizeFilenameStem(filename: string | undefined): string | null {
  if (!filename) return null;
  const base = filename.replace(/^.*[\\/]/, "");
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const cleaned = stem.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 60);
  return cleaned.length > 0 ? cleaned : null;
}

/** `{baseDir}/memory/incoming-documents/YYYY-MM-DD/HHMMSS_{session}_{guid8}[_name].{ext}`. */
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

/** `intendedCount`: attachments observed, downloaded or not. `""` when 0. */
export function formatDocumentMarker(intendedCount: number, savedPaths: string[], pendingCount = 0): string {
  if (intendedCount <= 0) return "";
  const noun = intendedCount === 1 ? "a document" : `${intendedCount} documents`;
  return `${OPENS.sent}${noun}${formatSavedAndPending(savedPaths, pendingCount, intendedCount)}]`;
}

/**
 * Null once the body passes `maxBytes`, keeping no more than that and
 * cancelling the stream. Use it as well as any declared size, which can be
 * missing or wrong.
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

/** Never throws: null on failure. */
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
