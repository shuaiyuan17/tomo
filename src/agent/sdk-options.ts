import type { ElicitationRequest, ElicitationResult, McpSdkServerConfigWithInstance, McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import { subscriptionProfileEnv, type SubscriptionProfile } from "./subscription-profiles.js";
import { backgroundLaunchGuardHooks } from "./compact-reservations.js";
import { compactedHooks } from "./spawn-gate.js";
import { resumeGateHooks } from "./running-agents-ledger.js";
import { CROSS_SESSION_DISALLOWED_TOOLS, CROSS_SESSION_SETTINGS, OwnSubagents, ownSubagentHooks, sendMessageTargetHooks } from "./cross-session-guard.js";
import { config } from "../config.js";
import { log } from "../logger.js";
import type { PromptContextLines } from "../workspace/prompt-context-diff.js";
import { buildSessionPrompt, groupMemoryView, promptIsOwners } from "./session-prompt.js";
import { isDmSessionKey, isGroupSessionKey, isTaskSessionKey } from "../sessions/keys.js";
import { FILE_WRITE_TOOLS } from "./permission-paths.js";
import { seesAllMemory } from "../workspace/memory-index.js";
import { resolveGroupPolicy, type BarredGroupAccessFor } from "../permissions/group-policy.js";
import { subagentAudienceHooks, subagentStartHooks, type SubagentScope } from "./subagent-audiences.js";
import { groupTempDir } from "./group-temp.js";
import { isPluginMcpServer, mayUseMcpServer, projectMcpServers } from "./mcp-access.js";
import { TOMO_INTERNAL_MCP_NAME } from "../mcp/internal-server.js";
import { canonicalModelId, resolveModelName } from "../models.js";
import { agentProfileGuardHooks } from "./agent-profile-guard.js";
import { privateMemoryBarFor, privateMemoryGuardHooks, type PrivateMemoryBar } from "./private-memory-guard.js";
import { skillsCanUseTool } from "./skills-guard.js";
import { todoStoreGuardHooks } from "./todo-store-guard.js";
import { TODO_TOOL_NAMES } from "../mcp/todo-tools.js";
import { MEMORY_TOOL_NAMES } from "../mcp/memory-tools.js";
import { memoryStoreGuardHooks, type MemoryStoreGuardMode } from "./memory-store-guard.js";
import { todosDir } from "../todos/store.js";
import { dbGuardHooks } from "./db-guard.js";
import type { AgentProfile } from "../config/agent-profiles.js";
import type { EffortLevel } from "../config/models.js";
import { subsessionMemoryGuardHooks } from "./subsessions/memory-guard.js";
import { subagentTaskToolGuardHooks } from "./subsessions/subagent-tool-guard.js";
import { SUBSESSION_TASK_TOOL_NAMES } from "../mcp/subsession-tools.js";
import { effectiveEffort } from "./effort.js";
import { resolvePlugins } from "./plugins.js";
import { SDK_SETTING_SOURCES } from "./setting-sources.js";
import { stampSessionIdentity, withoutDaemonOnlyEnv } from "./session-env.js";
import { CREDENTIAL_TOOL_NAMES } from "../credentials/names.js";
import { PERMISSION_TOOL_NAMES } from "../mcp/permission-tools.js";
import { waitForRedaction, scrubDeep, WITHHELD_OUTPUT, withheldFallbackOutput, withholdDeep } from "../credentials/redactor.js";

/** A `groupFullAccess` group's own session (permissions/group-policy.ts): set at session start, from config. */
function fullAccessSession(sessionKey: string | undefined): boolean {
  return sessionKey !== undefined && resolveGroupPolicy(sessionKey, config).own.ownerEquivalent;
}

/** True when the session uses Tomo's hierarchical LCM compaction (DMs always;
 *  groups unless config.lcm.groupCompactStyle="sdk"). SDK auto-compact is then
 *  off (DISABLE_AUTO_COMPACT), so it cannot collapse the rollup structure.
 *  When false, SDK auto-compact is in charge and the harness skips its
 *  compaction nudges. */
export function usesLcmCompact(sessionKey: string): boolean {
  // A sub-session follows the SDK's own auto-compaction (its window is
  // subsessions.maxContextTokens when set, see buildSdkEnv); the harness
  // compacts one only when asked (task_compact).
  if (isTaskSessionKey(sessionKey)) return false;
  if (!isGroupSessionKey(sessionKey)) return true;
  return config.lcm.groupCompactStyle !== "sdk";
}

export interface SessionContext {
  subscriptionProfile?: SubscriptionProfile;
  /** Let the CLI resume a conversation that last ran on another account. */
  allowAccountSwitch?: boolean;
  sessionKey: string;
  sdkSessionId?: string;
  /**
   * The id a new conversation gets (the SDK's `sessionId` option), chosen by
   * the caller so the link can be stored when the first turn starts.
   * Ignored on a resume: the SDK refuses the two together.
   */
  newSdkSessionId?: string;
  /** Receives the MEMORY.md / roster lines the system prompt was built from
   *  (buildSystemPrompt's `onContext`): the live session's snapshot. */
  onPromptContext?: (context: PromptContextLines) => void;
  /** Build a dm: session's prompt as its shared variant: no private index
   *  lines, no private people (buildSystemPrompt's `shared`). Decided per
   *  live session by LiveSessionManager; ignored for a group or a sub-session. */
  sharedPrompt?: boolean;
  /** Group metadata snapshot, present only for group sessions. */
  group?: {
    chatTitle?: string;
    participants?: string[];
    /** True for iMessage groups (always) and Telegram groups in
     *  config.passiveGroups. Drives the "stay silent unless useful" rule. */
    isPassive: boolean;
  };
  onMcpElicitation?: (request: ElicitationRequest) => Promise<ElicitationResult>;
  /**
   * Does the turn in flight belong to this session? (`Agent.isOwnAudienceTurn`)
   *
   * A getter: the SDK options, and the hooks built from them, are assembled
   * once when the live session is created, but a dm: session's audience
   * changes turn to turn while a group is summoned into it. Undefined (tests,
   * callers with no audience notion): every turn counts as the session's own.
   */
  isOwnAudienceTurn?: (agentId?: string) => boolean;
  /**
   * Does the turn in flight belong to a `groupFullAccess` group
   * (`Agent.fullAccessGroup`)? Then nothing is barred, as on the owner's own
   * turn. A getter, read per tool call; undefined: never.
   */
  fullAccess?: (agentId?: string) => boolean;
  /**
   * The key the turn in flight is scoped to (`Agent.scopedCallerKey`): the
   * session key for its own turns, the steering group's key on a summoned
   * turn, `MIXED_AUDIENCE_KEY` for a mixed batch. A getter for the same reason
   * as `isOwnAudienceTurn`. Read by the private-memory guard so a summoned turn
   * inherits its group's access; undefined means it never does.
   *
   * These three are asked with the `agentId` of the subagent that makes the
   * call, if one does: it is judged by the turn that started it
   * (subagent-audiences.ts).
   */
  scopedCallerKey?: (agentId?: string) => string;
  /** Keeps whose each subagent is (subagent-audiences.ts). Undefined ⇒ its hooks are not installed. */
  subagents?: SubagentScope;
  /**
   * What the private-memory guard holds a group's barred turn on this
   * session to, read per tool call: the group's policy
   * (permissions/group-policy.ts) plus any Allow-once grants live on this
   * session (`PermissionBroker.withOnceGrants`). Undefined ⇒ the policy alone.
   */
  groupAccess?: BarredGroupAccessFor;
  /** Told of each sandboxed Bash command and refused file-tool call (the
   *  trigger a later `request_permission` card shows). */
  noteSandboxedCall?: (text: string) => void;
  /**
   * Read-and-clear: did the model's last message land in a thinking block and
   * get dropped (see LiveSession.takeUndeliveredReply)? Consulted after every
   * tool batch so the model can be told before its next step.
   */
  undeliveredReply?: () => boolean;
  /**
   * Per call: why a background launch must be refused right now (a compact is
   * pending and its reload would kill the task), or null. Undefined ⇒ the
   * guard is not installed. See compact-reservations.ts.
   */
  backgroundLaunchDenial?: () => string | null;
  /**
   * Per new background subagent launch: why it must be refused (context usage
   * at or over lcm.blockSpawnAtPct), or null. See spawn-gate.ts.
   */
  spawnDenial?: () => string | null;
  /** The SDK compacted the session (PostCompact hook): the spawn gate's reading is stale. */
  onCompacted?: () => void;
  /**
   * Per SendMessage: null to allow, or why a resume of an interrupted subagent
   * is refused (running-agents-ledger.ts, the resume cap). Undefined ⇒ the hook is
   * not installed.
   */
  resumeGate?: (taskId: string) => string | null;
  /**
   * Is this agent id one of the session's resumable subagents from before
   * this process (a restart, a new CLI)? Asked by the SendMessage gate for an
   * id this process has not seen (cross-session-guard.ts). Undefined: none is
   * known from before.
   */
  subagentFromBefore?: (agentId: string) => boolean;
  /**
   * Present on a sub-session (`task:` key) only. Its prompt is the fixed
   * sub-session prompt, not buildSystemPrompt(): no SOUL/AGENT/IDENTITY, no
   * memory index, no roster, so no `onPromptContext` either.
   */
  subsession?: {
    staticPrompt: string;
    /** The owning scope is a group: the same bar as a group session (private
     *  memory closed, claude.ai connectors off). False for the owner's DM. */
    groupScope: boolean;
    /** With `groupScope`: the group session that owns the task (its parent
     *  key), whose memory folder is the task's own under `memory/groups/`.
     *  Undefined when no group session owns it (an unknown scope): then no
     *  group's folder is the task's. */
    groupKey?: string;
    effort?: EffortLevel;
  };
}

/** Does the group whose policy holds this session (its own, or the one that owns its task) say `fileWrite: false`? */
function writesOffFor(sessionContext: SessionContext | undefined, groupsOwn: boolean): boolean {
  const subsession = sessionContext?.subsession;
  const key = subsession ? (subsession.groupScope ? subsession.groupKey : undefined) : groupsOwn ? sessionContext?.sessionKey : undefined;
  return key !== undefined && !resolveGroupPolicy(key, config).own.fileWrite;
}

export function sdkOptions(
  internalMcpServer: McpSdkServerConfigWithInstance,
  resumeSessionId?: string,
  model?: string,
  sessionContext?: SessionContext,
  externalMcpServersOverride?: Record<string, McpServerConfig>,
) {
  const subsession = sessionContext?.subsession;
  // Shared with the other runtime (session-prompt.ts). The static prompt is
  // built here, first: the build hands the lines it read to
  // `sessionContext.onPromptContext`.
  const sessionPrompt = buildSessionPrompt(sessionContext);
  const { isGroup } = sessionPrompt;

  const configuredMcpServers = Object.fromEntries(
    Object.entries(config.mcpServers ?? {}).map(([name, entry]) => [name, entry.server]),
  ) as Record<string, McpServerConfig>;
  // A sub-session gets no external MCP server at all (and no claude.ai
  // connector, below): it runs unattended for hours, and those reach the
  // owner's accounts and outside services. Its tools are the internal ones.
  const unattended = subsession !== undefined || (sessionContext !== undefined && isTaskSessionKey(sessionContext.sessionKey));
  // A group's own session gets the servers its policy names. The gate decides
  // each call (agent/mcp-access.ts); this keeps the rest, and what each tells
  // the model about itself, out of the conversation.
  const groupMcp = isGroup && !unattended && sessionContext ? resolveGroupPolicy(sessionContext.sessionKey, config).own.mcpServers : "all";
  // What the CLI finds by itself is let in only for a group that lists one of
  // it: the plugins' servers all together, those of `.mcp.json` one by one.
  const projectMcp = groupMcp === "all" ? [] : projectMcpServers(config.workspaceDir);
  const noPluginMcp = unattended || (groupMcp !== "all" && !groupMcp.some(isPluginMcpServer));
  const strictMcp = unattended || (groupMcp !== "all" && noPluginMcp && !projectMcp.some((name) => mayUseMcpServer(groupMcp, name)));
  const closedProjectMcp = strictMcp ? [] : projectMcp.filter((name) => !mayUseMcpServer(groupMcp, name));
  const externalMcpServers = unattended ? {} : Object.fromEntries(
    Object.entries(externalMcpServersOverride ?? configuredMcpServers)
      // A `passSender` server comes as its proxy already (session-mcp.ts, sender-proxy.ts).
      .filter(([name]) => name !== TOMO_INTERNAL_MCP_NAME && mayUseMcpServer(groupMcp, name)),
  );
  const externalMcpAllowedTools = !unattended && Array.isArray(config.mcpAllowedTools) ? config.mcpAllowedTools : [];
  const shouldDisableAutoCompact = Boolean(sessionContext && usesLcmCompact(sessionContext.sessionKey));
  // The SDK is handed Tomo's full id: a stored alias (`fable`, `opus-1m`) as
  // Tomo resolves it, not as the SDK's own alias list would, and a redundant
  // `[1m]` (an older config's `claude-opus-5-5[1m]`) dropped, so the SDK and
  // the usage ledger see one id.
  const effectiveModel = canonicalModelId(model ?? config.model);

  const promptBlocks = sessionPrompt.blocksFor(effectiveModel);
  // By default the SDK records a conversation's system prompt on its first
  // request and sends that record on every resume, whatever is passed here.
  // `snapshot: false` sends this prompt and leaves the record alone:
  // - the shared variant is normally a resume of the full one, whose record
  //   the next full session resumes with;
  // - a `groupFullAccess` group's prompt holds private memory and is never
  //   recorded, so once the group is taken off the list a resume cannot bring
  //   it back (the record may still hold the group prompt from before);
  // - a group that sees part of memory (its `memory` policy): a resume after
  //   the view changed must send the prompt built for the new view.
  const systemPrompt = sessionPrompt.sharedVariant || promptIsOwners(sessionContext?.sessionKey) || !seesAllMemory(groupMemoryView(sessionContext?.sessionKey))
    ? { type: "custom" as const, prompt: promptBlocks, snapshot: false }
    : promptBlocks;

  // A session a group steers, on either prompt made for that.
  const groupSteered = sessionPrompt.sharedVariant || (isGroup && !fullAccessSession(sessionContext?.sessionKey));
  const sdkEnv = buildSdkEnv({
    disableAutoCompact: shouldDisableAutoCompact,
    model: effectiveModel,
    subscriptionProfile: sessionContext?.subscriptionProfile,
    sessionKey: sessionContext?.sessionKey,
    unattended,
    groupSteered,
    ...(isGroup && groupSteered && sessionContext ? { cliTempDir: groupTempDir(subsession?.groupKey ?? sessionContext.sessionKey) ?? undefined } : {}),
  });
  // Thinking display is the model-side half of config.showThinking (see
  // adaptiveThinkingForModel). With the flag off LiveSession drops every
  // thinking block, and flags a non-empty one so the model is told its reply
  // was not delivered (block-render.ts renderBlock). Resolved at session spawn:
  // a config change takes effect on the next session.
  const thinking = adaptiveThinkingForModel(effectiveModel, config.showThinking);
  // Resolved at session spawn like `thinking` (a `/model` switch restarts the
  // session). Nothing calls `applyFlagSettings({ effortLevel })` mid-session.
  const effort = subsession?.effort ?? effectiveEffort(config, sessionContext?.sessionKey).level;

  // Resolved at session spawn, not config load: CLI-installed plugin paths are
  // version-pinned and change on `claude plugin update` (old dirs are GC'd).
  // A sub-session keeps a plugin's skills, hooks and agents, never its MCP
  // servers (the same fence as externalMcpServers above); so does a group
  // that was given none of them.
  const plugins = resolvePlugins(config.plugins ?? [], undefined, config.tomoHome || undefined)
    .map((entry) => (noPluginMcp ? { ...entry, skipMcpDiscovery: true } : entry));

  return {
    model: effectiveModel,
    ...(effort ? { effort } : {}),
    cwd: config.workspaceDir,
    systemPrompt,
    permissionMode: "bypassPermissions" as const,
    allowDangerouslySkipPermissions: true,
    // Not the CLI's own task list (TaskCreate and its siblings): naming any of
    // them here turns the set back on for models the CLI leaves it off for,
    // along with a reminder to use it every ten or so turns.
    allowedTools: [
      "Read", "Write", "Edit", "Bash", "Glob", "Grep",
      "WebSearch", "WebFetch", "Agent", "NotebookEdit",
      `mcp__${TOMO_INTERNAL_MCP_NAME}__send_message`,
      `mcp__${TOMO_INTERNAL_MCP_NAME}__list_sessions`,
      `mcp__${TOMO_INTERNAL_MCP_NAME}__rename_group_chat`,
      `mcp__${TOMO_INTERNAL_MCP_NAME}__react_to_message`,
      `mcp__${TOMO_INTERNAL_MCP_NAME}__edit_message`,
      `mcp__${TOMO_INTERNAL_MCP_NAME}__unsend_message`,
      `mcp__${TOMO_INTERNAL_MCP_NAME}__schedule_create`,
      `mcp__${TOMO_INTERNAL_MCP_NAME}__schedule_list`,
      `mcp__${TOMO_INTERNAL_MCP_NAME}__schedule_enable`,
      `mcp__${TOMO_INTERNAL_MCP_NAME}__schedule_remove`,
      `mcp__${TOMO_INTERNAL_MCP_NAME}__pet_status`,
      `mcp__${TOMO_INTERNAL_MCP_NAME}__pet_hatch`,
      `mcp__${TOMO_INTERNAL_MCP_NAME}__pet_feed`,
      `mcp__${TOMO_INTERNAL_MCP_NAME}__pet_play`,
      `mcp__${TOMO_INTERNAL_MCP_NAME}__pet_sleep`,
      `mcp__${TOMO_INTERNAL_MCP_NAME}__recall_conversation`,
      `mcp__${TOMO_INTERNAL_MCP_NAME}__list_people`,
      `mcp__${TOMO_INTERNAL_MCP_NAME}__upsert_person`,
      `mcp__${TOMO_INTERNAL_MCP_NAME}__lcm_rollup`,
      `mcp__${TOMO_INTERNAL_MCP_NAME}__lcm_prune`,
      ...TODO_TOOL_NAMES.map((name) => `mcp__${TOMO_INTERNAL_MCP_NAME}__${name}`),
      // A sub-session registers the reading ones, plus write and append for the owner's tasks (internal-server.ts).
      ...MEMORY_TOOL_NAMES.map((name) => `mcp__${TOMO_INTERNAL_MCP_NAME}__${name}`),
      // Registered per session kind (internal-server.ts): the task_* tools a
      // sub-session reports through, and the owner's task_spawn/status/cancel/message.
      ...SUBSESSION_TASK_TOOL_NAMES.map((name) => `mcp__${TOMO_INTERNAL_MCP_NAME}__${name}`),
      // Registered only on the owner's DM session (internal-server.ts).
      `mcp__${TOMO_INTERNAL_MCP_NAME}__home_check`,
      ...PERMISSION_TOOL_NAMES.map((name) => `mcp__${TOMO_INTERNAL_MCP_NAME}__${name}`),
      ...(config.credentialBroker?.enabled ? CREDENTIAL_TOOL_NAMES.map((name) => `mcp__${TOMO_INTERNAL_MCP_NAME}__${name}`) : []),
      ...externalMcpAllowedTools,
    ],
    // Nobody can answer AskUserQuestion's dialog here, and schedule_create is
    // the scheduler. Both descriptions would ride along on every request.
    // A group whose policy says `fileWrite: false`, and its tasks, are not
    // offered the file tools that write; the gate refuses them as well
    // (private-memory-guard.ts).
    // ListAgents lists other Claude sessions on the machine (cross-session-guard.ts).
    disallowedTools: ["AskUserQuestion", "ScheduleWakeup", ...CROSS_SESSION_DISALLOWED_TOOLS, ...(writesOffFor(sessionContext, isGroup && !unattended) ? [...FILE_WRITE_TOOLS] : [])],
    // "Skill" in allowedTools is deprecated in favour of `skills`. The SDK
    // appends `"Skill"` (or `"Skill(name)"` per entry) to the CLI's
    // --allowedTools only when `skills` is defined; "all" keeps every
    // discovered skill invocable.
    skills: "all" as const,
    ...(plugins.length > 0 ? { plugins } : {}),
    mcpServers: { ...externalMcpServers, [TOMO_INTERNAL_MCP_NAME]: internalMcpServer },
    // Nothing the CLI would discover on its own either (project .mcp.json,
    // user settings, plugins, agent frontmatter): only the servers above.
    ...(strictMcp ? { strictMcpConfig: true } : {}),
    // External entries never reach the CLI's argv: LiveSession sends them
    // over stdin in the initialize request (mcpServersDelivery: "initialize"),
    // because an OAuth server's entry carries its bearer token.
    settingSources: [...SDK_SETTING_SOURCES],
    // The inline settings below go over stdin in the initialize request, not
    // as a `--settings` argv flag other users of the machine could read.
    // Needs the bundled CLI (2.1.327+); a launch with its own `--settings` or
    // `--sdk-url` in extraArgs would end the session, and Tomo passes neither.
    settingsDelivery: "initialize" as const,
    settings: {
      // No session takes a message from another Claude session on the
      // machine: the CLI drops each one (cross-session-guard.ts).
      ...CROSS_SESSION_SETTINGS,
      // Tomo keeps its own memory (workspace/memory, written into the system
      // prompt with private/ lines stripped for groups). The SDK's auto memory
      // is a second store under ~/.claude/projects/<cwd>/memory: it injects
      // its own (possibly stale) notes every turn, would inject an unstripped
      // index into group sessions if pointed at ours, and its extract/dream
      // passes are gated by server flags Tomo cannot see.
      autoMemoryEnabled: false,
      // The commands in a skill (`!`…``) are run by the CLI itself, outside the
      // sandbox and past the tool hook, with the call's arguments pasted in:
      // `args: "; …"` to one of the owner's own skills would run anything. The
      // skill's text still works; its commands are left for the shell.
      ...(groupSteered ? { disableSkillShellExecution: true } : {}),
      // claude.ai connectors (Gmail, Calendar, Drive, Claude Docs, ...) ride
      // the CLI's claude.ai login, not mcpServers: `mcpServers: {}` would not
      // drop them. They reach the owner's private accounts, so a
      // group's own session never loads them. Session-level: a group
      // summoned into the owner's DM leaves them loaded for the owner's own
      // turns; its turns may use those its policy names (agent/mcp-access.ts).
      // A sub-session never loads them, whatever its scope (see externalMcpServers).
      // A `groupFullAccess` group's own session has the owner's reach, these included.
      ...((isGroup && !fullAccessSession(sessionContext?.sessionKey)) || unattended ? { disableClaudeAiConnectors: true } : {}),
      ...(closedProjectMcp.length > 0 ? { deniedMcpServers: closedProjectMcp.map((serverName) => ({ serverName })) } : {}),
      attribution: {
        commit: "Made by [Tomo](https://github.com/shuaiyuan17/tomo)",
        pr: "Made by [Tomo](https://github.com/shuaiyuan17/tomo)",
      },
    },
    // Re-allows `.claude/skills/` writes that bypassPermissions routes here
    // as denials (./skills-guard.ts).
    canUseTool: skillsCanUseTool,
    ...(sessionContext?.onMcpElicitation ? { onElicitation: sessionContext.onMcpElicitation } : {}),
    // Token-level partials are disabled. Completed content blocks still arrive
    // on assistant events and are delivered immediately (delivery-pipeline.ts).
    includePartialMessages: false,
    // A one-line, model-written status for each running subagent (about every
    // 30 s, forked off the subagent's own warm prompt cache). The web Tasks
    // panel shows it as "Working · <summary>"; without it a subagent's card
    // only ever names its last tool.
    agentProgressSummaries: true,
    // A predicted next owner message after each turn (`prompt_suggestion`,
    // riding the turn's prompt cache). Only the web composer offers it, so
    // only the owner's DM session asks for it, and only with the web UI on.
    ...(sessionContext && isDmSessionKey(sessionContext.sessionKey) && config.web?.enabled ? { promptSuggestions: true } : {}),
    // The web task view can stop one task, so the owner's Stop (interrupt) ends only the turn and
    // spares background agents. Without this declaration the CLI kills them on every interrupt.
    ...(sessionContext && isDmSessionKey(sessionContext.sessionKey) && config.web?.enabled ? { perTaskStopAffordance: true } : {}),
    ...(thinking ? { thinking } : {}),
    // No maxTurns on any session: the SDK then passes no --max-turns and the
    // CLI does not cap a turn's tool rounds. A turn runs until the
    // model ends it, or goes silent past the live-session timeout; a task
    // that keeps going is stopped between turns (the active-hours cap, the
    // quota gate, the no-progress / failed-turn pauses).
    // Resolved at spawn (above) and handed to the guard as a getter, so the
    // barred-turn Bash arm can spot a plugin that ships PreToolUse hooks
    // without re-resolving install paths on every tool call.
    ...buildHooksOption(sessionHookArgs(sessionContext, { isGroup, pluginDirs: () => plugins.map((entry) => entry.path) })),
    ...(resumeSessionId ? { resume: resumeSessionId } : sessionContext?.newSdkSessionId ? { sessionId: sessionContext.newSdkSessionId } : {}),
    env: sdkEnv,
    // Steering needs the CLI to re-emit consumed user messages as isReplay
    // events: that is how LiveSession tells whether a steered message merged
    // into the in-flight turn or spilled to a follow-up turn. The CLI flag
    // defaults to off and the SDK has no typed option for it.
    ...((config.steering || (resumeSessionId && sessionContext?.allowAccountSwitch)) ? { extraArgs: {
      ...(config.steering ? { "replay-user-messages": null } : {}),
      ...(resumeSessionId && sessionContext?.allowAccountSwitch ? { "allow-account-switch": null } : {}),
    } } : {}),
  };
}

/**
 * Adaptive-thinking config for models that support it (Sonnet/Opus 4.6+).
 *
 * `display` is the only knob the SDK exposes (`ThinkingAdaptive` in
 * `sdk.d.ts`: `'summarized' | 'omitted'`, no `'full'`). `"omitted"` empties
 * the reasoning out of `thinking` blocks (signature only), which hides it by
 * default; `"summarized"` makes the SDK emit readable summaries, which
 * `showThinking` needs before LiveSession has anything to mark with 💭.
 */
function adaptiveThinkingForModel(
  model: string,
  showThinking: boolean,
): { type: "adaptive"; display: "summarized" | "omitted" } | undefined {
  const resolved = resolveModelName(model) ?? model;
  const base = resolved.replace(/\[[^\]]+\]$/, "");
  const adaptiveThinkingModel =
    /^claude-sonnet-(?:4-(?:[6-9]|\d{2,})|[5-9](?:-\d+)?|\d{2,}(?:-\d+)?)$/.test(base) ||
    /^claude-opus-(?:4-(?:[6-9]|\d{2,})|[5-9](?:-\d+)?|\d{2,}(?:-\d+)?)$/.test(base);

  return adaptiveThinkingModel
    ? { type: "adaptive", display: showThinking ? "summarized" : "omitted" }
    : undefined;
}

