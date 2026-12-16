import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { log } from "../logger.js";

/**
 * The one place inbound attachment bytes reach the disk.
 *
 * Every inbound path — images (imageStore.ts), documents (documentStore.ts)
 * and any-MIME files (fileStore.ts) — builds a *deterministic* destination
 * name out of a second-resolution timestamp, the session key and a short
 * discriminator. Deterministic means collidable: two attachments in one
 * message land in the same second, in the same chat, and can easily produce
 * the same discriminator (an 8-character prefix of a guid, or nothing at all
 * when the channel supplies no guid).
 *
 * A plain `writeFile` resolves that collision by destroying the first file,
 * and then returns its path — so the marker line handed to the agent reads
 * "[Sent 2 images, saved to: P, P]" while exactly one file exists. The bytes
 * the sender believes were delivered are gone, and nothing anywhere says so.
 *
 * `wx` moves the create-or-fail decision into the kernel, which is what makes
 * this correct rather than merely likely: a `existsSync` check followed by a
 * write is two syscalls with a window between them, and two attachments of the
 * same message are downloaded concurrently.
 *
 * This started life inside fileStore.ts (2026-08-27) and is hoisted here
 * unchanged in behaviour so the two older siblings get the same guarantee.
 */

/*
 * Name-building helpers shared by all three inbound stores. The image store's
 * names are reverse-parsed by isImageFiledFor (web media view), so any change
 * to these formats is a change to that parser's contract too.
 */

/** Zero-padded date/time parts in local timezone. */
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
  // Strip dashes for compactness; first 8 chars is enough to disambiguate within a second.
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
 * Create `dir` and hand `take` one candidate path after another — `filename`,
 * then `stem-1.ext`, `stem-2.ext`, … up to {@link MAX_COLLISION_ATTEMPTS} —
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
      // Ordinary, not exceptional: phones name things IMG_0001 and a message
      // carries several at once. Debug, because the caller logs the path it
      // actually got at info and that is the line worth reading.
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
 *          name was taken. Other filesystem errors propagate — the callers
 *          each have a `catch` that logs and degrades to "not saved".
 */
export async function writeWithoutOverwrite(
  dir: string,
  filename: string,
  buffer: Buffer,
): Promise<string | null> {
  return claimFreeName(dir, filename, async (path) => { await writeFile(path, buffer, { flag: "wx" }); return path; });
}
