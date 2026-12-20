import { existsSync } from "node:fs";
import { z } from "zod";
import { DEFAULT_TODOS, type TodoConfig } from "./todos/limits.js";
import type { PluginSpec } from "./agent/plugins.js";
import type { ContinuityScriptConfig } from "./continuity-script.js";
import { DEFAULT_CONTINUITY_INTERVAL_MINUTES, MIN_CONTINUITY_INTERVAL_MINUTES } from "./continuity-defaults.js";
import { parseAnthropicAuthConfig, type AnthropicAuthConfig } from "./auth.js";
import { defaultRuntimePaths } from "./runtime-paths.js";
import { LOCALES, type Locale } from "./i18n/locales.js";
import { log } from "./logger.js";
import { parseWebConfig, type WebConfig } from "./web/config.js";
import { isGroupSessionKey } from "./sessions/keys.js";
import { ownerSessionKey } from "./owner.js";
import type { GroupSandboxConfig } from "./agent/group-fs-policy.js";
import { ownerPolicyGroups, startGroupPolicies, type GroupPolicies, type WithheldDirectory } from "./config-group-policies.js";
import { configuredPrograms, placesFor } from "./permissions/policy-places.js";
import { groupSandboxSchema, groupShellAllowlistSchema } from "./config-group-sandbox.js";
import { block, boolLike, describeValue, envVar, issues, nonNegativeInt, positiveInt, positiveNumber, validated } from "./config/validate.js";
import { RETIRED_GATEWAY_ENV, retireGateway, retireKey } from "./config/retired.js";
import { configFileInaccessible, loadConfigFile } from "./config/file.js";
import { resolveOwnerConfig, type OwnerSettings } from "./config/owner.js";
import { groupLists, imessageSettings, parseChannels, type ImessageSettings } from "./config/channels.js";
import { effortSchema, keepListedOverrides, parseModelSettings, type EffortLevel, type RuntimesConfig } from "./config/models.js";
import { parseTurnSettings, type TurnSettings } from "./config/turns.js";
import { parseMcpSettings, parsePlugins, type McpSettings } from "./config/extensions.js";
import { parseAgentProfiles, type AgentProfile } from "./config/agent-profiles.js";
import { parseLcmConfig, type LcmConfig } from "./config/lcm.js";
import { parseContinuityScriptConfig } from "./config/continuity.js";
import {
  parseBackupConfig, parseDiskGuardConfig, parseLogsConfig, parseMetricsConfig,
  type BackupConfig, type DiskGuardConfig, type LogsConfig, type MetricsConfig,
} from "./config/operations.js";
import { parseMemoryConfig, type MemoryConfig } from "./config/memory.js";
import { parseVoiceConfig, type VoiceConfig } from "./config/voice.js";
import { parseSubsessionConfig, type SubsessionConfig } from "./config/subsessions.js";
import { parseManagedAgentsConfig, type ManagedAgentsConfig } from "./config/managed-agents.js";
import { parseAcpConfig, type AcpConfig } from "./config/acp.js";

// `config` is built at import time from ~/.tomo/config.json and the
// environment. Each section of it is parsed by its module under src/config/;
// this module composes them and is the one the rest of the code imports.

export { DEFAULT_TODOS, type TodoConfig };
export { envVar, ignoredEnvOverrideNames, ignoredEnvOverridesNotice } from "./config/validate.js";
export { retiredConfigKeys, retiredConfigNotice } from "./config/retired.js";
export { configFileUnreadable } from "./config/file.js";
export { EFFORT_LEVELS, type EffortLevel } from "./config/models.js";
export { PROACTIVE_DELIVERY_MODES, type ProactiveDeliveryMode } from "./config/turns.js";
export { mcpConfigFingerprints, mcpMissingEnvNotice, mcpMissingEnvVars } from "./config/extensions.js";
export { RESERVED_AGENT_TYPE, type AgentProfile } from "./config/agent-profiles.js";
export type { LcmConfig } from "./config/lcm.js";
export { DEFAULT_DISK_GUARD, DEFAULT_LOGS, type BackupConfig, type DiskGuardConfig, type LogsConfig, type MetricsConfig } from "./config/operations.js";
export { DEFAULT_MEMORY_VERIFY, type MemoryVerifyConfig } from "./config/memory.js";
export { DEFAULT_VOICE_LANGUAGE, voiceLanguageSchema, type VoiceConfig } from "./config/voice.js";
export {
  DEFAULT_IDLE_COMPACT, DEFAULT_SUBSESSIONS, MIN_AUTO_COMPACT_WINDOW, type IdleCompactConfig, type SubsessionConfig,
} from "./config/subsessions.js";
export { DEFAULT_MANAGED_AGENTS, type ManagedAgentsConfig } from "./config/managed-agents.js";
export { acpAgentKind, DEFAULT_ACP_AGENTS, type AcpAgentConfig, type AcpConfig } from "./config/acp.js";

