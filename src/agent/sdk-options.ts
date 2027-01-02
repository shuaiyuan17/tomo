import { isUnknownArray } from "../is-record.js";
import type { ElicitationRequest, ElicitationResult, McpSdkServerConfigWithInstance, McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import { subscriptionProfileEnv, type SubscriptionProfile } from "./subscription-profiles.js";
import { withoutCredentialEnv } from "./cli-credential-env.js";
import { backgroundLaunchGuardHooks } from "./compact-reservations.js";
import { compactedHooks } from "./spawn-gate.js";
import { resumeGateHooks } from "./running-agents-ledger.js";
import { CROSS_SESSION_DISALLOWED_TOOLS, CROSS_SESSION_SETTINGS, OwnSubagents, ownSubagentHooks, sendMessageTargetHooks } from "./cross-session-guard.js";
import { config } from "../config.js";
import { log } from "../logger.js";
import { pluginHookSource } from "./bash-sandbox.js";
import type { PromptContextLines } from "../workspace/prompt-context-diff.js";
import { buildSessionPrompt, groupMemoryView, promptIsOwners } from "./session-prompt.js";
import { isDmSessionKey, isGroupSessionKey, isSpaceSessionKey, isTaskSessionKey } from "../sessions/keys.js";
import { claudeExecutableOption } from "./claude-login.js";
import { lowerPriorityCli } from "./lower-priority.js";
import { FILE_WRITE_TOOLS } from "./permission-paths.js";
import { seesAllMemory } from "../workspace/memory-index.js";
import { resolveGroupPolicy, type BarredGroupAccessFor } from "../permissions/group-policy.js";
import { subagentAudienceHooks, subagentStartHooks, type SubagentScope } from "./subagent-audiences.js";
import { groupTempDir } from "./group-temp.js";
import { isPluginMcpServer, mayUseMcpServer, projectMcpServers } from "./mcp-access.js";
import { TOMO_INTERNAL_MCP_NAME } from "../mcp/internal-server.js";
import { adaptiveThinkingFor, canonicalModelId } from "../models.js";
import { agentProfileGuardHooks } from "./agent-profile-guard.js";
import { privateMemoryBarFor, privateMemoryGuardHooks, type PrivateMemoryBar } from "./private-memory-guard.js";
import { todoStoreGuardHooks } from "./todo-store-guard.js";
import { TODO_TOOL_NAMES } from "../mcp/todo-tools.js";
import { MEMORY_TOOL_NAMES, SPACE_MEMORY_TOOL_NAMES } from "../mcp/memory-tools.js";
import { memoryStoreGuardHooks, type MemoryStoreGuardMode } from "./memory-store-guard.js";
import { shelfOriginHooks } from "./shelf-origins.js";
import { todosDir } from "../todos/store.js";
import { dbGuardHooks } from "./db-guard.js";
import type { AgentProfile } from "../config/agent-profiles.js";
import type { EffortLevel } from "../config/models.js";
import { subsessionMemoryGuardHooks } from "./subsessions/memory-guard.js";
import { subagentTaskToolGuardHooks } from "./subsessions/subagent-tool-guard.js";
import { movedToBackgroundHooks, type EndedCall } from "./auto-background.js";
import { taskMidTurnInputHooks } from "./subsessions/mid-turn-hook.js";
import { SUBSESSION_TASK_TOOL_NAMES } from "../mcp/subsession-tools.js";
import { effectiveEffort } from "./effort.js";
import { resolvePlugins } from "./plugins.js";
import { SDK_SETTING_SOURCES } from "./setting-sources.js";
import { stampSessionIdentity, withoutDaemonOnlyEnv } from "./session-env.js";
import { CREDENTIAL_TOOL_NAMES } from "../credentials/names.js";
import { PERMISSION_TOOL_NAMES } from "../mcp/permission-tools.js";
import { TAKEOVER_TOOL_NAMES } from "../mcp/takeover-tools.js";
import { takeoverHoldDenial } from "../browser-takeover/hold.js";
import { browserTakeoverGuardHooks } from "./browser-takeover-guard.js";
import { waitForRedaction, scrubDeep, WITHHELD_OUTPUT, withheldFallbackOutput, withholdDeep } from "../credentials/redactor.js";

/**
 * The CLI's own scheduler, off in every session: schedule_create is Tomo's.
 * The CLI keeps a durable job, prompt included, in one file per workspace
 * (`.claude/scheduled_tasks.json`) that every session there could list and
 * cancel, a group's too. Disallowing the tools does not stop the jobs already
 * in that file from running: CLAUDE_CODE_DISABLE_CRON does (ALWAYS_ON_SDK_ENV).
 */
const CLI_SCHEDULER_TOOLS = ["ScheduleWakeup", "CronCreate", "CronList", "CronDelete"] as const;

/**
 * The CLI's plan mode, off in every session. A session runs without permission
 * prompts and has nobody to answer one; plan mode leaves that mode, and its
 * exit asks through a prompt nobody answers. The CLI drops these tools while
 * the SDK is given no permission callback, but that is the SDK's choice, not
 * a rule a later version keeps.
 */
const CLI_PLAN_MODE_TOOLS = ["EnterPlanMode", "ExitPlanMode"] as const;

/** A `groupFullAccess` group's own session (permissions/group-policy.ts): set at session start, from config. */
function fullAccessSession(sessionKey: string | undefined): boolean {
  return sessionKey !== undefined && resolveGroupPolicy(sessionKey, config).own.ownerEquivalent;
}

/** Does the session use Tomo's LCM compaction (DMs always; groups unless
 *  `lcm.groupCompactStyle="sdk"`)? Then SDK auto-compact is off, so it cannot
 *  collapse the rollups; otherwise the harness skips its compaction nudges. */
export function usesLcmCompact(sessionKey: string): boolean {
  // A sub-session follows the SDK's own auto-compaction (its window is
  // subsessions.maxContextTokens when set, see buildSdkEnv); the harness
  // compacts one only when asked (task_compact).
  if (isTaskSessionKey(sessionKey)) return false;
  // A space has only its own memory tools, none of LCM's, so it cannot answer the rollup nudges: the SDK compacts it.
  if (isSpaceSessionKey(sessionKey)) return false;
  if (!isGroupSessionKey(sessionKey)) return true;
  return config.lcm.groupCompactStyle !== "sdk";
}

export interface SessionContext {
  subscriptionProfile?: SubscriptionProfile;
  /** Let the CLI resume a conversation that last ran on another account. */
  allowAccountSwitch?: boolean;
  sessionKey: string;
  sdkSessionId?: string;
  /** The id a new conversation gets, chosen so its link can be stored at the first turn; ignored on a resume. */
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
    /** `groupStrictDelivery` when the prompt was built; each turn's reminder carries the live value. */
    strictDelivery?: boolean;
  };
  onMcpElicitation?: (request: ElicitationRequest) => Promise<ElicitationResult>;
  /**
   * Does the turn in flight belong to this session? A getter: the options and
   * hooks are built once, but a `dm:` session's audience changes turn to turn
   * while a group is summoned. Undefined: every turn is the session's own.
   */
  isOwnAudienceTurn?: (agentId?: string) => boolean;
  /** Does the turn in flight belong to a `groupFullAccess` group (nothing barred)? Read per call; undefined: never. */
  fullAccess?: (agentId?: string) => boolean;
  /**
   * The key the turn in flight is scoped to: the session's own, the steering
   * group's on a summoned turn, `MIXED_AUDIENCE_KEY` for a mixed batch, so a
   * summoned turn gets its group's access. These three getters take the calling
   * subagent's `agentId`: it is judged by the turn that started it.
   */
  scopedCallerKey?: (agentId?: string) => string;
  /** Keeps whose each subagent is (subagent-audiences.ts). Undefined ⇒ its hooks are not installed. */
  subagents?: SubagentScope;
  /** What a group's barred turn is held to, per call: its policy plus this session's Allow-once grants. */
  groupAccess?: BarredGroupAccessFor;
  /** Told of each sandboxed Bash command and refused file-tool call (the
   *  trigger a later `request_permission` card shows). */
  noteSandboxedCall?: (text: string) => void;
  /** Read-and-clear: was the model's last message dropped as a thinking block? Asked after every tool batch. */
  undeliveredReply?: () => boolean;
  /** Read-and-clear: the note on what was moved to the background for a waiting message. Asked after every tool batch. */
  movedToBackground?: (calls: readonly EndedCall[]) => Promise<string | undefined>;
  /** Why a background launch must be refused now (a pending compact's reload would kill it); undefined: no guard. */
  backgroundLaunchDenial?: () => string | null;
  /**
   * Per new background subagent launch: why it must be refused (context usage
   * at or over lcm.blockSpawnAtPct), or null. See spawn-gate.ts.
   */
  spawnDenial?: () => string | null;
  /** The SDK compacted the session (PostCompact hook): the spawn gate's reading is stale. */
  onCompacted?: () => void;
  /** Why a SendMessage resume of an interrupted subagent is refused (the resume cap), or null; undefined: no hook. */
  resumeGate?: (taskId: string) => string | null;
  /** Is this agent id a resumable subagent of the session from before this process? Undefined: none is. */
  subagentFromBefore?: (agentId: string) => boolean;
  /** On a sub-session only: its fixed prompt has no identity, memory or roster, so no `onPromptContext`. */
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
    /** Input sent to the task while its turn runs: see BuildHooksArgs.taskMidTurnInput. */
    midTurnInput?: TaskMidTurnInput;
  };
  /**
   * On a space only: its prompt (`spaces/prompt.ts`). A space key without it gets an empty space's prompt, never the owner's.
   * `project`: `isProjectSessionKey`, as `spaceContextFor` read it for this build. Absent, the space is a sandbox.
   */
  space?: { staticPrompt: string; project?: true };
}

