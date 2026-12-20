import { truncate } from "./truncate.js";

/**
 * Turn a channel's startup failure into one sentence a person can act on.
 *
 * `tomo start`, `tomo status` and the daemon log show these instead of a stack
 * trace. Only the cases a new install actually hits get their own wording; the
 * rest fall back to the error's first line. Nothing here throws.
 */

export interface StartupProblem {
  /** What is wrong, in one sentence. */
  reason: string;
  /** What to do about it, when we know. */
  fix?: string;
  /**
   * A setup mistake only the person can fix (a missing program, permission or
   * token): retrying cannot help, so the other channels run without this one.
   * Anything else fails the whole start, as a fresh process may do better,
   * unless the channel retries by itself (`ChannelStartRetrying`).
   */
  setup?: boolean;
}

/** The launchd label of Tomo's LaunchAgent (service.ts LAUNCH_AGENT_LABEL; not imported to keep this module light). */
const LAUNCH_AGENT_LABEL = "ai.tomo";

/** This process is the daemon the LaunchAgent started. */
export function runningUnderLaunchAgent(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.XPC_SERVICE_NAME === LAUNCH_AGENT_LABEL;
}

/** Set by a daemon that restarts itself by SIGTERM: exit non-zero so the LaunchAgent relaunches it. */
export const RELAUNCH_ON_EXIT_ENV = "TOMO_RELAUNCH_ON_EXIT";
export const RELAUNCH_EXIT_CODE = 75;

/** A LaunchAgent start stops retrying after this many identical setup failures in a row. */
export const SETUP_FAILURES_BEFORE_GIVING_UP = 3;

/**
 * How a start that failed on `problem` ends. Under a LaunchAgent whose plist
 * restarts only failed exits, the same setup problem (a bad token, a missing
 * permission or program, a broken config) seen `SETUP_FAILURES_BEFORE_GIVING_UP`
 * starts in a row exits 0: retrying every 30 seconds cannot fix what only the
 * person can, and launchd then leaves it until `tomo restart`. Before that,
 * and for anything else, it exits 1 so launchd tries again (a passing
 * failure, a network blip, a crash). Outside launchd a failure is always 1,
 * as it is under an older plist that restarts on any exit (where exit 0 would
 * change nothing but what status says).
 */
export function startupFailureExit(
  problem: StartupProblem,
  opts: { env?: NodeJS.ProcessEnv; plistRestartsOnlyFailures: boolean; streak: number },
): { code: number; waitingForFix: boolean } {
  const waitingForFix = problem.setup === true
    && runningUnderLaunchAgent(opts.env ?? process.env)
    && opts.plistRestartsOnlyFailures
    && opts.streak >= SETUP_FAILURES_BEFORE_GIVING_UP;
  return { code: waitingForFix ? 0 : 1, waitingForFix };
}

const TERMINAL_APPS: Record<string, string> = {
  Apple_Terminal: "Terminal",
  "iTerm.app": "iTerm",
  vscode: "Visual Studio Code",
  ghostty: "Ghostty",
  WarpTerminal: "Warp",
  WezTerm: "WezTerm",
};

/** The terminal app this process runs in, by name, when it is a known one. */
export function terminalAppName(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.TERM_PROGRAM ? TERMINAL_APPS[env.TERM_PROGRAM] : undefined;
}

/**
 * Who needs Full Disk Access for `imsg` to read chat.db: the program that
 * started Tomo. Under the LaunchAgent that is the node binary itself; from a
 * terminal it is the terminal app.
 */
export function fullDiskAccessHolder(env: NodeJS.ProcessEnv = process.env, execPath = process.execPath): string {
  if (env.XPC_SERVICE_NAME === LAUNCH_AGENT_LABEL) {
    return `the node program at ${execPath} (in the file picker, press ⌘⇧G and paste that path)`;
  }
  const app = env.TERM_PROGRAM ? TERMINAL_APPS[env.TERM_PROGRAM] : undefined;
  return app ? `${app} (the app you started Tomo from)` : "the terminal app you started Tomo from";
}

export function explainChannelStartError(
  channel: string,
  err: unknown,
  env: NodeJS.ProcessEnv = process.env,
  execPath = process.execPath,
): StartupProblem {
  try {
    if (channel === "imessage") return explainImessage(err, env, execPath);
    if (channel === "telegram") return explainTelegram(err);
  } catch { /* fall through to the generic wording */ }
  return { reason: firstLine(err) };
}