export const TOMO_HOME = defaultRuntimePaths.tomoHome;
export const CONFIG_PATH = defaultRuntimePaths.configPath;
export const CONFIG_BACKUP_PATH = defaultRuntimePaths.configBackupPath;
export const RESTART_REASON_FILE = defaultRuntimePaths.restartReasonFile;

/** Validation problems found while building `config`. Empty for a valid setup. */
export const configIssues: readonly string[] = issues;

export interface TomoConfig extends OwnerSettings, ImessageSettings, TurnSettings, McpSettings {
  web: WebConfig;
  /** Anthropic authentication used for direct Claude model sessions. */
  auth: AnthropicAuthConfig;
  telegramToken: string;
  model: string;
  /** `effort`: reasoning effort passed to the SDK at session start. Null =
   *  unset, the SDK picks the model's default. */
  effort: EffortLevel | null;
  workspaceDir: string;
  sessionsDir: string;
  /** Tomo's SQLite database, `<tomoHome>/data/tomo.db` (src/db). */
  dbPath: string;
  /** Claude Agent SDK JSONL directory derived from workspaceDir. */
  sdkSessionsDir: string;
  historyLimit: number;
  logsDir: string;
  tomoHome: string;
  continuity: boolean;
  /** Milliseconds between scheduled continuity heartbeats (config `continuityIntervalMinutes`, default 55). */
  continuityIntervalMs: number;
  /** Optional local script to run once per continuity heartbeat and append to the heartbeat prompt. */
  continuityScript: ContinuityScriptConfig | null;
  city: string | null;
  /** `locale`: the language for the fixed text Tomo writes to people (`ownerT`,
   *  src/i18n/) and the web UI's default (sent in the bootstrap). Null =
   *  unset: English. Never the language of model-facing text (system prompt,
   *  tomo-events), which stays English. */
  locale: Locale | null;
  /** `agent.name`: what the web UI calls the agent. Unset: IDENTITY.md's Name line, else "Tomo". */
  agentName: string | null;
  sessionModelOverrides: Record<string, string>;
  /** Per-session `effort` overrides, keyed like sessionModelOverrides. */
  sessionEffortOverrides: Record<string, EffortLevel>;
  /** Per-channel GROUP allowlists (activated groups). DM entries are ignored:
   *  only the owner's DMs are answered. */
  channelAllowlists: Record<string, string[]>;
  /** Per-channel "passive" group chatIds. Tomo sees every message in these
   *  groups (no @mention required) and decides via NO_REPLY whether to respond.
   *  iMessage groups are always passive regardless of this list. */
  passiveGroups: Record<string, string[]>;
  /** Secret phrase to activate tomo in a group chat. Null = group chat disabled. */
  groupSecret: string | null;
  /** Minutes of group inactivity after which a /summon lapses and the group is
   *  handed back to its own session. 0 disables expiry. Default 60. */
  summonExpiryMinutes: number;
  /** If true, inbound images and PDFs are persisted under workspace/memory/:
   *  images to incoming-images/, PDFs to incoming-documents/. Every other MIME
   *  type follows `saveInboundFiles`, which only defaults to this value.
   *  Default true. */
  saveInboundImages: boolean;
  /** If true, inbound attachments whose MIME is neither an image nor a
   *  supported document are persisted to workspace/memory/incoming-files/.
   *  The bytes are not attached to the message or sent to the API: the agent
   *  is told the file arrived, its type, size and path, and can open it. When
   *  unspecified this follows `saveInboundImages`, so an install that opted
   *  out of inbound storage stays opted out. Turning it off does not silence
   *  the notice: the agent is still told a file arrived, without a path. */
  saveInboundFiles: boolean;
  /** Claude Code plugins to load into every session. Entries are local paths
   *  ("./x", "~/x", "/x") or CLI-installed plugin refs ("name" or
   *  "name@marketplace" from `claude plugin install`). */
  plugins: PluginSpec[];
  /** Per-subagent-type permission scoping, keyed by the SDK `agent_type` name
   *  (`.claude/agents/<name>.md`). An agent type with no entry here is
   *  unconstrained (see {@link AgentProfile}). */
  agentProfiles: Record<string, AgentProfile>;
  /** Deprecated: read as `groupSandbox.groups[key] = { unsandboxed: true }`
   *  for every key not already in `groupSandbox` (permissions/group-policy.ts).
   *  Group session keys whose Bash calls skip the `sandbox-exec` wrapper. */
  groupShellAllowlist: string[];
  /** Group session keys with full access (`src/permissions/group-policy.ts`):
   *  the group's turns are handled as the owner's own (private memory, data/,
   *  every tool, an unsandboxed shell, no permission requests). Only slash
   *  commands stay the owner's. Empty by default. */
  groupFullAccess: string[];
  /** Per-group path policy for group turns (`src/agent/group-fs-policy.ts`):
   *  extra read / write directories, or `unsandboxed` for full trust. A group
   *  with no entry gets the default: the workspace, minus the permanent denies. */
  groupSandbox: GroupSandboxConfig;
  /** One policy per group (`src/permissions/policy-config.ts`): a preset, single
   *  settings, or both. A group is named here or in the three above, never in both. */
  groupPolicies: GroupPolicies;
  /** Where config.json has Tomo run something from (`policy-places.ts`): no group's policy may write there. */
  programPaths: string[];
  /** What this start left out of `groupPolicies` because of the disk, and the setting it read. */
  groupPolicyStart: { withheld: WithheldDirectory[]; raw: string | undefined };
  /** The credential broker (`src/credentials/`). Off by default: off means no
   *  tools and no inbound interception. See SECURITY.md. */
  credentialBroker: { enabled: boolean };
  /** Experimental, off by default. `subscriptionProfiles` turns on routing over `auth.profiles`
   *  (several Claude subscriptions of your own, one assigned per conversation). `subscriptionFailover`
   *  additionally lets a conversation move to another account when its own is full (higher
   *  terms-of-service risk; see docs/configuration.md). */
  experimental: { subscriptionProfiles: boolean; subscriptionFailover: boolean };
  lcm: LcmConfig;
  metrics: MetricsConfig;
  /** Daemon log rotation. File key `logs: { maxSizeMB?, keep? }`. */
  logs: LogsConfig;
  /** Free-space guard. File key `diskGuard: { enabled?, lowFreeGB?, criticalFreeGB?, checkMinutes?, path? }`. */
  diskGuard: DiskGuardConfig;
  backup: BackupConfig;
  todos: TodoConfig;
  memory: MemoryConfig;
  voice: VoiceConfig;
  /** Sub-sessions (`task:<id>` sessions for long tasks, src/agent/subsessions/).
   *  On by default. File key `subsessions: { enabled?, maxRunning?, ... }`. */
  subsessions: SubsessionConfig;
  runtimes: RuntimesConfig;
  /** Cloud-hosted sub-sessions on Claude Managed Agents (src/agent/managed/).
   *  Off by default. File key `managedAgents: { enabled?, credentialName?, ... }`. */
  managedAgents: ManagedAgentsConfig;
  /** Sub-sessions run by another vendor's agent CLI over the Agent Client
   *  Protocol (src/agent/acp/). Off by default. File key
   *  `acp: { enabled?, agents?, roots? }`. */
  acp: AcpConfig;
}