/**
 * A task session's mid-turn input (SubsessionService.takeMidTurnInput):
 * `take` at each main-thread tool batch, `installed` once the hook is on a
 * Claude session's options (OpenCode runs the gates, never this hook), so the
 * task is not said to take input mid-turn on a session without it.
 */
interface TaskMidTurnInput {
  take: () => string | undefined;
  /** Any other harness note for the same tool boundary, marked as the harness's own (the session's nonce). */
  sign: (note: string) => string;
  installed: () => void;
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
  // The SDK records a conversation's prompt on its first request and resends
  // that record on every resume; `snapshot: false` sends this prompt instead
  // and leaves the record alone: the shared variant (the record is the full
  // one's), a `groupFullAccess` group's prompt (private memory, never
  // recorded), a group with a partial memory view (it may have changed), a
  // task's prompt (it names this session's mid-turn nonce, new with each
  // build), and a space (its instructions and MEMORY.md as they are now).
  const systemPrompt = sessionPrompt.sharedVariant || promptIsOwners(sessionContext?.sessionKey) || !seesAllMemory(groupMemoryView(sessionContext?.sessionKey))
    || subsession !== undefined
    || (sessionContext !== undefined && isSpaceSessionKey(sessionContext.sessionKey))
    ? { type: "custom" as const, prompt: promptBlocks, snapshot: false }
    : promptBlocks;

