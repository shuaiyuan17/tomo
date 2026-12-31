import { IMESSAGE_SETUP_URL } from "../docs-links.js";
import { randomInt } from "node:crypto";
import { execFile, spawnSync } from "node:child_process";
import { installClaude } from "../agent/claude-install.js";
import { claudeMissing, resolveClaudeExecutable, verifyClaudeLogin } from "../agent/claude-login.js";
import { ownerBindings, ownerSessionKey, OWNER_CHANNELS, type OwnerConfig } from "../owner.js";
import { SessionStore } from "../sessions/store.js";
import { legacySessionKeysForBinding } from "../sessions/keys.js";
import {
  currentOwner,
  deriveOwnerName,
  promptImessageOwnerHandles,
  promptTelegramUserId,
  type PromptPort,
} from "./config/owner-setup.js";
import { childEnv } from "../child-env.js";
import { errorMessage } from "../error-text.js";
import { isRecord } from "../is-record.js";
import { parseAnthropicAuthConfig } from "../auth.js";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { LAUNCH_AGENT_PATH } from "./service.js";
import type { TelegramSenders, TelegramTokenCheck } from "./setup-probes.js";
import { isExecutableFile } from "../fs-utils.js";
import { INSTALL, loginProgram } from "../install-kind.js";

export type InitChannel = "telegram" | "imessage";

export interface InitAnswers {
  /** Write `auth`: an API key pasted in init, or ANTHROPIC_API_KEY the user chose to save. */
  auth?: { method: "api-key"; apiKey: string };
  userName: string;
  channels: InitChannel[];
  telegramToken?: string;
  telegramUserId?: string;
  /** Normalized handles; empty when the user explicitly chose to add them later. */
  imessageHandles?: string[];
  /** imsg's absolute path, when Tomo started at login would not find it on its PATH. */
  imsgCliPath?: string;
  model: string;
  city?: string;
  groupSecret?: string | null;
}

/** A single `owner`, never `identities`, and no allowlist: groups stay off until activated with the secret. */
export function buildInitConfig(a: InitAnswers & { ownerName?: string }): { config: Record<string, unknown>; owner: OwnerConfig } {
  const owner: OwnerConfig = {
    name: a.ownerName ?? deriveOwnerName(a.userName),
    ...(a.userName.trim() ? { displayName: a.userName.trim() } : {}),
    telegram: a.channels.includes("telegram") && a.telegramUserId ? [a.telegramUserId] : [],
    imessage: a.channels.includes("imessage") ? [...(a.imessageHandles ?? [])] : [],
  };
  const channels: Record<string, Record<string, unknown>> = {};
  if (a.channels.includes("telegram") && a.telegramToken) channels.telegram = { token: a.telegramToken };
  if (a.channels.includes("imessage")) channels.imessage = { provider: "imsg", ...(a.imsgCliPath ? { cliPath: a.imsgCliPath } : {}) };
  const config: Record<string, unknown> = {
    owner: {
      name: owner.name,
      ...(owner.displayName ? { displayName: owner.displayName } : {}),
      telegram: owner.telegram,
      imessage: owner.imessage,
    },
    channels,
    model: a.model,
  };
  if (a.city?.trim()) config.city = a.city.trim();
  if (a.groupSecret) config.groupSecret = a.groupSecret;
  if (a.auth) config.auth = a.auth;
  return { config, owner };
}

/** Prompts the channel step needs on top of PromptPort. */
export interface InitPromptPort extends PromptPort {
  multiselect(opts: {
    message: string;
    options: Array<{ value: string; label: string; hint?: string }>;
    required?: boolean;
  }): Promise<string[] | symbol>;
  password(opts: { message: string }): Promise<string | symbol>;
  note(message: string, title?: string): void;
}

export interface ChannelSetupResult {
  channels: InitChannel[];
  telegramToken?: string;
  telegramUserId?: string;
  imessageHandles?: string[];
  imsgCliPath?: string;
}

