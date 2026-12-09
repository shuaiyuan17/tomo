/**
 * `tomo doctor`: check everything a working Tomo needs, and give a one-line
 * fix for each problem. STRICTLY READ-ONLY: it reads files, asks programs
 * for their status, and makes read-only network calls (Telegram's getMe).
 * It never writes config, state, credentials or permissions, never starts or
 * stops anything, and never sends a message.
 *
 * Every check is a function of {@link DoctorEnv}, so tests run them against a
 * fake machine.
 */
import { observeServe, serveFinding, type ServeObservation } from "./tailscale-serve.js";
import { Command } from "commander";
import type { ChannelHealth, StartupReport } from "../startup-report.js";
import type { StartupProblem } from "../startup-errors.js";
import type { ImessageChecks } from "../channels/imsg-self-echo.js";
import { IMESSAGE_SETUP_URL } from "../docs-links.js";
import { describeIgnoredTelegramDms, ignoredDmsPath, readIgnoredDms, recentIgnoredTelegramDms, type IgnoredDms } from "../ignored-dms.js";
import { isOwnerHandle, type OwnerConfig } from "../owner.js";
import type { TelegramTokenCheck } from "./setup-probes.js";
import { matchesChannelBinding } from "../sessions/keys.js";
import { nodeSupported } from "../node-version.js";

/** `info`: something doctor cannot check by itself; not counted as a problem. */
export type CheckStatus = "ok" | "info" | "warn" | "fail";

export interface CheckResult {
  name: string;
  status: CheckStatus;
  /** What was found, in a few words. */
  detail: string;
  /** One line: what to do about it. Only on warn/fail. */
  fix?: string;
}


export type ClaudeAuthCheck =
  | { kind: "logged-in"; method: string }
  | { kind: "logged-out" }
  | { kind: "missing"; detail: string }
  | { kind: "unknown"; detail: string };

/** Everything the checks read: the real machine in `tomo doctor`, a fake one in tests. */
export interface DoctorEnv {
  nodeVersion: string;
  platform: string;
  /** Darwin kernel major version (macOS 14 = 23); null elsewhere. */
  darwinMajor: number | null;
  configIssues: readonly string[];
  authMethod: string;
  /** Why the configured Anthropic authentication can't work, or null. */
  authError: string | null;
  liteLlmConfigured: boolean;
  owner: OwnerConfig | undefined;
  telegramToken: string | undefined;
  imessageEnabled: boolean;
  imsgCliPath: string;
  webEnabled: boolean;
  claudeAuth: () => Promise<ClaudeAuthCheck>;
  telegramGetMe: (token: string) => Promise<TelegramTokenCheck>;
  /** `imsg --version`, or null when it does not run. */
  imsgVersion: (cliPath: string) => Promise<string | null>;
  /** Try to read chat.db once from this process: null when it works, else why not. */
  chatDbReadError: () => "missing" | "no-access" | null;
  /** The app that needs Full Disk Access for reads from this terminal. */
  terminalApp: string;
  daemonPid: number | null;
  startupReport: StartupReport | null;
  imessageChecks: ImessageChecks | null;
  /** DMs the daemon ignored as not the owner's (ignored-dms.json). */
  ignoredDms: IgnoredDms;
  /** The running daemon's web UI state (web-status.json), when it wrote one. */
  webState: { state: string; lastError: string | null } | null;
  now: number;
  autostart: { supported: boolean; enabled: boolean; drift: string[] | null; reinstallCommand: string };
  /** The web UI's port and web.externalOrigin, for the Tailscale Serve check. */
  web?: { port: number; externalOrigin: string | null };
  /** Tailscale's view of this machine and its Serve settings (read-only). */
  tailscaleServe?: () => Promise<ServeObservation>;
}


function fromProblem(name: string, problem: StartupProblem): CheckResult {
  return { name, status: "fail", detail: problem.reason, ...(problem.fix ? { fix: problem.fix } : {}) };
}