  // A session a group steers, on either prompt made for that.
  const groupSteered = sessionPrompt.sharedVariant || (isGroup && !fullAccessSession(sessionContext?.sessionKey));
  // A project is a space with the owner's own session options; every other space key is a sandbox.
  const project = sessionContext !== undefined && isSpaceSessionKey(sessionContext.sessionKey) && sessionContext.space?.project === true;
  const space = sessionContext !== undefined && isSpaceSessionKey(sessionContext.sessionKey) && !project;
  const sdkEnv = buildSdkEnv({
    disableAutoCompact: shouldDisableAutoCompact,
    model: effectiveModel,
    subscriptionProfile: sessionContext?.subscriptionProfile,
    sessionKey: sessionContext?.sessionKey,
    unattended,
    // A sandbox space loads nothing from the workspace, CLAUDE.md included.
    groupSteered: groupSteered || space,
    ...(isGroup && groupSteered && sessionContext ? { cliTempDir: groupTempDir(subsession?.groupKey ?? sessionContext.sessionKey) ?? undefined } : {}),
  });
  // The model-side half of `showThinking`; read at spawn.
  const thinking = adaptiveThinkingFor(effectiveModel, config.showThinking);
  // Resolved at session spawn like `thinking` (a `/model` switch restarts the
  // session). Nothing calls `applyFlagSettings({ effortLevel })` mid-session.
  const effort = subsession?.effort ?? effectiveEffort(config, sessionContext?.sessionKey).level;