/** What runChannelSetup is given beyond the prompts. */
interface ChannelSetupOptions {
  isMac: boolean;
  probeImsg: () => Promise<boolean>;
  /** Checks a pasted token with Telegram (getMe). Unset: only its shape is checked. */
  checkTelegramToken?: (token: string) => Promise<TelegramTokenCheck>;
  /** Reads who messaged the bot (getUpdates), to fill in the owner's ID. */
  telegramSenders?: (token: string, code: string) => Promise<TelegramSenders>;
  /** The one-time code the owner sends the bot. */
  makeCode?: () => string;
  /** Reads the Messages database once from this process. */
  chatDbReadError?: () => "missing" | "no-access" | null;
  /** The app that needs Full Disk Access for that read. */
  terminalApp?: string;
  /** imsg's absolute path to save, when the LaunchAgent's PATH would miss it (imsgPathForLaunchd). */
  locateImsg?: () => string | undefined;
}

/** Null when cancelled; neither channel is fine (the web UI is always on). */
export async function runChannelSetup(prompts: InitPromptPort, opts: ChannelSetupOptions): Promise<ChannelSetupResult | null> {
  const channels = await pickChannels(prompts, opts.isMac);
  if (channels === null) return null;
  const result: ChannelSetupResult = { channels };
  if (channels.length === 0) {
    // The web UI only answers while you are on it: nothing reaches you unasked.
    prompts.log.info("Tomo answers you in the web UI. Reminders, scheduled tasks and notices need Telegram or iMessage; add one any time with `tomo config` → Channels.");
  }
  if (channels.includes("telegram") && !await telegramSetup(prompts, opts, result)) return null;
  if (result.channels.includes("imessage") && !await imessageSetup(prompts, opts, result)) return null;
  return result;
}

/** The channels picked (none: the web UI only), asked again until something is; null when cancelled. */
async function pickChannels(prompts: InitPromptPort, isMac: boolean): Promise<InitChannel[] | null> {
  for (;;) {
    const picked = await prompts.multiselect({
      message: "Where will you talk to Tomo? (space to select; the web UI in your browser is always on)",
      options: [
        { value: "telegram", label: "Telegram", hint: "a bot you create with @BotFather" },
        { value: "imessage", label: "iMessage", hint: isMac ? "this Mac's Messages app, via the imsg CLI" : "macOS only" },
        { value: "web", label: "Just the web UI for now", hint: "add Telegram or iMessage later with `tomo config`" },
      ],
      required: true,
    });
    if (prompts.isCancel(picked)) return null;
    const values = picked as string[];
    let channels = values.filter((c): c is InitChannel => c === "telegram" || c === "imessage");
    if (channels.includes("imessage") && !isMac) {
      prompts.log.warn("iMessage needs macOS; skipping it.");
      channels = channels.filter((c) => c !== "imessage");
    }
    if (channels.length > 0 || values.includes("web")) return channels;
    prompts.log.warn("Pick a channel, or \"Just the web UI for now\".");
  }
}

/** The bot token and the owner's Telegram ID, into `result`; Telegram dropped from it when skipped. False when cancelled. */
async function telegramSetup(prompts: InitPromptPort, opts: ChannelSetupOptions, result: ChannelSetupResult): Promise<boolean> {
  prompts.note([
    "To connect Tomo to Telegram, you need a bot token:",
    "",
    "  1. Open Telegram and message @BotFather",
    "  2. Send /newbot, choose a name and a username ending in \"bot\"",
    "  3. BotFather replies with a token like: 123456:ABC-DEF...",
    "  4. Also send /setprivacy → select your bot → Disable",
    "     (so Tomo can read group messages once you activate a group)",
    "",
    "  Open BotFather: https://t.me/BotFather",
  ].join("\n"), "Telegram");
  const token = await askBotToken(prompts, opts.checkTelegramToken);
  if (token === null) return false;
  if (token === "skip") {
    result.channels = result.channels.filter((c) => c !== "telegram");
    prompts.log.info(result.channels.length > 0
      ? "Skipped Telegram. Add it any time with `tomo config` → Channels."
      : "Skipped Telegram: Tomo answers you in the web UI for now. Reminders, scheduled tasks and notices need Telegram or iMessage; add one any time with `tomo config` → Channels.");
    return true;
  }
  result.telegramToken = token.value;
  if (token.bot && opts.telegramSenders) {
    const senders = opts.telegramSenders;
    const code = (opts.makeCode ?? (() => String(100000 + randomInt(900000))))();
    const found = await findOwnTelegramId(prompts, token.bot, code, () => senders(token.value, code));
    if (found === null) return false;
    if (found) result.telegramUserId = found;
  }
  if (!result.telegramUserId) {
    prompts.log.info("Your Telegram user ID makes you the owner: only you get answered in DMs. Message @userinfobot to find it.");
    const id = await promptTelegramUserId(prompts);
    if (id === null) return false;
    result.telegramUserId = id;
  }
  return true;
}

