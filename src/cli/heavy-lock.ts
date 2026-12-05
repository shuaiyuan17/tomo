import { Command } from "commander";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { constants } from "node:os";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { TOMO_SESSION_KEY_ENV } from "../restart-reason.js";

/**
 * `tomo heavy-lock -- <command>`: one machine-wide lock for heavy work
 * (xcodebuild, simulator UI tests, a full project build or test run), so
 * sub-sessions, the owner's scripts and a CI runner on the same machine take
 * turns instead of piling up until it swaps.
 *
 * The lock is a plain flock(2) on one fixed file (`/tmp/tomo-heavy.lock`,
 * `TOMO_HEAVY_LOCK` to move it), taken through the system's own tool
 * (`lockf -k` on macOS, `flock` on Linux): any script can take the SAME lock
 * without Tomo (`lockf -k /tmp/tomo-heavy.lock <command>`), and the kernel
 * drops it when the holder dies, however it dies. Inside the lock this
 * command writes who holds it (`<lock>.holder`: pid, session key, command,
 * since) for `--status` and for the "waiting for…" line others print.
 */

export const HEAVY_LOCK_PATH_ENV = "TOMO_HEAVY_LOCK";
export const DEFAULT_HEAVY_LOCK_PATH = "/tmp/tomo-heavy.lock";
/** Default wait for the lock: 4 hours (a long UI test run ahead of us). */
export const DEFAULT_HEAVY_LOCK_WAIT_SEC = 4 * 60 * 60;
/** lockf's exit status when the wait ran out (EX_TEMPFAIL); flock's is 1. */
export const LOCK_TIMEOUT_EXIT = 75;

export function heavyLockPath(env: NodeJS.ProcessEnv = process.env): string {
  return env[HEAVY_LOCK_PATH_ENV]?.trim() || DEFAULT_HEAVY_LOCK_PATH;
}

export const holderPath = (lockPath: string): string => `${lockPath}.holder`;
/** Env var naming a file the command's side touches once it holds the lock: lockf's 75 is then the command's own. */
export const HEAVY_LOCK_STARTED_ENV = "TOMO_HEAVY_LOCK_STARTED";

export interface HolderRecord {
  pid: number;
  session?: string;
  command: string;
  since: number;
}

/** The command that runs `inner` while holding the lock, or null where there is no lock tool. */
export function lockInvocation(platform: NodeJS.Platform, lockPath: string, waitSec: number, inner: readonly string[]): { command: string; args: string[] } | null {
  // -k: keep the file. Unlinking it on release lets a waiter lock the old
  // inode while a newcomer locks a new one: two holders. flock -o: the lock
  // fd is not handed to the command, so a process it leaves behind cannot
  // keep holding the lock (lockf never hands it on).
  if (platform === "darwin" || platform === "freebsd") return { command: "/usr/bin/lockf", args: ["-k", "-t", String(waitSec), lockPath, ...inner] };
  if (platform === "linux") return { command: "flock", args: ["-o", "-w", String(waitSec), lockPath, ...inner] };
  return null;
}

const isAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch (err) { return (err as NodeJS.ErrnoException).code === "EPERM"; }
};

/** Who holds the lock now, as far as the holder file says (a dead holder's file is ignored). */
export function readHolder(lockPath: string): HolderRecord | null {
  try {
    const data = JSON.parse(readFileSync(holderPath(lockPath), "utf8")) as Partial<HolderRecord>;
    if (typeof data.pid !== "number" || typeof data.command !== "string" || typeof data.since !== "number") return null;
    return isAlive(data.pid) ? (data as HolderRecord) : null;
  } catch {
    return null;
  }
}

export function describeHolder(h: HolderRecord, now = Date.now()): string {
  const mins = Math.max(0, Math.round((now - h.since) / 60_000));
  return `${h.session ?? "a shell"} (pid ${h.pid}, ${mins} min): ${h.command.slice(0, 200)}`;
}

/** The direct children of `pid` (pgrep -P); empty when none or unknown. */
function childPids(pid: number): number[] {
  try {
    return execFileSync("/usr/bin/pgrep", ["-P", String(pid)], { encoding: "utf8", timeout: 5_000 })
      .split("\n").map((l) => Number(l.trim())).filter((n) => Number.isInteger(n) && n > 1);
  } catch {
    return []; // pgrep exits 1 when there are none
  }
}

/**
 * Run a child with our stdio, passing on the signals a terminal or a parent
 * sends; resolves its exit status. `viaLockTool`: the child is the lock tool,
 * and a signal goes to what it runs, not to it. lockf releases the lock on
 * SIGTERM at once, without passing it on, so signalling it would free the
 * lock while the build still runs (or cleans up); signalled, the command
 * ends, and lockf exits after it, letting go of the lock only then. Still
 * waiting for the lock (no child yet), lockf itself gets it.
 */
function runChild(command: string, args: readonly string[], env: NodeJS.ProcessEnv, viaLockTool = false): Promise<number> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(command, args, { stdio: "inherit", env });
    } catch (err) {
      console.error(`heavy-lock: could not start ${command}: ${(err as Error).message}`);
      resolve(127);
      return;
    }
    const forward = (sig: NodeJS.Signals) => () => {
      const inner = viaLockTool && child.pid !== undefined ? childPids(child.pid) : [];
      if (inner.length > 0) {
        for (const pid of inner) { try { process.kill(pid, sig); } catch { /* gone */ } }
        return;
      }
      try { child.kill(sig); } catch { /* gone */ }
    };
    const handlers: Array<[NodeJS.Signals, () => void]> = (["SIGINT", "SIGTERM", "SIGHUP"] as const).map((s) => [s, forward(s)]);
    for (const [s, h] of handlers) process.on(s, h);
    const done = (code: number) => {
      for (const [s, h] of handlers) process.off(s, h);
      resolve(code);
    };
    child.on("error", (err) => {
      console.error(`heavy-lock: could not start ${command}: ${err.message}`);
      done(127);
    });
    child.on("exit", (code, signal) => {
      if (code !== null) done(code);
      else done(128 + (signal ? signalNumber(signal) : 1));
    });
  });
}