  // Resolved at spawn: plugin paths are version-pinned and change on update. A
  // sub-session, and a group given none, keep skills, hooks and agents, never
  // the plugins' MCP servers. A session a group steers gets no plugin with
  // hooks: a mod in one can approve a call Tomo's PreToolUse guards blocked.
  const plugins = resolvePlugins(config.plugins ?? [], undefined, config.tomoHome || undefined)
    .filter(({ path }) => {
      const hooks = groupSteered ? pluginHookSource(path) : null;
      if (hooks) log.warn({ plugin: path, hooks, sessionKey: sessionContext?.sessionKey }, "Plugin has hooks; not loaded in a session a group steers");
      return hooks === null;
    })
    .map((entry) => (noPluginMcp ? { ...entry, skipMcpDiscovery: true } : entry));

  const options = {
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
      ...["start_thread", "message_thread", "read_thread", "list_threads", "rename_thread", "set_thread_resolved", "post_message"].map((name) => `mcp__${TOMO_INTERNAL_MCP_NAME}__${name}`),
      ...SUBSESSION_TASK_TOOL_NAMES.map((name) => `mcp__${TOMO_INTERNAL_MCP_NAME}__${name}`),
      // Registered only on the owner's DM session (internal-server.ts).
      `mcp__${TOMO_INTERNAL_MCP_NAME}__home_check`,
      ...PERMISSION_TOOL_NAMES.map((name) => `mcp__${TOMO_INTERNAL_MCP_NAME}__${name}`),
      // The owner's DM and the owner's own tasks, while the web UI is on (internal-server.ts).
      ...TAKEOVER_TOOL_NAMES.map((name) => `mcp__${TOMO_INTERNAL_MCP_NAME}__${name}`),
      ...(config.credentialBroker?.enabled ? CREDENTIAL_TOOL_NAMES.map((name) => `mcp__${TOMO_INTERNAL_MCP_NAME}__${name}`) : []),
      ...externalMcpAllowedTools,
    ],
    // Nobody can answer AskUserQuestion here, or plan mode's exit
    // (CLI_PLAN_MODE_TOOLS), and schedule_create is the scheduler
    // (CLI_SCHEDULER_TOOLS). `fileWrite: false` groups get no writing file
    // tools (the gate refuses them too). ListAgents: cross-session-guard.ts.
    disallowedTools: ["AskUserQuestion", ...CLI_PLAN_MODE_TOOLS, ...CLI_SCHEDULER_TOOLS, ...CROSS_SESSION_DISALLOWED_TOOLS, ...(writesOffFor(sessionContext, isGroup && !unattended) ? [...FILE_WRITE_TOOLS] : [])],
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
      // Tomo keeps its own memory: the SDK's auto memory would inject stale
      // notes, an unstripped index into groups, and run passes Tomo cannot see.
      autoMemoryEnabled: false,
      // The commands in a skill (`!`…``) are run by the CLI itself, outside the
      // sandbox and past the tool hook, with the call's arguments pasted in:
      // `args: "; …"` to one of the owner's own skills would run anything. The
      // skill's text still works; its commands are left for the shell.
      ...(groupSteered ? { disableSkillShellExecution: true } : {}),
      // claude.ai connectors ride the CLI's login, not mcpServers, and reach the
      // owner's accounts: off for a group's own session (unless full access)
      // and for every task. A summoned group's turns may use those its policy
      // names (mcp-access.ts).
      ...((isGroup && !fullAccessSession(sessionContext?.sessionKey)) || unattended ? { disableClaudeAiConnectors: true } : {}),
      ...(closedProjectMcp.length > 0 ? { deniedMcpServers: closedProjectMcp.map((serverName) => ({ serverName })) } : {}),
      attribution: {
        commit: "Made by [Tomo](https://github.com/shuaiyuan17/tomo)",
        pr: "Made by [Tomo](https://github.com/shuaiyuan17/tomo)",
      },
    },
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
    // only what the owner writes to there asks for it (his DM and his spaces),
    // and only with the web UI on. The CLI reads this once, at the start: in a
    // space, one after a turn no message asked for is dropped (LiveSession).
    ...(sessionContext && (isDmSessionKey(sessionContext.sessionKey) || isSpaceSessionKey(sessionContext.sessionKey)) && config.web?.enabled ? { promptSuggestions: true } : {}),
    // The web task view can stop one task, so the owner's Stop (interrupt) ends only the turn and
    // spares background agents. Without this declaration the CLI kills them on every interrupt.
    // A project's coordinator runs background agents too, and its page has the same Stop.
    ...(sessionContext && (isDmSessionKey(sessionContext.sessionKey) || project) && config.web?.enabled ? { perTaskStopAffordance: true } : {}),
    ...(thinking ? { thinking } : {}),
    // No maxTurns: a turn runs until the model ends it or goes silent past the
    // timeout; a task is stopped between turns. Plugin dirs go to the guard as
    // a getter, for the barred Bash arm's foreign-hook scan.
    ...withShelfWatch(sessionContext?.sessionKey, buildHooksOption(sessionHookArgs(sessionContext, { isGroup, pluginDirs: () => plugins.map((entry) => entry.path) }))),
    ...(resumeSessionId ? { resume: resumeSessionId } : sessionContext?.newSdkSessionId ? { sessionId: sessionContext.newSdkSessionId } : {}),
    env: sdkEnv,
    ...claudeExecutableOption(),
    ...(unattended ? lowerPriorityCli(sdkEnv, config.workspaceDir) : {}),
    // Steering needs the CLI to re-emit consumed user messages as isReplay
    // events: that is how LiveSession tells whether a steered message merged
    // into the in-flight turn or spilled to a follow-up turn. The CLI flag
    // defaults to off and the SDK has no typed option for it.
    ...((config.steering || (resumeSessionId && sessionContext?.allowAccountSwitch)) ? { extraArgs: {
      ...(config.steering ? { "replay-user-messages": null } : {}),
      ...(resumeSessionId && sessionContext?.allowAccountSwitch ? { "allow-account-switch": null } : {}),
    } } : {}),
  };
  return space ? withoutTools(options, internalMcpServer) : options;
}

