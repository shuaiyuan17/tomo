import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { log } from "../logger.js";
import { SIPS_TIMEOUT_MS } from "./heic.js";
import {
  localDateFolder,
  localTimeStamp,
  sanitize,
  shortGuid,
  writeWithoutOverwrite,
} from "./attachment-write.js";
import { inheritedEnv } from "../child-env.js";
import { OPENS } from "../sessions/leading-markers.js";

/** Largest image read into memory. Above a document's cap: RAW photos and long
 *  screenshots run to tens of megabytes. */
export const MAX_IMAGE_BYTES = 50 * 1024 * 1024;

const execFileP = promisify(execFile);

export interface ImageSaveMeta {
  /** Logical session or chat identifier (e.g. "dm_alex", "tg_12345"). */
  sessionKey?: string;
  /** Upstream attachment identifier (iMessage/chat.db guid, Telegram file_id, etc.). */
  guid?: string;
  /** Defaults to now. */
  timestamp?: Date;
}

/** Filesystem extension (no leading dot) for a MIME type; "bin" when unknown. */
export function mimeToExt(mimeType: string | undefined): string {
  if (!mimeType) return "bin";
  const m = mimeType.toLowerCase();
  if (m === "image/jpeg" || m === "image/jpg") return "jpg";
  if (m === "image/png") return "png";
  if (m === "image/gif") return "gif";
  if (m === "image/webp") return "webp";
  if (m === "image/heic") return "heic";
  if (m === "image/heif") return "heif";
  if (m === "image/bmp") return "bmp";
  if (m === "image/tiff") return "tiff";
  if (m.startsWith("image/")) return m.slice(6).replace(/[^a-z0-9]/g, "") || "bin";
  return "bin";
}

/** The `{session}` part of an inbound image's filename for a given meta.sessionKey. */
export function imageSessionSegment(sessionKey: string): string {
  return sanitize(sessionKey, "session");
}

/**
 * Was `filename` (`HHMMSS_<session>_<guid8>.<ext>`, maybe `-N`) filed for one
 * of `sessionKeys`? The session part must match whole (chat "123" never
 * matches "1234"'s files); case-insensitive.
 */
export function isImageFiledFor(filename: string, sessionKeys: readonly string[]): boolean {
  const rest = /^\d{6}_(.+)$/.exec(filename.toLowerCase())?.[1];
  if (rest === undefined) return false;
  return sessionKeys.some((key) => {
    const segment = `${imageSessionSegment(key).toLowerCase()}_`;
    return rest.startsWith(segment) && /^[a-z0-9._-]{1,8}(?:-\d+)?\.[a-z0-9]+$/.test(rest.slice(segment.length));
  });
}

/** `{baseDir}/memory/incoming-images/YYYY-MM-DD/HHMMSS_{session}_{guid8}.{ext}`. */
export function buildImagePath(
  baseDir: string,
  mimeType: string,
  meta: ImageSaveMeta,
): { dir: string; filename: string; fullPath: string } {
  const ts = meta.timestamp ?? new Date();
  const dir = join(baseDir, "memory", "incoming-images", localDateFolder(ts));
  const session = sanitize(meta.sessionKey, "session");
  const guid = sanitize(shortGuid(meta.guid), "unknown");
  const ext = mimeToExt(mimeType);
  const filename = `${localTimeStamp(ts)}_${session}_${guid}.${ext}`;
  return { dir, filename, fullPath: join(dir, filename) };
}

/** `intendedCount`: attachments observed, downloaded or not. `""` when 0. */
export function formatImageMarker(intendedCount: number, savedPaths: string[], unconvertedCount = 0, pendingCount = 0): string {
  if (intendedCount <= 0) return "";
  const noun = intendedCount === 1 ? "an image" : `${intendedCount} images`;
  return `${OPENS.sent}${noun}${formatSavedAndPending(savedPaths, pendingCount, intendedCount)}${formatUnconvertedNote(unconvertedCount, intendedCount)}]`;
}

