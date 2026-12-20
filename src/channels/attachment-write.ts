import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { log } from "../logger.js";

/**
 * The one place inbound attachment bytes reach the disk.
 *
 * Every inbound store (images, documents, any-MIME files) builds a
 * deterministic destination name from a second-resolution timestamp, the
 * session key and a short discriminator. Deterministic means collidable: two
 * attachments of one message land in the same second, in the same chat, and
 * can share a discriminator (an 8-character guid prefix, or nothing when the
 * channel supplies no guid). A plain `writeFile` would destroy the first file
 * and return its path twice, so the marker would name one file twice.
 *
 * `wx` puts the create-or-fail decision in the kernel: an `existsSync` check
 * then a write leaves a window, and two attachments of the same message are
 * downloaded concurrently.
 *
 * The name-building helpers below are shared by all three stores. The image
 * store's names are reverse-parsed by isImageFiledFor (web media view), so a
 * change to these formats changes that parser's contract too.
 */

function pad(n: number, width = 2): string {
  return String(n).padStart(width, "0");
}

/** `YYYY-MM-DD` in local time: the per-day folder an attachment is filed under. */
export function localDateFolder(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** `HHMMSS` in local time: the leading part of an attachment's filename. */
export function localTimeStamp(d: Date): string {
  return `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

/**
 * Replace every character outside `[A-Za-z0-9._-]` with `_`; `fallback` when
 * `part` is undefined or empty. Not the same rules as the stores' filename
 * sanitizers (sanitizeFilenameStem / sanitizeAttachmentFilename), which also
 * strip paths and cap length.
 */
export function sanitize(part: string | undefined, fallback: string): string {
  if (!part) return fallback;
  const cleaned = part.replace(/[^A-Za-z0-9._-]/g, "_");
  return cleaned.length > 0 ? cleaned : fallback;
}

/** First 8 dash-free characters of an upstream guid, or "unknown". */
export function shortGuid(guid: string | undefined): string {
  if (!guid) return "unknown";
  const compact = guid.replace(/-/g, "");
  return compact.slice(0, 8) || "unknown";
}

/** How many `name-1`, `name-2`, … variants to try before giving up. */
export const MAX_COLLISION_ATTEMPTS = 50;

/** Split "a.tar.gz" into ["a.tar", ".gz"]; a leading-dot-free name is assumed. */
export function splitExt(filename: string): [string, string] {
  const dot = filename.lastIndexOf(".");
  if (dot <= 0) return [filename, ""];
  return [filename.slice(0, dot), filename.slice(dot)];
}

/**
 * Create `dir` and hand `take` one candidate path after another (`filename`,
 * then `stem-1.ext`, `stem-2.ext`, … up to {@link MAX_COLLISION_ATTEMPTS})
 * until one is free. `take` must create the path and fail with EEXIST when it
 * is taken (`wx`, `link`), so an existing file is never overwritten.
 *
 * @returns what `take` returned, or `null` if every candidate name was taken.
 *          Other filesystem errors propagate.
 */
export async function claimFreeName<T>(dir: string, filename: string, take: (path: string) => Promise<T>): Promise<T | null> {
  await mkdir(dir, { recursive: true });
  const [stem, ext] = splitExt(filename);

  for (let attempt = 0; attempt <= MAX_COLLISION_ATTEMPTS; attempt++) {
    const candidate = join(dir, attempt === 0 ? filename : `${stem}-${attempt}${ext}`);
    try {
      return await take(candidate);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      // Ordinary (phones name things IMG_0001). Debug: the caller logs the path
      // it got at info.
      log.debug({ candidate }, "Inbound attachment name already taken; trying the next one");
    }
  }

  return null;
}

/**
 * Write `buffer` into `dir` under `filename` or the next free variant of it
 * (see {@link claimFreeName}).
 *
 * @returns the absolute path actually written, or `null` if every candidate
 *          name was taken. Other filesystem errors propagate; the callers
 *          each log and degrade to "not saved".
 */
export async function writeWithoutOverwrite(
  dir: string,
  filename: string,
  buffer: Buffer,
): Promise<string | null> {
  return claimFreeName(dir, filename, async (path) => { await writeFile(path, buffer, { flag: "wx" }); return path; });
}
