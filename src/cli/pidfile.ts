import {
  closeSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmdirSync, rmSync, statSync,
  unlinkSync, writeFileSync, writeSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { defaultRuntimePaths } from "../runtime-paths.js";
import { isPidAlive } from "../file-lock.js";
import { isEnoent } from "../fs-utils.js";
import { sleep, sleepSync } from "../sleep.js";

const PID_FILE = defaultRuntimePaths.pidFile;

/** For every stop: a graceful one can take tens of seconds, and a short deadline would advise `kill -9`. */
export const DAEMON_STOP_TIMEOUT_MS = 60_000;

/** The one liveness predicate: EPERM means alive, so never add a local copy that treats every error as dead. */
export { isPidAlive };

/** Start time and argv from `ps`, null when unavailable: a recycled pid started later, so it tells them apart. */
export function processIdentity(pid: number): string | null {
  return ps(pid, "lstart=,command=");
}

/** `lstart` follows TZ and locale, so this pins them for callers with another environment. */
function stableIdentity(pid: number): string | null {
  return ps(pid, "lstart=,command=", true);
}

function ps(pid: number, columns: string, stable = false): string | null {
  try {
    // -ww: COLUMNS does not cut the command off.
    const res = spawnSync("ps", [...(stable ? ["-ww"] : []), "-o", columns, "-p", String(pid)], {
      encoding: "utf-8",
      timeout: 5_000,
      ...(stable ? { env: { ...process.env, TZ: "UTC", LC_ALL: "C" } } : {}),
    });
    if (res.status !== 0 || !res.stdout) return null;
    const line = res.stdout.trim().replace(/\s+/g, " ");
    return line || null;
  } catch {
    return null;
  }
}

/** What a pid file says. `identity` is null for files written before this format. */
export interface PidFileRecord {
  pid: number;
  identity: string | null;
  /** {@link stableIdentity}; absent in files written before it was recorded. */
  stable?: string;
}

/** A pid file's text. Line 2 is what a CLI from before line 3 compares, so a downgrade still finds the daemon. */
function pidFileText(pid: number): string {
  return `${pid}\n${processIdentity(pid) ?? ""}\n${stableIdentity(pid) ?? ""}\n`;
}

function parsePidFile(raw: string): PidFileRecord | null {
  const [pidLine, identityLine, stableLine] = raw.split("\n").map((line) => line.trim());
  const pid = Number(pidLine);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  return { pid, identity: identityLine || null, ...(stableLine ? { stable: stableLine } : {}) };
}

/** Pid, then optional identity, then optional stable identity; the pid alone on line 1 for older readers. */
export function readPidFileRecord(pidFile: string = PID_FILE): PidFileRecord | null {
  let raw: string;
  try {
    raw = readFileSync(pidFile, "utf-8");
  } catch {
    return null;
  }
  return parsePidFile(raw);
}

/** For a caller about to replace it: an unreadable file throws, as it may name a live daemon. */
function readPidFileToReplace(pidFile: string): PidFileRecord | null {
  let raw: string;
  try {
    raw = readFileSync(pidFile, "utf-8");
  } catch (err) {
    if (isEnoent(err)) return null;
    throw err;
  }
  return parsePidFile(raw);
}

/** Only a missing file or a provably gone process says no; unreadable answers yes (fails closed). */
export function daemonMayBeRunning(pidFile: string = PID_FILE): boolean {
  let raw: string;
  try {
    raw = readFileSync(pidFile, "utf-8");
  } catch (err) {
    return !isEnoent(err);
  }
  const record = parsePidFile(raw);
  return record === null || isRecordedProcessLive(record);
}

/** Plain liveness when no identity was recorded or `ps` cannot answer. */
export function isRecordedProcessLive(record: PidFileRecord): boolean {
  if (!isPidAlive(record.pid)) return false;
  if (record.stable !== undefined) {
    const current = stableIdentity(record.pid);
    return current === null || current === record.stable;
  }
  if (record.identity === null) return true;
  const current = processIdentity(record.pid);
  if (current === null || current === record.identity) return true;
  // A file from before the stable line, perhaps written under another time
  // zone or locale: its start time can't be compared, its command can.
  return [false, true].some((stable) => {
    const command = ps(record.pid, "command=", stable);
    return command === null || record.identity!.endsWith(` ${command}`);
  });
}

/** True iff it exited: `kill` returns when queued. Plain liveness (no `ps` per poll); callers confirm identity once at the end. */
export async function waitForExit(
  pid: number,
  timeoutMs = DAEMON_STOP_TIMEOUT_MS,
  pollMs = 100,
  alive: (p: number) => boolean = isPidAlive,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (!alive(pid)) return true;
    if (Date.now() >= deadline) return !alive(pid);
    await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())));
  }
}

