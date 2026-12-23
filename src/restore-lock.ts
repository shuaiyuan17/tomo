import { linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isPidAlive } from "./file-lock.js";
import { isEnoent } from "./fs-utils.js";

/**
 * One restore at a time on a Tomo home (`tomo backup restore`), and how
 * anything else that would write there while one runs can tell: the CLI takes
 * the lock, an installer only looks.
 */

/** The lock is held by a restore that is still running. */
export class RestoreLockHeldError extends Error {
  readonly lockPath: string;
  readonly holderPid: number | null;

  constructor(lockPath: string, holderPid: number | null) {
    super(
      `another restore is in progress${holderPid === null ? "" : ` (pid ${holderPid})`}; `
      + `if it is not, remove ${lockPath}`,
    );
    this.name = "RestoreLockHeldError";
    this.lockPath = lockPath;
    this.holderPid = holderPid;
  }
}

/** The file {@link acquireRestoreLock} holds, in the Tomo home. */
export function restoreLockPath(dir: string): string {
  return join(dir, "restore.lock");
}

/** Looks only. Null: no lock file, or its pid is gone. A file with no readable pid throws (a restore writes its pid first). */
export function liveRestorePid(dir: string, isAlive: (pid: number) => boolean = isPidAlive): number | null {
  const path = restoreLockPath(dir);
  let text: string;
  try {
    text = readFileSync(path, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`cannot read ${path} (${(err as Error).message})`, { cause: err });
  }
  const pid = /^\d+$/.test(text.trim()) ? Number.parseInt(text.trim(), 10) : Number.NaN;
  if (!Number.isInteger(pid) || pid <= 0) throw new Error(`${path} does not hold a restore's pid`);
  return isAlive(pid) ? pid : null;
}

/**
 * Serializes restores on one `~/.tomo` (the sweep would undo another's
 * mid-swap state). The lock is `link`ed from a private file holding the pid,
 * so it is never visible without one. Stale by pid, not age; a recycled pid
 * refuses. A takeover happens under a claim lock of the same construction,
 * re-reading the verdict; the claim itself is never taken over.
 */
export function acquireRestoreLock(
  dir: string,
  io: { pid?: number; isAlive?: (pid: number) => boolean } = {},
): () => void {
  const lockPath = restoreLockPath(dir);
  const pid = io.pid ?? process.pid;
  const isAlive = io.isAlive ?? isPidAlive;
  mkdirSync(dir, { recursive: true });

  const release = (): void => {
    try {
      if (readLockPid(lockPath) === pid) unlinkSync(lockPath);
    } catch { /* already gone */ }
  };

  if (linkLock(lockPath, pid)) return release;

  const holder = readLockPid(lockPath);
  if (holder !== null && isAlive(holder)) throw new RestoreLockHeldError(lockPath, holder);

  // Held for microseconds, so a leftover claim means a taker died in it; the refusal names it.
  const claimPath = `${lockPath}.claim`;
  if (!linkLock(claimPath, pid)) throw new RestoreLockHeldError(claimPath, readLockPid(claimPath));
  try {
    const now = readLockPid(lockPath);
    if (now !== holder && now !== null && isAlive(now)) throw new RestoreLockHeldError(lockPath, now);
    try {
      unlinkSync(lockPath);
    } catch { /* already gone */ }
    // Someone linking fresh between the unlink and this is a legitimate holder.
    if (!linkLock(lockPath, pid)) throw new RestoreLockHeldError(lockPath, readLockPid(lockPath));
  } finally {
    try {
      if (readLockPid(claimPath) === pid) unlinkSync(claimPath);
    } catch { /* already gone */ }
  }
  return release;
}

/** Atomically, only if absent: private file, `link`, unlink. */
function linkLock(target: string, pid: number): boolean {
  const mine = `${target}.${pid}`;
  writeFileSync(mine, `${pid}\n`);
  try {
    linkSync(mine, target);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  } finally {
    try {
      unlinkSync(mine);
    } catch { /* nothing to do */ }
  }
}

/** Null: no lock file, or one with no pid in it. One that cannot be read may be a live restore's, so it is refused as held. */
function readLockPid(lockPath: string): number | null {
  let text: string;
  try {
    text = readFileSync(lockPath, "utf-8");
  } catch (err) {
    if (isEnoent(err)) return null;
    throw new RestoreLockHeldError(lockPath, null);
  }
  const n = Number.parseInt(text.trim(), 10);
  return Number.isInteger(n) && n > 0 ? n : null;
}