/** Field by field, like metrics: one bad number falls back alone. */
function parseTodoConfig(raw: unknown): TodoConfig {
  const entry = block("todos", raw);
  const out = { ...DEFAULT_TODOS };
  for (const key of Object.keys(DEFAULT_TODOS) as (keyof TodoConfig)[]) {
    out[key] = validated(`todos.${key}`, positiveInt, entry[key], DEFAULT_TODOS[key]);
  }
  return out;
}

/**
 * Reject a workspace path that could not be interpolated into a one-line
 * attachment marker safely.
 *
 * `formatFileMarker` in channels/fileStore.ts writes a single `[…]` line:
 * sender-controlled parts are reduced (filenames to `[A-Za-z0-9._-]`, MIMEs to
 * an RFC 2045 token), but the saved path derives from `workspaceDir`, and
 * `TOMO_WORKSPACE` can hold a newline or a `]`.
 *
 * Validated here, not neutralised in the notice: the notice hands the
 * assistant a path to open, and `neutralizeMarkerDelimiters` would print a
 * full-width `］` in a path that does not exist on disk.
 *
 * Recorded as an issue rather than defaulted: every other path derives from
 * this one, so there is no sane fallback. The daemon refuses to start via
 * `assertConfigValid()`, while `tomo init` / `tomo config` keep working.
 */
