import { formatDateTime, joinText, ownerT, type OwnerText } from "./i18n/index.js";
import { errorDetail, mcpOAuthNextStep } from "./i18n/error-detail.js";
import type { Channel, ChannelFaultNotice, IncomingMessage, MessageReaction, StopTyping, StopTypingOptions } from "./channels/types.js";
import type { AllDeps } from "./all-deps.js";
import type { CompactReservation } from "./lcm/background-gate.js";
import { forceCompactSession } from "./lcm/force-compact.js";
import { sdkForceSummarizer } from "./lcm/force-summarizer.js";
import { ForceCompactor, type ForceCompactorDeps } from "./agent/force-compactor.js";
import { config, CONFIG_BACKUP_PATH, CONFIG_PATH, RESTART_REASON_FILE } from "./config.js";
import { buildIdentityPrompt, promptContextSnapshot, setMemoryGroupLabels } from "./workspace/index.js";
import { groupMemoryDir, seesAllMemory } from "./workspace/memory-index.js";
import { SessionStore } from "./sessions/index.js";
import type { TranscriptRecall } from "./sessions/store.js";
import { groupRecallSourcesOf, type RecallGroupSource } from "./mcp/recall-tools.js";
import type { ReplyTarget, SessionMessage, UsageBaseline } from "./sessions/types.js";
import {
  isGroupSessionKey,
  isDmSessionKey,
  dmIdentityFromSessionKey,
  parseRawSessionKey,
  privateReplyTargetFromSessionKey,
  replyTargetFromRawSessionKey,
  isTaskSessionKey,
  taskIdFromSessionKey,
  taskSessionKey,
} from "./sessions/keys.js";
import { SubsessionService, type TaskTurnOutcome } from "./agent/subsessions/service.js";
import type { SubsessionServiceDeps, TaskOpencodeDeps } from "./agent/subsessions/service-types.js";
import type { RuntimeTool } from "./runtime/types.js";
import type { TurnFailure } from "./agent/subsessions/failure.js";
import { SubsessionWakes } from "./agent/subsessions/wakes.js";
import { openTaskLines } from "./agent/subsessions/commands.js";
import { TaskOwnerRouting } from "./agent/subsessions/owner-routing.js";
import { InboxReplay } from "./agent/inbound-replay.js";
export { interruptedNoteChunks } from "./agent/inbound-replay.js";
import { SubsessionStore } from "./agent/subsessions/store.js";
import { openedPullRequests } from "./agent/subsessions/pull-request-refs.js";
import { PullRequestClient } from "./agent/subsessions/pull-request-client.js";
import { PullRequestWatch } from "./agent/subsessions/pull-request-watch.js";
import { subsessionDetail, subsessionList, subsessionSearch, subsessionView, type SubsessionLive } from "./web/subsessions-view.js";
import { resolveModelName } from "./models.js";
import { chooseRuntime, type RuntimeChoice, type RuntimeChoiceInput } from "./runtime/select.js";
import { isListedProviderModel, isProviderModelId } from "./runtime/model-ref.js";
import { buildOpencodeRequest, OpencodeHostService, opencodeContextNotice, opencodeErrorFor } from "./agent/opencode-wiring.js";
import { OpencodeContextNudger } from "./agent/opencode-context-nudger.js";
import type { SubsessionRecord } from "./agent/subsessions/types.js";
import type { WebSubsessionAccess } from "./channels/web.js";
import { voiceReplyNote, type VoiceReplier } from "./voice/reply.js";
import { groupMemoryView, promptIsOwners } from "./agent/session-prompt.js";
import { buildSubsessionPrompt } from "./agent/subsessions/prompt.js";
import { createManagedBackend, managedReady, managedRepo } from "./agent/managed/wiring.js";
import { acpPlaceNow, createAcpBackend, removeAcpScratchNow } from "./agent/acp/wiring.js";
import type { AcpBackend } from "./agent/acp/backend.js";
import { createTaskBridgeHost } from "./agent/acp/task-bridge-wiring.js";
import type { TaskBridgeHost } from "./agent/acp/task-bridge-server.js";
import type { RepoSpawn } from "./agent/managed/repos.js";
import { createTaskCronLink } from "./agent/subsessions/cron-link.js";
import { EFFORT_LEVELS, type EffortLevel } from "./config.js";
import { UNDELIVERED_REPLY_TURN_END_NOTICE, type SessionContext } from "./agent/sdk-options.js";
import { privateMemoryBarFor } from "./agent/permissions.js";
import { assessGroupPermission, attachmentBarredFor } from "./agent/private-memory-guard.js";
import { groupMcpNotice, groupMcpNoticePath, groupMcpNoticeSettled, settleGroupMcpNotice } from "./agent/group-mcp-notice.js";
import { isPluginMcpServer, mayUseMcpServer, projectMcpServers } from "./agent/mcp-access.js";
import { groupSpending, limitsOnly, resolveGroupPolicy, taskAccess, type BarredGroupAccess } from "./permissions/group-policy.js";
import { PermissionBroker, PermissionLedger, permissionLedgerPath, type PermissionAccess, type PermissionAssessment, type PermissionRequestView } from "./permissions/broker.js";
import { findGrant, grantForRequest, newGrantId, persistGroupGrant, revokeGroupGrant } from "./permissions/config-grants.js";
import { GroupPolicyWeb } from "./agent/group-policy-web.js";
import { GroupSandboxReload } from "./permissions/sandbox-reload.js";
import { OwnerRouter, type SessionResolution } from "./router.js";
import { ignoredAllowlistDmEntries, isOwnerHandle, ownerSessionKey } from "./owner.js";
import { Doorbell, DOORBELL_CHANNEL_NAME, DOORBELL_SHUTDOWN_TIMEOUT_MS, type DeliveryTarget } from "./agent/doorbell.js";
import { BlockedInboundLog, redactChatIdForLog } from "./agent/blocked-inbound-log.js";
import { IgnoredDmRecorder, ignoredDmsPath } from "./ignored-dms.js";
import {
  annotateSenderName,
  autoBindHandle,
  createPeopleSnapshot,
  findPersonByHandle,
  loadPeople,
  renderParticipantLabels,
  resolveSenderTimeZone,
  type PeopleSnapshot,
} from "./people.js";
import { SummonStore } from "./sessions/summon-store.js";
import { PauseStore } from "./sessions/pause-store.js";
import { buildTomoInternalTools, createTomoInternalMcpServer, ownerTaskToolCatalog } from "./mcp/internal-server.js";
import { SUBSESSION_SELF_TOOL_NAMES } from "./mcp/task-tool-names.js";
import { McpLoginError, McpOAuthManager, TOKEN_REFRESH_SWEEP_INTERVAL_MS, type McpLoginFailure } from "./mcp/oauth.js";
import { mcpConnectionStatusPath, seenMcpServerNames, writeMcpConnectionStatus } from "./mcp/connection-status-file.js";
import { mcpSecretLiterals } from "./mcp/external-config.js";
import { editMcpServers, type McpConfigEdit, type McpConfigEditResult } from "./mcp/config-edit.js";
import { MAX_MCP_TOOL_DESCRIPTION_CHARS, scrubMcpError, scrubMcpText, type McpConnection } from "./mcp/live-status.js";
import { log } from "./logger.js";
import { shortErrorMessage } from "./error-text.js";
import { startChannels } from "./agent/channel-starter.js";
import type { ChannelHealth } from "./startup-report.js";
import type { ShellCall } from "./runtime/session.js";
import { SteerDeclinedError, TurnInterruptedError, type QueryResult, type ReplyContext, type TurnRequest } from "./agent/live-session.js";
import { extractAttachments, isSilentReply } from "./agent/text-utils.js";
import { formatVisibleError } from "./agent/api-errors.js";
import { SubagentAudiences } from "./agent/subagent-audiences.js";
import { BUILT_IN_MCP_SERVER } from "./permissions/policy-config.js";
import { audienceOf, audienceSwitchNote, MIXED_AUDIENCE_KEY, TurnAudienceRegistry, type OwnerTurnMessage, type TurnOrigin, type TurnSender } from "./agent/audience.js";
import { InboundBatcher, type InboundItem } from "./agent/inbound-batcher.js";
import { RunningAgentsLedger } from "./agent/running-agents-ledger.js";
import { InterruptedAgentNotices } from "./agent/interrupted-agent-notices.js";
import { DeferredGroupTurns, DeferredTurnStore, type BackgroundTurn, type DeferredBackground, type DeferredTurn, type TurnEnd, type WaitingTurn } from "./agent/deferred-group-turns.js";
import { DurableInbox, LEGACY_INBOX_FILENAME } from "./agent/durable-inbox.js";
import { ChatCommandHandler, backupConfigFile, type ChatCommandDeps } from "./agent/commands.js";
import { boundCommandHandoff, isDetachableCommand } from "./agent/command-handoff.js";
import type { TaskBoard } from "./web/tasks.js";
import type { ToolCall } from "./runtime/tool-gate.js";
import { describeSessionModel, policyModel, switchSessionModel, type ModelSwitchOutcome } from "./agent/model-switch.js";
import { prepareSettledSessionRewind } from "./agent/settled-rewind.js";
import { RewindError } from "./agent/session-rewind.js";
import { SessionQueue } from "./agent/session-queue.js";
import { PendingNotesQueue } from "./agent/pending-notes-queue.js";
import { DeliveryPipeline, isAgentErrorResponse, deliveredEntry, failedDeliveryEntry } from "./agent/delivery-pipeline.js";
import { TurnRunner, type OwnerNoticeTarget, type RunWithRetryRequest, type ShutdownTurnEnd, type TurnRunnerDeps, type TurnSpec } from "./agent/turn-runner.js";
import { OwnerErrorNotifier } from "./agent/owner-error-notice.js";
import { formatGroupTag, stampSource } from "./agent/inbound-markers.js";
import { CredentialBroker } from "./credentials/broker.js";
import { captureChannelFor } from "./credentials/capture.js";
import { BrokerStateFile, KeychainBackend } from "./credentials/store.js";
import { redactionReady } from "./credentials/redactor.js";
import { createOrderedBlockTranscript, DELIVERY_FAILED_MARKER, SHUTDOWN_NOT_PROCESSED } from "./agent/block-transcript.js";
import { LiveSessionManager, type LiveSessionManagerDeps, type PromptVariantNeed } from "./agent/live-session-manager.js";
import { ProactiveSendService, type ProactiveSendDeps, type SendResult, type SessionCatalog } from "./agent/proactive-send.js";
import { appendToTomoEventBody, formatTomoEvent, isMemoryCheckNote, markOwnerAudience, markOwnerPrivate } from "./tomo-event.js";
import { forceSummaryLedgerRow, UsageLedger, triggerSnippet, type UsageLedgerRow, type UsageSource } from "./usage/ledger.js";
import { usageDataDir } from "./usage/dir.js";
import { ownerTimeZone } from "./usage/owner-zone.js";
import { GroupBudget } from "./agent/group-budget.js";
import { getSubscriptionProfileMonitor } from "./agent/subscription-profiles.js";
import { profileQuotaReading } from "./agent/profile-usage.js";
import { QuotaGateReader } from "./usage/limits-log.js";
import { consumeRestartReasonFile } from "./restart-reason.js";
import { watchBus } from "./watch/bus.js";
import type { WatchSessionInfo } from "./watch/protocol.js";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { PendingNotesNotice } from "./agent/pending-notes-notice.js";
import { withConfigLockSync } from "./config-file.js";
import { writeJsonAtomicSync } from "./fs-utils.js";
import { CONTINUITY_DELIVERY_NOTE } from "./continuity-defaults.js";
import type { CronTurnOptions, InboxTurnHooks, QueuedInboundWork, RewindOutcome, UserTurnRequest } from "./agent/agent-turn-types.js";
import { OwnerAdoption } from "./agent/owner-adoption.js";
import { ContextNudger } from "./agent/context-nudger.js";
import { RestartCoordinator, type RestartCoordinatorDeps } from "./agent/restart-coordinator.js";
import { OwnerNotices } from "./agent/owner-notices.js";
import { oauthLabel, type McpOAuthLabel } from "./mcp/status-merge.js";
import { McpAuthPrompts } from "./agent/mcp-auth-prompts.js";
import { memoryHistoryDir, sweepMemoryHistory } from "./memory/history.js";
import { pruneMemoryLedgerText } from "./memory/ledger.js";
import { clearUrgentMemoryChecksNotified, pruneMemoryCheckText } from "./memory/checks.js";
import { MemoryRuns, SKIP_FORCED_COMPACTION } from "./memory/runs.js";
import { sharedTomoDb } from "./db/index.js";
import { archiveImageStripStatePath } from "./sessions/archive-image-strip.js";
import { startArchiveImageStripSweep, type ArchiveImageStripSweep } from "./sessions/archive-image-strip-sweep.js";
import { diskPressure } from "./disk-guard.js";

/** How often expired memory versions are swept (also once at start). */
const MEMORY_HISTORY_SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;

export type { SendResult, SessionCatalog } from "./agent/proactive-send.js";

/**
 * Deadlines for the two channel-side shutdown steps. Both exist because
 * `start.ts` cannot call `process.exit()` until `stop()` resolves, so an
 * unbounded await here is a daemon that will not die: `quiesce` waits on
 * attachment IO and a network download, and `teardown` waits on grammY's final
 * `getUpdates`, whose own client timeout defaults to 500 seconds.
 */
const CHANNEL_QUIESCE_TIMEOUT_MS = 10_000;
/**
 * How long shutdown waits for an in-flight OAuth refresh sweep. A token
 * exchange is one HTTP round-trip; anything slower is a hung endpoint we
 * should not hold the daemon open for.
 */
const MCP_SWEEP_SHUTDOWN_TIMEOUT_MS = 3_000;
/** The channel `teardown` deadline: the second step described above `CHANNEL_QUIESCE_TIMEOUT_MS`. */
const CHANNEL_TEARDOWN_TIMEOUT_MS = 10_000;
/** How long shutdown waits for queued usage-ledger rows (local appends). */
const USAGE_LEDGER_SHUTDOWN_TIMEOUT_MS = 2_000;
/**
 * How long shutdown waits for an aborted /rewind to wind down. Abort is
 * honoured between steps, so this only covers one step already in flight
 * (a fork or transcript read); a stall past it is abandoned, never published.
 */
const REWIND_SHUTDOWN_TIMEOUT_MS = 3_000;
/** How long shutdown waits for the OpenCode host to close (its sessions are closed before). */
const OPENCODE_SHUTDOWN_TIMEOUT_MS = 3_000;

/** A task's owning scope for the runtime selector: a `groupFullAccess` group's counts as the owner's (permissions/group-policy.ts). */
function taskParentScope(parentKey: string): { parentKey: string; groupScope: boolean; ownerEquivalent?: true } {
  const full = resolveGroupPolicy(parentKey, config).own.ownerEquivalent;
  return { parentKey, groupScope: isGroupSessionKey(parentKey) && !full, ...(full ? { ownerEquivalent: true as const } : {}) };
}

/** config.json's `mcpServers`, or those of them named in `names`. */
function mcpServersNamed(names: readonly string[] | undefined): typeof config.mcpServers {
  const all = config.mcpServers ?? {};
  return names ? Object.fromEntries(Object.entries(all).filter(([name]) => names.includes(name))) : all;
}

/**
 * How long after start the full legacy-transcript migration status is logged
 * again.
 *
 * `settled`/`deferred` only mean something once keys have been touched, and at
 * start none have. Five minutes is past the inbound traffic that follows a
 * restart (the continuity turn, the restart notice, whatever was queued) without
 * being so late that an operator reading the log has moved on. A timer rather
 * than a "first N keys" counter because it needs no hook on the message path.
 */
const MIGRATION_STATUS_RELOG_MS = 5 * 60_000;

export { MESSAGE_WAKE_RETRY_BASE_MS, MESSAGE_WAKE_RETRY_CAP_MS } from "./agent/subsessions/wakes.js";

export class Agent {
  private channels: Channel[] = [];
  private channelHealthListener: ((channel: string, health: ChannelHealth) => void) | undefined;
  /** Null unless `credentialBroker.enabled`. Read by the internal MCP server. */
  readonly credentialBroker: CredentialBroker | null;
  /** `request_permission`: a sandboxed group asks the owner for a path. Read by the internal MCP server. */
  readonly permissionBroker: PermissionBroker;
  private sessions: SessionStore;
  private router: OwnerRouter;
  /** Made on the first ignored DM (it reads the file once). */
  private ignoredDms: IgnoredDmRecorder | null = null;
  /** Owner-facing, rate-limited trace of inbound messages the admission gate refused. */
  private readonly blockedInbound = new BlockedInboundLog(undefined, undefined,
    (channelName, chatId, at) => (this.ignoredDms ??= new IgnoredDmRecorder(ignoredDmsPath(config.tomoHome))).record(channelName, chatId, at));
  private sessionQueue = new SessionQueue();
  /** Per-key chain serializing /rewind (see rewindSession). */
  private rewinds = new Map<string, Promise<void>>();
  /** Rewinds in progress, awaited (bounded) by stop() after it aborts them. */
  private activeRewinds = new Set<Promise<unknown>>();
  /** Fired by stop(): rewinds stop between waits/attempts and discard their fork. */
  private readonly rewindAbort = new AbortController();
  /**
   * Inbound work that has been accepted by a channel but has not started its
   * per-session task yet. Unlike the generic SessionQueue tail, this retains
   * the messages themselves so shutdown can record them instead of merely
   * waiting for an arbitrary queued model turn.
   */
  private queuedInbound = new Map<symbol, QueuedInboundWork>();
  /** Set once `recordUnprocessedInbound` has swept `queuedInbound`. */
  private inboundDrained = false;
  /** Web requests whose turns are in flight per session. Several when owner
   *  browser input joined a running turn (#382); provider batching never
   *  steers into a session while this holds any. */
  private webRequestIds = new Map<string, Set<string>>();
  /** Turns in flight whose delivery the doorbell routed to the app (agent/doorbell.ts), per session. */
  private readonly routedTurns = new Map<string, number>();
  private batcher = new InboundBatcher({
    enqueueForSession: (key, task) => this.enqueueForSession(key, task),
    processInboundItems: (items, steer) => this.processInboundItems(items, steer),
    hasBusyLiveSession: (key) => this.liveSessionManager.isBusy(key),
    canSteerIntoSession: (key, items) => !this.webRequestIds.has(key) && !this.steerNeedsSharedPrompt(key, items)
      // A turn routed to the app delivers there: the owner's own message waits and gets a reply turn of its own.
      && !this.routedTurns.has(key)
      // Behind the group turns already waiting on this session, never past them.
      && !(this.deferredTurns.holdsSteers(key) && items.some((it) => it.message.isGroup ?? false)),
    enqueueInbound: (key, items) => this.enqueueInboundForSession(key, items),
  });
  /** Group turns waiting until the owner's session can be reloaded without their private context. */
  private readonly deferredTurns = new DeferredGroupTurns({
    readiness: (key) => this.liveSessionManager.sharedTurnReadiness(key),
    requeue: (key, turns, done) => this.requeueDeferredTurns(key, turns, done),
    tellWaiting: (_key, turns, never) => this.notifyOwner(never
      ? ownerT("notices")("group.waitingOwnerModel", this.deferredTurnsLabel(turns))
      : ownerT("notices")("group.waitingOwner", this.deferredTurnsLabel(turns))),
    giveUp: (key, turns) => this.giveUpDeferredTurns(key, turns),
    maxWaitMs: () => (config.inboxReplayMaxAgeMinutes || DEFAULT_DEFERRED_MAX_MINUTES) * 60_000,
    store: new DeferredTurnStore(config.dbPath),
  });
  private commands: ChatCommandHandler;
  /** The web Tasks panel's board, read by /tasks (unset while the web UI is off). */
  private taskSource: Pick<TaskBoard, "listFor"> | undefined;
  // /pause state: raw group keys whose inbound messages are dropped at receipt.
  private pauses: PauseStore;
  private usageLedger: UsageLedger;
  /** The sub-session quota gate's reading, with a usage read of its own when the samples go stale. */
  private quotaGate: QuotaGateReader;
  private modelOverrides = new Map<string, string>();
  /** The OpenCode runtime, made when the first session on it is built (agent/opencode-wiring.ts). */
  private readonly opencodeHost = new OpencodeHostService({
    // The owner's conversation and tasks run on it, and groups (whose tools are a subset by name), so theirs are the catalog.
    catalog: () => this.opencodeToolCatalog(),
    onContextBroken: (broken) => {
      void this.notifyOwner(opencodeContextNotice(broken)).catch((err) => log.warn({ err }, "Could not tell the owner about a broken OpenCode context record"));
    },
  });
  private readonly ownerAdoption: OwnerAdoption;
  private readonly contextNudger: ContextNudger;
  /** The context nudges of the owner's conversation while it runs on OpenCode. */
  private readonly opencodeNudger: OpencodeContextNudger;
  private readonly restarts: RestartCoordinator;
  /** Sub-sessions (long tasks in their own `task:` sessions); undefined while `subsessions.enabled` is off. */
  readonly subsessions: SubsessionService | undefined;
  /** Agent CLI tasks (backend acp): their agents and task bridges, ended at shutdown. */
  private acpTasks?: { backend: AcpBackend; bridges: TaskBridgeHost };
  /** Mirror notes and the silent turns that wake a session for its tasks' notes. */
  private readonly taskRouting = new TaskOwnerRouting({
    subsessions: () => this.subsessions,
    router: () => this.router,
    inbox: () => this.inbox,
    dispatchInbound: (channel, message, resolution, inboxId) => this.dispatchInbound(channel, message, resolution, inboxId),
  });
  private readonly inboxReplay = new InboxReplay({
    inbox: () => this.inbox,
    router: () => this.router,
    taskRouting: () => this.taskRouting,
    pendingNotesQueue: () => this.pendingNotesQueue,
    getChannel: (name) => this.getChannel(name),
    queuePendingNote: (sessionKey, note) => this.queuePendingNote(sessionKey, note),
    dispatchInbound: (channel, message, resolution, inboxId) => this.dispatchInbound(channel, message, resolution, inboxId),
    keepWaiting: (channel, message, resolution, inboxId, since) => {
      this.deferredTurns.add(resolution.sessionKey, {
        kind: "inbound", since, items: [{ channel, message, resolution, inboxId, userRecorded: true, deferredSince: since }],
        passive: this.isPassiveListenGroup(channel.name, message.chatId),
      }, false);
    },
    groupMessagesGivenUp: (key, messages, channelName) =>
      this.tellDeferredGivenUp(key, [...new Set(messages.map((m) => `${channelName}:${m.chatId}`))], messages.length, []),
    recordInboundItems: (pending, marker) => this.recordInboundItems(pending, marker),
  });
  private readonly interruptedNotices = new InterruptedAgentNotices({
    runningAgents: () => this.runningAgents,
    sessions: () => this.sessions,
    pendingNotesQueue: () => this.pendingNotesQueue,
    queuePendingNote: (sessionKey, note) => this.queuePendingNote(sessionKey, note),
    enqueueForSession: (sessionKey, task) => this.enqueueForSession(sessionKey, task),
    processContinuity: (prompt, key, audiences, turnKind, usageSource) => this.processContinuity(prompt, key, audiences, turnKind, usageSource).then(() => {}),
    notifyOwner: (text) => this.notifyOwner(text),
  });
  private readonly wakes = new SubsessionWakes({
    enqueue: (key, task) => this.enqueueForSession(key, task),
    subsessions: () => this.subsessions,
    isStopping: () => this.stopping,
    isOwnAudienceTurn: (key) => this.isOwnAudienceTurn(key),
    listActiveEntries: () => this.sessions.listActiveEntries(),
    runRelayTurn: (prompt, key, turnKind) => this.processContinuity(prompt, key, undefined, turnKind, "task-relay").then(() => {}),
  });
  private readonly ownerNotices: OwnerNotices;
  /** Groups' daily caps (`budget.dailyUsd`): their spend today, and what was said once over. */
  private readonly groupBudget: GroupBudget;
  private readonly sandboxReload = new GroupSandboxReload(CONFIG_PATH, config, (notice) => {
    const t = ownerT("permissions");
    this.sendNotification(notice.kind === "refused"
      ? t("policyRefused", { problems: notice.problems.slice(0, 5).join("\n") })
      : t("policyNeedsRestart", { groups: notice.groups.map((key) => this.sessions.getEntry(key)?.chatTitle || key).join(", ") }))
      .catch((err) => log.warn({ err }, "Could not tell the owner about groupPolicies"));
  });
  /** The web's group permissions page (agent/group-policy-web.ts). */
  readonly groupPolicyPage = new GroupPolicyWeb({
    configPath: CONFIG_PATH, backupPath: CONFIG_BACKUP_PATH, config, reload: this.sandboxReload,
    groups: () => this.sessions.listActiveEntries().map((entry) => ({ key: entry.channelKey, ...(entry.chatTitle ? { title: entry.chatTitle } : {}) })),
    liveServers: async () => (await this.liveSessionManager.readMcpStatuses()).flatMap(({ connections }) => (connections ?? []).map((c) => c.name)),
  });
  private readonly mcpAuthPrompts: McpAuthPrompts;
  private pendingNotesQueue: PendingNotesQueue;
  /**
   * Durable record of every accepted inbound message until a turn consumes
   * it (see DurableInbox). Undefined when `config.inbox` is off or the log
   * could not be opened — the in-memory path then runs exactly as before.
   */
  private inbox: DurableInbox | undefined;
  /** Subagents/background commands running per session, mirrored to disk (see running-agents-ledger.ts). */
  private runningAgents: RunningAgentsLedger | undefined;
  /** The harness compacting a full session itself (lcm.forceCompactAtPct / "Prompt is too long"). */
  private forceCompactor!: ForceCompactor;
  private detachRunningAgents: (() => void) | undefined;
  private detachTaskCompactions: (() => void) | undefined;
  /** Throttle for reportInboxFault's owner DM. */
  private lastInboxFaultNoticeAt = 0;
  private delivery: DeliveryPipeline;
  private turnRunner: TurnRunner;
  private liveSessionManager: LiveSessionManager;
  /**
   * Set the moment `stop()` begins. A deferred restart claimed after that
   * point would spawn a helper that brings the daemon straight back up — so
   * `tomo stop` on a session that had just asked for a restart would look like
   * it failed. Shutdown wins; the request is dropped, with a line saying so.
   */
  private stopping = false;
  /** Owner notices about a moved-aside pending notes file: sent once the channels are up. */
  private readonly pendingNotesNotice: PendingNotesNotice;
  /** End time of each session's last successful turn this process saw — the
   *  start of the range an owner notice suggests compacting. */
  private readonly lastGoodTurnAt = new Map<string, number>();
  /** Owner DMs for errors kept out of a chat (rate-limited). */
  private readonly ownerErrorNotifier = new OwnerErrorNotifier({
    send: (text, report) => this.ownerNotices.sendOwnerNotice(text, report.deliverTo),
    enabled: () => config.notifyOwnerOnSuppressedErrors !== false,
  });
  private proactive: ProactiveSendService;
  /** Where proactive messages to the owner go (config `proactiveDelivery`, agent/doorbell.ts). */
  private readonly doorbell = new Doorbell({
    mode: () => config.proactiveDelivery,
    appReady: () => {
      const web = this.getChannel("web") as (Channel & { ownerConversationServing?(): boolean }) | undefined;
      return web?.ownerConversationServing?.() === true;
    },
    pingText: () => ownerT("notices")("doorbellPing"),
  });
  // Last inbound audience per dm: session ("dm" or a raw group key). With
  // summoning, one session interleaves private and group traffic — this is
  // how the harness detects the hop and reminds the model the audience changed.
  private lastAudiences = new Map<string, string>();
  /** Which turns are live on which session — the basis for scoping MCP tools
   *  to the audience a turn actually came from. See TurnAudienceRegistry. */
  /** MCP calls the session's own thread made, by the CLI's id, until a `passSender` server asks (soleSender). */
  private readonly mainThreadCalls = new Map<string, Set<string>>();
  private turnAudiences = new TurnAudienceRegistry((key, audiences) => this.subagentAudiences.noteGroupTurn(key, audiences));
  /** Whose each subagent is: the turn's that started it, also once that turn is over. */
  private readonly subagentAudiences = new SubagentAudiences({
    path: join(config.tomoHome, "data", "subagent-audiences.json"),
    liveAudiences: (key) => this.turnAudiences.liveAudiences(key),
    ownerEquivalent: (groupKey) => resolveGroupPolicy(groupKey, config).own.ownerEquivalent,
  });
  private readonly mcpOAuthManager: McpOAuthManager;
  /** Background sweep that refreshes OAuth tokens before they expire (start/stop). */
  private mcpTokenRefreshTimer: ReturnType<typeof setInterval> | undefined;
  private memoryHistoryTimer: ReturnType<typeof setInterval> | undefined;
  /** Daily strip of image bytes from old compaction archives (`lcm.archiveImageStripDays`). */
  private archiveImageStrip: ArchiveImageStripSweep | undefined;
  /** Re-logs the full migration status once, after the first keys have been
   *  touched (see `start`). Unref'd, and cleared by `stop`. */
  private migrationStatusTimer: ReturnType<typeof setTimeout> | undefined;
  /** The most recent sweep — awaited (bounded) by stop() so none is abandoned mid-write. */
  private mcpSweepInFlight: Promise<void> | undefined;
  /** Speaks replies to voice messages (setVoiceReplier); unset: none. */
  private voiceReplier: VoiceReplier | undefined;