/**
 * Throws when still the recorded daemon after `timeoutMs`. Never unlinks the
 * pid file: during a graceful shutdown that would let a second daemon start.
 */
export async function stopRecordedDaemon(
  pidFile: string = PID_FILE,
  deps: {
    kill?: (pid: number, signal: NodeJS.Signals) => void;
    wait?: (pid: number, timeoutMs: number) => Promise<boolean>;
    timeoutMs?: number;
  } = {},
): Promise<{ pid: number; stopped: boolean } | null> {
  const record = readPidFileRecord(pidFile);
  if (record === null || !isRecordedProcessLive(record)) return null;
  const kill = deps.kill ?? ((pid, signal) => { process.kill(pid, signal); });
  const wait = deps.wait ?? ((pid, t) => waitForExit(pid, t));
  const timeoutMs = deps.timeoutMs ?? DAEMON_STOP_TIMEOUT_MS;
  try { kill(record.pid, "SIGTERM"); } catch { /* raced away; the wait settles it */ }
  if (await wait(record.pid, timeoutMs)) return { pid: record.pid, stopped: true };
  // Cheap poll timed out; confirm identity once before calling it wedged.
  if (!isRecordedProcessLive(record)) return { pid: record.pid, stopped: true };
  throw new Error(
    `Tomo (PID ${record.pid}) is still running ${Math.round(timeoutMs / 1000)}s after SIGTERM. `
    + `It may be finishing an in-flight turn — check \`tomo logs -f\`, or force it with: kill -9 ${record.pid}`,
  );
}

/** Below this age plain liveness is trusted (`ps` is too costly per poll); past it, identity too. */
const LOCK_IDENTITY_CHECK_AGE_MS = 10_000;
/** How long a contender waits for the lock before giving up. */
const LOCK_WAIT_MS = 5_000;
const LOCK_POLL_MS = 5;

function lockDirFor(pidFile: string): string {
  return `${pidFile}.lock`;
}

/** The single `owner.<token>` entry of a lock directory, or null if it has none (mid-reclaim) or more than one (garbage). */
function lockOwnerEntry(lockDir: string): { name: string; record: PidFileRecord | null } | null {
  let names: string[];
  try {
    names = readdirSync(lockDir).filter((n) => n.startsWith("owner."));
  } catch {
    return null;
  }
  const [name, ...others] = names;
  if (name === undefined || others.length > 0) return null;
  return { name, record: readPidFileRecord(join(lockDir, name)) };
}

/** Only a dead owner, or an old lock whose pid is now another process; a slow owner is never robbed. Returns the entry to remove. */
function abandonedLockOwner(lockDir: string): string | null {
  const entry = lockOwnerEntry(lockDir);
  if (entry === null || entry.record === null) return null;
  if (!isPidAlive(entry.record.pid)) return entry.name;
  let ageMs: number;
  try { ageMs = Date.now() - statSync(lockDir).mtimeMs; } catch { return null; }
  if (ageMs > LOCK_IDENTITY_CHECK_AGE_MS && !isRecordedProcessLive(entry.record)) return entry.name;
  return null;
}

/**
 * Every pid file mutation goes through here, so judging it stale and
 * unlinking it are one step (else two starters both reap and both start).
 *
 * The lock is a directory holding one `owner.<token>`, created only by
 * renaming a prepared directory onto the path (fails on a non-empty one).
 * Reclaiming unlinks the examined owner entry, whose token is unique to that
 * instance, so no reclaimer can empty a lock it did not examine (no ABA).
 *
 * `undefined` when not taken within `waitMs`, or when the directory does not
 * exist (a reader must not create `~/.tomo`).
 */