function checkWorkspaceDirRenderable(workspaceDir: string): void {
  // eslint-disable-next-line no-control-regex
  const control = /[\u0000-\u001F\u007F-\u009F]/.exec(workspaceDir);
  if (control) {
    issues.push(
      `workspaceDir (TOMO_WORKSPACE): must not contain control characters `
      + `(found ${describeValue(control[0])} at index ${control.index} of ${describeValue(workspaceDir)}; `
      + `it would break the single-line inbound attachment notice). Move the workspace to a plainer path.`,
    );
    return;
  }
  const bracket = /[[\]]/.exec(workspaceDir);
  if (bracket) {
    issues.push(
      `workspaceDir (TOMO_WORKSPACE): must not contain '[' or ']' `
      + `(found at index ${bracket.index} of ${describeValue(workspaceDir)}; `
      + `those delimit the inbound attachment notice and a path containing one could truncate it). `
      + `Move the workspace to a plainer path.`,
    );
  }
}

// The order of the steps below is the order of `configIssues` and of the
// ignored environment overrides: keep it.
function buildConfig(): TomoConfig {
  const issuesBeforeFile = issues.length;
  const file = loadConfigFile();
  const inaccessible = configFileInaccessible();
  const fileProblems = [...issues.slice(issuesBeforeFile), ...(inaccessible ? [inaccessible] : [])];
  if (file.maxTurns !== undefined && file.maxTurns !== null) retireKey("maxTurns");
  if (envVar("TOMO_MAX_TURNS") !== undefined) retireKey("TOMO_MAX_TURNS");
  const paths = defaultRuntimePaths;
  checkWorkspaceDirRenderable(paths.workspaceDir);
  const channels = parseChannels(file.channels);
  const mcp = parseMcpSettings(file);

  // LiteLLM settings (see `retiredConfigKeys`) are never parsed, so a stale
  // block cannot keep the daemon from starting.
  if (file.litellm !== undefined && file.litellm !== null) retireGateway("litellm");
  for (const name of RETIRED_GATEWAY_ENV) if (process.env[name]?.trim()) retireGateway(name);

  const models = parseModelSettings(file);
  const lcm = parseLcmConfig(file.lcm);

  // Hoisted out of the returned object because saveInboundFiles defaults to it.
  const saveInboundImages = validated("saveInboundImages", boolLike, file.saveInboundImages, true);

  const continuityIntervalMinutes = validated(
    "continuityIntervalMinutes (TOMO_CONTINUITY_INTERVAL_MINUTES)",
    positiveNumber,
    envVar("TOMO_CONTINUITY_INTERVAL_MINUTES") ?? file.continuityIntervalMinutes,
    DEFAULT_CONTINUITY_INTERVAL_MINUTES,
  );

  const experimental = validated("experimental", z.object({
    subscriptionProfiles: z.boolean().default(false),
    subscriptionFailover: z.boolean().default(false),
  }), file.experimental, { subscriptionProfiles: false, subscriptionFailover: false });
  // Profiles are inert unless the experiment is on: the default login is used.
  const rawAuth = typeof file.auth === "object" && file.auth !== null && !experimental.subscriptionProfiles
    ? { ...file.auth, profiles: undefined } : file.auth;

  const groupFullAccess = validated("groupFullAccess", z.array(z.string().refine(isGroupSessionKey, "must be a group session key (telegram:-100…, imessage:any;+;…)")), file.groupFullAccess, []);
  const pluginSpecs = parsePlugins(file.plugins);
  const programPaths = configuredPrograms(file, process.env, undefined, paths.workspaceDir);
  const policies = startGroupPolicies(file.groupPolicies, file, placesFor({ ...paths, programPaths }, { deep: true, file }));
  if (!policies.ok) for (const problem of policies.problems) issues.push(`groupPolicies${problem.startsWith("[") ? "" : ": "}${problem}`);
  const groupPolicies = policies.ok ? policies.policies : {};

  const built: TomoConfig = {
    auth: parseAnthropicAuthConfig(rawAuth),
    experimental,
    web: parseWebConfig(file.web, (message) => log.warn(message)),
    telegramToken: envVar("TELEGRAM_BOT_TOKEN") ?? channels.telegram?.token ?? "",
    model: models.model,
    effort: validated("effort", effortSchema, file.effort, null),
    workspaceDir: paths.workspaceDir,
    sessionsDir: paths.sessionsDir,
    dbPath: paths.dbPath,
    sdkSessionsDir: paths.sdkSessionsDir,
    historyLimit: validated("HISTORY_LIMIT", positiveInt, envVar("HISTORY_LIMIT"), 20),
    logsDir: paths.logsDir,
    tomoHome: paths.tomoHome,
    continuity: validated("continuity (TOMO_CONTINUITY)", boolLike, envVar("TOMO_CONTINUITY") ?? file.continuity, false),
    continuityIntervalMs: Math.round(Math.max(continuityIntervalMinutes, MIN_CONTINUITY_INTERVAL_MINUTES) * 60_000),
    continuityScript: parseContinuityScriptConfig(file.continuityScript),
    city: validated("city (TOMO_CITY)", z.string().nullable(), envVar("TOMO_CITY") ?? file.city, null),
    locale: validated("locale (TOMO_LOCALE)", z.enum(LOCALES).nullable(), envVar("TOMO_LOCALE") ?? file.locale, null),
    agentName: validated("agent.name", z.string().trim().min(1, "expected a non-empty name").max(64, "expected at most 64 characters"),
      file.agent && typeof file.agent === "object" ? (file.agent as { name?: unknown }).name : undefined, null),
    ...resolveOwnerConfig(file, channels),
    ...imessageSettings(channels),
    sessionModelOverrides: models.sessionModelOverrides,
    sessionEffortOverrides: validated("sessionEffortOverrides", z.record(z.string(), effortSchema), file.sessionEffortOverrides, {}),
    ...groupLists(channels),
    groupSecret: validated("groupSecret", z.string().min(1, "expected a non-empty string"), file.groupSecret, null),
    summonExpiryMinutes: validated(
      "summonExpiryMinutes (TOMO_SUMMON_EXPIRY_MINUTES)",
      nonNegativeInt,
      envVar("TOMO_SUMMON_EXPIRY_MINUTES") ?? file.summonExpiryMinutes,
      60,
    ),
    saveInboundImages,
    saveInboundFiles: validated(
      "saveInboundFiles (TOMO_SAVE_INBOUND_FILES)",
      boolLike,
      envVar("TOMO_SAVE_INBOUND_FILES") ?? file.saveInboundFiles,
      // Defaults to the image setting, not `true`: saveInboundImages=false
      // already says "do not keep inbound attachments".
      saveInboundImages,
    ),
    ...parseTurnSettings(file),
    ...mcp,
    plugins: pluginSpecs,
    agentProfiles: parseAgentProfiles(file.agentProfiles),
    groupShellAllowlist: validated("groupShellAllowlist", groupShellAllowlistSchema, file.groupShellAllowlist, []),
    // With the groups whose policy is preset `owner`: taking effect at a start only is what both mean.
    groupFullAccess: [...new Set([...groupFullAccess, ...ownerPolicyGroups(groupPolicies)])],
    groupPolicies,
    programPaths,
    groupPolicyStart: { withheld: policies.ok ? policies.withheld : [], raw: JSON.stringify(file.groupPolicies) },
    groupSandbox: validated("groupSandbox", groupSandboxSchema, file.groupSandbox, { groups: {} }),
    credentialBroker: validated("credentialBroker", z.object({ enabled: z.boolean().default(false) }), file.credentialBroker, { enabled: false }),
    lcm,
    metrics: parseMetricsConfig(file.metrics),
    logs: parseLogsConfig(file.logs),
    diskGuard: parseDiskGuardConfig(file.diskGuard),
    backup: parseBackupConfig(file.backup, fileProblems),
    todos: parseTodoConfig(file.todos),
    memory: parseMemoryConfig(file.memory),
    voice: parseVoiceConfig(file.voice),
    subsessions: parseSubsessionConfig(file.subsessions, models.runtimes.opencode),
    runtimes: models.runtimes,
    managedAgents: parseManagedAgentsConfig(file.managedAgents),
    acp: parseAcpConfig(file.acp),
  };
  keepListedOverrides(models, built.owner ? ownerSessionKey(built.owner) : undefined);
  return built;
}