function signalNumber(signal: NodeJS.Signals): number {
  return (constants.signals as Record<string, number>)[signal] ?? 1;
}

/**
 * Inside the lock: record the holder, run the command, clear the record.
 * The record goes to a temp file renamed into place, and is removed only if
 * it is still ours.
 */
export async function runInsideLock(lockPath: string, command: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const record: HolderRecord = {
    pid: process.pid,
    ...(env[TOMO_SESSION_KEY_ENV]?.trim() ? { session: env[TOMO_SESSION_KEY_ENV]!.trim() } : {}),
    command: command.join(" "),
    since: Date.now(),
  };
  const started = env[HEAVY_LOCK_STARTED_ENV];
  if (started) {
    try { writeFileSync(started, ""); } catch { /* only the timeout message depends on it */ }
  }
  const file = holderPath(lockPath);
  try {
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(record));
    renameSync(tmp, file);
  } catch { /* the record is a courtesy; the lock is what counts */ }
  try {
    return await runChild(command[0]!, command.slice(1), env);
  } finally {
    try {
      if (existsSync(file) && (JSON.parse(readFileSync(file, "utf8")) as HolderRecord).pid === process.pid) rmSync(file, { force: true });
    } catch { /* gone */ }
  }
}

export interface HeavyLockRun {
  lockPath: string;
  waitSec: number;
  command: readonly string[];
  /** What runs inside the lock in front of the command (the CLI re-entering itself to record the holder); none: the command alone. */
  insidePrefix?: readonly string[];
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}

/** Take the lock (waiting up to `waitSec`), run the command, and give its exit status. */
export async function runHeavyLocked(run: HeavyLockRun): Promise<number> {
  const inner = [...(run.insidePrefix ?? []), ...run.command];
  const inv = lockInvocation(run.platform ?? process.platform, run.lockPath, run.waitSec, inner);
  if (!inv) {
    console.error("heavy-lock: no lock tool on this platform; running without the lock");
    return runChild(run.command[0]!, run.command.slice(1), run.env ?? process.env);
  }
  const holder = readHolder(run.lockPath);
  if (holder) console.error(`heavy-lock: waiting for the heavy lock, held by ${describeHolder(holder)}`);
  // Whether the command side ever started: lockf passes the command's own
  // exit status through, so 75 alone does not say the wait ran out.
  const startedFile = run.insidePrefix ? `${run.lockPath}.started.${process.pid}` : undefined;
  const env = { ...(run.env ?? process.env), ...(startedFile ? { [HEAVY_LOCK_STARTED_ENV]: startedFile } : {}) };
  if (startedFile) rmSync(startedFile, { force: true });
  const code = await runChild(inv.command, inv.args, env, true);
  const ran = startedFile ? existsSync(startedFile) : true;
  if (startedFile) rmSync(startedFile, { force: true });
  if (code === LOCK_TIMEOUT_EXIT && inv.command.endsWith("lockf") && !ran) {
    const now = readHolder(run.lockPath);
    console.error(`heavy-lock: gave up after ${run.waitSec}s waiting for ${run.lockPath}${now ? `, held by ${describeHolder(now)}` : ""}`);
  }
  return code;
}

export const heavyLockCommand = new Command("heavy-lock")
  .description(`Run a heavy command (xcodebuild, simulator tests, a full build) under the one machine-wide lock (${DEFAULT_HEAVY_LOCK_PATH}), one at a time`)
  .usage("[options] -- <command> [args...]")
  .argument("[command...]", "The command to run while holding the lock")
  .option("--wait <seconds>", `How long to wait for the lock (default ${DEFAULT_HEAVY_LOCK_WAIT_SEC})`)
  .option("--status", "Print who holds the lock, and exit")
  .option("--inside", "(internal) already holding the lock: record the holder and run the command")
  .action(async (command: string[], opts: { wait?: string; status?: boolean; inside?: boolean }) => {
    const lockPath = heavyLockPath();
    if (opts.status) {
      const h = readHolder(lockPath);
      console.log(h ? `held by ${describeHolder(h)}` : "free (or held by a script that does not record itself)");
      return;
    }
    if (command.length === 0) {
      console.error("heavy-lock: no command given (tomo heavy-lock -- <command> [args...])");
      process.exit(2);
    }
    if (opts.inside) process.exit(await runInsideLock(lockPath, command));
    const waitSec = opts.wait === undefined ? DEFAULT_HEAVY_LOCK_WAIT_SEC : Number(opts.wait);
    if (!Number.isInteger(waitSec) || waitSec < 0) {
      console.error(`heavy-lock: invalid --wait "${opts.wait}": expected whole seconds, 0 or more`);
      process.exit(2);
    }
    const cli = process.argv[1];
    const insidePrefix = cli ? [process.execPath, ...process.execArgv, cli, "heavy-lock", "--inside", "--"] : undefined;
    process.exit(await runHeavyLocked({ lockPath, waitSec, command, ...(insidePrefix ? { insidePrefix } : {}) }));
  });
