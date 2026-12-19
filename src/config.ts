import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve as resolvePath } from "node:path";
import { homedir } from "node:os";
import { z } from "zod";
import { repoCredentialName, repoKey, type ManagedRepoEntry } from "./agent/managed/repo-names.js";
import { DEFAULT_TODOS, type TodoConfig } from "./todos/limits.js";
export { DEFAULT_TODOS, type TodoConfig };
import { type ExternalMcpServerConfig, inspectExternalMcpServers, mcpEntryFingerprints } from "./mcp/external-config.js";
import type { PluginSpec } from "./agent/plugins.js";
import {
  DEFAULT_CONTINUITY_SCRIPT_MAX_OUTPUT_CHARS,
  DEFAULT_CONTINUITY_SCRIPT_TIMEOUT_MS,
  type ContinuityScriptConfig,
} from "./continuity-script.js";
import { DEFAULT_CONTINUITY_INTERVAL_MINUTES, MIN_CONTINUITY_INTERVAL_MINUTES } from "./continuity-defaults.js";
import { parseAnthropicAuthConfig, type AnthropicAuthConfig } from "./auth.js";
import { defaultRuntimePaths } from "./runtime-paths.js";
import { DEFAULT_MODEL } from "./models.js";
import { LOCALES, type Locale } from "./i18n/locales.js";
import { redactSecrets } from "./redact.js";
import { log } from "./logger.js";
import { parseWebConfig, type WebConfig } from "./web/config.js";
import { isGroupSessionKey, normalizeImessageHandle } from "./sessions/keys.js";
import { ownerSessionKey, resolveOwner, type OwnerConfig, type OwnerNotice, type OwnerSource } from "./owner.js";
import { isListedProviderModel, isProviderModelId, OPENCODE_RUNTIME_OFF, type OpencodeRuntimeConfig } from "./runtime/model-ref.js";
import type { GroupSandboxConfig } from "./agent/group-fs-policy.js";
import { ownerPolicyGroups, startGroupPolicies, type GroupPolicies, type WithheldDirectory } from "./config-group-policies.js";
import { configuredPrograms, placesFor } from "./permissions/policy-places.js";
import { extraPathSchema, groupSandboxSchema, groupShellAllowlistSchema } from "./config-group-sandbox.js";
import { errorMessage } from "./error-text.js";
import { zodIssueDetail } from "./zod-issues.js";
import { CREDENTIAL_NAME_RE } from "./credentials/names.js";
import { parseBoolLike } from "./bool-like.js";

const HOME = defaultRuntimePaths.homeDir;
export const TOMO_HOME = defaultRuntimePaths.tomoHome;
export const CONFIG_PATH = defaultRuntimePaths.configPath;
export const CONFIG_BACKUP_PATH = defaultRuntimePaths.configBackupPath;
export const RESTART_REASON_FILE = defaultRuntimePaths.restartReasonFile;
const DEFAULT_IMESSAGE_INBOUND_SETTLE_MS = 1500;
const DEFAULT_IMESSAGE_INBOUND_MAX_SETTLE_MS = 5000;
const DEFAULT_IMESSAGE_TYPING_START_DELAY_MS = 1200;
const DEFAULT_IMESSAGE_PASSIVE_TYPING_START_DELAY_MS = 4000;
const DEFAULT_LIVE_SESSION_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_LIVE_SESSION_IDLE_TIMEOUT_MS = 60 * 60 * 1000;

/** The reasoning-effort levels the Agent SDK accepts (`EffortLevel` in
 *  @anthropic-ai/claude-agent-sdk `sdk.d.ts`). */
export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];
const effortSchema = z.enum(EFFORT_LEVELS);
/** `proactiveDelivery` (src/agent/doorbell.ts): where a message Tomo sends the owner on its own goes. */
export const PROACTIVE_DELIVERY_MODES = ["chat", "app", "app-only"] as const;
export type ProactiveDeliveryMode = (typeof PROACTIVE_DELIVERY_MODES)[number];

/** Legacy `identities[]` entry. Still read (forever) to derive `owner`; never
 *  consumed at runtime. `replyPolicy` is accepted and ignored. */
export interface IdentityConfig {
  name: string;
  channels: Record<string, string>;  // channelName → chatId
  replyPolicy: string;
}

export interface LcmConfig {
  /** Context-usage % at which the harness nudges the agent to run `tomo lcm daily`. */
  nudgeAtPct: number;
  /** Context-usage % below which the "already nudged" flag resets (hysteresis). */
  nudgeResetPct: number;
  /** Compaction strategy for group sessions. "lcm" runs the same hierarchical
   *  LCM nudges as DMs (default); "sdk" leaves SDK auto-compact on instead. */
  groupCompactStyle: "sdk" | "lcm";
  /** Number of most-recent raw user/assistant events kept outside today's daily
   *  rollup so mid-day compacts don't wipe warm short-term texture. Counts SDK
   *  events (one tool round = multiple events), not user-typed messages. */
  dailyFreshTail: number;
  /** When true, the fresh tail is kept GLOBALLY (newest N conversational turns
   *  across all days) instead of only for today's rollup — so a new day doesn't
   *  cold-start with summaries only. N reuses `dailyFreshTail`. Default false
   *  (preserves the today-only behavior). */
  globalFreshTail: boolean;
  /** Context-usage % at or above which a NEW background subagent (Agent tool)
   *  is refused, so running ones can drain and a deferred compact can run.
   *  0 or 100 turns it off. When set, must be >= nudgeAtPct. Default 80. */
  blockSpawnAtPct: number;
  /** Context-usage % at or above which the HARNESS compacts the session itself
   *  after a turn (stops its background work, prunes, summarizes the oldest
   *  stretch with a separate model call): `lcm/force-compact.ts`. A turn that
   *  ends on "Prompt is too long" triggers it at any usage. 0 or 100 turns
   *  both off. When set, must be >= blockSpawnAtPct. Default 95. */
  forceCompactAtPct: number;
  /** Model for the forced compaction's summary call. Default "sonnet". */
  forceCompactModel: string;
  /** Days after its last write at which a compaction archive
   *  (`sessions/_archive_<sdkSessionId>.jsonl`) has its base64 image bytes
   *  stripped by the daily sweep (`sessions/archive-image-strip.ts`). Text is
   *  untouched. 0 turns the sweep off. Default 14. */
  archiveImageStripDays: number;
}

export interface BackupConfig {
  /** Where `tomo backup` writes, lists, prunes and restores from: the
   *  `backup.dir` key, `~` expanded. Null = not set, the default
   *  `~/Backups/tomo`. */
  dir: string | null;
  /** Why a `backup.dir` that WAS set could not be used, or null. Kept apart
   *  from the usual fall-back-to-default: a backup that quietly fell back to
   *  the default directory would write a multi-gigabyte archive onto exactly
   *  the disk the setting was meant to keep it off, so `tomo backup` refuses
   *  instead (src/cli/backup.ts). */
  error: string | null;
}

/** The daemon log (`logs/tomo.log`) rotation, src/log-rotation.ts. */
export interface LogsConfig {
  /** Rotate the live file once it reaches this many megabytes (MiB). Default 50. */
  maxSizeMB: number;
  /** Rotated files kept: `tomo.log.1` plain, the older ones gzipped. Default 5. */
  keep: number;
}

export const DEFAULT_LOGS: LogsConfig = { maxSizeMB: 50, keep: 5 };

/** Free-space guard for the disk holding `~/.tomo`, src/disk-guard.ts. */
export interface DiskGuardConfig {
  enabled: boolean;
  /** Below this many GB free: warn in the log and `tomo status`, and
   *  `tomo backup create` onto the same disk refuses unless forced. Default 8. */
  lowFreeGB: number;
  /** Below this many GB free: also tell the owner, once until the disk is
   *  back above `lowFreeGB`, and defer the archive image strip. Default 3.
   *  Never above `lowFreeGB`. */
  criticalFreeGB: number;
  /** Minutes between checks. Default 5. */
  checkMinutes: number;
  /** The path whose volume is watched. Null: the Tomo home directory. */
  path: string | null;
}

export const DEFAULT_DISK_GUARD: DiskGuardConfig = { enabled: true, lowFreeGB: 8, criticalFreeGB: 3, checkMinutes: 5, path: null };

export interface MetricsConfig {
  /** Serve Prometheus metrics + write the activity log. Default false. */
  enabled: boolean;
  /** Port for http://127.0.0.1:<port>/metrics (loopback-only by design). */
  port: number;
  /** Also write ~/.tomo/logs/activity.ndjson for log shippers (Loki). */
  activityLog: boolean;
  /** Include transcript message text in the activity log. Disable if the log
   *  is shipped off this machine. */
  includeMessageText: boolean;
}

/**
 * How much of the Bash tool an agent type keeps.
 *
 *  - `none`     — no Bash at all.
 *  - `readonly` — a write has to NAME ITS DESTINATION, and that destination has
 *                 to be inside `writeRoots`. `touch /tmp/marker` is fine when
 *                 `/tmp` is a writeRoot; `rm -rf x` and `rm -rf *` are not,
 *                 because nothing in this process can say where they land. So
 *                 is `>`/`>>` onto an absolute target outside `writeRoots`.
 *                 Command substitution, backticks and pipes stay: a reviewer
 *                 lives on `git log $(git merge-base main HEAD)`, and v1 is
 *                 aimed at accidents, not at an agent deliberately assembling
 *                 `rm` out of `$(…)`. That is a sandbox's job, not a policy
 *                 layer's — see "This is policy, not a sandbox" in docs/permissions-and-privacy.md.
 *  - `worktree` — `readonly` minus the must-name-it clause. An ABSOLUTE path
 *                 token on a write command still has to land inside
 *                 `writeRoots`; a RELATIVE one is not judged for the allow side
 *                 at all, because the daemon is not told where a subagent's cwd
 *                 is, so `rm -rf build/Old` works. See AgentProfile for what
 *                 that does and does not fence.
 *  - `full`     — only `denyPaths` / `denyReadPaths` apply, to Bash AND to the
 *                 file-writing tools: `writeRoots` stop constraining the agent
 *                 entirely.
 */
export type AgentBashMode = "none" | "readonly" | "worktree" | "full";

/**
 * The permission envelope for one subagent type.
 *
 * ABSENCE IS NOT DENIAL. An agent type with no profile runs exactly as it does
 * today (fail-open, one `log.warn` per session per type). This is the
 * deliberate v1 posture: nobody knows the real tool surface of
 * `general-purpose`/`Explore`/ad-hoc delegations yet, and a fail-closed default
 * would break every one of them on the first turn. The warning is how that
 * surface gets measured before the default is flipped.
 *
 * THE TWO DENY LISTS ARE NOT THE SAME KIND OF THING.
 *
 * `denyPaths` is a WRITE fence. A reviewer's whole job is to read the checkouts
 * it must never modify, so `git -C ~/Developer/bloom log` and
 * `cat ~/Developer/bloom/App.swift` are fine while `git -C ~/Developer/bloom
 * commit` and `rm -rf ~/Developer/bloom` are not. `denyReadPaths` is the
 * secrets list: any MENTION by any tool is refused, which is the older and
 * blunter rule, kept for the handful of paths where reading is the harm
 * (`~/.ssh`, the config file with the tokens in it, the owner's private
 * memory).
 *
 * WHAT `worktree` MODE DOES NOT FENCE. A relative token is resolved against the
 * WORKSPACE for the deny check and not judged at all for the allow check, so an
 * agent working inside its own worktree keeps a normal shell there
 * (`mkdir -p Sources/New`, `rm -rf build/Old`, `git commit -m msg`), and the
 * accidents that hit the workspace it inherited its cwd from (`rm -rf memory`,
 * `rm -rf *`, `git clean -fdx`, `rm -rf .`) are refused. It does NOT stop an
 * agent from destroying its own worktree, and it cannot: the daemon is never
 * told where that worktree is.
 *
 * Paths are expanded at config load (`~`, `$VAR`, `${VAR}`) and must come out
 * absolute. What happens to one that does not depends on WHICH list it is in —
 * see `expandProfilePaths`.
 */