/** Env vars set on every SDK child, whatever the auth/routing branch.
 *
 *  CLAUDE_CODE_DISABLE_FILE_MENTIONS: the CLI expands `@path` mentions in a
 *  prompt straight into context, with no tool call, so the private-memory
 *  guard never sees them and a group member typing `@memory/private/...`
 *  would get the file inlined (verified against the SDK). With this set the
 *  CLI only passes the path on and the model has to read it with a tool,
 *  which the guard gates. Tomo never relies on @-mentions. */
const ALWAYS_ON_SDK_ENV = {
  CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1",
} as const;

/**
 * `MCP_TOOL_TIMEOUT` (ms) for every SDK child, unless the environment sets
 * one. The CLI's default leaves an MCP call unbounded, so a server that never
 * answers holds the turn until the inactivity timeout closes the whole
 * session; bounded, the call fails as a tool error the model can work around.
 * Above the longest wait of Tomo's own tools (a permission or credential
 * request, 5 minutes).
 */
const MCP_TOOL_TIMEOUT_MS = 10 * 60_000;

/**
 * Never below a `passSender` entry's own `timeout`: the CLI bounds an
 * in-process server (its proxy, sender-proxy.ts) by MCP_TOOL_TIMEOUT, and the
 * entry's `timeout` reaches only the proxy's own call upstream. Other entries
 * are handed to the CLI with their `timeout`, which it applies itself.
 */
