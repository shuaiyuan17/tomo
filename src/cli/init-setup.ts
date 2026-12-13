import { IMESSAGE_SETUP_URL } from "../docs-links.js";
import { randomInt } from "node:crypto";
import { execFile, spawnSync } from "node:child_process";
import { resolveClaudeExecutable, verifyClaudeLogin } from "../agent/claude-login.js";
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
import { errorMessage } from "../error-text.js";
import { parseAnthropicAuthConfig } from "../auth.js";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { LAUNCH_AGENT_PATH } from "./service.js";
import type { TelegramSenders, TelegramTokenCheck } from "./setup-probes.js";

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

/**
 * The config `tomo init` writes. It carries a single `owner` — never the
 * legacy `identities` — and channel allowlists only list groups, so none is
 * written: the owner's DMs are admitted through `owner`, and groups stay off
 * until activated with the secret.
 */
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

/**
 * The channel step of `tomo init`: Telegram, iMessage, both, or neither (the
 * local web UI is always on, and is enough to start with). Null when cancelled.
 */
export async function runChannelSetup(
  prompts: InitPromptPort,
  opts: {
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
  },
): Promise<ChannelSetupResult | null> {
  let channels: InitChannel[];
  for (;;) {
    const picked = await prompts.multiselect({
      message: "Where will you talk to Tomo? (space to select; the web UI in your browser is always on)",
      options: [
        { value: "telegram", label: "Telegram", hint: "a bot you create with @BotFather" },
        { value: "imessage", label: "iMessage", hint: opts.isMac ? "this Mac's Messages app, via the imsg CLI" : "macOS only" },
        { value: "web", label: "Just the web UI for now", hint: "add Telegram or iMessage later with `tomo config`" },
      ],
      required: true,
    });
    if (prompts.isCancel(picked)) return null;
    const values = picked as string[];
    channels = values.filter((c): c is InitChannel => c === "telegram" || c === "imessage");
    if (channels.includes("imessage") && !opts.isMac) {
      prompts.log.warn("iMessage needs macOS; skipping it.");
      channels = channels.filter((c) => c !== "imessage");
    }
    if (channels.length > 0 || values.includes("web")) break;
    prompts.log.warn("Pick a channel, or \"Just the web UI for now\".");
  }

  const result: ChannelSetupResult = { channels };
  if (channels.length === 0) {
    // The web UI only answers while you are on it: nothing reaches you unasked.
    prompts.log.info("Tomo answers you in the web UI. Reminders, scheduled tasks and notices need Telegram or iMessage; add one any time with `tomo config` → Channels.");
  }

  if (channels.includes("telegram")) {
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
    let bot: string | undefined;
    for (;;) {
      const token = await prompts.password({ message: "Paste your bot token" });
      if (prompts.isCancel(token)) return null;
      const value = String(token ?? "").trim();
      if (!/^\d+:.+$/.test(value)) {
        prompts.log.warn("That doesn't look like a bot token. It should be like: 123456:ABC-DEF...");
        continue;
      }
      const check = opts.checkTelegramToken ? await opts.checkTelegramToken(value) : null;
      if (check?.kind === "rejected") {
        prompts.log.warn("Telegram doesn't accept this token. Copy it again from @BotFather (the whole line after \"Use this token\").");
        const next = await prompts.select({
          message: "What now?",
          options: [
            { value: "retry", label: "Paste another token" },
            { value: "skip", label: "Skip Telegram for now", hint: "add it later with `tomo config` → Channels" },
          ],
        });
        if (prompts.isCancel(next)) return null;
        if (next === "skip") break;
        continue;
      }
      if (check?.kind === "ok") { bot = check.username; prompts.log.success(`Connected to your bot @${bot}`); }
      else if (check?.kind === "unreachable") prompts.log.warn(`Couldn't reach Telegram to check the token (${check.detail}); keeping it. \`tomo doctor\` checks it later.`);
      result.telegramToken = value;
      break;
    }
    if (!result.telegramToken) {
      channels = channels.filter((c) => c !== "telegram");
      result.channels = channels;
      prompts.log.info(channels.length > 0
        ? "Skipped Telegram. Add it any time with `tomo config` → Channels."
        : "Skipped Telegram: Tomo answers you in the web UI for now. Reminders, scheduled tasks and notices need Telegram or iMessage; add one any time with `tomo config` → Channels.");
    } else if (bot && opts.telegramSenders) {
      const code = (opts.makeCode ?? (() => String(100000 + randomInt(900000))))();
      const found = await findOwnTelegramId(prompts, bot, code, () => opts.telegramSenders!(result.telegramToken!, code));
      if (found === null) return null;
      if (found) result.telegramUserId = found;
    }
    if (result.telegramToken && !result.telegramUserId) {
      prompts.log.info("Your Telegram user ID makes you the owner: only you get answered in DMs. Message @userinfobot to find it.");
      const id = await promptTelegramUserId(prompts);
      if (id === null) return null;
      result.telegramUserId = id;
    }
  }

  if (channels.includes("imessage")) {
    prompts.note([
      "Tomo needs its own iMessage address: on this Mac, Messages must not use",
      "your everyday number or email, or Tomo can't see what you send.",
      "",
      "  1. Best: sign in to Messages here with a separate Apple ID for Tomo.",
      "     Using your own Apple ID works too, with two settings changed;",
      "     group chats then mostly don't work. See the guide below.",
      "  2. Install imsg: brew install steipete/tap/imsg",
      "  3. Give Full Disk Access to the app that starts Tomo (your terminal,",
      "     or node when Tomo starts at login), then allow it to control",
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
      prompts.log.warn(`This terminal can't read the Messages database yet. Give ${opts.terminalApp ?? "your terminal app"} Full Disk Access (System Settings → Privacy & Security → Full Disk Access), then quit and reopen it. If Tomo starts at login, the node program needs it too: the guide above shows how.`);
    } else if (dbError === "missing") {
      prompts.log.warn("There is no Messages history on this Mac yet. Open Messages, sign in to iMessage, and send or receive one message.");
    }
    const handles = await promptImessageOwnerHandles(prompts);
    if (handles.kind === "cancelled") return null;
    result.imessageHandles = handles.kind === "handles" ? handles.handles : [];
    if (handles.kind === "skipped") {
      prompts.log.warn("No iMessage handle set: iMessage DMs are ignored until you add one with `tomo config` → Owner.");
    }
  }

  return result;
}

/**
 * Fill in the owner's Telegram ID from a message they send the bot. Returns
 * the ID, "" to fall back to typing it, or null when cancelled.
 */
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
    if (found.senders.length === 1) {
      const [only] = found.senders;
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

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * The first `name` on a PATH-style list, or undefined. Relative entries (and
 * an empty one, meaning the current directory) are resolved against `cwd` as
 * the shell does; without `cwd` they are skipped.
 */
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

/**
 * The imsg this shell runs, when Tomo started by the LaunchAgent (its own,
 * fixed PATH) would not run the same one: e.g. imsg in ~/.local/bin. Init
 * saves it as `channels.imessage.cliPath`. Undefined when both find the same
 * file, or the shell finds none.
 */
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
  | { kind: "not-logged-in"; version: string }
  /** The check itself could not run to a verdict (rate limit, network,
   *  timeout): the login may be fine — retry, don't send the user to a
   *  browser login. */
  | { kind: "unverified"; version: string; reason: "rate-limited" | "network" | "timeout"; detail: string }
  | { kind: "missing"; error: string };

const RATE_LIMIT_RE = /rate.?limit|\b429\b|usage limit|overloaded|\b529\b|too many requests/i;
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

/**
 * `tomo init`'s prerequisite. Tomo does NOT need a separately installed and
 * PATH-visible `claude`: sessions run the Agent SDK's bundled Claude Code
 * binary, and since #421 `/login` does too. So check that binary, and whether
 * it is logged in — unless an API key will be used, which needs no login.
 */
export async function checkClaudeRuntime(deps: {
  resolveExecutable?: () => string;
  version?: (exe: string) => Promise<string>;
  verifyLogin?: () => Promise<void>;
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
    version = await getVersion(exe);
  } catch (err) {
    return { kind: "missing", error: errorMessage(err) };
  }
  // Same precedence as the daemon: ANTHROPIC_API_KEY, then a key saved in config.json.
  const auth = parseAnthropicAuthConfig(deps.savedAuth, deps.env ?? process.env);
  if (auth.method === "api-key" && auth.apiKey && auth.apiKeySource) {
    return { kind: "ok", version, auth: "api-key", keySource: auth.apiKeySource };
  }
  try {
    await (deps.verifyLogin ?? verifyClaudeLogin)();
    return { kind: "ok", version, auth: "logged-in" };
  } catch (err) {
    const reason = classifyVerifyFailure(err);
    if (reason) return { kind: "unverified", version, reason, detail: errorMessage(err) };
    return { kind: "not-logged-in", version };
  }
}

/** Run `claude auth login` through the bundled binary, interactively. */
export function runInteractiveClaudeLogin(env?: NodeJS.ProcessEnv): boolean {
  const res = spawnSync(resolveClaudeExecutable(), ["auth", "login"], { stdio: "inherit", ...(env && { env }) });
  return res.status === 0;
}

export type ClaudeAuthChoice = { kind: "browser" } | { kind: "api-key"; apiKey: string } | { kind: "skip" };

/**
 * Not logged in to Claude: log in with the browser, paste an Anthropic API
 * key (saved to config.json; never echoed or logged), or go on without.
 * Null when cancelled.
 */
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
 * The config `tomo init` writes, MERGED onto an existing one (`--force`).
 * Only what init asks again is replaced: the owner (for the channels picked
 * now — the name is decided by the caller and never silently changed), the
 * picked channels' token / provider, the model, the city if one was given,
 * the group secret if a new one was made, and `auth` when the user chose to
 * save an environment API key. Everything else — `auth`, model overrides,
 * LiteLLM, web, allowlists, passive groups, `cliPath`, plugins, MCP servers,
 * an existing group secret… — is carried over untouched.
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

  const freshOwner = fresh.owner as { name: string; displayName?: string; telegram: string[]; imessage: string[] };
  // The owner the daemon resolves today — an explicit `owner` block, or one
  // derived from legacy `identities` / adopted from the allowlist. Basing the
  // merge on the block alone dropped the handles of a legacy owner for every
  // channel not picked now (e.g. Telegram DMs stopped being admitted).
  const explicit = (typeof existing.owner === "object" && existing.owner !== null ? existing.owner : {}) as Record<string, unknown>;
  const resolved = currentOwner(existing).owner;
  const oldOwner: Record<string, unknown> = {
    ...clone(explicit),
    ...(resolved ? { telegram: resolved.telegram, imessage: resolved.imessage } : {}),
    ...(resolved?.displayName && explicit.displayName === undefined ? { displayName: resolved.displayName } : {}),
  };
  out.owner = {
    ...clone(oldOwner),
    name: freshOwner.name,
    ...(freshOwner.displayName ? { displayName: freshOwner.displayName } : {}),
    telegram: picked.includes("telegram") ? freshOwner.telegram : (oldOwner.telegram ?? []),
    imessage: picked.includes("imessage") ? freshOwner.imessage : (oldOwner.imessage ?? []),
  };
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

/** Left empty, MEMORY.md said "call them ." and the session was dm:owner.
 *  The "what should your assistant call you?" answer must not be empty. */
export function requireUserName(value: string | undefined): string | undefined {
  return (value ?? "").trim() ? undefined : "Type a name or nickname (you can change it later).";
}

/**
 * `owner.name` is the session id. On `--force` with an owner already set, the
 * existing name is kept unless the user explicitly picks the new one — and
 * is told that the old session, its history and cron jobs stay on the old key.
 */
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
 * Pre-create the owner's `dm:` session — unless that would strand history.
 *
 * - The owner key already has (or had) an entry: nothing to do.
 * - A legacy per-channel session of the owner exists (an install from before
 *   identities, or a raw session from the open-channel era): do NOT
 *   pre-create. An existing owner entry blocks the one-time adoption, which
 *   is what would carry that history, its cron jobs and its model override
 *   into `dm:<owner>`; the daemon's first start does that adoption.
 * - Otherwise create the metadata-only entry, so every channel connected
 *   later joins it.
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

/**
 * The API key to offer saving into `config.auth`: one that is set only in
 * this shell's environment. launchd (autostart) does not inherit the shell,
 * so without saving it the daemon started at login would not have it.
 * Undefined when there is nothing to offer (no env key, or config already
 * holds an API key).
 */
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
