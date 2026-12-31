/**
 * `tomo doctor`: every check with a one-line fix. Strictly read-only: never
 * writes, starts, stops or sends anything. Each check is a function of
 * {@link DoctorEnv}, so tests use a fake machine.
 */
import { observeServe, serveFinding, type ServeObservation } from "./tailscale-serve.js";
import { Command } from "commander";
import { uncleanExit, type ChannelHealth, type StartupReport, type UncleanExit } from "../startup-report.js";
import { webStartProblem, type StartupProblem } from "../startup-errors.js";
import type { ImessageChecks } from "../channels/imsg-self-echo.js";
import { IMESSAGE_SETUP_URL } from "../docs-links.js";
import { describeIgnoredTelegramDms, ignoredDmsPath, readIgnoredDms, recentIgnoredTelegramDms, type IgnoredDms } from "../ignored-dms.js";
import { isListedProviderModel } from "../runtime/model-ref.js";
import { ownerSessionKey, isDmAllowlistEntry, isOwnerHandle, type OwnerConfig } from "../owner.js";
import type { TelegramTokenCheck } from "./setup-probes.js";
import { matchesChannelBinding } from "../sessions/keys.js";
import { nodeSupported } from "../node-version.js";
import { INSTALL, loginProgram, reinstallTarget } from "../install-kind.js";
import type { McpConnectionStatusRecord } from "../mcp/connection-status-file.js";
import type { OAuthTokenStoreSummary } from "../mcp/oauth-token-summary.js";
import type { PluginResolution } from "../agent/plugins.js";
import type { CustomSkillsCheck } from "../workspace/skill-check.js";
import { opencodeEnabledInRawConfig, opencodeRuntimeStatus, type OpencodeRuntimeStatus } from "../runtime/opencode/install.js";
import { errorMessage } from "../error-text.js";
import { packageFileProblems, WEB_INDEX_HTML, type PackageFileProblem } from "../package-files.js";

/** `info`: something doctor cannot check by itself; not counted as a problem. */
type CheckStatus = "ok" | "info" | "warn" | "fail";

export interface CheckResult {
  name: string;
  status: CheckStatus;
  /** What was found, in a few words. */
  detail: string;
  /** One line: what to do about it. Only on warn/fail. */
  fix?: string;
  /** One line per item the check looked at (a server, a plugin), each with its own mark. */
  items?: CheckItem[];
}

interface CheckItem {
  status: "ok" | "info" | "warn";
  text: string;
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
  /** `retiredConfigNotice()`: settings still in the config that no longer do anything. */
  retiredConfigNotice?: string;
  /** `unknownConfigNotice()`: top-level keys of config.json Tomo does not read. */
  unknownConfigNotice?: string;
  privateOpencode?: boolean;
  authMethod: string;
  /** Why the configured Anthropic authentication can't work, or null. */
  authError: string | null;
  owner: OwnerConfig | undefined;
  telegramToken: string | undefined;
  imessageEnabled: boolean;
  imsgCliPath: string;
  webEnabled: boolean;
  /** Set when its Claude Code program is one Tomo downloads. */
  claudeDownload?: "missing" | "in-place";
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
  /** The servers config.mcpServers kept, with the token store key of those that sign in with OAuth. */
  mcpServers?: Record<string, { oauthKey?: string }>;
  /** The last MCP state per server a daemon saw (data/mcp-status.json); used only when its pid is `daemonPid`. */
  mcpStatus?: McpConnectionStatusRecord | null;
  /** What the MCP OAuth token store holds, per key, without the tokens. */
  oauthTokens?: () => OAuthTokenStoreSummary;
  /** Where each config.plugins entry resolves to, or why not (the session start's own resolution). */
  plugins?: () => PluginResolution[];
  /** The owner's own skills in <workspace>/.claude/skills/. */
  customSkills?: () => CustomSkillsCheck;
  /** What this install lacks of the package, or cannot read (package-files.ts); absent: not checked. */
  packageFileProblems?: () => PackageFileProblem[];
  /** The installed OpenCode runtime. Set only when config.json has `runtimes.opencode.enabled: true`. */
  opencodeRuntime?: () => OpencodeRuntimeStatus;
}


function fromProblem(name: string, problem: StartupProblem): CheckResult {
  return { name, status: "fail", detail: problem.reason, ...(problem.fix ? { fix: problem.fix } : {}) };
}

export async function runDoctorChecks(env: DoctorEnv): Promise<CheckResult[]> {
  const results: CheckResult[] = [nodeCheck(env), configCheck(env), await claudeCheck(env), ownerCheck(env)];
  results.push(...await telegramChecks(env), ...await imessageChecks(env));
  addDaemonChecks(env, results);
  const rest = [packageCheck(env), autostartCheck(env), await tailscaleServeCheck(env), mcpCheck(env), pluginsCheck(env), skillsCheck(env), opencodeRuntimeCheck(env), channelsCheck(env)];
  results.push(...rest.filter((r) => r !== null));
  return results;
}