export async function runDoctorChecks(env: DoctorEnv): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  const add = (r: CheckResult) => results.push(r);

  // Node
  add(nodeSupported(env.nodeVersion)
    ? { name: "Node.js", status: "ok", detail: env.nodeVersion }
    : { name: "Node.js", status: "fail", detail: `${env.nodeVersion} is not supported (needs 22.16+ or 24+)`, fix: "Install Node 24 (brew install node@24), then reinstall Tomo: npm install -g tomo-ai" });

  // Config
  add(env.configIssues.length === 0
    ? { name: "Config", status: "ok", detail: "valid" }
    : { name: "Config", status: "fail", detail: env.configIssues[0] + (env.configIssues.length > 1 ? ` (and ${env.configIssues.length - 1} more)` : ""), fix: "Fix the value in ~/.tomo/config.json, or change it with `tomo config`" });

  // Claude
  if (env.authError) {
    add({ name: "Claude", status: "fail", detail: env.authError, fix: "Fix it in `tomo config` → Anthropic authentication" });
  } else if (env.authMethod === "api-key") {
    // No login needed, but turns still run on Tomo's Claude Code program.
    const auth = await env.claudeAuth();
    add(auth.kind === "missing"
      ? { name: "Claude", status: "fail", detail: `Tomo's Claude Code program did not run (${auth.detail})`, fix: "Reinstall Tomo: npm install -g tomo-ai" }
      : { name: "Claude", status: "ok", detail: "using an Anthropic API key" });
  } else {
    const auth = await env.claudeAuth();
    if (auth.kind === "logged-in") add({ name: "Claude", status: "ok", detail: "a stored login was found (not checked with Anthropic)" });
    else if (auth.kind === "logged-out") {
      add(env.liteLlmConfigured
        ? { name: "Claude", status: "warn", detail: "not signed in; fine only if every model goes through LiteLLM", fix: "Run `tomo login` if Tomo should also use Claude" }
        : { name: "Claude", status: "fail", detail: "no stored Claude login found, so Tomo can't answer", fix: "Run `tomo login`" });
    } else if (auth.kind === "missing") {
      add({ name: "Claude", status: "fail", detail: `Tomo's Claude Code program did not run (${auth.detail})`, fix: "Reinstall Tomo: npm install -g tomo-ai" });
    } else {
      add({ name: "Claude", status: "warn", detail: `could not tell whether Claude is signed in (${auth.detail})`, fix: "Run `tomo doctor` again; if Tomo doesn't answer, run `tomo login`" });
    }
  }

  // Owner
  const telegramOwner = env.owner?.telegram ?? [];
  const imessageOwner = env.owner?.imessage ?? [];
  if (!env.owner) {
    add({ name: "Owner", status: "fail", detail: "no owner is set, so Tomo answers nobody", fix: "Set yourself as the owner: `tomo config` → Owner" });
  } else {
    const missing = [
      ...(env.telegramToken && telegramOwner.length === 0 ? ["Telegram"] : []),
      ...(env.imessageEnabled && imessageOwner.length === 0 ? ["iMessage"] : []),
    ];
    add(missing.length === 0
      ? { name: "Owner", status: "ok", detail: env.owner.name }
      : { name: "Owner", status: "fail", detail: `no ${missing.join(" or ")} address for ${env.owner.name}, so Tomo ignores your messages there`, fix: "Add it: `tomo config` → Owner" });
  }

  // Telegram
  if (env.telegramToken) {
    const me = await env.telegramGetMe(env.telegramToken);
    if (me.kind === "ok") add({ name: "Telegram", status: "ok", detail: `bot @${me.username}` });
    else if (me.kind === "rejected") add({ name: "Telegram", status: "fail", detail: "Telegram doesn't accept the bot token", fix: "Copy the token from @BotFather again: `tomo config` → Channels" });
    else add({ name: "Telegram", status: "warn", detail: `could not reach Telegram (${me.detail})`, fix: "Check the network, then run `tomo doctor` again" });
    const badIds = telegramOwner.filter((id) => !/^-?\d+$/.test(id));
    if (badIds.length > 0) {
      add({ name: "Telegram owner", status: "fail", detail: `"${badIds[0]}" is not a Telegram user ID (a number)`, fix: "Message @userinfobot for your ID, then `tomo config` → Owner" });
    }
    // Someone wrote to the bot and was ignored: often the owner, with a wrong ID.
    const strangers = recentIgnoredTelegramDms(env.ignoredDms, env.now).filter((e) => !isOwnerHandle(env.owner, "telegram", e.id));
    const ignored = describeIgnoredTelegramDms(strangers);
    if (ignored) add({ name: "Telegram owner", status: "warn", detail: ignored.detail, fix: ignored.fix });
  }

  // iMessage
  if (env.imessageEnabled) {
    if (env.platform !== "darwin") {
      add({ name: "iMessage", status: "fail", detail: "iMessage needs macOS", fix: "Turn iMessage off: `tomo config` → Channels" });
    } else {
      if (env.darwinMajor !== null && env.darwinMajor < 23) {
        add({ name: "macOS", status: "fail", detail: "iMessage needs macOS 14 (Sonoma) or newer", fix: "Update macOS, or turn iMessage off in `tomo config` → Channels" });
      }
      const version = await env.imsgVersion(env.imsgCliPath);
      add(version !== null
        ? { name: "imsg", status: "ok", detail: version }
        : { name: "imsg", status: "fail", detail: `imsg did not run (${env.imsgCliPath})`, fix: "Install it: brew install steipete/tap/imsg" });
      const dbError = env.chatDbReadError();
      if (dbError === "missing") {
        add({ name: "Messages database", status: "fail", detail: "no Messages history on this Mac yet", fix: "Open Messages, sign in to iMessage, and send or receive one message" });
      } else if (dbError === "no-access") {
        add({ name: "Messages database", status: "fail", detail: `this terminal can't read it`, fix: `Give ${env.terminalApp} Full Disk Access: System Settings → Privacy & Security → Full Disk Access` });
      } else {
        add({ name: "Messages database", status: "ok", detail: "readable from this terminal" });
      }
      // Asking macOS whether a program may control Messages either needs the
      // privacy database (more permissions, and the answer is keyed to a
      // program we would have to guess) or shows the very prompt we'd check
      // for. So: say where to look.
      add({ name: "Automation", status: "info", detail: "can't be checked without a macOS prompt; check it by hand",
        fix: "System Settings → Privacy & Security → Automation → your terminal app (or node, if Tomo starts at login) → Messages on. Not listed yet: macOS asks the first time Tomo sends." });
      // Only what the running Tomo saw: the file starts clean at each start.
      const checks = env.daemonPid !== null ? env.imessageChecks : null;
      const sighting = checks?.ownerAddressOnThisMac;
      // Still one of the owner's addresses (they may have changed it since).
      if (sighting && env.now - sighting.lastSeenAt < 24 * 3_600_000 && imessageOwner.some((bound) => matchesChannelBinding("imessage", sighting.address, bound))) {
        add({ name: "iMessage account", status: "fail", detail: `this Mac receives messages at your own address ${sighting.address}, so Tomo can't see what you send from it`, fix: `Give Tomo its own Apple ID, or remove your addresses on this Mac: ${IMESSAGE_SETUP_URL}` });
      }
    }
  }

  // The running daemon, or why the last one ended
  const report = env.startupReport;
  if (env.daemonPid !== null) {
    const live = report && report.pid === env.daemonPid ? report : null;
    add({ name: "Tomo", status: "ok", detail: `running (PID ${env.daemonPid})` });
    for (const [name, health] of Object.entries(live?.channels ?? {})) {
      if (name === "web") continue;
      if (health.state !== "down") continue;
      // The same failure the check above already reported (a rejected bot
      // token): one line, not two, keeping the running Tomo's fix (it says
      // to restart, which the channel needs to come back). A different
      // failure keeps its own line.
      const same = results.findIndex((r) => r.name === label(name) && r.status === "fail" && sameReason(r.detail, health.problem.reason));
      if (same >= 0) results[same] = fromProblem(label(name), health.problem);
      else add(fromProblem(`${label(name)} (running Tomo)`, health.problem));
    }
    if (env.webEnabled && env.webState && (env.webState.state === "failed" || env.webState.state === "backoff")) {
      add({ name: "Web UI", status: "fail", detail: `not serving${env.webState.lastError ? ` (${env.webState.lastError})` : ""}`, fix: "See `tomo status`; if another program holds the port, change web.port in config.json and `tomo restart`" });
    }
  } else if (report && (report.state === "failed" || report.state === "crashed")) {
    const down = Object.entries(report.channels).filter((e): e is [string, Extract<ChannelHealth, { state: "down" }>] => e[1].state === "down");
    add({ name: "Tomo", status: "fail", detail: `not running; the last start ${report.state === "failed" ? "failed" : "crashed"}${report.problem ? `: ${report.problem.reason}` : ""}`, fix: lastStartFix(report.problem?.fix, down.length > 0, report.waitingForFix === true) });
    for (const [name, health] of down) add(fromProblem(label(name), health.problem));
  } else {
    add({ name: "Tomo", status: "warn", detail: "not running", fix: "Start it: `tomo start`" });
  }

  // Autostart
  if (env.autostart.supported) {
    if (!env.autostart.enabled) add({ name: "Autostart", status: "warn", detail: "off: Tomo won't start again after a restart of this Mac", fix: "Turn it on: `tomo config` → Autostart" });
    else if (env.autostart.drift) add({ name: "Autostart", status: "warn", detail: `the LaunchAgent is out of date (${env.autostart.drift[0]})`, fix: `Reinstall it: ${env.autostart.reinstallCommand}` });
    else add({ name: "Autostart", status: "ok", detail: "on" });
  }

  // Tailscale Serve and web.externalOrigin must agree, or the iOS app is told the wrong thing.
  if (env.webEnabled && env.web && env.tailscaleServe) {
    const finding = serveFinding(await env.tailscaleServe(), { enabled: true, ...env.web });
    if (finding) add({ name: "Tailscale Serve", ...finding });
  }

  if (!env.telegramToken && !env.imessageEnabled && !env.webEnabled) {
    add({ name: "Channels", status: "fail", detail: "no channel, and the web UI is off", fix: "Run `tomo init`, or turn a channel on in `tomo config` → Channels" });
  }
  return results;
}

