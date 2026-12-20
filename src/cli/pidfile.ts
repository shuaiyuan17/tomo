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

/**
 * How long the CLI waits for the daemon to exit, everywhere: `tomo stop`,
 * `tomo restart`, and the LaunchAgent restart in service.ts.
 *
 * A graceful shutdown legitimately takes tens of seconds (`agent.stop()` waits
 * for the in-flight assistant response). A shorter deadline would report
 * failure on a healthy stop and advise `kill -9`, which destroys the in-flight
 * turn's inbound record and strands the pid file.
 */
export const DAEMON_STOP_TIMEOUT_MS = 60_000;

/**
 * The single liveness predicate for the whole CLI, re-exported from
 * `src/file-lock.ts`. Do not add a local copy: `kill(pid, 0)` fails with EPERM
 * for a process of another uid, which is alive, and treating every error as
 * dead would report such a daemon gone and delete its pid file.
 */
export { isPidAlive };

/**
 * An opaque fingerprint of the process currently holding `pid`: its start time
 * and argv, from `ps`. Null when `ps` is unavailable or the pid is gone.
 *
 * Pids are recycled: a SIGKILLed daemon whose pid passed to another long-lived
 * process would otherwise leave a pid file that looks live forever, and
 * `acquirePidFile` would refuse every start (launchd retrying on a loop). A
 * recycled pid necessarily started later, so the start time tells them apart.
 */
export function processIdentity(pid: number): string | null {
  return ps(pid, "lstart=,command=");
}

/**
 * The same, whatever the caller's environment: `lstart` follows TZ and the
 * locale, so a CLI in another time zone (or a shell with another LANG) than
 * the daemon's would read the live daemon as a different process.
 */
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

/**
 * Parse a pid file: line 1 is the pid, line 2 (optional) the identity from
 * {@link processIdentity}, line 3 (optional) the stable one. The pid stays on
 * its own first line so an older reader doing `Number(first line)` still works.
 */
export function readPidFileRecord(pidFile: string = PID_FILE): PidFileRecord | null {
  let raw: string;
  try {
    raw = readFileSync(pidFile, "utf-8");
  } catch {
    return null;
  }
  return parsePidFile(raw);
}

/**
 * {@link readPidFileRecord} for a caller about to take over or remove the
 * file: a file that exists and cannot be read throws, since it may name a
 * live daemon. Null: no file, or one that names no pid.
 */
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

/**
 * Could a daemon be running? Only a pid file that does not exist, or one that
 * names a process that is provably gone, says no. A file that cannot be read
 * or does not parse is not evidence of absence: it answers yes, so a caller
 * deciding whether it may skip asking the daemon fails closed.
 */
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

/**
 * True when the process the pid file describes is still the one running.
 * Degrades to plain liveness when no identity was recorded (a legacy pid file)
 * or when `ps` cannot answer, so an environment without `ps` still works.
 */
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

/**
 * Poll until `pid` is gone, or `timeoutMs` elapses. Returns true iff the
 * process exited. `process.kill` returns once the signal is queued, so anything
 * reporting "stopped" must observe the exit, not the send.
 *
 * Plain liveness, not the identity check, which spawns `ps` on every poll.
 * Callers that care about pid reuse confirm once, at the end (see
 * `performStopWith` in daemon.ts).
 */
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
 * Signal the daemon the pid file describes and wait for it to exit. Resolves
 * once the pid is gone (or was never ours to begin with); throws when it is
 * still the recorded daemon after `timeoutMs`.
 *
 * Does not unlink the pid file: the daemon releases its own claim on exit, and
 * a crash's claim is taken over by the next `acquirePidFile`. Unlinking right
 * after SIGTERM would remove a live daemon's claim during its graceful
 * shutdown, and a daemon started then would run alongside it.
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

/**
 * Past this age, a lock whose owner pid is alive is checked for identity
 * (`ps`), so a recycled pid cannot hold it forever. Below it, plain liveness is
 * trusted: the critical section is microseconds, and `ps` is too costly to
 * spawn on every 5 ms poll.
 */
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