function nodeCheck(env: DoctorEnv): CheckResult {
  return nodeSupported(env.nodeVersion)
    ? { name: "Node.js", status: "ok", detail: env.nodeVersion }
    : { name: "Node.js", status: "fail", detail: `${env.nodeVersion} is not supported (needs 24 or newer)`, fix: `Install Node 24 (brew install node@24), then reinstall ${reinstallTarget("plain")}` };
}

function configCheck(env: DoctorEnv): CheckResult {
  const configNotices = [env.retiredConfigNotice, env.unknownConfigNotice].filter((notice) => notice !== undefined);
  return env.configIssues.length === 0
    ? configNotices.length > 0
      ? { name: "Config", status: "warn", detail: configNotices.join("; "), fix: "Remove the setting from ~/.tomo/config.json (or the environment), or correct its name; Tomo runs the same without it" }
      : { name: "Config", status: "ok", detail: "valid" }
    : { name: "Config", status: "fail", detail: env.configIssues[0] + (env.configIssues.length > 1 ? ` (and ${env.configIssues.length - 1} more)` : ""), fix: "Fix the value in ~/.tomo/config.json, or change it with `tomo config`" };
}

function claudeMissingFix(env: DoctorEnv): string {
  switch (env.claudeDownload) {
    case "missing": return "Tomo downloads it when it starts, or `tomo login` does";
    case "in-place": return "Delete ~/.tomo/data/claude, then `tomo restart`: Tomo downloads it again";
    case undefined: return `Reinstall ${reinstallTarget("plain")}`;
  }
}

async function claudeCheck(env: DoctorEnv): Promise<CheckResult> {
  if (env.authError) return { name: "Claude", status: "fail", detail: env.authError, fix: "Fix it in `tomo config` → Anthropic authentication" };
  const auth = await env.claudeAuth();
  if (env.privateOpencode && (auth.kind === "missing" || (auth.kind === "logged-out" && env.authMethod !== "api-key"))) {
    return { name: "Claude", status: "warn", detail: "Your private chat uses OpenCode. Claude is unavailable for other sessions.", fix: auth.kind === "missing" ? claudeMissingFix(env) : "Run `tomo login` to use Claude" };
  }
  if (auth.kind === "missing") return { name: "Claude", status: "fail", detail: `Tomo's Claude Code program did not run (${auth.detail})`, fix: claudeMissingFix(env) };
  // No login needed, but turns still run on Tomo's Claude Code program.
  if (env.authMethod === "api-key") return { name: "Claude", status: "ok", detail: "using an Anthropic API key" };
  switch (auth.kind) {
    case "logged-in": return { name: "Claude", status: "ok", detail: "a stored login was found (not checked with Anthropic)" };
    case "logged-out": return { name: "Claude", status: "fail", detail: "no stored Claude login found, so Tomo can't answer", fix: "Run `tomo login`" };
    case "unknown": return { name: "Claude", status: "warn", detail: `could not tell whether Claude is signed in (${auth.detail})`, fix: "Run `tomo doctor` again; if Tomo doesn't answer, run `tomo login`" };
  }
}

function ownerCheck(env: DoctorEnv): CheckResult {
  if (!env.owner) return { name: "Owner", status: "fail", detail: "no owner is set, so Tomo answers nobody", fix: "Set yourself as the owner: `tomo config` → Owner" };
  const missing = [
    ...(env.telegramToken && (env.owner.telegram ?? []).length === 0 ? ["Telegram"] : []),
    ...(env.imessageEnabled && (env.owner.imessage ?? []).length === 0 ? ["iMessage"] : []),
  ];
  return missing.length === 0
    ? { name: "Owner", status: "ok", detail: env.owner.name }
    : { name: "Owner", status: "fail", detail: `no ${missing.join(" or ")} address for ${env.owner.name}, so Tomo ignores your messages there`, fix: "Add it: `tomo config` → Owner" };
}