/**
 * A bot token of the right shape that Telegram did not refuse, with the bot's
 * name when Telegram confirmed it; "skip" when the owner gave up on a refused
 * one, null when cancelled.
 */
async function askBotToken(prompts: InitPromptPort, check: ChannelSetupOptions["checkTelegramToken"]): Promise<{ value: string; bot?: string } | "skip" | null> {
  for (;;) {
    const token = await prompts.password({ message: "Paste your bot token" });
    if (prompts.isCancel(token)) return null;
    const value = String(token ?? "").trim();
    if (!/^\d+:.+$/.test(value)) {
      prompts.log.warn("That doesn't look like a bot token. It should be like: 123456:ABC-DEF...");
      continue;
    }
    const checked = check ? await check(value) : null;
    if (checked?.kind === "rejected") {
      prompts.log.warn("Telegram doesn't accept this token. Copy it again from @BotFather (the whole line after \"Use this token\").");
      const next = await prompts.select({
        message: "What now?",
        options: [
          { value: "retry", label: "Paste another token" },
          { value: "skip", label: "Skip Telegram for now", hint: "add it later with `tomo config` → Channels" },
        ],
      });
      if (prompts.isCancel(next)) return null;
      if (next === "skip") return "skip";
      continue;
    }
    if (checked?.kind === "ok") { prompts.log.success(`Connected to your bot @${checked.username}`); return { value, bot: checked.username }; }
    if (checked?.kind === "unreachable") prompts.log.warn(`Couldn't reach Telegram to check the token (${checked.detail}); keeping it. \`tomo doctor\` checks it later.`);
    return { value };
  }
}

/** imsg and the Messages database checked, and the owner's handles, into `result`. False when cancelled. */
async function imessageSetup(prompts: InitPromptPort, opts: ChannelSetupOptions, result: ChannelSetupResult): Promise<boolean> {
  prompts.note([
    "Tomo needs its own iMessage address: on this Mac, Messages must not use",
    "your everyday number or email, or Tomo can't see what you send.",
    "",
    "  1. Best: sign in to Messages here with a separate Apple ID for Tomo.",
    "     Using your own Apple ID works too, with two settings changed;",
    "     group chats then mostly don't work. See the guide below.",
    "  2. Install imsg: brew install steipete/tap/imsg",
    "  3. Give Full Disk Access to the app that starts Tomo (your terminal,",
    `     or ${loginProgram()} when Tomo starts at login), then allow it to control`,
    "     Messages when macOS asks.",
    "",
    `Step by step: ${IMESSAGE_SETUP_URL}`,
  ].join("\n"), "iMessage");
  if (!(await opts.probeImsg())) {
    prompts.log.warn("imsg was not found. Install it (brew install steipete/tap/imsg) before `tomo start`, or set its path with `tomo config` → Channels → iMessage.");
  } else {
    const cliPath = opts.locateImsg?.();
    if (cliPath) {
      result.imsgCliPath = cliPath;
      prompts.log.info(`imsg is at ${cliPath}, outside the PATH Tomo gets when it starts at login; saving that full path.`);
    }
  }
  const dbError = opts.chatDbReadError?.();
  if (dbError === null) {
    prompts.log.success("This terminal can read the Messages database.");
  } else if (dbError === "no-access") {
    prompts.log.warn(`This terminal can't read the Messages database yet. Give ${opts.terminalApp ?? "your terminal app"} Full Disk Access (System Settings → Privacy & Security → Full Disk Access), then quit and reopen it. If Tomo starts at login, ${INSTALL.kind === "app" ? INSTALL.name : "the node program"} needs it too: the guide above shows how.`);
  } else if (dbError === "missing") {
    prompts.log.warn("There is no Messages history on this Mac yet. Open Messages, sign in to iMessage, and send or receive one message.");
  }
  const handles = await promptImessageOwnerHandles(prompts);
  if (handles.kind === "cancelled") return false;
  result.imessageHandles = handles.kind === "handles" ? handles.handles : [];
  if (handles.kind === "skipped") {
    prompts.log.warn("No iMessage handle set: iMessage DMs are ignored until you add one with `tomo config` → Owner.");
  }
  return true;
}