export interface AgentProfile {
  /** Absolute roots this agent may write into. Empty ⇒ it may write nowhere
   *  (unless `bash` is `full`, which switches writeRoots off entirely). */
  writeRoots: string[];
  /** Absolute paths this agent may not WRITE to. Reads are unaffected. Beats
   *  `writeRoots`: a denyPath nested inside a writeRoot still denies, and a
   *  destructive verb aimed at an ANCESTOR of one is denied too, because
   *  `rm -rf <parent>` takes the protected path with it. */
  denyPaths: string[];
  /** Absolute paths this agent may not NAME AT ALL, by any tool — the secrets
   *  list. Strictly stronger than `denyPaths`; a path in here needs no entry
   *  there. */
  denyReadPaths: string[];
  /** How much of Bash survives. Defaults to `none` — registering a profile is
   *  an act of narrowing, so the omitted field is the narrow one. */
  bash: AgentBashMode;
}

/** `agent_type` stand-in the guard uses for a subagent that reported an
 *  `agent_id` and no type. Rejected as a profile KEY at parse time: a profile
 *  under this name would silently apply to every untyped subagent, which is
 *  not something anyone means to configure. */
export const RESERVED_AGENT_TYPE = "(unknown)";

export interface TomoConfig {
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
  /** The one person Tomo works for (see src/owner.ts), resolved from `owner`
   *  or, for older files, from `identities`. Undefined = no owner: every DM is
   *  ignored. */
  owner: OwnerConfig | undefined;
  /** Where `owner` came from (for `tomo status` and startup notices). */
  ownerSource: OwnerSource;
  /** Owner-related startup notices; the daemon logs each once. */
  ownerNotices: OwnerNotice[];
  /** iMessage backend, from `channels.imessage.provider`. `"imsg"` (the only
   *  backend) enables the channel; `null` means iMessage is off. Kept as a
   *  named provider rather than a boolean because it is what existing config
   *  files already carry on disk. */
  imessageProvider: "imsg" | null;
  /** Path to the imsg binary (provider "imsg"). Defaults to "imsg" on PATH. */
  imsgCliPath: string;
  /** Optional chat.db path forwarded to `imsg rpc --db` (provider "imsg"). */
  imsgDbPath: string | null;
  /** Delay before processing inbound iMessage bursts, so split text/link/media fragments coalesce. */
  imessageInboundSettleMs: number;
  /** Maximum total delay for one continuously extended iMessage inbound burst. */
  imessageInboundMaxSettleMs: number;
  /** Delay before showing iMessage typing for ordinary turns. */
  imessageTypingStartDelayMs: number;
  /** Longer delay before showing iMessage typing in passive group turns. */
  imessagePassiveTypingStartDelayMs: number;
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
   *  This path is path-only: the bytes are not attached to the message and are
   *  not sent to the API automatically — the agent is told the file arrived,
   *  its type and size, and where it is, and can open it deliberately. When
   *  unspecified this follows `saveInboundImages`, so an install that already
   *  opted out of inbound storage stays opted out. Turning it off does NOT
   *  silence the notice; the agent is still told a file arrived, just without
   *  a path to open (silence is what caused the 2026-08-27 incident). */
  saveInboundFiles: boolean;
  /** Steer messages that arrive while a turn is in flight into that turn at the
   *  next tool-call boundary, instead of queueing them behind it. Default true. */
  steering: boolean;
  /** Where a message Tomo sends the owner on its own goes (scheduled jobs,
   *  heartbeats, sub-session reports, notices; src/agent/doorbell.ts):
   *  "chat" (default) the last active private chat, full text; "app" the
   *  web/app conversation plus one fixed line in that chat; "app-only" the
   *  conversation alone. Falls back to "chat" while the web UI is not serving. */
  proactiveDelivery: ProactiveDeliveryMode;
  /** Persist inbound messages to a durable inbox before acknowledging them, so
   *  messages waiting behind a turn survive a crash or restart and are
   *  replayed on the next start. Default true. */
  inbox: boolean;
  /** Oldest unprocessed inbox message the next start still answers, in
   *  minutes. Older ones are recorded in the transcript as not processed
   *  instead of being answered late. Default 360 (6 hours). */
  inboxReplayMaxAgeMinutes: number;
  /** Keep a running list of each session's subagents and background commands
   *  on disk (~/.tomo/data/running-agents.json), and on the next start tell
   *  each session which ones a restart or crash cut off. Default true.
   *  File key: `interruptedAgents: true|false`, or an object
   *  `{ enabled?, autoResume? }`. */
  interruptedAgents: boolean;
  /** With `interruptedAgents` on: the startup notice tells the session to
   *  resume each resumable subagent right away (unless the owner said not
   *  to), up to a per-agent cap of consecutive automatic resumes. Off: the
   *  model is only told, and decides. File key `interruptedAgents.autoResume`.
   *  Default true. */
  interruptedAgentsAutoResume: boolean;
  /** Deliver the model's `thinking` content blocks to the chat alongside its
   *  `text` blocks. Default false.
   *
   *  Purely a content-block-type decision: when on, each thinking block is
   *  prefixed with a marker so the reader can tell it from the reply; when
   *  off, thinking blocks are dropped before the response string is built.
   *  Outbound text is never pattern-matched to guess what is "thinking" — a
   *  `text` block is always the model's chosen words and always ships. */
  showThinking: boolean;
  /** Tell the owner when an error is kept out of a chat (passive group
   *  turns, group cron/background turns, silent housekeeping and heartbeat
   *  turns on the owner's DM), rate-limited to one notice per session and
   *  error class per 30 minutes. Default true. */
  notifyOwnerOnSuppressedErrors: boolean;
  /** Inactivity timeout for one LiveSession send()/steer() turn. Default 10 minutes. */
  liveSessionTimeoutMs: number;
  /**
   * Close a live session (its CLI child and MCP servers) after this long with
   * no activity, no background or ambient tasks and no pending compact. The
   * next message resumes it from disk. 0 keeps idle sessions forever.
   * Default 60 minutes.
   */
  liveSessionIdleTimeoutMs: number;
  /** External MCP servers from ~/.tomo/config.json. */
  mcpServers: Record<string, ExternalMcpServerConfig>;
  /** MCP tool allowlist entries for external servers. Defaults to mcp__<server>__* for each server. */
  mcpAllowedTools: string[];
  /** Claude Code plugins to load into every session. Entries are local paths
   *  ("./x", "~/x", "/x") or CLI-installed plugin refs ("name" or
   *  "name@marketplace" from `claude plugin install`). */
  plugins: PluginSpec[];
  /** Per-subagent-type permission scoping, keyed by the SDK `agent_type` name
   *  (`.claude/agents/<name>.md`). An agent type with no entry here is
   *  UNCONSTRAINED — see {@link AgentProfile}. */
  agentProfiles: Record<string, AgentProfile>;
  /** DEPRECATED — read as `groupSandbox.groups[key] = { unsandboxed: true }`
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
  /** Memory. `storeGuard`: what happens to a direct file write to
   *  `memory/**\/*.md` (src/agent/memory-store-guard.ts): `enforce` (default)
   *  refuses it, pointing to the memory tools; `warn` allows it and logs the
   *  session, tool and path; `off` does nothing. `contentFileRoots`:
   *  folders, besides the workspace's `tmp/`, that memory_write's
   *  `content_file` may read from (absolute or `~/`, src/memory/content-file.ts).
   *  `verify`: the nightly memory check (src/memory/verify.ts): `enabled`
   *  (default true), `model` (default "sonnet"), `act` (default false:
   *  shadow; true puts its findings in front of the owner's DM,
   *  src/memory/close.ts). */
  memory: { storeGuard: "enforce" | "warn" | "off"; contentFileRoots: string[]; verify: MemoryVerifyConfig };
  /** Voice messages (src/voice/). `language`: the BCP-47 locale inbound voice
   *  messages are transcribed in (Apple SpeechTranscriber, on this Mac).
   *  Default `en-US`. `reply`: in a private chat, answer a voice message with
   *  a spoken reply (default true). `replyTextToo`: there, send the text as
   *  well (default false: the voice alone, unless it cannot carry the reply;
   *  src/voice/reply.ts). `replyInGroups`: a spoken reply after the text in a
   *  group (default false: there the spoken copy reads as saying everything
   *  twice). Read at each use (the parsed config, not the file). */
  voice: VoiceConfig;
  /** Sub-sessions (`task:<id>` sessions for long tasks, src/agent/subsessions/).
   *  On by default. File key `subsessions: { enabled?, maxRunning?, ... }`. */
  subsessions: SubsessionConfig;
  /**
   * Agent runtimes besides Claude. `opencode`: off by default. File key
   * `runtimes: { opencode: { enabled?, models?, groups? } }`; `models` lists the
   * `provider/model` ids the owner's conversation, a task or
   * `subsessions.defaultModel` may name, and, with `groups` on (off by
   * default), a group's conversation. While it is off, or for an id that is
   * not listed, a `provider/model` id is retired as before (see
   * `retiredConfigKeys`).
   */
  runtimes: { opencode: OpencodeRuntimeConfig };
  /** Cloud-hosted sub-sessions on Claude Managed Agents (src/agent/managed/).
   *  Off by default. File key `managedAgents: { enabled?, credentialName?, ... }`. */
  managedAgents: ManagedAgentsConfig;
  /** Sub-sessions run by another vendor's agent CLI over the Agent Client
   *  Protocol (src/agent/acp/). Off by default. File key
   *  `acp: { enabled?, agents?, roots? }`. */
  acp: AcpConfig;
}

/**
 * One agent CLI an `acp` task can run on: started as `command args` with
 * `env` added, speaking ACP v1 on stdio. It signs in and talks to its vendor
 * itself; Tomo never handles its credentials.
 */
export interface AcpAgentConfig {
  /** The executable (an absolute path is safest: the daemon's PATH may be short). Never `npx`. */
  command: string;
  args: string[];
  env: Record<string, string>;
  /** What the owner sees (the web UI's label for the task). */
  label: string;
  /**
   * Session config options set after every session/new and session/resume
   * and checked against what the agent reports back; a turn never runs
   * when one did not take (the sandbox mode is the fence).
   */
  sessionOptions: Record<string, string>;
}

export interface AcpConfig {
  enabled: boolean;
  agents: Record<string, AcpAgentConfig>;
  /** Directories a task's `cwd` may be in (absolute, `~/` expanded). Empty: only the task's own scratch directory. */
  roots: string[];
}

/**
 * The built-in entries. Codex (codex-acp): its sandbox mode is pinned; the
 * agent's own default mode approves escalations by itself. Antigravity
 * (Google's `agy acp`): read-only, its arguments and mode fixed
 * (acpFenceProblem); what else fences it is in src/agent/acp/antigravity.ts.
 */