function mcpToolTimeoutMs(): number {
  const own = Object.values(config.mcpServers ?? {})
    .filter((entry) => entry.passSender === true)
    .map((entry) => (entry.server as { timeout?: number }).timeout ?? 0);
  return Math.max(MCP_TOOL_TIMEOUT_MS, ...own);
}

function withMcpToolTimeout(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  env.MCP_TOOL_TIMEOUT ??= String(mcpToolTimeoutMs());
  return env;
}

/** Env vars set on a sub-session's SDK child only.
 *
 *  CLAUDE_CODE_SILENT_TURN_REMINDER: off. The CLI injects "The user hasn't
 *  heard from you in a while ..." into a long tool-only turn, telling the
 *  model to send the user an update. A sub-session's text reaches nobody, so
 *  the only way it can obey is task_reply, and every one of those is an
 *  unprompted message that wakes the main session, even from a task told not
 *  to send any. Its progress goes in task_plan / task_update, which wake
 *  nobody. */
const SUBSESSION_SDK_ENV = {
  CLAUDE_CODE_SILENT_TURN_REMINDER: "0",
} as const;

/** Env vars set on the SDK child of a session a group steers.
 *
 *  CLAUDE_CODE_DISABLE_CLAUDE_MDS: the CLI loads `CLAUDE.md` files by itself,
 *  those beside a file a tool touches included, and expands the `@path`
 *  imports in them with no tool call. A group can write such a file in the
 *  workspace, and `@../memory/private/x.md` in it would put that note into
 *  the conversation. */