function withPidFileLock<T>(pidFile: string, waitMs: number, fn: () => T): T | undefined {
  const lockDir = lockDirFor(pidFile);
  const token = randomUUID();
  const prepared = `${lockDir}.${process.pid}.${token}`;
  const ownerName = `owner.${token}`;
  try {
    mkdirSync(prepared);
    writeFileSync(join(prepared, ownerName), pidFileText(process.pid));
  } catch (err) {
    rmSync(prepared, { recursive: true, force: true });
    if (isEnoent(err)) return undefined;
    throw err;
  }
  const deadline = Date.now() + waitMs;
  let held = false;
  try {
    for (;;) {
      try {
        renameSync(prepared, lockDir);
        held = true;
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "ENOTEMPTY" && code !== "EEXIST") throw err;
      }
      const abandoned = abandonedLockOwner(lockDir);
      if (abandoned !== null) {
        try { unlinkSync(join(lockDir, abandoned)); } catch { /* another reclaimer got there, or the instance changed */ }
        continue; // the rename either replaces the emptied lock or finds a new holder
      }
      if (Date.now() >= deadline) return undefined;
      sleepSync(LOCK_POLL_MS);
    }
    return fn();
  } finally {
    if (held) {
      // Once our entry is gone, the empty directory is either removed here or
      // atomically replaced by the next contender's rename (then rmdir fails
      // with ENOTEMPTY, which is fine).
      try { unlinkSync(join(lockDir, ownerName)); } catch { /* reclaimed as abandoned */ }
      try { rmdirSync(lockDir); } catch { /* replaced by a contender, or already gone */ }
    } else {
      rmSync(prepared, { recursive: true, force: true });
    }
  }
}

export type PidFileAcquisition =
  /** `tookOverStale`: the dead pid whose file was removed. */
  | { ok: true; tookOverStale: number | null }
  /** `holder` null: unreadable, the takeover lock stayed busy, or the file kept churning. */
  | { ok: false; holder: number | null; unreadable?: true };

/** What `tomo start` says when it refuses to claim the pid file. */
export function pidClaimRefusal(refused: { holder: number | null; unreadable?: true }, pidFile: string): string {
  if (refused.holder !== null) return `Tomo is already running (PID ${refused.holder}). Refusing to start a second instance.`;
  // Waiting does not help an unreadable file: it stays so until someone fixes it.
  if (refused.unreadable) return `Could not make sure no other Tomo is running: ${pidFile} could not be read. Refusing to start a second instance. Fix its permissions or remove it (after checking no tomo process is running, e.g. with \`pgrep -fl tomo\`), then start again.`;
  return `Could not make sure no other Tomo is running: the lock on ${pidFile} (${pidFile}.lock) stayed busy, or the file kept changing. Another tomo process may be starting or stopping; refusing to start a second instance. Check \`tomo status\` and retry.`;
}

/**
 * Atomic claim, as the first action of startup, before any `await`. The pid is
 * written to a temp file and `link()`ed into place: exactly one racer wins and
 * the file is never seen empty. A dead or garbage holder's file is taken over
 * under {@link withPidFileLock}; the retry loop is bounded.
 */
