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
 * Whether `filename`, as buildImagePath names it
 * (`HHMMSS_<session>_<guid8>.<ext>`, plus the "-N" suffix
 * writeWithoutOverwrite adds on a collision), was filed for one of
 * `sessionKeys` (the meta.sessionKey values the channels pass, e.g.
 * `telegram_<chatId>` or `imessage_<chatGuid>`). The session part must
 * match whole: what follows it is exactly one guid part (at most 8
 * characters, as shortGuid makes it), so chat "123" never matches a file of
 * chat "1234". Compared case-insensitively (handles such as emails).
 */
export function isImageFiledFor(filename: string, sessionKeys: readonly string[]): boolean {
  const rest = /^\d{6}_(.+)$/.exec(filename.toLowerCase())?.[1];
  if (rest === undefined) return false;
  return sessionKeys.some((key) => {
    const segment = `${imageSessionSegment(key).toLowerCase()}_`;
    return rest.startsWith(segment) && /^[a-z0-9._-]{1,8}(?:-\d+)?\.[a-z0-9]+$/.test(rest.slice(segment.length));
  });
}

/**
 * Pattern: `{baseDir}/memory/incoming-images/YYYY-MM-DD/HHMMSS_{session}_{guid8}.{ext}`
 *
 * Exported for testing; channels should prefer {@link saveInboundImage}.
 */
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

/**
 * Format the inline `[Sent an image …]` marker prepended to the user-visible
 * text of an image-bearing channel message. `intendedCount` is the number of
 * image attachments the channel observed (regardless of download success);
 * `savedPaths` lists absolute disk paths for images that were also persisted
 * locally. Returns `""` when `intendedCount === 0`.
 */
export function formatImageMarker(intendedCount: number, savedPaths: string[], unconvertedCount = 0, pendingCount = 0): string {
  if (intendedCount <= 0) return "";
  const noun = intendedCount === 1 ? "an image" : `${intendedCount} images`;
  return `[Sent ${noun}${formatSavedAndPending(savedPaths, pendingCount, intendedCount)}${formatUnconvertedNote(unconvertedCount, intendedCount)}]`;
}

/**
 * The `, saved to: …` / `still downloading` middle of a `[Sent …]` marker.
 *
 * `pendingCount` is the number of the intended attachments whose file was not
 * on disk yet when the message was processed (the sender's device has sent
 * the message row but the attachment is still downloading). The channel
 * delivers those in a separate follow-up message once they land, so the agent
 * is told to expect it rather than seeing a count with nothing behind it.
 */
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

/**
 * Trailing clause for images whose HEIC→JPEG/PNG conversion failed (sips
 * missing, non-zero exit, or killed at its deadline). The fallback attaches the
 * original bytes, which the harness image reader cannot display; without this
 * the agent gets an image it cannot see and no reason why. Waiting longer for
 * the conversion instead would stall the inbound FIFO.
 */
function formatUnconvertedNote(unconvertedCount: number, intendedCount: number): string {
  // Never claim more failures than the marker says were sent.
  unconvertedCount = Math.min(unconvertedCount, intendedCount);
  if (unconvertedCount <= 0) return "";
  const subject = unconvertedCount === 1
    ? "1 attachment could not be converted"
    : `${unconvertedCount} attachments could not be converted`;
  return `; ${subject} from HEIC — the original bytes are attached and may not be readable`;
}

/**
 * Sticker sibling of {@link formatImageMarker}, the iMessage counterpart of
 * the Telegram channel's `describeSticker`. Naming it lets the agent react to
 * it as a sticker rather than a photo and, via the resend hint, send the saved
 * copy back as a native sticker (`STICKER:<path>` accepts a local image path
 * on the iMessage channel). The hint is offered only when a copy was saved.
 */
export function formatStickerMarker(intendedCount: number, savedPaths: string[], unconvertedCount = 0, pendingCount = 0): string {
  if (intendedCount <= 0) return "";
  const noun = intendedCount === 1 ? "a sticker" : `${intendedCount} stickers`;
  const note = formatUnconvertedNote(unconvertedCount, intendedCount);
  const middle = formatSavedAndPending(savedPaths, pendingCount, intendedCount);
  if (savedPaths.length === 0) return `[Sent ${noun}${middle}${note}]`;
  return `[Sent ${noun}${middle}${note}; resend with STICKER:<saved path>]`;
}

/**
 * Locate the EXIF Orientation tag (0x0112) in a JPEG buffer.
 *
 * iPhone photos forwarded through iMessage keep the orientation tag without
 * baking the rotation into pixels, so a portrait photo (orientation=6) appears
 * sideways to readers that ignore EXIF, the model included.
 *
 * Returns the orientation value, the byte offset of the 16-bit value, and the
 * byte order ("BE" for big-endian / Motorola, "LE" for little-endian / Intel),
 * or `null` if no orientation tag is present.
 *
 * Exported for testing; channels should prefer {@link saveInboundImage}.
 */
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

/**
 * Map an EXIF Orientation value to the sips arguments needed to bake the
 * rotation/flip into the pixel data. Returns `null` for value 1 (no-op) or
 * unsupported values.
 *
 * EXIF orientation reference:
 *   1: normal               (no-op)
 *   2: flip horizontal
 *   3: rotate 180°
 *   4: flip vertical
 *   5: transpose            (rotate 90° CCW + flip horizontal)
 *   6: rotate 90° CW
 *   7: transverse           (rotate 90° CW + flip horizontal)
 *   8: rotate 90° CCW
 */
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

/**
 * Patch the EXIF Orientation tag in a JPEG buffer to 1 (in place).
 * Returns true if a tag was found and patched, false otherwise.
 */
function patchOrientationToOne(buffer: Buffer): boolean {
  const found = findExifOrientation(buffer);
  if (!found) return false;
  if (found.endian === "BE") buffer.writeUInt16BE(1, found.valueOffset);
  else buffer.writeUInt16LE(1, found.valueOffset);
  return true;
}

/**
 * Normalize EXIF Orientation on a JPEG buffer: rotate/flip pixels to match
 * the Orientation tag, then patch the tag to 1 so EXIF-aware readers don't
 * double-rotate. macOS-only (uses `sips`). Returns the original buffer
 * unchanged for non-JPEG mime types, orientation=1, or on any failure.
 *
 * Run before both base64-encoding for the model and saving to disk: both must
 * see the same normalized bytes. Never throws.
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
    // This runs on the inbound FIFO, so an unbounded `sips` would stall every
    // later message and hang `quiesce()`. `timeout` makes Node kill the child;
    // the racing deadline bounds the await even if the child cannot be killed.
    // Either way the catch below returns the original bytes.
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

/**
 * Save an inbound image to disk. The caller passes an already-normalized
 * buffer (see {@link normalizeJpegBuffer}): the base64 payload sent to the
 * model must match what is on disk, and only the channel layer sees both.
 *
 * Never throws: errors are logged and `null` is returned so the message flow
 * continues.
 *
 * @returns the absolute path written, or `null` on failure.
 */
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