export const config = buildConfig();

/** Validate Anthropic auth at daemon startup without blocking config repair commands. */
export function assertAuthConfigured(cfg: Pick<TomoConfig, "auth"> = config): void {
  if (cfg.auth.error) throw new Error(cfg.auth.error);
}

/**
 * Refuse daemon startup while the config has validation problems. Called at
 * startup, not during config build, so repair commands (`tomo init`,
 * `tomo config`) still work against a broken file.
 */
export function assertConfigValid(issueList: readonly string[] = configIssues): void {
  if (issueList.length === 0) return;
  throw new Error([
    `Invalid Tomo configuration (${CONFIG_PATH} / environment):`,
    ...issueList.map((issue) => `  - ${issue}`),
    "Fix the value(s), or remove them to use the defaults.",
  ].join("\n"));
}

/**
 * Refuse daemon startup on a machine where `tomo init` never ran: no config
 * file and no owner (an owner-less daemon's web page could only say "Choose an
 * owner in web.ownerIdentity"). A config file without an owner still starts
 * (groups can work); `tomo start` prints `ownerMissingWarning` instead.
 */
export function assertSetUp(
  cfg: Pick<TomoConfig, "owner"> = config,
  configFileExists: boolean = existsSync(CONFIG_PATH),
): void {
  if (!configFileExists && !cfg.owner) {
    throw new Error("Tomo isn't set up yet. Run `tomo init` first.");
  }
}

/** What `tomo start` says when the config has no owner; null when it has one. */
export function ownerMissingWarning(cfg: Pick<TomoConfig, "owner"> = config): string | null {
  if (cfg.owner) return null;
  return "Tomo doesn't know who you are yet, so it won't answer your DMs or the web chat. Run `tomo config` → Owner, then `tomo restart`.";
}

/**
 * Validate that there is a way to talk to Tomo: a chat channel, or the web UI
 * on its own. Called at daemon startup, not during config build, so CLI
 * commands work on a fresh install with no config.
 */
export function assertChannelsConfigured(cfg: Pick<TomoConfig, "telegramToken" | "imessageProvider" | "web"> = config): void {
  if (!cfg.telegramToken && !imessageConfigured(cfg) && !cfg.web?.enabled) {
    throw new Error(
      "No way to talk to Tomo: no channel is configured and the web UI is off. Run 'tomo init', or set web.enabled to true in config.json.",
    );
  }
}

/** Selecting the provider is enough: the imsg CLI path defaults to "imsg" on PATH. */
export function imessageConfigured(cfg: Pick<TomoConfig, "imessageProvider"> = config): boolean {
  return cfg.imessageProvider === "imsg";
}