  constructor() {
    this.sessions = new SessionStore(config.sessionsDir, config.historyLimit, config.sdkSessionsDir, { dbPath: config.dbPath, dbMaintenance: true });
    // The owner's memory files list names each group's folder by its chat title.
    setMemoryGroupLabels((dir) => {
      for (const entry of this.sessions.listAllSessions()) {
        if (entry.chatTitle && isGroupSessionKey(entry.channelKey) && groupMemoryDir(entry.channelKey) === dir) return entry.chatTitle;
      }
      return undefined;
    });
    this.ownerAdoption = new OwnerAdoption(this.sessions, this.modelOverrides);
    this.contextNudger = new ContextNudger(
      this.sessions,
      (message, sessionKey, options) => this.handleCronMessage(message, sessionKey, options),
    );
    this.opencodeNudger = new OpencodeContextNudger({
      context: (key) => this.opencodeHost.contextFor(key),
      handleCronMessage: (message, sessionKey, options) => this.handleCronMessage(message, sessionKey, options),
    });
    this.restarts = new RestartCoordinator({
      isStopping: () => this.stopping,
      queuePendingErrorNote: (sessionKey, visibleError) => this.queuePendingErrorNote(sessionKey, visibleError),
      onRestartClaimed: (sessionKey) => { if (isTaskSessionKey(sessionKey)) this.subsessions?.onRestartClaimed(sessionKey); },
      onRestartClaimFailed: (sessionKey) => { if (isTaskSessionKey(sessionKey)) this.subsessions?.onRestartClaimFailed(sessionKey); },
    } satisfies AllDeps<RestartCoordinatorDeps>);
    this.mcpAuthPrompts = new McpAuthPrompts({
      resolvePrivateReplyTarget: (key) => this.resolvePrivateReplyTarget(key),
      findPrivateReplyTarget: () => this.findPrivateReplyTarget(),
      getChannel: (name) => this.getChannel(name),
    });
    this.pendingNotesQueue = new PendingNotesQueue(this.sessions);
    this.pendingNotesNotice = new PendingNotesNotice({
      quarantined: () => this.sessions.quarantinedPendingNotes(),
      clear: (asides) => this.sessions.clearQuarantinedPendingNotes(asides),
      notifyOwner: (text) => this.notifyOwner(text),
      hasOwner: () => !!this.router.ownerSessionKey(),
      stopping: () => this.stopping,
      sessionsDir: () => config.sessionsDir,
    });
    this.sessions.onPendingNotesQuarantined = () => this.pendingNotesNotice.tell();
    if (config.inbox) {
      try {
        this.inbox = new DurableInbox({ dbPath: config.dbPath, legacyPath: join(config.tomoHome, "data", LEGACY_INBOX_FILENAME) });
      } catch (err) {
        log.error({ err }, "Durable inbox unavailable; inbound messages are held in memory only");
      }
    }
    if (config.interruptedAgents) {
      try {
        this.runningAgents = new RunningAgentsLedger({
          path: join(config.tomoHome, "data", "running-agents.json"),
          resolveTranscriptPath: (sessionKey, taskId) => {
            const sdkSessionId = this.sessions.getSdkSessionId(sessionKey);
            return sdkSessionId ? join(config.sdkSessionsDir, sdkSessionId, "subagents", `agent-${taskId}.jsonl`) : undefined;
          },
          warn: (obj, msg) => log.warn(obj, msg),
          autoResume: config.interruptedAgentsAutoResume,
        });
        this.detachRunningAgents = this.runningAgents.attach(watchBus);
      } catch (err) {
        log.warn({ err }, "Running-agents ledger unavailable; interrupted subagents will not be reported after a restart");
      }
    } else {
      RunningAgentsLedger.discard(join(config.tomoHome, "data", "running-agents.json"), (obj, msg) => log.warn(obj, msg));
    }
    this.delivery = new DeliveryPipeline({
      queuePendingErrorNote: (sessionKey, visibleError) => this.queuePendingErrorNote(sessionKey, visibleError),
    });
    // Late-bound closures: runWithRetry must dispatch through `this` at call
    // time (tests replace it on the instance).
    this.turnRunner = new TurnRunner({
      voiceReply: (target, response, options) => this.voiceReplier ? this.voiceReplier(target, response, options) : Promise.resolve(null),
      voiceReplyAlone: (target) => this.voiceReplier?.aloneIn?.(target) ?? false,
      drainPendingNotes: (sessionKey) => this.drainPendingNotes(sessionKey),
      restorePendingNotes: (sessionKey, drained) => this.pendingNotesQueue.restore(sessionKey, drained),
      settlePendingNotes: (sessionKey, drained) => this.pendingNotesQueue.settle(sessionKey, drained),
      restoreInterruptedPendingNotes: (sessionKey, drained) => this.pendingNotesQueue.restoreInterrupted(sessionKey, drained),
      // A live session keeps the MEMORY.md / roster it was built with; a small
      // change rides in ahead of the turn as a note. NOT through the durable
      // queue: replayed after a restart it would describe a prompt the new
      // session does not have. A turn that did not complete rolls the
      // session's snapshot back instead.
      takePromptContextNote: (sessionKey) => this.liveSessionManager.takePromptContextNote(sessionKey),
      settlePromptContextNote: (ticket, told) => {
        if (told) this.liveSessionManager.settlePromptContextNote(ticket);
        else this.liveSessionManager.restorePromptContextNote(ticket);
      },
      settleHandoff: (ticket, told) => this.liveSessionManager.settleHandoff(ticket, told),
      // A cron job's, a heartbeat's: no sole sender while it runs (passSender).
      beginUnsentTurn: (sessionKey) => {
        const id = this.turnAudiences.beginUnsent(sessionKey);
        return () => this.turnAudiences.endUnsent(sessionKey, id);
      },
      // What the owner and this session's sub-sessions said to each other,
      // read from the task table each time (so never replayed stale after a
      // restart) and marked seen only by a turn that completed.
      takeMirrorNote: (sessionKey) => this.wakes.takeMirrorNote(sessionKey),
      settleMirrorNote: (ticket, told) => {
        this.wakes.releaseMirror(ticket.key);
        if (told) this.subsessions?.markMirrorSeen(ticket.upTo);
      },
      // Persisted (sessions' pending-notes file): a reply the owner never got
      // must still be known to the next turn if the daemon restarts first.
      queueDeliveryFailureNote: (sessionKey, note, ownerOnly) => {
        const event = formatTomoEvent("errors", note, { name: "delivery" });
        this.queuePendingNote(sessionKey, ownerOnly && isDmSessionKey(sessionKey) ? markOwnerAudience(event) : event);
      },
      runWithRetry: (req) => this.runWithRetry(req),
      mirrorMedia: (sessionKey, ref, path, opts) => this.mirrorMediaToWeb(sessionKey, ref, path, opts),
      appendAssistantTranscript: (sessionKey, content, channelName, correlation) =>
        this.appendAssistantRecord(sessionKey, content, channelName, correlation),
      queuePendingErrorNote: (sessionKey, visibleError) => this.queuePendingErrorNote(sessionKey, visibleError),
      startTurnTyping: (channel, chatId, passiveListen) => this.startTurnTyping(channel, chatId, passiveListen),
      isPrivateMemoryBarred: (sessionKey) => this.isPrivateMemoryBarred(sessionKey),
      isAttachmentBarred: (sessionKey, path) => this.isAttachmentBarred(sessionKey, path),
      delivery: this.delivery,
      undeliveredReplyAtTurnEnd: (sessionKey) => this.liveSessionManager.takeUndeliveredReply(sessionKey),
      requestRestate: (sessionKey, target) => this.restateUndeliveredReply(sessionKey, target),
      reportSuppressedError: (sessionKey, target, detail) => this.reportSuppressedError(sessionKey, target, detail),
      recordTurnOutcome: (sessionKey, ok) => { if (ok) this.lastGoodTurnAt.set(sessionKey, Date.now()); },
    } satisfies AllDeps<TurnRunnerDeps, "blockRetryDelayMs">);
    const summons = new SummonStore(
      join(config.tomoHome, "data", "summons.json"),
      config.summonExpiryMinutes * 60_000,
    );
    // A summon from before this start: the owner's session may hold agents of its group.
    if (config.owner) this.subagentAudiences.noteGroupTurn(ownerSessionKey(config.owner), summons.keys());
    this.router = new OwnerRouter(config.owner, this.sessions, config.channelAllowlists, summons,
      (from, to) => this.ownerAdoption.adoptLegacySession(from, to));
    this.ownerNotices = new OwnerNotices({
      sessions: this.sessions,
      router: this.router,
      getChannel: (name) => this.getChannel(name),
      isStopping: () => this.stopping,
      lastGoodTurnAt: this.lastGoodTurnAt,
      ownerErrorNotifier: this.ownerErrorNotifier,
      routeNotice: (target) => this.doorbell.route(target),
      recordNotice: (text, channelName) => {
        const key = this.router.ownerSessionKey();
        if (!key) throw new Error("no owner session to record the notice in");
        this.sessions.append(key, { role: "assistant", content: `[proactive] ${text}`, channel: channelName, timestamp: Date.now() });
      },
    });
    // A group whose policy limits the memory it sees is not summoned (commands.ts /summon), also when that came later.
    this.router.summonAllowed = (groupKey) => { this.sandboxReload.refresh(); return seesAllMemory(resolveGroupPolicy(groupKey, config).barred.memory); };
    this.router.onSummonExpired = (channelName, chatId, identity, notifyGroup) =>
      this.handleSummonExpired(channelName, chatId, identity, notifyGroup);
    this.pauses = new PauseStore(join(config.tomoHome, "data", "pauses.json"));
    this.usageLedger = new UsageLedger(usageDataDir(config.tomoHome));
    this.groupBudget = new GroupBudget({
      usageDir: () => usageDataDir(config.tomoHome),
      timeZone: () => ownerTimeZone(config.owner, config.workspaceDir),
      groupOfTask: (key) => (isTaskSessionKey(key) ? this.subsessions?.parentKeyOf(key) : undefined),
    });
    // The refresh (a real usage read) is wired by the daemon's start (setQuotaRefresh), never in tests.
    this.quotaGate = new QuotaGateReader({ path: join(usageDataDir(config.tomoHome), "limits.ndjson") });
    this.commands = new ChatCommandHandler({
      isStopping: () => this.stopping,
      router: this.router,
      sessions: this.sessions,
      pauses: this.pauses,
      modelOverrides: this.modelOverrides,
      providerModels: this.providerModels,
      closeForNewSession: (key) => this.liveSessionManager.closeForNewSession(key),
      closeToResume: (key) => this.liveSessionManager.closeToResume(key),
      isSessionLive: (key) => this.liveSessionManager.isAlive(key),
      rewindSession: (key, count) => this.rewindSession(key, count),
      queuePendingNote: (key, note) => this.queuePendingNote(key, note),
      getExternalMcpStatuses: (key) => this.mcpOAuthManager.getServerStatuses(
        config.mcpServers ?? {},
        this.liveSessionManager.mountedExternalMcpServers(key),
      ),
      readLiveMcpStatus: (key) => this.liveSessionManager.readMcpStatus(key),
      reconnectMcpServer: (key, serverName) => this.liveSessionManager.reconnectMcpServer(key, serverName),
      startExternalMcpLogin: (serverName) => this.mcpOAuthManager.startLogin(
        serverName,
        config.mcpServers ?? {},
      ),
      openSubsessions: (key) => {
        try {
          return this.subsessions ? openTaskLines(ownerT("subsessions"), this.subsessions, key) : [];
        } catch (err) {
          log.warn({ err }, "/tasks: could not read the sub-sessions");
          return [];
        }
      },
      listTasks: (key, since) => this.taskSource?.listFor(key, since),
      refreshPolicies: () => this.sandboxReload.refresh(),
      sendToOwnerDm: async (owner, text) => {
        const target = this.router.dmReplyTarget(ownerSessionKey(owner));
        // Only a private DM: a reply target that is a group must not receive it.
        if (!target || isGroupSessionKey(`${target.channelName}:${target.chatId}`)) return false;
        const dm = this.getChannel(target.channelName);
        if (!dm) return false;
        await dm.send({ chatId: target.chatId, text });
        return true;
      },
    } satisfies AllDeps<ChatCommandDeps, "todoStore">);
    this.mcpOAuthManager = new McpOAuthManager({
      workspaceDir: config.workspaceDir,
      onServerAuthError: (serverName, err) => this.mcpAuthPrompts.handleMcpAuthFailure(serverName, err),
      onServerAuthReady: (serverName, server) =>
        this.liveSessionManager.hotMountExternalMcpServer(serverName, server),
    });
    this.liveSessionManager = new LiveSessionManager({
      buildIdentityPrompt: () => buildIdentityPrompt({ subsessions: config.subsessions.enabled }),
      // As the prompt was built (session-prompt.ts): a full-access group's is the owner's.
      promptContextSnapshot: (key, { strict }) => promptContextSnapshot({ isGroup: isGroupSessionKey(key) && !promptIsOwners(key), strict, memoryView: groupMemoryView(key) }),
      promptVariant: (key) => this.promptVariantFor(key),
      getSdkSessionId: (key) => this.sessions.getSdkSessionId(key),
      setSdkSessionId: (key, sessionId, replaces, runtime) => this.sessions.setSdkSessionId(key, sessionId, replaces, runtime),
      clearSdkSessionId: (key) => this.sessions.clearSdkSessionId(key),
      getUsageBaseline: (key, sdkSessionId) => this.resumeUsageBaseline(key, sdkSessionId),
      updateStats: (key, result) => {
        // Stats only. The registry's usage baseline is advanced by landed
        // usage-ledger rows alone (recordUsage below), never by a result
        // seen: a baseline that ran ahead of the ledger would let a resume
        // skip a turn whose row failed to land.
        // Cost and tokens too come from the ledger (recordUsage below), one
        // landed row at a time: a turn can hold several results (a steered
        // message, one the CLI started itself) and only the newest is here,
        // and a result after the turn has no turn at all. Here: the query
        // count and the context reading.
        const { usageBaseline: _seen, ...stats } = result;
        void _seen;
        this.sessions.updateStats(key, { ...stats, costUsd: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 });
        watchBus.publish({
          type: "turn.stats",
          sessionKey: key,
          costUsd: result.costUsd,
          contextUsed: result.contextUsed,
          contextMax: result.contextMax,
          // Carried so a consumer can mark the reading rather than render a
          // turn's own token count over the window as the session's pressure —
          // which is a plausible-looking low percentage, not a missing one.
          ...(result.contextEstimated ? { contextEstimated: true } : {}),
        });
      },
      recordUsage: (key, build, onWritten) => {
        let row: UsageLedgerRow | undefined;
        void this.usageLedger.appendFor(key, () => (row = build()), () => {
          onWritten();
          // The registry copy follows the ledger, one landed row at a time:
          // the resume baseline, and the session's cost and token totals.
          if (row) {
            this.sessions.setUsageBaseline(key, row.snapshot ?? null);
            this.sessions.addOutsideUsage(key, {
              costUsd: row.costUsd, inputTokens: row.tokens.input, outputTokens: row.tokens.output,
              cacheReadTokens: row.tokens.cacheRead, cacheCreationTokens: row.tokens.cacheCreated,
            });
          }
        });
      },
      getSessionMessages: (key) => this.sessions.get(key).messages,
      // A sub-session runs on the model its task record names (or subsessions.defaultModel).
      getModelOverride: (key) => this.modelForSession(key),
      // The second runtime. With the switch off no session is chosen for it.
      opencode: {
        enabled: () => config.runtimes.opencode.enabled,
        groups: () => config.runtimes.opencode.groups === true,
        retireKeepingParked: (key) => { this.sessions.retireSdkSessionId(key); },
        chooseRuntime: (key) => this.runtimeChoice(key),
        runtime: (key) => this.opencodeHost.runtime().catch((err: unknown) => { throw opencodeErrorFor(key, err, this.taskTurnState(key)); }),
        buildRequest: (key, model, hooks) => {
          const subsession = this.subsessionContext(key);
          try {
            return buildOpencodeRequest(key, model, hooks, {
              tools: buildTomoInternalTools(this, key),
              barred: () => this.isPrivateMemoryBarred(key),
              // The owner's tasks too: their context is managed as the owner's conversation's is.
              context: () => this.opencodeHost.contextFor(key),
              ...(subsession ? { subsession } : {}),
            });
          } catch (err) {
            throw opencodeErrorFor(key, err, this.taskTurnState(key));
          }
        },
        mayStartOver: (key, sessionId) => {
          if (!isTaskSessionKey(key) || this.subsessions?.conversationReplaceable(key) === true) return true;
          // Remembered, so the task service sees the conversation as gone and fails the task (as for a lost Claude link).
          this.lostOpencodeConversations.add(sessionId);
          return false;
        },
        afterTurn: (key, reading) => this.opencodeNudger.maybeNudge(key, reading),
        getSessionLink: (key) => this.sessions.getSessionLink(key),
        resumeId: (key) => this.sessions.sessionIdOn(key, "opencode"),
        // The manager says what the session being set aside has seen (runtime-handoff.ts).
        switchRuntimeLink: (key, to, seenSeq, startId, handoff) => this.sessions.switchRuntimeLink(key, to, seenSeq, startId, handoff),
        parkedSeenSeq: (key, runtime) => this.sessions.parkedSeenSeq(key, runtime),
        owedHandoff: (key) => this.sessions.owedHandoff(key),
        settleHandoff: (key, told) => this.sessions.settleHandoff(key, told),
        skipHandoffInput: (key, owed, skip) => this.sessions.skipHandoffInput(key, owed, skip),
        conversationStartSeq: (key) => this.sessions.conversationStartSeq(key),
        transcriptRange: (key, fromSeq, toSeq, limit) => this.sessions.readTranscriptRange(key, fromSeq, toSeq, limit),
      },
      subsessionContext: (key) => this.subsessionContext(key),
      createInternalMcpServer: (key) => createTomoInternalMcpServer(this, key),
      ...(this.runningAgents && config.interruptedAgentsAutoResume
        ? { resumeGate: (key: string, taskId: string) => this.runningAgents?.gateResume(key, taskId) ?? null }
        : {}),
      // A sub-session gets no external MCP server (sdk-options.ts drops them
      // too): nothing is built for it, so no OAuth prompt is started for it.
      // Nor for one a group may not use.
      buildExternalMcpServers: async (key) => isTaskSessionKey(key) ? {} : this.mcpOAuthManager.buildServersWithAuth(
        mcpServersNamed(this.groupMcpServers(key)),
        (serverName, url) => this.mcpAuthPrompts.forwardMcpAuthorizeUrl(key, serverName, url),
        // Interactive OAuth may wait ten minutes for a browser callback. Never
        // put chat/session revival behind that wait: the auth flow continues in
        // the background and the server joins a later live session.
        { authorizationWaitMs: 0 },
      ),
      groupMcpServers: (key) => this.groupMcpServers(key),
      groupTasksOn: (key) => this.groupTasksOn(key),
      groupSessionLimits: (key) => this.groupSessionLimits(key),
      groupSessionModel: (key) => this.groupSessionModel(key),
      buildGroupContext: (key) => this.buildGroupContext(key),
      isOwnAudienceTurn: (key, agentId) => this.isOwnAudienceTurn(key, agentId),
      // Checked again at injection: the batcher's check came before several awaits.
      refusesSteer: (key) => this.routedTurns.has(key),
      fullAccess: (key, agentId) => this.fullAccessGroup(key, agentId) !== undefined,
      scopedCallerKey: (key, agentId) => this.scopedCallerKey(key, agentId),
      soleSender: (key, callId) => this.soleSender(key, callId),
      subagents: (key) => this.subagentScope(key),
      groupAccess: (key, groupKey, opts) => this.barredGroupAccess(key, groupKey, opts),
      noteSandboxedCall: (key, text) => this.permissionBroker.noteCall(key, text),
      handleMcpElicitation: (key, request) => this.mcpAuthPrompts.handleMcpElicitation(key, request),
      createUnownedTurnRequest: (key) => this.createUnownedTurnRequest(key),
      handleToolResult: (key, toolName, content, isError, turn, call) => {
        this.handleToolResult(key, toolName, content, isError, turn, call);
      },
      handleTurnComplete: (key) => {
        this.handleTurnComplete(key);
      },
      onCompacted: (key) => this.contextNudger.noteCompacted(key),
      maybeNudgeCompact: (key, ctx) => this.maybeNudgeCompact(key, ctx),
      onContextOverflow: (key, reading, reason) => this.forceCompactor.maybeStart(key, reading, reason),
      refreshExternalMcpToken: (serverName) => this.mcpOAuthManager
        .refreshServerToken(serverName, config.mcpServers ?? {})
        .catch((err) => {
          log.warn({ serverName, err }, "MCP token refresh after an auth error failed");
          return "failed" as const;
        }),
      notifyOwner: (text) => this.notifyOwner(text),
      recordMcpServerStates: (servers) =>
        writeMcpConnectionStatus(mcpConnectionStatusPath(config.tomoHome), { pid: process.pid, updatedAt: Date.now(), servers }),
    } satisfies AllDeps<LiveSessionManagerDeps, "resumeGate">);
    this.forceCompactor = new ForceCompactor({
      hold: (key) => this.liveSessionManager.holdForForceCompact(key),
      quiesce: (hold, beforeClose) => this.liveSessionManager.quiesceForForceCompact(hold, beforeClose),
      markInterrupted: (key) => this.runningAgents ? this.runningAgents.markSessionInterrupted(key) : [],
      sessionClosed: (key) => this.runningAgents?.sessionClosed(key),
      compact: ({ key, sdkSessionId, contextUsed, contextMax, signal }) => forceCompactSession({
        sdkSessionId,
        sdkSessionsDir: config.sdkSessionsDir,
        sessionsDir: config.sessionsDir,
        workspaceDir: config.workspaceDir,
        contextUsed,
        contextMax,
        freshTail: config.lcm.dailyFreshTail,
        summarize: sdkForceSummarizer({
          model: config.lcm.forceCompactModel,
          signal,
          boundProfile: () => this.liveSessionManager.boundProfile(key),
          // A separate CLI, outside LiveSession's recorder: its cost lands in
          // the usage ledger under the session it compacted.
          onUsage: (u) => {
            // The registry's totals follow the ledger here too: added once the row has landed.
            void this.usageLedger.append(forceSummaryLedgerRow(key, u, Date.now()), () => this.sessions.addOutsideUsage(key, {
              costUsd: u.costUsd, inputTokens: u.tokens.input, outputTokens: u.tokens.output,
              cacheReadTokens: u.tokens.cacheRead, cacheCreationTokens: u.tokens.cacheCreated,
            }));
          },
        }),
        signal,
      }),
      persistedWindow: (key) => this.sessions.getEntry(key)?.stats?.contextMax,
      queueNote: (key, note) => this.queuePendingNote(key, note),
      notifyOwner: (text) => this.notifyOwner(text),
      groupTitle: (key) => this.sessions.getEntry(key)?.chatTitle,
      reportInterrupted: (key, records) => this.interruptedNotices.reportForceInterrupted(key, records),
      memoryPassSkipped: (days) => {
        const runs = new MemoryRuns({ dbPath: config.dbPath });
        for (const day of days) runs.skipped("pass", day, SKIP_FORCED_COMPACTION);
      },
    } satisfies AllDeps<ForceCompactorDeps, "now">);
    this.proactive = new ProactiveSendService({
      isPermissionPrompt: (channel, chatId, id) => this.permissionBroker.isPermissionPrompt(channel, chatId, id),
      getChannel: (name) => this.getChannel(name),
      isPrivateMemoryBarred: (sessionKey) => this.isPrivateMemoryBarred(sessionKey),
      isAttachmentBarred: (sessionKey, path) => this.isAttachmentBarred(sessionKey, path),
      getSummonedIdentity: (channelName, chatId) => this.router.getSummonedIdentity(channelName, chatId),
      dmReplyTarget: (sessionKey) => this.router.dmReplyTarget(sessionKey),
      sessionReplyTarget: (sessionKey) => this.router.sessionReplyTarget(sessionKey),
      appendAssistantTranscript: (sessionKey, content, channelName, correlation) => {
        this.sessions.append(sessionKey, {
          role: "assistant",
          ...correlation,
          content,
          channel: channelName,
          timestamp: Date.now(),
        });
      },
      mirrorMedia: (sessionKey, ref, path) => this.mirrorMediaToWeb(sessionKey, ref, path),
      cancelPing: (channel, chatId) => this.doorbell.cancel(channel, chatId),
      isPing: (text) => this.doorbell.isPing(text),
      routeOwnerSend: (sessionKey, callerKey, target, named) =>
        !named && this.isProactiveToOwner(callerKey) ? this.routeProactive(sessionKey, target) : target,
      setChatTitle: (sessionKey, title) => this.sessions.setChatTitle(sessionKey, title),
      listActiveEntries: () => this.sessions.listActiveEntries(),
      queuePendingNote: (sessionKey, note) => this.queuePendingNote(sessionKey, note),
      runDelegateTurn: (systemMsg, sessionKey, deliveryTarget, audiences) =>
        this.handleCronMessage(systemMsg, sessionKey, {
          usageSource: "delegate",
          ...(deliveryTarget ? { deliveryTarget } : {}),
          ...(audiences ? { audiences } : {}),
        }),
    } satisfies AllDeps<ProactiveSendDeps>);

    this.credentialBroker = this.createCredentialBroker();
    this.permissionBroker = this.createPermissionBroker();

    // Load persistent per-session model overrides
    for (const [key, model] of Object.entries(config.sessionModelOverrides)) {
      this.modelOverrides.set(key, model);
    }

    this.subsessions = config.subsessions.enabled ? this.createSubsessionService() : undefined;
    // The SDK's own compactions of a task's conversation go on its record (a `/compact` turn records its own result).
    if (this.subsessions) {
      const service = this.subsessions;
      this.pullRequests = new PullRequestWatch({
        // What the browser may be shown and nothing else: another scope's links are asked about by nobody.
        tasks: () => {
          const scope = this.router.ownerSessionKey();
          if (!scope) return [];
          // Not read is not empty: what is known is kept, and the watch looks again later.
          if (!service.available()) throw new Error("the sub-session table is not available");
          const records = service.list(scope);
          const shown = new Set(subsessionList(records, scope, Date.now(), () => false).map((task) => task.id));
          return records.filter((record) => shown.has(record.id));
        },
        client: new PullRequestClient(),
        changed: () => this.tellSubsessionListeners(),
        notTheTasks: (id, url) => service.forgetPullRequest(id, url),
      });
      this.detachTaskCompactions = watchBus.subscribe((event) => {
        if (event.type !== "compact" || event.trigger !== "auto" || !event.sessionKey || !isTaskSessionKey(event.sessionKey)) return;
        service.noteAutoCompaction(event.sessionKey, { before: event.preTokens, after: event.postTokens });
      });
    }
  }

  /**
   * The sub-session service and everything it needs from the agent. Every
   * dependency resolves the task's owning scope from its record (parentKey),
   * never from a hardcoded owner key, so a group-scoped task (future work)
   * would report, notify and be fenced through its group.
   */
  private createSubsessionService(): SubsessionService {
    const cron = createTaskCronLink(config.dbPath);
    const store = new SubsessionStore(join(config.tomoHome, "data", "subsessions.json"), {
      dbPath: config.dbPath,
      onChange: () => { this.tellSubsessionListeners(); this.pullRequests?.tableChanged(); },
    });
    // Built whether or not the switch is on, so a cloud task spawned while it
    // was on keeps its remote session's id and can still be cleaned up; it
    // is offered to the service (new spawns, turns) only while the switch is on.
    const managed = createManagedBackend(store, () => this.subsessions, this.usageLedger);
    // Agent CLI tasks: built always (nothing starts until a turn runs), offered only while acp.enabled.
    const bridges = createTaskBridgeHost(() => this.subsessions, config.tomoHome);
    const acp = createAcpBackend(store, () => this.subsessions, bridges);
    this.acpTasks = { backend: acp, bridges };
    return new SubsessionService({
      store,
      config: () => config.subsessions,
      managedBackend: () => (config.managedAgents.enabled ? managed : undefined),
      managedLimits: () => (config.managedAgents.enabled ? { budgetCents: Math.round(config.managedAgents.perTaskBudgetUsd * 100) } : undefined),
      managedCleanup: () => managed,
      // With the broker off, stored credentials are never loaded into the redactor: unknown, so refused.
      managedSecretsKnown: () => config.credentialBroker.enabled && redactionReady(),
      acpBackend: () => (config.acp.enabled ? acp : undefined),
      acpPlace: (agent, cwd, readOnly) => acpPlaceNow(agent, cwd, readOnly),
      ownerEquivalentScope: (parentKey) => resolveGroupPolicy(parentKey, config).own.ownerEquivalent,
      // Not while its agent may still be at work there (also with acp switched off since: the backend still holds it).
      acpRemoveScratch: (record) => (this.acpTasks?.backend.holdsWorkdir(record) ? "busy" : removeAcpScratchNow(record)),
      runTaskTurn: (key, prompt, opts) => this.runTaskTurn(key, prompt, opts),
      noticeToScope: async (parentKey, text) => {
        if (parentKey === this.router.ownerSessionKey()) {
          if (!await this.notifyOwner(text)) throw new Error("no owner chat took the notice");
          return;
        }
        const target = this.resolveDeliveryTargetForSession(parentKey, "Sub-session notice");
        if (!target) throw new Error("no chat to send the notice to");
        await target.channel.send({ chatId: target.chatId, text });
      },
      noticeOwner: (text) => this.notifyOwner(text),
      ownerKey: () => this.router.ownerSessionKey(),
      // A task owned by the owner's DM speaks for the owner alone: its notes
      // never drain into a summoned group's turn on that session.
      queuePendingNote: (key, note) => this.queuePendingNote(key, isDmSessionKey(key) ? markOwnerAudience(note) : note),
      queuePendingNoteWith: (key, note, also) => this.pendingNotesQueue.queueNoteWith(key, isDmSessionKey(key) ? markOwnerAudience(note) : note, also),
      withdrawPendingNote: (key, match) => this.pendingNotesQueue.withdrawNote(key, match),
      hasPendingNote: (key, predicate) => this.pendingNotesQueue.hasNote(key, predicate),
      persistPendingNotes: (key) => this.pendingNotesQueue.persistNow(key),
      wakeScope: (parentKey, prompt, taskId) => {
        const body = appendToTomoEventBody(prompt, CONTINUITY_DELIVERY_NOTE);
        this.enqueueForSession(parentKey, () => this.processContinuity(body, parentKey, undefined, ownerT("notices")("suppressed.turn.subsessionReport"), "task-relay", taskId))
          .catch((err) => log.error({ err, sessionKey: parentKey }, "Sub-session report turn failed in queue"));
      },
      contextUsage: (key) => {
        const last = this.liveSessionManager.lastResult(key);
        return last ? { used: last.contextUsed, estimated: last.contextEstimated === true, ...(last.contextMax > 0 ? { max: last.contextMax } : {}) } : undefined;
      },
      cronJobCount: (key) => cron.count(key),
      removeCronJobs: (key) => cron.removeAll(key),
      stopSession: (key, timeoutMs) => this.stopTaskSession(key, timeoutMs),
      stopTurn: (key) => this.liveSessionManager.stopTurn(key),
      hasTurnInFlight: (key) => this.liveSessionManager.hasTurnInFlight(key),
      hasBackgroundWork: (key) => this.hasBackgroundWork(key),
      closeSession: (key) => this.liveSessionManager.closeToResume(key),
      registryReadable: () => this.sessions.registryReadable(),
      hasSdkSession: (key) => this.sessions.hasSessionLink(key),
      hasLiveSession: (key) => this.liveSessionManager.hasLiveSession(key),
      ensureRegistryEntry: (key) => this.sessions.ensureEntry(key),
      unlinkRegistryEntry: (key) => this.sessions.clearSdkSessionId(key),
      registryTaskKeys: () => this.sessions.listActiveEntries().map((e) => e.channelKey).filter(isTaskSessionKey),
      isStopping: () => this.stopping,
      // API-key auth has no subscription windows: any sample on disk is an earlier login's.
      quotaReading: () => {
        if (config.auth.method === "api-key") return undefined;
        const profiles = getSubscriptionProfileMonitor();
        return profiles ? profileQuotaReading(profiles) : this.quotaGate.read();
      },
      freshenQuota: async () => {
        const profiles = getSubscriptionProfileMonitor();
        if (profiles) await profiles.forTurn();
        else await this.quotaGate.ensureFresh();
      },
      mirrorWake: (parentKey) => this.wakes.mirror(parentKey),
      messageWake: (parentKey) => this.wakes.message(parentKey),
      opencode: this.taskOpencode,
    } satisfies AllDeps<SubsessionServiceDeps, "now">);
  }

  /** Why a cloud task can't be spawned right now, or undefined when it can (task_spawn backend "managed"). */
  managedReady(): Promise<string | undefined> {
    return managedReady();
  }

  /** Whether a cloud task may work on this repository, and what its record keeps of it (task_spawn `repo`). */
  managedRepo(repo: string, branch?: string): Promise<{ ok: true; repo: RepoSpawn } | { ok: false; error: string }> {
    return managedRepo(repo, branch);
  }

  /** A sub-session's prompt and limits; undefined for every other key (see LiveSessionManager). */
  private subsessionContext(key: string): SessionContext["subsession"] {
    if (!isTaskSessionKey(key)) return undefined;
    const effort = this.subsessions?.effortFor(key);
    const groupScope = this.taskScopeIsGroup(key);
    // The group whose memory folder is the task's own: its parent, when that
    // is a group session (an unknown scope has none).
    const parent = groupScope ? this.subsessions?.parentKeyOf(key) : undefined;
    return {
      staticPrompt: buildSubsessionPrompt({
        agentName: config.agentName ?? "Tomo",
        ownerName: config.owner?.displayName ?? config.owner?.name ?? "the owner",
      }),
      groupScope,
      ...(parent !== undefined && isGroupSessionKey(parent) ? { groupKey: parent } : {}),
      ...(effort && (EFFORT_LEVELS as readonly string[]).includes(effort) ? { effort: effort as EffortLevel } : {}),
    };
  }

  /**
   * Is a task's owning scope a group? Privacy follows the scope that spawned
   * the task. An unknown scope (no record, unreadable table) counts as a
   * group: fail closed.
   */
  private taskScopeIsGroup(key: string): boolean {
    const parent = this.subsessions?.parentKeyOf(key);
    // A `groupFullAccess` group's task is the owner's equal, like its turns.
    return parent === undefined ? true : isGroupSessionKey(parent) && !resolveGroupPolicy(parent, config).own.ownerEquivalent;
  }