export const DEFAULT_ACP_AGENTS: Record<string, AcpAgentConfig> = {
  codex: {
    command: "codex-acp",
    args: [],
    env: { INITIAL_AGENT_MODE: "workspace-write" },
    label: "Codex",
    sessionOptions: { mode: "workspace-write" },
  },
  antigravity: {
    command: "agy",
    args: ["acp", "--sandbox", "--disable-telemetry"],
    // The CLI replaces its own executable in the background otherwise: the version checked is the version that runs.
    env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
    label: "Antigravity",
    sessionOptions: { mode: "default" },
  },
};

/** Which vendor's CLI an entry is, by its name or its executable: each has a fence of its own. Undefined: one Tomo does not know. */
export function acpAgentKind(name: string, agent: Pick<AcpAgentConfig, "command">): "codex" | "antigravity" | undefined {
  if (name === "antigravity" || /(^|\/)(agy|antigravity)[^/]*$/i.test(agent.command)) return "antigravity";
  if (name === "codex" || /(^|\/)codex-acp$/.test(agent.command)) return "codex";
  return undefined;
}

/**
 * A task spawned with `backend: "managed"` runs on Claude Managed Agents:
 * Anthropic hosts its agent loop and a fresh cloud sandbox, billed to the
 * API account (not the subscription). Only when the owner asks for it.
 */
export interface ManagedAgentsConfig {
  /** Off: task_spawn refuses `backend: "managed"`. Existing cloud tasks keep their records. */
  enabled: boolean;
  /** The keychain item (credential broker name) holding the Anthropic API key. Never an env var. */
  credentialName: string;
  /** Model for a cloud task that names none. */
  defaultModel: string;
  /** Each cloud task's spend cap, in US dollars (list price); each owner go-ahead past it adds this much again. */
  perTaskBudgetUsd: number;
  /** API base URL. */
  baseUrl: string;
  /**
   * The GitHub repositories a cloud task may work on (task_spawn `repo`),
   * keyed by lower-case owner/name. Each has its own fine-grained token in
   * the keychain. Empty: no repositories.
   */
  repos: Record<string, ManagedRepoEntry>;
}

export const DEFAULT_MANAGED_AGENTS: ManagedAgentsConfig = {
  enabled: false,
  credentialName: "anthropic-managed-agents-key",
  defaultModel: "claude-opus-5-5",
  perTaskBudgetUsd: 5,
  baseUrl: "https://api.anthropic.com",
  repos: {},
};

export interface SubsessionConfig {
  /** Off: no task tools, no task turns; existing task records are left alone. */
  enabled: boolean;
  /** Tasks working on their own at once; more wait as queued. Not a process cap:
   *  a waiting or finished task still answers a message. Default 2. */
  maxRunning: number;
  /** Tasks not yet finished, cancelled or failed; task_spawn refuses beyond it. Default 5. */
  maxOpen: number;
  /** A task's auto-compact window in tokens, handed to the SDK as
   *  `CLAUDE_CODE_AUTO_COMPACT_WINDOW` (at least 100000; the CLI caps it at
   *  the model's window and compacts a little below it). Null (the default)
   *  passes nothing: the SDK's own default window. Tomo never compacts a
   *  task by itself for size; task_compact and the idle reminder stay. */
  maxContextTokens: number | null;
  /** Model for a task that names none; unset follows `model`. */
  defaultModel: string | null;
  /** How the owning session sees the owner ↔ task conversation: `turn` (a
   *  silent turn after each round) or `note` (with its next turn). Default turn. */
  mirror: "turn" | "note";
  /**
   * Hours a task may spend active (running turns) on its own before it is
   * paused for the owner, counted since the owner's last word to it. 0 = no
   * cap. Default 24.
   */
  maxActiveHours: number;
  /**
   * A task's own turns (and the mirror's silent turns) pause for the owner
   * once the fuller of the 5-hour and weekly (all models) quota windows is at
   * this share used, 0–100. An account with no 5-hour window is gated on the
   * week alone. Default 85.
   */
  quotaPauseAtPct: number;
  /**
   * The idle reminder: a local task whose last turn ended `idleMinutes` ago
   * with at least `minTokens` of context, while its prompt cache (1 hour)
   * is still warm, is brought to the owning session once, which decides
   * whether to compact it (task_compact). Default on, 55 minutes, 150000.
   */
  idleCompact: IdleCompactConfig;
}

export interface IdleCompactConfig {
  enabled: boolean;
  /** Minutes after a task's last turn; more than 0 and less than 60 (the prompt cache's lifetime). */
  idleMinutes: number;
  /** The last known context reading (never an estimate) must be at least this. */
  minTokens: number;
}

export const DEFAULT_IDLE_COMPACT: IdleCompactConfig = { enabled: true, idleMinutes: 55, minTokens: 150_000 };

/** The smallest auto-compact window the CLI accepts (`CLAUDE_CODE_AUTO_COMPACT_WINDOW`). */
export const MIN_AUTO_COMPACT_WINDOW = 100_000;

export const DEFAULT_SUBSESSIONS: SubsessionConfig = {
  enabled: true,
  maxRunning: 2,
  maxOpen: 5,
  maxContextTokens: null,
  defaultModel: null,
  mirror: "turn",
  maxActiveHours: 24,
  quotaPauseAtPct: 85,
  idleCompact: DEFAULT_IDLE_COMPACT,
};

// ---------------------------------------------------------------------------
// Validation plumbing
//
// Every config value is checked by a zod schema. Invalid values still fall
// back to their defaults — CLI repair commands (`tomo init`, `tomo config`)
// must keep working on a broken file — but each fallback is recorded in
// `configIssues` and `assertConfigValid()` (called at daemon startup, next to
// assertAuthConfigured) refuses to start with the full list. Nothing falls
// back silently anymore.
// ---------------------------------------------------------------------------

const issues: string[] = [];

/** Validation problems found while building `config`. Empty for a valid setup. */
export const configIssues: readonly string[] = issues;

interface Validator<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false; error: z.ZodError };
}

/**
 * Render a config value for a `configIssues` entry.
 *
 * `configIssues` is printed by `tomo status`, the `tomo config` banner, and
 * `assertConfigValid()`'s throw (which lands in `~/.tomo/logs/launchd.err.log`
 * under launchd), so anything it stringifies is effectively published. The
 * validators run against whole objects — `parseChannels` checks a channel
 * entry in one go — so a mistyped `allowlist` used to print its sibling
 * `token` alongside it.
 *
 * Secret-named fields are therefore reduced to `***` + their last four
 * characters before stringifying. That is still an actionable message: the
 * failing field is named by `label` and by the zod path, and the operator can
 * tell which token is on disk without the message handing it out. `label` also
 * covers the case where the whole value is the secret (`groupSecret: 42`).
 */
function describeValue(value: unknown, label?: string): string {
  const safe = redactSecrets(value, label === undefined ? undefined : fieldNameOf(label));
  try {
    return JSON.stringify(safe) ?? String(safe);
  } catch {
    return String(safe);
  }
}

/** Last path segment of an issue label: `auth.apiKey (ANTHROPIC_…)` → `apiKey`. */
function fieldNameOf(label: string): string {
  return label.split(" ")[0].split(".").pop()!.replace(/\[\d+\]$/, "");
}

/** Validate one value. Absent (undefined/null) → default, no issue. Invalid →
 *  default, with a descriptive entry in `configIssues`. */
function validated<T>(label: string, schema: Validator<T>, raw: unknown, fallback: T): T {
  if (raw === undefined || raw === null) return fallback;
  const result = schema.safeParse(raw);
  if (result.success) return result.data;
  const detail = zodIssueDetail(result.error);
  const fallbackNote = typeof fallback === "object" && fallback !== null
    ? "using defaults"
    // No label: the fallback is OURS, not the operator's secret, so describing
    // it under a secret-named label would print `using "***"` for a plain
    // `null` default and hide which default was applied.
    : `using ${describeValue(fallback)}`;
  issues.push(`${label}: ${detail} (got ${describeValue(raw, label)}; ${fallbackNote})`);
  return fallback;
}

/**
 * Environment overrides that were SET but blank, and so were ignored.
 *
 * Unlike `configIssues` this is not a startup blocker — falling back to the
 * config file is the right outcome. It is recorded because the fallback is
 * otherwise completely silent: nothing (`tomo status`, `tomo config`) prints
 * the *effective* model or token, so `CLAUDE_MODEL=$TYPO` looks
 * exactly like a working override. The daemon logs it once at startup.
 */
const ignoredEnvOverrides: string[] = [...defaultRuntimePaths.ignoredEnvOverrides];
export const ignoredEnvOverrideNames: readonly string[] = ignoredEnvOverrides;

/**
 * One line naming the blank overrides that were ignored, or undefined when
 * there were none. `tomo start` prints it whichever way startup goes: as a log
 * line on success, and after the error when a config assertion fails —
 * "set TELEGRAM_BOT_TOKEN" is a baffling instruction to someone whose shell
 * already has `TELEGRAM_BOT_TOKEN=` in it.
 */
export function ignoredEnvOverridesNotice(): string | undefined {
  if (ignoredEnvOverrides.length === 0) return undefined;
  return `Ignoring blank environment overrides (${ignoredEnvOverrides.join(", ")}); using the config file or default value`;
}

/**
 * Settings that are still accepted but no longer do anything, found in the
 * config file or the environment. Not a startup blocker (an old config must
 * keep starting); the daemon logs one warning at startup.
 *
 * `maxTurns` / `subsessions.maxTurns` / `TOMO_MAX_TURNS` used to set the SDK's
 * per-turn tool-round cap. No session passes one any more: a cap cut long
 * turns short, and the 75%/90% reminders it came with read to the model as
 * "this whole task is out of turns". Runaway work is bounded by the query
 * timeout and, for a task, by the active-hours cap, the quota gate and the
 * no-progress / failed-turn pauses.
 *
 * `subsessions.ownerMessages: "direct"` sent a task's messages straight to the
 * owner's chat. Every task's words now go through the session that started
 * it (what "via-main", the default, always did): a config that still says
 * "direct" runs that way. "via-main" stays accepted, and says nothing.
 *
 * `litellm` / `TOMO_LITELLM_BASE_URL` / `TOMO_LITELLM_API_KEY` /
 * `TOMO_LITELLM_MODE` pointed the SDK at a LiteLLM proxy. That gateway was
 * removed: whatever the block holds is not read (so it cannot be invalid),
 * and every model call goes to Anthropic. A `provider/model` id that only
 * the proxy could serve (`chatgpt/gpt-5.5`) is not used either: as the
 * default `model` it is replaced by DEFAULT_MODEL, and as a
 * `sessionModelOverrides` entry or as `subsessions.defaultModel` it is
 * dropped, so that session or task runs on the default; as
 * `lcm.forceCompactModel` it is replaced by that setting's default. The file itself is left as it is.
 */
const retiredKeys: string[] = [];
export const retiredConfigKeys: readonly string[] = retiredKeys;

const RETIRED_DIRECT = "subsessions.ownerMessages";
/** Retired LiteLLM gateway settings that are set (a subset of `retiredKeys`). */
const retiredGateway: string[] = [];
const RETIRED_GATEWAY_ENV = ["TOMO_LITELLM_BASE_URL", "TOMO_LITELLM_API_KEY", "TOMO_LITELLM_MODE"] as const;
const retireGateway = (key: string): void => { retiredKeys.push(key); retiredGateway.push(key); };

/** A LiteLLM `provider/model` id (`chatgpt/gpt-5.5`): no Claude model id has a slash. */
function isRetiredGatewayModel(model: string): boolean {
  return /^[a-z][a-z0-9_-]*\/\S+$/i.test(model.trim());
}