/** `pendingCount` still downloading: the agent is told a follow-up message brings them. */
export function formatSavedAndPending(savedPaths: string[], pendingCount: number, intendedCount: number): string {
  // Never claim more pending attachments than the marker says were sent.
  pendingCount = Math.min(Math.max(pendingCount, 0), intendedCount);
  const saved = savedPaths.length === 0 ? "" : `, saved to: ${savedPaths.join(", ")}`;
  if (pendingCount <= 0) return saved;
  const pending = pendingCount === intendedCount
    ? "still downloading"
    : `${pendingCount} still downloading`;
  const sep = saved ? "; " : ", ";
  return `${saved}${sep}${pending} — will follow in a separate message once received`;
}

/** The original HEIC bytes are attached and cannot be displayed: without this the agent sees nothing and no reason why. */
function formatUnconvertedNote(unconvertedCount: number, intendedCount: number): string {
  // Never claim more failures than the marker says were sent.
  unconvertedCount = Math.min(unconvertedCount, intendedCount);
  if (unconvertedCount <= 0) return "";
  const subject = unconvertedCount === 1
    ? "1 attachment could not be converted"
    : `${unconvertedCount} attachments could not be converted`;
  return `; ${subject} from HEIC — the original bytes are attached and may not be readable`;
}

/** Named as a sticker, with a hint to resend the saved copy as one (`STICKER:<path>`) when a copy was saved. */
export function formatStickerMarker(intendedCount: number, savedPaths: string[], unconvertedCount = 0, pendingCount = 0): string {
  if (intendedCount <= 0) return "";
  const noun = intendedCount === 1 ? "a sticker" : `${intendedCount} stickers`;
  const note = formatUnconvertedNote(unconvertedCount, intendedCount);
  const middle = formatSavedAndPending(savedPaths, pendingCount, intendedCount);
  if (savedPaths.length === 0) return `${OPENS.sent}${noun}${middle}${note}]`;
  return `${OPENS.sent}${noun}${middle}${note}; resend with STICKER:<saved path>]`;
}

/** iPhone photos keep the tag without rotating pixels, so a portrait reads sideways to the model. Null when absent. */
export function findExifOrientation(
  buffer: Buffer,
): { orientation: number; valueOffset: number; endian: "BE" | "LE" } | null {
  // JPEG SOI marker FF D8
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;

  let i = 2;
  while (i + 4 <= buffer.length) {
    if (buffer[i] !== 0xff) return null;
    const marker = buffer.readUInt8(i + 1);
    // SOS (0xDA) or EOI: stop scanning
    if (marker === 0xda || marker === 0xd9) return null;
    // Standalone markers without length
    if (marker >= 0xd0 && marker <= 0xd7) {
      i += 2;
      continue;
    }
    const segSize = buffer.readUInt16BE(i + 2);
    if (segSize < 2 || i + 2 + segSize > buffer.length) return null;

    // APP1 with EXIF identifier
    if (marker === 0xe1 && buffer.slice(i + 4, i + 8).toString("ascii") === "Exif") {
      const tiff = i + 10; // skip "Exif\0\0"
      if (tiff + 8 > buffer.length) return null;
      const byteOrder = buffer.slice(tiff, tiff + 2).toString("ascii");
      const endian: "BE" | "LE" = byteOrder === "MM" ? "BE" : "LE";
      const readU16 = (off: number) => endian === "BE" ? buffer.readUInt16BE(off) : buffer.readUInt16LE(off);
      const readU32 = (off: number) => endian === "BE" ? buffer.readUInt32BE(off) : buffer.readUInt32LE(off);

      // Validate magic 42
      if (readU16(tiff + 2) !== 0x002a) return null;
      const ifd0Offset = readU32(tiff + 4);
      const ifd0 = tiff + ifd0Offset;
      if (ifd0 + 2 > buffer.length) return null;
      const nEntries = readU16(ifd0);
      const entriesEnd = ifd0 + 2 + nEntries * 12;
      if (entriesEnd > buffer.length) return null;

      for (let j = 0; j < nEntries; j++) {
        const entry = ifd0 + 2 + j * 12;
        const tag = readU16(entry);
        if (tag === 0x0112) {
          // Orientation: SHORT (type 3), count 1; value lives in the first 2 bytes
          // of the value/offset field (entry + 8).
          const valueOffset = entry + 8;
          const value = readU16(valueOffset);
          return { orientation: value, valueOffset, endian };
        }
      }
      return null;
    }

    i += 2 + segSize;
  }
  return null;
}

