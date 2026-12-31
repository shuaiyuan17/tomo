/**
 * Background work gives way to the owner's: a task's CLI, and everything it
 * starts, runs one scheduling class below the daemon and the owner's own
 * sessions. It costs nothing while the machine has room; when it does not, the
 * owner's turn goes first. Both launchers replace themselves with the command
 * (same pid, signals and exit code), and its children inherit the class.
 */
import { execFileSync, spawn, type ChildProcessByStdio } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { parseBoolLike } from "../bool-like.js";
import { inheritedEnv } from "../child-env.js";
import { log } from "../logger.js";

export type Launcher = readonly [file: string, ...flags: string[]];

const LAUNCHERS: Partial<Record<NodeJS.Platform, Launcher>> = {
  // `nice` changes nothing between busy processes on macOS; the QoS clamp does.
  darwin: ["/usr/sbin/taskpolicy", "-c", "utility"],
  linux: ["nice", "-n", "10"],
};

/** `TOMO_LOAD_AWARE=0` runs background work like everything else. */
export function loadAware(): boolean {
  return parseBoolLike(process.env.TOMO_LOAD_AWARE) !== false;
}

/** Launchers that have started something on this machine. */
const working = new Set<string>();

function launcherWorks([file, ...flags]: Launcher): boolean {
  if (working.has(file)) return true;
  try {
    execFileSync(file, [...flags, "true"], { env: inheritedEnv(), stdio: "ignore", timeout: 5000 });
    working.add(file);
    return true;
  } catch (err) {
    log.warn({ err, launcher: file }, "Cannot lower the priority of background work; running it as it is");
    return false;
  }
}

function canRun(command: string, env: NodeJS.ProcessEnv, cwd: string): boolean {
  const candidates = command.includes("/") ? [command] : (env.PATH ?? "").split(delimiter).map((dir) => `${dir || "."}/${command}`);
  return candidates.some((candidate) => {
    try { accessSync(resolve(cwd, candidate), constants.X_OK); return true; } catch { return false; }
  });
}

interface Run {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd?: string;
}

/** What to start instead of `command`; the same command where its priority cannot be lowered. */
export function atLowerPriority(
  { command, args, env, cwd = process.cwd() }: Run,
  launcher: Launcher | null = LAUNCHERS[process.platform] ?? null,
): { command: string; args: string[] } {
  // A command that is not there must fail as itself: a launcher starts, then exits with a code of its own.
  if (!loadAware() || !launcher || !canRun(command, env, cwd) || !launcherWorks(launcher)) return { command, args };
  const [file, ...flags] = launcher;
  return { command: file, args: [...flags, command, ...args] };
}

/** How much of the CLI's stderr is kept for the log. */
const STDERR_KEEP = 2000;

/** `spawnClaudeCodeProcess` for a task's session. */
export function spawnAtLowerPriority(options: Run & { signal: AbortSignal }): ChildProcessByStdio<Writable, Readable, Readable> {
  const { command, args } = atLowerPriority(options);
  const child = spawn(command, args, { cwd: options.cwd, env: options.env, signal: options.signal, stdio: ["pipe", "pipe", "pipe"] });
  // The SDK reads the stderr only of a CLI it started itself. Unread, a full
  // pipe stalls the CLI, and the SDK's error for a failed one says nothing of why.
  let tail = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => { tail = (tail + chunk).slice(-STDERR_KEEP); });
  child.once("close", (code) => { if (code && tail.trim()) log.warn({ code, stderr: tail.trim() }, "A task's CLI ended with an error"); });
  return child;
}