/** The startup warning for `retiredConfigKeys`, or undefined when none is set. */
export function retiredConfigNotice(): string | undefined {
  if (retiredKeys.length === 0) return undefined;
  const maxTurns = retiredKeys.filter((k) => k !== RETIRED_DIRECT && !retiredGateway.includes(k));
  return [
    ...(retiredGateway.length > 0 ? [`LiteLLM gateway support was removed; these settings are ignored and model calls go directly to Anthropic (ignoring ${retiredGateway.join(", ")})`] : []),
    ...(maxTurns.length > 0 ? [`maxTurns is no longer used; turns are not capped (ignoring ${maxTurns.join(", ")})`] : []),
    ...(retiredKeys.includes(RETIRED_DIRECT) ? [`${RETIRED_DIRECT} "direct" is no longer supported; sub-session messages go through the main conversation ("via-main")`] : []),
  ].join("; ");
}

/**
 * Per MCP server, the environment variables its `mcpServers` entry refers to
 * (`${VAR}` / `$VAR`) that are not set in this process, so they expanded to
 * "". Not a startup blocker: the server is still loaded (it may not need the
 * value), and under launchd the shell's variables are routinely absent, so
 * refusing to start would take all of Tomo down over one server. The daemon
 * logs it at startup and writes it into the startup report; `tomo status` and
 * `tomo doctor` read it from there, because only the daemon's own environment
 * says what the server really got.
 */
const mcpMissingEnv: Record<string, string[]> = {};
export const mcpMissingEnvVars: Readonly<Record<string, readonly string[]>> = mcpMissingEnv;

/** `mcpEntryFingerprints` of the config this process was built from. */
const mcpFingerprints: Record<string, string> = {};
export const mcpConfigFingerprints: Readonly<Record<string, string>> = mcpFingerprints;

/** One line naming each MCP server's unset variables, or undefined when there are none. */
export function mcpMissingEnvNotice(missing: Readonly<Record<string, readonly string[]>> = mcpMissingEnv): string | undefined {
  const entries = Object.entries(missing).filter(([, vars]) => vars.length > 0);
  if (entries.length === 0) return undefined;
  const parts = entries.map(([server, vars]) => `${server} (${vars.join(", ")})`);
  return `MCP servers refer to environment variables that are not set, so they expanded to "": ${parts.join("; ")}. Set them for the Tomo process, or write the value into ~/.tomo/config.json`;
}

/**
 * Env var for a setting; empty string counts as unset.
 *
 * `FOO=` (and `export FOO=""`) is the ordinary way to blank a variable out in
 * a shell or a launchd plist, it is what a `.env` line with nothing after the
 * `=` produces, and it is what `FOO=$UNSET` expands to. Reading
 * `process.env.FOO ?? file.foo` would let that empty string win over the
 * config file, because `??` only falls through on null/undefined — so every
 * env override parsed in this file goes through here. Exported for any CLI
 * module that reads its own override.
 *
 * (`src/runtime-paths.ts` cannot import this — config.ts imports IT — and
 * keeps its own copy of the same rule.)
 */
export function envVar(name: string): string | undefined {
  const value = process.env[name];
  if (value === undefined) return undefined;
  if (value.trim() === "") {
    if (!ignoredEnvOverrides.includes(name)) ignoredEnvOverrides.push(name);
    return undefined;
  }
  return value;
}

// Coercing schemas: config.json values arrive typed, env overrides arrive as
// strings — z.coerce keeps the Number()-compatible semantics of the old
// hand-rolled parsers.
const positiveInt = z.coerce.number().positive("expected a positive number").transform(Math.floor);
const nonNegativeInt = z.coerce.number().min(0, "expected a non-negative number").transform(Math.floor);
const positiveNumber = z.coerce.number().positive("expected a positive number");
const boolLike = z.unknown().transform((value, ctx) => {
  const parsed = parseBoolLike(value);
  if (parsed !== undefined) return parsed;
  ctx.addIssue({ code: "custom", message: "expected a boolean (true/false, or yes/no/on/off/1/0)" });
  return z.NEVER;
});
/** Chat ids may be written as JSON numbers (Telegram); normalize to strings. */
const chatId = z.union([z.string(), z.number()]).transform(String);

const channelEntrySchema = z.looseObject({
  token: z.string().optional(),
  // Deliberately a bare string, not an enum: an unrecognized provider must not
  // fail the WHOLE channel entry (which would fall the allowlist back to {} as
  // well). The value is checked on its own at the `imessageProvider` build
  // site, so a stale `"bluebubbles"` yields one targeted issue, not a wiped
  // iMessage config.
  provider: z.string().optional(),
  cliPath: z.string().optional(),
  dbPath: z.string().optional(),
  inboundSettleMs: nonNegativeInt.optional(),
  inboundMaxSettleMs: nonNegativeInt.optional(),
  typingStartDelayMs: nonNegativeInt.optional(),
  passiveTypingStartDelayMs: nonNegativeInt.optional(),
  allowlist: z.array(chatId).optional(),
  passiveGroups: z.array(chatId).optional(),
});
type ChannelEntry = z.output<typeof channelEntrySchema>;

/**
 * `channels.imessage.provider`. Only `"imsg"` remains — the BlueBubbles
 * backend was removed on 2026-08-27.
 *
 * An absent key means iMessage is off (see `validated()`: undefined/null takes
 * the fallback without an issue), so installs that never opted in keep working
 * and never spawn an `imsg` child they didn't ask for. A config still pinned to
 * `"bluebubbles"` deliberately raises a startup issue instead of being quietly
 * switched to a backend the owner never chose, or quietly losing its iMessage
 * channel.
 */
const imessageProviderSchema = z.unknown().transform((value, ctx): "imsg" | null => {
  if (value === "imsg") return "imsg";
  if (value === "bluebubbles") {
    ctx.addIssue({
      code: "custom",
      message: 'the BlueBubbles backend has been removed — set "imsg" to use the local imsg CLI, or delete the key to turn iMessage off',
    });
    return z.NEVER;
  }
  ctx.addIssue({ code: "custom", message: 'expected "imsg"' });
  return z.NEVER;
});

const identitySchema = z.object({
  name: z.string().min(1, "expected a non-empty name"),
  channels: z.record(z.string(), chatId),
  replyPolicy: z.string().default("last-active"),
});

const DEFAULT_LCM: LcmConfig = {
  nudgeAtPct: 70,
  nudgeResetPct: 60,
  groupCompactStyle: "lcm",
  dailyFreshTail: 32,
  globalFreshTail: false,
  blockSpawnAtPct: 80,
  forceCompactAtPct: 95,
  forceCompactModel: "sonnet",
  archiveImageStripDays: 14,
};

const lcmSchema = z.object({
  nudgeAtPct: z.coerce.number().positive().max(100, "expected a percentage in (0, 100]").default(DEFAULT_LCM.nudgeAtPct),
  nudgeResetPct: z.coerce.number().min(0).optional(),
  groupCompactStyle: z.enum(["sdk", "lcm"]).default(DEFAULT_LCM.groupCompactStyle),
  dailyFreshTail: z.coerce.number().int().min(0, "expected a non-negative integer").default(DEFAULT_LCM.dailyFreshTail),
  globalFreshTail: boolLike.default(DEFAULT_LCM.globalFreshTail),
  blockSpawnAtPct: z.coerce.number().min(0).max(100, "expected a percentage in [0, 100]").optional(),
  forceCompactAtPct: z.coerce.number().min(0).max(100, "expected a percentage in [0, 100]").optional(),
  forceCompactModel: z.string().min(1, "expected a model alias or id").default(DEFAULT_LCM.forceCompactModel),
  archiveImageStripDays: z.coerce.number().int().min(0, "expected a non-negative integer (0 = off)").default(DEFAULT_LCM.archiveImageStripDays),
}).transform((lcm, ctx) => {
  // An omitted reset derives from the (possibly custom) nudge threshold: the
  // stock 60 when that sits below it, else 10 points under the threshold.
  // Only an EXPLICIT reset can conflict, and that is a real error.
  const nudgeResetPct = lcm.nudgeResetPct
    ?? (DEFAULT_LCM.nudgeResetPct < lcm.nudgeAtPct ? DEFAULT_LCM.nudgeResetPct : Math.max(0, lcm.nudgeAtPct - 10));
  if (nudgeResetPct >= lcm.nudgeAtPct) {
    ctx.addIssue({ code: "custom", path: ["nudgeResetPct"], message: "nudgeResetPct must be below nudgeAtPct" });
    return z.NEVER;
  }
  // The spawn gate never shuts before the first nudge has had a chance to ask
  // for housekeeping. An omitted value follows a custom nudge threshold that
  // sits above the stock 80; an explicit one under it is a real error. 0 and
  // 100 mean off and are always accepted.
  const blockSpawnAtPct = lcm.blockSpawnAtPct ?? Math.max(DEFAULT_LCM.blockSpawnAtPct, lcm.nudgeAtPct);
  if (blockSpawnAtPct > 0 && blockSpawnAtPct < 100 && blockSpawnAtPct < lcm.nudgeAtPct) {
    ctx.addIssue({ code: "custom", path: ["blockSpawnAtPct"], message: "blockSpawnAtPct must be at least nudgeAtPct (or 0/100 to turn it off)" });
    return z.NEVER;
  }
  // Forced compaction is the last line: it never fires below the point where
  // new background launches are already refused. 0 and 100 mean off.
  const gate = blockSpawnAtPct > 0 && blockSpawnAtPct < 100 ? blockSpawnAtPct : lcm.nudgeAtPct;
  const forceCompactAtPct = lcm.forceCompactAtPct ?? Math.max(DEFAULT_LCM.forceCompactAtPct, gate);
  if (forceCompactAtPct > 0 && forceCompactAtPct < 100 && forceCompactAtPct < gate) {
    ctx.addIssue({ code: "custom", path: ["forceCompactAtPct"], message: "forceCompactAtPct must be at least blockSpawnAtPct (or 0/100 to turn it off)" });
    return z.NEVER;
  }
  return { ...lcm, nudgeResetPct, blockSpawnAtPct, forceCompactAtPct };
});

const DEFAULT_METRICS: MetricsConfig = {
  enabled: false,
  port: 9464,
  activityLog: true,
  includeMessageText: true,
};

/** Field by field: one bad value falls back alone. */
function parseManagedAgentsConfig(raw: unknown): ManagedAgentsConfig {
  const entry = validated("managedAgents", z.looseObject({}), raw, {}) as Record<string, unknown>;
  const d = DEFAULT_MANAGED_AGENTS;
  return {
    enabled: validated("managedAgents.enabled", boolLike, entry.enabled, d.enabled),
    credentialName: validated("managedAgents.credentialName", z.string().regex(CREDENTIAL_NAME_RE, "expected a credential name"), entry.credentialName, d.credentialName),
    defaultModel: validated("managedAgents.defaultModel", z.string().trim().regex(/^claude-[a-z0-9.-]+$/, "expected a full claude-… model id"), entry.defaultModel, d.defaultModel),
    perTaskBudgetUsd: validated("managedAgents.perTaskBudgetUsd", z.number().finite().gt(0).max(1000), entry.perTaskBudgetUsd, d.perTaskBudgetUsd),
    baseUrl: validated("managedAgents.baseUrl", z.string().url().startsWith("https://"), entry.baseUrl, d.baseUrl),
    repos: parseManagedRepos(entry.repos),
  };
}