async function telegramChecks(env: DoctorEnv): Promise<CheckResult[]> {
  if (!env.telegramToken) return [];
  const results: CheckResult[] = [];
  const me = await env.telegramGetMe(env.telegramToken);
  if (me.kind === "ok") results.push({ name: "Telegram", status: "ok", detail: `bot @${me.username}` });
  else if (me.kind === "rejected") results.push({ name: "Telegram", status: "fail", detail: "Telegram doesn't accept the bot token", fix: "Copy the token from @BotFather again: `tomo config` → Channels" });
  else results.push({ name: "Telegram", status: "warn", detail: `could not reach Telegram (${me.detail})`, fix: "Check the network, then run `tomo doctor` again" });
  const badIds = (env.owner?.telegram ?? []).filter((id) => !isDmAllowlistEntry("telegram", id));
  if (badIds.length > 0) {
    results.push({ name: "Telegram owner", status: "fail", detail: `"${badIds[0]}" is not a Telegram user ID (a number)`, fix: "Message @userinfobot for your ID, then `tomo config` → Owner" });
  }
  // Someone wrote to the bot and was ignored: often the owner, with a wrong ID.
  const strangers = recentIgnoredTelegramDms(env.ignoredDms, env.now).filter((e) => !isOwnerHandle(env.owner, "telegram", e.id));
  const ignored = describeIgnoredTelegramDms(strangers);
  if (ignored) results.push({ name: "Telegram owner", status: "warn", detail: ignored.detail, fix: ignored.fix });
  return results;
}

async function imessageChecks(env: DoctorEnv): Promise<CheckResult[]> {
  if (!env.imessageEnabled) return [];
  if (env.platform !== "darwin") return [{ name: "iMessage", status: "fail", detail: "iMessage needs macOS", fix: "Turn iMessage off: `tomo config` → Channels" }];
  const results: CheckResult[] = [];
  if (env.darwinMajor !== null && env.darwinMajor < 23) {
    results.push({ name: "macOS", status: "fail", detail: "iMessage needs macOS 14 (Sonoma) or newer", fix: "Update macOS, or turn iMessage off in `tomo config` → Channels" });
  }
  const version = await env.imsgVersion(env.imsgCliPath);
  results.push(version !== null
    ? { name: "imsg", status: "ok", detail: version }
    : { name: "imsg", status: "fail", detail: `imsg did not run (${env.imsgCliPath})`, fix: "Install it: brew install steipete/tap/imsg" });
  results.push(messagesDatabaseCheck(env.chatDbReadError(), env.terminalApp));
  // Asking macOS whether a program may control Messages either needs the
  // privacy database (more permissions, keyed to a program we would have to
  // guess) or shows the very prompt we would check for: say where to look.
  results.push({ name: "Automation", status: "info", detail: "can't be checked without a macOS prompt; check it by hand",
    fix: `System Settings → Privacy & Security → Automation → your terminal app (or ${loginProgram()}, if Tomo starts at login) → Messages on. Not listed yet: macOS asks the first time Tomo sends.` });
  // Only what the running Tomo saw: the file starts clean at each start.
  const checks = env.daemonPid !== null ? env.imessageChecks : null;
  const sighting = checks?.ownerAddressOnThisMac;
  // Still one of the owner's addresses (they may have changed it since).
  if (sighting && env.now - sighting.lastSeenAt < 24 * 3_600_000 && (env.owner?.imessage ?? []).some((bound) => matchesChannelBinding("imessage", sighting.address, bound))) {
    results.push({ name: "iMessage account", status: "fail", detail: `this Mac receives messages at your own address ${sighting.address}, so Tomo can't see what you send from it`, fix: `Give Tomo its own Apple ID, or remove your addresses on this Mac: ${IMESSAGE_SETUP_URL}` });
  }
  return results;
}

function messagesDatabaseCheck(dbError: ReturnType<DoctorEnv["chatDbReadError"]>, terminalApp: string): CheckResult {
  switch (dbError) {
    case "missing": return { name: "Messages database", status: "fail", detail: "no Messages history on this Mac yet", fix: "Open Messages, sign in to iMessage, and send or receive one message" };
    case "no-access": return { name: "Messages database", status: "fail", detail: `this terminal can't read it`, fix: `Give ${terminalApp} Full Disk Access: System Settings → Privacy & Security → Full Disk Access${INSTALL.kind === "app" ? `. If Tomo starts at login, ${INSTALL.name} needs it too` : ""}` };
    case null: return { name: "Messages database", status: "ok", detail: "readable from this terminal" };
  }
}

/**
 * The running daemon, or why the last one ended. A channel the running Tomo
 * reports down for the reason a check in `results` already gave replaces that
 * line in place, with the running Tomo's fix.
 */