const GROUP_SDK_ENV = {
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
} as const;


export function buildSdkEnv(args: {
  subscriptionProfile?: SubscriptionProfile;
  disableAutoCompact: boolean;
  model: string;
  sessionKey?: string;
  /** A sub-session (see SUBSESSION_SDK_ENV). */
  unattended?: boolean;
  /** See GROUP_SDK_ENV. */
  groupSteered?: boolean;
  /** A group's own session or task: where the CLI keeps its files, command output above all (group-temp.ts). */
  cliTempDir?: string;
}): NodeJS.ProcessEnv {
  const useDirectApiKey = config.auth.method === "api-key";

  // Nothing session-specific to wire: the daemon's env (credentials included)
  // plus the always-on flags.
  if (!args.subscriptionProfile && !args.disableAutoCompact && !useDirectApiKey && !args.sessionKey && !args.unattended && !args.groupSteered) {
    return withMcpToolTimeout(withoutDaemonOnlyEnv({ ...process.env, ...ALWAYS_ON_SDK_ENV }));
  }

  // SDK `env` fully replaces the child's env (not merged, despite the d.ts),
  // so process.env is spread here; an empty env leaves the CLI unable to
  // locate its runtime.
  const env: NodeJS.ProcessEnv = withMcpToolTimeout(withoutDaemonOnlyEnv({ ...process.env }));
  Object.assign(env, ALWAYS_ON_SDK_ENV);
  // A base URL the daemon inherited is not passed on here: model calls go to
  // Anthropic directly.
  delete env.ANTHROPIC_BASE_URL;
  if (useDirectApiKey && config.auth.apiKey) {
    env.ANTHROPIC_API_KEY = config.auth.apiKey;
  } else {
    delete env.ANTHROPIC_API_KEY;
  }
  if (args.disableAutoCompact) {
    env.DISABLE_AUTO_COMPACT = "1";
  }
  if (args.unattended || (args.sessionKey && isTaskSessionKey(args.sessionKey))) {
    Object.assign(env, SUBSESSION_SDK_ENV);
    // subsessions.maxContextTokens is the task's auto-compact window, the
    // one knob for it: unset, the SDK keeps its own default (about 367K on a
    // 1M model's 400K "auto" window), also over a value Tomo itself inherited.
    const window = config.subsessions?.maxContextTokens ?? null;
    if (window !== null && !args.disableAutoCompact) env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(window);
    else delete env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
  }
  if (args.groupSteered) Object.assign(env, GROUP_SDK_ENV);
  if (args.cliTempDir) env.CLAUDE_CODE_TMPDIR = args.cliTempDir;
  stampSessionIdentity(env, args.sessionKey);
  // Keep the 1-hour prompt-cache TTL under api-key auth: without this flag it
  // drops to the 5-minute default, and idle-but-alive sessions re-pay full
  // cache writes on their large system-prompt prefixes. No-op on subscription
  // auth; an explicit user value wins.
  // See https://code.claude.com/docs/en/agent-sdk/cost-tracking
  if (env.ENABLE_PROMPT_CACHING_1H === undefined) {
    env.ENABLE_PROMPT_CACHING_1H = "1";
  }
  return args.subscriptionProfile && !useDirectApiKey
    ? subscriptionProfileEnv(args.subscriptionProfile, env)
    : env;
}