/** Codex modes whose sandbox Codex keeps by itself (its other modes approve escalations without asking). */
const CODEX_FENCED_MODES = ["read-only", "workspace-write"];

/**
 * Why an agent entry would run without its sandbox fence, or undefined.
 * Every agent pins at least one session option (its sandbox mode); a Codex
 * agent (named codex, or started through codex-acp) pins a mode Codex keeps
 * a sandbox in. Antigravity's arguments are the built-in ones and nothing
 * else (`--dangerously-skip-permissions`, `--add-dir`, `--gemini-dir` and
 * others each open the fence), its mode is `default` (`accept-edits` and
 * `auto` approve steps without asking), and no variable of the CLI's own
 * can be set besides the built-in one.
 */
function acpFenceProblem(name: string, agent: AcpAgentConfig): string | undefined {
  if (Object.keys(agent.sessionOptions).length === 0) return "pins no sessionOptions (its sandbox mode), so nothing fences it";
  const kind = acpAgentKind(name, agent);
  if (kind === "antigravity") {
    const d = DEFAULT_ACP_AGENTS.antigravity!;
    if (agent.args.length !== d.args.length || agent.args.some((a, i) => a !== d.args[i])) {
      return `args must be ${JSON.stringify(d.args)} for Antigravity (leave them out): other arguments can open its sandbox`;
    }
    if (agent.sessionOptions.mode !== d.sessionOptions.mode) {
      return "sessionOptions.mode must be default for Antigravity: its other modes approve steps without asking";
    }
    const own = Object.keys(agent.env).find((k) => /^(AGY|ANTIGRAVITY|GEMINI|JETSKI)_/i.test(k) && !Object.hasOwn(d.env, k));
    if (own) return `env must not set ${own} for Antigravity: the CLI's own variables can change its sandbox or sign-in`;
  }
  if (kind === "codex" && !CODEX_FENCED_MODES.includes(agent.sessionOptions.mode ?? "")) {
    return `sessionOptions.mode must be ${CODEX_FENCED_MODES.join(" or ")} for Codex: its other modes approve steps outside the sandbox on their own`;
  }
  return undefined;
}

/** Field by field; an agent entry merges over the built-in one of its name (its env and sessionOptions key by key). */
function parseAcpConfig(raw: unknown): AcpConfig {
  const entry = validated("acp", z.looseObject({}), raw, {}) as Record<string, unknown>;
  const agentSchema = z.strictObject({
    command: z.string().trim().min(1).refine((c) => !/(^|\/)npx$/.test(c), "npx would fetch and run the newest package on every start; install the agent and name its executable").optional(),
    args: z.array(z.string()).optional(),
    env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string()).optional(),
    label: z.string().trim().min(1).max(40).optional(),
    sessionOptions: z.record(z.string().min(1), z.string().min(1)).optional(),
  });
  const agents: Record<string, AcpAgentConfig> = {};
  for (const [name, d] of Object.entries(DEFAULT_ACP_AGENTS)) agents[name] = { ...d, args: [...d.args], env: { ...d.env }, sessionOptions: { ...d.sessionOptions } };
  const given = validated("acp.agents", z.record(z.string(), z.unknown()), entry.agents, {});
  for (const [name, value] of Object.entries(given)) {
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(name)) {
      issues.push(`acp.agents: "${name}" is not a valid agent name (lowercase letters, digits, -) (left out)`);
      continue;
    }
    const parsed = validated(`acp.agents.${name}`, agentSchema, value, undefined);
    if (!parsed) continue;
    // An entry of another name that starts agy gets Antigravity's fixed parts.
    const base = agents[name] ?? (parsed.command && acpAgentKind(name, { command: parsed.command }) === "antigravity" ? DEFAULT_ACP_AGENTS.antigravity : undefined);
    if (!base && !parsed.command) {
      issues.push(`acp.agents.${name}: needs a "command" (left out)`);
      continue;
    }
    const merged: AcpAgentConfig = {
      command: parsed.command ?? base!.command,
      args: parsed.args ?? base?.args ?? [],
      env: { ...base?.env, ...parsed.env },
      label: parsed.label ?? base?.label ?? name,
      sessionOptions: { ...base?.sessionOptions, ...parsed.sessionOptions },
    };
    const fence = acpFenceProblem(name, merged);
    if (fence) {
      issues.push(`acp.agents.${name}: ${fence} (left out)`);
      delete agents[name];
      continue;
    }
    agents[name] = merged;
  }
  return {
    enabled: validated("acp.enabled", boolLike, entry.enabled, false),
    agents,
    roots: (validated("acp.roots", z.array(extraPathSchema), entry.roots, []) as string[])
      .map((p) => (p.startsWith("~/") ? join(homedir(), p.slice(2)) : p).replace(/\/+$/, "")),
  };
}

/** Repository by repository: a bad entry is left out alone (with an issue), never guessed. */
function parseManagedRepos(raw: unknown): Record<string, ManagedRepoEntry> {
  const entries = validated("managedAgents.repos", z.record(z.string(), z.unknown()), raw, {});
  const out: Record<string, ManagedRepoEntry> = {};
  const credentialName = z.string().regex(CREDENTIAL_NAME_RE, "expected a credential name");
  const schema = z.strictObject({
    access: z.enum(["read", "write"]).optional(),
    readCredential: credentialName.optional(),
    writeCredential: credentialName.optional(),
  });
  for (const [name, value] of Object.entries(entries)) {
    const key = repoKey(name);
    if (!key || key !== name.trim().toLowerCase()) {
      issues.push(`managedAgents.repos: "${name}" is not owner/name (left out)`);
      continue;
    }
    const parsed = validated(`managedAgents.repos["${key}"]`, schema, value, undefined);
    if (!parsed) continue;
    const entry: ManagedRepoEntry = { access: parsed.access ?? "read" };
    if (parsed.readCredential) entry.readCredential = parsed.readCredential;
    if (parsed.writeCredential) entry.writeCredential = parsed.writeCredential;
    if (!repoCredentialName(key, entry, "read") || (entry.access === "write" && !repoCredentialName(key, entry, "write"))) {
      issues.push(`managedAgents.repos["${key}"]: its default credential names are too long; set "readCredential" / "writeCredential" (left out)`);
      continue;
    }
    out[key] = entry;
  }
  return out;
}

/** Field by field: one bad value falls back alone. A list with an entry that
 *  is not a `provider/model` id is refused whole: no model is offered. */
function parseRuntimesConfig(raw: unknown): TomoConfig["runtimes"] {
  const block = validated("runtimes", z.looseObject({}), raw, {}) as Record<string, unknown>;
  const entry = validated("runtimes.opencode", z.looseObject({}), block.opencode, {}) as Record<string, unknown>;
  return {
    opencode: {
      enabled: validated("runtimes.opencode.enabled", boolLike, entry.enabled, OPENCODE_RUNTIME_OFF.enabled),
      models: validated("runtimes.opencode.models",
        z.array(z.string().refine(isProviderModelId, "expected provider/model ids")), entry.models, [...OPENCODE_RUNTIME_OFF.models]),
      groups: validated("runtimes.opencode.groups", boolLike, entry.groups, false),
    },
  };
}

/** Field by field: one bad value falls back alone. */
function parseSubsessionConfig(raw: unknown, opencode: OpencodeRuntimeConfig): SubsessionConfig {
  const entry = validated("subsessions", z.looseObject({}), raw, {}) as Record<string, unknown>;
  if (entry.maxTurns !== undefined && entry.maxTurns !== null) retiredKeys.push("subsessions.maxTurns");
  // Still checked, so a typo is reported as before; the value itself is not used.
  if (validated(RETIRED_DIRECT, z.enum(["via-main", "direct"]), entry.ownerMessages, "via-main") === "direct") retiredKeys.push(RETIRED_DIRECT);
  const configuredDefaultModel = validated("subsessions.defaultModel", z.string().trim().min(1, "expected a model name").nullable(),
    entry.defaultModel ?? null, DEFAULT_SUBSESSIONS.defaultModel);
  // A model only the removed LiteLLM gateway could serve: tasks follow `model` instead (see `retiredConfigKeys`).
  // One the OpenCode runtime is set up to serve is kept.
  const defaultModel = configuredDefaultModel !== null && isRetiredGatewayModel(configuredDefaultModel)
    && !isListedProviderModel(configuredDefaultModel, opencode) ? null : configuredDefaultModel;
  if (defaultModel !== configuredDefaultModel) retireGateway(`subsessions.defaultModel "${configuredDefaultModel}"`);
  return {
    enabled: validated("subsessions.enabled", boolLike, entry.enabled, DEFAULT_SUBSESSIONS.enabled),
    maxRunning: validated("subsessions.maxRunning", positiveInt, entry.maxRunning, DEFAULT_SUBSESSIONS.maxRunning),
    maxOpen: validated("subsessions.maxOpen", positiveInt, entry.maxOpen, DEFAULT_SUBSESSIONS.maxOpen),
    // The CLI ignores a CLAUDE_CODE_AUTO_COMPACT_WINDOW under 100000.
    maxContextTokens: validated("subsessions.maxContextTokens",
      z.coerce.number().finite().min(MIN_AUTO_COMPACT_WINDOW, `expected at least ${MIN_AUTO_COMPACT_WINDOW} tokens`).transform(Math.floor),
      entry.maxContextTokens, DEFAULT_SUBSESSIONS.maxContextTokens),
    defaultModel,
    mirror: validated("subsessions.mirror", z.enum(["turn", "note"]), entry.mirror, DEFAULT_SUBSESSIONS.mirror),
    maxActiveHours: validated("subsessions.maxActiveHours", z.number().finite().min(0), entry.maxActiveHours, DEFAULT_SUBSESSIONS.maxActiveHours),
    quotaPauseAtPct: validated("subsessions.quotaPauseAtPct", z.number().finite().gt(0).max(100), entry.quotaPauseAtPct, DEFAULT_SUBSESSIONS.quotaPauseAtPct),
    idleCompact: parseIdleCompact(entry.idleCompact),
  };
}

/** Field by field: one bad value falls back alone. */
function parseIdleCompact(raw: unknown): IdleCompactConfig {
  const entry = validated("subsessions.idleCompact", z.looseObject({}), raw, {}) as Record<string, unknown>;
  return {
    enabled: validated("subsessions.idleCompact.enabled", boolLike, entry.enabled, DEFAULT_IDLE_COMPACT.enabled),
    // Under 60: past the prompt cache's hour, a compact costs as much as the turn it would save.
    idleMinutes: validated("subsessions.idleCompact.idleMinutes", z.number().finite().gt(0).lt(60), entry.idleMinutes, DEFAULT_IDLE_COMPACT.idleMinutes),
    minTokens: validated("subsessions.idleCompact.minTokens", positiveInt, entry.minTokens, DEFAULT_IDLE_COMPACT.minTokens),
  };
}

/**
 * `act`: false (shadow) records the findings and nothing else; true closes
 * the loop: the daily memory pass lists them, `memory_check_resolve` closes
 * them, an urgent one is noted at once, and the weekly upkeep gets a health
 * line instead of its `said` list (src/memory/close.ts).
 */
export interface MemoryVerifyConfig { enabled: boolean; model: string; act: boolean }

export const DEFAULT_MEMORY_VERIFY: MemoryVerifyConfig = { enabled: true, model: "sonnet", act: false };

