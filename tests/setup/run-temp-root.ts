import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";

/**
 * The machine's temp dir: on macOS the user's own, also when the run was started
 * with a TMPDIR elsewhere. Tests use `tmpdir()`; the exception is a file that
 * runs Apple's git or python3 inside a sandbox: those find their tool cache in
 * the machine's temp dir whatever TMPDIR says, and a sandbox granted only the
 * run's own hides it, at 2 to 3 seconds a call.
 */
export const OUTER_TMPDIR_ENV = "TOMO_TEST_OUTER_TMPDIR";

/**
 * One temp dir for the whole run, removed with everything in it when the run
 * ends, also when tests fail (vitest `globalSetup`: it runs in the main
 * process before any worker starts, so workers and the processes they spawn
 * inherit `TMPDIR`).
 *
 * Each test removes its own dirs, but one that fails half way, or whose code
 * writes once more after the cleanup, leaves some behind: dozens per full run,
 * which add up to gigabytes.
 *
 * Only this run's dir is removed, never a sweep over `tomo-*`: other runs, and
 * a live daemon, use the same temp dir. What this cannot catch is a test that
 * writes to a fixed /tmp path.
 *
 * THE NAME IS SHORT ON PURPOSE: tests open unix sockets below it, macOS caps
 * their path at 104 bytes, and its own temp dir already takes 49.
 */
export default function setup(): () => void {
  const before = process.env.TMPDIR;
  const outer = tmpdir();
  const root = mkdtempSync(join(outer, "tomo-"));
  // macOS's TMPDIR ends in a slash; code that strips it must still meet one.
  process.env.TMPDIR = before?.endsWith(sep) ? root + sep : root;
  process.env[OUTER_TMPDIR_ENV] = process.platform === "darwin"
    ? execFileSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8" }).trim()
    : outer;

  // A worker can outlive the teardown and write once more, and a run that is
  // killed (a tool's time limit, ^C) gets no teardown at all. So a small shell
  // sweeps this dir again once the run is gone. Detached, or it would be killed
  // along with the run.
  const cleaner = spawn("/bin/sh", ["-c", CLEAN_UP_AFTER, "sh", String(process.pid), root], { cwd: "/", detached: true, stdio: "ignore" });
  cleaner.on("error", () => { /* the teardown below still does its part */ });
  cleaner.unref();

  return () => {
    if (before === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = before;
    remove(root);
    // Vitest fails the run on an error thrown here, so a leak is seen the day it starts.
    if (existsSync(root)) throw new Error(`The test run's temp dir is still there after its removal: ${root}`);
  };
}

/** Waits for process $1 to be gone, then removes dir $2, for 5 seconds over: its last workers may still add to it. */
const CLEAN_UP_AFTER = `
while kill -0 "$1" 2>/dev/null; do sleep 1; done
for _ in 1 2 3 4 5; do chmod -R u+rwx "$2"; rm -rf -- "$2"; sleep 1; done
`;

function remove(root: string): void {
  const rm = (): void => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  try {
    rm();
  } catch {
    // A failed test can leave a dir it had made unreadable.
    unlock(root);
    rm();
  }
}

/** Gives every real directory under `dir` (symlinks are not followed) back to its owner. */
function unlock(dir: string): void {
  chmodSync(dir, 0o700);
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (lstatSync(path).isDirectory()) unlock(path);
  }
}