/** "" to fall back to typing it, null when cancelled. */
async function findOwnTelegramId(prompts: InitPromptPort, bot: string, code: string, senders: () => Promise<TelegramSenders>): Promise<string | null> {
  prompts.log.info("Your Telegram user ID makes you the owner: only you get answered in DMs.");
  const auto = await prompts.confirm({
    message: `Find it automatically? Send @${bot} this code: ${code} (https://t.me/${bot}), then choose Yes.`,
    initialValue: true,
  });
  if (prompts.isCancel(auto)) return null;
  if (!auto) return "";
  for (let attempt = 0; attempt < 3; attempt++) {
    const found = await senders();
    if (found.kind === "busy") {
      prompts.log.warn("Another program is reading this bot's messages (is Tomo already running with it?). Enter your ID by hand.");
      return "";
    }
    if (found.kind === "backlog") {
      prompts.log.warn("This bot has too many unread messages to find yours. Enter your ID by hand.");
      return "";
    }
    if (found.kind === "unreachable") {
      prompts.log.warn(`Couldn't reach Telegram (${found.detail}). Enter your ID by hand.`);
      return "";
    }
    const [only, ...more] = found.senders;
    if (only && more.length === 0) {
      const yes = await prompts.confirm({ message: `Is this you: ${only.name}, user ID ${only.id}?`, initialValue: true });
      if (prompts.isCancel(yes)) return null;
      if (yes) { prompts.log.success(`You are the owner on Telegram (${only.id})`); return only.id; }
      return "";
    }
    if (found.senders.length > 1) {
      const pick = await prompts.select({
        message: "Which of these is you?",
        options: [...found.senders.map((s) => ({ value: s.id, label: s.name, hint: s.id })), { value: "", label: "None of these" }],
      });
      if (prompts.isCancel(pick)) return null;
      if (pick) prompts.log.success(`You are the owner on Telegram (${pick})`);
      return String(pick);
    }
    const again = await prompts.confirm({ message: `No ${code} from you to @${bot} yet. Send it, then try again?`, initialValue: true });
    if (prompts.isCancel(again)) return null;
    if (!again) return "";
  }
  return "";
}

/** Shown after the channel step so the owner knows their session id is fixed. */
export function ownerSummary(owner: OwnerConfig): string {
  return [
    `Your session id: ${ownerSessionKey(owner)} — every channel you connect, now or later, joins this one conversation. Don't change owner.name later.`,
    ...(owner.telegram.length ? [`Telegram: ${owner.telegram.join(", ")}`] : []),
    ...(owner.imessage.length ? [`iMessage: ${owner.imessage.join(", ")}`] : []),
  ].join("\n");
}

/** Relative and empty entries resolve against `cwd` as the shell does; skipped without it. */
export function findOnPath(name: string, pathList: string, isExecutable: (path: string) => boolean = isExecutableFile, cwd?: string): string | undefined {
  for (const entry of pathList.split(delimiter)) {
    let dir = entry;
    if (!isAbsolute(dir)) {
      if (cwd === undefined) continue;
      dir = resolve(cwd, dir || ".");
    }
    const candidate = join(dir, name);
    if (isExecutable(candidate)) return candidate;
  }
  return undefined;
}

/** When the LaunchAgent's fixed PATH would not find the same imsg as this shell; saved as `cliPath`. */
export function imsgPathForLaunchd(
  shellPath: string = process.env.PATH ?? "",
  isExecutable: (path: string) => boolean = isExecutableFile,
  cwd: string = process.cwd(),
): string | undefined {
  const shell = findOnPath("imsg", shellPath, isExecutable, cwd);
  if (!shell) return undefined;
  return findOnPath("imsg", LAUNCH_AGENT_PATH, isExecutable) === shell ? undefined : shell;
}

