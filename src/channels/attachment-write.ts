import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { log } from "../logger.js";

/**
 * The one place inbound attachment bytes reach the disk. Store names (second,
 * session, short discriminator) collide when one message brings two
 * attachments, so nothing is overwritten: `wx` (or `link`) leaves the decision
 * to the kernel. isImageFiledFor parses image names back, so these formats are
 * its contract too.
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

/** Not the stores' filename sanitizers, which also strip paths and cap length. */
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
 * Tries `filename`, then `stem-1.ext`, … up to {@link MAX_COLLISION_ATTEMPTS}.
 * `take` must create the path and fail with EEXIST when taken. Null when every
 * name was taken; other errors propagate.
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

/** The path written, or null when every name was taken; other errors propagate. */
export async function writeWithoutOverwrite(
  dir: string,
  filename: string,
  buffer: Buffer,
): Promise<string | null> {
  return claimFreeName(dir, filename, async (path) => { await writeFile(path, buffer, { flag: "wx" }); return path; });
}