function sameReason(a: string, b: string): boolean {
  const norm = (text: string) => text.trim().replace(/\.$/, "").toLowerCase();
  return norm(a) === norm(b);
}

/** What to do about a start that failed; under autostart, that it won't retry by itself. */
function lastStartFix(fix: string | undefined, channelsDown: boolean, waitingForFix: boolean): string {
  const again = waitingForFix ? "`tomo restart`" : "`tomo start`";
  const base = fix ?? (channelsDown ? `Fix the channel below, then ${again}` : waitingForFix ? `Fix it, then ${again}` : "See `tomo logs`, then `tomo start`");
  return waitingForFix ? `${base} (autostart won't retry it on its own)` : base;
}

function label(channel: string): string {
  return channel === "telegram" ? "Telegram" : channel === "imessage" ? "iMessage" : channel;
}

const MARK: Record<CheckStatus, string> = { ok: "✓", info: "?", warn: "!", fail: "✗" };

export function renderDoctor(results: readonly CheckResult[]): string[] {
  const width = Math.max(...results.map((r) => r.name.length));
  const lines: string[] = [];
  for (const r of results) {
    lines.push(`${MARK[r.status]} ${r.name.padEnd(width)}  ${r.detail}`);
    if (r.fix && r.status !== "ok") lines.push(`  ${"".padEnd(width)}  Fix: ${r.fix}`);
  }
  const fails = results.filter((r) => r.status === "fail").length;
  const warns = results.filter((r) => r.status === "warn").length;
  lines.push("");
  lines.push(fails === 0 && warns === 0 ? "Everything looks right."
    : `${fails} problem${fails === 1 ? "" : "s"}${warns > 0 ? `, ${warns} warning${warns === 1 ? "" : "s"}` : ""}.`);
  return lines;
}

