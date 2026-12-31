import { appRunning, INSTALL, reinstallTarget } from "./install-kind.js";
import { truncate } from "./truncate.js";

/** For `tomo start`, `status` and the log instead of a stack trace. Never throws. */

export interface StartupProblem {
  /** What is wrong, in one sentence. */
  reason: string;
  /** What to do about it, when we know. */
  fix?: string;
  /** Only the person can fix it: the other channels run without this one. Anything else fails the start. */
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
 * Under a LaunchAgent that restarts only failed exits, the same setup problem
 * `SETUP_FAILURES_BEFORE_GIVING_UP` starts in a row exits 0 (retrying cannot
 * help); otherwise, and outside launchd, 1.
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

/** The program that started Tomo: the app when its own node runs this, node under the LaunchAgent, else the terminal app. */
export function fullDiskAccessHolder(env: NodeJS.ProcessEnv = process.env, execPath = process.execPath): string {
  const own = appRunning(execPath);
  if (own) return own.name;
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
    if (channel === "web") return explainWeb(err);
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

/** The web channel's WebNotServing (channels/web.ts), matched by shape to keep this module light. */
function explainWeb(err: unknown): StartupProblem {
  const e = err as { name?: unknown; lastError?: unknown; port?: unknown } | null;
  if (e?.name !== "WebNotServing") return { reason: firstLine(err) };
  return webStartProblem(typeof e.lastError === "string" ? e.lastError : null, typeof e.port === "number" ? e.port : null);
}

/** The web supervisor's `lastError` (web-status.json) for the failures that need the owner: worded below and in the owner's notice. */
export const WEB_PORT_IN_USE = "port in use";
export const WEB_ASSETS_MISSING = "web UI files missing";
export const WEB_TOKEN_UNUSABLE = "web token unusable";

/** Why the web process is not serving, from its supervisor's `lastError` (web-status.json). The supervisor keeps retrying in every case. */
export function webStartProblem(lastError: string | null, port: number | null): StartupProblem {
  if (lastError === WEB_PORT_IN_USE) {
    return {
      reason: `Another program is using the web UI's port${port ? ` (${port})` : ""}, so the web UI is not reachable.`,
      fix: "Stop that program, or set another `web.port` in ~/.tomo/config.json, then run `tomo restart`.",
    };
  }
  if (lastError === WEB_ASSETS_MISSING) {
    return {
      setup: true,
      reason: "This Tomo install has no web UI files (dist/web-assets), so the web UI is not reachable.",
      fix: `Reinstall ${reinstallTarget("parens")}${INSTALL.kind === "app" ? "" : ", or run `npm run build` in a source checkout"}, then \`tomo restart\`.`,
    };
  }
  if (lastError === WEB_TOKEN_UNUSABLE) {
    return {
      setup: true,
      reason: "Tomo cannot read or write the web UI's access token (~/.tomo/web-token), so the web UI is not reachable.",
      fix: "Make ~/.tomo/web-token a file Tomo can read and write (if it is a folder, remove it; a new token is made), then `tomo restart`.",
    };
  }
  // Fits a first start that failed and a process that crashed after serving.
  return { reason: `The web UI is not serving${lastError ? ` (${lastError})` : ""}.` };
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
