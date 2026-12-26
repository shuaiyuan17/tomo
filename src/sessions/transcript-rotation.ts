import { appendFileSync, closeSync, fstatSync, linkSync, openSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import type { SessionMessage } from "./types.js";
import { log } from "../logger.js";

/** Monthly transcript rotation support: month bucketing, the rotation lock, and carrying concurrent appends across the rewrite. */

/**
 * Null, never a throw, for a missing or invalid timestamp: rotation runs on
 * every inbound message. ISO strings from older writers resolve too, or their
 * records would stay in the active file for good.
 */
export function monthOf(timestamp: unknown): string | null {
  if (typeof timestamp === "number") {
    if (!Number.isFinite(timestamp)) return null;
  } else if (typeof timestamp !== "string") {
    return null;
  }
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().slice(0, 7);
}

/** The month the wall clock is in. Never null, unlike `monthOf`. */
export function monthNow(): string {
  return new Date().toISOString().slice(0, 7);
}

/** Ordering guard for rotation crash recovery: prefer the monotonic seq,
 *  fall back to timestamps for legacy messages without one. */
export function isAfterMessage(msg: SessionMessage, last: SessionMessage): boolean {
  if (msg.seq != null && last.seq != null) return msg.seq > last.seq;
  return msg.timestamp > last.timestamp;
}

/**
 * Long on purpose: at a month's turn a busy transcript can be far past the
 * threshold and slow to rewrite. A dead lock held too long only delays an
 * optimization; a live lock taken over destroys data.
 */
const ROTATE_LOCK_STALE_MS = 10 * 60_000;

/** A lock dated further ahead than this is wrong, not imprecise (filesystem and clock differ slightly). */
const ROTATE_LOCK_FUTURE_SKEW_MS = 5_000;

export interface RotationLock {
  release: () => void;
  /** Is the lock on disk still the one we took? Never throws. */
  stillHeld: () => boolean;
}

/**
 * Null skips this pass. Never throws: rotation is an optimization on the
 * inbound path. Staleness is judged by age and identity by a random token, not
 * a pid (recycled, maybe another user's).
 */
export function acquireRotationLock(file: string, key: string): RotationLock | null {
  const lockPath = `${file}.rotate-lock`;
  let token: string;

  try {
    // This acquisition, not this process; inside the try so a crypto failure cannot throw either.
    token = `${process.pid}.${randomUUID()}`;
    if (!createLockFile(lockPath, token) && !takeOverStaleLock(lockPath, token, key)) {
      return null;
    }
    // `wx` proves nobody else created it, not that nobody replaced it since:
    // reading the token back narrows that gap.
    if (!lockHoldsToken(lockPath, token)) {
      log.warn({ key, lockPath }, "Transcript rotation lock was replaced by another rotator; skipping this pass");
      return null;
    }
  } catch (err) {
    log.warn({ err, key }, "Could not take the transcript rotation lock; skipping rotation this pass");
    return null;
  }

  let released = false;
  return {
    stillHeld: () => lockHoldsToken(lockPath, token),
    release: () => {
      if (released) return;
      released = true;
      try {
        // Only if it is still ours: removing a lock we lost would let a third
        // rotator run alongside whoever took it from us.
        if (lockHoldsToken(lockPath, token)) unlinkSync(lockPath);
      } catch { /* already gone or unreadable: not ours to clear */ }
    },
  };
}

/** Create the lock with our token. False on EEXIST; other errors propagate. */
function createLockFile(lockPath: string, token: string): boolean {
  let fd: number;
  try {
    fd = openSync(lockPath, "wx");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
  try {
    writeFileSync(fd, `${token}\n${new Date().toISOString()}\n`);
  } finally {
    closeSync(fd);
  }
  return true;
}

/** Is the lock file on disk the one we created? */
function lockHoldsToken(lockPath: string, token: string): boolean {
  return readLockToken(lockPath) === token;
}

/** First line of a lock file, or null if it cannot be read. */
function readLockToken(lockPath: string): string | null {
  try {
    return readFileSync(lockPath, "utf-8").split("\n")[0] ?? null;
  } catch {
    return null;
  }
}

/**
 * Claimed with a rename, not unlink-then-create: two rotators judging one lock
 * stale would both rotate. A rename has one winner; the loser gets ENOENT.
 */
function takeOverStaleLock(lockPath: string, token: string, key: string): boolean {
  let judged: { age: number; dev: number; ino: number; token: string | null } | null;
  try {
    // Token first, then age: the other order could pair a stale age with a
    // replacement's token, which the claim check would accept.
    const token = readLockToken(lockPath);
    const st = statSync(lockPath);
    judged = { age: Date.now() - st.mtimeMs, dev: st.dev, ino: st.ino, token };
  } catch {
    // Released between the failed create and the stat: nothing to take over.
    judged = null;
  }

  if (judged !== null) {
    const age = judged.age;
    // Fresh and not ours, including slightly negative ages from timestamp
    // granularity.
    if (age >= -ROTATE_LOCK_FUTURE_SKEW_MS && age <= ROTATE_LOCK_STALE_MS) return false;
    if (age < 0) {
      // A lock dated in the future would never age out, stopping rotation for good.
      log.warn({ lockPath, ageMs: age, key }, "Transcript rotation lock is dated in the future; treating it as abandoned");
    } else {
      log.warn({ lockPath, ageMs: age, key }, "Taking over an abandoned transcript rotation lock");
    }

    const claim = `${lockPath}.claimed-${token}`;
    try {
      renameSync(lockPath, claim);
    } catch {
      // Another rotator claimed it first.
      return false;
    }

    // Did we claim the file we judged stale? The token decides: ext4 reuses a
    // freed inode at once, so dev+ino is only a cheap extra.
    let claimed: { dev: number; ino: number; token: string | null } | null = null;
    try {
      const st = statSync(claim);
      claimed = { dev: st.dev, ino: st.ino, token: readLockToken(claim) };
    } catch { /* treated as a mismatch below */ }

    if (!claimed || claimed.token !== judged.token || claimed.dev !== judged.dev || claimed.ino !== judged.ino) {
      log.warn({ lockPath, key }, "Rotation lock was replaced while being taken over; putting it back");
      // Put back with a link: a third rotator may have created its own lock
      // meanwhile, which a rename would replace.
      try {
        linkSync(claim, lockPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") {
          log.warn({ claim, lockPath, key }, "A newer rotation lock appeared meanwhile; the displaced one is abandoned");
        } else {
          log.error({ err, claim, lockPath }, "Could not restore a rotation lock taken over in error");
        }
      }
      try { unlinkSync(claim); } catch { /* best-effort; leaves one stray file */ }
      return false;
    }

    try { unlinkSync(claim); } catch { /* best-effort; leaves one stray file */ }
  }

  return createLockFile(lockPath, token);
}

/**
 * Bytes after the final newline are a line still being written (`partial`), or
 * half of one a failed write left: the cursor advances over complete lines only.
 */
export function readCompleteLinesFromFd(fd: number, offset: number): { text: string; bytesRead: number; partial: boolean } {
  const size = fstatSync(fd).size;
  if (size <= offset) return { text: "", bytesRead: offset, partial: false };
  const buf = Buffer.alloc(size - offset);
  let total = 0;
  while (total < buf.length) {
    const n = readSync(fd, buf, total, buf.length - total, offset + total);
    if (n === 0) break; // EOF earlier than fstat reported
    total += n;
  }
  const lastNl = buf.subarray(0, total).lastIndexOf(0x0a);
  if (lastNl < 0) return { text: "", bytesRead: offset, partial: total > 0 };
  return { text: buf.subarray(0, lastNl + 1).toString("utf-8"), bytesRead: offset + lastNl + 1, partial: total > lastNl + 1 };
}

/** The lock excludes only rotators: an append during rotation (the daemon while the CLI rotates) would be erased by the rename otherwise. */
export function spliceAppendsSince(
  fd: number,
  cursor: number,
  target: string,
  key: string,
): { cursor: number; ok: boolean; partial: boolean } {
  let text: string;
  let bytesRead: number;
  let partial: boolean;
  try {
    ({ text, bytesRead, partial } = readCompleteLinesFromFd(fd, cursor));
  } catch (err) {
    log.warn({ err, key }, "Could not re-read the transcript tail during rotation");
    return { cursor, ok: false, partial: false };
  }
  if (!text) return { cursor, ok: true, partial };
  try {
    appendFileSync(target, text);
  } catch (err) {
    // The caller decides what this means: before the rename it can abandon the
    // rotation and lose nothing; after it, the bytes are gone with the old inode.
    log.error({ err, key, target }, "Could not carry concurrent transcript appends across");
    return { cursor, ok: false, partial };
  }
  log.info({ key, bytes: text.length }, "Carried messages appended during transcript rotation across");
  return { cursor: bytesRead, ok: true, partial };
}