/**
 * What a session's hooks are built from (`installedHooks`): the one place
 * that turns a `SessionContext` into `BuildHooksArgs`, for `sdkOptions` here
 * and for a runtime that takes the same gates as a list (`sessionToolGates`,
 * tool-gates.ts). `isGroup`: `isGroupSession(sessionContext)`.
 */
export function sessionHookArgs(
  sessionContext: SessionContext | undefined,
  session: { isGroup: boolean; pluginDirs: () => readonly string[] },
): BuildHooksArgs {
  const { isGroup } = session;
  const subsession = sessionContext?.subsession;
  const unattended = subsession !== undefined || (sessionContext !== undefined && isTaskSessionKey(sessionContext.sessionKey));
  // Why `memory/private/` is closed for the turn in flight, or null when it is
  // open. Installed on every session and resolved per tool call: these
  // options and their hooks are assembled once when the live session is
  // created, while a dm: session's entitlement changes turn to turn. Deciding
  // from the session key alone would miss the turns a summoned group steers
  // (`isGroupSessionKey("dm:owner")` is false).
  //
  // The rule itself is `privateMemoryBarFor`, which the outbound side
  // (delivery-pipeline.ts, dropping private MEDIA: attachments on a barred
  // turn) also asks.
  const ownAudienceTurn = sessionContext?.isOwnAudienceTurn;
  const fullAccess = sessionContext?.fullAccess;
  const privateMemoryBar = (agentId?: string): PrivateMemoryBar | null =>
    privateMemoryBarFor(isGroup, ownAudienceTurn && (() => ownAudienceTurn(agentId)), fullAccess && (() => fullAccess(agentId)));

  // Per-subagent-type permission scoping, read from config per tool call for
  // the same reason `privateMemoryBar` is a getter. The main thread is
  // unaffected: the guard returns early when the SDK reports no `agent_id`.
  const agentProfile = (agentType: string): AgentProfile | undefined => config.agentProfiles[agentType];

  return {
    sessionKey: sessionContext?.sessionKey,
    privateMemoryBar,
    agentProfile,
    undeliveredReply: sessionContext?.undeliveredReply,
    backgroundLaunchDenial: sessionContext?.backgroundLaunchDenial,
    spawnDenial: sessionContext?.spawnDenial,
    onCompacted: sessionContext?.onCompacted,
    resumeGate: sessionContext?.resumeGate,
    crossSession: { own: new OwnSubagents(), fromBefore: sessionContext?.subagentFromBefore },
    pluginDirs: session.pluginDirs,
    // Read from config per call, not snapshotted: a config reload mid-session
    // takes effect on the next tool call rather than the next session.
    groupAccess: sessionContext?.groupAccess ?? ((groupKey) => resolveGroupPolicy(groupKey, config).barred),
    noteCall: sessionContext?.noteSandboxedCall,
    // A group-scoped task's own memory folder is its parent group's, never
    // one named after the task key.
    ...(subsession ? { taskGroup: { key: subsession.groupScope ? subsession.groupKey : undefined } } : {}),
    // Which group is steering a summoned turn, so the group's access is judged
    // against that group's key rather than the owner's dm: key.
    scopedCallerKey: sessionContext?.scopedCallerKey,
    subagents: sessionContext?.subagents,
    credentialBroker: config.credentialBroker?.enabled === true,
    todosDir: () => todosDir(),
    dbPath: () => config.dbPath,
    subsessionMemoryGuard: subsession !== undefined,
    subagentTaskToolGuard: unattended,
    memoryStoreGuard: () => config.memory?.storeGuard ?? "enforce",
  };
}