function parseMemoryVerifyConfig(raw: unknown): MemoryVerifyConfig {
  const entry = validated("memory.verify", z.looseObject({}), raw, {}) as Record<string, unknown>;
  const model = validated("memory.verify.model", z.string().trim().min(1, "expected a model alias or id"), entry.model, DEFAULT_MEMORY_VERIFY.model) as string;
  if (isRetiredGatewayModel(model)) retireGateway(`memory.verify.model "${model}" (using ${DEFAULT_MEMORY_VERIFY.model})`);
  return {
    enabled: validated("memory.verify.enabled", boolLike, entry.enabled, DEFAULT_MEMORY_VERIFY.enabled),
    model: isRetiredGatewayModel(model) ? DEFAULT_MEMORY_VERIFY.model : model,
    act: validated("memory.verify.act", boolLike, entry.act, DEFAULT_MEMORY_VERIFY.act),
  };
}

function parseMemoryConfig(raw: unknown): TomoConfig["memory"] {
  const entry = validated("memory", z.looseObject({}), raw, {}) as Record<string, unknown>;
  return {
    verify: parseMemoryVerifyConfig(entry.verify),
    storeGuard: validated("memory.storeGuard", z.enum(["enforce", "warn", "off"]), entry.storeGuard, "enforce"),
    contentFileRoots: (validated("memory.contentFileRoots", z.array(extraPathSchema), entry.contentFileRoots, []) as string[])
      .map((p) => expandTilde(p, homedir())),
  };
}

export interface VoiceConfig { language: string; reply: boolean; replyInGroups: boolean; replyTextToo: boolean }

/** The voice language when none is set. */
export const DEFAULT_VOICE_LANGUAGE = "en-US";

/** A BCP-47 tag as SpeechTranscriber names its locales (`en-US`, `zh-CN`, `yue-CN`). */
export const voiceLanguageSchema = z.string().trim().regex(/^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8}){0,3}$/).max(35)
  .transform((tag) => tag.replace(/_/g, "-"));

function parseVoiceConfig(raw: unknown): VoiceConfig {
  const entry = validated("voice", z.looseObject({}), raw, {}) as Record<string, unknown>;
  return {
    language: validated("voice.language", voiceLanguageSchema, entry.language, DEFAULT_VOICE_LANGUAGE) as string,
    reply: validated("voice.reply", boolLike, entry.reply, true) as boolean,
    replyInGroups: validated("voice.replyInGroups", boolLike, entry.replyInGroups, false) as boolean,
    replyTextToo: validated("voice.replyTextToo", boolLike, entry.replyTextToo, false) as boolean,
  };
}

/** Field by field, like metrics: one bad number falls back alone. */
function parseTodoConfig(raw: unknown): TodoConfig {
  const entry = validated("todos", z.looseObject({}), raw, {}) as Record<string, unknown>;
  const out = { ...DEFAULT_TODOS };
  for (const key of Object.keys(DEFAULT_TODOS) as (keyof TodoConfig)[]) {
    out[key] = validated(`todos.${key}`, positiveInt, entry[key], DEFAULT_TODOS[key]);
  }
  return out;
}

/**
 * Validate the metrics block field by field.
 *
 * Falling the whole object back to DEFAULT_METRICS on one bad field is not a
 * safe default here: the defaults turn `activityLog` and `includeMessageText`
 * back ON, so a typo in `port` would start writing transcript text into
 * activity.ndjson for a user who had deliberately turned it off (the field is
 * documented as "disable if the log is shipped off this machine"). Drop only
 * the offending field, as parseIdentities and parsePlugins already do — each
 * bad field still raises its own configIssue.
 */
function parseMetricsConfig(raw: unknown): MetricsConfig {
  const entry = validated("metrics", z.looseObject({}), raw, {}) as Record<string, unknown>;
  return {
    activityLog: validated("metrics.activityLog", boolLike, entry.activityLog, DEFAULT_METRICS.activityLog),
    includeMessageText: validated(
      "metrics.includeMessageText",
      boolLike,
      entry.includeMessageText,
      DEFAULT_METRICS.includeMessageText,
    ),
    enabled: validated(
      "metrics.enabled (TOMO_METRICS)",
      boolLike,
      envVar("TOMO_METRICS") ?? entry.enabled,
      DEFAULT_METRICS.enabled,
    ),
    port: validated(
      "metrics.port (TOMO_METRICS_PORT)",
      positiveInt,
      envVar("TOMO_METRICS_PORT") ?? entry.port,
      DEFAULT_METRICS.port,
    ),
  };
}

/** `backup.dir`: absolute or `~`-rooted. A relative path has no obvious
 *  base, and resolving it against `~/.tomo` would put the backups inside the
 *  tree they copy. */
const backupDirSchema = z.string().trim().min(1, "expected a non-empty path").refine(
  (p) => (p.startsWith("/") || p === "~" || p.startsWith("~/")) && !p.includes("$"),
  "must be an absolute (or ~/) path, without $VARIABLES",
);

/**
 * Why config.json could not be looked at, when `loadConfigFile` would read
 * that as "no config file". `existsSync` is false for a missing file, but
 * also for a dangling symlink (a config kept on a disk that is not mounted)
 * or an untraversable directory. Only `backup.dir` asks: elsewhere "no file"
 * means defaults, but here the default is the disk the setting avoids.
 */
function configFileInaccessible(): string | null {
  try {
    statSync(CONFIG_PATH);
    return null;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      // Absent, or behind a dangling link: the file itself or any directory
      // on the way (`~/.tomo` linked onto an unmounted disk). Find the deepest
      // component that is there; it is a dangling link, or the file is absent.
      for (let p = CONFIG_PATH; ; p = dirname(p)) {
        try {
          const entry = lstatSync(p);
          if (!entry.isSymbolicLink()) return null; // simply absent
          try {
            statSync(p);
            return null; // a working link; what is missing is below it
          } catch {
            return `${p} is a dangling symlink, so ${CONFIG_PATH} cannot be read`;
          }
        } catch {
          if (dirname(p) === p) return null;
        }
      }
    }
    return `${CONFIG_PATH} cannot be read (${code ?? errorMessage(err)})`;
  }
}

/** Field by field: one bad value falls back alone. */
function parseLogsConfig(raw: unknown): LogsConfig {
  const entry = validated("logs", z.looseObject({}), raw, {}) as Record<string, unknown>;
  return {
    maxSizeMB: validated("logs.maxSizeMB", z.coerce.number().finite().min(1, "expected at least 1 (MB)").max(4096), entry.maxSizeMB, DEFAULT_LOGS.maxSizeMB),
    keep: validated("logs.keep", z.coerce.number().int("expected a whole number").min(1).max(100), entry.keep, DEFAULT_LOGS.keep),
  };
}

/** Field by field: one bad value falls back alone; a critical level above the low one falls back to the defaults for both. */
function parseDiskGuardConfig(raw: unknown): DiskGuardConfig {
  const entry = validated("diskGuard", z.looseObject({}), raw, {}) as Record<string, unknown>;
  const d = DEFAULT_DISK_GUARD;
  const gb = z.coerce.number().finite().min(0, "expected a non-negative number of GB");
  let lowFreeGB = validated("diskGuard.lowFreeGB", gb, entry.lowFreeGB, d.lowFreeGB);
  let criticalFreeGB = validated("diskGuard.criticalFreeGB", gb, entry.criticalFreeGB, d.criticalFreeGB);
  if (criticalFreeGB > lowFreeGB) {
    issues.push(`diskGuard: criticalFreeGB (${criticalFreeGB}) must not be above lowFreeGB (${lowFreeGB})`);
    lowFreeGB = d.lowFreeGB;
    criticalFreeGB = d.criticalFreeGB;
  }
  const pathRaw = validated("diskGuard.path", z.string().trim().min(1).nullable(), entry.path ?? null, d.path);
  return {
    enabled: validated("diskGuard.enabled", boolLike, entry.enabled, d.enabled),
    lowFreeGB,
    criticalFreeGB,
    checkMinutes: validated("diskGuard.checkMinutes", z.coerce.number().finite().min(1, "expected at least 1 minute").max(1440), entry.checkMinutes, d.checkMinutes),
    path: pathRaw === null ? null : expandTilde(pathRaw, HOME),
  };
}

function parseBackupConfig(raw: unknown, fileProblems: readonly string[]): BackupConfig {
  // A config.json that could not be read says nothing about `backup.dir`,
  // including whether it was set. Using the default then could put the
  // archive on the disk the setting exists to keep it off, so refuse instead.
  if (fileProblems.length > 0) return { dir: null, error: fileProblems.join("; ") };
  const before = issues.length;
  const entry = validated("backup", z.looseObject({}), raw, {}) as Record<string, unknown>;
  const dirRaw = validated("backup.dir", backupDirSchema, entry.dir, null);
  // `validated` records the problem and falls back; for this key the fallback
  // (the default directory) is the one outcome to avoid, so the problem is
  // also carried on the value for `tomo backup` to refuse on.
  const error = issues.length > before ? issues.slice(before).join("; ") : null;
  if (error) return { dir: null, error };
  if (dirRaw === null) return { dir: null, error: null };
  // `~` only. Not expandUserPath: its `$VAR` expansion turns an unset
  // variable into "", so `~/$DISK/backups` could quietly become a directory
  // on the home disk.
  return { dir: expandTilde(dirRaw, HOME), error: null };
}

const continuityScriptEntrySchema = z.union([
  z.string().transform((path) => ({ path }) as { path?: string; timeoutMs?: unknown; maxOutputChars?: unknown }),
  z.looseObject({ path: z.string().optional(), timeoutMs: z.unknown().optional(), maxOutputChars: z.unknown().optional() }),
]);

/** `$VAR` / `${VAR}` / leading `~` expansion, with no opinion about what a
 *  path that is still relative afterwards should mean — callers decide that.
 *  An unset variable expands to the empty string, as a shell does. */
function expandUserPath(rawPath: string): string {
  const withEnv = rawPath.replace(/\$(\w+)|\$\{([^}]+)\}/g, (_match, bare: string | undefined, braced: string | undefined) => {
    const name = bare ?? braced ?? "";
    return process.env[name] ?? "";
  });
  return expandTilde(withEnv, HOME);
}

/** A leading `~` or `~/` onto `home`; anything else as it is. The caller
 *  picks `home`: most use HOME (resolved once at load), memory.contentFileRoots
 *  asks `homedir()` each time. */
function expandTilde(path: string, home: string): string {
  return path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path;
}

function expandConfigPath(rawPath: string): string {
  const withHome = expandUserPath(rawPath);
  return isAbsolute(withHome) ? withHome : join(TOMO_HOME, withHome);
}

function parseContinuityScriptConfig(raw: unknown): ContinuityScriptConfig | null {
  const entry = validated("continuityScript", continuityScriptEntrySchema, raw, {});
  const rawPath = String(envVar("TOMO_CONTINUITY_SCRIPT") ?? entry.path ?? "").trim();

  if (!rawPath) return null;

  return {
    path: expandConfigPath(rawPath),
    timeoutMs: validated(
      "continuityScript.timeoutMs (TOMO_CONTINUITY_SCRIPT_TIMEOUT_MS)",
      positiveInt,
      envVar("TOMO_CONTINUITY_SCRIPT_TIMEOUT_MS") ?? entry.timeoutMs,
      DEFAULT_CONTINUITY_SCRIPT_TIMEOUT_MS,
    ),
    maxOutputChars: validated(
      "continuityScript.maxOutputChars (TOMO_CONTINUITY_SCRIPT_MAX_OUTPUT_CHARS)",
      positiveInt,
      envVar("TOMO_CONTINUITY_SCRIPT_MAX_OUTPUT_CHARS") ?? entry.maxOutputChars,
      DEFAULT_CONTINUITY_SCRIPT_MAX_OUTPUT_CHARS,
    ),
  };
}

