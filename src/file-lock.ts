import { mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { isEnoent } from "./fs-utils.js";
import { sleepSync } from "./sleep.js";

/** EPERM: it exists under another owner, so alive. */
export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Reclaimed past this even from a live owner here, unless `neverReclaimLiveOwner`. */
const DEFAULT_STALE_MS = 30_000;
/** How long a contender waits for a live holder before giving up. */
const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_POLL_MS = 5;

export interface FileLockOptions {
  /** Past this a lock is reclaimable though its owner might live; a provably dead owner's lock goes at once. */
  staleMs?: number;
  /** Wait budget before `FileLockTimeoutError`. */
  timeoutMs?: number;
  /** A live owner on this host keeps it, and contenders time out instead; others are still judged by age. */
  neverReclaimLiveOwner?: boolean;
  /** Sleep between acquisition attempts. */
  pollMs?: number;
}

/** The lock was held by someone else for the whole wait budget. */
export class FileLockTimeoutError extends Error {
  readonly path: string;
  /** The pid recorded in the lock, when it could be read. */
  readonly holderPid: number | null;
  readonly timeoutMs: number;

  constructor(path: string, timeoutMs: number, holderPid: number | null) {
    super(
      `could not acquire the lock at ${path} within ${timeoutMs}ms`
      + (holderPid === null ? "" : ` (held by pid ${holderPid})`),
    );
    this.name = "FileLockTimeoutError";
    this.path = path;
    this.holderPid = holderPid;
    this.timeoutMs = timeoutMs;
  }
}

interface LockOwner {
  pid: number;
  ts: number;
  host: string;
}

/**
 * Path to nesting depth. A same-process re-entry is a nested call, never a
 * race, and blocking it would self-deadlock: only the outermost frame touches
 * the filesystem.
 */
const heldLocks = new Map<string, number>();

/** Does this process already hold `lockPath` (i.e. would an acquire be a re-entry)? */
export function isFileLockHeldSync(lockPath: string): boolean {
  return (heldLocks.get(lockPath) ?? 0) > 0;
}

/**
 * Cross-process mutual exclusion for a synchronous read-modify-write: rename
 * alone makes a publish indivisible but cannot stop a stale snapshot being
 * published over someone else's.
 *
 * As `withPidFileLock` (src/cli/pidfile.ts): the lock is a directory holding
 * one `owner.<token>`, created only by renaming a prepared directory onto the
 * path (fails on a non-empty one). Reclaiming unlinks an owner entry whose
 * token is unique to that instance, so a reclaimer can never empty a newer
 * lock (the ABA a plain rmdir allows).
 *
 * Throws `FileLockTimeoutError` when a live holder keeps it past the budget.
 */
export function withFileLockSync<T>(lockPath: string, fn: () => T, opts: FileLockOptions = {}): T {
  const depth = heldLocks.get(lockPath) ?? 0;
  if (depth > 0) {
    heldLocks.set(lockPath, depth + 1);
    try {
      return fn();
    } finally {
      const next = (heldLocks.get(lockPath) ?? 1) - 1;
      if (next > 0) heldLocks.set(lockPath, next);
      else heldLocks.delete(lockPath);
    }
  }

  const ownerName = acquire(lockPath, opts);
  heldLocks.set(lockPath, 1);
  try {
    return fn();
  } finally {
    heldLocks.delete(lockPath);
    release(lockPath, ownerName);
  }
}

/** Take the lock, returning the name of this process's owner entry. */
function acquire(lockPath: string, opts: FileLockOptions): string {
  const staleMs = opts.staleMs ?? DEFAULT_STALE_MS;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const pollMs = opts.pollMs ?? DEFAULT_POLL_MS;

  const token = randomUUID();
  const prepared = `${lockPath}.${process.pid}.${token}`;
  const ownerName = `owner.${token}`;
  mkdirSync(dirname(lockPath), { recursive: true });
  mkdirSync(prepared);
  try {
    const owner: LockOwner = { pid: process.pid, ts: Date.now(), host: hostname() };
    writeFileSync(join(prepared, ownerName), `${JSON.stringify(owner)}\n`);
  } catch (err) {
    rmSync(prepared, { recursive: true, force: true });
    throw err;
  }

  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      renameSync(prepared, lockPath);
      return ownerName;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      // ENOTEMPTY (POSIX) / EEXIST (some platforms) both mean "held".
      if (code !== "ENOTEMPTY" && code !== "EEXIST") {
        rmSync(prepared, { recursive: true, force: true });
        throw err;
      }
    }

    const abandoned = abandonedOwner(lockPath, staleMs, opts.neverReclaimLiveOwner === true);
    if (abandoned !== null) {
      let reclaimed = true;
      try {
        unlinkSync(join(lockPath, abandoned.name));
      } catch (err) {
        // ENOENT: someone else got there; retry. Anything else will not fix
        // itself: wait out the deadline rather than spin.
        reclaimed = isEnoent(err);
      }
      // The rename now either replaces the emptied lock or finds a new holder.
      if (reclaimed) continue;
    }

    if (Date.now() >= deadline) {
      rmSync(prepared, { recursive: true, force: true });
      throw new FileLockTimeoutError(lockPath, timeoutMs, holderPid(lockPath));
    }
    sleepSync(pollMs);
  }
}

