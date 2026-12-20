import { appendFileSync, closeSync, fstatSync, linkSync, openSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import type { SessionMessage } from "./types.js";
import { log } from "../logger.js";

/**
 * Monthly transcript rotation support: month bucketing, the cross-process
 * rotation lock, and carrying concurrent appends across the rewrite.
 */

/**
 * `YYYY-MM` for a record's timestamp, or null when it has no usable one.
 *
 * `toISOString()` throws on an invalid date, and a record's timestamp may be
 * missing, a string, or out of range (a partial write, a hand edit, an older
 * writer). Rotation runs inside `get()` on every inbound message, so "no month"
 * must be a value, not an exception that stops the session receiving.
 *
 * Parseable strings resolve too: older writers stored ISO timestamps, and
 * rejecting them would keep those records in the active file for good.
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
 * A rotation lock older than this is assumed abandoned (the rotator crashed or
 * was killed while holding it).
 *
 * Long on purpose. Rotation is skipped for the rest of a month once the file is
 * all current, so by the month's turn a busy transcript can be far past the
 * rotate threshold, and a slow disk makes that rewrite slow. A dead lock held
 * too long only delays an optimization; a live lock taken over destroys data
 * (both rotators rename over the transcript). The install step re-checks
 * ownership regardless (see rotateFromSnapshot).
 */
const ROTATE_LOCK_STALE_MS = 10 * 60_000;

/**
 * How far into the future a lock's mtime may sit before it is read as wrong
 * rather than imprecise. A fresh lock can be stamped slightly ahead of
 * `Date.now()` (filesystem timestamps and the clock are different sources);
 * five seconds is far outside that noise and far inside ROTATE_LOCK_STALE_MS.
 */
const ROTATE_LOCK_FUTURE_SKEW_MS = 5_000;

export interface RotationLock {
  release: () => void;
  /** Is the lock on disk still the one we took? Never throws. */
  stillHeld: () => boolean;
}

/**
 * Take the exclusive right to rotate `file`, or return null to skip this pass.
 * The lock is created with `wx`, so the kernel decides who created it.
 *
 * Never throws: `get()` is on the inbound message path and rotation is an
 * optimization, so EACCES, a read-only mount, ENOSPC or EMFILE mean "don't
 * rotate", never "don't receive the message".
 *
 * Staleness is judged by age and identity by a random token, not by a pid
 * liveness check: pids are recycled and the lock may belong to another user's
 * process.
 */
export function acquireRotationLock(file: string, key: string): RotationLock | null {
  const lockPath = `${file}.rotate-lock`;
  let token: string;

  try {
    // Identifies this acquisition, not this process: a pid cannot tell our lock
    // from one the same pid took and lost a moment earlier. Inside the try so
    // a crypto failure cannot throw either.
    token = `${process.pid}.${randomUUID()}`;
    if (!createLockFile(lockPath, token) && !takeOverStaleLock(lockPath, token, key)) {
      return null;
    }
    // `wx` proves nobody else created this file, not that nobody has since
    // replaced it. Reading the token back narrows that to the gap between our
    // write and our read; with the rename-based takeover, losing the lock
    // unnoticed would need a rotator to judge a lock younger than
    // ROTATE_LOCK_STALE_MS stale, which none does.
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
    return readFileSync(lockPath, "utf-8").split("\n")[0];
  } catch {
    return null;
  }
}

/**
 * Replace an abandoned lock with ours, or return false to step aside.
 *
 * Claimed with a rename, not an unlink. Two rotators can both judge the same
 * lock stale; with unlink-then-create the second unlink would delete the
 * first's fresh lock and both would rotate (duplicate archive records, old-inode
 * bytes appended onto the winner's rewritten file). A rename has exactly one
 * winner; the loser gets ENOENT and skips this pass.
 */
function takeOverStaleLock(lockPath: string, token: string, key: string): boolean {
  let judged: { age: number; dev: number; ino: number; token: string | null } | null;
  try {
    // Token first, then age. The file can be replaced between the two reads.
    // In this order a replacement after the token read shows a fresh mtime and
    // we step aside; one after the stat shows as a token mismatch on the claim
    // and is put back. The other order could pair a stale age with the new
    // token, which the claim check would accept.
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
      // Dated in the future (clock skew, a restored backup, a copy that kept
      // its timestamps). Such a lock would never age past the threshold, and
      // rotation for the key would silently stop for good.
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

    // Check that we claimed the file we judged stale: a live rotator may have
    // replaced it between the judgement and the rename, and renaming by path
    // would then have stolen a fresh lock.
    //
    // The token decides, not the inode: ext4 reuses a freed inode at once, so
    // the dead lock and its fresh replacement can share dev+ino. dev+ino is
    // compared as a cheap extra.
    let claimed: { dev: number; ino: number; token: string | null } | null = null;
    try {
      const st = statSync(claim);
      claimed = { dev: st.dev, ino: st.ino, token: readLockToken(claim) };
    } catch { /* treated as a mismatch below */ }

    if (!claimed || claimed.token !== judged.token || claimed.dev !== judged.dev || claimed.ino !== judged.ino) {
      log.warn({ lockPath, key }, "Rotation lock was replaced while being taken over; putting it back");
      // Put back with a link, not a rename: while the live lock sat under the
      // claim name, a third rotator may have created its own at the lock path,
      // and a rename would replace it. A link fails with EEXIST instead. The
      // rotator we displaced then finds its token gone at install time and
      // abandons (rotateFromSnapshot), so the third runs alone either way.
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

/** Does `path` still name the inode `fd` is open on? False on any error. */
export function sameInode(fd: number, path: string): boolean {
  try {
    const a = fstatSync(fd);
    const b = statSync(path);
    return a.dev === b.dev && a.ino === b.ino;
  } catch {
    return false;
  }
}

/**
 * Read `fd` from `offset` up to the last complete line.
 *
 * Bytes after the final newline are a line another process is still writing;
 * rotation must not parse or rewrite half a record, so the cursor advances only
 * over complete lines (as compact.ts does for SDK JSONLs).
 */
export function readCompleteLinesFromFd(fd: number, offset: number): { text: string; bytesRead: number } {
  const size = fstatSync(fd).size;
  if (size <= offset) return { text: "", bytesRead: offset };
  const buf = Buffer.alloc(size - offset);
  let total = 0;
  while (total < buf.length) {
    const n = readSync(fd, buf, total, buf.length - total, offset + total);
    if (n === 0) break; // EOF earlier than fstat reported
    total += n;
  }
  const lastNl = buf.subarray(0, total).lastIndexOf(0x0a);
  if (lastNl < 0) return { text: "", bytesRead: offset };
  return { text: buf.subarray(0, lastNl + 1).toString("utf-8"), bytesRead: offset + lastNl + 1 };
}

/**
 * Copy any complete lines appended to `fd` past `cursor` onto `target`, and
 * report the new cursor and whether everything readable was carried across.
 *
 * This makes rotation safe against a concurrent appender (the lock only
 * excludes other rotators): the daemon appending an inbound message while the
 * CLI rotates is the ordinary case, and the rename would otherwise erase it.
 */
export function spliceAppendsSince(
  fd: number,
  cursor: number,
  target: string,
  key: string,
): { cursor: number; ok: boolean } {
  let text: string;
  let bytesRead: number;
  try {
    ({ text, bytesRead } = readCompleteLinesFromFd(fd, cursor));
  } catch (err) {
    log.warn({ err, key }, "Could not re-read the transcript tail during rotation");
    return { cursor, ok: false };
  }
  if (!text) return { cursor, ok: true };
  try {
    appendFileSync(target, text);
  } catch (err) {
    // The caller decides what this means: before the rename it can abandon the
    // rotation and lose nothing; after it, the bytes are gone with the old inode.
    log.error({ err, key, target }, "Could not carry concurrent transcript appends across");
    return { cursor, ok: false };
  }
  log.info({ key, bytes: text.length }, "Carried messages appended during transcript rotation across");
  return { cursor: bytesRead, ok: true };
}