/**
 * Whether Claude is signed in, without running Claude Code's login machinery
 * (its `auth status` rewrites ~/.claude.json): does its program run, and are
 * its stored OAuth credentials there (Keychain on macOS, else the file)?
 */
export async function claudeLoginState(
  version: () => Promise<boolean>,
  credentials: () => Promise<{ claudeAiOauth?: { accessToken?: string; refreshToken?: string } }>,
): Promise<ClaudeAuthCheck> {
  if (!(await version())) return { kind: "missing", detail: "it did not start" };
  try {
    const oauth = (await credentials()).claudeAiOauth;
    return oauth?.accessToken || oauth?.refreshToken ? { kind: "logged-in", method: "Claude account" } : { kind: "logged-out" };
  } catch (err) {
    const kind = (err as { kind?: unknown }).kind;
    if (kind === "keychain_not_found" || kind === "file_missing") return { kind: "logged-out" };
    return { kind: "unknown", detail: err instanceof Error ? err.message : String(err) };
  }
}

async function realDoctorEnv(): Promise<DoctorEnv> {
  const { execFile } = await import("node:child_process");
  const { release } = await import("node:os");
  const { config, configIssues, imessageConfigured } = await import("../config.js");
  const { resolveClaudeExecutable } = await import("../agent/claude-login.js");
  const { readClaudeCredentials } = await import("../agent/usage-credentials.js");
  const { isRecordedProcessLive, readPidFileRecord } = await import("./pidfile.js");
  const { readStartupReport, startupReportPath } = await import("../startup-report.js");
  const { imessageChecksPath, readImessageChecks } = await import("../channels/imsg-self-echo.js");
  const { checkAutostartDrift, isAutostartEnabled, isMacOS } = await import("./service.js");
  const { terminalAppName } = await import("../startup-errors.js");
  const { checkTelegramToken, chatDbReadError, imsgVersion } = await import("./setup-probes.js");
  const { readWebStatus } = await import("../web/status-file.js");
  // Read the pid file without the lock or stale-file cleanup `tomo status` does: doctor writes nothing.
  const pidRecord = readPidFileRecord();
  const daemonPid = pidRecord && isRecordedProcessLive(pidRecord) ? pidRecord.pid : null;
  let drift: ReturnType<typeof checkAutostartDrift> = null;
  try { drift = isMacOS() && isAutostartEnabled() ? checkAutostartDrift() : null; } catch { /* reported as up to date */ }
  return {
    nodeVersion: process.version,
    platform: process.platform,
    darwinMajor: process.platform === "darwin" ? Number(release().split(".")[0]) : null,
    configIssues,
    authMethod: config.auth.method,
    authError: config.auth.error,
    liteLlmConfigured: config.litellm !== null,
    owner: config.owner,
    telegramToken: config.telegramToken || undefined,
    imessageEnabled: imessageConfigured(config),
    imsgCliPath: config.imsgCliPath,
    webEnabled: Boolean(config.web?.enabled),
    web: { port: config.web.port, externalOrigin: config.web.externalOrigin ?? null },
    tailscaleServe: () => observeServe(),
    claudeAuth: () => claudeLoginState(
      () => new Promise((resolve) => { execFile(resolveClaudeExecutable(), ["--version"], { timeout: 15_000 }, (err) => resolve(!err)); }),
      readClaudeCredentials,
    ),
    telegramGetMe: (token) => checkTelegramToken(token),
    imsgVersion,
    chatDbReadError: () => chatDbReadError(config.imsgDbPath ?? undefined),
    terminalApp: terminalAppName() ?? "your terminal app",
    daemonPid,
    startupReport: readStartupReport(startupReportPath(config.tomoHome)),
    imessageChecks: readImessageChecks(imessageChecksPath(config.tomoHome)),
    ignoredDms: readIgnoredDms(ignoredDmsPath(config.tomoHome)),
    webState: (() => { const r = readWebStatus(config.tomoHome); return r && daemonPid !== null && r.daemonPid === daemonPid ? r : null; })(),
    now: Date.now(),
    autostart: {
      supported: isMacOS(),
      enabled: isMacOS() && isAutostartEnabled(),
      drift: drift ? drift.differences : null,
      reinstallCommand: drift?.reinstallCommand ?? "tomo autostart reinstall",
    },
  };
}

export const doctorCommand = new Command("doctor")
  .description("Check what Tomo needs (Claude login, channels, permissions, autostart) and say how to fix each problem. Changes nothing.")
  .action(async () => {
    const results = await runDoctorChecks(await realDoctorEnv());
    for (const line of renderDoctor(results)) console.log(line);
    process.exitCode = results.some((r) => r.status === "fail") ? 1 : 0;
  });
