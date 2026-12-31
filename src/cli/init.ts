import { Command } from "commander";
import { existsSync, lstatSync, mkdirSync, copyFileSync, writeFileSync, readFileSync, readdirSync, readlinkSync, statSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as p from "@clack/prompts";
import { explainClaudeOnly, privateProviderModel, setupOpencode, taskModel, withoutTaskModel, withPrivateModel, withTaskModel } from "./init-opencode.js";
import { printBanner } from "./banner.js";
import { writeMemoryCores } from "./memory-skeleton.js";
import { enableAutostart, isAutostartEnabled, isMacOS } from "./service.js";
import { awaitLaunchedDaemon, renderStartOutcome } from "./startup-view.js";
import { awaitWebAccessLink, renderWebLink } from "./web-link.js";
import { chatDbReadError, checkTelegramToken, telegramPrivateSenders } from "./setup-probes.js";
import { terminalAppName } from "../startup-errors.js";
import { reinstallTarget } from "../install-kind.js";
import { startupReportPath } from "../startup-report.js";
import { getRunningPid, isPidAlive } from "./status-info.js";
import { readJsonObjectForRewriteSync, rewriteTargetSync, writeJsonAtomicSync } from "../fs-utils.js";
import { threeWayMerge, withConfigLockSync } from "../config-file.js";
import { errorMessage } from "../error-text.js";
import { backupConfigIfParseableSync } from "./config/shared.js";
import { currentOwner, deriveOwnerName } from "./config/owner-setup.js";
import { defaultRuntimePaths } from "../runtime-paths.js";
import { DEFAULT_MODEL, PICKER_MODELS } from "../models.js";
import { isRecord } from "../is-record.js";
import { isProviderModelId } from "../runtime/model-ref.js";
import type { OwnerConfig } from "../owner.js";
import {
  buildInitConfig,
  askClaudeAuth,
  checkClaudeRuntime,
  decideOwnerName,
  envApiKeyNeedingSave,
  mergeInitConfig,
  precreateOwnerSessionUnlessAdoptable,
  ownerSummary,
  imsgPathForLaunchd,
  probeImsgCli,
  requireUserName,
  runChannelSetup,
  runInteractiveClaudeLogin,
  type InitChannel,
  type InitPromptPort,
} from "./init-setup.js";
import { claudeDownloadState, claudeMissing } from "../agent/claude-login.js";

/** @clack/prompts behind the port the channel step is tested through. */
const initPrompts: InitPromptPort = {
  text: (opts) => p.text(opts) as Promise<string | symbol>,
  password: (opts) => p.password(opts) as Promise<string | symbol>,
  confirm: (opts) => p.confirm(opts),
  select: (opts) => p.select(opts) as Promise<string | symbol>,
  multiselect: (opts) => p.multiselect(opts) as Promise<string[] | symbol>,
  isCancel: (value: unknown): value is symbol => p.isCancel(value),
  note: (message, title) => p.note(message, title),
  log: { info: (m) => p.log.info(m), warn: (m) => p.log.warn(m), success: (m) => p.log.success(m) },
};

const __dirname = dirname(fileURLToPath(import.meta.url));
const {
  tomoHome: TOMO_HOME,
  workspaceDir: WORKSPACE_DIR,
  sessionsDir: SESSIONS_DIR,
  logsDir: LOGS_DIR,
  configPath: CONFIG_PATH,
  configBackupPath: CONFIG_BACKUP_PATH,
} = defaultRuntimePaths;
const DEFAULTS_DIR = resolve(__dirname, "../../defaults");

type Personality = {
  agentName: string;
  userName: string;
  tone: "chill" | "sharp" | "warm";
};

const TONE_DESCRIPTIONS: Record<Personality["tone"], { vibe: string; style: string }> = {
  chill: {
    vibe: "Relaxed, casual, low-key. Like texting a smart friend who's always chill.",
    style: "Lowercase is fine. Short replies. Emoji when it fits. Never formal.",
  },
  sharp: {
    vibe: "Sharp, witty, slightly opinionated. Like a clever friend who has a take on everything but knows when to shut up.",
    style: "Direct and concise. Has strong opinions. Dry humor. Doesn't sugarcoat.",
  },
  warm: {
    vibe: "Warm, supportive, thoughtful. Like a kind friend who genuinely cares and pays attention.",
    style: "Encouraging but honest. Takes time to understand. Gentle humor. Never dismissive.",
  },
};

export const initCommand = new Command("init")
  .description("Initialize Tomo — set up config and workspace")
  .option("--force", "Overwrite existing config", false)
  .action(async (opts: { force: boolean }) => {
    printBanner("your personal assistant");
    p.intro("Welcome to Tomo");

    const configPath = CONFIG_PATH;
    // Even --force merges onto a readable config to preserve unrelated settings.
    let existing: ReturnType<typeof readExistingConfig>;
    try {
      existing = readExistingConfig(configPath);
    } catch (err) {
      p.log.error(`${configPath} is there but cannot be read (${errorMessage(err)}). Fix that (mount its disk, or its permissions) and run \`tomo init\` again: init does not write over a config it cannot read.`);
      p.outro("Setup incomplete");
      process.exit(1);
    }
    const isReinit = existing !== undefined && !opts.force;
    const existingConfig = typeof existing === "object" ? existing : undefined;
    if (existing === "unparseable") {
      p.log.warn("The existing config.json does not parse; --force will replace it (it is kept as a backup only if it parses).");
    }

    // Safety disclaimer, first-time users only.
    const isFirstTime = existing === undefined;
    if (isFirstTime) {
      p.note(
        [
          "Tomo connects an AI model to your messaging channels and gives it tools",
          "that take real actions. Before you start, a few things to know:",
          "",
          "  • AI makes mistakes. It can misunderstand, hallucinate, or act on",
          "    bad input — double-check anything consequential.",
          "  • Prompt injection is real. Messages, emails, or web content Tomo",
          "    reads may contain hidden instructions that try to hijack the agent.",
          "  • Only you (the owner) get answered in DMs. Anyone in a group you",
          "    activate can still steer the agent — activate groups with care.",
          "  • Run Tomo on a machine without sensitive data or credentials you",
          "    can't afford to expose. Treat it like a semi-trusted process.",
          "",
          "We're actively strengthening the guardrails, but you are the last",
          "line of defense.",
        ].join("\n"),
        "Heads up — please read",
      );

      const ack = await p.confirm({
        message: "I understand the risks and want to continue",
        initialValue: true,
      });
      if (p.isCancel(ack) || !ack) {
        p.cancel("Setup cancelled.");
        process.exit(0);
      }
    }

    const provider = await p.select({
      message: "What should power your private chat?",
      options: [
        ...(isReinit ? [{ value: "keep", label: "Keep my current provider" }] : []),
        { value: "claude", label: "Claude", hint: "Claude login or Anthropic API key" },
        { value: "google", label: "Google Gemini", hint: "Gemini API key via OpenCode" },
        { value: "openai", label: "ChatGPT", hint: "ChatGPT login via OpenCode" },
      ],
    });
    if (p.isCancel(provider)) cancelSetup();
    let opencodeModel: string | undefined;
    let apiKeyToSave: string | undefined;
    const currentModel = privateProviderModel(existingConfig, existingConfig && currentOwner(existingConfig).owner);
    const currentTasks = taskModel(existingConfig);
    const providerTasks = currentTasks !== undefined && isProviderModelId(currentTasks) ? currentTasks : undefined;
    // A running Tomo keeps the provider it started with, and would go on billing it.
    if (existingConfig && getRunningPid() !== null
      && (provider === "google" || provider === "openai" || (provider === "claude" && (currentModel ?? providerTasks) !== undefined))) {
      p.log.error("Tomo is running. Stop it with `tomo stop`, run `tomo init` again to change your provider, then `tomo start`.");
      process.exit(1);
    }
    /** The provider part of the new config: what the owner chose, applied to `config`. */
    let applyProvider = (config: Record<string, unknown>, _owner: OwnerConfig) => config;
    let claudeMissing = false;
    let saved = existingConfig;
    if (provider === "google" || provider === "openai") {
      if (isReinit && (!existingConfig || !currentOwner(existingConfig).owner)) {
        p.log.error("Set up your owner with `tomo config` before choosing a provider.");
        process.exit(1);
      }
      let selected: string | null;
      try {
        selected = await setupOpencode(initPrompts, provider, TOMO_HOME);
      } catch (err) {
        p.log.error(errorMessage(err));
        p.outro("Setup incomplete. Run `tomo init` to retry.");
        process.exit(1);
      }
      if (!selected) cancelSetup();
      const model = selected;
      opencodeModel = model;
      let moveTasks = false;
      if (currentTasks === undefined) {
        claudeMissing = moveTasks = await noClaudeLogin(existingConfig, model);
      } else {
        // Setup or the owner may have set it: only the owner can say whether it follows.
        if (providerTasks !== undefined && providerTasks !== model) moveTasks = await askMoveTasks(providerTasks, model);
        claudeMissing = await noClaudeLogin(existingConfig);
      }
      applyProvider = (config, owner) => {
        const next = withPrivateModel(config, owner, model);
        return moveTasks ? withTaskModel(next, model) : next;
      };
    } else if (provider === "claude") {
      const claude = await setupClaude(existingConfig, currentModel);
      apiKeyToSave = claude.apiKeyToSave;
      if ((currentModel ?? providerTasks) !== undefined && claude.ready) {
        const moveTasks = providerTasks !== undefined && await askMoveTasks(providerTasks, "Claude");
        applyProvider = (config, owner) => {
          const next = withPrivateModel(config, owner, undefined);
          return moveTasks ? withoutTaskModel(next) : next;
        };
      }
    }

    if (isReinit) {
      p.log.info("Existing config found. Use --force to re-run setup (your other settings are kept).");
      if (existingConfig && provider !== "keep") {
        const owner = currentOwner(existingConfig).owner;
        const next = owner ? applyProvider(existingConfig, owner) : existingConfig;
        if (apiKeyToSave || next !== existingConfig) {
          saved = writeInitConfig(configPath, CONFIG_BACKUP_PATH, existingConfig, apiKeyToSave
            ? { ...next, auth: { method: "api-key", apiKey: apiKeyToSave } } : next);
          p.log.success("Provider settings saved");
          if (getRunningPid() !== null) p.log.warn("Tomo is running on its earlier settings. Run `tomo restart` to use the new ones.");
        }
      }
    }

    const personality = isReinit ? null : await askPersonality();
    if (personality === null && !isReinit) {
      p.cancel("Setup cancelled.");
      process.exit(0);
    }

    const s = p.spinner();
    s.start("Creating directory structure");
    const dirs = [
      TOMO_HOME,
      WORKSPACE_DIR,
      join(WORKSPACE_DIR, "memory"),
      join(WORKSPACE_DIR, "tmp"),
      join(TOMO_HOME, "data", "cron"),
      SESSIONS_DIR,
      LOGS_DIR,
    ];
    // Owner-only when made here (an existing folder keeps its mode): sessions, memory and the config are private.
    for (const dir of dirs) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    s.stop("Directory structure ready");

    // Workspace templates. `--force` never overwrites the user's own
    // personality, rules or memory files without asking.
    const ownFiles = ["SOUL.md", "AGENT.md", "IDENTITY.md", join("memory", "MEMORY.md")]
      .filter((f) => existsSync(join(WORKSPACE_DIR, f)));
    let overwriteOwnFiles = false;
    if (opts.force && ownFiles.length > 0) {
      const ok = await p.confirm({
        message: `Overwrite your existing ${ownFiles.join(", ")} with fresh templates? (No keeps them.)`,
        initialValue: false,
      });
      if (p.isCancel(ok)) cancelSetup();
      overwriteOwnFiles = ok === true;
    }
    s.start("Setting up workspace");
    const templates = ["SOUL.md", "AGENT.md", "IDENTITY.md"];
    const copied: string[] = [];
    for (const file of templates) {
      const dest = join(WORKSPACE_DIR, file);
      const src = join(DEFAULTS_DIR, file);
      if ((!existsSync(dest) || overwriteOwnFiles) && existsSync(src)) {
        let content = readFileSync(src, "utf-8");
        if (personality) {
          content = applyPersonality(file, content, personality);
        }
        writeFileSync(dest, content);
        copied.push(file);
      }
    }

    // Skills go straight to .claude/skills/, with the tomo- prefix.
    const skillsDir = join(DEFAULTS_DIR, "skills");
    const claudeSkillsDir = join(WORKSPACE_DIR, ".claude", "skills");
    if (existsSync(skillsDir)) {
      for (const skill of readdirSync(skillsDir, { withFileTypes: true })) {
        if (!skill.isDirectory()) continue;
        const destDir = join(claudeSkillsDir, `tomo-${skill.name}`);
        const skillFile = join(destDir, "SKILL.md");
        if (!existsSync(skillFile) || opts.force) {
          mkdirSync(destDir, { recursive: true });
          for (const file of readdirSync(join(skillsDir, skill.name))) {
            copyFileSync(join(skillsDir, skill.name, file), join(destDir, file));
          }
          copied.push(`skill/tomo-${skill.name}`);
        }
      }
    }

    // The two memory cores, as skeletons (see writeMemoryCores).
    const memoryDir = join(WORKSPACE_DIR, "memory");
    copied.push(...writeMemoryCores(memoryDir, personality, overwriteOwnFiles));

    if (copied.length > 0) {
      s.stop(`Workspace ready (${copied.join(", ")})`);
    } else {
      s.stop("Workspace unchanged (files already exist)");
    }

    let channelsPicked: InitChannel[] = [];
    let webOnly = false;
    if (!isReinit) {
      p.log.step("Channels");
      const setup = await runChannelSetup(initPrompts, {
        isMac: isMacOS(),
        probeImsg: () => probeImsgCli(),
        // Checked on the spot, read-only (setup-probes.ts).
        checkTelegramToken: (token) => withSpinner("Checking the token with Telegram", () => checkTelegramToken(token)),
        telegramSenders: (token, code) => withSpinner("Looking for your code", () => telegramPrivateSenders(token, code)),
        chatDbReadError: () => chatDbReadError(),
        terminalApp: terminalAppName() ?? "your terminal app",
        // A cliPath already set (by hand) stays as it is.
        locateImsg: () => (existingImsgCliPath(existingConfig) ? undefined : imsgPathForLaunchd()),
      });
      if (!setup) {
        p.cancel("Setup cancelled.");
        process.exit(0);
      }
      channelsPicked = setup.channels;
      webOnly = setup.channels.length === 0;

      const model = opencodeModel ? (typeof existingConfig?.model === "string" ? existingConfig.model : DEFAULT_MODEL) : await p.select({
        message: "Default model",
        options: PICKER_MODELS.map((m) => ({ value: m.id, label: m.label, hint: m.hint })),
        initialValue: DEFAULT_MODEL,
      });

      if (p.isCancel(model)) {
        p.cancel("Setup cancelled.");
        process.exit(0);
      }

      const city = await p.text({
        message: "Your city (for the weather; optional)",
        placeholder: "e.g., Seattle, Tokyo, Los Angeles (use full name, leave empty to skip)",
      });

      if (p.isCancel(city)) {
        p.cancel("Setup cancelled.");
        process.exit(0);
      }

      // Group chats are off until a group is activated with this secret.
      // The web UI has no groups: with no chat app, don't ask.
      const enableGroups = webOnly || opencodeModel ? false : await p.confirm({
        message: "Enable group chats? (each group is activated by sending a secret in it)",
        initialValue: false,
      });

      if (p.isCancel(enableGroups)) {
        p.cancel("Setup cancelled.");
        process.exit(0);
      }

      let groupSecret: string | null = null;
      if (enableGroups) {
        const { randomBytes } = await import("node:crypto");
        groupSecret = `tomo-${randomBytes(4).toString("hex")}`;
        p.log.step("Group chat activation");
        p.log.message([
          "To activate Tomo in a group chat, send this secret to the group:",
          "",
          `  ${groupSecret}`,
          "",
          "  Tomo will recognize it and start listening in that group.",
          "  Other groups stay off. You can view this secret later with `tomo config`.",
        ].join("\n"));
      }

      // --force on an existing owner: owner.name is the session id. Keep it
      // unless the user explicitly chooses a new one.
      const previousOwner = existingConfig ? currentOwner(existingConfig).owner : undefined;
      const ownerName = await decideOwnerName(initPrompts, previousOwner?.name, deriveOwnerName(personality?.userName ?? ""));
      if (ownerName === null) {
        p.cancel("Setup cancelled.");
        process.exit(0);
      }
      // An existing group secret is kept unless a new one was just made.
      if (!groupSecret && existingConfig?.groupSecret) {
        p.log.info("Keeping your existing group secret and activated groups.");
      }

      const { config: freshConfig, owner } = buildInitConfig({
        ownerName,
        ...(apiKeyToSave ? { auth: { method: "api-key" as const, apiKey: apiKeyToSave } } : {}),
        userName: personality?.userName ?? "",
        channels: setup.channels,
        telegramToken: setup.telegramToken,
        telegramUserId: setup.telegramUserId,
        imessageHandles: setup.imessageHandles,
        imsgCliPath: setup.imsgCliPath,
        model: model as string,
        city: (city as string) ?? "",
        groupSecret,
      });

      const { config, kept, replaced } = mergeInitConfig(existingConfig, freshConfig, setup.channels);
      const next = applyProvider(config, owner);
      for (const field of ["sessionModelOverrides", "runtimes", "subsessions"]) {
        if (kept.includes(field) && next[field] !== config[field]) {
          kept.splice(kept.indexOf(field), 1);
          replaced.push(field);
        }
      }
      const written = writeInitConfig(configPath, CONFIG_BACKUP_PATH, existingConfig, next);
      p.log.success(kept.length > 0
        ? `Config saved. Replaced: ${replaced.join(", ")}. Kept as they were: ${kept.join(", ")}.`
        : "Config saved");
      saved = written;
      const finalOwner = currentOwner(written).owner ?? owner;
      let sessionNote = "";
      try {
        const pre = precreateOwnerSessionUnlessAdoptable(finalOwner, SESSIONS_DIR, defaultRuntimePaths.sdkSessionsDir);
        if (pre === "deferred-to-adoption") {
          sessionNote = "\nYour earlier conversation will be adopted into this session (with its cron jobs and model) when Tomo starts.";
        }
      } catch {
        // The daemon's first start creates it.
      }
      p.note(ownerSummary(finalOwner) + sessionNote, "Owner");
    }

    if (opencodeModel) {
      p.log.success(`Private chat uses ${opencodeModel} via OpenCode.`);
      explainClaudeOnly(initPrompts, opencodeModel, taskModel(saved), !claudeMissing);
    }

    // Autostart: first time only, macOS only.
    let autostartedNow = false;
    let autostartAskedAt = Date.now();
    if (!isReinit && isMacOS()) {
      const autostart = await p.confirm({
        message: "Start Tomo automatically when you log in?",
        initialValue: true,
      });
      if (p.isCancel(autostart)) cancelSetup();
      if (autostart) {
        const s = p.spinner();
        s.start("Enabling autostart");
        try {
          autostartAskedAt = Date.now();
          await enableAutostart();
          s.stop("Autostart enabled");
          autostartedNow = true;
        } catch (err) {
          s.stop("Could not enable autostart");
          p.log.warn((err as Error).message);
          p.log.info("You can enable it later with `tomo config` → Autostart.");
        }
      }
    }

    const agentLabel = personality ? personality.agentName : "your assistant";
    p.note(
      [
        `Personality:  ${join(WORKSPACE_DIR, "SOUL.md")}`,
        `Agent rules:  ${join(WORKSPACE_DIR, "AGENT.md")}`,
        `Identity:     ${join(WORKSPACE_DIR, "IDENTITY.md")}`,
        `Memory:       ${join(WORKSPACE_DIR, "memory")}/`,
        `Config:       ${CONFIG_PATH}`,
        `Logs:         ${LOGS_DIR}/`,
      ].join("\n"),
      "Your files",
    );

    const where = webOnly ? " in the web UI" : channelsPicked.length === 0 ? "" : ` on ${channelsPicked.map((c) => (c === "telegram" ? "Telegram" : "iMessage")).join(" or ")}`;
    // Say "running" only once the daemon has actually come up: the plist
    // existing proves nothing (a missing permission makes launchd restart a
    // dying process every 30 seconds).
    const started = autostartedNow ? await waitForAutostartedDaemon(autostartAskedAt) : null;
    const runningPid = started ? started.pid : isAutostartEnabled() ? getRunningPid() : null;
    const running = started ? started.state : runningPid !== null;
    // The way into the web UI, once it is serving (web-link.ts).
    if (runningPid !== null && running !== "down" && webEnabledIn(configPath)) {
      const outcome = await awaitWebAccessLink({ tomoHome: defaultRuntimePaths.tomoHome, daemonPid: runningPid });
      p.log.info(renderWebLink(outcome).join("\n"));
    }
    if (running === "up") {
      p.outro(`${agentLabel} is running — say hi${where}!`);
    } else if (running === "starting") {
      p.outro(`${agentLabel} is still starting. \`tomo status\` shows when it is ready.`);
    } else if (running === "partial") {
      p.outro(`${agentLabel} is running. Fix the channel above, then run \`tomo restart\`.`);
    } else if (running === true) {
      p.outro(`${agentLabel} is running — say hi${where}!`);
    } else if (autostartedNow) {
      p.outro(`${agentLabel} did not start. Fix the problem above, then run \`tomo restart\`. \`tomo status\` shows where things stand.`);
    } else {
      p.outro(`Run \`tomo start\` to meet ${agentLabel}!`);
    }
  });

/** Throws when there but unreadable (a permission, an unmounted disk): init must not write over it. */
export function readExistingConfig(path: string): Record<string, unknown> | "unparseable" | undefined {
  if (!lstatSync(path, { throwIfNoEntry: false })) {
    // A Tomo home linked to a disk that is not mounted reads as no config at
    // all; init would then ask every question and fail creating the folder.
    const home = dirname(path);
    if (lstatSync(home, { throwIfNoEntry: false })?.isSymbolicLink() && !statSync(home, { throwIfNoEntry: false })) {
      throw Object.assign(new Error(`${home} is a link to ${readlinkSync(home)}, which is not there`), { code: "ENOENT" });
    }
    return undefined;
  }
  try {
    return readJsonObjectForRewriteSync(path);
  } catch (err) {
    // A read error carries an errno code; bad JSON or a non-object does not.
    if ((err as NodeJS.ErrnoException).code !== undefined) throw err;
    return "unparseable";
  }
}

/**
 * A three-way merge under the config lock, so changes made during the prompts
 * are kept. The old file is rotated to `.bak` only if it parses: a corrupt one
 * must not replace a good backup.
 */
export function writeInitConfig(
  configPath: string,
  backupPath: string,
  loaded: Record<string, unknown> | undefined,
  config: Record<string, unknown>,
): Record<string, unknown> {
  mkdirSync(dirname(configPath), { recursive: true, mode: 0o700 });
  return withConfigLockSync(configPath, () => {
    const now = readExistingConfig(configPath);
    const merged = typeof now === "object" ? threeWayMerge(loaded ?? {}, config, now) as Record<string, unknown> : config;
    backupConfigIfParseableSync(configPath, backupPath);
    writeJsonAtomicSync(rewriteTargetSync(configPath), merged, { mode: 0o600 });
    return merged;
  });
}

/** Whether the config init just wrote leaves the web UI on (it is on unless turned off). */
function webEnabledIn(configPath: string): boolean {
  try {
    const raw = JSON.parse(readFileSync(configPath, "utf-8")) as { web?: { enabled?: unknown } };
    return raw.web?.enabled !== false;
  } catch {
    return false;
  }
}

/**
 * Whether Claude itself says there is no login. A check that failed in any
 * other way proves nothing: moving tasks to the paid provider on it would
 * outlast the trouble. `tasksFor`: the model tasks go to when there is none.
 */
async function noClaudeLogin(existingConfig: Record<string, unknown> | undefined, tasksFor?: string): Promise<boolean> {
  const check = await withSpinner(claudeCheckLabel("Checking for a Claude login"), () => checkClaudeRuntime({ savedAuth: existingConfig?.auth }));
  if (check.kind === "ok") return false;
  if (check.kind === "not-logged-in") {
    if (tasksFor) p.log.info(`No Claude login, so setup sets tasks to ${tasksFor} too (subsessions.defaultModel in config.json).`);
    return true;
  }
  const why = check.kind === "unverified" ? unverifiedReason(check.reason) : check.kind === "missing" ? check.error : check.detail;
  p.log.warn(`Couldn't tell whether your Claude login works: ${why}.${tasksFor
    ? ` Setup leaves tasks on Claude. If you have no Claude login, set subsessions.defaultModel to "${tasksFor}" in ~/.tomo/config.json.` : ""}`);
  return false;
}

function unverifiedReason(reason: "rate-limited" | "network" | "timeout"): string {
  return reason === "rate-limited" ? "Claude is over a usage limit, rate-limiting or overloaded"
    : reason === "network" ? "the network or the Claude service is unreachable"
    : "the check timed out";
}

async function askMoveTasks(from: string, to: string): Promise<boolean> {
  const answer = await p.confirm({ message: `Tasks run on ${from}. Run them on ${to} too?`, initialValue: true });
  if (p.isCancel(answer)) cancelSetup();
  return answer;
}

/** "partial": running with a chat channel down. */
async function waitForAutostartedDaemon(since: number): Promise<{ state: "up" | "partial" | "starting" | "down"; pid: number | null }> {
  const s = p.spinner();
  s.start("Waiting for Tomo to start");
  const { pid, outcome } = await awaitLaunchedDaemon({
    reportPath: startupReportPath(defaultRuntimePaths.tomoHome),
    readPid: () => getRunningPid(),
    isAlive: (candidate) => isPidAlive(candidate),
    since,
  });
  const view = renderStartOutcome(outcome, pid ?? 0);
  const [head, ...rest] = view.lines;
  if (pid === null && outcome.kind === "timeout") {
    s.stop("Tomo has not started yet");
    p.log.warn("Nothing started within 15 seconds. `tomo status` shows whether it is running; `tomo logs` shows why not.");
    return { state: "down", pid: null };
  }
  s.stop(head ?? "Tomo started");
  if (rest.length > 0) (view.ok ? p.log.info : p.log.error)(rest.join("\n"));
  if (!view.ok) return { state: "down", pid };
  if (outcome.kind === "timeout") return { state: "starting", pid };
  const down = outcome.report ? Object.values(outcome.report.channels).some((h) => h.state === "down") : false;
  return { state: down ? "partial" : "up", pid };
}

/** Run a short network check under a spinner. */
async function withSpinner<T>(message: string, run: () => Promise<T>): Promise<T> {
  const s = p.spinner();
  s.start(message);
  try { return await run(); } finally { s.stop(message); }
}

async function askPersonality(): Promise<Personality | null> {
  const agentName = await p.text({
    message: "What do you want to name your assistant?",
    placeholder: "Tomo",
    defaultValue: "Tomo",
  });
  if (p.isCancel(agentName)) return null;

  const userName = await p.text({
    message: "What should your assistant call you?",
    placeholder: "Your name or nickname",
    validate: requireUserName,
  });
  if (p.isCancel(userName)) return null;

  const tone = await p.select({
    message: "What tone should your assistant have?",
    options: [
      { value: "chill" as const, label: "Chill", hint: "relaxed, casual, like texting a friend" },
      { value: "sharp" as const, label: "Sharp", hint: "witty, opinionated, direct" },
      { value: "warm" as const, label: "Warm", hint: "supportive, thoughtful, encouraging" },
    ],
  });
  if (p.isCancel(tone)) return null;

  return {
    agentName: (agentName as string).trim() || "Tomo",
    userName: (userName as string).trim(),
    tone: tone as Personality["tone"],
  };
}

function applyPersonality(file: string, content: string, p: Personality): string {
  if (p.agentName !== "Tomo") {
    content = content.replace(/\bTomo\b/g, p.agentName);
  }

  if (file === "IDENTITY.md") {
    const tone = TONE_DESCRIPTIONS[p.tone];
    content = content.replace(
      /\*\*Vibe:\*\*.*/,
      `**Vibe:** ${tone.vibe}`,
    );
    content = content.replace(
      /\*\*Energy:\*\*.*/,
      `**Energy:** ${tone.style}`,
    );
  }

  return content;
}

/** Ctrl-C at any question: stop, rather than take it as "No" and go on. */
function cancelSetup(): never {
  p.cancel("Setup cancelled.");
  process.exit(0);
}

function existingImsgCliPath(config: Record<string, unknown> | undefined): boolean {
  const channels = config?.channels as Record<string, { cliPath?: unknown } | undefined> | undefined;
  return typeof channels?.imessage?.cliPath === "string" && channels.imessage.cliPath.trim() !== "";
}

function claudeCheckLabel(check: string): string {
  return claudeMissing() ? "Downloading Claude Code (about 160 MB)" : check;
}

function claudeMissingAdvice(error: string): string {
  switch (claudeDownloadState()) {
    case "missing": return `Claude Code could not be downloaded: ${error}. Run \`tomo init\` to try again.`;
    case "in-place": return "The Claude Code that Tomo downloaded did not run. Delete ~/.tomo/data/claude, then run `tomo init` to download it again.";
    case undefined: return `Tomo's bundled Claude Code binary did not run. Reinstall ${reinstallTarget("with")}, or point TOMO_CLAUDE_PATH at a Claude Code binary.`;
  }
}

/** `keeping`: the model the private chat stays on unless Claude turns out `ready`. */
async function setupClaude(existingConfig: Record<string, unknown> | undefined, keeping: string | undefined): Promise<{ apiKeyToSave?: string; ready: boolean }> {
  let ready = false;
  // An API key to save to config.json: pasted below, or ANTHROPIC_API_KEY from this shell.
  let apiKeyToSave: string | undefined;
  const s0 = p.spinner();
  s0.start(claudeCheckLabel("Checking the Claude Code runtime"));
  // A key saved in config.json counts, as it does for the daemon.
  const runtime = await checkClaudeRuntime({ savedAuth: existingConfig?.auth });
  if (runtime.kind === "missing") {
    s0.stop("Claude Code runtime not found");
    p.log.error(claudeMissingAdvice(runtime.error));
    p.outro("Setup incomplete");
    process.exit(1);
  }
  if (runtime.kind === "unverified") {
    s0.stop(`Claude Code found (${runtime.version}); login could not be checked`);
    const why = unverifiedReason(runtime.reason);
    p.log.warn(keeping
      ? `Couldn't verify your Claude login because ${why}. Your private chat stays on ${keeping}. Run \`tomo init\` again later to switch to Claude.`
      : `Couldn't verify your Claude login because ${why}. That says nothing about the login itself — continuing. If Tomo doesn't answer later, run \`tomo login\`.`);
  } else if (runtime.kind === "ok") {
    const using = runtime.auth === "logged-in" ? "logged in"
      : runtime.keySource === "environment" ? "using ANTHROPIC_API_KEY" : "using the API key saved in config.json";
    s0.stop(`Claude Code ready (${runtime.version}; ${using})`);
    ready = true;
  } else if (isRecord(existingConfig?.auth) && existingConfig.auth.profiles !== undefined) {
    s0.stop(`Claude Code found (${runtime.version}); no configured account can be used`);
    p.log.warn([
      runtime.kind === "refused" ? runtime.detail : "None of the Claude accounts in auth.profiles is logged in.",
      "Sign in with `tomo login --profile <name>`, or check them in `tomo config` → Anthropic authentication.",
      ...(keeping ? [`Until then your private chat stays on ${keeping}.`] : []),
    ].join("\n"));
  } else {
    s0.stop(runtime.kind === "refused"
      ? `Claude Code found (${runtime.version}), but its login did not work`
      : `Claude Code found (${runtime.version}) but not logged in`);
    if (runtime.kind === "refused") p.log.warn(runtime.detail);
    const choice = await askClaudeAuth(initPrompts);
    if (choice === null) cancelSetup();
    if (choice.kind === "api-key") {
      apiKeyToSave = choice.apiKey;
      ready = true;
      p.log.success("Got it: Tomo saves the API key to ~/.tomo/config.json (owner-only, 0600).");
    } else if (choice.kind === "browser" && runInteractiveClaudeLogin()) {
      p.log.success("Logged in to Claude");
      ready = true;
    } else if (keeping) {
      p.log.warn(`No working Claude login, so your private chat stays on ${keeping}. Run \`tomo init\` and choose Claude again when you want to switch.`);
    } else {
      p.log.warn([
        "Continuing without a Claude login. Tomo will not answer until you either:",
        "  • run `tomo login` (or send /login from your Telegram or iMessage DM once Tomo is running), or",
        "  • set an API key with `tomo config` → Anthropic authentication.",
      ].join("\n"));
    }
  }

  // An API key only in the shell environment is invisible to the launchd
  // autostart job: offer to save it, or say plainly that autostart lacks it.
  const envApiKey = envApiKeyNeedingSave(runtime, process.env, existingConfig);
  if (envApiKey) {
    const save = await p.confirm({
      message: "ANTHROPIC_API_KEY is set only in this shell. Save it to ~/.tomo/config.json (owner-only, 0600) so Tomo has it when it starts at login?",
      initialValue: true,
    });
    if (p.isCancel(save)) cancelSetup();
    if (save) {
      apiKeyToSave = envApiKey;
    } else {
      p.log.warn("Not saved. Tomo started at login (launchd) will NOT see ANTHROPIC_API_KEY and will fall back to your Claude login. Save it later with `tomo config` → Anthropic authentication.");
    }
  }
  return { ready, ...(apiKeyToSave ? { apiKeyToSave } : {}) };
}