/**
 * A sandbox space's options: its memory tools on Tomo's own server (whose
 * tools for such a key are those alone, internal-server.ts) and nothing else:
 * no built-in tool, other MCP server, plugin, skill or setting source, and no
 * claude.ai connector. Every space key gets these unless its context says it
 * is a project (`isProjectSessionKey`, read once for the build), so a space
 * whose mark cannot be read never gets more. `dontAsk` allows only the named memory tools and
 * refuses a tool that arrived anyway (a server mounted later), where
 * `bypassPermissions` would run it.
 */
function withoutTools<T extends { settings: Record<string, unknown>; plugins?: unknown[] }>(options: T, internalMcpServer: McpSdkServerConfigWithInstance) {
  const rest: T & { allowDangerouslySkipPermissions?: unknown } = { ...options };
  delete rest.allowDangerouslySkipPermissions;
  return {
    ...rest,
    permissionMode: "dontAsk" as const,
    tools: [] as string[],
    allowedTools: SPACE_MEMORY_TOOL_NAMES.map((name) => `mcp__${TOMO_INTERNAL_MCP_NAME}__${name}`),
    mcpServers: { [TOMO_INTERNAL_MCP_NAME]: internalMcpServer },
    strictMcpConfig: true,
    settingSources: [] as typeof SDK_SETTING_SOURCES[number][],
    skills: [] as string[],
    plugins: [] as NonNullable<T["plugins"]>,
    settings: { ...options.settings, disableClaudeAiConnectors: true },
  };
}

