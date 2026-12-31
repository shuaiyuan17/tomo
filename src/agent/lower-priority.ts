/**
 * Background work gives way to the owner's: a task's CLI, and everything it
 * starts, runs one scheduling class below the daemon and the owner's own
 * sessions. It costs nothing while the machine has room; when it does not, the
 * owner's turn goes first. Both launchers replace themselves with the command
 * (same pid, signals and exit code), and its children inherit the class.
 */
import { execFileSync } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, isAbsolute, resolve } from "node:path";
import { parseBoolLike } from "../bool-like.js";
import { inheritedEnv } from "../child-env.js";
import { log } from "../logger.js";
import { resolveClaudeExecutable } from "./claude-login.js";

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

/** Launchers, by their path, that have started something on this machine. */
const working = new Set<string>();

function works(file: string, flags: string[]): boolean {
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

/** Where `command` is, as a process started with this `PATH` and folder would find it. */
function find(command: string, env: NodeJS.ProcessEnv, cwd: string): string | undefined {
  const candidates = command.includes("/") ? [command] : (env.PATH ?? "").split(delimiter).map((dir) => `${dir || "."}/${command}`);
  return candidates.map((candidate) => resolve(cwd, candidate)).find((path) => {
    try { accessSync(path, constants.X_OK); return true; } catch { return false; }
  });
}

interface Run {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
}

/** What to start instead of `command`; the same command where its priority cannot be lowered. */
export function atLowerPriority(
  { command, args, env, cwd }: Run,
  launcher: Launcher | null = LAUNCHERS[process.platform] ?? null,
): { command: string; args: string[] } {
  const asIs = { command, args };
  // A command that is not there must fail as itself: a launcher starts, then exits with a code of its own.
  if (!loadAware() || !launcher || !find(command, env, cwd)) return asIs;
  const [name, ...flags] = launcher;
  // By the daemon's PATH, and started by that path: the command's own PATH may not have it.
  const file = find(name, process.env, process.cwd());
  return file && works(file, flags) ? { command: file, args: [...flags, command, ...args] } : asIs;
}

/**
 * The SDK options that start a task's CLI at a lower priority: the launcher as
 * the executable, the CLI the SDK would have taken as its argument. Not
 * `spawnClaudeCodeProcess`: with it the SDK leaves stderr unread and its error
 * for a CLI that failed no longer says why, which `classifyFailure` reads.
 */
export function lowerPriorityCli(
  env: NodeJS.ProcessEnv,
  cwd: string,
  // An empty environment: TOMO_CLAUDE_PATH is for signing in, a session runs the SDK's own CLI.
  cli: string = resolveClaudeExecutable({}),
): { pathToClaudeCodeExecutable?: string; executableArgs?: string[] } {
  if (!isAbsolute(cli)) return {};
  const { command, args } = atLowerPriority({ command: cli, args: [], env, cwd });
  return command === cli ? {} : { pathToClaudeCodeExecutable: command, executableArgs: args };
}