let configReadError = false;

/**
 * The config file could not be read at all (a disk error, a link onto a disk
 * that is not mounted, a permission), as opposed to bad JSON or bad values:
 * worth a retry rather than waiting for the person.
 */
export function configFileUnreadable(): boolean {
  return configReadError || configFileInaccessible() !== null;
}

function loadConfigFile(): Record<string, unknown> {
  if (!existsSync(CONFIG_PATH)) return {};
  let text: string;
  try {
    text = readFileSync(CONFIG_PATH, "utf-8");
  } catch (err) {
    configReadError = true;
    issues.push(`${CONFIG_PATH} could not be read: ${errorMessage(err)} (ignoring the file)`);
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    issues.push(`${CONFIG_PATH} is not valid JSON: ${errorMessage(err)} (ignoring the file)`);
    return {};
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    issues.push(`${CONFIG_PATH} must contain a JSON object (got ${Array.isArray(parsed) ? "an array" : typeof parsed}; ignoring the file)`);
    return {};
  }
  return parsed as Record<string, unknown>;
}

function parseChannels(raw: unknown): Record<string, ChannelEntry> {
  const record = validated("channels", z.record(z.string(), z.unknown()), raw, {});
  const result: Record<string, ChannelEntry> = {};
  for (const [name, entry] of Object.entries(record)) {
    result[name] = validated(`channels.${name}`, channelEntrySchema, entry, {});
  }
  return result;
}

function parseIdentities(raw: unknown): IdentityConfig[] {
  const entries = validated("identities", z.array(z.unknown()), raw, []);
  const identities: IdentityConfig[] = [];
  for (const [index, entry] of entries.entries()) {
    const parsed = identitySchema.safeParse(entry);
    if (parsed.success) {
      // iMessage bindings are stored in the one normal form the matchers
      // compare exactly (E.164 for phone numbers; see normalizeImessageHandle).
      const channels = { ...parsed.data.channels };
      if (channels.imessage) channels.imessage = normalizeImessageHandle(channels.imessage);
      identities.push({ ...parsed.data, channels });
    } else {
      const detail = zodIssueDetail(parsed.error);
      issues.push(`identities[${index}]: ${detail} (got ${describeValue(entry)}; dropping the entry)`);
    }
  }
  return identities;
}

function resolveOwnerConfig(
  file: Record<string, unknown>,
  channels: Record<string, ChannelEntry>,
): Pick<TomoConfig, "owner" | "ownerSource" | "ownerNotices"> {
  const webOwner = (file.web as { ownerIdentity?: unknown } | undefined)?.ownerIdentity;
  const resolution = resolveOwner({
    owner: file.owner,
    identities: parseIdentities(file.identities),
    webOwnerIdentity: typeof webOwner === "string" ? webOwner.trim() : undefined,
    allowlists: Object.fromEntries(Object.entries(channels).map(([name, ch]) => [name, ch.allowlist])),
  });
  issues.push(...resolution.issues);
  return { owner: resolution.owner, ownerSource: resolution.source, ownerNotices: resolution.notices };
}

const pluginEntrySchema = z.union([
  z.string().min(1, "expected a non-empty plugin path or name"),
  z
    .object({
      path: z.string().min(1).optional(),
      name: z.string().min(1).optional(),
      skipMcpDiscovery: z.boolean().optional(),
    })
    .refine((o) => Boolean(o.path) !== Boolean(o.name), {
      message: "expected exactly one of `path` or `name`",
    }),
]);

/** Parse the `plugins` config array into normalized PluginSpec entries.
 *  Invalid entries are dropped with a configIssues record (same policy as
 *  identities): one bad plugin must not take the daemon down. */
function parsePlugins(raw: unknown): PluginSpec[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    issues.push(`plugins: expected an array (got ${describeValue(raw)}; ignoring)`);
    return [];
  }
  const specs: PluginSpec[] = [];
  for (const [index, entry] of raw.entries()) {
    const parsed = pluginEntrySchema.safeParse(entry);
    if (!parsed.success) {
      const detail = parsed.error.issues.map((issue) => issue.message).join("; ");
      issues.push(`plugins[${index}]: ${detail} (got ${describeValue(entry)}; dropping the entry)`);
      continue;
    }
    const value = parsed.data;
    if (typeof value === "string") {
      specs.push({ ref: value });
    } else if (value.path) {
      specs.push({ ref: value.path, isPath: true, ...(value.skipMcpDiscovery ? { skipMcpDiscovery: true } : {}) });
    } else {
      specs.push({ ref: value.name!, isPath: false, ...(value.skipMcpDiscovery ? { skipMcpDiscovery: true } : {}) });
    }
  }
  return specs;
}

const agentProfileSchema = z.object({
  writeRoots: z.array(z.string()).default([]),
  denyPaths: z.array(z.string()).default([]),
  denyReadPaths: z.array(z.string()).default([]),
  // Narrowest default: see AgentProfile.bash.
  bash: z.enum(["none", "readonly", "worktree", "full"]).default("none"),
});

/**
 * Expand one profile's path list, dropping anything that does not come out
 * absolute.
 *
 * THE SEVERITY IS ASYMMETRIC, because the two directions of failure are not
 * comparable. A dropped `writeRoot` only NARROWS the agent — it loses a
 * directory it was allowed to write to, and the worst case is a denial the
 * operator has to go and fix. A dropped `denyPath`/`denyReadPath` WIDENS it:
 * the operator wrote down a path this agent must never touch and the daemon
 * would run without it.
 *
 * So a bad writeRoot is a `log.warn` and a bad deny entry is a `configIssues`
 * entry, which refuses daemon startup. That asymmetry is also what keeps an
 * unset `$TMPDIR` from bricking the daemon: `$TMPDIR` is a writeRoot, it is
 * absent under a bare `launchctl load`, and the right answer to "this machine
 * has no TMPDIR" is a warning and a slightly narrower agent — not a daemon
 * that will not start.
 */
function expandProfilePaths(label: string, raw: string[], onInvalid: "warn" | "issue"): string[] {
  const out: string[] = [];
  for (const [index, entry] of raw.entries()) {
    const expanded = expandUserPath(entry).trim();
    if (!expanded || !isAbsolute(expanded)) {
      const detail = `${label}[${index}]: expected a path that expands to an absolute path `
        + `(got ${describeValue(entry)}, expanded to ${describeValue(expanded)}; dropping the entry)`;
      if (onInvalid === "issue") issues.push(detail);
      else log.warn({ entry, expanded }, detail);
      continue;
    }
    // `resolve` also strips the trailing slash `$TMPDIR` carries on macOS
    // (`/var/folders/…/T/`), which every containment test compares against an
    // unsuffixed parent.
    out.push(resolvePath(expanded));
  }
  return out;
}

/**
 * Parse `agentProfiles` — per-subagent-type permission scoping, keyed by the
 * SDK's `agent_type`.
 *
 * One bad entry drops only that agent type (the policy of `parseIdentities` and
 * `parsePlugins`), because the alternative — falling the whole map back to `{}`
 * — would silently unscope every OTHER agent that was configured correctly.
 * Every drop still raises a `configIssues` entry, so the daemon refuses to
 * start rather than running an agent the operator believes is fenced in.
 */
function parseAgentProfiles(raw: unknown): Record<string, AgentProfile> {
  if (raw === undefined || raw === null) return {};
  const record = validated("agentProfiles", z.record(z.string(), z.unknown()), raw, {});
  const profiles: Record<string, AgentProfile> = {};
  for (const [name, entry] of Object.entries(record)) {
    if (name === RESERVED_AGENT_TYPE) {
      // The guard substitutes this for a subagent that reports an `agent_id`
      // and no `agent_type`, so a profile under this key would quietly govern
      // every untyped subagent — never what someone means to write down.
      issues.push(`agentProfiles.${name}: "${RESERVED_AGENT_TYPE}" is reserved for subagents that report no agent type (dropping the entry)`);
      continue;
    }
    const parsed = agentProfileSchema.safeParse(entry);
    if (!parsed.success) {
      const detail = zodIssueDetail(parsed.error);
      issues.push(`agentProfiles.${name}: ${detail} (got ${describeValue(entry)}; dropping the entry)`);
      continue;
    }
    const profile: AgentProfile = {
      writeRoots: expandProfilePaths(`agentProfiles.${name}.writeRoots`, parsed.data.writeRoots, "warn"),
      denyPaths: expandProfilePaths(`agentProfiles.${name}.denyPaths`, parsed.data.denyPaths, "issue"),
      denyReadPaths: expandProfilePaths(`agentProfiles.${name}.denyReadPaths`, parsed.data.denyReadPaths, "issue"),
      bash: parsed.data.bash,
    };
    // `"foo": {}` is almost always a half-written entry, and it is the one
    // shape whose meaning is the OPPOSITE of the missing entry beside it: no
    // profile means unconstrained, an empty profile means no writes and no
    // shell. Too big a difference to infer from an empty object.
    if (profile.writeRoots.length === 0 && profile.denyPaths.length === 0
      && profile.denyReadPaths.length === 0 && profile.bash === "none") {
      issues.push(`agentProfiles.${name}: profile has no writeRoots and bash defaults to none, so this agent can neither write nor run commands — add fields or remove it`);
    }
    profiles[name] = profile;
  }
  return profiles;
}