function addDaemonChecks(env: DoctorEnv, results: CheckResult[]): void {
  const report = env.startupReport;
  if (env.daemonPid !== null) {
    const live = report && report.pid === env.daemonPid ? report : null;
    results.push({ name: "Tomo", status: "ok", detail: `running (PID ${env.daemonPid})` });
    if (live?.previousExit) results.push({ name: "Last restart", status: "info", detail: `after the last ${exitWords(live.previousExit)}`, fix: "`tomo logs` has what happened" });
    for (const [name, health] of Object.entries(live?.channels ?? {})) {
      if (name === "web") continue;
      if (health.state !== "down") continue;
      // The same failure a check above reported (a rejected bot token) becomes
      // one line, with the running Tomo's fix (restart, which the channel needs
      // to come back). A different failure keeps its own line.
      const same = results.findIndex((r) => r.name === label(name) && r.status === "fail" && sameReason(r.detail, health.problem.reason));
      if (same >= 0) results[same] = fromProblem(label(name), health.problem);
      else results.push(fromProblem(`${label(name)} (running Tomo)`, health.problem));
    }
    const web = runningWebCheck(env);
    if (web) results.push(web);
    return;
  }
  const ended = uncleanExit(report);
  if (report && ended) {
    const down = Object.entries(report.channels).filter((e): e is [string, Extract<ChannelHealth, { state: "down" }>] => e[1].state === "down");
    results.push({ name: "Tomo", status: "fail", detail: `not running; the last ${exitWords(ended)}`, fix: lastStartFix(report.problem?.fix, down.length > 0, report.waitingForFix === true) });
    for (const [name, health] of down) results.push(fromProblem(label(name), health.problem));
    return;
  }
  results.push({ name: "Tomo", status: "warn", detail: "not running", fix: "Start it: `tomo start`" });
}

/** The running Tomo's web process, when it is not serving. */
function runningWebCheck(env: DoctorEnv): CheckResult | null {
  const web = env.webState;
  if (!env.webEnabled || !web) return null;
  // Starting again after a failure (lastError kept until a ready) is not serving either.
  if (web.state !== "failed" && web.state !== "backoff" && !(web.state === "starting" && web.lastError !== null)) return null;
  const problem = webStartProblem(web.lastError, env.web?.port ?? null);
  return { name: "Web UI", status: "fail", detail: problem.reason, fix: problem.fix ?? "See `tomo status`; Tomo keeps trying it in the background" };
}

/** A broken install starts anyway: the web UI's files missing or unreadable fail it when the web UI is on, the defaults only warn. */
function packageCheck(env: DoctorEnv): CheckResult | null {
  const problems = env.packageFileProblems?.().filter((p) => env.webEnabled || p.path !== WEB_INDEX_HTML) ?? [];
  if (problems.length === 0) return null;
  const listed = (problem: PackageFileProblem["problem"]) => problems.filter((p) => p.problem === problem).map((p) => p.path);
  const missing = listed("missing");
  const unreadable = listed("unreadable");
  const target = reinstallTarget("code");
  const fromSource = INSTALL.kind === "app" ? "" : " (from a source checkout: `npm run build`)";
  return {
    name: "Install", status: problems.some((p) => p.path === WEB_INDEX_HTML) ? "fail" : "warn",
    detail: [missing.length ? `missing from this install: ${missing.join(", ")}` : "", unreadable.length ? `cannot be read: ${unreadable.join(", ")}` : ""].filter(Boolean).join("; "),
    fix: unreadable.length && !missing.length
      ? `Give the account Tomo runs as read access to the installed package's files, or reinstall ${target}`
      : `Reinstall ${target}${fromSource}, then \`tomo restart\``,
  };
}

function autostartCheck(env: DoctorEnv): CheckResult | null {
  if (!env.autostart.supported) return null;
  if (!env.autostart.enabled) return { name: "Autostart", status: "warn", detail: "off: Tomo won't start again after a restart of this Mac", fix: "Turn it on: `tomo config` → Autostart" };
  if (env.autostart.drift) return { name: "Autostart", status: "warn", detail: `the LaunchAgent is out of date (${env.autostart.drift[0]})`, fix: `Reinstall it: ${env.autostart.reinstallCommand}` };
  return { name: "Autostart", status: "ok", detail: "on" };
}

/** Tailscale Serve and web.externalOrigin must agree, or the iOS app is told the wrong thing. */
async function tailscaleServeCheck(env: DoctorEnv): Promise<CheckResult | null> {
  if (!env.webEnabled || !env.web || !env.tailscaleServe) return null;
  const finding = serveFinding(await env.tailscaleServe(), { enabled: true, ...env.web });
  return finding ? { name: "Tailscale Serve", ...finding } : null;
}

function channelsCheck(env: DoctorEnv): CheckResult | null {
  if (env.telegramToken || env.imessageEnabled || env.webEnabled) return null;
  return { name: "Channels", status: "fail", detail: "no channel, and the web UI is off", fix: "Run `tomo init`, or turn a channel on in `tomo config` → Channels" };
}

/** An expired OAuth token the running Tomo has had this long to renew counts as not renewing. */
const OAUTH_RENEW_GRACE_MS = 10 * 60_000;
const MCP_ENV_FIX = "Write the values into ~/.tomo/config.json (autostart does not see your shell's variables), then `tomo restart`";

/** One thing said about a server: its words, whether it needs attention, and what fixes it. */
interface McpNote { text: string; status?: "info" | "warn"; needs?: "login" | "reconnect"; fix?: string }