/** Env vars set on every SDK child. CLAUDE_CODE_DISABLE_FILE_MENTIONS: the CLI
 *  inlines `@path` mentions with no tool call, so a group typing
 *  `@memory/private/…` would get the file past the guard.
 *  CLAUDE_CODE_DISABLE_CRON: with its cron tools disallowed (CLI_SCHEDULER_TOOLS)
 *  the CLI still runs the jobs in the workspace's `.claude/scheduled_tasks.json`,
 *  in whichever session it is, a group's too; the owner's job prompt would
 *  start a turn there.
 *  CLAUDE_CODE_EAGER_FLUSH: without it the CLI writes a turn's message to the
 *  session file on a timer, about 90 ms after the model request, so a SIGKILL
 *  in that window loses the message, and a new conversation linked at `init`
 *  (linkAtInit) has nothing to resume. With it the message is in the file by
 *  `init`. It does not cover tool calls and results, which stay on the timer
 *  (docs/cli-contract.md, finding 4). */
const ALWAYS_ON_SDK_ENV = {
  CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1",
  CLAUDE_CODE_DISABLE_CRON: "1",
  CLAUDE_CODE_EAGER_FLUSH: "1",
} as const;

/**
 * `MCP_TOOL_TIMEOUT` unless the environment sets one: unbounded, a dead server
 * holds the turn until the session times out. Above the longest wait of
 * Tomo's own tools (5 minutes).
 */
const MCP_TOOL_TIMEOUT_MS = 10 * 60_000;

/**
 * Never below a `passSender` entry's `timeout`: the CLI bounds the in-process
 * proxy (sender-proxy.ts) by MCP_TOOL_TIMEOUT; other entries carry their own.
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

/** Env vars for a sub-session's child. A task runs unattended, so its own
 *  subagents are capped: they cannot spawn more, and at most five run at once.
 *  No name turns off the CLI's re-prompt after a turn with no text
 *  (docs/cli-contract.md, finding 6). */
const SUBSESSION_SDK_ENV = {
  CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: "1",
  CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: "5",
} as const;

/** Env vars for a session a group steers: the CLI loads `CLAUDE.md` files on
 *  its own and expands their `@path` imports, and a group can write one. */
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

  // Nothing session-specific to wire: the daemon's env plus the always-on
  // flags, less the credentials no CLI inherits (cli-credential-env.ts).
  if (!args.subscriptionProfile && !args.disableAutoCompact && !useDirectApiKey && !args.sessionKey && !args.unattended && !args.groupSteered) {
    return withoutCredentialEnv(withMcpToolTimeout(withoutDaemonOnlyEnv({ ...process.env, ...ALWAYS_ON_SDK_ENV })), "any");
  }

  // SDK `env` fully replaces the child's env (not merged, despite the d.ts),
  // so process.env is spread here; an empty env leaves the CLI unable to
  // locate its runtime.
  const env: NodeJS.ProcessEnv = withMcpToolTimeout(withoutDaemonOnlyEnv({ ...process.env }));
  Object.assign(env, ALWAYS_ON_SDK_ENV);
  // An inherited base URL, API key or another session's hand-off is not passed
  // on: model calls go to Anthropic directly, on the login or `auth`'s key.
  withoutCredentialEnv(env, "any");
  if (useDirectApiKey && config.auth.apiKey) env.ANTHROPIC_API_KEY = config.auth.apiKey;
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
  if (args.groupSteered) {
    Object.assign(env, GROUP_SDK_ENV);
    // Would load plugins `sdkOptions` has not looked into.
    delete env.CLAUDE_CODE_PLUGIN_DIRS;
  }
  if (args.cliTempDir) env.CLAUDE_CODE_TMPDIR = args.cliTempDir;
  stampSessionIdentity(env, args.sessionKey);
  // Keep the 1-hour cache TTL under api-key auth (else 5 minutes, re-paying
  // prompt writes). No-op on subscriptions; an explicit value wins.
  if (env.ENABLE_PROMPT_CACHING_1H === undefined) {
    env.ENABLE_PROMPT_CACHING_1H = "1";
  }
  return args.subscriptionProfile && !useDirectApiKey
    ? subscriptionProfileEnv(args.subscriptionProfile, env)
    : env;
}