/** Combine the session's hooks, as {@link installedHooks} lists them in
 *  order, into a single SDK `hooks` option (merged per event: see
 *  `mergeHooks`). An empty object when no hook is needed, so the spread is a
 *  no-op. */
export function buildHooksOption(args: BuildHooksArgs) {
  const hooks: Record<string, unknown[]> = {};
  for (const installed of installedHooks(args)) mergeHooks(hooks, installed.hooks);
  return Object.keys(hooks).length > 0 ? { hooks } : {};
}

/** One producer of hooks a session installs: a tool gate (a `PreToolUse`
 *  entry) or one of the other hooks (redaction, the nudge, the compact mark). */
export interface InstalledHooks {
  name: string;
  hooks: Record<string, unknown>;
}

/** The name of the private-memory gate in {@link installedHooks}. */
export const PRIVATE_MEMORY_GATE = "private-memory";

/**
 * The private-memory gate must be the last producer of a `PreToolUse` entry
 * (see the comment at its place in {@link installedHooks}). Checked when the
 * option is built, so a gate added after it is a session that does not start,
 * not a sandbox rewrite that is silently dropped. Exported for tests.
 */
export function assertPrivateMemoryGateLast(installed: readonly InstalledHooks[]): void {
  const at = installed.findIndex((entry) => entry.name === PRIVATE_MEMORY_GATE);
  if (at === -1) return;
  const after = installed.slice(at + 1).filter((entry) => "PreToolUse" in entry.hooks);
  if (after.length > 0) {
    throw new Error(`The private-memory gate must be the last PreToolUse hook; installed after it: ${after.map((entry) => entry.name).join(", ")}`);
  }
}