  /**
   * One silent turn on a task key, queued on that key. Nothing it writes
   * reaches a chat (a task speaks through its task_* tools); errors are kept
   * to a pending note on the task itself, and the service decides what
   * follows. The text it ended with comes back for the service's fallback.
   */
  private runTaskTurn(key: string, prompt: string, opts: { bare: boolean }): Promise<TaskTurnOutcome> {
    return this.enqueueForSession(key, async () => {
      let stopped = false;
      let shutdown = false;
      let response: string | undefined;
      // Why it failed, if it does: the SDK's refusal category and typed API
      // error for this key during the turn, and the short error text.
      const failure: TurnFailure = {};
      const unsubscribe = watchBus.subscribe((event) => {
        if (event.type !== "sdk" || event.sessionKey !== key) return;
        if (event.signal.kind === "refusal" && event.signal.category) failure.refusal = event.signal.category;
        else if (event.signal.kind === "error" && event.signal.error !== "unknown") failure.errorKind = event.signal.error;
      });
      let ok: boolean;
      try {
        ok = await this.turnRunner.runTurn({
          key,
          source: "continuity",
          // The task's own turn: its own bucket on the Cost page, never "Background".
          usage: { source: "task", ...(taskIdFromSessionKey(key) ? { taskId: taskIdFromSessionKey(key) } : {}) },
          prompt,
          bare: opts.bare,
          delivery: {
            kind: "deferred-send",
            suppressDelivery: true,
            suppressedLog: "Sub-session output kept out of chat (a task speaks through its task_* tools)",
            resolveTarget: () => undefined,
            onSuppressedResponse: (text) => { response = text; },
          },
          silentMatcher: isSilentReply,
          transcript: "on-delivery",
          errors: {
            visibleError: "continuity",
            response: "note-only",
            responseSuppressedLog: "Sub-session turn returned an agent error response",
            thrown: "ignore",
            thrownLogMessage: "Sub-session turn failed",
            onSuppressedError: (detail) => { failure.detail = detail; },
          },
          onShutdown: () => { shutdown = true; },
          onStopped: () => { stopped = true; },
        });
      } finally {
        unsubscribe();
      }
      const failed = !ok && !stopped && !shutdown;
      return {
        ok: ok && !stopped && !shutdown, stopped, shutdown,
        ...(response !== undefined ? { response } : {}),
        ...(failed && (failure.refusal || failure.errorKind || failure.detail) ? { failure } : {}),
      };
    }).catch((err): TaskTurnOutcome => {
      log.error({ err, sessionKey: key }, "Sub-session turn failed in queue");
      return { ok: false, shutdown: this.stopping };
    });
  }

  /** Soft stop (the SDK's interrupt), then close; closed anyway after `timeoutMs`. */
  private async stopTaskSession(key: string, timeoutMs: number): Promise<void> {
    await this.liveSessionManager.stopTurn(key).catch(() => false);
    const deadline = Date.now() + timeoutMs;
    while (this.liveSessionManager.hasTurnInFlight(key) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (this.liveSessionManager.hasTurnInFlight(key)) log.warn({ key }, "Sub-session did not stop in time; closing its session");
    this.liveSessionManager.closeLiveSession(key);
  }

  /** The broker when `credentialBroker.enabled`, else null. */
  private createCredentialBroker(): CredentialBroker | null {
    if (!config.credentialBroker?.enabled) return null;
    const broker = new CredentialBroker({
      backend: new KeychainBackend(),
      stateFile: new BrokerStateFile(join(config.tomoHome, "data", "credentials", "state.json")),
      isOwnerSender: (channelName, senderId) => this.router.isOwnerSender(channelName, senderId),
      // Asked where the turn came in on: iMessage, Telegram, or the web card.
      captureChannel: (origin) => captureChannelFor(this.getChannel(origin.channelName), origin.chatId),
      notifySession: (sessionKey, body, origin) => {
        // The answer turn replies in the chat the request was asked in, never
        // routed to the app (agent/doorbell.ts): the owner is there, mid-request.
        // A request asked on the web card has no chat to pin: it is the app already.
        // With the doorbell off nothing is pinned, as before.
        const pinned = config.proactiveDelivery !== "chat" && origin.channel !== "web" ? { deliveryTarget: { channelName: origin.channel, chatId: origin.chatId } } : {};
        this.handleCronMessage(formatTomoEvent("credential", body, { name: "result" }), sessionKey, { showTyping: false, ...pinned })
          .catch((err) => log.error({ err, sessionKey }, "Credential result turn failed to queue"));
      },
      // Deferred: the first load runs in this constructor, before any channel
      // is added, and the notice would have nowhere to go.
      notifyOwner: (text) => {
        setTimeout(() => {
          this.sendNotification(text).catch((err) => log.warn({ err }, "Could not tell the owner about credential redaction"));
        }, 15_000).unref?.();
      },
    });
    void broker.primeRedaction();
    return broker;
  }

  /** The permission broker, always on: it only acts when a group turn calls `request_permission`. */
  private createPermissionBroker(): PermissionBroker {
    return new PermissionBroker({
      ledger: new PermissionLedger(permissionLedgerPath(config.tomoHome)),
      workspaceDir: config.workspaceDir,
      assess: (groupKey, sessionKey, path, access) => this.assessPermission(groupKey, sessionKey, path, access),
      groupChat: (groupKey) => this.permissionGroupChat(groupKey),
      ownerChat: () => this.ownerNotices.ownerPrivateChat(),
      card: () => {
        const web = this.getChannel("web") as (Channel & { permissionSurfaceReady?(): boolean; publishPermissionRequests?: (r: PermissionRequestView[]) => void }) | undefined;
        return web?.permissionSurfaceReady?.() && typeof web.publishPermissionRequests === "function"
          ? { publish: (requests) => web.publishPermissionRequests!(requests) } : undefined;
      },
      isOwnerSender: (channelName, senderId) => this.router.isOwnerSender(channelName, senderId),
      // Both write on top of the file as the owner last saved it: an edit not looked at yet counts first.
      persistAlways: (groupKey, access, path, grant) => {
        this.sandboxReload.refresh();
        return persistGroupGrant(groupKey, access, path, this.grantTarget(), { ...grant, at: new Date().toISOString() });
      },
      newGrantId: () => newGrantId(config),
      findGrant: (grantId) => {
        const found = findGrant(config, grantId);
        return found ? { groupKey: found.groupKey, path: found.grant.path } : undefined;
      },
      grantForRequest: (requestId) => grantForRequest(config, requestId)?.grantId,
      revokeAlways: (groupKey, path) => {
        this.sandboxReload.refresh();
        return revokeGroupGrant(groupKey, path, this.grantTarget());
      },
      notifySession: (sessionKey, groupKey, outcome, body, onTurnBegin) => {
        // Registered with the group as its audience, so a summoned group's
        // answer turn stays scoped to that group; its turn id is handed back
        // so an Allow once binds to this one turn (PermissionBroker.withOnceGrants).
        this.handleCronMessage(formatTomoEvent("permission", body, { name: outcome }), sessionKey,
          { showTyping: false, audiences: [groupKey], ...(onTurnBegin ? { onTurnBegin } : {}) })
          .catch((err) => log.error({ err, sessionKey }, "Permission result turn failed to queue"));
      },
      liveTurnIds: (sessionKey) => this.turnAudiences.liveTurnIds(sessionKey),
      isTurnLive: (id) => this.turnAudiences.isLive(id),
      groupTitle: (groupKey) => this.sessions.getEntry(groupKey)?.chatTitle,
    });
  }

  private grantTarget() {
    return { configPath: CONFIG_PATH, backupPath: CONFIG_BACKUP_PATH, live: config };
  }

  /**
   * What a barred turn of `groupKey` on `sessionKey` may reach right now: its
   * policy (followed in the file, but for `groupFullAccess`) plus
   * the Allow-once grants live on this session's turns.
   */
  barredGroupAccess(sessionKey: string, groupKey: string, opts: { once: boolean; agentId?: string } = { once: true }): BarredGroupAccess {
    this.sandboxReload.refresh();
    const turns = this.turnsFor(sessionKey, opts.agentId);
    if (groupKey === MIXED_AUDIENCE_KEY) {
      return limitsOnly((turns.liveAudiences(sessionKey) ?? []).filter(isGroupSessionKey), config);
    }
    // A group's task: what its group's own chat may do while it has `subsessions` on, else none of what the group was given and all it was denied.
    if (isTaskSessionKey(groupKey)) {
      const parent = this.subsessions?.parentKeyOf(groupKey);
      // Whose it is cannot be told: every group's limits, rather than none.
      if (parent === undefined) return { ...limitsOnly(Object.keys(config.groupPolicies ?? {}), config), mcpServers: [] };
      return taskAccess(parent, config);
    }
    // Another group has a part in this turn (it delegated it): not a way for
    // one with a policy to use what this group has, nor the other way round.
    const others = (turns.liveAudiences(sessionKey) ?? []).filter((a) => a !== groupKey && isGroupSessionKey(a));
    if (others.length > 0 && [groupKey, ...others].some((key) => Object.hasOwn(config.groupPolicies ?? {}, key))) {
      return limitsOnly([groupKey, ...others], config);
    }
    let access = resolveGroupPolicy(groupKey, config).barred;
    // Whatever else they share, an MCP server only when each of them has it.
    if (others.length > 0) access = { ...access, mcpServers: limitsOnly([groupKey, ...others], config).mcpServers };
    return opts.once ? this.permissionBroker.withOnceGrants(access, groupKey, sessionKey) : access;
  }

  /** Does a group's own session get the sub-session tools by `subsessions` (internal-server.ts)? Undefined for any other key, and for the owner's equal, whose tools wait for a restart. */
  private groupTasksOn(key: string): boolean | undefined {
    if (!isGroupSessionKey(key)) return undefined;
    this.sandboxReload.refresh();
    const policy = resolveGroupPolicy(key, config);
    return policy.own.ownerEquivalent ? undefined : policy.tasks;
  }

  /**
   * What of a group's policy is fixed into its own session when the session is
   * built (its tool list, its prompt), as one comparable string: the
   * live-session manager resumes an idle session built under another. Undefined
   * for any other key, and for the owner's equal, whose session waits for a
   * restart.
   */
  private groupSessionLimits(key: string): string | undefined {
    if (!isGroupSessionKey(key)) return undefined;
    this.sandboxReload.refresh();
    const { own } = resolveGroupPolicy(key, config);
    if (own.ownerEquivalent) return undefined;
    // The memory view too: it is in the session's prompt (session-prompt.ts), which a resume rebuilds.
    return JSON.stringify({ deny: [...own.tomoToolsDeny].sort(), fileWrite: own.fileWrite, memory: own.memory });
  }

  /** A group's policy `model` (null: none), which its session is opened with, whatever else the group may do; undefined for any other key. */
  private groupSessionModel(key: string): string | null | undefined {
    if (!isGroupSessionKey(key)) return undefined;
    this.sandboxReload.refresh();
    return policyModel(key) ?? null;
  }

  /** Tomo's own tools a group's task may not have (`tomoTools.deny` of the group, read as the gate reads it), its reporting tools aside. None for the owner's tasks. */
  taskToolsDenied(taskKey: string): readonly string[] {
    if (!this.isPrivateMemoryBarred(taskKey)) return [];
    const self: readonly string[] = SUBSESSION_SELF_TOOL_NAMES;
    return this.barredGroupAccess(taskKey, taskKey, { once: false }).tomoToolsDeny.filter((name) => !self.includes(name));
  }

  /** The configured MCP servers a group's own session is given: those its policy names. Undefined for any other key. */
  private groupMcpServers(key: string): string[] | undefined {
    if (!isGroupSessionKey(key)) return undefined;
    this.sandboxReload.refresh();
    const allowed = resolveGroupPolicy(key, config).own.mcpServers;
    return Object.keys(config.mcpServers ?? {}).filter((name) => mayUseMcpServer(allowed, name));
  }

  /** What this start left out of `groupPolicies` because the disk had changed (config-group-policies.ts). */
  private tellWithheldDirectories(): void {
    const withheld = config.groupPolicyStart?.withheld ?? [];
    if (withheld.length === 0) return;
    const t = ownerT("permissions");
    // The closed groups first: that is what the owner will notice.
    const ordered = [...withheld].sort((a, b) => Number(b.closed) - Number(a.closed));
    const lines: string[] = ordered.slice(0, 10).map(({ groupKey, message, closed }) => {
      const vars = { group: this.sessions.getEntry(groupKey)?.chatTitle || groupKey, problem: message };
      return closed ? t("policyWithheldClosed", vars) : t("policyWithheldDirectory", vars);
    });
    if (ordered.length > 10) lines.push(t("policyWithheldMore", { number: ordered.length - 10 }));
    log.warn({ withheld }, "Part of groupPolicies does not fit what is on disk and was left out");
    this.sendNotification(t("policyWithheld", { problems: lines.join("\n") }))
      .catch((err) => log.warn({ err }, "Could not tell the owner about groupPolicies"));
  }

  /**
   * Once for an install: which groups can no longer use the MCP servers they
   * could before that became a setting of each group (agent/group-mcp-notice.ts).
   * `seen`: the servers the last run's sessions reported.
   */
  private async tellGroupMcpOff(seen: readonly string[]): Promise<void> {
    const path = groupMcpNoticePath(config.tomoHome);
    if (groupMcpNoticeSettled(path)) return;
    const groups = this.sessions.listActiveEntries().flatMap(({ channelKey: key, chatTitle }) => {
      const chat = isGroupSessionKey(key) ? parseRawSessionKey(key) : null;
      return chat && this.router.isAllowed(chat.channelName, chat.chatId) ? [{ key, ...(chatTitle ? { title: chatTitle } : {}) }] : [];
    });
    const text = groupMcpNotice(groups, [
      ...Object.keys(config.mcpServers ?? {}),
      ...projectMcpServers(config.workspaceDir),
      // Those only a session knows of; any other name in there may be of a server since removed.
      ...seen.filter((name) => isPluginMcpServer(name) || name.startsWith("claude.ai ")),
    ], config);
    // Not delivered: told at the next start.
    if (text && !await this.notifyOwner(text)) return;
    settleGroupMcpNotice(path);
  }

  /** May a turn of `groupKey` put something its policy does not cover to the owner? */
  mayAskOwner(sessionKey: string, groupKey: string): boolean {
    return this.barredGroupAccess(sessionKey, groupKey, { once: false }).outside === "ask";
  }

  /**
   * The group whose own chat may manage sub-sessions on the turn in flight on
   * `sessionKey` (`groupPolicies` `subsessions`, permissions/group-policy.ts),
   * or undefined: the key is not such a group's, or another group has a part
   * in the turn. Read on each call, so a switch turned off holds at once.
   */
  groupTaskScope(sessionKey: string): string | undefined {
    if (!isGroupSessionKey(sessionKey)) return undefined;
    this.sandboxReload.refresh();
    if (!resolveGroupPolicy(sessionKey, config).tasks) return undefined;
    // As `fullAccessGroup`: the group's own turn, the owner's delegate, or a turn with no audience (a job, a task's report).
    const live = this.turnAudiences.liveAudiences(sessionKey) ?? [];
    return live.every((a) => a === sessionKey || a === "dm") ? sessionKey : undefined;
  }

  /**
   * The `groupFullAccess` group the turn in flight on `sessionKey` belongs to,
   * or undefined (permissions/group-policy.ts). Such a turn is treated as the
   * owner's own: no bar, the owner's tools and prompt.
   *
   * On the owner's `dm:` session: the listed group summoned into it, alone
   * (a mixed batch scopes to neither). On a listed group's own session: any
   * turn but one another conversation is steering (a group's delegate, which
   * proactive-send refuses anyway, or a batch with one); a turn with no
   * audience (a scheduled job, a task's report) is the group's.
   */
  fullAccessGroup(sessionKey: string, agentId?: string): string | undefined {
    const turns = this.turnsFor(sessionKey, agentId);
    const scoped = this.scopedCallerKey(sessionKey, agentId);
    if (!resolveGroupPolicy(scoped, config).own.ownerEquivalent) return undefined;
    // Nothing behind a bar looks at the file on these turns, and an edit that
    // takes the access away (at the next start) has to be told all the same.
    this.sandboxReload.refresh();
    const live = turns.liveAudiences(sessionKey) ?? [];
    return live.every((a) => a === scoped || a === "dm") ? scoped : undefined;
  }

  /** Is `path` already reachable for the group, never grantable, or worth asking the owner about? */
  private assessPermission(groupKey: string, sessionKey: string, path: string, access: PermissionAccess): PermissionAssessment {
    return assessGroupPermission(this.barredGroupAccess(sessionKey, groupKey), path, access, groupKey, isGroupSessionKey(sessionKey));
  }

  /**
   * The group's own chat for a permission request's one line (the owner may
   * answer by replying to it): a group key whose channel is running.
   */
  private permissionGroupChat(groupKey: string): { channel: Channel; chatId: string } | undefined {
    if (!isGroupSessionKey(groupKey)) return undefined;
    const target = replyTargetFromRawSessionKey(groupKey);
    const channel = target && this.getChannel(target.channelName);
    return channel && target ? { channel, chatId: target.chatId } : undefined;
  }

  /** An attachment delivered on another channel, filed for the web view (Channel.mirrorMedia); best effort. */
  private mirrorMediaToWeb(sessionKey: string, ref: string, path: string, opts?: { harnessMade?: boolean }): void {
    try { this.getChannel("web")?.mirrorMedia?.(sessionKey, ref, path, opts); } catch (err) { log.debug({ err }, "Attachment not mirrored to the web view"); }
  }

  /** Look up a channel by name */
  private getChannel(name: string): Channel | undefined {
    return this.channels.find((ch) => ch.name === name);
  }

  /**
   * Is this group a "passive listen" group? Tomo sees every message (no
   * @mention required) and decides via NO_REPLY whether to respond.
   * iMessage groups are always passive (the channel can't reliably detect
   * mentions). Telegram (and others) opt in via config.passiveGroups.
   */
  private isPassiveListenGroup(channelName: string, chatId: string): boolean {
    if (channelName === "imessage") return true;
    return (config.passiveGroups[channelName] ?? []).includes(chatId);
  }

  private typingStartDelayMs(channelName: string, passiveListen = false): number {
    if (channelName !== "imessage") return 0;
    const ms = passiveListen ? config.imessagePassiveTypingStartDelayMs : config.imessageTypingStartDelayMs;
    return Number.isFinite(ms) && ms > 0 ? ms : 0;
  }

  private isPassiveReplyTarget(channelName: string, chatId: string): boolean {
    return isGroupSessionKey(`${channelName}:${chatId}`) && this.isPassiveListenGroup(channelName, chatId);
  }

  private startTurnTyping(channel: Channel, chatId: string, passiveListen = false): StopTyping {
    const delayMs = this.typingStartDelayMs(channel.name, passiveListen);
    if (delayMs <= 0) return channel.startTyping(chatId);

    let sealed = false;
    let started: StopTyping | null = null;
    let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      timer = null;
      if (sealed) return;
      started = channel.startTyping(chatId);
    }, delayMs);