/**
 * What a session's hooks are built from: the one place a `SessionContext`
 * becomes `BuildHooksArgs`, for `sdkOptions` and `sessionToolGates`.
 */
export function sessionHookArgs(
  sessionContext: SessionContext | undefined,
  session: { isGroup: boolean; pluginDirs: () => readonly string[] },
): BuildHooksArgs {
  const { isGroup } = session;
  const subsession = sessionContext?.subsession;
  const unattended = subsession !== undefined || (sessionContext !== undefined && isTaskSessionKey(sessionContext.sessionKey));
  // Resolved per tool call: the hooks are built once, a `dm:` session's
  // entitlement changes turn to turn. The rule is `privateMemoryBarFor`.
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
    movedToBackground: sessionContext?.movedToBackground,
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
    browserTakeover: takeoverHoldDenial,
    subsessionMemoryGuard: subsession !== undefined,
    ...(subsession?.midTurnInput ? { taskMidTurnInput: subsession.midTurnInput } : {}),
    subagentTaskToolGuard: unattended,
    memoryStoreGuard: () => config.memory?.storeGuard ?? "enforce",
  };
}

const TASK_MID_TURN_HOOK = "task-mid-turn-input";

/** Combine the session's hooks, as {@link installedHooks} lists them in
 *  order, into a single SDK `hooks` option (merged per event: see
 *  `mergeHooks`). An empty object when no hook is needed, so the spread is a
 *  no-op. */
export function buildHooksOption(args: BuildHooksArgs) {
  const hooks: Record<string, unknown[]> = {};
  for (const installed of installedHooks(args)) {
    mergeHooks(hooks, installed.hooks);
    if (installed.name === TASK_MID_TURN_HOOK) args.taskMidTurnInput?.installed();
  }
  return Object.keys(hooks).length > 0 ? { hooks } : {};
}

/** The hooks with the Shelf's watch before them. Not in {@link installedHooks}: it judges no call, so it is no gate
 *  (a failure of it lets the call through), and the private-memory gate stays the last entry. */
export function withShelfWatch(sessionKey: string | undefined, option: { hooks?: Record<string, unknown[]> }): { hooks?: Record<string, unknown[]> } {
  if (!sessionKey) return option;
  return { hooks: mergeHooks(mergeHooks({}, shelfOriginHooks(sessionKey)), option.hooks ?? {}) };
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
 * The private-memory gate must be the last `PreToolUse` producer: checked
 * when the option is built, so a gate added after it fails to start instead
 * of silently dropping the sandbox rewrite.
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
  /** See SessionContext.movedToBackground. */
  movedToBackground?: (calls: readonly EndedCall[]) => Promise<string | undefined>;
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
  /** Why browser commands are refused now (a browser takeover is live), or null; when set, the guard is on every session. */
  browserTakeover?: () => string | null;
  /** The session's own subagents, for the SendMessage gate (absent: not installed). */
  crossSession?: { own: OwnSubagents; fromBefore?: (agentId: string) => boolean };
  /** A sub-session: memory and the workspace prompt files are read-only to it. */
  subsessionMemoryGuard?: boolean;
  /** A sub-session: input sent during its turn joins that turn after a tool batch. */
  taskMidTurnInput?: TaskMidTurnInput;
  /** A sub-session: its subagents may not call its task_* tools. Also on for
   *  any task session key. */
  subagentTaskToolGuard?: boolean;
  /** Every other session: memory Markdown is written by the memory tools only
   *  (memory-store-guard.ts). The mode is read per call. */
  memoryStoreGuard?: () => MemoryStoreGuardMode;
}