/** What the running Tomo saw and reported, plus stored OAuth sign-ins. Null with nothing configured. */
function mcpCheck(env: DoctorEnv): CheckResult | null {
  const servers = Object.entries(env.mcpServers ?? {});
  const dropped = droppedMcpEntries(env.configIssues);
  if (servers.length === 0 && dropped === 0) return null;
  const { running, live, seen } = runningMcpRecords(env);
  const tokens = servers.some(([, s]) => s.oauthKey !== undefined) ? env.oauthTokens?.() : undefined;
  const items: CheckItem[] = [];
  const fixes = new Set<string>();
  const needs = { login: [] as string[], reconnect: [] as string[] };

  for (const [name, server] of servers) {
    const notes = [
      ...(running ? [mcpConnectionNote(seen, name, env.now)] : []),
      ...mcpUnsetEnvNotes(live?.mcpMissingEnv, name),
      ...(server.oauthKey !== undefined ? [mcpOAuthNote(tokens, server.oauthKey, live, env.now)] : []),
    ];
    for (const note of notes) {
      if (note.fix) fixes.add(note.fix);
      if (note.needs) needs[note.needs].push(name);
    }
    const status = notes.some((n) => n.status === "warn") ? "warn" : notes.some((n) => n.status === "info") ? "info" : "ok";
    items.push({ status, text: `${name}: ${notes.length > 0 ? notes.map((n) => n.text).join("; ") : "configured"}` });
  }
  // Named neither here nor in the item: an invalid key may be a pasted secret. `tomo status` lists every issue.
  if (dropped > 0) items.push({ status: "info", text: `${dropped === 1 ? "1 entry" : `${dropped} entries`} not loaded: invalid as written (see Config, or \`tomo status\` for all)` });

  for (const fix of mcpNeedsFixes(needs)) fixes.add(fix);
  const warned = items.filter((i) => i.status === "warn").length;
  const detail = `${servers.length} configured${dropped > 0 ? `, ${dropped} not loaded` : ""}`
    + (warned > 0 ? `; ${warned} need${warned === 1 ? "s" : ""} attention` : "")
    + (running ? "" : " (Tomo is not running: connections not known)");
  return { name: "MCP servers", status: warned > 0 ? "warn" : "ok", detail, ...(fixes.size > 0 ? { fix: [...fixes].join("; ") } : {}), items };
}

/** The running daemon's own startup report and MCP record, each null when it has not written one (or another process did). */
function runningMcpRecords(env: DoctorEnv): { running: boolean; live: StartupReport | null; seen: McpConnectionStatusRecord["servers"] | null } {
  const running = env.daemonPid !== null;
  const live = running && env.startupReport?.pid === env.daemonPid ? env.startupReport : null;
  // The running daemon's own record: its pid, and (a reused pid) not older than its start, when its report says when that was.
  const seen = running && env.mcpStatus?.pid === env.daemonPid && (!live || env.mcpStatus.updatedAt >= live.startedAt) ? env.mcpStatus.servers : null;
  return { running, live, seen };
}

/** How to sign in or reconnect the servers that need it: the server by name when there is one, else `<server>`. */
function mcpNeedsFixes(needs: { login: string[]; reconnect: string[] }): string[] {
  const fixes: string[] = [];
  const login = [...new Set(needs.login)];
  if (login.length > 0) fixes.push(`Send Tomo \`/mcp login ${login.length === 1 ? login[0] : "<server>"}\` in a private chat`);
  if (needs.reconnect.length > 0) {
    fixes.push(`Check the server's entry in ~/.tomo/config.json and \`tomo logs\`, then send Tomo \`/mcp reconnect ${needs.reconnect.length === 1 ? needs.reconnect[0] : "<server>"}\``);
  }
  return fixes;
}

/** The server's connection as the running Tomo last recorded it (`seen`: null when it recorded none). */
function mcpConnectionNote(seen: McpConnectionStatusRecord["servers"] | null, name: string, now: number): McpNote {
  if (!seen) return { text: "connection not known (this Tomo has not recorded one yet)" };
  const state = Object.hasOwn(seen, name) ? seen[name] : undefined;
  if (!state) return { text: "not reported by a live session yet" };
  // Its sessions have closed (idle): the next one starts the server afresh, so an old failure is not a problem now.
  if (!state.live) {
    const text = `no live session now; last seen ${describeSeen(state.state)} ${roughAgo(now - (state.until ?? state.since))}`;
    return state.state !== "connected" ? { text, status: "info" } : { text };
  }
  switch (state.state) {
    case "connected": return { text: `connected ${lasting(now - state.since)}` };
    case "pending": return { text: `connecting ${lasting(now - state.since)}` };
    case "disabled": return { text: "turned off in the running Tomo", status: "info" };
    case "needs-auth": return { text: `waiting for sign-in ${lasting(now - state.since)}`, status: "warn", needs: "login" };
    default: return { text: `failing to connect ${lasting(now - state.since)}`, status: "warn", needs: "reconnect" };
  }
}