    return async (options?: StopTypingOptions) => {
      if (sealed) return;
      sealed = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (started) await started(options);
    };
  }

  /** Snapshot of group metadata for the system prompt — null for non-group sessions. */
  private buildGroupContext(sessionKey: string): { chatTitle?: string; participants?: string[]; isPassive: boolean } | undefined {
    if (!isGroupSessionKey(sessionKey)) return undefined;
    const parsed = parseRawSessionKey(sessionKey);
    const entry = this.sessions.getEntry(sessionKey);

    // Resolve raw sender names against the people registry so the prompt
    // shows canonical identities ("Kevin Wang (aka: kw; appears as ...)")
    // instead of whatever display string each provider sent. Private people
    // records are never loaded for group sessions.
    let participants: string[] | undefined;
    if (parsed && entry?.participants && entry.participants.length > 0) {
      participants = renderParticipantLabels({
        channelName: parsed.channelName,
        participants: entry.participants,
        participantIds: entry.participantIds,
        people: loadPeople({ includePrivate: false }),
      });
    }

    return {
      ...(entry?.chatTitle ? { chatTitle: entry.chatTitle } : {}),
      ...(participants && participants.length > 0 ? { participants } : {}),
      isPassive: parsed ? this.isPassiveListenGroup(parsed.channelName, parsed.chatId) : false,
    };
  }

  /** Activate a group chat by adding it to the channel's allowlist */
  private async activateGroup(channel: Channel, chatId: string): Promise<void> {
    try {
      // A channel with no allowlist has no active groups (admission fails
      // closed), so the secret CREATES the list here. That no longer touches
      // DMs: the owner's DM is admitted through its identity binding, not
      // through the allowlist.
      withConfigLockSync(CONFIG_PATH, () => {
        const cfg = JSON.parse(readFileSync(CONFIG_PATH, "utf-8"));
        const channels = (cfg.channels ?? {}) as Record<string, Record<string, unknown>>;
        if (!channels[channel.name]) channels[channel.name] = {};
        const allowlist = ((channels[channel.name].allowlist ?? []) as string[]);
        if (!allowlist.includes(chatId)) {
          allowlist.push(chatId);
          channels[channel.name].allowlist = allowlist;
          cfg.channels = channels;
          backupConfigFile();
          writeJsonAtomicSync(CONFIG_PATH, cfg, { mode: 0o600 });
        }
      });
      // Update the router's in-memory allowlist (also when the file already
      // listed it, e.g. hand-edited since startup).
      this.router.addToAllowlist(channel.name, chatId);
      log.info({ channel: channel.name, chatId }, "Group chat activated via secret");
      await channel.send({ chatId, text: ownerT("notices")("group.activated") });
    } catch (err) {
      log.error({ err }, "Failed to activate group");
    }
  }

  /** Give /tasks the web Tasks panel's board, so the chat list and the panel share one state. */
  setTaskSource(source: Pick<TaskBoard, "listFor">): void {
    this.taskSource = source;
  }

  /** Hear each channel's start result (up, down and why). Set before start(). */
  setChannelHealthListener(listener: (channel: string, health: ChannelHealth) => void): void {
    this.channelHealthListener = listener;
  }

  addChannel(channel: Channel): void {
    this.warnIfChannelHasNoOwner(channel.name);
    channel.onOwnMessageObserved?.((chatId, id, text) => this.permissionBroker.observePrompt(channel.name, chatId, id, text));
    channel.onMessage((msg) => this.enqueueMessage(channel, msg));
    // Same allowlist the ingress path enforces, offered to the channel early
    // so it can decline to DOWNLOAD what enqueueMessage is about to drop. It
    // is advisory: the channel still dispatches, and the decision below is
    // still the one that counts.
    channel.onAdmission?.((chatId) => this.router.isAllowed(channel.name, chatId));
    // A channel fault the channel cannot fix itself goes to the owner's DM.
    channel.onOwnerNotice?.(async (notice) => {
      const text = channelFaultText(notice);
      if (await this.notifyOwner(text).catch(() => false)) return true;
      // A skipped message must not go unsaid: their session hears of it, and keeps it across a restart.
      if (notice.kind !== "imsgMessageSkipped") return false;
      const owner = this.router.ownerSessionKey();
      // No owner set up: there is nobody to tell, so nothing to wait for.
      return owner === undefined || this.queuePendingNote(owner, markOwnerAudience(formatTomoEvent("skipped-message", `The owner could not be reached with this; pass it on: ${text}`)));
    });
    channel.onCommand((cmd, chatId, senderName, args, senderId) => {
      const run = this.commands.handle(channel, cmd, chatId, senderName, args, senderId);
      // A command waiting on something outside Tomo (/login) holds the
      // channel's inbound queue for a bounded time only.
      return isDetachableCommand(cmd) ? boundCommandHandoff(run, { command: cmd, channel: channel.name }) : run;
    });
    this.channels.push(channel);
  }

  /**
   * Which of these browser requests already have their user message in the
   * owner session's transcript (its recent tail). Read-only; a request not
   * found keeps its interrupted text until the owner deals with it.
   */
  recordedWebRequests(requestIds: string[], chatId: string): Set<string> {
    if (requestIds.length === 0) return new Set();
    const wanted = new Set(requestIds);
    try {
      const key = this.router.resolve("web", chatId, false).sessionKey;
      return new Set(this.sessions.get(key).messages.flatMap((m) => m.role === "user" && m.requestId && wanted.has(m.requestId) ? [m.requestId] : []));
    } catch { return new Set(); }
  }

  /**
   * Browser messages the previous run accepted and never finished (web
   * request journal). They are NOT re-run — one may already have been handed
   * to the model and partly acted on — so the owner's session is told once,
   * on its next turn, and the browser shows them as interrupted.
   * Returns true once the note is durably queued (written and fsynced).
   */
  noteInterruptedWebRequests(items: Array<{ timestamp: number; text?: string }>, chatId: string): boolean {
    if (items.length === 0) return true;
    const key = this.router.resolve("web", chatId, false).sessionKey;
    const quoted = items.slice(-3).map((item) => item.text ? `- "${item.text.replace(/\s+/g, " ").slice(0, 160)}"` : "- (text not kept)");
    return this.queuePendingNote(key, formatTomoEvent("web",
      `${items.length} message${items.length === 1 ? "" : "s"} sent from the browser ${items.length === 1 ? "was" : "were"} accepted before Tomo restarted and never answered${items.length > 3 ? " (latest three)" : ""}:\n${quoted.join("\n")}\n`
      + "They were not re-run automatically: one may already have been partly acted on. The browser marks them interrupted. If one still matters, check what was done and mention it to the owner before acting on it.",
      { name: "interrupted" }));
  }

  /**
   * Daemon start: log the owner notices once (multi-identity pick, legacy
   * adoption, no owner, ignored allowlist DM entries), adopt a legacy
   * per-channel owner session if one is due, and make sure the owner's `dm:`
   * session entry exists — so every channel added later binds to that one
   * session. Writes nothing for an install whose owner session is linked.
   */
  prepareOwner(): void {
    for (const notice of config.ownerNotices) {
      if (notice.level === "warn") log.warn({ ownerSource: config.ownerSource }, notice.message);
      else log.info({ ownerSource: config.ownerSource }, notice.message);
    }
    const ignored = ignoredAllowlistDmEntries(config.owner, config.channelAllowlists);
    for (const [channel, count] of Object.entries(ignored)) {
      log.warn(
        { channel, count },
        "DM entries in this channel's allowlist are ignored: the allowlist only activates groups, and only the owner's DMs are answered.",
      );
    }
    this.ownerAdoption.finishInterruptedAdoption();
    const key = this.router.prepareOwnerSession();
    if (key) log.info({ sessionKey: key }, "Owner session ready");
  }

  /**
   * Admission fails closed, so a provider channel nobody is bound to answers
   * no DM at all. Say so once at startup, loudly, with the fix — otherwise a
   * fresh iMessage setup just looks broken.
   */
  private warnIfChannelHasNoOwner(channelName: string): void {
    if (channelName === "web") return;
    if (!this.router.hasBoundOwner(channelName)) {
      log.warn(
        { channel: channelName },
        "No owner handle is bound on this channel, so its DMs are ignored. Run `tomo config` and add your handle on this channel to the owner.",
      );
    }
    if (!this.router.hasAllowlist(channelName)) {
      const passive = config.passiveGroups[channelName] ?? [];
      if (passive.length > 0) {
        log.warn(
          { channel: channelName, passiveGroups: passive.length },
          "passiveGroups are listed for this channel, but it has no allowlist, so those groups are not active. Send the group secret in each group, or add their ids to the channel's allowlist.",
        );
      }
      log.info(
        { channel: channelName },
        config.groupSecret
          ? "No group is activated on this channel yet; send the group secret in a group to activate it."
          : "Group chats on this channel are off (no group is activated and no group secret is set). Enable them with `tomo config` → Group chats.",
      );
    }
  }

  /** OpenCode conversations of tasks that OpenCode no longer had (see `mayStartOver`). In memory: a restart finds out again. */
  private readonly lostOpencodeConversations = new Set<string>();

  /** For a task's message: has a turn of it completed (an unknown task counts as one)? */
  private taskTurnState(key: string): { turnCompleted: boolean } {
    return { turnCompleted: this.subsessions?.conversationReplaceable(key) !== true };
  }

  /** Keys already told that their `provider/model` id is not in use. */
  private readonly providerModelRefused = new Set<string>();

  /**
   * The model the session manager is told a key runs on
   * (`getModelOverride`). As `chosenModel`, except a task's `provider/model`
   * id while the switch is off: a task started on one while it was on keeps
   * it on its record, and Claude cannot run it, so the task runs on the
   * default model, logged once, as the owner's conversation does (its such
   * override is dropped when the config is read). Every other key and model
   * is passed on as it is.
   */
  private modelForSession(key: string): string | undefined {
    const model = this.chosenModel(key);
    if (model === undefined || config.runtimes.opencode.enabled || !isTaskSessionKey(key) || !isProviderModelId(model)) return model;
    if (!this.providerModelRefused.has(key)) {
      this.providerModelRefused.add(key);
      log.warn({ key, model, reason: "runtimes.opencode is off" }, "Session model is a provider/model id that cannot be used; running on the default model");
    }
    return undefined;
  }

  /** The model chosen for a session: its override, its group policy's `model`, or its task's model. Undefined: the default model. */
  private chosenModel(key: string): string | undefined {
    return isTaskSessionKey(key) ? this.subsessions?.modelFor(key) : this.modelOverrides.get(key) ?? policyModel(key);
  }

  /**
   * The runtime a session of `key` is built on, and the model it is opened
   * with (`chooseRuntime`, runtime/select.ts). A `provider/model` id that is
   * turned down never reaches Claude: the session runs on the default model,
   * and the log says why once per key (so a group's task on such a model
   * runs on Claude with one log line).
   */
  private runtimeChoice(key: string): RuntimeChoice {
    const model = this.chosenModel(key);
    const choice = chooseRuntime(this.runtimeChoiceInput(key, model));
    if (choice.runtime === "claude" && choice.refused !== undefined && !this.providerModelRefused.has(key)) {
      this.providerModelRefused.add(key);
      log.warn({ key, model, reason: choice.refused }, "Session model is a provider/model id that cannot be used; running on the default model");
    }
    return choice;
  }

  /** Is `key`'s conversation set to run on OpenCode (the owner's own or, with `groups` on, a group's, on a listed model, switch on)? */
  private runsOnOpencode(key: string): boolean {
    return chooseRuntime(this.runtimeChoiceInput(key, this.chosenModel(key))).runtime === "opencode";
  }

  /**
   * What the selector is asked about `key`. A task key carries its task's
   * parent and scope, from the record: without a record (an unreadable
   * table, a task that is gone) it carries none, and the selector answers
   * Claude for it, on the default model.
   */
  private runtimeChoiceInput(key: string, model: string | undefined): RuntimeChoiceInput {
    const input: RuntimeChoiceInput = { key, model, opencode: config.runtimes.opencode, ownerKey: this.router.ownerSessionKey() };
    // With the switch off the selector answers from the switch alone: nothing is read.
    if (!isTaskSessionKey(key) || !config.runtimes.opencode.enabled) return input;
    const parentKey = this.subsessions?.parentKeyOf(key);
    return parentKey === undefined ? input : { ...input, task: taskParentScope(parentKey) };
  }

  /**
   * What the sub-session service asks about the OpenCode runtime
   * (`SubsessionServiceDeps.opencode`): the same selector as the session
   * manager, so a task's traits match the runtime its turns run on.
   */
  private readonly taskOpencode: TaskOpencodeDeps = {
    enabled: () => config.runtimes.opencode.enabled,
    runsTask: ({ sessionKey, parentKey, model }) => chooseRuntime({
      key: sessionKey, model, opencode: config.runtimes.opencode, ownerKey: this.router.ownerSessionKey(),
      task: taskParentScope(parentKey),
    }).runtime === "opencode",
    spawnRefusal: (parentKey, model) => {
      // The new task has no id yet; the selector only needs a task key to judge it as one.
      const choice = chooseRuntime({
        key: taskSessionKey("new"), model, opencode: config.runtimes.opencode, ownerKey: this.router.ownerSessionKey(),
        task: taskParentScope(parentKey),
      });
      if (choice.runtime !== "opencode") return { reason: choice.refused ?? "it is not a model the OpenCode runtime serves", claude: true };
      // Each of these makes every turn of its session fail (buildOpencodeRequest, OpencodeHostService.runtime).
      if (choice.model.variant !== undefined) return { reason: `a model with a variant (#${choice.model.variant}) cannot be given to a session on OpenCode yet`, claude: false };
      // The runtime is loaded at daemon start or not at all.
      if (!this.opencodeHost.loadedAtStart()) return { reason: "the OpenCode runtime was not loaded when Tomo started (restart Tomo after installing it or switching it on)", claude: false };
      return null;
    },
    // What the manager resumes for it (`opencode.resumeId`), unless OpenCode turned out not to have it.
    hasSession: (key) => {
      const id = this.sessions.sessionIdOn(key, "opencode");
      return id !== undefined && !this.lostOpencodeConversations.has(id);
    },
    strandedWhileOff: (key) => !config.runtimes.opencode.enabled && this.sessions.sessionIdOn(key, "opencode") !== undefined,
  };

  /**
   * Every Tomo tool a session on OpenCode may have, registered with its host
   * once, when it starts: the owner's conversation's tools, and a sub-session's
   * own (task_reply, task_finish, …), as an owner-scoped task has them. Each
   * session is then offered only the tools of its own key, with their
   * handlers, descriptions and schemas (the plugin's context hook), and its
   * call is checked against its own schema before the handler runs.
   *
   * ONE ENTRY PER NAME: where a task's tool shares a name with the owner's
   * (memory, cron, list_people), the owner's is registered. A task's input
   * for such a tool fits the registered schema too (pinned by a test), so
   * whatever OpenCode checks against it lets the task's call through.
   */
  private opencodeToolCatalog(): RuntimeTool[] {
    const owner = this.router.ownerSessionKey();
    if (!owner) return [];
    const tools = new Map<string, RuntimeTool>();
    for (const tool of [...buildTomoInternalTools(this, owner), ...ownerTaskToolCatalog(this)]) {
      if (!tools.has(tool.name)) tools.set(tool.name, tool);
    }
    return [...tools.values()];
  }

  /**
   * What the model pickers ask about `provider/model` ids (model-switch.ts).
   * Such an id is accepted for the owner's own conversation, when the switch
   * is on and the config lists it, and for a group's with
   * `runtimes.opencode.groups` on too (the owner's `/model` in that group).
   * Without `groups`, not while a group is summoned into the owner's
   * conversation: a session on OpenCode then serves the owner's own turns
   * only (LiveSessionManager.refuseForeignTurn).
   */
  private readonly providerModels = {
    accept: (key: string, model: string): boolean => this.mayRunOnOpencode(key) && isListedProviderModel(model, config.runtimes.opencode),
    listed: (key: string): readonly string[] => config.runtimes.opencode.enabled && this.mayRunOnOpencode(key) ? config.runtimes.opencode.models : [],
    summonActive: (key: string): boolean => this.router.hasActiveSummonInto(key),
    sessionOn: (key: string): boolean => this.runsOnOpencode(key),
    servesSummons: (): boolean => config.runtimes.opencode.groups === true,
  };

  /** May `key`'s conversation be put on a `provider/model` id: the owner's own, and a group's with `runtimes.opencode.groups` on. */
  private mayRunOnOpencode(key: string): boolean {
    return key === this.router.ownerSessionKey() || (config.runtimes.opencode.groups === true && isGroupSessionKey(key));
  }

  /** The SDK session id behind a session key, or undefined before its first turn. */
  sdkSessionIdFor(key: string): string | undefined {
    return this.sessions.getSdkSessionId(key);
  }

  /** Active sessions as [sessionKey, sdkSessionId] pairs (RollupRunner etc). */
  listActiveSessions(): [string, string][] {
    return this.sessions.listSdkSessionIds();
  }

  /**
   * Serialize work on a session key across ALL ingress paths (user, cron,
   * continuity). Each task runs FIFO so only one send() is in flight per
   * key at any time — prevents LiveSession's shared currentRequest slot
   * from being stomped by overlapping callers. (With config `steering`,
   * user messages may bypass this queue via LiveSession.steer(), which is
   * the one sanctioned concurrent path.)
   */
  private enqueueForSession<T>(sessionKey: string, task: () => Promise<T>): Promise<T> {
    return this.sessionQueue.enqueue(sessionKey, task);
  }

  /**
   * /rewind. Deliberately NOT on the session queue: the owner reaches for it
   * when a turn is stuck, and behind the queue it would wait for that very
   * turn. Instead it interrupts the running turn (never retried, nothing more
   * delivered from it) and holds the key in the LiveSessionManager while it
   * forks, so every other turn for this key — queued user messages, steered
   * drains, crons, heartbeats — waits and then runs on the rewound
   * conversation. Nothing queued is dropped or re-run. Rewinds of one key
   * run one at a time.
   */
  private rewindSession(key: string, count: number): Promise<RewindOutcome> {
    const previous = this.rewinds.get(key) ?? Promise.resolve();
    const run = previous.then(() => this.rewindSessionNow(key, count));
    const settled = run.then(() => {}, () => {});
    this.rewinds.set(key, settled);
    this.activeRewinds.add(settled);
    void settled.then(() => {
      this.activeRewinds.delete(settled);
      if (this.rewinds.get(key) === settled) this.rewinds.delete(key);
    });
    return run;
  }

  private async rewindSessionNow(key: string, count: number): Promise<RewindOutcome> {
    const stopping = () => new RewindError({ kind: "stopping" });
    if (this.stopping) throw stopping();
    // A brand-new conversation has no stored SDK id until its first turn
    // returns a result — so a FIRST turn that is stuck has none either. There
    // is nothing to fork, but the owner still needs the turn stopped.
    // Always suspended, even then: the first turn may still be building its
    // session (not yet busy), and only the hold plus the interrupt stop it.
    const stopOnly = !this.sessions.getSdkSessionId(key);
    const suspension = await this.liveSessionManager.suspendForRewind(key);
    try {
      if (this.stopping) throw stopping();
      const sid = this.sessions.getSdkSessionId(key);
      if (stopOnly && !sid) {
        if (!suspension.stoppedTurn) throw new RewindError({ kind: "no_conversation" });
        return { count: 0, preview: "", stoppedTurn: suspension.stoppedTurn, droppedMessages: suspension.droppedMessages, nothingToRewind: true };
      }
      if (!sid) throw new RewindError({ kind: "no_conversation" });
      const rewind = await prepareSettledSessionRewind(sid, count, config.workspaceDir, config.sdkSessionsDir, (prepared) => {
        if (this.stopping) throw stopping();
        prepared.assertUnchanged();
        this.sessions.replaceSdkSessionId(key, sid, prepared.sessionId);
      }, { signal: this.rewindAbort.signal });
      return { count: rewind.count, preview: rewind.preview, stoppedTurn: suspension.stoppedTurn, droppedMessages: suspension.droppedMessages };
    } finally {
      suspension.release();
    }
  }

  /**
   * Route an inbound message into the InboundBatcher: DMs and passive groups
   * coalesce rapid messages into one turn; mention-required groups process
   * per-message (mention filtering would be lost otherwise). Resolves once
   * queued, not when the turn completes.
   *
   * Resolves to whether the agent took CUSTODY of the message — see
   * MessageHandler. `true` covers deliberate drops (allowlist, /pause, a
   * message a broker or the OAuth paste consumed) as well as queued work: the
   * decision was made and recorded here, and the channel should acknowledge
   * the message rather than replay it forever. `false`: a web message while
   * Tomo is stopping or a /restore runs, or one that is not the owner's
   * private chat; or a message the batcher refused past its shutdown drain
   * that the durable inbox does not hold. Throws `InboxPersistError` when the
   * inbox write failed on a channel that redelivers what it is not told was
   * taken.
   */
  private async enqueueMessage(channel: Channel, message: IncomingMessage): Promise<boolean> {
    if (channel.name === "web" && (this.stopping || this.commands.isRestoring || message.isGroup || message.chatId !== "owner")) return false;
    const isGroup = message.isGroup ?? false;

    // Allowlist gate at receipt, BEFORE resolving: a disallowed chat must not
    // touch routing state (resolve() extends a summon's activity clock) or
    // enter a coalesced batch. Group-secret activation still goes through
    // handleMessage, which handles the secret before its own allowlist check.
    if (!this.router.isAllowed(channel.name, message.chatId)) {
      if (isGroup && config.groupSecret && message.text.trim() === config.groupSecret) {
        this.enqueueForSession(`${channel.name}:${message.chatId}`, () => this.handleMessage(channel, message))
          .catch((err) => log.error({ err, chatId: message.chatId }, "Unhandled error in message queue"));
      } else {
        this.blockedInbound.record(channel.name, message.chatId, isGroup);
      }
      return true;
    }

    // Before routing, the batcher, the transcript and the log line in
    // handleMessage: a message taken here reaches none of them.
    if (this.credentialBroker && await this.credentialBroker.handleInbound(channel, message)) {
      return true;
    }
    // The owner answering a group's permission request: their own reply (the
    // app's Reply) to the request's message in the group, one simple word.
    // Anyone else's message passes through untouched.
    if (await this.permissionBroker.handleInbound(channel, message)) {
      return true;
    }

    // Provider evidence is ephemeral; never persist a second copy of quoted text in the inbox.
    delete message.replyToText;
    delete message.replyToEdited;

    // A provider redirect opened on another device cannot reach this Mac's
    // localhost callback listener. Let a configured owner paste that full
    // redirect into their DM instead; consume callback-shaped secrets before
    // they can enter a transcript or model context. Groups and non-owners
    // never reach the OAuth manager.
    if (!isGroup && this.router.isOwnerSender(channel.name, message.senderId)) {
      const consumed = await this.handlePastedMcpCallback(channel, message);
      if (consumed) return true;
    }

    // /pause gate, BEFORE resolving: a paused group's messages are dropped
    // entirely — they never reach a session, the batcher, or the transcript
    // (and must not extend a summon's activity clock). /resume lifts it;
    // slash commands bypass this path, which is how /resume gets through.
    if (isGroup && this.pauses.isPaused(`${channel.name}:${message.chatId}`)) {
      log.debug({ channel: channel.name, chatId: message.chatId }, "Message dropped (group is paused via /pause)");
      return true;
    }

    // A sub-session addressed by the owner (`/s …`): their own DM only, after every gate above and before the
    // inbox. A command is answered here and consumed, like a broker's
    // message; a message keeps its path below (inbox, dedup, replay) with
    // the task's key. Not from the web UI yet: a web request is bound to a
    // reply this route would never give.
    let taskKey: string | undefined;
    if (this.subsessions && !isGroup && channel.name !== "web" && this.router.isOwnerSender(channel.name, message.senderId)) {
      const routed = await this.taskRouting.routeOwnerToTask(channel, message);
      if (routed === "consumed") return true;
      if (routed) ({ message, taskKey } = routed);
    }

    // Resolve ONCE, at receipt — this decides both which queue the message
    // waits in and which session eventually processes it. Re-resolving at
    // processing time would let a /summon or /dismiss that lands while the
    // message waits (in-flight turn, iMessage settle window) re-route it.
    // (Resolved for a task message too: it moves the owner's reply target.)
    let resolution = this.router.resolve(channel.name, message.chatId, isGroup);
    if (channel.name === "web") resolution.replyTarget = { channelName: "web", chatId: message.id };
    if (taskKey) resolution = { ...resolution, sessionKey: taskKey };

    // DURABLE CUSTODY. Persist before the `true` below reaches the channel:
    // that answer is what makes imsg commit its cursor, and Telegram has
    // already confirmed the update. From here a crash replays the message on
    // the next start instead of losing it. Web turns are bound to a live HTTP
    // request that does not survive a restart (the browser sees the failure
    // and can resend), and the group secret must never be written to disk.
    let inboxId: string | undefined;
    if (this.inbox && channel.name !== "web" && !(config.groupSecret && message.text.trim() === config.groupSecret)) {
      const persisted = this.inbox.accept(channel.name, message, resolution);
      if (persisted.status === "duplicate") {
        log.info({ channel: channel.name, messageId: message.id }, "Inbound message already in the durable inbox; not dispatching it twice");
        return true;
      }
      if (persisted.status === "accepted") inboxId = persisted.id;
      else if (persisted.reason === "failed") {
        // THE WRITE FAILED: an ingress fault, not a reason to quietly fall
        // back to memory. Answering `true` now would make a channel that
        // commits on our answer (imsg's rowid cursor) forget the message, and
        // a crash before the turn would then lose it for good.
        if (channel.redeliversUnacknowledged) {
          // Do not take custody. A throw is the hand-off contract's "row not
          // handled" (MessageHandler): imsg leaves its cursor where it was,
          // floors it at this row and resubscribes, so the row comes again
          // (with backoff) until a write succeeds. Nothing is dispatched here,
          // so the redelivery is the only copy — never a second answer.
          throw new InboxPersistError(channel.name, message.id);
        }
        // The channel confirmed this before we saw it (grammY acks the
        // update first), so refusing would only lose it now instead of on a
        // crash. Process it in memory as before, and say so loudly.
        this.reportInboxFault(
          ownerT("notices")("inbox.unsaved", { channel: channel.name }),
          { channel: channel.name, messageId: message.id },
        );
      }
    }

    const accepted = this.dispatchInbound(channel, message, resolution, inboxId);
    // Refused only past the shutdown drain. A durably persisted message is
    // still ours — the next start replays it — so custody stands.
    return accepted || inboxId !== undefined;
  }

  /**
   * Hand an accepted message to the batcher or the per-session queue. Shared
   * by live ingress and the durable-inbox replay, so a replayed message takes
   * exactly the path it would have taken the first time.
   */
  private dispatchInbound(
    channel: Channel,
    message: IncomingMessage,
    resolution: SessionResolution,
    inboxId: string | undefined,
  ): boolean {
    // A message to a sub-session never runs a turn here: it is handed to the
    // task (its pendingInput, on disk) — also on a replay, which re-checks
    // that the task is still there.
    if (isTaskSessionKey(resolution.sessionKey)) return this.taskRouting.deliverToTask(channel, message, resolution, inboxId);
    const isGroup = message.isGroup ?? false;
    const sessionKey = resolution.sessionKey;
    const isPassiveGroup = isGroup && this.isPassiveListenGroup(channel.name, message.chatId);
    // Owner web input can join an active private user turn (#382). Replies
    // stay on the turn's own outlet and are mirrored to the browser; group,
    // summoned, silent and background work stays queued. LiveSession.steer
    // checks eligibility again, synchronously, right before injection.
    if (channel.name === "web" && config.steering && this.liveSessionManager.isBusy(sessionKey)
      && this.isOwnAudienceTurn(sessionKey) && this.liveSessionManager.isInteractiveTurn(sessionKey)) {
      void this.processInboundItems([{ channel, message, resolution }], true).catch((err) => {
        channel.settleMessage?.(message.id, "unknown"); log.error({ err }, "Web steering failed");
      });
      return true;
    }
    // Provider batching never steers into a live web turn (canSteerIntoSession).
    // Web must stay out of the batch path: handleBatchedMessages writes no
    // web requestId (see appendInboundUser).
    const canCoalesce = (!isGroup || isPassiveGroup) && channel.name !== "web";

    if (!canCoalesce) {
      // Through processInboundItems (not handleMessage directly) so the
      // allowlist and /pause state are re-checked at processing time — this
      // task can wait behind an in-flight turn, and both can change meanwhile.
      this.enqueueInboundForSession(resolution.sessionKey, [{ channel, message, resolution, ...(inboxId ? { inboxId } : {}) }]);
      return true;
    }

    return this.batcher.enqueue(resolution.sessionKey, channel, message, resolution, inboxId);
  }

  private async handlePastedMcpCallback(channel: Channel, message: IncomingMessage): Promise<boolean> {
    const result = await this.mcpOAuthManager.completeAuthorizationFromChat(message.text);
    if (result.status === "not-matched") return false;
    const t = ownerT("notices");
    if (result.status === "unknown-state") {
      log.warn({ channel: channel.name, chatId: message.chatId }, "Ignored MCP OAuth callback with no matching pending state");
      await channel.send({
        chatId: message.chatId,
        text: t("mcpOAuth.callbackUnknown"),
      });
      return true;
    }
    if (result.status === "ambiguous") {
      await channel.send({
        chatId: message.chatId,
        text: t("mcpOAuth.callbackAmbiguous"),
      });
      return true;
    }
    if (result.status === "already-completed") {
      await channel.send({
        chatId: message.chatId,
        text: t("mcpOAuth.callbackUsed", { server: result.serverName }),
      });
      return true;
    }
    if (result.status === "failed") {
      log.warn({ server: result.serverName, reason: result.error.message }, "MCP sign-in pasted in chat failed");
      await channel.send({
        chatId: message.chatId,
        text: joinText([
          t("mcpOAuth.callbackFailed", { server: result.serverName, error: errorDetail(result.error) }),
          mcpOAuthNextStep(result.error, result.serverName),
        ]),
      });
      return true;
    }

    await channel.send({
      chatId: message.chatId,
      text: result.expiresAt !== undefined
        ? t("mcpOAuth.completedUntil", { server: result.serverName, at: formatDateTime(result.expiresAt) })
        : t("mcpOAuth.completed", { server: result.serverName }),
    });
    return true;
  }

  private async processInboundItems(items: InboundItem[], steer = false): Promise<void> {
    // Re-check the allowlist and /pause state PER ITEM at processing time:
    // both can change while a batch waits (settle window, in-flight turn), and
    // dm: batches may mix items from several chats — a tail-only check would
    // let a now-disallowed or now-paused group's stale items ride along with
    // an allowed DM message.
    const allowed = items.filter((it) =>
      this.router.isAllowed(it.channel.name, it.message.chatId)
      && !((it.message.isGroup ?? false) && this.pauses.isPaused(`${it.channel.name}:${it.message.chatId}`)));
    if (allowed.length < items.length) {
      log.debug({ dropped: items.length - allowed.length }, "Batched items dropped (no longer in allowlist, or group paused)");
    }
    for (const item of items) {
      if (!allowed.includes(item)) item.channel.settleMessage?.(item.message.id, "refused");
    }
    // A deliberate drop is a consumption: it must not come back after a restart.
    this.inbox?.markDone(inboxIdsOf(items.filter((item) => !allowed.includes(item))));
    if (allowed.length === 0) return;

    // Receipt-time routing remains stable in the ordinary direction: a
    // /dismiss cannot pull a message already accepted by a summoned dm:
    // session back into the group session. The reverse direction is special:
    // an active /summon owns the group exclusively, so pre-summon backlog must
    // move to that dm: queue instead of reviving the dormant group session.
    const routed = allowed.map((item) => this.rerouteQueuedItemToActiveSummon(item));
    const receiptKey = allowed[0].resolution.sessionKey;
    const routedKey = routed[0].resolution.sessionKey;
    if (routedKey !== receiptKey) {
      // Transfer custody into a fresh queued-inbound record before returning.
      // A plain SessionQueue task here recreates #295 when the destination key
      // is busy and shutdown lands while this handoff waits.
      this.enqueueInboundForSession(routedKey, routed, steer, "rerouting queued group message to summoned session");
      return;
    }

    // `start` is written the moment the prompt reaches the SDK (the first
    // point the model can act on it), not here: a crash before that is
    // replayed as a fresh message rather than written off as "may already
    // have run". From `start` on a crash is NOT re-run — the turn may already
    // have acted — and the next start tells the session instead, quoting the
    // messages (see replayInbox).
    const inboxIds = inboxIdsOf(routed);
    const progress = { unconsumed: false, handedOff: false, cutShort: false, requeued: false };
    const hooks: InboxTurnHooks | undefined = inboxIds.length > 0
      ? {
        notConsumed: () => { progress.unconsumed = true; },
        requeued: () => { progress.requeued = true; },
        cutShort: (selfRestart) => {
          progress.cutShort = true;
          // Written now, while the inbox is still open (shutdown closes it
          // after the sessions), so the note after the restart can say this
          // turn restarted Tomo itself. Best effort: lost, it reads as an
          // ordinary interruption.
          if (selfRestart) this.inbox?.markSelfRestart(inboxIds, selfRestart.reason);
        },
        onPromptHandedOff: () => { progress.handedOff = true; this.markInboxStarted(routedKey, inboxIds); },
        rewound: () => { progress.unconsumed = false; },
      }
      : undefined;
    let requeued = false;
    try {
      if (routed.length === 1) {
        await this.handleMessage(routed[0].channel, routed[0].message, steer, routed[0].resolution, routed[0].userRecorded, hooks, routed[0]);
        return;
      }
      await this.handleBatchedMessages(routed, steer, hooks);
    } catch (err) {
      if (!(err instanceof SteerDeclinedError)) throw err;
      // A steer that could not join the running turn before injection
      // (nothing reached the SDK): owner web input whose turn stopped being
      // joinable, or a group's message whose session has the owner's full
      // prompt. Back into the session's FIFO queue as its own turn, behind
      // whatever is already waiting there — never around it. The transcript
      // already has it, and its inbox record goes with it (still `received`).
      requeued = true;
      log.info({ sessionKey: routedKey, count: routed.length }, "Steer declined at injection; queued as its own turn");
      this.enqueueInboundForSession(routedKey, routed.map((item) => ({ ...item, userRecorded: true })));
    } finally {
      if (inboxIds.length > 0 && !requeued && !progress.requeued) {
        if (progress.unconsumed && !progress.handedOff) {
          // A turn was set up for these but the prompt never reached the model
          // (session build failed, refused for shutdown, a steer whose session
          // died before the CLI pulled it). Not consumed, so not done: the
          // record stays `received` and the next start answers it. Marking it
          // done here would drop a message nobody ever saw.
          log.warn({ sessionKey: routedKey, count: inboxIds.length }, "Durable inbox: turn ended before its prompt reached the model; left for replay on next start");
        } else if (progress.cutShort) {
          // Graceful shutdown stopped this turn mid-flight: the reply may be
          // missing or partial, exactly as after a crash. Left `started`, so
          // the next start tells the session (quoting the messages) instead of
          // the shutdown silently writing them off.
          log.info({ sessionKey: routedKey, count: inboxIds.length }, "Durable inbox: turn cut short by shutdown; the next start tells the session");
        } else if (steer) {
          // A steered message may have MERGED into another turn: its answer is
          // that turn's reply, which is delivered and recorded only when that
          // turn's own queue task finishes — after our STEER_MERGED resolves.
          // The host may be a web or cron turn with no inbox record of its own,
          // so marking done now would let a crash in that window drop the
          // message silently. Behind the session queue, done lands after it.
          this.enqueueForSession(routedKey, async () => { this.inbox?.markDone(inboxIds); })
            .catch((err) => log.warn({ err, sessionKey: routedKey }, "Durable inbox: deferred done failed"));
        } else {
          this.inbox?.markDone(inboxIds);
        }
      }
    }
  }

  /**
   * Record that a turn took these inbox records. A `start` the inbox could
   * not write leaves a log a crash would replay — and answer twice — so it is
   * raised loudly (see DurableInbox.markStarted).
   */
  private markInboxStarted(sessionKey: string, ids: string[]): void {
    const unwritten = this.inbox?.markStarted(ids) ?? [];
    if (unwritten.length === 0) return;
    this.reportInboxFault(
      ownerT("notices")("inbox.unmarked", { count: unwritten.length, session: sessionKey }),
      { sessionKey, ids: unwritten },
    );
  }

  /**
   * An inbox write failed in a way that weakens a delivery guarantee: log it
   * as an error and tell the owner (at most once per INBOX_FAULT_NOTICE_MS —
   * a dead disk fails every message, and one DM says it).
   */
  private reportInboxFault(text: OwnerText, context: Record<string, unknown>): void {
    log.error(context, `Durable inbox fault: ${text}`);
    const now = Date.now();
    if (now - this.lastInboxFaultNoticeAt < INBOX_FAULT_NOTICE_MS) return;
    this.lastInboxFaultNoticeAt = now;
    void this.notifyOwner(text).catch((err) => log.warn({ err }, "Could not send durable inbox fault notice"));
  }

  /**
   * Queue inbound work while retaining enough information to salvage it at
   * shutdown. The record is removed immediately before processing starts;
   * processInboundItems reaches the transcript append synchronously before
   * its first model/channel await, or transfers custody to another record if
   * summon routing moves it to a different session queue.
   */
  private enqueueInboundForSession(
    sessionKey: string,
    items: InboundItem[],
    steer = false,
    action = "message queue",
  ): void {
    // Past the shutdown drain nothing will look at `queuedInbound` again, so
    // parking here would acknowledge the message and lose it — the failure
    // this method exists to close. Reachable: `quiesce` is bounded, and
    // `boundedShutdownStep` leaves an over-deadline parse running, so its
    // message can arrive after the sweep. Record it rather than refuse it;
    // the channel has already committed to this one (see
    // recordUnprocessedInbound's note on both providers).
    if (this.inboundDrained) {
      log.warn(
        { sessionKey, count: items.length },
        "Inbound arrived after the shutdown drain; recording without processing",
      );
      this.recordInboundItems(new Map([[sessionKey, items]]));
      return;
    }
    const token = Symbol(sessionKey);
    this.queuedInbound.set(token, { sessionKey, items, steer });
    this.enqueueForSession(sessionKey, async () => {
      const work = this.queuedInbound.get(token);
      if (!work) return; // shutdown already recorded it
      this.queuedInbound.delete(token);
      try { await this.processInboundItems(work.items, work.steer); }
      catch (err) {
        for (const item of work.items) item.channel.settleMessage?.(item.message.id, "unknown");
        throw err;
      }
    }).catch((err) => log.error({ err, sessionKey }, `Unhandled error ${action}`));
  }

  private rerouteQueuedItemToActiveSummon(item: InboundItem): InboundItem {
    if (!(item.message.isGroup ?? false) || isDmSessionKey(item.resolution.sessionKey)) return item;
    const current = this.router.resolve(item.channel.name, item.message.chatId, true);
    if (!isDmSessionKey(current.sessionKey)) return item;
    log.info(
      { from: item.resolution.sessionKey, to: current.sessionKey, messageId: item.message.id },
      "Queued group message handed to active summoned session",
    );
    return { ...item, resolution: current };
  }

  /** Active summon owner for a raw group-session key, without extending the
   * inactivity clock (cron/restart work is not fresh group traffic). */
  private summonedDmKeyForGroupSession(sessionKey: string): string | undefined {
    if (!isGroupSessionKey(sessionKey)) return undefined;
    const parsed = parseRawSessionKey(sessionKey);
    if (!parsed) return undefined;
    const identity = this.router.getSummonedIdentity(parsed.channelName, parsed.chatId);
    return identity ? `dm:${identity}` : undefined;
  }

  /** A summon lapsed from inactivity (lazy-detected by the router). Always brief
   *  the dm session so its "summoned" context is cleared; only post the
   *  group-facing handback notice when the lapse was caught while routing a real
   *  group message (`notifyGroup`) — a guard read from `/summon`/`/status`/
   *  `/dismiss` must not emit a spurious group message. */
  private handleSummonExpired(channelName: string, chatId: string, identity: string, notifyGroup: boolean): void {
    const rawKey = `${channelName}:${chatId}`;
    const groupLabel = this.sessions.getEntry(rawKey)?.chatTitle ?? rawKey;
    this.queuePendingNote(
      `dm:${identity}`,
      formatTomoEvent(
        "summon-expired",
        `Your summon into the group "${groupLabel}" expired after inactivity — its messages no longer reach this session; the group's own Tomo session has taken back over.`,
        { name: rawKey },
      ),
    );
    if (!notifyGroup) return;
    const channel = this.getChannel(channelName);
    if (!channel) return;
    channel.send({ chatId, text: ownerT("notices")("group.summonExpired") })
      .catch((err) => log.warn({ err, channel: channelName, chatId }, "Could not post summon expiry notice"));
  }

  /**
   * Per-turn reminder appended to summoned-group prompts. The reply-routing
   * inversion (text → private DM, group → explicit tool call) is the part the
   * model must not get wrong, and pending notes only fire once — this rides
   * along with every summoned message.
   *
   * The privacy half is stated as a NORM, not as a list of which tools are
   * disabled. Naming the blocked tools would tell a model that has just been
   * refused where else to look — and the enforcement is not total: the
   * system prompt for a dm: session is built once per live session and
   * already carries private people names. The PreToolUse private-memory guard
   * now DOES cover a summoned turn (see `agent/private-memory-guard.ts`, gated on
   * `isOwnAudienceTurn`), so Read/Grep over memory/private are blocked by path
   * and Bash runs inside a `sandbox-exec` profile that denies the directory in
   * the kernel (`agent/bash-sandbox.ts`) — but the norm is still the right thing
   * to state, since it also covers what the model already has in context. "Off
   * limits, by any route" is both the instruction we want and the honest
   * description.
   */
  private summonReminder(targets: string[], opts: { withOwnerDm?: boolean } = {}): string {
    const list = targets.map((t) => `"${t}"`).join(", ");
    // Where this turn may save (the memory tools hold it to the same folder):
    // a single group's own, or nowhere for a turn spanning several chats.
    const save = targets.length === 1 && !opts.withOwnerDm
      ? ` You can save to memory only under ${groupMemoryDir(targets[0])}/.`
      : " This turn spans more than one chat, so nothing can be saved to memory from it.";
    // The owner's own DM message can share this turn: coalesced into the same
    // batch (`withOwnerDm`), or steered into it mid-turn, either way round.
    // "Reply NO_REPLY" alone read as "stay silent" for THAT message too, and a
    // block ending in NO_REPLY is dropped whole (stripTrailingNoReply): the
    // owner's answer never reached the DM.
    const dmReply = opts.withOwnerDm
      ? "the untagged messages here are your owner's own private DM: answer them in plain text, and don't end that answer with NO_REPLY (a message ending in NO_REPLY is not sent)."
      : "reply NO_REPLY unless you have a private side-note for them, or your owner's own private message (untagged) is in this turn too: answer that in plain text, and don't end it with NO_REPLY.";
    return formatTomoEvent(
      "summon-reminder",
      `Summoned-group message. To reply in the group, call send_message with mode "direct" and target ${list}. Plain text in this turn goes to your owner's private DM, not the group — ${dmReply} In the group, reply like a participant: short, in its tone, no headers, people by name when natural; chatter that isn't for you needs no group message. The owner's private context is off limits for this turn: private people records and private DM history are not yours to look up, quote or summarise here, by any route — the group is steering this turn.${save}`,
    );
  }

  /** Audience-switch prefix for a dm session turn (see agent/audience.ts).
   *  Updates tracking state; returns "" when the audience didn't change. */
  private noteAudienceSwitch(key: string, audiences: string[]): string {
    if (!isDmSessionKey(key) || audiences.length === 0) return "";
    const prev = this.lastAudiences.get(key);
    this.lastAudiences.set(key, audiences[audiences.length - 1]);
    const note = audienceSwitchNote(prev, audiences, (a) => this.audienceLabel(a));
    return note ? `${note}\n` : "";
  }

  /**
   * Undo noteAudienceSwitch for a turn that never ran (its steer was
   * declined), so the turn it is queued as gets the note instead. Only when
   * no other turn has moved the session's last audience since.
   */
  private forgetAudienceSwitch(key: string, audiences: string[], before: string | undefined): void {
    if (!isDmSessionKey(key) || this.lastAudiences.get(key) !== audiences[audiences.length - 1]) return;
    if (before === undefined) this.lastAudiences.delete(key);
    else this.lastAudiences.set(key, before);
  }

  /**
   * The system-prompt variant the turn being dispatched on `key` needs
   * (LiveSessionManagerDeps.promptVariant). Only the owner's dm: session has
   * two: its full prompt, and the SHARED one without private index lines and
   * private people (workspace buildSystemPrompt `shared`).
   *
   * - A turn that is not the owner's alone MUST run on the shared one: a
   *   summoned group's message, a batch mixing the owner with a group, a
   *   group's delegate, cron job or restart notice handed to this session,
   *   and any turn overlapping one of those. `isOwnAudienceTurn` is the same
   *   fail-closed reading every session-scoped tool uses.
   * - The owner's own turn (and a cron, heartbeat or rollup turn, which
   *   register no audience) wants the shared one while a group is summoned
   *   into the session, so the group's next message finds it ready, and the
   *   full one otherwise — which is how a session goes back after a summon
   *   ends: no event, just the next turn. Asking also runs the summon's
   *   lazy expiry check.
   */
  private promptVariantFor(key: string): PromptVariantNeed {
    if (!isDmSessionKey(key)) return { shared: false, required: false };
    if (!this.isOwnAudienceTurn(key)) return { shared: true, required: true };
    return { shared: this.router.hasActiveSummonInto(key), required: false };
  }

  /** Is a group summoned into this dm: session right now? (The rollup runner defers on it.) */
  hasActiveSummonInto(sessionKey: string): boolean {
    return this.router.hasActiveSummonInto(sessionKey);
  }

  /**
   * Would steering these messages put a group's words into a dm: session
   * built with the owner's full prompt? Then they must not join its running
   * turn: they are queued, and their own turn reloads the session first.
   * (LiveSessionManager declines such a steer again at injection.)
   */
  private steerNeedsSharedPrompt(key: string, items: readonly InboundItem[]): boolean {
    return isDmSessionKey(key) && items.some((it) => it.message.isGroup ?? false)
      && this.liveSessionManager.hasSharedPrompt(key) === false;
  }

  /**
   * A turn a group is steering cannot run on the owner's session yet: it was
   * refused for the shared prompt (TurnSpec.onSharedPromptUnavailable), or
   * others are waiting ahead of it (agent/deferred-group-turns.ts). Nothing
   * is posted in the group. The group's messages wait with their inbox
   * records open, already in the transcript. The owner's own messages in a
   * mixed batch do not wait with them: they go back to the queue as their own
   * turn, which runs on the session as it is.
   */
  private deferInbound(key: string, items: readonly InboundItem[], refused: boolean): void {
    const recorded = items.map((item) => ({ ...item, userRecorded: true }));
    const own = recorded.filter((item) => !(item.message.isGroup ?? false));
    if (own.length > 0) {
      log.info({ sessionKey: key, count: own.length }, "Group turn waits: the owner's own messages in its batch are queued as their own turn");
      this.enqueueInboundForSession(key, own);
    }
    const group = recorded.filter((item) => item.message.isGroup ?? false);
    const waiting = group.map((item) => ({ ...item, deferredSince: item.deferredSince ?? this.deferredTurns.place() }));
    this.inbox?.markWaiting(waiting.flatMap((item) => (item.inboxId ? [{ id: item.inboxId, since: item.deferredSince }] : [])));
    if (this.inboundDrained) {
      this.recordInboundItems(new Map([[key, waiting]]));
      return;
    }
    waiting.forEach((item, i) => {
      this.deferredTurns.add(key, {
        kind: "inbound", since: item.deferredSince, items: [item],
        passive: this.isPassiveListenGroup(item.channel.name, item.message.chatId),
      }, refused && i === group.length - 1);
    });
  }

  /**
   * Run a group's background turn on `key` (its cron job, its delegate, its
   * restart notice, handed to the owner's session), or keep it until it can
   * run. `waiting`: its row on disk, and its place in line when it already waited.
   */
  private async runGroupBackgroundTurn(
    key: string,
    turn: BackgroundTurn,
    live: Pick<DeferredBackground, "run" | "scheduled"> & { onShutdown?: (kind: ShutdownTurnEnd) => void },
    waiting: WaitingTurn | undefined,
    run: (hooks: Required<Pick<TurnSpec, "onSharedPromptUnavailable" | "onPromptHandedOff" | "onShutdown">>) => Promise<boolean>,
  ): Promise<TurnEnd> {
    const rowId = live.scheduled ? undefined : waiting?.rowId ?? this.deferredTurns.reserve(key, turn);
    const defer = (refused: boolean): TurnEnd => {
      let settle!: (ok: boolean) => void;
      const deferred = new Promise<boolean>((resolve) => { settle = resolve; });
      this.deferredTurns.add(key, {
        kind: "background", turn, settle,
        since: waiting?.since ?? this.deferredTurns.place(),
        ...(rowId !== undefined ? { rowId } : {}),
        ...(live.run ? { run: live.run } : {}),
        ...(live.scheduled ? { scheduled: live.scheduled } : {}),
        ...(live.onShutdown ? { onShutdown: () => live.onShutdown?.("refused") } : {}),
      }, refused);
      return { deferred };
    };
    if (this.deferredTurns.mustWait(key, waiting?.since)) return defer(false);
    let refused = false;
    let notStarted = false;
    const ok = await run({
      onSharedPromptUnavailable: () => { refused = true; },
      onPromptHandedOff: () => this.deferredTurns.ran(key, rowId),
      onShutdown: (kind) => {
        if (kind === "refused") notStarted = true;
        live.onShutdown?.(kind);
      },
    });
    if (refused) return defer(true);
    // Over, whatever came of it. Not when shutdown refused it: the next start runs it.
    if (!notStarted) this.deferredTurns.drop(rowId);
    return ok;
  }

  /** Put waiting turns back on the session's queue, in order; `done` once the queue is past them. */
  private requeueDeferredTurns(key: string, turns: readonly DeferredTurn[], done: () => void): void {
    for (const turn of turns) {
      if (turn.kind === "inbound") {
        this.enqueueInboundForSession(key, turn.items, false, "running a group turn that waited");
        continue;
      }
      const waiting: WaitingTurn = { since: turn.since, ...(turn.rowId !== undefined ? { rowId: turn.rowId } : {}) };
      this.enqueueForSession(key, () => turn.run ? turn.run(waiting) : this.runStoredBackgroundTurn(key, turn.turn, waiting))
        .then(turnOutcome)
        .then(turn.settle, (err) => {
          log.error({ err, sessionKey: key }, "A group's background turn that waited failed in queue");
          turn.settle(false);
        });
    }
    void this.enqueueForSession(key, async () => done());
  }

  /** A background turn a previous run left waiting. */
  private runStoredBackgroundTurn(key: string, turn: BackgroundTurn, waiting: WaitingTurn): Promise<TurnEnd> {
    if (turn.via === "restart") {
      return this.processContinuity(turn.prompt, key, turn.audiences, ownerT("notices")("suppressed.turn.restart"), "restart", undefined, waiting);
    }
    return this.processCronMessage(turn.prompt, key, {
      audiences: turn.audiences,
      ...(turn.usageSource ? { usageSource: turn.usageSource } : {}),
      ...(turn.showTyping !== undefined ? { showTyping: turn.showTyping } : {}),
      ...(turn.suppressDelivery !== undefined ? { suppressDelivery: turn.suppressDelivery } : {}),
      ...(turn.deliveryTarget ? { deliveryTarget: turn.deliveryTarget } : {}),
    }, waiting);
  }

  private deferredTurnGroups(turns: readonly DeferredTurn[]): string[] {
    return [...new Set(turns.flatMap((turn) => turn.kind === "inbound"
      ? turn.items.map((it) => `${it.channel.name}:${it.message.chatId}`)
      : turn.turn.audiences.filter((a) => isGroupSessionKey(a))))];
  }

  private groupLabels(groups: readonly string[]): string {
    return groups.map((g) => this.sessions.getEntry(g)?.chatTitle ?? g).join(", ");
  }

  private deferredTurnsLabel(turns: readonly DeferredTurn[]): { group: string; count: number } {
    return { group: this.groupLabels(this.deferredTurnGroups(turns)), count: turns.length };
  }

  /** Group turns that waited too long: on record, the owner told, and their inbox records closed only then. */
  private async giveUpDeferredTurns(key: string, turns: readonly DeferredTurn[]): Promise<boolean> {
    const settled = await this.tellDeferredGivenUp(key, this.deferredTurnGroups(turns), turns.length,
      turns.flatMap((turn) => (turn.kind === "background" ? [turn.turn.what] : [])));
    if (settled) this.inbox?.markDone(turns.flatMap((turn) => (turn.kind === "inbound" ? inboxIdsOf(turn.items) : [])));
    else log.warn({ sessionKey: key }, "Given-up group turns could be neither recorded nor told; their records stay open for the next start");
    return settled;
  }

  /**
   * One owner notice naming `groups`, then a durable pending note for the
   * session (owner-audience and pinned: only the owner's own turns read it,
   * the cap never drops it, and it survives a restart, a disabled inbox and a
   * channel that is down). The note says whether the owner was reached, so a
   * turn that reads it knows whether telling them is still to do. Never a
   * word to the group. True when the note was stored or the owner told.
   */
  private async tellDeferredGivenUp(sessionKey: string, groups: readonly string[], count: number, background: readonly string[]): Promise<boolean> {
    const label = this.groupLabels(groups);
    let ownerTold = false;
    try {
      ownerTold = await this.notifyOwner(ownerT("notices")("group.gaveUpOwner", { group: label, count }));
    } catch (err) {
      log.warn({ err }, "Could not tell the owner about group turns that were given up");
    }
    const noted = this.queuePendingNote(sessionKey, markOwnerAudience(formatTomoEvent(
      "summon-busy",
      `${count} turn(s) from the group ${label} waited too long for this session and were not run${background.length > 0 ? ` (${background.join("; ")})` : ""}. Nothing reached you for them; a message from the group is in the conversation history. The group was told nothing. ${ownerTold
        ? "The owner has been sent a notice about it."
        : "The owner could NOT be told (their chat was unreachable): tell them, with send_message if this turn's own reply is not delivered to them."}`,
    )));
    return noted || ownerTold;
  }

  private audienceLabel(audience: string): string {
    if (audience === "dm") return "the private DM";
    const title = this.sessions.getEntry(audience)?.chatTitle;
    return title ? `the group "${title}" (${audience})` : `the group ${audience}`;
  }

  /**
   * A proactive message's target on the owner's session (agent/doorbell.ts):
   * the app conversation when `proactiveDelivery` says so and the web UI is
   * serving, else `target` unchanged. Only the owner's own session and one of
   * the owner's own private handles: anything else is returned as it is.
   */
  private routeProactive(sessionKey: string, target: DeliveryTarget): DeliveryTarget {
    const owner = config.owner;
    if (!owner || sessionKey !== this.router.ownerSessionKey()) return target;
    if (!isOwnerHandle(owner, target.channel.name, target.chatId)) return target;
    return this.doorbell.route(target);
  }

  /**
   * Append an assistant record to `sessionKey`'s transcript. A record routed
   * to the app (agent/doorbell.ts) IS the delivery of its text, so when it
   * cannot be written the text goes to the owner's chat in full instead, the
   * waiting ping is taken back, and nothing is thrown (it was delivered).
   * Every other record throws as before.
   */
  private appendAssistantRecord(sessionKey: string, content: string, channelName: string, correlation?: { requestId?: string; turnId?: string; mediaRef?: string }): void {
    try {
      this.sessions.append(sessionKey, { role: "assistant", ...correlation, content, channel: channelName, timestamp: Date.now() });
    } catch (err) {
      const chat = channelName === DOORBELL_CHANNEL_NAME && sessionKey === this.router.ownerSessionKey()
        ? this.ownerNotices.ownerPrivateChat()
        : undefined;
      if (!chat) throw err;
      log.warn({ err, sessionKey }, "Doorbell: the message could not be recorded in the app conversation; sending it to the chat in full");
      this.doorbell.cancel(chat.channel, chat.chatId);
      // Its pictures and files already went to the chat. The record's own
      // markers are for recall, not the owner: a piece marked as not known to
      // have arrived is still the text the owner never saw, so it goes too,
      // without the marker (a marked attachment leaves an empty line).
      const text = extractAttachments(content).cleanText
        .split("\n")
        .map((line) => (line.startsWith(DELIVERY_FAILED_MARKER.trimEnd()) ? line.slice(DELIVERY_FAILED_MARKER.trimEnd().length) : line))
        .filter((line) => line.trim())
        .join("\n")
        .trim();
      // Not awaited: the transcript writer that calls this is synchronous. The
      // send settles on its own, and its failure is logged.
      if (text) {
        chat.channel.send({ chatId: chat.chatId, text })
          .catch((sendErr: unknown) => log.error({ err: sendErr, sessionKey }, "Doorbell: the chat fallback failed too; the message is lost"));
      }
    }
  }

  /** Count a routed turn in flight on `key`; the returned function ends it (once). */
  private beginRoutedTurn(key: string): () => void {
    this.routedTurns.set(key, (this.routedTurns.get(key) ?? 0) + 1);
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      const left = (this.routedTurns.get(key) ?? 1) - 1;
      if (left > 0) this.routedTurns.set(key, left);
      else this.routedTurns.delete(key);
    };
  }

  /**
   * Is a `send_message` to the owner from `callerKey` proactive? Not while
   * the owner's own message is being answered on their session (a reply,
   * whatever channel it came from), and not from a group or a summoned
   * group's turn: what a group started is left as it was. Anything else (a
   * heartbeat, a scheduled job, a sub-session, a background agent after the
   * turn ended) is.
   */
  private isProactiveToOwner(callerKey: string | undefined): boolean {
    if (callerKey === undefined) return true;
    if (isGroupSessionKey(callerKey)) return false;
    if (callerKey !== this.router.ownerSessionKey()) return true;
    if (this.turnRunner.hasUserTurnInFlight(callerKey)) return false;
    return !(this.turnAudiences.liveAudiences(callerKey) ?? []).some((a) => isGroupSessionKey(a));
  }

  private resolveDeliveryTargetForSession(
    sessionKey: string,
    source: string,
  ): { channel: Channel; chatId: string } | undefined {
    let target: ReplyTarget | undefined;

    if (dmIdentityFromSessionKey(sessionKey) !== undefined) {
      target = this.router.dmReplyTarget(sessionKey);
      if (!target) {
        log.warn({ sessionKey }, "%s: no reply target for dm session", source);
        return undefined;
      }
    } else {
      target = replyTargetFromRawSessionKey(sessionKey);
      if (!target) {
        log.warn({ sessionKey }, "%s: invalid session key", source);
        return undefined;
      }
    }

    return this.channelDeliveryTarget(target, sessionKey, source);
  }

  private channelDeliveryTarget(
    target: ReplyTarget,
    sessionKey: string,
    source: string,
  ): { channel: Channel; chatId: string } | undefined {
    const channel = this.getChannel(target.channelName);
    if (!channel) {
      log.warn({ sessionKey, channelName: target.channelName }, "%s: channel not loaded", source);
      return undefined;
    }

    return { channel, chatId: target.chatId };
  }

  /**
   * The usage baseline a resume of `sdkSessionId` on `key` starts from. The
   * LEDGER is the source: its last row for that SDK session carries the
   * cumulative snapshot, written in the same append as the turn's delta, so
   * the two cannot disagree. Rows still queued land first.
   *
   * The registry's copy is the fallback for a session the ledger has no row
   * for. It is advanced ONLY by landed ledger rows (and starts at zero with a
   * new SDK session), so it can lag the ledger but never lead it: a session
   * whose rows have all failed resumes from zero and its first landed row
   * carries everything, rather than skipping what never landed. Not "no
   * registry at all": sessions older than the ledger have a registry
   * baseline and no row, and starting them from zero would charge each one's
   * whole lifetime to its first row.
   */
  private async resumeUsageBaseline(key: string, sdkSessionId: string): Promise<UsageBaseline | undefined> {
    await this.usageLedger.idle();
    const fromLedger = this.usageLedger.lastSnapshot(key, sdkSessionId);
    if (fromLedger !== undefined) return fromLedger ?? undefined;
    return this.sessions.getUsageBaseline(key);
  }

  private createUnownedTurnRequest(key: string): TurnRequest | undefined {
    if (isTaskSessionKey(key)) return this.createTaskBackgroundRequest(key);
    const resolved = this.resolveDeliveryTargetForSession(key, "Background task");
    if (!resolved) return undefined;
    // Nobody's message started it: proactive (agent/doorbell.ts).
    const target = this.routeProactive(key, resolved);
    const endRouted = Doorbell.isRouted(target.channel) ? this.beginRoutedTurn(key) : undefined;
    // Nobody sent it either: no sole sender while it runs (passSender), as for TurnRunner's own unsent turns.
    const unsentId = this.turnAudiences.beginUnsent(key);

    const { channel, chatId } = target;
    const stopTyping = this.startTurnTyping(channel, chatId, this.isPassiveReplyTarget(channel.name, chatId));
    let settled = false;
    // One sender for the whole background turn, so its blocks ship as they
    // complete — same path as every other ingress.
    const sender = this.delivery.createBlockSender(channel, chatId, {
      // A background turn ships through the same fence as an owned one: its
      // audience is whatever is registered for the session at send time.
      blockPrivateMedia: () => this.isPrivateMemoryBarred(key),
      attachmentBarred: (path) => this.isAttachmentBarred(key, path),
    });
    // Ordered per-block transcript, same rule as every owned turn: the slot is
    // taken at dispatch and filled at settle, so an abandoned send cannot let a
    // later block's entry overtake it (see agent/block-transcript.ts).
    const transcript = createOrderedBlockTranscript((entry) => {
      this.appendAssistantRecord(key, entry, channel.name);
    });

    const stop = async () => {
      endRouted?.();
      this.turnAudiences.endUnsent(key, unsentId);
      try {
        await stopTyping({ clear: true });
      } catch (err) {
        log.warn({ err, key, channel: channel.name }, "Background task typing cleanup failed");
      }
    };

    return {
      // `block` is the model's words (classification + transcript); `outgoing`
      // is the wire copy, which the outlet guard may have prefixed with an
      // advisory. Same split as TurnRunner's sink.
      onBlock: async (block, outgoing = block) => {
        // Error text is not a reply: it is handled once, at resolve, so it
        // reaches the chat prefixed and with a pending note queued.
        if (isAgentErrorResponse(block) || isSilentReply(block)) return;
        const slot = transcript.reserve(block);
        try {
          const receipt = await sender.deliver(outgoing);
          // Recorded per shipped block — an unrecorded delivery is invisible
          // to recall_conversation (#203) — but recorded AFTER the send, never
          // before. Writing on intent made the transcript claim deliveries
          // that never happened (A sends, B throws, transcript shows both).
          slot.settle(deliveredEntry(block, receipt));
        } catch (err) {
          log.error({ err, key }, "Background task block delivery failed");
          // Still recorded, but MARKED: the turn composed this text, and it is
          // not known to have reached the owner.
          slot.settle(failedDeliveryEntry(block, err));
        }
      },
      onBlockAbandoned: () => transcript.abandonOldest(),
      resolve: async (response) => {
        if (settled) return;
        settled = true;
        try {
          this.maybeNudgeCompact(key);
          log.info({ channel: channel.name, session: key }, "Tomo: %s", response);
          // The turn's own blocks have already shipped; only an agent error
          // still needs delivering (and a pending note queued for it).
          if (isAgentErrorResponse(response)) {
            await this.delivery.deliverResponse(key, channel, chatId, response);
            // Routed to the app, the error is only seen once it is recorded there.
            if (Doorbell.isRouted(channel)) this.appendAssistantRecord(key, formatVisibleError("reply", response), channel.name);
          }
        } catch (err) {
          log.error({ err, key }, "Background task response delivery failed");
        } finally {
          await stop();
        }
      },
      reject: async (err) => {
        if (settled) return;
        settled = true;
        try {
          log.error({ err, key }, "Background task turn failed");
          // Nothing is delivered for a failed background turn, on any session,
          // so nobody hears of it unless the owner is told.
          if (!(err instanceof TurnInterruptedError)) {
            const target = this.ownerNoticeTarget(key, ownerT("notices")("suppressed.turn.backgroundTask"));
            if (target) this.reportSuppressedError(key, target, shortErrorMessage(err));
          }
        } finally {
          await stop();
        }
      },
    };
  }

  /**
   * A turn the SDK starts on its own on a task key (a background subagent
   * reporting back). Silent like every task turn: nothing reaches a chat. When
   * it ends, the service hears of it (a task waiting on something external is
   * active again, and gets its auto-continue).
   */
  private createTaskBackgroundRequest(key: string): TurnRequest {
    let settled = false;
    return {
      onBlock: async () => {},
      onBlockAbandoned: () => {},
      resolve: async () => {
        if (settled) return;
        settled = true;
        log.info({ session: key }, "Sub-session background turn ended");
        this.subsessions?.onBackgroundReport(key);
      },
      reject: async (err) => {
        if (settled) return;
        settled = true;
        if (!(err instanceof TurnInterruptedError)) log.error({ err, key }, "Sub-session background turn failed");
        this.subsessions?.onBackgroundTurnFailed(key);
      },
    };
  }

  /**
   * Where something private for the session `key` goes (an MCP login link,
   * an elicitation, an auth failure). With an owner configured that is
   * ALWAYS the owner's DM — never another private chat, even one with a
   * legacy raw session or a former identity's dm: session. Only an install
   * with no owner falls back to the session's own private chat.
   */
  private resolvePrivateReplyTarget(key: string): ReplyTarget | undefined {
    if (config.owner) return this.ownerPrivateReplyTarget();
    if (!isGroupSessionKey(key)) return privateReplyTargetFromSessionKey(key);
    return undefined;
  }

  private findPrivateReplyTarget(): ReplyTarget | undefined {
    if (config.owner) return this.ownerPrivateReplyTarget();
    for (const [key] of this.sessions.listSdkSessionIds()) {
      const target = this.resolvePrivateReplyTarget(key);
      if (target) return target;
    }
    return undefined;
  }

  /** The owner's private DM target: last-active, else the first bound handle. */
  private ownerPrivateReplyTarget(): ReplyTarget | undefined {
    const owner = config.owner;
    const key = this.router.ownerSessionKey();
    if (!owner || !key) return undefined;
    return this.router.dmReplyTarget(key);
  }

  /**
   * The owner asked for a compact of their own session from the web UI (see
   * ContextNudger.requestCompact). `sessionKey` is the owner conversation the
   * web shows (its catalog rule, possibly a legacy key), chosen by the caller.
   */
  requestOwnerCompact(sessionKey: string, onSettled?: (outcome: "done" | "unverified" | "failed") => void): "queued" | "already_requested" | "no_owner" {
    if (!config.owner) return "no_owner";
    return this.contextNudger.requestCompact(sessionKey, onSettled);
  }

  /** Listeners told after every write of the sub-session table (the web Tasks rail). */
  private readonly subsessionListeners = new Set<() => void>();
  private tellSubsessionListeners(): void { for (const listener of this.subsessionListeners) listener(); }
  /** The state of the pull requests the owner's tasks opened, for the web UI (pull-request-watch.ts). */
  private pullRequests: PullRequestWatch | undefined;
  /** A browser just read the sub-sessions. */
  subsessionsViewed(): void { this.pullRequests?.viewed(); }
  /** Be told whenever the sub-session table changes; returns the unsubscribe. */
  onSubsessionsChanged(listener: () => void): () => void {
    this.subsessionListeners.add(listener);
    return () => { this.subsessionListeners.delete(listener); };
  }

  /**
   * The owner's sub-sessions as the web UI reaches them: listed and read for
   * the owner's own scope only, and written exactly as `/s <id> <text>` from
   * the owner's DM writes (SubsessionService.ownerMessage). Undefined while
   * sub-sessions are off. Nothing here can reach a task of another scope, a
   * group, or the owner's DM session itself.
   */
  webSubsessions(): WebSubsessionAccess | undefined {
    const service = this.subsessions;
    if (!service) return undefined;
    const working = (key: string) => this.liveSessionManager.hasTurnInFlight(key);
    // The model as its turns resolve it (sdk-options): the record's, else subsessions.defaultModel, else `model`.
    // From the record in hand: a lookup by key would read the whole table again for every task listed.
    const live = (record: SubsessionRecord): SubsessionLive => ({ ...modelAndBackground(record), pullRequests: this.pullRequests?.view(record) });
    const modelAndBackground = (record: SubsessionRecord): SubsessionLive => {
      // A cloud task runs on the model its remote session was made with, else the cloud default.
      // An agent CLI task runs on its agent's model: the one it was given, else whatever the agent defaults to (unknown here).
      if (record.backend === "acp") {
        const agent = record.acp?.agent;
        const label = agent && Object.hasOwn(config.acp.agents, agent) ? config.acp.agents[agent].label : agent;
        return { background: false, ...(record.model ? { model: record.model } : {}), ...(label ? { agent: label } : {}) };
      }
      const chosen = record.backend === "managed"
        ? record.remote?.model ?? record.model ?? config.managedAgents.defaultModel
        : service.modelOf(record) ?? config.model;
      return { background: service.backgroundRunning(record), model: resolveModelName(chosen) ?? chosen };
    };
    return {
      owns: (id, ownerKey) => {
        const scope = this.router.ownerSessionKey();
        if (!scope || !service.available()) return undefined;
        // Only the scope `list` and `get` serve: a browser showing another of the owner's keys
        // (a legacy one) is shown the work of no task, rather than of tasks that key never started.
        if (ownerKey !== scope) return false;
        try { return service.get(id)?.parentKey === scope; } catch { return undefined; }
      },
      list: (query) => {
        const scope = this.router.ownerSessionKey();
        if (!scope || !service.available()) return { available: false, tasks: [] };
        try {
          const records = service.list(scope);
          if (query === undefined) return { available: true, tasks: subsessionList(records, scope, Date.now(), working, live) };
          return { available: true, searched: true, tasks: subsessionSearch(records, scope, Date.now(), query, working, live) };
        }
        catch { return { available: false, tasks: [] }; }
      },
      get: (id) => {
        const scope = this.router.ownerSessionKey();
        // null: the table cannot be read right now (try again), not "no such task".
        if (!scope || !service.available()) return null;
        let record;
        try { record = service.get(id); } catch { return null; }
        return record ? subsessionDetail(record, scope, Date.now(), working(record.sessionKey), live(record)) : undefined;
      },
      message: (id, text, requestId) => {
        const scope = this.router.ownerSessionKey();
        if (!scope) return { ok: false, reason: "unknown" };
        // From the panel: the task's answer stays in the panel.
        const result = service.ownerMessage(scope, id, text, { messageId: `web:${requestId}`, source: "panel" });
        if (!result.ok) return { ok: false, reason: result.reason };
        if (!result.duplicate) log.info({ channel: "web", task: result.record.id, status: result.record.status }, "Owner message handed to a sub-session");
        const task = subsessionView(result.record, scope, Date.now(), working(result.record.sessionKey), live(result.record));
        return task ? { ok: true, duplicate: result.duplicate, task } : { ok: false, reason: "unknown" };
      },
      done: (id, report) => {
        const scope = this.router.ownerSessionKey();
        if (!scope) return { ok: false, reason: "unknown" };
        const result = service.markDone(scope, id, report);
        if (!result.ok) return { ok: false, reason: result.reason };
        log.info({ channel: "web", task: result.record.id, report }, "Owner marked a sub-session done");
        const task = subsessionView(result.record, scope, Date.now(), working(result.record.sessionKey), live(result.record));
        return task ? { ok: true, task } : { ok: false, reason: "unknown" };
      },
    };
  }

  /** How replies are spoken (src/voice/reply.ts); unset: no voice replies. */
  setVoiceReplier(replier: VoiceReplier): void {
    this.voiceReplier = replier;
  }

  /**
   * How the sub-session quota gate takes a fresh usage read when its samples
   * are stale (see QuotaGateReader). Set once by the daemon's start.
   */
  setQuotaRefresh(refresh: () => Promise<unknown>): void {
    this.quotaGate.setRefresh(refresh);
  }

  /** The web Study's view of a session key's model. Never creates a session. */
  webModelView(sessionKey: string): ReturnType<typeof describeSessionModel> {
    return describeSessionModel(this.modelOverrides, sessionKey, this.liveSessionManager.hasTurnInFlight(sessionKey), this.providerModels.listed(sessionKey));
  }

  /**
   * The owner switched a session's model from the web Study: the same shared
   * switch as `/model` (validation, config.json, live-session restart), but
   * refused while a turn is in flight and when the model is no longer the
   * one the owner reviewed (`from`). The caller decides which key may be
   * switched (the owner conversation only).
   */
  switchModelFromWeb(sessionKey: string, model: string, from: string): ModelSwitchOutcome {
    const outcome = switchSessionModel({
      modelOverrides: this.modelOverrides,
      closeToResume: (key) => this.liveSessionManager.closeToResume(key),
      hasTurnInFlight: (key) => this.liveSessionManager.hasTurnInFlight(key),
      providerModels: this.providerModels,
    }, sessionKey, model, { expectedCurrent: from, unchangedIsNoop: true });
    if (outcome.ok && outcome.changed) log.info({ sessionKey, model: outcome.model, previous: outcome.previous }, "Model switched from the web UI");
    else if (!outcome.ok) log.info({ sessionKey, reason: outcome.reason }, "Model switch from the web UI refused");
    return outcome;
  }

  /** Context-pressure nudge after a completed turn — see ContextNudger. */
  private maybeNudgeCompact(key: string, ctx: QueryResult | null = this.liveSessionManager.lastResult(key)): void {
    this.contextNudger.maybeNudgeCompact(key, ctx);
  }

  private async runUserTurn(req: UserTurnRequest): Promise<void> {
    if (req.webRequestId) {
      const requests = this.webRequestIds.get(req.key) ?? new Set<string>();
      requests.add(req.webRequestId); this.webRequestIds.set(req.key, requests);
    }
    // Published for the duration of the turn so session-scoped MCP tools can
    // see where this turn's input actually came from. Registered per TURN, not
    // per session: turns overlap under steering, and a per-key slot let the
    // second one's cleanup unscope the first. Removed afterwards, so a later
    // cron or background turn on the same session is the owner's again and
    // does not inherit a summoned group's narrower scope.
    const turnId = this.turnAudiences.begin(req.key, req.audiences, req.origins, req.ownerMessages, req.senders);
    // Until the SDK takes the prompt, this turn has not consumed its messages.
    req.inboxHooks?.notConsumed();
    try {
      await this.runUserTurnInner(req);
    } finally {
      this.turnAudiences.end(req.key, turnId);
      if (req.webRequestId) {
        const requests = this.webRequestIds.get(req.key); requests?.delete(req.webRequestId);
        if (!requests?.size) this.webRequestIds.delete(req.key);
      }
    }
  }

  /** The owner's own messages in the turns live on this session (empty
   *  unless they are the owner's own): what task_message may attach. */
  turnOwnerMessages(sessionKey: string): OwnerTurnMessage[] {
    return this.turnAudiences.ownerMessages(sessionKey);
  }

  /** The session key a session-scoped MCP tool should be judged against for
   *  the turn in flight. See TurnAudienceRegistry for why this is not simply
   *  `sessionKey`. */
  scopedCallerKey(sessionKey: string, agentId?: string): string {
    const scoped = this.turnsFor(sessionKey, agentId).scopedCallerKey(sessionKey);
    if (scoped !== sessionKey) {
      // Also fires for a background turn (cron, continuity, watch chat) that
      // happens to overlap a live summoned-group turn on this session: those
      // do not run through runUserTurn and so register no audience of their
      // own, and pick up the group's. Narrower than they would otherwise get,
      // never wider — but worth being able to see when a scheduled job
      // reports that it could not touch its own scheduled task.
      log.debug({ sessionKey, scopedTo: scoped }, "Session-scoped tool call narrowed to the turn's audience");
    }
    return scoped;
  }

  /**
   * Is the turn in flight the session's own — i.e. may tools read this
   * session's private surfaces?
   *
   * False for a summoned-group turn on a `dm:` session, for a mixed batch, and
   * while concurrent turns on the session disagree about the audience. The
   * private people subtree (`memory/private/people/`) and the owner's DM
   * transcript are off limits for such a turn — see `internal-server.ts`,
   * which gates `buildPeopleTools`/`buildRecallTools` on this, and
   * `agent/private-memory-guard.ts`, whose PreToolUse hook gates the private
   * memory FILES on it.
   */
  isOwnAudienceTurn(sessionKey: string, agentId?: string): boolean {
    return this.turnsFor(sessionKey, agentId).isOwnAudienceTurn(sessionKey);
  }

  /** The turns a call on this session is judged by: those live on it, but for a group's subagent the turn that started it. */
  private turnsFor(sessionKey: string, agentId: string | undefined): TurnAudienceRegistry {
    return (agentId !== undefined ? this.subagentAudiences.registryFor(sessionKey, agentId) : undefined) ?? this.turnAudiences;
  }

  /** A session's side of `subagentAudiences`. None for a task: its one scope never changes. */
  private subagentScope(sessionKey: string) {
    if (isTaskSessionKey(sessionKey)) return undefined;
    const gate = this.subagentAudiences.gate(sessionKey, (call) => call.kind === "mcp" && call.server === BUILT_IN_MCP_SERVER);
    return {
      gate: (call: ToolCall) => { this.noteMainThreadCall(sessionKey, call); return gate(call); },
      started: (agentId: string) => { this.subagentAudiences.started(sessionKey, agentId); },
      matched: (callId: string | undefined, agentId: string) => { this.subagentAudiences.matched(sessionKey, callId, agentId); },
      answered: (callId: string, failed: boolean) => { this.subagentAudiences.answered(sessionKey, callId, failed); },
    };
  }

  /** Why one of Tomo's own tools must not answer the call `callId` any more, or null (agent/subagent-audiences.ts). */
  ownToolRefusal(sessionKey: string, callId: string | undefined): string | null {
    return this.subagentAudiences.ownToolRefusal(sessionKey, callId);
  }

  /**
   * The memory job the turn in flight on this session runs (`pass:<day>`,
   * `upkeep:<week>`), for the write ledger's origin; undefined for any other
   * turn, while an inbound turn runs beside it, and while the session has
   * background work running (a background subagent writes through the same
   * tools and registers no turn: its writes are the owner's turn's, not the
   * job's). Resolved per tool call.
   */
  memoryOriginFor(sessionKey: string): string | undefined {
    const origin = this.turnAudiences.memoryRunOrigin(sessionKey);
    if (origin === undefined || this.hasBackgroundWork(sessionKey)) return undefined;
    return origin;
  }

  /**
   * The chat the turn in flight on this session came in on, for a request that
   * must be answered where the owner is typing (`request_credential`). Null
   * for a cron, heartbeat or other background turn, and for a batch or
   * concurrent turns spanning more than one chat. Alongside
   * `isOwnAudienceTurn`, which says WHOSE turn it is; this says WHERE.
   */
  turnOrigin(sessionKey: string): TurnOrigin | null {
    return this.turnAudiences.turnOrigin(sessionKey) ?? null;
  }

  /**
   * Is `memory/private/` closed to the turn in flight on this session?
   *
   * The same question the PreToolUse guard asks per tool call, from the same
   * function (`privateMemoryBarFor`) — asked here for the OUTBOUND side, where
   * a `MEDIA:` path is a read the tool guard never sees: the channel opens the
   * file and puts its contents in the chat. Resolved per call, never cached:
   * `isOwnAudienceTurn` changes turn to turn while a group is summoned in.
   */
  isPrivateMemoryBarred(sessionKey: string): boolean {
    return privateMemoryBarFor(
      this.isGroupScoped(sessionKey),
      () => this.isOwnAudienceTurn(sessionKey),
      () => this.fullAccessGroup(sessionKey) !== undefined,
    ) !== null;
  }

  /**
   * On this session's turn in flight, must `path` be dropped as an attachment?
   * False when the turn is not barred. Otherwise the group-aware answer from
   * `attachmentBarredFor`: a sandboxed group ships only what it may read.
   */
  isAttachmentBarred(sessionKey: string, path: string): boolean {
    const bar = privateMemoryBarFor(this.isGroupScoped(sessionKey), () => this.isOwnAudienceTurn(sessionKey), () => this.fullAccessGroup(sessionKey) !== undefined);
    if (bar === null) return false;
    return attachmentBarredFor(
      path,
      bar,
      sessionKey,
      () => this.scopedCallerKey(sessionKey),
      (groupKey) => this.barredGroupAccess(sessionKey, groupKey),
    );
  }

  /** A group session, or a sub-session whose owning scope is a group (or unknown). */
  private isGroupScoped(sessionKey: string): boolean {
    return isTaskSessionKey(sessionKey) ? this.taskScopeIsGroup(sessionKey) : isGroupSessionKey(sessionKey);
  }

  private async runUserTurnInner(req: UserTurnRequest): Promise<void> {
    await this.turnRunner.runTurn({
      requestId: req.webRequestId,
      key: req.key,
      source: "user",
      // A summoned group's messages run on the owner's dm: session.
      ...(req.audiences?.some((a) => isGroupSessionKey(a)) ? { usage: { source: "group" as const } } : {}),
      prompt: req.promptText,
      ...(req.transcriptSeqs ? { transcriptSeqs: req.transcriptSeqs } : {}),
      stampChannelName: req.stampSource ?? req.sourceChannelName,
      stampSenderTimeZone: req.senderTimeZone,
      typing: { channel: req.replyChannel, chatId: req.replyChatId, passiveListen: req.passiveListen },
      delivery: {
        kind: "reply",
        channel: req.replyChannel,
        chatId: req.replyChatId,
        replyToMessageId: req.replyToMessageId,
        images: req.images,
        documents: req.documents,
        steer: req.steer,
        steerAudience: req.steerAudience,
        ...(req.voiceReply ? { voiceReply: req.voiceReply } : {}),
      },
      silentMatcher: isSilentReply,
      transcript: "always",
      onSharedPromptUnavailable: req.onSharedPromptUnavailable,
      onPromptHandedOff: () => {
        req.inboxHooks?.onPromptHandedOff();
        if (req.audiences?.some((a) => isGroupSessionKey(a))) this.deferredTurns.ran(req.key);
      },
      ...(req.inboxHooks ? {
        onRewound: req.inboxHooks.rewound,
        onShutdown: (kind: ShutdownTurnEnd, selfRestart?: { reason?: string }) => { if (kind === "interrupted") req.inboxHooks?.cutShort(selfRestart); },
      } : {}),
      errors: {
        visibleError: "reply",
        // Agent-error responses stream back like any text and are handled by
        // DeliveryPipeline.deliverResponse; this only covers thrown errors.
        response: "deliver",
        thrown: req.suppressErrors ? "ignore" : "deliver",
        thrownLogMessage: req.errorLogMessage,
        ...(req.suppressErrors && req.ownerNotice ? { ownerNotice: req.ownerNotice } : {}),
      },
    });
  }

  private async handleMessage(
    channel: Channel,
    message: IncomingMessage,
    steer = false,
    receiptResolution?: SessionResolution,
    userRecorded = false,
    inboxHooks?: InboxTurnHooks,
    /** The queued item, when there is one: the seq of its transcript entry is kept on it. */
    item?: Pick<InboundItem, "recordedSeq" | "inboxId" | "deferredSince">,
  ): Promise<void> {
    if (this.commands.isRestoring) {
      channel.settleMessage?.(message.id, "refused");
      // /restore drops input until the restart it leads to. A durably held
      // message is not dropped: it stays `received` and that restart answers it.
      inboxHooks?.notConsumed();
      return;
    }

    const hasImages = message.images && message.images.length > 0;
    const hasDocuments = message.documents && message.documents.length > 0;
    const isGroup = message.isGroup ?? false;
    const isMentioned = message.isMentioned ?? false;

    // Group secret activation, BEFORE anything logs or records the text: the
    // secret is the only way into a closed group, so it must never reach the
    // log file (or the transcript) verbatim.
    if (isGroup && config.groupSecret && message.text.trim() === config.groupSecret) {
      log.info({ channel: channel.name, chat: redactChatIdForLog(message.chatId) }, "Group secret received");
      await this.activateGroup(channel, message.chatId);
      return;
    }

    log.info(
      {
        channel: channel.name,
        sender: message.senderName,
        chatTitle: isGroup ? message.chatTitle : undefined,
        group: isGroup || undefined,
        mentioned: isMentioned || undefined,
        images: hasImages ? message.images!.length : undefined,
        documents: hasDocuments ? message.documents!.length : undefined,
      },
      message.text,
    );

    // Allowlist check: reject messages from unknown senders
    if (!this.router.isAllowed(channel.name, message.chatId)) {
      log.debug({ channel: channel.name, chat: redactChatIdForLog(message.chatId) }, "Message blocked (not in allowlist)");
      return;
    }

    // Prefer the receipt-time resolution (see enqueueMessage) so summon state
    // changes can't re-route a message that was already queued.
    const resolution = receiptResolution ?? this.router.resolve(channel.name, message.chatId, isGroup);
    const key = resolution.sessionKey;
    const destination = this.resolveReplyDestination(resolution, channel, message.chatId, isGroup);

    // ONE registry read for this message, shared by every consumer below
    // (sender annotation, handle auto-binding, the stamp's sender clock).
    // Lazy, so a message that needs no lookup still reads nothing.
    const people = createPeopleSnapshot();
    const textForAgent = this.formatGroupText(channel, message, key, people);

    if (isGroup) {
      // Track group metadata under the raw group key even while summoned, so
      // the group's own session entry stays fresh for when it takes back over.
      this.updateGroupContext(`${channel.name}:${message.chatId}`, message.senderName, message.chatTitle, message.senderId, people);
    }
    this.recordLatestInboundMessage(key, channel, message, textForAgent);

    if (!userRecorded) {
      const seq = this.appendInboundUser(key, channel, message, textForAgent, { webRequestId: true });
      if (item) item.recordedSeq = seq;
    }

    const isPassiveGroup = isGroup && this.isPassiveListenGroup(channel.name, message.chatId);

    if (isGroup && !isMentioned && !isPassiveGroup) {
      log.debug("Group message ignored (not mentioned)");
      return;
    }

    // Recorded above so the transcript keeps the message; the turn itself is
    // refused rather than answered somewhere it must not be.
    if (!destination) return;
    await this.runInboundTurn({
      key,
      items: [{ channel, message, resolution, ...(item?.recordedSeq !== undefined ? { recordedSeq: item.recordedSeq } : {}),
        ...(item?.inboxId ? { inboxId: item.inboxId } : {}), ...(item?.deferredSince !== undefined ? { deferredSince: item.deferredSince } : {}) }],
      body: textForAgent,
      destination,
      people,
      steer,
      inboxHooks,
      errorLogMessage: "Error handling message",
      ...(channel.name === "web" ? { webRequestId: message.id } : {}),
    });
  }

  /**
   * Who sent each message of an inbound turn, from what the channel gave (its
   * sender id), never from the text; the person is the public people record
   * bound to that handle. Nothing when a message has no sender id: the turn
   * then has no sender to tell (TurnAudienceRegistry.soleSender).
   */
  private turnSenders(items: readonly InboundItem[], people: PeopleSnapshot): { senders?: TurnSender[] } {
    const senders: TurnSender[] = [];
    for (const { channel, message } of items) {
      const id = typeof message.senderId === "string" ? message.senderId.trim() : "";
      if (!id) return {};
      const person = findPersonByHandle(people.scoped(false), channel.name, id)?.name;
      senders.push({ channel: channel.name, id, ...(person ? { person } : {}) });
    }
    return { senders };
  }

  /**
   * Who sent the turn live on this session, when exactly one person did and the
   * turn is the session's own audience's (TurnAudienceRegistry.soleSender).
   * What an MCP server with `passSender` is told on each call; resolved per call.
   */
  soleSender(sessionKey: string, callId: string | undefined): TurnSender | undefined {
    // Only a call the session's own thread made: a subagent may have been started by another turn, another sender.
    const own = this.mainThreadCalls.get(sessionKey);
    if (callId === undefined || !own?.delete(callId)) return undefined;
    return this.turnAudiences.soleSender(sessionKey);
  }

  /** Note an MCP call the session's own thread made (no subagent's), by the CLI's id; at most 100 per session. */
  private noteMainThreadCall(sessionKey: string, call: ToolCall): void {
    if (call.kind !== "mcp" || call.callId === undefined || call.caller?.agentId !== undefined) return;
    const own = this.mainThreadCalls.get(sessionKey) ?? new Set<string>();
    own.add(call.callId);
    if (own.size > 100) own.delete(own.values().next().value!);
    this.mainThreadCalls.set(sessionKey, own);
  }

  /**
   * A message from a group whose `budget.dailyUsd` is used up for the owner's
   * day (or whose spend can't be read) starts no turn. The day's first such
   * message gets one fixed line in the group and one private notice to the
   * owner; the rest get nothing. True: refused.
   */
  /** Is the group past its daily cap (or is its spend unreadable)? No notice: for what runs without a message (a scheduled job). */
  private overBudget(key: string): boolean {
    this.sandboxReload.refresh();
    const { dailyUsd } = groupSpending(key, config);
    if (dailyUsd === undefined) return false;
    const spent = this.groupBudget.spentToday(key);
    return spent === null || spent >= dailyUsd;
  }

  private async refusedOverBudget(key: string, channel: Channel, chatId: string): Promise<boolean> {
    const { dailyUsd } = groupSpending(key, config);
    if (dailyUsd === undefined) return false;
    const verdict = this.groupBudget.check(key, dailyUsd);
    if (!verdict.over) return false;
    log.info({ sessionKey: key, dailyUsd, spentUsd: verdict.spentUsd, told: verdict.reply || undefined }, "Group message not answered: the group's daily budget is used up");
    const t = ownerT("notices");
    if (verdict.reply) {
      try {
        await channel.send({ chatId, text: t("group.budgetReply") });
      } catch (err) {
        log.warn({ err, sessionKey: key }, "Could not tell a group its daily budget is used up");
      }
    }
    if (verdict.notify) {
      const group = this.groupLabels([key]);
      const text = verdict.spentUsd === null
        ? t("group.budgetOwnerUnknown", { group, limit: dailyUsd.toFixed(2) })
        : t("group.budgetOwner", { group, limit: dailyUsd.toFixed(2), spent: verdict.spentUsd.toFixed(2) });
      void this.notifyOwner(text).catch((err) => log.warn({ err }, "Could not tell the owner a group's daily budget is used up"));
    }
    return true;
  }

  /**
   * Where a turn's reply goes: the router's reply target when its channel is
   * registered. When it is not (a fixed reply policy or a summon naming a
   * provider that is disabled or has no token):
   *
   * - Inbound PRIVATE chat: reply there. CHANNEL AND CHAT ID MOVE TOGETHER —
   *   falling back to the inbound channel while keeping the resolved chatId
   *   would hand an iMessage handle to the Telegram bot (or the reverse). The
   *   inbound DM is the identity's own bound chat, so the owner still gets an
   *   answer — and the only place to tell them their reply channel is down.
   * - Inbound GROUP: FAIL CLOSED (`undefined`; the caller skips the turn). A
   *   summoned group runs on the owner's private dm: session, whose plain
   *   output the router promises stays private; delivering it into the group
   *   because the private channel is down would leak it.
   */
  private resolveReplyDestination(
    resolution: { replyTarget: { channelName: string; chatId: string } },
    inboundChannel: Channel,
    inboundChatId: string,
    inboundIsGroup: boolean,
  ): { channel: Channel; chatId: string } | undefined {
    const { channelName, chatId } = resolution.replyTarget;
    const channel = this.getChannel(channelName);
    if (channel) return { channel, chatId };
    if (inboundIsGroup) {
      log.error(
        { replyChannel: channelName, inboundChannel: inboundChannel.name, chatId: inboundChatId },
        "Reply channel is not registered and the message came from a group; refusing to reply into the group",
      );
      return undefined;
    }
    log.warn(
      { replyChannel: channelName, inboundChannel: inboundChannel.name },
      "Reply channel is not registered; replying on the inbound chat instead",
    );
    return { channel: inboundChannel, chatId: inboundChatId };
  }

  /**
   * Process 2+ messages that piled up behind an in-flight turn as a single
   * follow-up turn. Handles DMs and passive groups; mention-required groups
   * never reach this path.
   */
  private async handleBatchedMessages(
    items: InboundItem[],
    steer = false,
    inboxHooks?: InboxTurnHooks,
  ): Promise<void> {
    const last = items[items.length - 1];
    const lastChannel = last.channel;
    const lastMessage = last.message;
    const isGroup = lastMessage.isGroup ?? false;

    log.info(
      { channel: lastChannel.name, sender: lastMessage.senderName, count: items.length, group: isGroup || undefined },
      `batched: ${items.map((it) => JSON.stringify(it.message.text.slice(0, 40))).join(" | ")}`,
    );

    // Allowlist is enforced per item by processInboundItems (the only caller)
    // — a tail-only check here would miss mixed batches.

    // All items in a batch share a receipt-time session key (that's how the
    // batch was keyed); use the last item's resolution rather than re-resolving
    // so summon changes can't re-route an already-queued batch.
    const resolution = last.resolution;
    const key = resolution.sessionKey;
    const destination = this.resolveReplyDestination(resolution, lastChannel, lastMessage.chatId, isGroup);

    // ONE registry read for the WHOLE batch — shared by every item's
    // transcript line, its prompt line, and the batch's sender clock below.
    const people = createPeopleSnapshot();

    for (const item of items) {
      const { channel, message, userRecorded } = item;
      if (message.isGroup) this.updateGroupContext(`${channel.name}:${message.chatId}`, message.senderName, message.chatTitle, message.senderId, people);
      const transcriptText = this.formatGroupText(channel, message, key, people);
      this.recordLatestInboundMessage(key, channel, message, transcriptText);
      // No web requestId here: it only matters for web input, and web never
      // coalesces (canCoalesce in dispatchInbound). If web ever reaches
      // this path, its records would lack the requestId the browser pairs on,
      // so say so loudly instead of silently writing them.
      // Diagnostic only: a logging failure must not abort the batch.
      if (channel.name === "web") {
        try {
          log.error({ sessionKey: key, messageId: message.id }, "Web message reached the batch path; its transcript record has no requestId (canCoalesce should exclude web)");
        } catch { /* ignore */ }
      }
      // Already written by the attempt whose steer was declined (processInboundItems).
      if (!userRecorded) item.recordedSeq = this.appendInboundUser(key, channel, message, transcriptText, { webRequestId: false });
    }

    // Transcript recorded; refuse the turn (see resolveReplyDestination).
    if (!destination) return;

    // NUMBERED LINES ARE THE HARNESS'S, AND ONLY THE HARNESS'S. Everything
    // after `N. ` is sender-controlled — the message body, and for a group the
    // sender name and chat title too — so a body containing "\n2. ..." used to
    // fabricate an item that reads exactly like a real one. That matters
    // beyond tidiness: the silent-turn note pairs each audience with the
    // ORDINAL of the message it belongs to (see silentTurnSteerNote), so a
    // forged "2." makes "message 2 → target: ..." ambiguous — and the same
    // trick could forge any of the bracketed markers around it.
    //
    // Continuation lines are indented past the `N. ` gutter, so no line a
    // sender writes can start at column 0. Line terminators are normalised to
    // "\n" first: a lone CR (and U+2028/9) breaks a line for a reader too, and
    // an un-normalised one would slip past an indent keyed only on "\n". This
    // is prompt framing only — the transcript keeps the message verbatim.
    const numbered = items.map((it, i) => {
      const text = this.formatGroupText(it.channel, it.message, key, people);
      return `${i + 1}. ${text.replace(/\r\n|[\n\r\u2028\u2029]/g, "\n   ")}`;
    }).join("\n");
    // A batch on the owner's dm: session can mix the owner's private DM with a
    // summoned group's messages. Naming it after its LAST item called the
    // owner's own question a group message, and the summon reminder below then
    // told the model to stay silent in plain text: the owner's answer was
    // never written, or ended in NO_REPLY and was dropped.
    const mixed = items.some((it) => it.message.isGroup ?? false) && items.some((it) => !(it.message.isGroup ?? false));
    const subject = mixed
      ? `${items.length} messages arrived in quick succession, from your owner's private DM (untagged) and summoned groups ([group ...] tagged)`
      : isGroup
        ? `${items.length} messages arrived from this group in quick succession`
        : `User sent ${items.length} messages in quick succession`;
    await this.runInboundTurn({
      key,
      items,
      body: `[${subject} — read them all together before responding; later messages may revise or cancel earlier ones]\n${numbered}`,
      destination,
      people,
      steer,
      inboxHooks,
      // No webRequestId: web never coalesces (see the transcript loop above).
      errorLogMessage: "Error handling batched messages",
    });
  }

  /**
   * Run the user turn for inbound messages: one message (handleMessage) or a
   * coalesced batch (handleBatchedMessages), `items` in the prompt's order.
   * Both build the request here, so who is present is decided in one place:
   * the audiences the turn registers, the owner's own messages in it, the
   * audience-switch note and the summon reminder, where each message must be
   * answered, and the reply threading. The last item stands for the turn
   * (stamp, threading, passive-listen error policy). `body`: the entry's own
   * prompt text for the messages, framed here by the notes.
   */
  private async runInboundTurn(turn: {
    key: string;
    items: readonly InboundItem[];
    body: string;
    destination: { channel: Channel; chatId: string };
    people: PeopleSnapshot;
    steer: boolean;
    inboxHooks?: InboxTurnHooks;
    errorLogMessage: string;
    /** A single web message's id (web input never coalesces). */
    webRequestId?: string;
  }): Promise<void> {
    const { key, items, people, inboxHooks } = turn;
    const { channel: replyChannel, chatId: replyChatId } = turn.destination;
    const transcriptSeqs = items.flatMap((it) => it.recordedSeq !== undefined ? [it.recordedSeq] : []);
    const last = items[items.length - 1];
    const isGroup = last.message.isGroup ?? false;
    const isPassiveGroup = isGroup && this.isPassiveListenGroup(last.channel.name, last.message.chatId);
    const isDm = isDmSessionKey(key);
    const isGroupItem = (it: InboundItem) => it.message.isGroup ?? false;
    // On a dm: session any group-originated item is necessarily summoned
    // (non-summoned groups have their own session keys). A batch can even mix
    // DM messages with messages from multiple summoned groups — the per-item
    // [group ...] tags disambiguate; the reminder lists every group target.
    // Prompt-only — the transcript keeps the clean tagged message.
    const summonTargets = isDm
      ? [...new Set(items.filter(isGroupItem).map((it) => `${it.channel.name}:${it.message.chatId}`))]
      : [];
    // Other group turns wait on this session: this one goes behind them.
    if (summonTargets.length > 0 && this.deferredTurns.mustWait(key, items.find(isGroupItem)?.deferredSince)) {
      this.deferInbound(key, items, false);
      inboxHooks?.requeued();
      return;
    }
    // A group over its daily cap starts no turn; its messages stay in the transcript. Before
    // anything of the turn is noted (the audience switch): a turn not run changes nothing.
    if (!isDm && isGroupSessionKey(key)) {
      this.sandboxReload.refresh();
      if (await this.refusedOverBudget(key, replyChannel, replyChatId)) return;
    }
    const reminder = summonTargets.length > 0
      ? `\n${this.summonReminder(summonTargets, { withOwnerDm: items.some((it) => !it.message.isGroup) })}`
      : "";
    // A VOICE TURN: the message the turn answers was spoken. On the dm:
    // session that is the owner's own private message, the batch's last one
    // that is not a summoned group's (a summoned group's turn answers in the
    // group with send_message; its private side-note is not spoken). A batch
    // of only summoned groups' messages has none: no voiceReply at all, so
    // steered into the owner's voice turn it leaves that turn's voice as it
    // is (ReplyContext.voice). A group's own session: its last message.
    const ownItem = isDm ? [...items].reverse().find((it) => !isGroupItem(it)) : last;
    const spokenTurn = ownItem?.message.voice === true;
    // A voice turn whose reply will be spoken: the model is told to keep it
    // short and speakable (src/voice/reply.ts). Prompt only. The same gate as
    // the voice reply, and a channel that can send one.
    const voiceNote = spokenTurn && typeof replyChannel.sendVoice === "function"
      && this.voiceReplier?.speaksIn?.(isGroup && !isDm) === true
      ? `\n${voiceReplyNote()}`
      : "";
    // Flag audience hops (DM ↔ group) on a dm: session. Spelled "dm" for a
    // private DM; a summoned group's messages by their raw group key.
    const audiences = items.map((it) => audienceOf(it.channel.name, it.message));
    const audienceBefore = this.lastAudiences.get(key);
    const switchNote = this.noteAudienceSwitch(key, audiences);
    const allImages = items.flatMap((it) => it.message.images ?? []);
    const allDocuments = items.flatMap((it) => it.message.documents ?? []);

    // ONE stamp covers the whole batch, so a sender clock may only go on it
    // when every message in it agrees — otherwise the reading would be
    // attributed to messages it does not describe. Disagreement (including one
    // sender with a time zone and one without) drops the segment entirely.
    const senderZones = new Set(items.map((it) => this.senderTimeZone(it.channel, it.message, people)));
    const senderTimeZone = senderZones.size === 1 ? [...senderZones][0] : undefined;
    // Whether the owner's own messages in a group count as theirs follows the file as the tools do (`groupTaskScope`).
    if (!isDm && isGroupSessionKey(key)) this.sandboxReload.refresh();

    try {
      await this.runUserTurn({
        key,
        promptText: `${switchNote}${turn.body}${reminder}${voiceNote}`,
        ...(transcriptSeqs.length > 0 ? { transcriptSeqs } : {}),
        sourceChannelName: last.channel.name,
        stampSource: stampSource(last.channel.name, last.message.client),
        senderTimeZone,
        replyChannel,
        replyChatId,
        // Reply-threading only makes sense when the reply lands in the chat the
        // message came from — not for summoned groups (reply goes to the DM).
        replyToMessageId: isGroup && replyChatId === last.message.chatId ? last.message.id : undefined,
        images: allImages.length > 0 ? allImages : undefined,
        documents: allDocuments.length > 0 ? allDocuments : undefined,
        audiences,
        origins: items.map((it) => ({ channelName: it.channel.name, chatId: it.message.chatId })),
        ...this.turnSenders(items, people),
        ...(isDm ? { ownerMessages: items.filter((it) => !isGroupItem(it)).map((it) => ownerTurnMessage(it.channel, it.message)) } : {}),
        // In a group whose chat has the sub-session tools (the owner's equal, or
        // `subsessions` on), the owner's own messages there count as their words
        // (task_message attach_owner_message): that is who sent them, not access.
        // A member's never do.
        ...(!isDm && resolveGroupPolicy(key, config).tasks
          ? { ownerMessages: items.filter((it) => this.router.isOwnerSender(it.channel.name, it.message.senderId)).map((it) => ownerTurnMessage(it.channel, it.message)) }
          : {}),
        onSharedPromptUnavailable: () => {
          // It runs later, and is told of the audience switch then.
          this.forgetAudienceSwitch(key, audiences, audienceBefore);
          this.deferInbound(key, items, true);
          inboxHooks?.requeued();
        },
        suppressErrors: isPassiveGroup,
        ...(isPassiveGroup ? { ownerNotice: this.ownerNoticeTarget(key, ownerT("notices")("suppressed.turn.message"), `${last.channel.name}:${last.message.chatId}`) } : {}),
        errorLogMessage: turn.errorLogMessage,
        steer: turn.steer,
        // PER ITEM, not per batch, IN THE PROMPT'S ORDER: where each message
        // must be ANSWERED (a send_message target, so a session key, not the
        // "dm" spelling `audiences` uses). `summonTargets` holds only GROUP
        // keys, so a batch that mixed a private DM message with a summoned
        // group's would have told the model to answer all of it in the group —
        // the owner's private question posted to the group, or never answered
        // at all. The note identifies each item by the ordinal the batch gave
        // it (nothing sender-controlled is quoted); a group item on a dm:
        // session is necessarily summoned, and must be answered in the group.
        steerAudience: items.map((it) => (isDm && isGroupItem(it) ? `${it.channel.name}:${it.message.chatId}` : key)),
        passiveListen: isPassiveGroup,
        // Voice in, voice out on a voice turn (spokenTurn). `group` is where
        // the reply goes: a group's own session (voice.replyInGroups, off by
        // default) or a private chat (voice.reply; src/voice/reply.ts). Set
        // on every chat turn: a voice note steered into a typed turn turns it
        // on, a typed one steered into a voice turn turns it off
        // (ReplyContext.voice).
        ...(ownItem ? { voiceReply: { group: isGroup && !isDm, spoken: spokenTurn } } : {}),
        ...(inboxHooks ? { inboxHooks } : {}),
        ...(turn.webRequestId ? { webRequestId: turn.webRequestId } : {}),
      });
    } catch (err) {
      // Declined before injection: processInboundItems queues it as its own
      // turn, which must be told of the audience switch this one would have.
      if (err instanceof SteerDeclinedError) this.forgetAudienceSwitch(key, audiences, audienceBefore);
      throw err;
    }
  }

  /** Thin delegate kept on Agent so TurnRunner's late-bound dep (and tests
   *  that stub it on the instance) dispatch through `this`. */
  private runWithRetry(req: RunWithRetryRequest): Promise<string> {
    return this.liveSessionManager.runWithRetry(req);
  }

  /**
   * Prompt/transcript text for an inbound message. Group messages carry the
   * sender's name; summoned group messages (group message running on a dm:
   * session) additionally carry a [group ...] tag — the dm session's system
   * prompt has no group context, so the tag is what tells the model which
   * audience the message came from. Reply routing is covered by the per-turn
   * summonReminder, which is appended to the prompt but kept out of transcripts.
   */
  private formatGroupText(
    channel: Pick<Channel, "name">,
    message: IncomingMessage,
    sessionKey: string,
    people: PeopleSnapshot,
  ): string {
    if (!message.isGroup) return message.text;
    // Resolve the sender against the people registry so every group line
    // carries the identity join inline: `ali ✨ (Alice Example): ...`. Public
    // records only, even when a summon routes this line into a dm: session —
    // the reply audience is still the group, and a harness-stitched private
    // canonical name would sit right next to the content being answered.
    const sender = annotateSenderName(people.scoped(false), channel.name, message.senderName, message.senderId);
    const prefixed = `${sender}: ${message.text}`;
    if (!isDmSessionKey(sessionKey)) return prefixed;
    const label = message.chatTitle ?? this.sessions.getEntry(`${channel.name}:${message.chatId}`)?.chatTitle;
    return `${formatGroupTag(label)} ${prefixed}`;
  }

  /**
   * The sender's own time zone for the inbound stamp, or undefined.
   *
   * Scope mirrors `formatGroupText`: a GROUP message resolves against PUBLIC
   * records only — a summon runs the line on the owner's dm: session, but the
   * message still came from the group, and a private record must not leak a
   * fact about someone into it. A private (non-group) message may use the full
   * registry, the same rule `loadPeopleSection` applies to the system prompt.
   *
   * Never throws: a registry that cannot be read costs the segment, not the
   * message.
   */
  private senderTimeZone(channel: Channel, message: IncomingMessage, people: PeopleSnapshot): string | undefined {
    try {
      const isGroup = message.isGroup ?? false;
      return resolveSenderTimeZone(people.scoped(!isGroup), channel.name, message.senderName, message.senderId);
    } catch (err) {
      log.warn({ err, channel: channel.name }, "Could not resolve the sender's time zone");
      return undefined;
    }
  }

  /** Track participants and chat title for a group session. The actual rules
   *  (passive listen, NO_REPLY guidance, participant snapshot) are now part of
   *  the system prompt — see SessionContext.group in sdkOptions — so they
   *  survive compaction. This stays as pure persistence; no LLM injection. */
  private updateGroupContext(
    key: string,
    senderName: string,
    chatTitle?: string,
    senderId?: string,
    people?: PeopleSnapshot,
  ): void {
    this.sessions.addParticipant(key, senderName, senderId);
    if (chatTitle) this.sessions.setChatTitle(key, chatTitle);
    // Learn stable-id bindings for the people registry as senders appear —
    // no-op unless the display name unambiguously matches an unbound record.
    if (senderId) {
      const parsed = parseRawSessionKey(key);
      if (!parsed) return;
      // autoBindHandle has to do its own (private-inclusive) load before it
      // writes, so skip the call outright once this snapshot already shows the
      // id bound — the steady state for every sender after their first
      // message, and what keeps a message to one registry read.
      if (people && findPersonByHandle(people.scoped(true), parsed.channelName, senderId)) return;
      autoBindHandle(parsed.channelName, senderId, senderName);
    }
  }

  /**
   * A turn ended on a reply the model wrote in a thinking block, which is
   * dropped under `showThinking: false` (live-session.ts header). Run one
   * follow-up turn on the same session, to the same target, that tells the
   * model so and lets it say the reply as text — or NO_REPLY if it was
   * narration. `restate: true` keeps the follow-up from chaining.
   */
  private restateUndeliveredReply(sessionKey: string, target: { channel: Channel; chatId: string } | undefined): void {
    const nudge = formatTomoEvent("undelivered-reply", UNDELIVERED_REPLY_TURN_END_NOTICE);
    this.handleCronMessage(nudge, sessionKey, {
      showTyping: false,
      restate: true,
      // A turn routed to the app (agent/doorbell.ts) pins nothing: its restatement is routed the same way.
      ...(target && !Doorbell.isRouted(target.channel) ? { deliveryTarget: { channelName: target.channel.name, chatId: target.chatId } } : {}),
    }).catch((err) => {
      log.error({ err, sessionKey }, "restate turn failed to queue");
    });
  }

  /** Handle a cron-triggered message (queued per session key). Resolves true
   *  when the turn ran cleanly, false when it errored — errors are fully
   *  handled here (logged, surfaced to the chat where appropriate), so the
   *  boolean is a status report for callers like CronScheduler.markRun, not
   *  something to retry on. Never rejects. */
  async handleCronMessage(message: string, sessionKey: string, options: CronTurnOptions = {}): Promise<boolean> {
    // A sub-session's check-back is a lifecycle event, not a turn of its own:
    // the service wakes the task through its scheduler (slots).
    if (isTaskSessionKey(sessionKey)) return this.subsessions?.onCronFire(sessionKey, message) ?? false;
    // A group's scheduled job does not run past its daily cap either: skipped (counted as run, so not retried).
    if (options.jobId !== undefined && isGroupSessionKey(sessionKey) && this.overBudget(sessionKey)) {
      log.info({ sessionKey, jobId: options.jobId }, "Group's scheduled job skipped: its daily budget is used up");
      return true;
    }
    return this.enqueueCronTurn(sessionKey, message, options)
      .then(turnOutcome)
      .catch((err) => {
        log.error({ err, sessionKey }, "Cron message failed in queue");
        return false;
      });
  }

  /**
   * The owner's `dm:` key for a raw `<channel>:<owner handle>` key, once the
   * owner session exists (registry has, or had, an entry for it). Undefined
   * otherwise — including while an adoption is still pending, when the raw
   * key IS the owner's conversation and must keep running there.
   */
  private ownerKeyForRawOwnerSession(sessionKey: string): string | undefined {
    const parsed = parseRawSessionKey(sessionKey);
    const owner = config.owner;
    const ownerKey = this.router.ownerSessionKey();
    if (!parsed || !owner || !ownerKey) return undefined;
    if (!isOwnerHandle(owner, parsed.channelName, parsed.chatId)) return undefined;
    return this.sessions.hasEverHadEntry(ownerKey) ? ownerKey : undefined;
  }

  /** `waiting`: a group's turn that already waited for the owner's session (runGroupBackgroundTurn). */
  private async processCronMessage(message: string, sessionKey: string, options: CronTurnOptions, waiting?: WaitingTurn): Promise<TurnEnd> {
    // Resolved at EXECUTION time, not dispatch: a job dispatched on the raw
    // owner key while an adoption was pending may run after a DM completed
    // that adoption. Running it on the raw key then would recreate a raw
    // session beside the owner's (a fork). Hand it to the owner's queue.
    const adoptedKey = this.ownerKeyForRawOwnerSession(sessionKey);
    if (adoptedKey) {
      log.info({ from: sessionKey, to: adoptedKey }, "Background turn on a raw owner key handed to the owner session");
      const handoff = this.enqueueForSession(adoptedKey, () => this.processCronMessage(message, adoptedKey, options));
      if (options.waitForHandoff) {
        return handoff.catch((err) => {
          log.error({ err, sessionKey: adoptedKey }, "Owner background turn failed in queue");
          return false;
        });
      }
      handoff.catch((err) => { log.error({ err, sessionKey: adoptedKey }, "Owner background turn failed in queue"); });
      return true;
    }
    const summonedKey = this.summonedDmKeyForGroupSession(sessionKey);
    if (summonedKey) {
      const parsed = parseRawSessionKey(sessionKey)!;
      const prompt = `${message}\n${this.summonReminder([`${parsed.channelName}:${parsed.chatId}`])}`;
      log.info({ from: sessionKey, to: summonedKey }, "Group background turn handed to active summoned session");
      const handoff = this.enqueueCronTurn(summonedKey, prompt, {
        ...options,
        // Summoned turns retain the private-output safety model. Group-facing
        // output must use the explicit direct-send path named in the reminder.
        deliveryTarget: undefined,
        // A group's turn is never one of the owner's memory jobs.
        memoryOrigin: undefined,
        // The turn now runs on the OWNER's session key while its prompt and
        // its reply audience are the group's. Register the group so its
        // session-scoped tools stay group-scoped instead of inheriting the
        // owner's — this is the same hole as the delegate one, reached from
        // the other side (a job the group scheduled, firing into a session
        // whose key says "the owner's private DM"). "dm" is dropped rather
        // than unioned: an owner-originated request into a group is not a
        // conflict, it is simply group-facing. A DIFFERENT group's audience is
        // kept, so the union fails closed the way it should.
        audiences: [...new Set([
          ...(options.audiences ?? []).filter((a) => a !== "dm"),
          `${parsed.channelName}:${parsed.chatId}`,
        ])],
      });
      // A caller that records completion (the cron scheduler advances or
      // deletes the job on the returned boolean) must wait for the handed-off
      // turn — otherwise the job is marked done, and a one-shot deleted,
      // before the work runs, and a daemon that stops in between loses it with
      // no interrupted-run trace. Safe here because the handoff target is a
      // different queue from the group session we were enqueued on.
      if (options.waitForHandoff) {
        return handoff.catch((err) => {
          log.error({ err, sessionKey: summonedKey }, "Summoned group background turn failed in queue");
          return false;
        });
      }
      // This path is also used by send_message(delegate). If the summoning dm:
      // session requested that delegate, awaiting its own queue would deadlock;
      // schedule the owned follow-up and report that it was accepted.
      handoff.catch((err) => {
        log.error({ err, sessionKey: summonedKey }, "Summoned group background turn failed in queue");
      });
      return true;
    }

    const key = sessionKey;
    const groups = (options.audiences ?? []).filter((a) => isGroupSessionKey(a));
    if (groups.length > 0) {
      return this.runGroupBackgroundTurn(key, this.cronBackgroundTurn(message, options), {
        run: async (again) => options.whileWaiting?.claim() === false ? false : this.processCronMessage(message, key, options, again),
        ...(options.jobId ? { scheduled: {
          waiting: () => options.whileWaiting?.release(),
          // Parked or moved to its next slot like a run the owner stopped, not retried as a failed one.
          givenUp: () => { if (options.whileWaiting?.claim()) options.onStopped?.(); },
        } } : {}),
        ...(options.onShutdown ? { onShutdown: options.onShutdown } : {}),
      }, waiting, (hooks) => this.runCronTurn(message, key, options, hooks));
    }
    return this.runCronTurn(message, key, options);
  }

  private cronBackgroundTurn(message: string, options: CronTurnOptions): BackgroundTurn {
    return {
      via: "cron", prompt: message, audiences: options.audiences ?? [],
      what: `${options.usageSource === "delegate" ? "a delegated request" : options.jobName ? `the scheduled job "${options.jobName}"` : "a background turn"}: ${triggerSnippet(message) ?? "no text"}`,
      ...(options.usageSource ? { usageSource: options.usageSource } : {}),
      ...(options.showTyping !== undefined ? { showTyping: options.showTyping } : {}),
      ...(options.suppressDelivery !== undefined ? { suppressDelivery: options.suppressDelivery } : {}),
      ...(options.deliveryTarget ? { deliveryTarget: options.deliveryTarget } : {}),
    };
  }

  /**
   * Queue a background turn. What is ahead of it in the queue can hold it for
   * minutes, and a restart meanwhile must not lose a group's: one for the
   * owner's dm: session goes on disk first, and a group's scheduled job, on
   * either session, gives its claim back until its turn comes.
   */
  private enqueueCronTurn(key: string, message: string, options: CronTurnOptions): Promise<TurnEnd> {
    const onOwnerSession = isDmSessionKey(key) && (options.audiences?.some((a) => isGroupSessionKey(a)) ?? false);
    if (options.jobId && (onOwnerSession || isGroupSessionKey(key))) {
      options.whileWaiting?.release();
      return this.enqueueForSession(key, async () => options.whileWaiting?.claim() === false ? false : this.processCronMessage(message, key, options));
    }
    if (!onOwnerSession) return this.enqueueForSession(key, () => this.processCronMessage(message, key, options));
    const rowId = this.deferredTurns.reserve(key, this.cronBackgroundTurn(message, options));
    return this.enqueueForSession(key, () => this.processCronMessage(message, key, options, rowId !== undefined ? { rowId } : undefined));
  }

  /** The turn itself, on the session it ended up on (processCronMessage). */
  private async runCronTurn(
    message: string,
    key: string,
    options: CronTurnOptions,
    groupHooks?: Pick<TurnSpec, "onSharedPromptUnavailable" | "onPromptHandedOff" | "onShutdown">,
  ): Promise<boolean> {
    const sessionKey = key;
    if (options.dropIf?.()) {
      log.info({ sessionKey }, "Background turn dropped at run time (its prompt no longer fits the session)");
      return false;
    }
    const resolved = options.deliveryTarget
      ? this.channelDeliveryTarget(options.deliveryTarget, sessionKey, "Cron")
      : this.resolveDeliveryTargetForSession(sessionKey, "Cron");
    if (!resolved) return false;
    // A harness turn on the owner's session is proactive: it may go to the
    // app conversation (agent/doorbell.ts). Not one pinned to a chat, and not
    // one a group started.
    const delivery = !options.deliveryTarget && !(options.audiences ?? []).some((a) => isGroupSessionKey(a))
      ? this.routeProactive(sessionKey, resolved)
      : resolved;
    const { channel: deliveryChannel, chatId: deliveryChatId } = delivery;

    log.info({ channel: deliveryChannel.name, sender: "cron" }, message);

    // A SUPPRESSED CRON TURN IS A SILENT TURN, AND MUST SAY SO. Heartbeats and
    // restart notices have carried this sentence since 2026-08-28; the silent
    // cron turns (LCM rollup nudges, context nudges) carried nothing, so the
    // model wrote its answer into reply text that "Cron output suppressed from
    // chat delivery" then dropped. Added HERE rather than in each producer's
    // event body so the sentence tracks the flag that makes it true: an
    // ordinary scheduled job DOES deliver its reply text, and telling it
    // otherwise would push it into send_message and deliver the answer twice.
    //
    // Written INTO the event body, never after the closing tag: a sentence
    // trailing the envelope reads as conversational text to LCM's warm-tail
    // classifier, which would let silent housekeeping nudges displace real
    // conversation in the fresh tail (see appendToTomoEventBody).
    const prompt = options.suppressDelivery === true
      ? appendToTomoEventBody(message, CONTINUITY_DELIVERY_NOTE)
      : message;

    // Scheduled infrastructure failures must never be posted into a group.
    // Silent housekeeping turns suppress them in DMs as well when requested.
    const suppressErrorDelivery = isGroupSessionKey(key) || options.suppressDelivery === true;

    // Published for the turn's duration when it carries a foreign origin, the
    // same way runUserTurn publishes an inbound turn's audience. Harness-owned
    // turns (the cron scheduler, LCM nudges) register nothing and keep the
    // session's own scope — except while a summoned turn overlaps them, which
    // narrows them to that group and which `scopedCallerKey` logs at debug.
    const turnId = options.audiences ? this.turnAudiences.begin(key, options.audiences) : undefined;
    if (turnId !== undefined) options.onTurnBegin?.(turnId);
    const endRouted = Doorbell.isRouted(deliveryChannel) ? this.beginRoutedTurn(key) : undefined;
    // A memory job's turn: its writes go into the ledger under the job (memoryOriginFor).
    const memoryRunId = options.memoryOrigin ? this.turnAudiences.beginMemoryRun(key, options.memoryOrigin) : undefined;
    try {
      return await this.turnRunner.runTurn({
        key,
        source: "cron",
        // The trigger is the message as the caller wrote it, before the
        // delivery note above was appended to it.
        usage: {
          ...(options.jobId
            ? { source: "cron" as const, jobId: options.jobId, ...(options.jobName ? { jobName: options.jobName } : {}) }
            : { source: options.usageSource ?? "system" }),
          ...(triggerSnippet(message) ? { trigger: triggerSnippet(message) } : {}),
        },
        ...(options.restate ? { restate: true } : {}),
        ...(options.onShutdown ? { onShutdown: options.onShutdown } : {}),
        ...(options.onEmpty ? { onEmpty: options.onEmpty } : {}),
        ...(options.onStopped ? { onStopped: options.onStopped } : {}),
        prompt,
        // The chat's name, as before: where the reply is delivered is not what the stamp says.
        stampChannelName: Doorbell.underlying(delivery).channel.name,
        ...(options.showTyping === false ? {} : {
          typing: {
            channel: deliveryChannel,
            chatId: deliveryChatId,
            passiveListen: this.isPassiveReplyTarget(deliveryChannel.name, deliveryChatId),
          },
        }),
        delivery: {
          kind: "send",
          channel: deliveryChannel,
          chatId: deliveryChatId,
          suppressDelivery: options.suppressDelivery,
          suppressedLog: "Cron output suppressed from chat delivery",
        },
        silentMatcher: isSilentReply,
        // A group's turn refused for the shared prompt waits (runGroupBackgroundTurn).
        ...(groupHooks ?? {}),
        silentLog: "Cron completed silently (no reply sent)",
        transcript: "on-delivery",
        errors: {
          visibleError: "cron",
          response: suppressErrorDelivery ? "note-only" : "deliver",
          responseSuppressedLog: "Cron error suppressed from chat delivery",
          thrown: suppressErrorDelivery ? "note-only" : "deliver",
          thrownSuppressedLog: "Thrown cron error suppressed from chat delivery",
          thrownLogMessage: "Cron message handling failed",
          // Any error held back from the chat is news to the owner — on the
          // owner's own DM too: a silent housekeeping turn failing on an
          // expired login is otherwise only a pending note for a next turn
          // that fails the same way.
          ...(suppressErrorDelivery
            ? {
              ownerNotice: this.ownerNoticeTarget(
                key,
                options.jobName ? ownerT("notices")("suppressed.turn.cronJob", { name: options.jobName }) : ownerT("notices")("suppressed.turn.background"),
                // A group's turn handed to the summoned dm: session (or a
                // group's delegate) is still the group's failure.
                options.audiences?.find((a) => isGroupSessionKey(a)),
              ),
            }
            : {}),
        },
      });
    } finally {
      if (turnId !== undefined) this.turnAudiences.end(key, turnId);
      if (memoryRunId !== undefined) this.turnAudiences.endMemoryRun(key, memoryRunId);
      endRouted?.();
    }
  }

  /** Handle a continuity heartbeat — runs on the first active DM session (queued) */
  async handleContinuity(prompt: string): Promise<void> {
    // Resolve target session key first so we can enqueue against it
    const dmKey = this.router.ownerSessionKey();
    let key: string;

    if (dmKey) {
      key = dmKey;
    } else {
      const channel = this.channels[0];
      if (!channel) { log.warn("Continuity: no channel available"); return; }
      const chatId = this.findLastChatId(channel.name);
      if (!chatId) { log.debug("Continuity: no active session, skipping"); return; }
      key = `${channel.name}:${chatId}`;
    }

    return this.enqueueForSession(key, () => this.processContinuity(prompt, key, undefined, ownerT("notices")("suppressed.turn.heartbeat"), "heartbeat"))
      .then(() => {})
      .catch((err) => {
        log.error({ err, sessionKey: key }, "Continuity failed in queue");
      });
  }

  /**
   * Deliver a restart notice to the session that initiated the restart — the
   * one whose key was persisted alongside the reason. Unlike handleContinuity
   * this never uses a blessed fallback. A raw group session normally receives
   * its own reason, but an active persisted summon owns that group exclusively,
   * so the restart turn moves to the summoned dm: session with the same
   * group-reply reminder as other background work. If the initiating key no
   * longer resolves to a known session, the reason is dropped with a log line
   * rather than rerouted — misdelivery is the failure mode this exists to
   * prevent.
   */
  handleRestartForSession(prompt: string, sessionKey: string): Promise<void> {
    // A sub-session that restarted Tomo is recovered by the sub-session
    // service (it waits for the owner); its reason is in the log.
    if (isTaskSessionKey(sessionKey)) {
      log.info({ sessionKey }, "Restart reason from a sub-session; the sub-session service handles its recovery");
      return Promise.resolve();
    }
    const known = this.sessions.listActiveEntries().some((e) => e.channelKey === sessionKey);
    if (!known) {
      log.warn({ sessionKey }, "Restart reason attributed to unknown session; dropping instead of rerouting");
      return Promise.resolve();
    }

    const summonedKey = this.summonedDmKeyForGroupSession(sessionKey);
    const targetKey = summonedKey ?? sessionKey;
    let routedPrompt = prompt;
    if (summonedKey) {
      const parsed = parseRawSessionKey(sessionKey)!;
      routedPrompt = `${prompt}\n${this.summonReminder([`${parsed.channelName}:${parsed.chatId}`])}`;
      log.info({ from: sessionKey, to: summonedKey }, "Group restart notice handed to active summoned session");
    }

    // A restart notice for a group, routed onto the owner's session because the
    // group is summoned, is the group's turn wherever it runs — same rule as
    // the cron handoff in processCronMessage.
    const audiences = summonedKey ? [sessionKey] : undefined;
    const rowId = audiences ? this.deferredTurns.reserve(targetKey, restartBackgroundTurn(routedPrompt, audiences)) : undefined;
    return this.enqueueForSession(targetKey, () => this.processContinuity(routedPrompt, targetKey, audiences, ownerT("notices")("suppressed.turn.restart"), "restart",
      undefined, rowId !== undefined ? { rowId } : undefined))
      .then(() => {})
      .catch((err) => {
        log.error({ err, sessionKey: targetKey }, "Restart notice failed in queue");
      });
  }

  private async processContinuity(
    prompt: string,
    key: string,
    audiences: string[] | undefined,
    turnKind: OwnerText,
    usageSource: UsageSource,
    /** `task-relay`: the one task the turn is for, when there is one. */
    taskId?: string,
    /** A summoned group's restart notice that already waited for the owner's session. */
    waiting?: WaitingTurn,
  ): Promise<TurnEnd> {
    if (audiences?.some((a) => isGroupSessionKey(a))) {
      return this.runGroupBackgroundTurn(key, restartBackgroundTurn(prompt, audiences),
        { run: (again) => this.processContinuity(prompt, key, audiences, turnKind, usageSource, taskId, again) },
        waiting, (hooks) => this.runContinuity(prompt, key, audiences, turnKind, usageSource, taskId, hooks));
    }
    return this.runContinuity(prompt, key, audiences, turnKind, usageSource, taskId);
  }

  private async runContinuity(
    prompt: string,
    key: string,
    audiences: string[] | undefined,
    turnKind: OwnerText,
    usageSource: UsageSource,
    taskId: string | undefined,
    groupHooks?: Pick<TurnSpec, "onSharedPromptUnavailable" | "onPromptHandedOff" | "onShutdown">,
  ): Promise<boolean> {
    const turnId = audiences ? this.turnAudiences.begin(key, audiences) : undefined;
    try {
      // A summoned group's restart notice runs on the owner's dm: session;
      // its failure still belongs to (and is reported as) the group's.
      const groupKey = audiences?.find((a) => isGroupSessionKey(a));
      return await this.runContinuityTurn(prompt, key, turnKind, usageSource, groupKey, taskId, groupHooks);
    } finally {
      if (turnId !== undefined) this.turnAudiences.end(key, turnId);
    }
  }

  private async runContinuityTurn(
    prompt: string,
    key: string,
    turnKind: OwnerText,
    usageSource: UsageSource,
    noticeGroupKey?: string,
    taskId?: string,
    groupHooks?: Pick<TurnSpec, "onSharedPromptUnavailable" | "onPromptHandedOff" | "onShutdown">,
  ): Promise<boolean> {
    return await this.turnRunner.runTurn({
      key,
      source: "continuity",
      usage: { source: usageSource, ...(taskId ? { taskId } : {}) },
      prompt,
      // A summoned group's restart notice refused for the shared prompt waits (runGroupBackgroundTurn).
      ...(groupHooks ?? {}),
      // No timestamp stamp, no typing indicator — continuity turns are
      // invisible. A heartbeat speaks only through the explicit `send_message`
      // tool, never through its own text blocks (owner decision 2026-08-28,
      // option A).
      //
      // WHY THE PROMPT ALONE IS NOT ENOUGH ANY MORE. CONTINUITY.md asked for a
      // closing NO_REPLY (older installs' copies still do), and under
      // end-of-turn delivery that trailing token suppressed the whole turn
      // retroactively — narration included. Per-block delivery ships each
      // block as it completes, so a heartbeat that narrates
      // ("Checking the morning routine…"), calls a tool, and only then answers
      // NO_REPLY has already put the narration on the owner's phone, and a sent
      // message cannot be recalled. Silence for a turn nobody asked for must
      // not depend on the model's cooperation.
      //
      // The target is still resolved (and still deferred) because the error
      // policy and `send_message` need it; only the turn's own output is
      // dropped.
      delivery: {
        kind: "deferred-send",
        suppressDelivery: true,
        suppressedLog: "Continuity output suppressed from chat delivery (heartbeats speak via send_message)",
        resolveTarget: () => {
          // The raw-key fallback (dm: keys don't parse) leaves heartbeats —
          // always DM-keyed — unaffected; it lets a unsummoned restart notice
          // routed to its initiating group session (see
          // handleRestartForSession) deliver even without a persisted reply
          // target.
          const replyTarget = this.router.sessionReplyTarget(key);
          if (!replyTarget) return undefined;
          const channel = this.getChannel(replyTarget.channelName);
          return channel ? { channel, chatId: replyTarget.chatId } : undefined;
        },
      },
      silentMatcher: isSilentReply,
      transcript: "on-delivery",
      errors: {
        visibleError: "continuity",
        response: "note-only",
        responseSuppressedLog: "Continuity returned an agent error response",
        thrown: "ignore",
        thrownLogMessage: "Continuity heartbeat failed",
        // Nothing from a continuity turn is ever delivered, error included —
        // an expired login fails every heartbeat silently unless the owner
        // is told (rate-limited, so an hourly heartbeat cannot spam).
        ownerNotice: this.ownerNoticeTarget(key, turnKind, noticeGroupKey),
      },
    });
  }

  private findLastChatId(channelName: string): string | undefined {
    // Private targets only: a continuity heartbeat must never run on a group
    // session (its prompt would pollute the group's context, and the model
    // could post into the group via send_message).
    for (const [key] of this.sessions.listSdkSessionIds()) {
      const target = privateReplyTargetFromSessionKey(key);
      if (target?.channelName === channelName) return target.chatId;
    }
    return undefined;
  }

  // Proactive messaging (send_message, list_sessions, rename_group_chat,
  // react_to_message, edit_message, unsend_message MCP tools) — thin
  // delegates so the MCP server wiring keeps calling Agent's public surface.
  // See agent/proactive-send.ts.

  async sendToSession(target: string, text: string, callerSessionKey?: string, options?: { replyTo?: string; effect?: string }): Promise<SendResult> {
    return this.proactive.sendToSession(target, text, callerSessionKey, options);
  }

  /**
   * `send_message(mode: "delegate")`. The delegated turn runs on the TARGET
   * session, so the caller's audience has to be resolved HERE, while the
   * calling turn is still live in the registry, and handed down — by the time
   * the turn runs, the caller's registration is gone.
   *
   * Refuses outright when the caller's own turn is unattributable (a coalesced
   * batch spanning the owner's DM and a summoned group, or two groups). That
   * turn cannot say which audience the request came from, and a delegate is
   * precisely the operation that would launder the ambiguity into full scope
   * on another session.
   */
  async delegateToSession(target: string, request: string, callerSessionKey?: string): Promise<SendResult> {
    let callerAudiences: string[] | undefined;
    if (callerSessionKey !== undefined) {
      callerAudiences = this.turnAudiences.originAudience(callerSessionKey);
      if (!callerAudiences) {
        return {
          ok: false,
          error: "delegate mode is unavailable on this turn: its messages span more than one audience (a private DM and a summoned group, or two groups), so the delegated turn cannot be attributed to one of them. Reply in this conversation instead, or use mode \"direct\" to send verbatim text.",
        };
      }
    }
    return this.proactive.delegateToSession(target, request, callerAudiences);
  }

  async renameGroupChat(target: string, title: string): Promise<SendResult> {
    return this.proactive.renameGroupChat(target, title);
  }

  async reactToMessage(target: string, reaction: MessageReaction, remove = false, match?: string): Promise<SendResult> {
    return this.proactive.reactToMessage(target, reaction, remove, match);
  }

  async editSentMessage(target: string, newText: string, match?: string): Promise<SendResult> {
    return this.proactive.editSentMessage(target, newText, match);
  }

  async unsendMessage(target: string, match?: string): Promise<SendResult> {
    return this.proactive.unsendMessage(target, match);
  }

  listSessionCatalog(): SessionCatalog {
    return this.proactive.listSessionCatalog();
  }

  /** Transcript recall for the internal MCP server (recall_conversation).
   *  Callers pass the session key the server instance was bound to — the
   *  tool can only read its own session's history. */
  searchSessionTranscript(
    sessionKey: string,
    opts: { query?: string; fromTime?: number; toTime?: number; limit?: number },
  ): SessionMessage[] {
    return this.sessions.searchTranscript(sessionKey, opts);
  }

  /** Scored transcript recall (recall_conversation with a query), bound to
   *  the caller's session key like `searchSessionTranscript`. */
  recallSessionTranscript(
    sessionKey: string,
    opts: { queries: string[]; fromTime?: number; toTime?: number; limit?: number; budget?: { maxMs: number; maxBytes: number } },
  ): TranscriptRecall {
    return this.sessions.recallTranscript(sessionKey, opts);
  }

  /**
   * May the turn in flight on `sessionKey` search the group chats too
   * (recall_conversation `scope: "all"`)? Only the owner's own private turn
   * on their DM session, running on the FULL prompt.
   *
   * The same reading the prompt-variant dispatch makes (`promptVariantFor`),
   * not a second one: a turn that needs the shared prompt (a summoned
   * group's, a mixed batch, a group's delegate, cron job or restart notice,
   * and the owner's own turns while a group is summoned in) is one a group can
   * read, and group chat history must not be pulled into it. On top of that
   * the live session must actually HAVE the full prompt: a session built on
   * the shared one is one a group has been, or is about to be, reading, and a
   * session whose variant is unknown fails closed.
   */
  canRecallGroupChats(sessionKey: string): boolean {
    if (!config.owner || sessionKey !== ownerSessionKey(config.owner)) return false;
    // Also false for a turn that is not the owner's alone: that one is
    // `required` to be shared.
    if (this.promptVariantFor(sessionKey).shared) return false;
    return this.liveSessionManager.hasSharedPrompt(sessionKey) === false;
  }

  /** The group chats a `scope: "all"` recall reads: every group session the
   *  registry knows, once each, with its latest chat title. From the session
   *  registry (re-read only when its file changed), not the transcripts: no
   *  transcript is listed or sized to find the groups. */
  groupRecallSources(): RecallGroupSource[] {
    return groupRecallSourcesOf(this.sessions.listAllSessions());
  }

  /** Scored recall of one GROUP's transcript, for a `scope: "all"` search.
   *  Anything that is not a group session key reads nothing. */
  recallGroupTranscript(
    groupKey: string,
    opts: { queries: string[]; fromTime?: number; toTime?: number; limit?: number; budget?: { maxMs: number; maxBytes: number } },
  ): TranscriptRecall {
    if (!isGroupSessionKey(groupKey)) return { hits: [], matched: 0, scanned: 0 };
    return this.sessions.recallTranscript(groupKey, opts);
  }

  /** `recorded`: the message's words as its transcript line has them (formatGroupText), for react_to_message's Target. */
  private recordLatestInboundMessage(sessionKey: string, channel: Channel, message: IncomingMessage, recorded: string): void {
    this.proactive.recordLatestInboundMessage(sessionKey, channel, message, recorded);
  }

  private queuePendingNote(sessionKey: string, note: string): boolean {
    return this.pendingNotesQueue.queueNote(sessionKey, note);
  }

  private queuePendingErrorNote(sessionKey: string, visibleError: string): void {
    this.pendingNotesQueue.queueError(sessionKey, visibleError);
  }

  /** Restart handshake on a Bash result — see RestartCoordinator. */
  private handleToolResult(
    sessionKey: string,
    toolName: string,
    content: unknown,
    isError: boolean,
    turn?: ReplyContext,
    call?: ShellCall,
  ): void {
    this.restarts.handleToolResult(sessionKey, toolName, content, isError, turn);
    if (!isTaskSessionKey(sessionKey)) return;
    this.subsessions?.noteToolUse(sessionKey);
    const opened = call ? openedPullRequests(call.command, content) : [];
    if (!call || opened.length === 0) return;
    this.subsessions?.noteOpenedPullRequests(sessionKey, opened, call.startedAt);
    this.pullRequests?.noted();
  }

  /** End-of-turn restart fallback — see RestartCoordinator. */
  private handleTurnComplete(sessionKey: string): void {
    this.restarts.handleTurnComplete(sessionKey);
  }

  /** Drain notes queued for this session and return them as a prefix. */
  private drainPendingNotes(sessionKey: string): string {
    return this.pendingNotesQueue.drain(sessionKey, {
      holdOwnerAudience: !this.isOwnAudienceTurn(sessionKey),
      holdFullPrompt: !this.turnRunsOnFullPrompt(sessionKey),
      // With the memory loop no longer acting, its urgent note is dropped, not delivered.
      // Its findings are then no longer noted (same write), so turning act
      // back on queues a new note at the next tick.
      ...(config.memory?.verify?.act === true ? {} : { drop: isMemoryCheckNote, onDrop: () => { clearUrgentMemoryChecksNotified(sharedTomoDb(config.dbPath)); } }),
    });
  }

  /**
   * Will the turn about to run on this session get the owner's FULL prompt?
   * Asked when its notes are drained, before the session is handed over (and
   * before any reload for the variant): the owner's own turn with no group
   * summoned in, on a live session already on the full prompt. One still on
   * the shared prompt counts as shared even though this turn may reload it
   * (it may also run on it as it is, when it cannot be closed): a note held
   * here waits one turn. With no live session the turn builds one on the
   * variant it wants, the full one. Never for a group or a task session.
   */
  private turnRunsOnFullPrompt(sessionKey: string): boolean {
    if (!isDmSessionKey(sessionKey)) return false;
    if (this.promptVariantFor(sessionKey).shared) return false;
    return this.liveSessionManager.hasSharedPrompt(sessionKey) !== true;
  }

  /**
   * Queue the nightly memory check's urgent note (fixed text and a count:
   * memory/close.ts notifyUrgentFindings) for the owner's DM, with `also`
   * (marking the findings it covers) in the same database write: both
   * commit, or neither does and nothing is held in memory either. Held for
   * the owner's own turn on the full prompt (markOwnerPrivate): never a
   * group's, a mixed or a shared-variant turn. False without an owner, or
   * when nothing committed.
   */
  queueMemoryCheckNoteWith(body: string, also: () => void): boolean {
    const owner = this.router.ownerSessionKey();
    if (!owner || !body) return false;
    return this.pendingNotesQueue.queueNoteWith(owner, markOwnerPrivate(formatTomoEvent("memory-check", body, { name: "urgent" })), also);
  }

  /** Is a memory check note queued for the owner's DM, on disk, and not yet taken by a turn? */
  hasQueuedMemoryCheckNote(): boolean {
    const owner = this.router.ownerSessionKey();
    if (!owner) return false;
    return this.pendingNotesQueue.hasQueuedDurableNote(owner, isMemoryCheckNote);
  }

  /**
   * May the turn in flight on this session read or close memory check
   * findings (memory_check_list, memory_check_resolve)? The owner's own turn
   * on their DM session on the full prompt: the same reading as a
   * `scope: "all"` recall.
   */
  canResolveMemoryChecks(sessionKey: string): boolean {
    return this.canRecallGroupChats(sessionKey);
  }

  /** Read-only: a background shell's full command, by its tool_use id (web task view). */
  readToolCommand(sessionKey: string, toolUseId: string): string | undefined {
    return this.liveSessionManager.toolCommand(sessionKey, toolUseId);
  }

  /** Stop the session's running turn at the owner's request (web Stop). False when nothing runs. */
  stopTurn(sessionKey: string): Promise<boolean> {
    return this.liveSessionManager.stopTurn(sessionKey);
  }

  /** Stop one running task at the owner's request (web task view). False when it could not be asked. */
  stopTask(sessionKey: string, taskId: string): Promise<boolean> {
    return this.liveSessionManager.stopTask(sessionKey, taskId);
  }

  /** Move a foreground task to the background at the owner's request (web task view). */
  backgroundTask(sessionKey: string, toolUseId: string): Promise<boolean> {
    return this.liveSessionManager.backgroundTask(sessionKey, toolUseId);
  }

  /** Read-only: a shell/Monitor task's output tail (web task view). */
  readTaskOutput(sessionKey: string, taskId: string): Promise<{ output: string; size: number } | undefined> {
    return this.liveSessionManager.taskOutput(sessionKey, taskId);
  }

  /** The key's last recorded context usage (tokens), if the registry has one. */
  contextUsageOf(sessionKey: string): { used: number; max: number } | undefined {
    const stats = this.sessions.getEntry(sessionKey)?.stats;
    return stats && stats.contextMax > 0 ? { used: stats.contextUsed, max: stats.contextMax } : undefined;
  }

  /** Does the key's live session have background work a compact reload would cut? */
  hasBackgroundWork(sessionKey: string): boolean {
    const state = this.liveSessionManager.backgroundState(sessionKey);
    return state.activeBackgroundTasks > 0 || state.awaitingTaskReport;
  }

  /**
   * Approve-and-mark a compact of the session behind `sdkSessionId` (the
   * rollup gate; see agent/compact-reservations.ts). A session id no key in
   * this daemon knows has no live session to reload: approved without a mark.
   */
  reserveCompactForSdkSession(sdkSessionId: string): CompactReservation {
    const key = this.liveSessionManager.keyForSdkSession(sdkSessionId)
      ?? this.listActiveSessions().find(([, sid]) => sid === sdkSessionId)?.[0];
    if (!key) return { ok: true, key: null, reservationId: null };
    return this.reserveCompact(key, sdkSessionId);
  }

  /** Approve-and-mark a compact of the key's session (lcm_rollup). */
  reserveCompact(sessionKey: string, sdkSessionId: string): CompactReservation {
    const result = this.liveSessionManager.reserveCompact(sessionKey, sdkSessionId);
    return result.ok ? { ok: true, key: sessionKey, reservationId: result.reservationId } : { ...result, key: sessionKey };
  }

  /** The approved rewrite is over (succeeded, failed, or its client went away). */
  finishCompact(reservation: CompactReservation): void {
    if (reservation.ok && reservation.key && reservation.reservationId) {
      this.liveSessionManager.finishCompact(reservation.key, reservation.reservationId);
    }
  }

  /** Read-only: SDK-reported MCP connection state of live sessions (web Study). */
  async readMcpStatuses(): Promise<Array<{ key: string; connections: McpConnection[] | null }>> {
    const statuses = await this.liveSessionManager.readMcpStatuses();
    // The SDK's error text was scrubbed of credential-shaped values; also of
    // the configured header and env values, whatever their shape.
    const literals = mcpSecretLiterals(config.mcpServers ?? {});
    return statuses.map(({ key, connections }) => ({
      key,
      connections: connections?.map((c) => ({
        ...c,
        ...(c.error ? { error: scrubMcpError(c.error, literals) } : {}),
        ...(c.tools ? { tools: c.tools.map((tool) => tool.description
          ? { ...tool, description: scrubMcpText(tool.description, literals, MAX_MCP_TOOL_DESCRIPTION_CHARS) } : tool) } : {}),
      })) ?? null,
    }));
  }

  /**
   * Tomo's own OAuth state of the configured external servers (no secrets,
   * no error text), for the web Study to show beside the SDK's live state.
   */
  mcpOAuthStates(): Array<{ name: string; oauth: McpOAuthLabel }> {
    return this.mcpOAuthManager.getServerStatuses(config.mcpServers ?? {}, new Set())
      .filter((status) => status.oauth)
      .map((status) => ({ name: status.name, oauth: oauthLabel(status) }));
  }

  /**
   * Start (or reuse) the OAuth sign-in of one configured server for the web
   * page, which opens the authorize URL in a new tab: the same flow as
   * `/mcp login`. The callback lands on Tomo's own 127.0.0.1 listener; a
   * browser on another device pastes the address it ended on
   * (`completeMcpLoginFromWeb`). A failure is a fixed kind, never error text.
   */
  async startMcpLoginFromWeb(serverName: string): Promise<{ url: string; reused: boolean } | { error: McpLoginFailure | "failed" }> {
    try {
      const login = await this.mcpOAuthManager.startLogin(serverName, config.mcpServers ?? {});
      return { url: login.url, reused: login.reused };
    } catch (err) {
      if (err instanceof McpLoginError) return { error: err.kind };
      log.warn({ err, serverName }, "External MCP login from the web failed");
      return { error: "failed" };
    }
  }

  /** The address a browser on another device ended on after signing in (see `startMcpLoginFromWeb`). */
  async completeMcpLoginFromWeb(redirect: string): Promise<{ status: "completed" | "already-completed" | "not-matched" | "unknown-state" | "ambiguous" | "failed"; server?: string }> {
    const result = await this.mcpOAuthManager.completeAuthorizationFromChat(redirect);
    // Our own classified reason (src/mcp/oauth-errors.ts); the page sends the owner to the log for it.
    if (result.status === "failed") log.warn({ server: result.serverName, reason: result.error.message }, "MCP sign-in pasted on the web failed");
    return { status: result.status, ...("serverName" in result ? { server: result.serverName } : {}) };
  }

  /**
   * Add, turn on or off, or remove a `mcpServers` entry in config.json for
   * the web page (backed up to config.json.bak first). Takes effect after a
   * restart, which the page offers.
   */
  editMcpConfig(edit: McpConfigEdit): McpConfigEditResult | { ok: false; error: "persist_failed" } {
    try {
      const result = editMcpServers(CONFIG_PATH, CONFIG_BACKUP_PATH, edit);
      if (result.ok) log.info({ op: edit.op, servers: result.names }, "mcpServers changed from the web page; takes effect after a restart");
      return result;
    } catch (err) {
      log.error({ err, op: edit.op }, "Could not write config.json for an MCP change from the web page");
      return { ok: false, error: "persist_failed" };
    }
  }

  /**
   * Restart Tomo from the web page, so `mcpServers` changes take effect.
   * Refused while the owner's conversation has a turn running (it would be
   * cut off); the reason goes back to that conversation after the restart.
   */
  restartFromWeb(): "restarting" | "busy" | "already-restarting" | "stopping" | "failed" {
    const key = this.router.ownerSessionKey();
    if (key && this.liveSessionManager.hasTurnInFlight(key)) return "busy";
    return this.restarts.requestRestart(key ?? "", "The owner restarted Tomo from the web page so changes in config.json take effect.");
  }

  /**
   * Read-only: the skills the owner's live session has loaded (web Study).
   * `undefined` without one (never starts one), null when it did not answer.
   */
  readOwnerSkills() {
    const key = this.router.ownerSessionKey();
    return key ? this.liveSessionManager.readSkills(key) : Promise.resolve(undefined);
  }

  /** An explicit reconnect of one MCP server on the owner's live session (web Study). */
  reconnectOwnerMcpServer(serverName: string): Promise<"reconnected" | "failed" | "busy" | "no-live-session"> {
    const key = this.router.ownerSessionKey();
    if (!key) return Promise.resolve("no-live-session");
    return this.liveSessionManager.reconnectMcpServer(key, serverName);
  }

  /** Channel + per-session vitals snapshot for the watch server. */
  watchOverview(): { channels: string[]; sessions: WatchSessionInfo[] } {
    return {
      channels: this.channels.map((ch) => ch.name),
      sessions: this.sessions.listActiveEntries().map((e) => ({
        key: e.channelKey,
        ...(e.chatTitle ? { chatTitle: e.chatTitle } : {}),
        lastActiveAt: e.lastActiveAt,
        contextUsed: e.stats?.contextUsed ?? 0,
        contextMax: e.stats?.contextMax ?? 0,
        totalCostUsd: e.stats?.totalCostUsd ?? 0,
        totalQueries: e.stats?.totalQueries ?? 0,
      })),
    };
  }

  /**
   * Route a chat message typed in the `tomo watch` TUI into the owner's dm
   * session. Resolves once the turn is queued — the reply reaches the TUI as
   * a transcript event (and lands in the dm channel like any other reply),
   * so callers don't wait out a multi-minute turn for an ack.
   */
  async handleWatchChat(text: string): Promise<void> {
    const key = this.router.ownerSessionKey();
    if (!key) throw new Error("No dm session yet — message Tomo from a connected channel first");
    const delivery = this.resolveDeliveryTargetForSession(key, "Watch chat");
    if (!delivery) throw new Error("No delivery target for the dm session");
    const { channel, chatId } = delivery;

    const record: SessionMessage = {
      role: "user",
      content: text,
      channel: "terminal",
      timestamp: Date.now(),
    };
    this.sessions.append(key, record);

    // Typed in the terminal, with no channel sender to name: no sole sender while it runs (passSender).
    this.enqueueForSession(key, () => this.withUnsentTurn(key, () => this.turnRunner.runTurn({
      key,
      source: "user",
      prompt: text,
      ...(record.seq !== undefined ? { transcriptSeqs: [record.seq] } : {}),
      stampChannelName: "terminal",
      delivery: { kind: "send", channel, chatId },
      silentMatcher: isSilentReply,
      silentLog: "Watch chat completed silently (no reply sent)",
      transcript: "on-delivery",
      errors: {
        visibleError: "reply",
        response: "deliver",
        thrown: "deliver",
        thrownLogMessage: "Watch chat turn failed",
      },
    }))).catch((err) => {
      log.error({ err, sessionKey: key }, "Watch chat failed in queue");
    });
  }

  /** `run`, registered as a turn nobody sent (TurnAudienceRegistry.beginUnsent) until it ends. */
  private async withUnsentTurn<T>(key: string, run: () => Promise<T>): Promise<T> {
    const id = this.turnAudiences.beginUnsent(key);
    try { return await run(); } finally { this.turnAudiences.endUnsent(key, id); }
  }

  /** See OwnerNotices.ownerNoticeTarget. */
  private ownerNoticeTarget(sessionKey: string, turnKind: OwnerText, groupKey?: string): OwnerNoticeTarget {
    return this.ownerNotices.ownerNoticeTarget(sessionKey, turnKind, groupKey);
  }

  /** Fire-and-forget owner DM for a suppressed error; never throws. */
  private reportSuppressedError(sessionKey: string, target: OwnerNoticeTarget, detail: string): void {
    this.ownerNotices.reportSuppressedError(sessionKey, target, detail);
  }

  /**
   * Tell the owner, once per start, that Tomo's database failed its check:
   * nothing was changed, notes are held in memory until it is repaired, and
   * `tomo db repair` (with Tomo stopped) copies it aside. Every start that
   * still finds it damaged says so again.
   */
  private tellDatabaseDamaged(): void {
    const damage = this.sessions.pendingNotesDbDamage();
    if (!damage) return;
    const text = ownerT("notices")("databaseDamaged", { file: damage.path });
    void this.notifyOwner(text).catch((err) => log.warn({ err }, "Could not tell the owner the database is damaged"));
  }

  /**
   * DM the configured OWNER (no agent query); never falls back to another
   * private chat. Resolves false when nothing was sent.
   */
  async notifyOwner(text: OwnerText): Promise<boolean> {
    return this.ownerNotices.notifyOwner(text);
  }

  /** Send a direct notification to the user's DM channel (no agent query) */
  async sendNotification(text: OwnerText): Promise<void> {
    return this.ownerNotices.sendNotification(text);
  }

  async start(): Promise<void> {
    log.info({ channels: this.channels.length }, "Starting Tomo");
    // Before any turn: from here on the ledger owns every turn (backfilled history stops here).
    this.usageLedger.markStarted();
    // Before a session of this run reports its own.
    const mcpServersSeen = seenMcpServerNames(mcpConnectionStatusPath(config.tomoHome));
    // Snapshot what the PREVIOUS run left BEFORE any channel starts ingesting:
    // a message accepted while another channel is still starting is already
    // dispatched by live ingress, and replaying it too would run it twice (or
    // misread its fresh turn as interrupted).
    const recovered = this.inbox?.pending() ?? [];
    // Open (check, migrate, import the old notes file into) the database now,
    // not at the first note: a damaged file is found and moved aside at start,
    // and the owner hears about it below rather than at some later turn.
    this.sessions.preparePendingNotes();
    try {
      // Sub-session restart recovery runs BEFORE any channel ingests, so no
      // input can reach a task recovery has not looked at yet. It schedules
      // nothing: dispatch opens with start() below, after the inbox replay.
      this.subsessions?.recoverAtStartup();
    } catch (err) {
      log.error({ err }, "Sub-session recovery failed");
    }
    // Before any channel ingests (see OpencodeHostService.warm). Nothing to wait for with the switch off.
    const opencodeWarming = this.opencodeHost.warm();
    if (opencodeWarming) await opencodeWarming;
    // A channel broken by a setup mistake is reported and left out; the rest run (agent/channel-starter.ts).
    const configured = this.channels.map((ch) => ch.name);
    this.channels = await startChannels(this.channels, { onHealth: (name, health) => this.channelHealthListener?.(name, health) });
    const down = new Set(configured.filter((name) => !this.channels.some((ch) => ch.name === name)));
    // A file moved aside before now (this start, or a run that went away before telling the owner).
    this.pendingNotesNotice.start();
    this.tellDatabaseDamaged();
    // A message whose channel did not come up stays in the inbox for the
    // next start: answering it now could not be delivered. Interrupted ones
    // need no channel; they become notes.
    const replayNow = recovered.filter((rec) => !(rec.status === "received" && down.has(rec.channel)));
    // Ahead of the inbox: a group message replayed there that never waited goes behind them.
    this.deferredTurns.load();
    try {
      this.inboxReplay.replayInbox(replayNow);
    } catch (err) {
      // Replay is recovery, never a startup prerequisite.
      log.error({ err }, "Durable inbox replay failed");
    }
    this.deferredTurns.poll();
    try {
      this.interruptedNotices.notifyInterruptedAgents();
    } catch (err) {
      log.warn({ err }, "Could not report interrupted subagents");
    }
    try {
      // After the channels and the inbox: opens dispatch, and sends what
      // recovery had to tell the owner (a report's wake among them).
      this.subsessions?.start();
    } catch (err) {
      log.error({ err }, "Sub-session start failed");
    }
    this.wakes.wakeUnread();
    try {
      // Requests the last run left open died with it: denied (restart), and their sessions told.
      this.permissionBroker.reconcileAfterRestart();
    } catch (err) {
      log.warn({ err }, "Could not reconcile the permission ledger");
    }
    this.tellWithheldDirectories();
    this.tellGroupMcpOff(mcpServersSeen).catch((err) => log.warn({ err }, "Could not tell the owner about the groups' MCP servers; tried again at the next start"));
    this.startMcpTokenRefreshSweep();
    this.startMemoryHistorySweep();
    this.archiveImageStrip = startArchiveImageStripSweep({
      registry: this.sessions,
      sessionsDir: config.sessionsDir,
      statePath: archiveImageStripStatePath(config.tomoHome),
      olderThanDays: config.lcm.archiveImageStripDays,
      isLive: (sdkSessionId) => this.liveSessionManager.keyForSdkSession(sdkSessionId) !== undefined,
      // Only on a CRITICALLY full disk: the strip frees space, but each file
      // it rewrites needs room for a temporary copy first.
      deferReason: () => (diskPressure() === "critical" ? "disk space critically low" : null),
    });
    log.info("Tomo is running");

    // WHAT THE TRANSCRIPT MIGRATION STILL OWES. `ambiguous`, `sidecars` and
    // `orphans` are read off the sessions directory, so they are accurate here,
    // before any key has been touched. `settled` and `deferred` ARE NOT: they
    // count what this process tried and could not finish, and at this point it
    // has not tried anything — so logging them here always read "clean" no
    // matter what state the directory was in. They are logged once, later, when
    // the keys that receive traffic have actually been touched. The prune drops
    // ledger rows whose stem has nothing left on disk.
    // TODO(tomo status): surface `migrationStatus()` as a `tomo status` field.
    this.sessions.pruneLegacyStemLedger();
    const onDisk = this.sessions.migrationStatus();
    log.info(
      { ambiguous: onDisk.ambiguous, sidecars: onDisk.sidecars, orphans: onDisk.orphans },
      "Legacy transcript migration: what is on disk",
    );
    this.migrationStatusTimer = setTimeout(() => {
      log.info(this.sessions.migrationStatus(), "Legacy transcript migration status");
    }, MIGRATION_STATUS_RELOG_MS);
    this.migrationStatusTimer.unref();

    // Check for restart reason and notify via continuity-style message.
    // An attributed reason (the restart was initiated from a session — its
    // key rides in the reason file, stamped from TOMO_SESSION_KEY) routes to
    // that session and ONLY that session: the reason is its resume-context,
    // and delivering it anywhere else leaks that session's context across
    // session boundaries (worst case DM→group) and reads to the receiver as
    // its own pending work. Unattributed reasons (auto-update, a human in a
    // terminal, pre-upgrade plain-text files) keep the legacy delivery to
    // the blessed continuity session.
    const restart = consumeRestartReasonFile(RESTART_REASON_FILE);
    if (restart) {
      const { reason, sessionKey } = restart;
      log.info({ reason, sessionKey }, "Restart reason found, notifying agent");
      const prompt = formatTomoEvent("restart", `Restarted. Reason: ${reason} ${CONTINUITY_DELIVERY_NOTE}`);
      const delivery = sessionKey
        ? this.handleRestartForSession(prompt, sessionKey)
        : this.handleContinuity(prompt);
      delivery.catch((err) => log.error({ err }, "Failed to send restart reason"));
    }
  }

  /**
   * Old versions the memory tools keep (data/memory-history/) last
   * MEMORY_HISTORY_DAYS days: swept at start and then once a day. The write
   * ledger's text (memory_writes.removed / added) and the memory check's
   * findings' text (memory_checks) are dropped after MEMORY_LEDGER_TEXT_DAYS
   * in the same sweep; their metadata stays.
   */
  private startMemoryHistorySweep(): void {
    const dir = memoryHistoryDir(config.tomoHome);
    const sweep = () => {
      try {
        const removed = sweepMemoryHistory(dir, Date.now());
        if (removed > 0) log.info({ removed }, "Removed expired memory versions");
      } catch (err) {
        log.warn({ err }, "Memory history sweep failed");
      }
      try {
        const emptied = pruneMemoryLedgerText(sharedTomoDb(config.dbPath), Date.now());
        if (emptied > 0) log.info({ emptied }, "Dropped the text of old memory ledger rows");
        // The nightly check's findings quote the same memory: their text goes after the same time.
        const findings = pruneMemoryCheckText(sharedTomoDb(config.dbPath), Date.now());
        if (findings > 0) log.info({ emptied: findings }, "Dropped the text of old memory check findings");
      } catch (err) {
        log.warn({ err }, "Memory ledger text prune failed");
      }
    };
    sweep();
    this.memoryHistoryTimer = setInterval(sweep, MEMORY_HISTORY_SWEEP_INTERVAL_MS);
    this.memoryHistoryTimer.unref();
  }

  /**
   * Keep harness-managed OAuth tokens alive while sessions are running. A
   * live session's Authorization header is minted once, when the session is
   * built, so nothing else re-reads the token store — without this sweep an
   * issuer handing out one-hour tokens breaks the server one hour after every
   * login. Each refresh notifies onServerAuthReady, which hot-mounts the new
   * header into the sessions already serving that server.
   */
  private startMcpTokenRefreshSweep(): void {
    const servers = config.mcpServers ?? {};
    if (!Object.values(servers).some((entry) => entry.oauth)) return;
    const sweep = () => {
      // Held (not cleared on completion) so stop() can wait for an exchange
      // that is still in flight: abandoning one mid-write leaves the token
      // store to a callback racing process exit, and its hot-mounts land on
      // sessions shutdown has already closed. Awaiting a settled promise is
      // free, so there is nothing to gain from clearing it.
      this.mcpSweepInFlight = this.mcpOAuthManager.refreshExpiringTokens(servers)
        .then((names) => {
          if (names.length > 0) log.info({ servers: names }, "Refreshed expiring MCP OAuth tokens");
        })
        .catch((err) => log.warn({ err }, "MCP OAuth refresh sweep failed"));
    };
    sweep();
    this.mcpTokenRefreshTimer = setInterval(sweep, TOKEN_REFRESH_SWEEP_INTERVAL_MS);
    this.mcpTokenRefreshTimer.unref();
  }

  /**
   * Shut down in five phases, ordered by what each one can lose.
   *
   * 1. `closeIngestion()` on every channel — synchronous, no I/O, so the whole
   *    fleet's inbound door is shut within one turn of the event loop. This
   *    bounds the set of messages we owe the user.
   * 2. `quiesce()` — let work already INSIDE a channel's parse path finish
   *    landing in the batcher. A row refused at this stage would be lost, not
   *    replayed: imsg may be seconds into attachment loading, and Telegram has
   *    already told the server it has the update.
   * 3. Drain the batcher into the transcript. Durable, and now working against
   *    a set that cannot grow.
   * 4. Stop the manager: reject in-flight turns and let them flush the blocks
   *    they delivered. Also durable.
   * 5. Only now, physical channel teardown — the slow, fallible part.
   *
   * The order of 4 and 5 is the whole point of the split. Tearing a channel
   * down first meant the manager drained into a dead channel, so blocks
   * produced during shutdown were recorded `[delivery failed]` for messages
   * that would otherwise have shipped. And awaiting teardown BEFORE the drain
   * staked every durable write on grammY's final `getUpdates`, which carries a
   * 500 s default client timeout — one stalled network call and nothing was
   * recorded at all.
   *
   * Hence the nested `finally`s: the recording and the manager stop run even
   * if quiesce fails, and teardown runs even if they do. Both awaits are
   * bounded, because `start.ts` cannot exit until this resolves.
   */
  async stop(): Promise<void> {
    log.info("Shutting down");
    // Set BEFORE anything awaits: turns are still draining, and each one that
    // ends runs the deferred-restart check. From here on a restart request is
    // dropped rather than honoured, so `tomo stop` cannot be reversed by one.
    this.stopping = true;
    this.subsessions?.stop();
    this.wakes.stop();
    // Before any session is closed: closing empties its task set, and what is
    // still running now was interrupted, not finished.
    this.runningAgents?.freeze();
    // Before the live sessions (and the holds and rewrite slots they own) go:
    // a forced compaction must not publish a rewrite after its slot is released.
    await this.forceCompactor.stop();
    this.detachRunningAgents?.();
    this.detachRunningAgents = undefined;
    this.pullRequests?.stop();
    this.detachTaskCompactions?.();
    this.detachTaskCompactions = undefined;
    // Agent CLIs run in their own process groups: end them (and the commands they started) with the daemon.
    if (this.acpTasks) {
      await this.acpTasks.backend.shutdown().catch((err) => log.warn({ err }, "Could not end every ACP agent"));
      await this.acpTasks.bridges.closeAll().catch((err) => log.warn({ err }, "Could not close every task bridge"));
    }
    this.credentialBroker?.shutdown();
    this.permissionBroker.shutdown();
    if (this.mcpTokenRefreshTimer) {
      clearInterval(this.mcpTokenRefreshTimer);
      this.mcpTokenRefreshTimer = undefined;
    }
    if (this.memoryHistoryTimer) {
      clearInterval(this.memoryHistoryTimer);
      this.memoryHistoryTimer = undefined;
    }
    this.archiveImageStrip?.stop();
    this.archiveImageStrip = undefined;
    if (this.migrationStatusTimer) {
      clearTimeout(this.migrationStatusTimer);
      this.migrationStatusTimer = undefined;
    }
    this.pendingNotesNotice.stop();
    this.commands.stop();

    for (const ch of this.channels) {
      try {
        ch.closeIngestion();
      } catch (err) {
        // Contractually I/O-free, so this is a bug rather than a failure mode
        // — but one channel must not keep the others ingesting.
        log.error({ err, channel: ch.name }, "Channel closeIngestion threw");
      }
    }

    // Before the live sessions are torn down, so a refresh that is mid-flight
    // finishes its store write and its hot-mount against sessions that are
    // still alive, rather than against ones stop() has just closed.
    if (this.mcpSweepInFlight) {
      const sweep = this.mcpSweepInFlight;
      await this.boundedShutdownStep("mcp token sweep", MCP_SWEEP_SHUTDOWN_TIMEOUT_MS, () => sweep);
    }

    try {
      await this.boundedShutdownStep(
        "channel quiesce",
        CHANNEL_QUIESCE_TIMEOUT_MS,
        () => Promise.all(this.channels.map((ch) => ch.quiesce())),
      );
    } finally {
      try {
        // The batcher is guaranteed not to grow again. These are messages the
        // user has already sent and we are choosing not to answer; the
        // transcript record is what keeps that a visible non-answer instead of
        // a silent drop.
        this.recordUnprocessedInbound();

        // A rewind still working would otherwise hold its key past shutdown
        // (turns parked behind it) or publish a fork mid-teardown. Abort it —
        // it stops between waits and attempts and discards any fork — and
        // give it a bounded moment to finish. LiveSessionManager.stop()
        // releases any hold a stalled one still has.
        this.rewindAbort.abort();
        if (this.activeRewinds.size > 0) {
          const rewinds = [...this.activeRewinds];
          await this.boundedShutdownStep("rewind", REWIND_SHUTDOWN_TIMEOUT_MS, () => Promise.allSettled(rewinds));
        }

        // Closing the live sessions rejects their in-flight turns, and those
        // turns still have to flush the blocks they delivered into the
        // transcript. Channels are still alive here, so a block produced
        // during this drain still reaches the user.
        await this.liveSessionManager.stop();
        // Its sessions are closed by the manager above; this ends the host. Nothing when no OpenCode session ever ran.
        const opencodeClosing = this.opencodeHost.shutdown();
        if (opencodeClosing) await this.boundedShutdownStep("opencode runtime", OPENCODE_SHUTDOWN_TIMEOUT_MS, () => opencodeClosing);
      } finally {
        // While the chats are still up, after the last turns drained: a
        // message already in the app conversation keeps its ping.
        await this.boundedShutdownStep("doorbell", DOORBELL_SHUTDOWN_TIMEOUT_MS, () => this.doorbell.flush());
        await this.boundedShutdownStep(
          "channel teardown",
          CHANNEL_TEARDOWN_TIMEOUT_MS,
          () => Promise.all(this.channels.map((ch) => ch.teardown())),
        );
        this.inbox?.close();
        // After teardown, so a DM refused while channels wound down is kept.
        this.ignoredDms?.flushPending();
        // The last turns' ledger rows are queued writes; let them land.
        await this.boundedShutdownStep("usage ledger", USAGE_LEDGER_SHUTDOWN_TIMEOUT_MS, () => this.usageLedger.idle());
      }
    }
  }

  /**
   * Run one shutdown step under a deadline, swallowing failures.
   *
   * Neither a rejection nor a stall may propagate: every caller is on the path
   * to `process.exit()`, and a shutdown step that hangs is indistinguishable
   * from a daemon that refuses to die. The timer is cleared on the fast path
   * so it cannot hold the loop open, and the abandoned work is left running
   * rather than cancelled — there is no cancellation to hand a channel.
   */
  private async boundedShutdownStep(label: string, timeoutMs: number, run: () => Promise<unknown>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expiry = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
    });
    try {
      const outcome = await Promise.race([
        run().then(() => "done" as const, (err) => { log.error({ err, step: label }, "Shutdown step failed"); return "done" as const; }),
        expiry,
      ]);
      if (outcome === "timeout") {
        log.warn({ step: label, timeoutMs }, "Shutdown step timed out; continuing");
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Crash-path entry point for {@link recordUnprocessedInbound}.
   *
   * Called from the `uncaughtException` handler, where nothing may be awaited
   * and no channel may be trusted. This one step is worth taking anyway: it is
   * a synchronous append to the local transcript, and it is what stops a crash
   * turning an already-received message into a silent non-answer (#294).
   */
  recordUnprocessedInboundOnCrash(): void {
    this.recordUnprocessedInbound();
  }

  /**
   * Write the transcript record for inbound that shutdown will never process.
   *
   * Not dispatched instead, deliberately: dispatching would mean starting a
   * turn we are about to reject anyway (the manager's admission gate closes a
   * few lines below) and staking the shutdown deadline on a model round-trip.
   * Recording is bounded and keeps the promise that matters — recall has the
   * message, and the marker says plainly that nobody answered it.
   *
   * The user's text is appended verbatim, with the marker as its own
   * assistant entry, so the record reads the way the same message would if it
   * had died one stage later in `TurnRunner` (same marker, same shape) and the
   * user's words are not editorialised.
   *
   * The transcript record is the ONLY durable trace for everything drained
   * here, on both channels. Neither one replays what is already in the
   * batcher:
   *
   * - imsg advanced its rowid cursor at the end of the dispatch that put the
   *   message here, so there is nothing left to un-acknowledge.
   * - Telegram acknowledged it too, whatever we do. grammY sets
   *   `lastTriedUpdateId` BEFORE running middleware (bot.js) and `bot.stop()`
   *   confirms `lastTriedUpdateId + 1` with a final `getUpdates` without
   *   waiting for the middleware stack. An earlier version of this comment
   *   claimed Telegram's offset was "only committed for updates it has handed
   *   over" and that declining one made `getUpdates` redeliver it. That was
   *   false: the update is confirmed either way, so a refusal here loses it.
   *
   * Replay is real only for a message refused BEFORE the channel started
   * processing it, and only on imsg (`handleWatchMessage`'s entry guard leaves
   * the cursor un-advanced). That is why the shutdown sequence lets in-flight
   * parses finish into this batcher instead of refusing them late.
   */
  private recordUnprocessedInbound(): void {
    const batched = this.batcher.drainForShutdown();
    // Set with the batcher's own `stopping`, and like it: one-time. From here
    // `queuedInbound` is never swept again, so a record parked there after
    // this point would be exactly the acknowledged-and-gone drop #295 is
    // about — `enqueueInboundForSession` records instead of parking.
    this.inboundDrained = true;

    // Group messages waiting for the owner's session were accepted before
    // anything still queued for it. Their inbox records are open, so the next
    // start replays them; only one without a record is written off here.
    const pending = this.deferredTurns.drainForShutdown();

    // Then queued-inbound: an item here is already waiting on a session task,
    // so it was accepted before anything still parked in the batcher for the
    // same key (a dm: session summoned to a group holds both). Ordering only
    // decides how the transcript reads; every entry carries its own
    // provider timestamp either way.
    for (const [token, work] of this.queuedInbound) {
      pending.set(work.sessionKey, [...(pending.get(work.sessionKey) ?? []), ...work.items]);
      this.queuedInbound.delete(token);
    }
    for (const [key, items] of batched) {
      pending.set(key, [...(pending.get(key) ?? []), ...items]);
    }
    this.recordInboundItems(pending);
  }

  /**
   * Write an inbound channel message to the transcript as a `user` record.
   * The one place that shapes this record for the single-message, batched and
   * shutdown-drain paths, so they can't drift apart field by field.
   *
   * `webRequestId` adds `requestId: message.id` for web input (the browser
   * pairs its pending bubble on it). The batch path passes false: web never
   * coalesces (see canCoalesce in dispatchInbound), and the batch path has
   * never written a requestId.
   */
  private appendInboundUser(
    key: string,
    channel: Pick<Channel, "name">,
    message: IncomingMessage,
    content: string,
    opts: { webRequestId: boolean },
  ): number | undefined {
    const record: SessionMessage = {
      role: "user",
      content,
      channel: channel.name,
      ...(opts.webRequestId && channel.name === "web" ? { requestId: message.id } : {}),
      senderName: message.senderName,
      timestamp: message.timestamp,
    };
    this.sessions.append(key, record);
    // The store numbers the record it is handed.
    return record.seq;
  }

  /**
   * Append `<user message>` + the not-processed marker for each item.
   *
   * Items still pending in the durable inbox are skipped: the next start
   * replays them, and recording them here as well would put the message in
   * the transcript twice with a marker that turns out to be false.
   */
  private recordInboundItems(
    pending: Map<string, Array<Pick<InboundItem, "message" | "inboxId" | "userRecorded"> & { channel: Pick<Channel, "name"> }>>,
    marker: string = SHUTDOWN_NOT_PROCESSED,
  ): void {
    // One read for the whole drain: this runs during shutdown, where every
    // avoidable synchronous file read delays the exit.
    const people = createPeopleSnapshot();
    for (const [key, all] of pending) {
      const items = all.filter((it) => !(it.inboxId && this.inbox?.isPending(it.inboxId) && marker === SHUTDOWN_NOT_PROCESSED));
      const leftForReplay = all.length - items.length;
      if (leftForReplay > 0) {
        log.info({ sessionKey: key, count: leftForReplay }, "Inbound messages left in the durable inbox for replay on next start");
      }
      if (items.length === 0) continue;
      for (const { channel, message, userRecorded } of items) {
        if (!userRecorded) this.appendInboundUser(key, channel, message, this.formatGroupText(channel, message, key, people), { webRequestId: true });
        this.sessions.append(key, {
          role: "assistant",
          content: marker,
          channel: channel.name,
          ...(channel.name === "web" ? { requestId: message.id } : {}),
          timestamp: Date.now(),
        });
      }
      this.inbox?.markDone(inboxIdsOf(items));
      log.info(
        { sessionKey: key, count: items.length },
        "Recorded inbound messages shutdown will not process",
      );
    }
  }

}

/** A summoned group's restart notice, as it is stored while it waits for the owner's session. */
function restartBackgroundTurn(prompt: string, audiences: string[]): BackgroundTurn {
  return { via: "restart", prompt, audiences, what: `a restart notice: ${triggerSnippet(prompt) ?? "no text"}` };
}

/** How long a group's turn waits for the owner's session when `inboxReplayMaxAgeMinutes` is 0 (which only turns off replay). */
const DEFAULT_DEFERRED_MAX_MINUTES = 360;

/** A background turn's final outcome: once it ran, if it had to wait. */
function turnOutcome(end: TurnEnd): boolean | Promise<boolean> {
  return typeof end === "boolean" ? end : end.deferred;
}

/** A channel's fault notice, worded for the owner. */
function channelFaultText(notice: ChannelFaultNotice): OwnerText {
  switch (notice.kind) {
    case "imsgLaneBlocked":
      return ownerT("notices")("imsgLaneBlocked", { restarts: notice.restarts, minutes: Math.round(notice.windowMs / 60_000) });
    case "imsgMessageSkipped":
      return ownerT("notices")("imsgMessageSkipped", { sender: notice.sender, at: formatDateTime(notice.at) });
  }
}

/** Owner DMs about inbox faults: at most one per this window. */
const INBOX_FAULT_NOTICE_MS = 10 * 60_000;

/**
 * The durable inbox could not persist an inbound message from a channel that
 * redelivers what it was not told it handed off. Thrown out of the message
 * handler so the channel treats the row as not handled.
 */
export class InboxPersistError extends Error {
  constructor(channelName: string, messageId: string) {
    super(`Durable inbox could not persist ${channelName} message ${messageId}; not taking custody so the channel redelivers it`);
    this.name = "InboxPersistError";
  }
}

function inboxIdsOf(items: ReadonlyArray<{ inboxId?: string }>): string[] {
  return items.flatMap((item) => (item.inboxId ? [item.inboxId] : []));
}

/** An inbound owner message as task_message attaches it: what they sent, when, and where. */
function ownerTurnMessage(channel: Pick<Channel, "name">, message: Pick<IncomingMessage, "text" | "timestamp">): OwnerTurnMessage {
  return { text: message.text, at: message.timestamp, channel: channel.name };
}