function release(lockPath: string, ownerName: string): void {
  // This entry's name carries a token only this process knows: after it is gone the
  // (empty) directory is either removed here or atomically replaced by the
  // next contender's rename, which makes the rmdir fail with ENOTEMPTY.
  try { unlinkSync(join(lockPath, ownerName)); } catch { /* reclaimed as abandoned */ }
  try { rmdirSync(lockPath); } catch { /* replaced by a contender, or already gone */ }
}

/**
 * Abandoned: the owner pid is dead (judged only for this host), or the lock is
 * older than `staleMs`, unless `keepLiveOwner` and the owner lives here
 * (stealing is the lost update the lock prevents).
 */
function abandonedOwner(lockPath: string, staleMs: number, keepLiveOwner = false): { name: string; pid: number | null } | null {
  const entry = ownerEntry(lockPath);
  // 0 entries: a reclaim is mid-flight. More than one: garbage this protocol
  // never writes. Neither is decided here: the rename settles it.
  if (entry === null) return null;
  const sameHost = entry.owner !== null && entry.owner.host === hostname();
  if (sameHost && entry.owner !== null) {
    if (!isPidAlive(entry.owner.pid)) return { name: entry.name, pid: entry.owner.pid };
    if (keepLiveOwner) return null;
  }
  let ageMs: number;
  try {
    ageMs = Date.now() - (entry.owner?.ts ?? statSync(lockPath).mtimeMs);
  } catch {
    return null;
  }
  if (ageMs > staleMs) return { name: entry.name, pid: entry.owner?.pid ?? null };
  return null;
}

function holderPid(lockPath: string): number | null {
  return ownerEntry(lockPath)?.owner?.pid ?? null;
}

function ownerEntry(lockPath: string): { name: string; owner: LockOwner | null } | null {
  let names: string[];
  try {
    names = readdirSync(lockPath).filter((n) => n.startsWith("owner."));
  } catch {
    return null;
  }
  const [name, ...others] = names;
  if (name === undefined || others.length > 0) return null;
  return { name, owner: readOwner(join(lockPath, name)) };
}

function readOwner(file: string): LockOwner | null {
  try {
    const data = JSON.parse(readFileSync(file, "utf-8")) as Partial<LockOwner>;
    if (typeof data?.pid !== "number" || !Number.isInteger(data.pid)) return null;
    if (typeof data.ts !== "number" || typeof data.host !== "string") return null;
    return { pid: data.pid, ts: data.ts, host: data.host };
  } catch {
    return null;
  }
}