/** Does the imsg CLI run? (`imsg --version`, 5s.) */
export function probeImsgCli(cliPath = "imsg"): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(cliPath, ["--version"], { timeout: 5_000 }, (err) => resolve(!err));
  });
}

export type ClaudeRuntimeCheck =
  | { kind: "ok"; version: string; auth: "logged-in" }
  /** An API key will be used (no login needed): from ANTHROPIC_API_KEY, or saved in config.json. */
  | { kind: "ok"; version: string; auth: "api-key"; keySource: "environment" | "config" }
  /** The CLI said so itself: there is no login (with profiles, on none of them). */
  | { kind: "not-logged-in"; version: string }
  /** It failed in another way (an expired token, a plan that ended, words this does not know): not proof that there is no login. */
  | { kind: "refused"; version: string; detail: string }
  /** The check could not reach a verdict (rate limit, network, timeout): the
   *  login may be fine, so retry rather than send the user to a browser login. */
  | { kind: "unverified"; version: string; reason: "rate-limited" | "network" | "timeout"; detail: string }
  | { kind: "missing"; error: string };

const RATE_LIMIT_RE = /rate.?limit|\b429\b|usage limit|hit your (?:[\w'’-]+ ){0,3}limit\b|limiting requests|overloaded|too many requests|API Error: 5\d\d\b/i;
const NOT_LOGGED_IN_RE = /\bnot logged in\b/i;
const NETWORK_RE = /ENOTFOUND|ECONNREFUSED|ECONNRESET|EAI_AGAIN|ETIMEDOUT|ENETUNREACH|getaddrinfo|fetch failed|socket hang up|network/i;

/** Why a login verification failed, when it was not about the login. */
export function classifyVerifyFailure(err: unknown): "rate-limited" | "network" | "timeout" | undefined {
  const e = err as { message?: unknown; timedOut?: unknown };
  const message = typeof e?.message === "string" ? e.message : String(err);
  if (e?.timedOut === true) return "timeout";
  if (RATE_LIMIT_RE.test(message)) return "rate-limited";
  if (NETWORK_RE.test(message)) return "network";
  return undefined;
}

/** The Agent SDK's bundled Claude Code (no `claude` on PATH needed; downloaded first where Tomo has to) and its login, unless an API key will be used. */
export async function checkClaudeRuntime(deps: {
  resolveExecutable?: () => string;
  version?: (exe: string) => Promise<string>;
  verifyLogin?: (env?: NodeJS.ProcessEnv) => Promise<void>;
  env?: NodeJS.ProcessEnv;
  /** config.json's `auth`, when there is a config (`tomo init --force`). */
  savedAuth?: unknown;
} = {}): Promise<ClaudeRuntimeCheck> {
  const exe = (deps.resolveExecutable ?? resolveClaudeExecutable)();
  const getVersion = deps.version ?? ((path: string) => new Promise<string>((resolve, reject) => {
    execFile(path, ["--version"], { timeout: 15_000 }, (err, stdout) => (err ? reject(err) : resolve(String(stdout).trim())));
  }));
  let version: string;
  try {
    if (claudeMissing()) await installClaude();
    version = await getVersion(exe);
  } catch (err) {
    return { kind: "missing", error: errorMessage(err) };
  }
  // Same precedence as the daemon: ANTHROPIC_API_KEY, then a key saved in config.json.
  const auth = parseAnthropicAuthConfig(deps.savedAuth, deps.env ?? process.env);
  if (auth.method === "api-key" && auth.apiKey && auth.apiKeySource) {
    return { kind: "ok", version, auth: "api-key", keySource: auth.apiKeySource };
  }
  if (isRecord(deps.savedAuth) && deps.savedAuth.profiles !== undefined && auth.error) return { kind: "refused", version, detail: auth.error };
  const verify = async (env?: NodeJS.ProcessEnv): Promise<ClaudeRuntimeCheck> => {
    try {
      await (deps.verifyLogin ?? verifyClaudeLogin)(env);
      return { kind: "ok", version, auth: "logged-in" };
    } catch (err) {
      const reason = classifyVerifyFailure(err);
      const detail = errorMessage(err);
      if (reason) return { kind: "unverified", version, reason, detail };
      return NOT_LOGGED_IN_RE.test(detail) ? { kind: "not-logged-in", version } : { kind: "refused", version, detail };
    }
  };
  if (!auth.profiles) return verify();
  // Loaded only here: it reads config.json, which a first install does not have.
  const { subscriptionProfileEnv } = await import("../agent/subscription-profiles.js");
  // Conversations run on any account that works. An unreachable service is the same for each: no use waiting it out on all of them.
  let found: ClaudeRuntimeCheck = { kind: "not-logged-in", version };
  for (const profile of auth.profiles) {
    const check = await verify(subscriptionProfileEnv(profile, childEnv()));
    if (check.kind === "ok" || (check.kind === "unverified" && check.reason !== "rate-limited")) return check;
    if (found.kind === "not-logged-in" || check.kind === "unverified") found = check.kind === "not-logged-in" ? found : check;
  }
  return found;
}

/** Run `claude auth login` through the bundled binary, interactively. */
export function runInteractiveClaudeLogin(env?: NodeJS.ProcessEnv): boolean {
  const res = spawnSync(resolveClaudeExecutable(), ["auth", "login"], { stdio: "inherit", ...(env && { env }) });
  return res.status === 0;
}

export type ClaudeAuthChoice = { kind: "browser" } | { kind: "api-key"; apiKey: string } | { kind: "skip" };

/** A pasted key is saved to config.json, never echoed or logged. Null when cancelled. */
export async function askClaudeAuth(prompts: InitPromptPort): Promise<ClaudeAuthChoice | null> {
  for (;;) {
    const how = await prompts.select({
      message: "How should Tomo use Claude?",
      options: [
        { value: "browser", label: "Log in to Claude now", hint: "opens a browser; for a Claude subscription" },
        { value: "api-key", label: "Paste an Anthropic API key", hint: "pay-as-you-go API billing" },
        { value: "skip", label: "Skip for now" },
      ],
    });
    if (prompts.isCancel(how)) return null;
    if (how === "browser" || how === "skip") return { kind: how };
    const key = await prompts.password({ message: "Anthropic API key (from console.anthropic.com → API keys)" });
    if (prompts.isCancel(key)) return null;
    const apiKey = String(key ?? "").trim();
    if (apiKey) return { kind: "api-key", apiKey };
    prompts.log.warn("No key pasted.");
  }
}

// ---------------------------------------------------------------------------
// `tomo init --force` on an existing install
// ---------------------------------------------------------------------------

type RawConfig = Record<string, unknown>;

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * For `--force`: only what init asked again is replaced (owner for the picked
 * channels, their token and provider, model, city, a new group secret, a saved
 * env API key); everything else is carried over.
 */
export function mergeInitConfig(
  existing: RawConfig | undefined,
  fresh: RawConfig,
  picked: InitChannel[],
): { config: RawConfig; kept: string[]; replaced: string[] } {
  if (!existing || Object.keys(existing).length === 0) {
    return { config: fresh, kept: [], replaced: Object.keys(fresh) };
  }
  const out = clone(existing);
  const replaced = new Set<string>();

  out.owner = mergedOwner(existing, fresh, picked);
  replaced.add("owner");

  // Web only: the web UI is the way in, so a config that turned it off turns it back on.
  const web = out.web && typeof out.web === "object" ? out.web as Record<string, unknown> : undefined;
  if (picked.length === 0 && web?.enabled === false) {
    out.web = { ...web, enabled: true };
    replaced.add("web");
  }

  const freshChannels = (fresh.channels ?? {}) as Record<string, Record<string, unknown>>;
  if (Object.keys(freshChannels).length > 0) {
    const channels = (out.channels && typeof out.channels === "object" ? out.channels : {}) as Record<string, Record<string, unknown>>;
    for (const [name, entry] of Object.entries(freshChannels)) {
      channels[name] = { ...(channels[name] ?? {}), ...entry };
    }
    out.channels = channels;
    replaced.add("channels");
  }
  for (const key of ["model", "city", "groupSecret", "auth"] as const) {
    if (fresh[key] !== undefined) {
      out[key] = clone(fresh[key]);
      replaced.add(key);
    }
  }
  const kept = Object.keys(existing).filter((key) => !replaced.has(key));
  return { config: out, kept, replaced: [...replaced] };
}

/** The fresh owner's name, label and the picked channels' handles over the owner as resolved today. */
function mergedOwner(existing: RawConfig, fresh: RawConfig, picked: InitChannel[]): RawConfig {
  const freshOwner = fresh.owner as { name: string; displayName?: string; telegram: string[]; imessage: string[] };
  // The owner as resolved today: the block alone would drop a legacy owner's
  // handles for channels not picked now.
  const explicit = (typeof existing.owner === "object" && existing.owner !== null ? existing.owner : {}) as Record<string, unknown>;
  const resolved = currentOwner(existing).owner;
  const oldOwner: Record<string, unknown> = {
    ...clone(explicit),
    ...(resolved ? { telegram: resolved.telegram, imessage: resolved.imessage } : {}),
    ...(resolved?.displayName && explicit.displayName === undefined ? { displayName: resolved.displayName } : {}),
  };
  return {
    ...clone(oldOwner),
    name: freshOwner.name,
    ...(freshOwner.displayName ? { displayName: freshOwner.displayName } : {}),
    telegram: picked.includes("telegram") ? freshOwner.telegram : (oldOwner.telegram ?? []),
    imessage: picked.includes("imessage") ? freshOwner.imessage : (oldOwner.imessage ?? []),
  };
}

/** The "what should your assistant call you?" answer must not be empty: an
 *  empty one makes MEMORY.md say "call them ." and the session dm:owner. */
export function requireUserName(value: string | undefined): string | undefined {
  return (value ?? "").trim() ? undefined : "Type a name or nickname (you can change it later).";
}

/** On `--force` the existing name is kept unless the user picks the new one, told the old history stays on the old key. */
export async function decideOwnerName(
  prompts: PromptPort,
  existingName: string | undefined,
  newName: string,
): Promise<string | null> {
  if (!existingName || existingName.toLowerCase() === newName.toLowerCase()) return existingName ?? newName;
  const choice = await prompts.select({
    message: `Your current session id is dm:${existingName.toLowerCase()}. Keep it?`,
    options: [
      { value: "keep", label: `Keep dm:${existingName.toLowerCase()}`, hint: "recommended: your history, cron jobs and model override stay with you" },
      { value: "new", label: `Start a new session id dm:${newName}`, hint: `the old session and its cron jobs stay on dm:${existingName.toLowerCase()}` },
    ],
  });
  if (prompts.isCancel(choice)) return null;
  return choice === "new" ? newName : existingName;
}

/**
 * Not when a legacy per-channel session of the owner exists: an owner entry
 * would block the one-time adoption of that history at first start.
 */
export function precreateOwnerSessionUnlessAdoptable(
  owner: OwnerConfig,
  sessionsDir: string,
  sdkSessionsDir: string,
): "exists" | "deferred-to-adoption" | "created" {
  const store = new SessionStore(sessionsDir, 20, sdkSessionsDir);
  const key = ownerSessionKey(owner);
  if (store.hasEverHadEntry(key)) return "exists";
  const active = store.listSdkSessionIds().map(([k]) => k);
  const candidates = OWNER_CHANNELS.flatMap((channel) =>
    ownerBindings(owner, channel).flatMap((bound) => legacySessionKeysForBinding(active, channel, bound)));
  if (candidates.length > 0) return "deferred-to-adoption";
  store.ensureEntry(key);
  return "created";
}

/** One set only in this shell: launchd does not inherit it. Undefined when none, or config already has a key. */
export function envApiKeyNeedingSave(
  runtime: ClaudeRuntimeCheck,
  env: NodeJS.ProcessEnv,
  existingConfig: Record<string, unknown> | undefined,
): string | undefined {
  const key = env.ANTHROPIC_API_KEY?.trim();
  if (!key || runtime.kind !== "ok" || runtime.auth !== "api-key") return undefined;
  const saved = (existingConfig?.auth ?? {}) as { method?: unknown; apiKey?: unknown };
  if (saved.method === "api-key" && typeof saved.apiKey === "string" && saved.apiKey.trim()) return undefined;
  return key;
}