function explainImessage(err: unknown, env: NodeJS.ProcessEnv, execPath: string): StartupProblem {
  const e = err as { code?: unknown; syscall?: unknown; rpcCode?: unknown; rpcData?: unknown; message?: unknown } | null;
  const message = typeof e?.message === "string" ? e.message : "";
  // The spawn error arrives either raw or folded into the rejected subscribe's message.
  if ((e?.code === "ENOENT" && typeof e.syscall === "string" && e.syscall.startsWith("spawn")) || /\bspawn .+ ENOENT\b/.test(message)) {
    return {
      setup: true,
      reason: "The imsg command isn't installed, or Tomo can't find it.",
      fix: "Install it with `brew install steipete/tap/imsg`. If it lives somewhere else, set its full path in `tomo config` → Channels → iMessage → imsg CLI settings.",
    };
  }
  if ((e?.code === "EACCES" && typeof e.syscall === "string" && e.syscall.startsWith("spawn")) || /\bspawn .+ EACCES\b/.test(message)) {
    return { setup: true, reason: "Tomo found imsg but isn't allowed to run it.", fix: "Check that the imsg file is executable (`chmod +x`)." };
  }
  const detail = rpcDetail(e?.rpcData);
  if (e?.rpcCode === -32002) {
    if (detail && /does not exist/i.test(detail)) {
      return {
        setup: true,
        reason: "There is no Messages database on this Mac yet.",
        fix: "Open Messages, sign in to iMessage, and send or receive one message. Then run `tomo restart`.",
      };
    }
    return {
      setup: true,
      reason: "Tomo can't read the Messages database — Full Disk Access is missing.",
      fix: `In System Settings → Privacy & Security → Full Disk Access, turn it on for ${fullDiskAccessHolder(env, execPath)}. Then run \`tomo restart\`.`,
    };
  }
  if (/full disk access|authorization denied|unable to open database/i.test(`${message} ${detail ?? ""}`)) {
    return {
      setup: true,
      reason: "Tomo can't read the Messages database — Full Disk Access is missing.",
      fix: `In System Settings → Privacy & Security → Full Disk Access, turn it on for ${fullDiskAccessHolder(env, execPath)}. Then run \`tomo restart\`.`,
    };
  }
  return { reason: detail ? `imsg failed: ${detail}` : firstLine(err) };
}

function explainTelegram(err: unknown): StartupProblem {
  const e = err as { name?: unknown; error_code?: unknown } | null;
  if (e?.name === "GrammyError" && (e.error_code === 401 || e.error_code === 404)) {
    return {
      setup: true,
      reason: "Telegram doesn't accept the bot token.",
      fix: "Copy the token again from @BotFather, save it with `tomo config` → Channels → Telegram → Bot token, then run `tomo restart`.",
    };
  }
  if (e?.name === "HttpError") {
    // grammY's network error. Its message carries the request URL, which holds the token: never show it.
    return { reason: "Tomo couldn't reach Telegram (network error)." };
  }
  if (e?.name === "GrammyError") {
    return { reason: `Telegram refused the request (${String(e.error_code ?? "?")}).` };
  }
  return { reason: firstLine(err) };
}

function rpcDetail(data: unknown): string | undefined {
  if (typeof data === "string" && data.trim()) return data.trim();
  if (data && typeof data === "object") {
    const detail = (data as { detail?: unknown }).detail;
    if (typeof detail === "string" && detail.trim()) return detail.trim();
  }
  return undefined;
}

function firstLine(err: unknown): string {
  let text: string;
  try {
    text = err instanceof Error ? err.message : typeof err === "string" ? err : String(err);
  } catch {
    text = "";
  }
  // A Telegram request URL carries the bot token: never show it.
  const line = (text.split("\n").find((l) => l.trim())?.trim() ?? "").replace(/bot\d+:[A-Za-z0-9_-]+/g, "bot<token>").replace(/\d{5,}:[A-Za-z0-9_-]{20,}/g, "<token>");
  if (!line) return "It failed to start (no details; see ~/.tomo/logs/tomo.log).";
  return truncate(line, 240);
}

/** Why the whole daemon could not start (or stopped): for the report `tomo status` shows. */
export function explainStartupFailure(err: unknown): StartupProblem {
  if ((err as { name?: unknown } | null)?.name === "NoChannelStartedError") {
    // Thrown only when every channel failed on a setup problem (others fail fast).
    return { setup: true, reason: "None of the channels could start (see each channel below)." };
  }
  return { reason: firstLine(err) };
}
