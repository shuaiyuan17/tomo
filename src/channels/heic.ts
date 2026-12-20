import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { log } from "../logger.js";
import { inheritedEnv } from "../child-env.js";

/**
 * HEIC/HEIF normalization for inbound iMessage attachments.
 *
 * The imsg channel asks the CLI to convert attachments (`convert_attachments:
 * true`), but that conversion is unreliable: some rows come back as JPEG, others
 * (group photos, for one) as raw HEIC. The harness image reader can't display
 * HEIC, so this module is the channel-side fallback: detect HEIC by mime,
 * extension, or magic bytes and convert with macOS `sips`. The caller picks
 * the target format: PNG when the source carries alpha (iMessage stickers
 * arrive as transparent HEIC, and JPEG would flatten them), JPEG otherwise.
 */

/**
 * Hard deadline on a `sips` conversion. Every `sips` here runs on the strict
 * inbound FIFO (`watchChain` in imsg-rpc.ts), so a `sips` that never exits
 * would stop dispatch in every chat, and `quiesce()`, which awaits the chain,
 * would hang shutdown too.
 *
 * 30s is far beyond a real conversion (tens of ms for a phone photo) and well
 * inside a user's patience for a reply.
 */
export const SIPS_TIMEOUT_MS = 30_000;

/**
 * Shorter deadline for the alpha probe: `sips -g hasAlpha` reads metadata
 * only, so it has no legitimate reason to take seconds, and its result is
 * optional (null just means "assume no alpha").
 */
export const SIPS_PROBE_TIMEOUT_MS = 10_000;

/** Grace between SIGTERM and SIGKILL when a `sips` overruns its deadline. */
const SIPS_KILL_GRACE_MS = 2_000;

/**
 * Arm a deadline on a spawned `sips`. Returns a disarm function to call once
 * the child settles normally.
 *
 * On expiry `onTimeout()` fires first and is expected to settle the caller's
 * promise; then the child is SIGTERMed, and SIGKILLed after a grace. Settling
 * must not depend on the child dying: a process wedged where signals cannot
 * reach it would leave the promise pending forever.
 *
 * Both timers are `unref`'d, so the deadline never holds the daemon open by
 * itself; the ref'd `ChildProcess` handle does, until the child exits, which
 * is why the escalation matters. A `sips` holds the daemon open for at most
 * `timeoutMs + SIPS_KILL_GRACE_MS`.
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
    // Once the deadline has fired, disarming must not cancel the escalation:
    // the disarm that follows `onTimeout` would clear the pending SIGKILL and
    // leave a `sips` that ignored SIGTERM alive forever.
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

// ISO-BMFF `ftyp` brands that mark a HEIF/HEIC still image or sequence. iPhone
// captures typically advertise major brand `heic` with compatible brands
// `mif1`/`miaf`/... ; screenshots and Live Photos can lead with `mif1`/`msf1`.
const HEIC_BRANDS = new Set([
  "heic", "heix", "heim", "heis",
  "hevc", "hevx", "hevm", "hevs",
  "mif1", "msf1", "heif",
]);

/**
 * Sniff HEIF/HEIC from the leading bytes of a file. The ISO base-media `ftyp`
 * box lives at offset 4 (`....ftyp<major_brand><minor_version><compat...>`).
 * The major brand and every compatible brand are matched against the HEIF set
 * so a mislabeled or extension-less attachment is still caught.
 */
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
 * Probe whether an image file carries an alpha channel, via `sips -g
 * hasAlpha`. Returns `true`/`false` on a clean probe, `null` on any failure
 * (sips missing, unreadable file, unparseable output); the caller decides what
 * "unknown" means. Never throws.
 *
 * JPEG cannot carry alpha, so a transparent HEIC (an iMessage sticker, a
 * cut-out subject) converted to JPEG gets a solid background. The probe lets
 * the converter pick PNG for exactly those files without paying PNG's size
 * cost on ordinary photos.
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

/**
 * Convert a HEIC/HEIF file to JPEG or PNG via macOS `sips`, returning the
 * path to a freshly written temp file (caller reads then unlinks it), or
 * `null` on any failure. Spawned with an args array (never a shell string) and
 * never throws: a failed convert leaves the caller free to fall back to the
 * original.
 *
 * Bounded by `timeoutMs` (overridable only so tests need not wait 30s); see
 * `armSipsDeadline`.
 */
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
    // On failure the caller only receives `null` and can't clean up, so a
    // partial output file is unlinked here, best-effort. Settle first, then
    // unlink (fire-and-forget): `unlink` is an unbounded async fs call, and the
    // timeout path must not wait on it.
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
      // A child killed at the deadline exits after the first scrub and may
      // have written outPath in between (it ran up to SIPS_KILL_GRACE_MS
      // longer), so scrub again.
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
