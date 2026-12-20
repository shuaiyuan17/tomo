import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { log } from "../logger.js";
import { inheritedEnv } from "../child-env.js";

/**
 * HEIC/HEIF fallback for inbound iMessage attachments: imsg's own conversion
 * sometimes hands back raw HEIC, which the image reader cannot display.
 * Detected by mime, extension or magic bytes; converted with `sips` to PNG
 * when the source has alpha (stickers), JPEG otherwise.
 */

/** Every `sips` here runs on the inbound FIFO: one that never exits would stop every chat and hang shutdown. */
export const SIPS_TIMEOUT_MS = 30_000;

/** Metadata only; null just means "assume no alpha". */
export const SIPS_PROBE_TIMEOUT_MS = 10_000;

/** Grace between SIGTERM and SIGKILL when a `sips` overruns its deadline. */
const SIPS_KILL_GRACE_MS = 2_000;

/**
 * Returns a disarm function. On expiry `onTimeout()` settles the caller first,
 * then SIGTERM, then SIGKILL after a grace: settling must not depend on the
 * child dying. Timers are unref'd; the child handle holds the daemon open for
 * at most `timeoutMs + SIPS_KILL_GRACE_MS`.
 */
function armSipsDeadline(child: ChildProcess, timeoutMs: number, onTimeout: () => void): () => void {
  let fired = false;
  const termTimer = setTimeout(() => {
    fired = true;
    onTimeout();
    try { child.kill("SIGTERM"); } catch { /* already gone */ }
    const killTimer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
    }, SIPS_KILL_GRACE_MS);
    killTimer.unref?.();
  }, timeoutMs);
  termTimer.unref?.();

  return () => {
    // After firing, disarming must not cancel the pending SIGKILL.
    if (fired) return;
    clearTimeout(termTimer);
  };
}

const HEIC_MIME_RE = /^image\/(heic|heif)(-sequence)?$/i;

export function isHeicMimeType(mime: string | undefined): boolean {
  return typeof mime === "string" && HEIC_MIME_RE.test(mime.trim());
}

export function hasHeicExtension(path: string): boolean {
  return /\.(heic|heif)$/i.test(path);
}

// ISO-BMFF `ftyp` brands of a HEIF still image or sequence.
const HEIC_BRANDS = new Set([
  "heic", "heix", "heim", "heis",
  "hevc", "hevx", "hevm", "hevs",
  "mif1", "msf1", "heif",
]);

/** Major and every compatible brand are checked, so a mislabeled or extension-less file is caught. */
export function sniffHeic(buffer: Buffer): boolean {
  if (buffer.length < 12) return false;
  if (buffer.toString("ascii", 4, 8) !== "ftyp") return false;

  const major = buffer.toString("ascii", 8, 12).trim().toLowerCase();
  if (HEIC_BRANDS.has(major)) return true;

  // Compatible brands run from offset 16 up to the ftyp box size.
  const boxSize = buffer.readUInt32BE(0);
  const end = Math.min(boxSize >= 16 ? boxSize : buffer.length, buffer.length);
  for (let off = 16; off + 4 <= end; off += 4) {
    const brand = buffer.toString("ascii", off, off + 4).trim().toLowerCase();
    if (HEIC_BRANDS.has(brand)) return true;
  }
  return false;
}

export function looksLikeHeic(mime: string | undefined, filePath: string, buffer: Buffer): boolean {
  return isHeicMimeType(mime) || hasHeicExtension(filePath) || sniffHeic(buffer);
}

export type HeicTargetFormat = "jpeg" | "png";

/**
 * `sips -g hasAlpha`: null on any failure. Never throws. Lets a transparent
 * HEIC go to PNG without paying PNG's size on ordinary photos.
 */
export function heicHasAlpha(
  srcPath: string,
  timeoutMs: number = SIPS_PROBE_TIMEOUT_MS,
): Promise<boolean | null> {
  return new Promise((resolve) => {
    let stdout = "";
    let settled = false;
    let disarm = () => {};
    const done = (result: boolean | null) => {
      if (settled) return;
      settled = true;
      disarm();
      resolve(result);
    };

    const child = spawn("sips", ["-g", "hasAlpha", srcPath], {
      stdio: ["ignore", "pipe", "ignore"],
      env: inheritedEnv(),
    });
    disarm = armSipsDeadline(child, timeoutMs, () => {
      log.error({ srcPath, timeoutMs }, "sips hasAlpha probe timed out; killing it and assuming no alpha");
      done(null);
    });
    child.stdout?.on("data", (chunk) => { stdout += String(chunk); });
    child.on("error", (err) => {
      log.warn({ err, srcPath }, "sips hasAlpha probe spawn failed");
      done(null);
    });
    child.on("exit", (code) => {
      if (code !== 0) return done(null);
      const hasAlpha = /hasAlpha:\s*(yes|no)/i.exec(stdout)?.[1];
      if (hasAlpha === undefined) {
        log.warn({ srcPath, stdout: stdout.trim().slice(0, 200) }, "sips hasAlpha probe output unparseable");
        return done(null);
      }
      done(hasAlpha.toLowerCase() === "yes");
    });
  });
}

/** A temp file the caller reads and unlinks, or null. Never throws; bounded (see `armSipsDeadline`). */
export function convertHeicImage(
  srcPath: string,
  format: HeicTargetFormat,
  timeoutMs: number = SIPS_TIMEOUT_MS,
): Promise<string | null> {
  const outPath = join(tmpdir(), `tomo-heic-${randomUUID()}.${format === "png" ? "png" : "jpg"}`);
  return new Promise((resolve) => {
    let stderr = "";
    let settled = false;
    let disarm = () => {};
    const done = (result: string | null) => {
      if (settled) return;
      settled = true;
      disarm();
      resolve(result);
    };
    // The caller gets only null, so a partial output is unlinked here, after
    // settling: the timeout path must not wait on `unlink`.
    const scrubOutput = () => { void unlink(outPath).catch(() => undefined); };
    const failWithCleanup = () => {
      done(null);
      scrubOutput();
    };

    const child = spawn("sips", ["-s", "format", format, srcPath, "--out", outPath], {
      stdio: ["ignore", "ignore", "pipe"],
      env: inheritedEnv(),
    });
    // A timeout is a conversion failure like any other: the caller keeps the
    // original bytes and the message is delivered with a note.
    disarm = armSipsDeadline(child, timeoutMs, () => {
      log.error(
        { srcPath, format, timeoutMs },
        "sips HEIC conversion timed out; killing it and keeping original attachment",
      );
      failWithCleanup();
    });
    child.stderr?.on("data", (chunk) => { stderr += String(chunk); });
    child.on("error", (err) => {
      log.error({ err, srcPath, format }, "sips HEIC conversion spawn failed; keeping original attachment");
      failWithCleanup();
    });
    child.on("exit", (code) => {
      // A child killed at the deadline may have written outPath since the first scrub.
      if (settled) {
        scrubOutput();
        return;
      }
      if (code === 0) {
        log.info({ srcPath, outPath, format }, "Converted HEIC attachment");
        done(outPath);
      } else {
        log.error({ srcPath, code, format, stderr: stderr.trim().slice(0, 200) }, "sips HEIC conversion failed; keeping original attachment");
        failWithCleanup();
      }
    });
  });
}