export interface BuildHooksArgs {
  sessionKey?: string;
  /** Per-call reason this session may not reach `memory/private/`, or null
   *  when it may. Undefined ⇒ the guard is not installed. */
  privateMemoryBar?: (agentId?: string) => PrivateMemoryBar | null;
  /** Per-call profile lookup by SDK `agent_type`. Undefined ⇒ the guard is not
   *  installed. */
  agentProfile?: (agentType: string) => AgentProfile | undefined;
  /** Directories of the plugins mounted on this session. The private-memory
   *  guard scans them for PreToolUse hooks that could overwrite its Bash
   *  rewrite. */
  pluginDirs?: () => readonly string[];
  /** What a group's barred turn is held to (extra dirs, or unsandboxed). Read
   *  per call; absent, every group gets the default. */
  groupAccess?: BarredGroupAccessFor;
  /** The key the turn in flight is scoped to (see SessionContext). Lets a
   *  summoned turn inherit its steering group's access. */
  scopedCallerKey?: (agentId?: string) => string;
  /** See SessionContext.subagents. */
  subagents?: SubagentScope;
  /** See SessionContext.noteSandboxedCall. */
  noteCall?: (text: string) => void;
  /** On a sub-session only: the group whose memory folder is the task's own
   *  (`SessionContext.subsession.groupKey`; undefined: none). */
  taskGroup?: { key: string | undefined };
  /** Read-and-clear "the model's last message was dropped" flag. Undefined ⇒
   *  the nudge is not installed. */
  undeliveredReply?: () => boolean;
  /** Install the global PostToolUse redactor for known credential values. */
  credentialBroker?: boolean;
  /** The todo store directory; when set, direct writes into it are denied on
   *  every session (todo-store-guard.ts). */
  todosDir?: () => string;
  /** Tomo's database; when set, direct writes to it are denied on every
   *  session (db-guard.ts). */
  dbPath?: () => string;
  /** Per-call reason to deny a background launch (pending compact), or null. */
  backgroundLaunchDenial?: () => string | null;
  /** Per-call reason to deny a new background subagent (high context), or null. */
  spawnDenial?: () => string | null;
  /** Called from a PostCompact hook (spawn-gate.ts compactedHooks). */
  onCompacted?: () => void;
  /** Per-SendMessage reason to deny a resume (the resume cap), or null. */
  resumeGate?: (taskId: string) => string | null;
  /**
   * The session's own subagents, for the SendMessage gate
   * (cross-session-guard.ts). Absent: the gate is not installed (sessionHookArgs
   * always gives it).
   */
  crossSession?: { own: OwnSubagents; fromBefore?: (agentId: string) => boolean };
  /** A sub-session: memory and the workspace prompt files are read-only to it. */
  subsessionMemoryGuard?: boolean;
  /** A sub-session: its subagents may not call its task_* tools. Also on for
   *  any task session key. */
  subagentTaskToolGuard?: boolean;
  /** Every other session: memory Markdown is written by the memory tools only
   *  (memory-store-guard.ts). The mode is read per call. */
  memoryStoreGuard?: () => MemoryStoreGuardMode;
}

/**
 * What this session installs, in order: the tool gates (each one `PreToolUse`
 * entry with one hook) and, among them, the hooks that are not gates
 * (`PostToolUse`, `PostToolBatch`, `PostCompact`). The CLI runs every hook and
 * combines their answers (a refusal from any wins, the last `updatedInput` is
 * kept). Exported for tests.
 */
export function installedHooks(args: BuildHooksArgs): InstalledHooks[] {
  const installed: InstalledHooks[] = [];
  const install = (name: string, hooks: Record<string, unknown>) => { installed.push({ name, hooks }); };
  if (args.credentialBroker) {
    install("credential-redaction", credentialRedactionHooks());
  }
  // Never on a task session: what it writes as text is not delivered to anyone
  // by design (it speaks through its task_* tools), so "your message did not
  // reach the user" is false there, and every block it drops would be nudged.
  if (args.undeliveredReply && !(args.sessionKey && isTaskSessionKey(args.sessionKey))) {
    install("undelivered-reply", undeliveredReplyHooks(args.undeliveredReply, args.sessionKey));
  }
  // Deny-only, and the one that learns whose a subagent is: the gates after it ask.
  if (args.subagents) {
    install("subagent-audience", subagentAudienceHooks(args.subagents));
    install("subagent-start", subagentStartHooks(args.subagents));
  }
  if (args.agentProfile) {
    install("agent-profile", agentProfileGuardHooks(args.sessionKey, args.agentProfile));
  }
  // Deny-only, like the todo guard below.
  if (args.backgroundLaunchDenial || args.spawnDenial) {
    install("background-launch", backgroundLaunchGuardHooks(args.sessionKey, args.backgroundLaunchDenial ?? (() => null), args.spawnDenial));
  }
  if (args.onCompacted) {
    install("compacted", compactedHooks(args.onCompacted));
  }
  // Deny-only, like the todo guard below.
  if (args.resumeGate) {
    install("resume", resumeGateHooks(args.resumeGate));
  }
  // Deny-only. sessionHookArgs asks for it on every session: SendMessage
  // reaches this session's own subagents and nothing else (cross-session-guard.ts).
  if (args.crossSession) {
    install("own-subagents", ownSubagentHooks(args.crossSession.own));
    install("cross-session", sendMessageTargetHooks(args.crossSession.own, args.crossSession.fromBefore));
  }
  // Deny-only, so its place before the private-memory guard costs nothing.
  if (args.todosDir) {
    install("todo-store", todoStoreGuardHooks(args.sessionKey, config.workspaceDir, args.todosDir));
  }
  // Deny-only, like the todo guard above.
  if (args.dbPath) {
    install("db", dbGuardHooks(args.sessionKey, config.workspaceDir, args.dbPath));
  }
  // Deny-only (or log-only in warn mode), like the todo guard above. Not on a
  // sub-session: its own guard below keeps it out of all of memory/. On a
  // private-memory-barred turn it denies in every mode.
  if (args.memoryStoreGuard && !args.subsessionMemoryGuard) {
    const bar = args.privateMemoryBar;
    install("memory-store", memoryStoreGuardHooks(args.sessionKey, config.workspaceDir, () => config.workspaceDir, args.memoryStoreGuard, (agentId) => bar?.(agentId) != null));
  }
  // Deny-only, like the todo guard above.
  if (args.subsessionMemoryGuard && args.sessionKey) {
    install("subsession-memory", subsessionMemoryGuardHooks(args.sessionKey, config.workspaceDir, config.workspaceDir));
  }
  // Deny-only: a task session's subagents never get its task_* tools (subagent-tool-guard.ts).
  if (args.subagentTaskToolGuard || (args.sessionKey && isTaskSessionKey(args.sessionKey))) {
    install("subagent-task-tools", subagentTaskToolGuardHooks(args.sessionKey ?? "task", TOMO_INTERNAL_MCP_NAME));
  }
  // The private-memory guard goes last: it returns `updatedInput` (the
  // `sandbox-exec` rewrite, private-memory-guard.ts), and when two PreToolUse
  // hooks both do, the CLI silently takes the last one (verified against the
  // SDK). A rewriting hook after it would drop the sandbox wrap, which fails
  // open. Deny precedence does not depend on order (a `deny` from any hook
  // wins), and every guard above is deny-only. `assertPrivateMemoryGateLast`
  // holds the list to it.
  if (args.privateMemoryBar) {
    install(PRIVATE_MEMORY_GATE, privateMemoryGuardHooks(
      args.sessionKey,
      args.privateMemoryBar,
      args.pluginDirs,
      args.groupAccess,
      args.scopedCallerKey,
      args.noteCall,
      args.taskGroup,
    ));
  }
  assertPrivateMemoryGateLast(installed);
  return installed;
}