/** The variables the server's config names that were unset in the running Tomo. */
function mcpUnsetEnvNotes(missingEnv: StartupReport["mcpMissingEnv"], name: string): McpNote[] {
  const unset = missingEnv && Object.hasOwn(missingEnv, name) && Array.isArray(missingEnv[name]) ? missingEnv[name] : [];
  return unset.length > 0 ? [{ text: `unset variables: ${unset.join(", ")}`, status: "warn", fix: MCP_ENV_FIX }] : [];
}

/** The server's stored OAuth sign-in (`tokens`: undefined when the store was not read). */
function mcpOAuthNote(tokens: OAuthTokenStoreSummary | undefined, key: string, live: StartupReport | null, now: number): McpNote {
  if (!tokens) return { text: "OAuth sign-in not checked" };
  if (tokens.kind === "unreadable") {
    return { text: `the OAuth token store could not be read (${tokens.detail})`, status: "warn", fix: "Check workspace/secrets/mcp-oauth.json under ~/.tomo (doctor does not repair it)" };
  }
  const token = Object.hasOwn(tokens.tokens, key) ? tokens.tokens[key] : undefined;
  if (!token) return { text: "not signed in (no stored OAuth token)", status: "warn", needs: "login" };
  if (token.clientRejected) return { text: "the issuer rejected the stored OAuth client; sign in again", status: "warn", needs: "login" };
  const expired = token.expiresAt !== undefined && token.expiresAt <= now;
  if (expired && !token.hasRefreshToken) return { text: "OAuth sign-in expired, and there is no refresh token", status: "warn", needs: "login" };
  // Measured from when this Tomo could first have renewed it: the later of the expiry and its start.
  if (expired && live && now - Math.max(token.expiresAt!, live.startedAt) > OAUTH_RENEW_GRACE_MS) {
    return { text: "OAuth token expired and the running Tomo has not renewed it", status: "warn", needs: "login" };
  }
  if (expired) return { text: "OAuth token expired; Tomo renews it with the refresh token when it next uses it" };
  if (token.hasRefreshToken || token.expiresAt === undefined) return { text: "signed in (OAuth)" };
  return { text: `signed in (OAuth, expires ${inTime(token.expiresAt - now)}, and has no refresh token)` };
}

/** How many mcpServers entries config dropped (each is a configIssues line). */
function droppedMcpEntries(issues: readonly string[]): number {
  return issues.filter((issue) => /^mcpServers[[:]/.test(issue)).length;
}

/** Plugins: where each config.plugins entry resolves to, or why it does not. Null with none configured. */
function pluginsCheck(env: DoctorEnv): CheckResult | null {
  const results = env.plugins?.() ?? [];
  if (results.length === 0) return null;
  const items: CheckItem[] = results.map((r): CheckItem => {
    switch (r.status) {
      case "resolved":
        return r.noComponents
          ? { status: "warn", text: `${r.ref} → ${r.plugin.path}, but nothing there Claude Code can load (no skills, commands, agents, hooks or plugin.json)` }
          : { status: "ok", text: `${r.ref} → ${r.plugin.path}` };
      case "not-a-directory": return { status: "warn", text: `${r.ref}: ${r.path} is not a directory` };
      case "not-installed": return { status: "warn", text: `${r.ref}: not installed with \`claude plugin install\`${r.installedError !== undefined ? " (installed_plugins.json could not be read)" : ""}` };
      case "ambiguous": return { status: "warn", text: `${r.ref}: more than one marketplace has it (${r.matches.join(", ")}); write it as name@marketplace` };
      case "install-missing": return { status: "warn", text: `${r.ref}: installed as ${r.key}, but its folder is missing${r.path ? ` (${r.path})` : ""}` };
      case "error": return { status: "warn", text: `${r.ref}: could not be resolved (${r.error})` };
    }
  });
  const skipped = results.filter((r) => r.status !== "resolved").length;
  const warned = items.filter((i) => i.status === "warn").length;
  const loaded = results.length - skipped;
  const detail = `${loaded} of ${results.length} found${skipped > 0 ? `; ${skipped} skipped when a session starts` : ""}`;
  return warned > 0
    ? { name: "Plugins", status: "warn", detail, fix: "Fix the entry in `plugins` in ~/.tomo/config.json (install a missing one with `claude plugin install <name>`), then `tomo restart`", items }
    : { name: "Plugins", status: "ok", detail, items };
}

/** Skills: how many of the owner's own there are, and which ones Claude Code will not read as written. */
function skillsCheck(env: DoctorEnv): CheckResult | null {
  const found = env.customSkills?.();
  if (!found) return null;
  if (found.kind === "unreadable") {
    return { name: "Skills", status: "warn", detail: `the skills folder could not be read (${found.detail})`, fix: "Check the permissions of .claude/skills in Tomo's workspace" };
  }
  const more = found.truncated ? " (only the first entries were checked)" : "";
  if (found.problems.length === 0) {
    return { name: "Skills", status: "ok", detail: found.count === 0 ? `none of your own${more}` : `${found.count} of your own${more}` };
  }
  return {
    name: "Skills", status: "warn",
    detail: `${found.count} of your own; ${found.problems.length} may not load as meant${more}`,
    fix: "Start each SKILL.md with a --- block holding name: and description:, closed by ---",
    items: found.problems.map((p) => ({ status: "warn", text: `${p.name}: ${p.problem}` })),
  };
}

/** The OpenCode runtime: installed, and the version this Tomo runs on. Null unless the owner turned it on. */
export function opencodeRuntimeCheck(env: DoctorEnv): CheckResult | null {
  const status = env.opencodeRuntime?.();
  if (!status) return null;
  const name = "OpenCode runtime";
  const fix = "Run `tomo runtime install opencode`, then `tomo restart`";
  switch (status.state) {
    case "installed": return { name, status: "ok", detail: `@opencode/sdk ${status.version}` };
    case "missing": return { name, status: "warn", detail: "runtimes.opencode is on, but the runtime is not installed", fix };
    case "outdated": return { name, status: "warn", detail: `@opencode/sdk ${status.version} is installed, and this Tomo needs ${status.pinned}`, fix };
    case "broken": return { name, status: "warn", detail: `the install is not usable (${status.detail})`, fix };
  }
}

/** No line unless enabled as the daemon reads it; an unreadable config is the Config line's to report. */
export function opencodeRuntimeProbe(readConfig: () => string, status: () => OpencodeRuntimeStatus): (() => OpencodeRuntimeStatus) | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(readConfig());
  } catch {
    return undefined;
  }
  return opencodeEnabledInRawConfig(raw) ? status : undefined;
}