export function acquirePidFile(
  pidFile: string = PID_FILE,
  pid: number = process.pid,
  opts: { lockWaitMs?: number } = {},
): PidFileAcquisition {
  mkdirSync(dirname(pidFile), { recursive: true });
  sweepAbandonedStaging(pidFile);

  const staging = `${pidFile}.${pid}.${randomUUID()}`;
  writeFileSync(staging, pidFileText(pid));

  try {
    const outcome = withPidFileLock(pidFile, opts.lockWaitMs ?? LOCK_WAIT_MS, (): PidFileAcquisition => {
      let tookOverStale: number | null = null;
      for (let attempt = 0; attempt < 5; attempt++) {
        if (publishClaim(staging, pidFile)) return { ok: true, tookOverStale };

        let record: PidFileRecord | null;
        try {
          record = readPidFileToReplace(pidFile);
        } catch {
          // Whoever it names cannot be told: not proven alone.
          return { ok: false, holder: null, unreadable: true };
        }
        // `record.pid === pid` is us (or a recycled pid that happens to be
        // ours): not a second daemon, so take it over, without reporting a
        // stale takeover "left by PID <ourselves>".
        if (record !== null && record.pid !== pid && isRecordedProcessLive(record)) {
          return { ok: false, holder: record.pid };
        }

        tookOverStale = record !== null && record.pid !== pid ? record.pid : null;
        try {
          unlinkSync(pidFile);
        } catch (err) {
          if (!isEnoent(err)) throw err;
        }
      }
      // Five rounds with no live holder means the file is being churned by
      // something outside this module. Refusing is safer than looping: the
      // caller exits non-zero.
      return { ok: false, holder: null };
    });
    // Could not take the lock within the wait budget: refuse rather than start
    // a daemon not proven alone, with no holder pid, so the diagnosis does not
    // point at a pid that is not running.
    return outcome ?? { ok: false, holder: null };
  } finally {
    try { unlinkSync(staging); } catch { /* already gone */ }
  }
}

/** `link` when the filesystem allows, else `open(…, "wx")` (never `rename`, which would clobber a live claim). */
function publishClaim(staging: string, pidFile: string): boolean {
  try {
    linkSync(staging, pidFile);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") return false;
    if (code !== "EPERM" && code !== "ENOTSUP" && code !== "EOPNOTSUPP" && code !== "EXDEV" && code !== "ENOSYS") {
      throw err;
    }
  }

  try {
    const fd = openSync(pidFile, "wx");
    try {
      writeSync(fd, readFileSync(staging));
    } finally {
      closeSync(fd);
    }
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
}

/** Best effort: nothing here may stop a start. */
function sweepAbandonedStaging(pidFile: string): void {
  try {
    const dir = dirname(pidFile);
    const prefix = `${basename(pidFile)}.`;
    const lockPrefix = `${basename(lockDirFor(pidFile))}.`;
    for (const name of readdirSync(dir)) {
      if (!name.startsWith(prefix)) continue;
      const path = join(dir, name);
      if (name.startsWith(lockPrefix)) {
        // `tomo.pid.lock.<pid>.<uuid>` is a lock prepared by a process that
        // died before renaming it into place. The live lock itself
        // (`tomo.pid.lock`) is never touched here.
        const owner = Number(name.slice(lockPrefix.length).split(".")[0]);
        if (Number.isInteger(owner) && owner > 0 && !isPidAlive(owner)) rmSync(path, { recursive: true, force: true });
        continue;
      }
      const owner = Number(name.slice(prefix.length).split(".")[0]);
      if (!Number.isInteger(owner) || owner <= 0 || isPidAlive(owner)) continue;
      try { unlinkSync(path); } catch { /* raced or not ours */ }
    }
  } catch { /* unreadable directory is not a reason to refuse to start */ }
}

/** Only if it still names `pid`: a successor may already hold it. */
export function releasePidFile(pidFile: string = PID_FILE, pid: number = process.pid): void {
  try {
    withPidFileLock(pidFile, LOCK_WAIT_MS, () => {
      if (readPidFileRecord(pidFile)?.pid !== pid) return;
      unlinkSync(pidFile);
    });
  } catch {
    /* best effort: a missing or unreadable pid file needs no cleanup */
  }
}

/** A stale file is removed under the daemon's lock; if that is busy the file is left alone. */
export function readLivePidFileRecord(pidFile: string = PID_FILE): PidFileRecord | null {
  const result = withPidFileLock(pidFile, LOCK_WAIT_MS, (): PidFileRecord | null => {
    let record: PidFileRecord | null;
    try {
      record = readPidFileToReplace(pidFile);
    } catch {
      return null; // unreadable: reported as no record, and left alone
    }
    if (record !== null && isRecordedProcessLive(record)) return record;
    try { unlinkSync(pidFile); } catch { /* already gone */ }
    return null;
  });
  if (result !== undefined) return result;
  const record = readPidFileRecord(pidFile);
  return record !== null && isRecordedProcessLive(record) ? record : null;
}