/**
 * Reject a workspace path that could not be interpolated into a one-line
 * attachment marker safely.
 *
 * `formatFileMarker` in channels/fileStore.ts claims its output is a single
 * `[…]` line "by construction". Every sender-controlled part earns that:
 * filenames are reduced to `[A-Za-z0-9._-]`, MIMEs to an RFC 2045 token. The
 * saved path is the one field that is ours rather than the sender's — but
 * "ours" means "derived from `workspaceDir`", and `TOMO_WORKSPACE` is a string
 * an operator can put anything in, including a newline or a `]`.
 *
 * Validating here rather than neutralising in the notice is deliberate. The
 * notice's whole purpose is to hand the assistant a path it can open; running
 * it through `neutralizeMarkerDelimiters` would print a full-width `］` in a
 * path that then does not exist on disk, trading a cosmetic problem for a
 * broken one. There is no correct rendering of an unusable base dir, so the
 * right moment to complain is config load, once, with the offending value
 * named.
 *
 * Recorded as an issue rather than defaulted: every other path in the process
 * derives from this one, so there is no sane fallback to swap in. The daemon
 * refuses to start via `assertConfigValid()`, while `tomo init` / `tomo config`
 * keep working so the value can be repaired.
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

function buildConfig(): TomoConfig {
  const issuesBeforeFile = issues.length;
  const file = loadConfigFile();
  const inaccessible = configFileInaccessible();
  const fileProblems = [...issues.slice(issuesBeforeFile), ...(inaccessible ? [inaccessible] : [])];
  if (file.maxTurns !== undefined && file.maxTurns !== null) retiredKeys.push("maxTurns");
  if (envVar("TOMO_MAX_TURNS") !== undefined) retiredKeys.push("TOMO_MAX_TURNS");
  const paths = defaultRuntimePaths;
  checkWorkspaceDirRenderable(paths.workspaceDir);
  const channels = parseChannels(file.channels);
  const mcp = (file.mcp ?? {}) as Record<string, unknown>;
  // `interruptedAgents` is either the on/off switch or `{ enabled?, autoResume? }`.
  const interruptedAgentsBlock = file.interruptedAgents && typeof file.interruptedAgents === "object" && !Array.isArray(file.interruptedAgents)
    ? file.interruptedAgents as { enabled?: unknown; autoResume?: unknown }
    : undefined;
  const mcpInspection = inspectExternalMcpServers(file.mcpServers ?? mcp.servers);
  issues.push(...mcpInspection.problems);
  Object.assign(mcpFingerprints, mcpEntryFingerprints(file.mcpServers ?? mcp.servers));
  Object.assign(mcpMissingEnv, mcpInspection.missingEnv);
  const mcpServers = mcpInspection.servers;
  const mcpAllowedTools = validated(
    "mcpAllowedTools",
    z.array(z.string()),
    file.mcpAllowedTools ?? mcp.allowedTools,
    Object.keys(mcpServers).map((serverName) => `mcp__${serverName}__*`),
  );

  // The removed LiteLLM gateway (see `retiredConfigKeys`): never parsed, so a
  // stale block cannot keep the daemon from starting.
  if (file.litellm !== undefined && file.litellm !== null) retireGateway("litellm");
  for (const name of RETIRED_GATEWAY_ENV) if (process.env[name]?.trim()) retireGateway(name);

  const runtimes = parseRuntimesConfig(file.runtimes);
  const configuredModel = validated(
    "model (CLAUDE_MODEL)",
    z.string().min(1, "expected a non-empty model name"),
    envVar("CLAUDE_MODEL") ?? file.model,
    DEFAULT_MODEL,
  );
  const model = isRetiredGatewayModel(configuredModel) ? DEFAULT_MODEL : configuredModel;
  if (model !== configuredModel) retireGateway(`model "${configuredModel}" (using ${DEFAULT_MODEL})`);
  const sessionModelOverrides: Record<string, string> = {};
  // Overrides naming a model the OpenCode runtime lists: kept only on the
  // owner's key, which is not known until the owner is resolved below, and,
  // with `runtimes.opencode.groups` on, on a group's key.
  const listedOverrides: Array<[key: string, override: string]> = [];
  for (const [key, override] of Object.entries(validated("sessionModelOverrides", z.record(z.string(), z.string()), file.sessionModelOverrides, {}))) {
    if (isListedProviderModel(override, runtimes.opencode)) listedOverrides.push([key, override]);
    else if (isRetiredGatewayModel(override)) retireGateway(`sessionModelOverrides.${key} "${override}"`);
    else sessionModelOverrides[key] = override;
  }

  const configuredLcm = validated("lcm", lcmSchema, file.lcm, DEFAULT_LCM);
  const lcm = isRetiredGatewayModel(configuredLcm.forceCompactModel)
    ? { ...configuredLcm, forceCompactModel: DEFAULT_LCM.forceCompactModel }
    : configuredLcm;
  if (lcm !== configuredLcm) retireGateway(`lcm.forceCompactModel "${configuredLcm.forceCompactModel}" (using ${DEFAULT_LCM.forceCompactModel})`);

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
    model,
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
    imessageProvider: validated(
      "channels.imessage.provider (IMESSAGE_PROVIDER)",
      imessageProviderSchema,
      envVar("IMESSAGE_PROVIDER") ?? channels.imessage?.provider,
      null,
    ),
    imsgCliPath: validated(
      "channels.imessage.cliPath (IMSG_CLI_PATH)",
      z.string().min(1, "expected a non-empty path"),
      envVar("IMSG_CLI_PATH") ?? channels.imessage?.cliPath,
      "imsg",
    ),
    imsgDbPath: validated(
      "channels.imessage.dbPath (IMSG_DB_PATH)",
      z.string().min(1, "expected a non-empty path").nullable(),
      envVar("IMSG_DB_PATH") ?? channels.imessage?.dbPath,
      null,
    ),
    imessageInboundSettleMs: validated(
      "channels.imessage.inboundSettleMs (IMESSAGE_INBOUND_SETTLE_MS)",
      nonNegativeInt,
      envVar("IMESSAGE_INBOUND_SETTLE_MS") ?? channels.imessage?.inboundSettleMs,
      DEFAULT_IMESSAGE_INBOUND_SETTLE_MS,
    ),
    imessageInboundMaxSettleMs: validated(
      "channels.imessage.inboundMaxSettleMs (IMESSAGE_INBOUND_MAX_SETTLE_MS)",
      nonNegativeInt,
      envVar("IMESSAGE_INBOUND_MAX_SETTLE_MS") ?? channels.imessage?.inboundMaxSettleMs,
      DEFAULT_IMESSAGE_INBOUND_MAX_SETTLE_MS,
    ),
    imessageTypingStartDelayMs: validated(
      "channels.imessage.typingStartDelayMs (IMESSAGE_TYPING_START_DELAY_MS)",
      nonNegativeInt,
      envVar("IMESSAGE_TYPING_START_DELAY_MS") ?? channels.imessage?.typingStartDelayMs,
      DEFAULT_IMESSAGE_TYPING_START_DELAY_MS,
    ),
    imessagePassiveTypingStartDelayMs: validated(
      "channels.imessage.passiveTypingStartDelayMs (IMESSAGE_PASSIVE_TYPING_START_DELAY_MS)",
      nonNegativeInt,
      envVar("IMESSAGE_PASSIVE_TYPING_START_DELAY_MS") ?? channels.imessage?.passiveTypingStartDelayMs,
      DEFAULT_IMESSAGE_PASSIVE_TYPING_START_DELAY_MS,
    ),
    sessionModelOverrides,
    sessionEffortOverrides: validated("sessionEffortOverrides", z.record(z.string(), effortSchema), file.sessionEffortOverrides, {}),
    channelAllowlists: Object.fromEntries(
      Object.entries(channels).flatMap(([name, ch]) => (ch.allowlist ? [[name, ch.allowlist]] : [])),
    ),
    passiveGroups: Object.fromEntries(
      Object.entries(channels).flatMap(([name, ch]) => (ch.passiveGroups ? [[name, ch.passiveGroups]] : [])),
    ),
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
      // Defaults to the image setting, not to `true`: an existing config with
      // saveInboundImages=false has already said "do not keep inbound
      // attachments", and a new key must not quietly re-enable that.
      saveInboundImages,
    ),
    steering: validated("steering (TOMO_STEERING)", boolLike, envVar("TOMO_STEERING") ?? file.steering, true),
    proactiveDelivery: validated(
      "proactiveDelivery (TOMO_PROACTIVE_DELIVERY)",
      z.enum(PROACTIVE_DELIVERY_MODES),
      envVar("TOMO_PROACTIVE_DELIVERY") ?? file.proactiveDelivery,
      "chat",
    ),
    inbox: validated("inbox (TOMO_INBOX)", boolLike, envVar("TOMO_INBOX") ?? file.inbox, true),
    inboxReplayMaxAgeMinutes: validated(
      "inboxReplayMaxAgeMinutes (TOMO_INBOX_REPLAY_MAX_AGE_MINUTES)",
      nonNegativeInt,
      envVar("TOMO_INBOX_REPLAY_MAX_AGE_MINUTES") ?? file.inboxReplayMaxAgeMinutes,
      360,
    ),
    interruptedAgents: validated(
      "interruptedAgents (TOMO_INTERRUPTED_AGENTS)", boolLike,
      envVar("TOMO_INTERRUPTED_AGENTS") ?? (interruptedAgentsBlock ? interruptedAgentsBlock.enabled : file.interruptedAgents), true,
    ),
    interruptedAgentsAutoResume: validated(
      "interruptedAgents.autoResume (TOMO_INTERRUPTED_AGENTS_AUTO_RESUME)", boolLike,
      envVar("TOMO_INTERRUPTED_AGENTS_AUTO_RESUME") ?? interruptedAgentsBlock?.autoResume, true,
    ),
    showThinking: validated("showThinking (TOMO_SHOW_THINKING)", boolLike, envVar("TOMO_SHOW_THINKING") ?? file.showThinking, false),
    notifyOwnerOnSuppressedErrors: validated(
      "notifyOwnerOnSuppressedErrors (TOMO_NOTIFY_OWNER_ON_SUPPRESSED_ERRORS)",
      boolLike,
      envVar("TOMO_NOTIFY_OWNER_ON_SUPPRESSED_ERRORS") ?? file.notifyOwnerOnSuppressedErrors,
      true,
    ),
    liveSessionTimeoutMs: validated(
      "liveSessionTimeoutMs (TOMO_LIVE_SESSION_TIMEOUT_MS)",
      positiveInt,
      envVar("TOMO_LIVE_SESSION_TIMEOUT_MS") ?? file.liveSessionTimeoutMs,
      DEFAULT_LIVE_SESSION_TIMEOUT_MS,
    ),
    liveSessionIdleTimeoutMs: validated(
      "liveSessionIdleTimeoutMs (TOMO_LIVE_SESSION_IDLE_TIMEOUT_MS)",
      nonNegativeInt,
      envVar("TOMO_LIVE_SESSION_IDLE_TIMEOUT_MS") ?? file.liveSessionIdleTimeoutMs,
      DEFAULT_LIVE_SESSION_IDLE_TIMEOUT_MS,
    ),
    mcpServers,
    mcpAllowedTools,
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
    subsessions: parseSubsessionConfig(file.subsessions, runtimes.opencode),
    runtimes,
    managedAgents: parseManagedAgentsConfig(file.managedAgents),
    acp: parseAcpConfig(file.acp),
  };
  const ownerKey = built.owner ? ownerSessionKey(built.owner) : undefined;
  for (const [key, override] of listedOverrides) {
    if (key === ownerKey || (runtimes.opencode.groups && isGroupSessionKey(key))) sessionModelOverrides[key] = override;
    else retireGateway(`sessionModelOverrides.${key} "${override}"`);
  }
  return built;
}

export const config = buildConfig();

/** Validate Anthropic auth at daemon startup without blocking config repair commands. */
export function assertAuthConfigured(cfg: Pick<TomoConfig, "auth"> = config): void {
  if (cfg.auth.error) throw new Error(cfg.auth.error);
}

/**
 * Refuse daemon startup while the config has validation problems. Called at
 * startup — NOT during config build, so `tomo init`, `tomo config`, and other
 * repair commands still work against a broken file (they see the defaults
 * plus `configIssues`).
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
 * file and no owner. Without this the daemon came up owner-less, printed a web
 * link, and the page could only say "Choose an owner in web.ownerIdentity".
 * A config file without an owner still starts (groups can work); `tomo start`
 * prints `ownerMissingWarning` for it instead.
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
 * on its own. Called at daemon startup — NOT during config build, so that
 * `tomo init`, `tomo --help`, and other CLI commands work on a fresh install
 * with no config at all.
 */
export function assertChannelsConfigured(cfg: Pick<TomoConfig, "telegramToken" | "imessageProvider" | "web"> = config): void {
  if (!cfg.telegramToken && !imessageConfigured(cfg) && !cfg.web?.enabled) {
    throw new Error(
      "No way to talk to Tomo: no channel is configured and the web UI is off. Run 'tomo init', or set web.enabled to true in config.json.",
    );
  }
}

/**
 * Whether the iMessage channel is enabled. Selecting the provider is the whole
 * of it — the imsg CLI path defaults to "imsg" on PATH, so there is nothing
 * else to configure.
 */
export function imessageConfigured(cfg: Pick<TomoConfig, "imessageProvider"> = config): boolean {
  return cfg.imessageProvider === "imsg";
}
