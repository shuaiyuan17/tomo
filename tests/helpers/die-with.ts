import { spawn, type ChildProcess } from "node:child_process";

/**
 * Kill `child` once this process is gone. For a child that outlives a test
 * worker killed from outside (a tool's time limit), which runs no `afterEach`.
 * As in tests/setup/run-temp-root.ts, a small shell does it, detached so that
 * it is not killed along with the run. It ends by itself, within a second of
 * the child.
 *
 * It kills that one pid, never by name, and only while the pid still has the
 * start time it began with: the child may be gone and its number another's.
 */
export function dieWithThisProcess(child: ChildProcess, env: NodeJS.ProcessEnv = process.env): ChildProcess | undefined {
  if (child.pid === undefined) return undefined;
  const watcher = spawn("/bin/sh", ["-c", KILL_AFTER, "sh", String(process.pid), String(child.pid)], { cwd: "/", detached: true, stdio: "ignore", env });
  watcher.on("error", () => { /* the test's own cleanup still does its part */ });
  watcher.unref();
  return watcher;
}

/** Waits for process $1 to be gone, then kills process $2 if it is still the one it was. Ends when $2 does. */
const KILL_AFTER = `
started() { LC_ALL=C TZ=UTC ps -o lstart= -p "$1"; }
was=$(started "$2")
[ -n "$was" ] || exit 0
while kill -0 "$1" 2>/dev/null; do
  kill -0 "$2" 2>/dev/null || exit 0
  sleep 1
done
[ "$(started "$2")" = "$was" ] && kill -9 "$2"
`;