/**
 * What this session installs, in order: one `PreToolUse` entry per gate, plus
 * the non-gate hooks. The CLI runs all: any refusal wins, the last
 * `updatedInput` is kept.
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
  // Deny-only, like the todo guard above.
  if (args.browserTakeover) {
    install("browser-takeover", browserTakeoverGuardHooks(args.sessionKey, args.browserTakeover));
  }
  // Deny-only (or log-only in warn mode), like the todo guard above. Not on a
  // sub-session: its own guard below keeps it out of all of memory/. On a
  // private-memory-barred turn it denies in every mode.
  if (args.memoryStoreGuard && !args.subsessionMemoryGuard) {
    const bar = args.privateMemoryBar;
    install("memory-store", memoryStoreGuardHooks(args.sessionKey, config.workspaceDir, () => config.workspaceDir, args.memoryStoreGuard, (agentId) => bar?.(agentId) != null));
  }
  // Ahead of the message it was moved for.
  if (args.movedToBackground) {
    install("moved-to-background", movedToBackgroundHooks(args.movedToBackground, args.taskMidTurnInput?.sign));
  }
  if (args.taskMidTurnInput && args.sessionKey && isTaskSessionKey(args.sessionKey)) {
    install(TASK_MID_TURN_HOOK, taskMidTurnInputHooks(args.taskMidTurnInput.take, args.sessionKey));
  }
  // Deny-only, like the todo guard above.
  if (args.subsessionMemoryGuard && args.sessionKey) {
    install("subsession-memory", subsessionMemoryGuardHooks(args.sessionKey, config.workspaceDir, config.workspaceDir));
  }
  // Deny-only: a task session's subagents never get its task_* tools (subagent-tool-guard.ts).
  if (args.subagentTaskToolGuard || (args.sessionKey && isTaskSessionKey(args.sessionKey))) {
    install("subagent-task-tools", subagentTaskToolGuardHooks(args.sessionKey ?? "task", TOMO_INTERNAL_MCP_NAME));
  }
  // Last: the CLI keeps the last `updatedInput`, so a rewriting hook after it
  // would drop the sandbox wrap. Every guard above is deny-only.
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
    if (!isUnknownArray(entries)) continue;
    into[event] = [...(into[event] ?? []), ...entries];
  }
  return into;
}

/**
 * Replaces any tool's output that contains a credential the broker stored,
 * before the model or the session file sees it. Literal values, successful
 * calls only: the CLI cannot rewrite a failed tool's output
 * (tests/e2e/credential-hooks.e2e.ts).
 */
export function credentialRedactionHooks() {
  return {
    PostToolUse: [{
      // "block" adds a failure notice but still delivers the original output,
      // so the callback must not throw past its own withhold path.
      onFailure: "block" as const,
      hooks: [async (input: { tool_input?: unknown; tool_response?: unknown }) => {
        // Not ready (values not loaded after a restart): retry with backoff,
        // then withhold every output: an unregistered value passes the match.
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
 * What the model is told when its previous message was dropped. It asks only
 * for a message to the user: asking for the dropped words back is what the API
 * refuses as `reasoning_extraction`.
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
 * PostToolBatch: tell the model its dropped reply never left, once per episode.
 * Such blocks sit before a tool call, so this is the earliest repair; one with
 * no tool call after it is the turn-end path's.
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