function describeSeen(state: string): string {
  return state === "failed" ? "failing to connect" : state === "needs-auth" ? "waiting for sign-in" : state === "pending" ? "connecting" : state === "disabled" ? "turned off" : "connected";
}

/** "5 min ago" / "just now". */
function roughAgo(ms: number): string {
  const amount = roughDuration(ms);
  return amount === null ? "just now" : `${amount} ago`;
}

/** "for 5 min" / "for under a minute". */
function lasting(ms: number): string {
  const amount = roughDuration(ms);
  return amount === null ? "for under a minute" : `for ${amount}`;
}

/** "in 2 h" / "in under a minute". */
function inTime(ms: number): string {
  const amount = roughDuration(ms);
  return amount === null ? "in under a minute" : `in ${amount}`;
}

function roughDuration(ms: number): string | null {
  const abs = Math.max(0, ms);
  return abs < 60_000 ? null : abs < 3_600_000 ? `${Math.round(abs / 60_000)} min` : abs < 48 * 3_600_000 ? `${Math.round(abs / 3_600_000)} h` : `${Math.round(abs / 86_400_000)} d`;
}

function sameReason(a: string, b: string): boolean {
  const norm = (text: string) => text.trim().replace(/\.$/, "").toLowerCase();
  return norm(a) === norm(b);
}

/** What to do about a start that failed; under autostart, that it won't retry by itself. */
/** The rest of "the last …": how a run ended badly, and why when known. */
function exitWords(exit: UncleanExit): string {
  if (exit.state === "vanished") return "run ended without a clean stop (killed, or the Mac lost power)";
  return `${exit.state === "failed" ? "start failed" : "run crashed"}${exit.problem ? `: ${exit.problem.reason}` : ""}`;
}

function lastStartFix(fix: string | undefined, channelsDown: boolean, waitingForFix: boolean): string {
  const again = waitingForFix ? "`tomo restart`" : "`tomo start`";
  const base = fix ?? (channelsDown ? `Fix the channel below, then ${again}` : waitingForFix ? `Fix it, then ${again}` : "See `tomo logs`, then `tomo start`");
  return waitingForFix ? `${base} (autostart won't retry it on its own)` : base;
}

function label(channel: string): string {
  return channel === "telegram" ? "Telegram" : channel === "imessage" ? "iMessage" : channel;
}

const MARK: Record<CheckStatus, string> = { ok: "✓", info: "?", warn: "!", fail: "✗" };
const ITEM_MARK: Record<CheckItem["status"], string> = { ok: "✓", info: "·", warn: "!" };