/** Null for 1 (no-op) or an unknown value; 5 and 7 are a 90° rotation plus a horizontal flip. */
function orientationToSipsArgs(orientation: number): string[] | null {
  switch (orientation) {
    case 1: return null;
    case 2: return ["-f", "horizontal"];
    case 3: return ["-r", "180"];
    case 4: return ["-f", "vertical"];
    case 5: return ["-r", "90", "-f", "horizontal"];
    case 6: return ["-r", "90"];
    case 7: return ["-r", "90", "-f", "vertical"];
    case 8: return ["-r", "270"];
    default: return null;
  }
}

/** In place; false when there is no tag. */
function patchOrientationToOne(buffer: Buffer): boolean {
  const found = findExifOrientation(buffer);
  if (!found) return false;
  if (found.endian === "BE") buffer.writeUInt16BE(1, found.valueOffset);
  else buffer.writeUInt16LE(1, found.valueOffset);
  return true;
}

/**
 * Rotate pixels to match the tag, then set it to 1 so EXIF-aware readers do
 * not rotate twice (`sips`). Before both base64 and saving: both must see the
 * same bytes. The original back on any failure; never throws.
 */
export async function normalizeJpegBuffer(buffer: Buffer, mimeType: string): Promise<Buffer> {
  const mt = mimeType.toLowerCase();
  if (mt !== "image/jpeg" && mt !== "image/jpg") return buffer;

  const found = findExifOrientation(buffer);
  if (!found || found.orientation === 1) return buffer;

  const sipsArgs = orientationToSipsArgs(found.orientation);
  if (!sipsArgs) {
    log.warn({ orientation: found.orientation, bytes: buffer.length }, "Unsupported EXIF orientation; passing buffer through");
    return buffer;
  }

  const tmpPath = join(tmpdir(), `tomo-norm-${randomUUID()}.jpg`);
  let deadline: NodeJS.Timeout | undefined;
  try {
    await writeFile(tmpPath, buffer);
    // On the inbound FIFO: `timeout` kills the child, the race bounds the await anyway.
    await Promise.race([
      execFileP("sips", [...sipsArgs, tmpPath], { timeout: SIPS_TIMEOUT_MS, killSignal: "SIGKILL", env: inheritedEnv() }),
      new Promise<never>((_, reject) => {
        deadline = setTimeout(
          () => reject(new Error(`sips orientation normalize did not exit within ${SIPS_TIMEOUT_MS + 5_000}ms`)),
          SIPS_TIMEOUT_MS + 5_000,
        );
        deadline.unref?.();
      }),
    ]);
    const rotated = await readFile(tmpPath);
    patchOrientationToOne(rotated);
    log.info({ fromOrientation: found.orientation, bytes: rotated.length }, "Normalized JPEG buffer orientation");
    return rotated;
  } catch (err) {
    log.error({ err, orientation: found.orientation }, "Failed to normalize JPEG buffer; returning original");
    return buffer;
  } finally {
    if (deadline) clearTimeout(deadline);
    await unlink(tmpPath).catch(() => undefined);
  }
}

/** The buffer must already be normalized, so the model's copy matches the disk's. Never throws: null on failure. */
export async function saveInboundImage(
  buffer: Buffer,
  mimeType: string,
  meta: ImageSaveMeta,
  baseDir: string,
): Promise<string | null> {
  try {
    const { dir, filename } = buildImagePath(baseDir, mimeType, meta);
    // Never a plain write (see attachment-write.ts). The returned path is the
    // one written, which is what the marker line must name.
    const written = await writeWithoutOverwrite(dir, filename, buffer);
    if (!written) {
      log.error({ dir, filename }, "Gave up finding a free filename for inbound image");
      return null;
    }
    log.info(
      { path: written, bytes: buffer.length, mimeType },
      "Saved inbound image",
    );
    return written;
  } catch (err) {
    log.error({ err, mimeType, bytes: buffer.length }, "Failed to save inbound image");
    return null;
  }
}