/** Merge one producer's hooks into the accumulator per event, concatenating
 *  the matcher arrays. A plain `Object.assign` would replace a whole event key,
 *  so of two producers of the same event (two PreToolUse guards) the first
 *  would be silently dropped. Exported for tests. */
export function mergeHooks(
  into: Record<string, unknown[]>,
  from: Record<string, unknown>,
): Record<string, unknown[]> {
  for (const [event, entries] of Object.entries(from)) {
    if (!Array.isArray(entries)) continue;
    into[event] = [...(into[event] ?? []), ...entries];
  }
  return into;
}

/**
 * The global literal-value redactor: replaces any tool's output (Bash, Read,
 * MCP, subagent results alike) when it contains a credential the broker
 * stored, before the model or the session file gets it. It is what keeps a
 * value the agent reads with `$(security find-generic-password … -w)` from
 * reaching the transcript when a command echoes it. Literal only, and
 * successful calls only: the CLI cannot rewrite a failed tool's output, so a
 * Bash command that prints a value and then exits non-zero is not scrubbed
 * (pinned in tests/e2e/credential-hooks.e2e.ts). No matcher, so every tool.
 */
export function credentialRedactionHooks() {
  return {
    PostToolUse: [{
      // Blocking adds a failure notice for the model, but it does not replace
      // the output: with the SDK this was written against, a PostToolUse
      // callback that throws under "block" still delivers the original tool
      // result. So the callback itself must not throw past its own withhold
      // path; this is the backstop for anything that escapes it.
      onFailure: "block" as const,
      hooks: [async (input: { tool_input?: unknown; tool_response?: unknown }) => {
        // Not ready (a restart could not load the stored values yet): retry,
        // with backoff and a cap; still not ready, withhold every output. A
        // value that is not registered yet passes the literal match, and it can
        // arrive through any command (written to a file by one, read back by
        // the next), so the command's input is no guide.
        const ready = await waitForRedaction();
        let rewritten: unknown;
        try {
          if (ready) {
            rewritten = scrubDeep(input.tool_response);
          } else {
            log.warn("Withheld a tool result: credential redaction is not ready");
            rewritten = withholdDeep(input.tool_response);
          }
        } catch (err) {
          // Fail closed: an output that could not be checked is not passed through.
          log.warn({ err }, "Withheld a tool result: credential redaction failed");
          rewritten = withholdDeep(input.tool_response);
        }
        // withholdDeep never throws, but it puts the notice in place of a node
        // it cannot walk; for an object output that is a bare string at the
        // top, which a built-in tool's schema rejects (the CLI would then keep
        // the original), so use the fixed replacement instead.
        if (rewritten === WITHHELD_OUTPUT && typeof input.tool_response === "object" && input.tool_response !== null) {
          rewritten = withheldFallbackOutput();
        }
        if (rewritten === input.tool_response) return {};
        return {
          hookSpecificOutput: {
            hookEventName: "PostToolUse" as const,
            updatedToolOutput: rewritten,
          },
        };
      }],
    }],
  };
}

/**
 * What the model is told when its previous message was dropped. Reaches it
 * with the next request, after the tool batch that followed the dropped block.
 *
 * The words matter: this asks for a message to the user, and nothing else. It
 * must not name where the dropped words were written, nor ask for them back
 * word for word: a request to reproduce reasoning in the reply is what the
 * API refuses as `reasoning_extraction`.
 */
export const UNDELIVERED_REPLY_NOTICE =
  "Your last message did not reach the user. " +
  "If there is something they should hear, write it now as your reply. " +
  "If there is nothing to tell them, carry on.";

/** The same, for a turn that ended on a dropped message (the restate turn's prompt). */
export const UNDELIVERED_REPLY_TURN_END_NOTICE =
  "Your last turn ended without a message reaching the user. " +
  "If there is something they should hear, write it now as your reply. " +
  "If there is nothing to tell them, reply NO_REPLY.";

/**
 * A PostToolBatch hook that fires only when the session reports a dropped
 * reply. With `showThinking` off a non-empty thinking block is dropped rather
 * than delivered (live-session.ts header), and every such block seen sat
 * directly before a tool call, so the batch that follows is the earliest point
 * the model can be told, and the next request the one that can repair it. `read()` is read-and-clear on the session
 * side, so the notice goes out once per episode. A block dropped with no tool
 * call after it is not reached here; that is the turn-end path's problem.
 */
function undeliveredReplyHooks(read: () => boolean, sessionKey?: string) {
  return {
    PostToolBatch: [{
      hooks: [async () => {
        if (!read()) return {};
        log.info({ key: sessionKey }, "undelivered reply: telling the model its message did not reach the user");
        return {
          hookSpecificOutput: {
            hookEventName: "PostToolBatch" as const,
            additionalContext: UNDELIVERED_REPLY_NOTICE,
          },
        };
      }],
    }],
  };
}