export function renderDoctor(results: readonly CheckResult[]): string[] {
  const width = Math.max(...results.map((r) => r.name.length));
  const lines: string[] = [];
  for (const r of results) {
    lines.push(`${MARK[r.status]} ${r.name.padEnd(width)}  ${r.detail}`);
    for (const item of r.items ?? []) lines.push(`  ${"".padEnd(width)}  ${ITEM_MARK[item.status]} ${item.text}`);
    if (r.fix && r.status !== "ok") lines.push(`  ${"".padEnd(width)}  Fix: ${r.fix}`);
  }
  const fails = results.filter((r) => r.status === "fail").length;
  const warns = results.filter((r) => r.status === "warn").length;
  lines.push("");
  lines.push(fails === 0 && warns === 0 ? "Everything looks right."
    : `${fails} problem${fails === 1 ? "" : "s"}${warns > 0 ? `, ${warns} warning${warns === 1 ? "" : "s"}` : ""}.`);
  return lines;
}

/** Without Claude Code's `auth status`, which rewrites ~/.claude.json. */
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
    return { kind: "unknown", detail: errorMessage(err) };
  }
}

async function realDoctorEnv(): Promise<DoctorEnv> {
  const { execFile } = await import("node:child_process");
  const { release } = await import("node:os");
  const { config, configIssues, imessageConfigured, retiredConfigNotice, unknownConfigNotice } = await import("../config.js");
  const { claudeDownloadState, resolveClaudeExecutable } = await import("../agent/claude-login.js");
  const { readClaudeCredentials } = await import("../agent/usage-credentials.js");
  const { isRecordedProcessLive, readPidFileRecord } = await import("./pidfile.js");
  const { readStartupReport, startupReportPath } = await import("../startup-report.js");
  const { imessageChecksPath, readImessageChecks } = await import("../channels/imsg-self-echo.js");
  const { AUTOSTART_REINSTALL_COMMAND, checkAutostartDrift, isAutostartEnabled, isMacOS } = await import("./service.js");
  const { terminalAppName } = await import("../startup-errors.js");
  const { checkTelegramToken, chatDbReadError, imsgVersion } = await import("./setup-probes.js");
  const { readWebStatus } = await import("../web/status-file.js");
  const { join } = await import("node:path");
  const { mcpConnectionStatusPath, readMcpConnectionStatus } = await import("../mcp/connection-status-file.js");
  const { readOAuthTokenSummaries } = await import("../mcp/oauth-token-summary.js");
  const { mcpOAuthTokenStorePath } = await import("../mcp/oauth.js");
  const { inspectPlugins } = await import("../agent/plugins.js");
  const { inspectCustomSkills } = await import("../workspace/skill-check.js");
  const { readFileSync } = await import("node:fs");
  const opencodeRuntime = opencodeRuntimeProbe(() => readFileSync(join(config.tomoHome, "config.json"), "utf-8"), () => opencodeRuntimeStatus(config.tomoHome));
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
    retiredConfigNotice: retiredConfigNotice(),
    unknownConfigNotice: unknownConfigNotice(),
    privateOpencode: !!config.owner && isListedProviderModel(config.sessionModelOverrides[ownerSessionKey(config.owner)] ?? "", config.runtimes.opencode),
    authMethod: config.auth.method,
    authError: config.auth.error,
    owner: config.owner,
    telegramToken: config.telegramToken || undefined,
    imessageEnabled: imessageConfigured(config),
    imsgCliPath: config.imsgCliPath,
    webEnabled: Boolean(config.web?.enabled),
    web: { port: config.web.port, externalOrigin: config.web.externalOrigin ?? null },
    tailscaleServe: () => observeServe(),
    claudeDownload: claudeDownloadState(),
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
      reinstallCommand: drift?.reinstallCommand ?? AUTOSTART_REINSTALL_COMMAND,
    },
    mcpServers: Object.fromEntries(Object.entries(config.mcpServers ?? {})
      .map(([name, entry]) => [name, entry.oauth ? { oauthKey: entry.oauth.tokenStoreKey } : {}])),
    mcpStatus: readMcpConnectionStatus(mcpConnectionStatusPath(config.tomoHome)),
    oauthTokens: () => readOAuthTokenSummaries(mcpOAuthTokenStorePath(config.workspaceDir)),
    // The same arguments as the session start (sdk-options.ts), so doctor shows what a session would load.
    plugins: () => inspectPlugins(config.plugins ?? [], undefined, config.tomoHome || undefined),
    customSkills: () => inspectCustomSkills(join(config.workspaceDir, ".claude", "skills")),
    packageFileProblems: () => packageFileProblems(),
    ...(opencodeRuntime ? { opencodeRuntime } : {}),
  };
}

export const doctorCommand = new Command("doctor")
  .description("Check what Tomo needs (Claude login, channels, permissions, autostart) and say how to fix each problem. Changes nothing.")
  .action(async () => {
    const results = await runDoctorChecks(await realDoctorEnv());
    for (const line of renderDoctor(results)) console.log(line);
    process.exitCode = results.some((r) => r.status === "fail") ? 1 : 0;
  });