/**
 * Is the lock at `lockDir` abandoned? Only if its owner pid is dead, or the
 * lock is old and the pid now belongs to a different process. A live owner
 * that is merely slow (suspended, a debugger attached) keeps its lock:
 * contenders give up after `LOCK_WAIT_MS` rather than steal it, since stealing
 * reopens the double start this lock prevents.
 *
 * Returns the owner entry name to remove when abandoned, else null.
 */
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
 * Run `fn` with `<pidFile>.lock` held.
 *
 * "Read the pid file, judge it stale, unlink it" is a check-then-act, and
 * `link()` only makes the publish atomic: two starters facing one stale file
 * would both judge it stale, and B's already-decided unlink would delete A's
 * fresh claim, so both start (likewise a `tomo status` reaping a claim just
 * re-taken). Every mutation of the pid file goes through here so judgement
 * and unlink are one step.
 *
 * The lock is a directory whose sole entry, `owner.<token>`, names the owner
 * (same format as the pid file). It is only ever created by
 * `rename(prepared, lockDir)`, never by `mkdir` at the path: rename onto a
 * non-empty directory fails with ENOTEMPTY (held), onto an empty one
 * atomically replaces it, and onto nothing succeeds. A lock is observable
 * without its owner only mid-reclaim, when it is empty and the next rename
 * wins.
 *
 * Reclaiming is one `unlink` of the owner entry, whose name carries a token
 * unique to that lock instance: a reclaimer either removes exactly the entry
 * it examined or gets ENOENT because the path now holds another instance. It
 * can never empty a lock it did not examine (no ABA), since nothing here
 * removes or moves the directory at the path.
 *
 * Returns `undefined` if the lock could not be taken within `waitMs`,
 * or if the pid file's directory does not exist (then there is no pid file to
 * guard, and a reader must not create `~/.tomo` as a side effect).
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
  /**
   * We own the pid file. `tookOverStale` is the dead pid whose file we
   * removed, or null when the file simply did not exist.
   */
  | { ok: true; tookOverStale: number | null }
  /**
   * Another live daemon holds it; `holder` is its pid. Null when no holder
   * could be identified: the file could not be read (`unreadable`), the
   * takeover lock stayed busy for the whole wait budget, or the file was
   * being churned by something outside this module.
   */
  | { ok: false; holder: number | null; unreadable?: true };

/** What `tomo start` says when it refuses to claim the pid file. */
export function pidClaimRefusal(refused: { holder: number | null; unreadable?: true }, pidFile: string): string {
  if (refused.holder !== null) return `Tomo is already running (PID ${refused.holder}). Refusing to start a second instance.`;
  // Waiting does not help an unreadable file: it stays so until someone fixes it.
  if (refused.unreadable) return `Could not make sure no other Tomo is running: ${pidFile} could not be read. Refusing to start a second instance. Fix its permissions or remove it (after checking no tomo process is running, e.g. with \`pgrep -fl tomo\`), then start again.`;
  return `Could not make sure no other Tomo is running: the lock on ${pidFile} (${pidFile}.lock) stayed busy, or the file kept changing. Another tomo process may be starting or stopping; refusing to start a second instance. Check \`tomo status\` and retry.`;
}

/**
 * Claim the daemon pid file, atomically. A check-then-act here would let two
 * daemons start (a login-time autostart racing `tomo start`), both polling the
 * same bot token and writing the same registry, with the pid file naming only
 * one, so `tomo stop` would orphan the other.
 *
 * The pid is written into a private temp file that is then `link()`ed into
 * place: `link` fails with EEXIST rather than overwriting, so exactly one racer
 * wins, and unlike `open(…, "wx")` plus a separate write, the pid file is never
 * observable as existing but empty (a racer reading it then would judge it
 * stale and take over).
 *
 * A file left by a crashed daemon (or garbage) is taken over: the recorded
 * process is checked (liveness plus identity) and, if gone, the file is
 * unlinked and the link retried, under {@link withPidFileLock}. The retry loop
 * is bounded against a file churned by something outside this module.
 *
 * Call this as the first action of daemon startup, before any `await`.
 * `opts.lockWaitMs` (default `LOCK_WAIT_MS`) lets tests that hold the lock on
 * purpose skip the full wait.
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

/**
 * Publish `staging` as `pidFile` if and only if `pidFile` does not exist.
 * Returns false when someone else holds it.
 *
 * `link` publishes an already-complete file. Some filesystems refuse hard
 * links (EPERM on some network mounts, ENOTSUP on exFAT/FAT, EXDEV, ENOSYS);
 * the fallback is `open(…, "wx")` + write, not `rename`, which would clobber a
 * live daemon's claim. The fallback keeps exclusion and gives up only the
 * never-observably-empty property.
 */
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

/**
 * Remove `tomo.pid.<pid>.<uuid>` staging files whose owning process is gone (a
 * daemon SIGKILLed while one existed). Best effort: any error here must not
 * stop a daemon from starting.
 */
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

/**
 * Drop the pid file, but only if it still names `pid`: a slow-exiting daemon
 * can still be in `shutdown()` when its replacement has acquired the file, and
 * an unconditional unlink would delete the successor's claim.
 */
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

/**
 * The record in the pid file if the recorded process is still live; otherwise
 * null, with the stale or garbage file removed under the lock the daemon
 * acquires with, so a `tomo status` cannot reap a claim just re-taken.
 *
 * If the lock cannot be taken the file is left alone and reported as it reads:
 * a reader must never delete what it could not examine exclusively.
 */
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
