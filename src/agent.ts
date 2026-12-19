import { formatDateTime, ownerT, type OwnerText } from "./i18n/index.js";
import type { Channel, ChannelFaultNotice, IncomingMessage, MessageReaction } from "./channels/types.js";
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
import type { SessionMessage } from "./sessions/types.js";
import {
  isGroupSessionKey,
  isDmSessionKey,
  parseRawSessionKey,
  replyTargetFromRawSessionKey,
  isTaskSessionKey,
} from "./sessions/keys.js";
import type { SubsessionService } from "./agent/subsessions/service.js";
import { SubsessionWiring, type SubsessionWiringDeps } from "./agent/subsessions/wiring.js";
import type { RuntimeTool } from "./runtime/types.js";
import { SubsessionWakes } from "./agent/subsessions/wakes.js";
import { openTaskLines } from "./agent/subsessions/commands.js";
import { TaskOwnerRouting } from "./agent/subsessions/owner-routing.js";
import { InboxReplay } from "./agent/inbound-replay.js";
export { interruptedNoteChunks } from "./agent/inbound-replay.js";
import { openedPullRequests } from "./agent/subsessions/pull-request-refs.js";
import { OpencodeHostService, opencodeContextNotice } from "./agent/opencode-wiring.js";
import { createSessionRuntime, type SessionRuntimeDeps } from "./agent/session-runtime.js";
import type { WebSubsessionAccess } from "./channels/web.js";
import type { VoiceReplier } from "./voice/reply.js";
import { groupMemoryView, promptIsOwners } from "./agent/session-prompt.js";
import { managedReady, managedRepo } from "./agent/managed/wiring.js";
import type { RepoSpawn } from "./agent/managed/repos.js";
import { resolveGroupPolicy, type BarredGroupAccess } from "./permissions/group-policy.js";
import { PermissionBroker, PermissionLedger, permissionLedgerPath, type PermissionRequestView } from "./permissions/broker.js";
import { findGrant, grantForRequest, newGrantId, persistGroupGrant, revokeGroupGrant } from "./permissions/config-grants.js";
import { GroupPolicyWeb } from "./agent/group-policy-web.js";
import { GroupSandboxReload } from "./permissions/sandbox-reload.js";
import { OwnerRouter, type SessionResolution } from "./router.js";
import { ignoredAllowlistDmEntries, ownerSessionKey } from "./owner.js";
import { Doorbell, DOORBELL_SHUTDOWN_TIMEOUT_MS } from "./agent/doorbell.js";
import { BlockedInboundLog } from "./agent/blocked-inbound-log.js";
import { IgnoredDmRecorder, ignoredDmsPath } from "./ignored-dms.js";
import {
  loadPeople,
  renderParticipantLabels,
} from "./people.js";
import { SummonStore } from "./sessions/summon-store.js";
import { PauseStore } from "./sessions/pause-store.js";
import { buildTomoInternalTools, createTomoInternalMcpServer, ownerTaskToolCatalog } from "./mcp/internal-server.js";
import { McpLoginError, McpOAuthManager, type McpLoginFailure } from "./mcp/oauth.js";
import { mcpConnectionStatusPath, seenMcpServerNames, writeMcpConnectionStatus } from "./mcp/connection-status-file.js";
import { mcpSecretLiterals } from "./mcp/external-config.js";
import { editMcpServers, type McpConfigEdit, type McpConfigEditResult } from "./mcp/config-edit.js";
import { MAX_MCP_TOOL_DESCRIPTION_CHARS, scrubMcpError, scrubMcpText, type McpConnection } from "./mcp/live-status.js";
import { log } from "./logger.js";
import { startChannels } from "./agent/channel-starter.js";
import type { ChannelHealth } from "./startup-report.js";
import type { ShellCall } from "./runtime/session.js";
import type { QueryResult, ReplyContext, TurnRequest } from "./agent/live-session.js";
import { isSilentReply } from "./agent/text-utils.js";
import type { OwnerTurnMessage, TurnOrigin, TurnSender } from "./agent/audience.js";
import type { InboundItem } from "./agent/inbound-batcher.js";
import { subagentTranscriptExists } from "./agent/cross-session-guard.js";
import { RunningAgentsLedger } from "./agent/running-agents-ledger.js";
import { InterruptedAgentNotices } from "./agent/interrupted-agent-notices.js";
import { DeferredGroupTurns, DeferredTurnStore } from "./agent/deferred-group-turns.js";
import { DurableInbox, LEGACY_INBOX_FILENAME } from "./agent/durable-inbox.js";
import { ChatCommandHandler, type ChatCommandDeps } from "./agent/commands.js";
import { boundCommandHandoff, isDetachableCommand } from "./agent/command-handoff.js";
import type { TaskBoard } from "./web/tasks.js";
import { describeSessionModel, switchSessionModel, type ModelSwitchOutcome } from "./agent/model-switch.js";
import { RewindCoordinator, type RewindCoordinatorDeps } from "./agent/settled-rewind.js";
import { SessionQueue } from "./agent/session-queue.js";
import { PendingNotesQueue } from "./agent/pending-notes-queue.js";
import { DeliveryPipeline } from "./agent/delivery-pipeline.js";
import { TurnRunner, type OwnerNoticeTarget, type RunWithRetryRequest, type TurnRunnerDeps } from "./agent/turn-runner.js";
import { OwnerErrorNotifier } from "./agent/owner-error-notice.js";
import { CredentialBroker } from "./credentials/broker.js";
import { captureChannelFor } from "./credentials/capture.js";
import { BrokerStateFile, KeychainBackend } from "./credentials/store.js";
import { LiveSessionManager, type LiveSessionManagerDeps, type PromptVariantNeed } from "./agent/live-session-manager.js";
import { ProactiveSendService, type ProactiveSendDeps, type SendResult, type SessionCatalog } from "./agent/proactive-send.js";
import { formatTomoEvent, isMemoryCheckNote, markOwnerAudience, markOwnerPrivate } from "./tomo-event.js";
import { sessionUsage } from "./agent/session-usage.js";
import { UsageLedger } from "./usage/ledger.js";
import { usageDataDir } from "./usage/dir.js";
import { ownerTimeZone } from "./usage/owner-zone.js";
import { GroupBudget } from "./agent/group-budget.js";
import { QuotaGateReader } from "./usage/limits-log.js";
import { consumeRestartReasonFile } from "./restart-reason.js";
import { watchBus } from "./watch/bus.js";
import type { WatchSessionInfo } from "./watch/protocol.js";
import { join } from "node:path";
import { PendingNotesNotice } from "./agent/pending-notes-notice.js";
import { CONTINUITY_DELIVERY_NOTE } from "./continuity-defaults.js";
import type { CronTurnOptions, InboxTurnHooks } from "./agent/agent-turn-types.js";
import { OwnerAdoption } from "./agent/owner-adoption.js";
import { ContextNudger } from "./agent/context-nudger.js";
import { RestartCoordinator, type RestartCoordinatorDeps } from "./agent/restart-coordinator.js";
import { OwnerNotices } from "./agent/owner-notices.js";
import { oauthLabel, type McpOAuthLabel } from "./mcp/status-merge.js";
import { McpAuthPrompts } from "./agent/mcp-auth-prompts.js";
import { AgentMaintenance } from "./agent/maintenance.js";
import { clearUrgentMemoryChecksNotified } from "./memory/checks.js";
import { MemoryRuns, SKIP_FORCED_COMPACTION } from "./memory/runs.js";
import { sharedTomoDb } from "./db/index.js";
import { TurnScope, type TurnScopeDeps } from "./agent/turn-scope.js";
import { SessionAccess, type SessionAccessDeps } from "./agent/session-access.js";
import { DeliveryRouting, type DeliveryRoutingDeps } from "./agent/delivery-routing.js";
import { InboundTurns, type InboundTurnsDeps } from "./agent/inbound-turns.js";
import { BackgroundTurns, type BackgroundTurnsDeps } from "./agent/background-turns.js";
import { InboundDispatcher, InboxPersistError, type InboundDispatcherDeps } from "./agent/inbound-dispatcher.js";
export { InboxPersistError };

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

/** config.json's `mcpServers`, or those of them named in `names`. */
function mcpServersNamed(names: readonly string[] | undefined): typeof config.mcpServers {
  const all = config.mcpServers ?? {};
  return names ? Object.fromEntries(Object.entries(all).filter(([name]) => names.includes(name))) : all;
}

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
  private readonly rewinds: RewindCoordinator;
  private readonly inboundDispatcher: InboundDispatcher;
  /** Kept for tests that inspect `queuedInbound` / `batcher` directly. */
  private get queuedInbound() { return this.inboundDispatcher.queuedInbound; }
  private get batcher() { return this.inboundDispatcher.batcher; }
  /** Group turns waiting until the owner's session can be reloaded without their private context. */
  private readonly deferredTurns = new DeferredGroupTurns({
    readiness: (key) => this.liveSessionManager.sharedTurnReadiness(key),
    requeue: (key, turns, done) => this.inboundDispatcher.requeueDeferredTurns(key, turns, done),
    tellWaiting: (_key, turns, never) => this.notifyOwner(never
      ? ownerT("notices")("group.waitingOwnerModel", this.inboundDispatcher.deferredTurnsLabel(turns))
      : ownerT("notices")("group.waitingOwner", this.inboundDispatcher.deferredTurnsLabel(turns))),
    giveUp: (key, turns) => this.inboundDispatcher.giveUpDeferredTurns(key, turns),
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
  private readonly opencodeHost = new OpencodeHostService({
    catalog: () => this.opencodeToolCatalog(),
    onContextBroken: (broken) => {
      void this.notifyOwner(opencodeContextNotice(broken)).catch((err) => log.warn({ err }, "Could not tell the owner about a broken OpenCode context record"));
    },
  });
  private readonly ownerAdoption: OwnerAdoption;
  private readonly contextNudger: ContextNudger;
  private readonly runtime: ReturnType<typeof createSessionRuntime>;
  private readonly restarts: RestartCoordinator;
  /** Sub-sessions (long tasks in their own `task:` sessions); undefined while `subsessions.enabled` is off. */
  readonly subsessions: SubsessionService | undefined;
  private readonly subsessionWiring: SubsessionWiring;
  /** Mirror notes and the silent turns that wake a session for its tasks' notes. */
  private readonly taskRouting = new TaskOwnerRouting({
    subsessions: () => this.subsessions,
    router: () => this.router,
    inbox: () => this.inbox,
    dispatchInbound: (channel, message, resolution, inboxId) => this.inboundDispatcher.dispatchInbound(channel, message, resolution, inboxId),
  });
  private readonly inboxReplay = new InboxReplay({
    inbox: () => this.inbox,
    router: () => this.router,
    taskRouting: () => this.taskRouting,
    pendingNotesQueue: () => this.pendingNotesQueue,
    getChannel: (name) => this.getChannel(name),
    queuePendingNote: (sessionKey, note) => this.queuePendingNote(sessionKey, note),
    dispatchInbound: (channel, message, resolution, inboxId) => this.inboundDispatcher.dispatchInbound(channel, message, resolution, inboxId),
    keepWaiting: (channel, message, resolution, inboxId, since) => {
      this.deferredTurns.add(resolution.sessionKey, {
        kind: "inbound", since, items: [{ channel, message, resolution, inboxId, userRecorded: true, deferredSince: since }],
        passive: this.deliveryRouting.isPassiveListenGroup(channel.name, message.chatId),
      }, false);
    },
    groupMessagesGivenUp: (key, messages, channelName) =>
      this.inboundDispatcher.tellDeferredGivenUp(key, [...new Set(messages.map((m) => `${channelName}:${m.chatId}`))], messages.length, []),
    recordInboundItems: (pending, marker) => this.inboundDispatcher.recordInboundItems(pending, marker),
  });
  private readonly interruptedNotices = new InterruptedAgentNotices({
    runningAgents: () => this.runningAgents,
    sessions: () => this.sessions,
    pendingNotesQueue: () => this.pendingNotesQueue,
    queuePendingNote: (sessionKey, note) => this.queuePendingNote(sessionKey, note),
    enqueueForSession: (sessionKey, task) => this.enqueueForSession(sessionKey, task),
    processContinuity: (prompt, key, audiences, turnKind, usageSource) => this.backgroundTurns.processContinuity(prompt, key, audiences, turnKind, usageSource).then(() => {}),
    notifyOwner: (text) => this.notifyOwner(text),
  });
  private readonly wakes = new SubsessionWakes({
    enqueue: (key, task) => this.enqueueForSession(key, task),
    subsessions: () => this.subsessions,
    isStopping: () => this.stopping,
    isOwnAudienceTurn: (key) => this.isOwnAudienceTurn(key),
    listActiveEntries: () => this.sessions.listActiveEntries(),
    runRelayTurn: (prompt, key, turnKind) => this.backgroundTurns.processContinuity(prompt, key, undefined, turnKind, "task-relay").then(() => {}),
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
    liveServers: async () => (await this.liveSessionManager.mcp.readMcpStatuses()).flatMap(({ connections }) => (connections ?? []).map((c) => c.name)),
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
  private readonly turnScope: TurnScope;
  private readonly sessionAccess: SessionAccess;
  private readonly deliveryRouting: DeliveryRouting;
  private readonly inboundTurns: InboundTurns;
  private readonly backgroundTurns: BackgroundTurns;
  /** Kept for tests that inspect `turnAudiences` / `subagentAudiences` directly. */
  private get turnAudiences() { return this.turnScope.turnAudiences; }
  private get subagentAudiences() { return this.turnScope.subagentAudiences; }
  private readonly mcpOAuthManager: McpOAuthManager;
  private readonly maintenance = new AgentMaintenance();
  /** Speaks replies to voice messages (setVoiceReplier); unset: none. */
  private voiceReplier: VoiceReplier | undefined;

  constructor() {
    this.sessions = new SessionStore(config.sessionsDir, config.historyLimit, config.sdkSessionsDir, { dbPath: config.dbPath, dbMaintenance: true });
    this.turnScope = new TurnScope({
      subagentAudiencesPath: join(config.tomoHome, "data", "subagent-audiences.json"),
      ownerEquivalent: (groupKey) => resolveGroupPolicy(groupKey, config).own.ownerEquivalent,
      groupTitle: (groupKey) => this.sessions.getEntry(groupKey)?.chatTitle,
    } satisfies AllDeps<TurnScopeDeps>);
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
    this.restarts = new RestartCoordinator({
      isStopping: () => this.stopping,
      queuePendingErrorNote: (sessionKey, visibleError) => this.queuePendingErrorNote(sessionKey, visibleError),
      onRestartClaimed: (sessionKey) => { if (isTaskSessionKey(sessionKey)) this.subsessions?.onRestartClaimed(sessionKey); },
      onRestartClaimFailed: (sessionKey) => { if (isTaskSessionKey(sessionKey)) this.subsessions?.onRestartClaimFailed(sessionKey); },
    } satisfies AllDeps<RestartCoordinatorDeps>);
    this.mcpAuthPrompts = new McpAuthPrompts({
      resolvePrivateReplyTarget: (key) => this.deliveryRouting.resolvePrivateReplyTarget(key),
      findPrivateReplyTarget: () => this.deliveryRouting.findPrivateReplyTarget(),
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
      settleHandoff: (ticket, told) => this.liveSessionManager.links.settleHandoff(ticket, told),
      // A cron job's, a heartbeat's: no sole sender while it runs (passSender).
      beginUnsentTurn: (sessionKey) => {
        const id = this.turnScope.turnAudiences.beginUnsent(sessionKey);
        return () => this.turnScope.turnAudiences.endUnsent(sessionKey, id);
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
        this.deliveryRouting.appendAssistantRecord(sessionKey, content, channelName, correlation),
      queuePendingErrorNote: (sessionKey, visibleError) => this.queuePendingErrorNote(sessionKey, visibleError),
      startTurnTyping: (channel, chatId, passiveListen) => this.deliveryRouting.startTurnTyping(channel, chatId, passiveListen),
      isPrivateMemoryBarred: (sessionKey) => this.isPrivateMemoryBarred(sessionKey),
      isAttachmentBarred: (sessionKey, path) => this.isAttachmentBarred(sessionKey, path),
      delivery: this.delivery,
      undeliveredReplyAtTurnEnd: (sessionKey) => this.liveSessionManager.takeUndeliveredReply(sessionKey),
      requestRestate: (sessionKey, target) => this.backgroundTurns.restateUndeliveredReply(sessionKey, target),
      reportSuppressedError: (sessionKey, target, detail) => this.reportSuppressedError(sessionKey, target, detail),
      recordTurnOutcome: (sessionKey, ok) => { if (ok) this.lastGoodTurnAt.set(sessionKey, Date.now()); },
    } satisfies AllDeps<TurnRunnerDeps, "blockRetryDelayMs">);
    const summons = new SummonStore(
      join(config.tomoHome, "data", "summons.json"),
      config.summonExpiryMinutes * 60_000,
    );
    // A summon from before this start: the owner's session may hold agents of its group.
    if (config.owner) this.turnScope.noteInitialSummons(ownerSessionKey(config.owner), summons.keys());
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
    this.sessionAccess = new SessionAccess({
      scope: this.turnScope,
      sandboxReload: this.sandboxReload,
      permissionBroker: () => this.permissionBroker,
      parentKeyOf: (taskKey) => this.subsessions?.parentKeyOf(taskKey),
      sessions: this.sessions,
      isAllowed: (channelName, chatId) => this.router.isAllowed(channelName, chatId),
      sendNotification: (text) => this.sendNotification(text),
      notifyOwner: (text) => this.notifyOwner(text),
    } satisfies AllDeps<SessionAccessDeps>);
    this.deliveryRouting = new DeliveryRouting({
      router: this.router,
      sessions: this.sessions,
      doorbell: this.doorbell,
      getChannel: (name) => this.getChannel(name),
      ownerPrivateChat: () => this.ownerNotices.ownerPrivateChat(),
      hasUserTurnInFlight: (key) => this.turnRunner.hasUserTurnInFlight(key),
      liveAudiences: (key) => this.turnScope.turnAudiences.liveAudiences(key),
    } satisfies AllDeps<DeliveryRoutingDeps>);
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
    this.runtime = createSessionRuntime({
      sessions: this.sessions,
      router: this.router,
      host: this.opencodeHost,
      overrides: this.modelOverrides,
      subsessions: () => this.subsessions,
      subsessionContext: (key) => this.subsessionWiring.subsessionContext(key),
      tools: (key) => buildTomoInternalTools(this, key),
      barred: (key) => this.isPrivateMemoryBarred(key),
      handleCronMessage: (message, key, options) => this.handleCronMessage(message, key, options),
    } satisfies AllDeps<SessionRuntimeDeps>);
    this.commands = new ChatCommandHandler({
      isStopping: () => this.stopping,
      router: this.router,
      sessions: this.sessions,
      pauses: this.pauses,
      modelOverrides: this.modelOverrides,
      providerModels: this.runtime.providerModels,
      closeForNewSession: (key) => this.liveSessionManager.closeForNewSession(key),
      closeToResume: (key) => this.liveSessionManager.closeToResume(key),
      isSessionLive: (key) => this.liveSessionManager.isAlive(key),
      rewindSession: (key, count) => this.rewinds.rewind(key, count),
      queuePendingNote: (key, note) => this.queuePendingNote(key, note),
      getExternalMcpStatuses: (key) => this.mcpOAuthManager.getServerStatuses(
        config.mcpServers ?? {},
        this.liveSessionManager.mcp.mountedExternalMcpServers(key),
      ),
      readLiveMcpStatus: (key) => this.liveSessionManager.mcp.readMcpStatus(key),
      reconnectMcpServer: (key, serverName) => this.liveSessionManager.mcp.reconnectMcpServer(key, serverName),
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
        this.liveSessionManager.mcp.hotMountExternalMcpServer(serverName, server),
    });
    const usage = sessionUsage(this.sessions, this.usageLedger);
    this.liveSessionManager = new LiveSessionManager({
      buildIdentityPrompt: () => buildIdentityPrompt({ subsessions: config.subsessions.enabled }),
      // As the prompt was built (session-prompt.ts): a full-access group's is the owner's.
      promptContextSnapshot: (key, { strict }) => promptContextSnapshot({ isGroup: isGroupSessionKey(key) && !promptIsOwners(key), strict, memoryView: groupMemoryView(key) }),
      promptVariant: (key) => this.promptVariantFor(key),
      ...this.runtime.live,
      ...usage.live,
      createInternalMcpServer: (key) => createTomoInternalMcpServer(this, key),
      ...(this.runningAgents && config.interruptedAgentsAutoResume
        ? { resumeGate: (key: string, taskId: string) => this.runningAgents?.gateResume(key, taskId) ?? null }
        : {}),
      // A sub-session gets no external MCP server (sdk-options.ts drops them
      // too): nothing is built for it, so no OAuth prompt is started for it.
      // Nor for one a group may not use.
      buildExternalMcpServers: async (key) => isTaskSessionKey(key) ? {} : this.mcpOAuthManager.buildServersWithAuth(
        mcpServersNamed(this.sessionAccess.groupMcpServers(key)),
        (serverName, url) => this.mcpAuthPrompts.forwardMcpAuthorizeUrl(key, serverName, url),
        // Interactive OAuth may wait ten minutes for a browser callback. Never
        // put chat/session revival behind that wait: the auth flow continues in
        // the background and the server joins a later live session.
        { authorizationWaitMs: 0 },
      ),
      groupMcpServers: (key) => this.sessionAccess.groupMcpServers(key),
      groupTasksOn: (key) => this.sessionAccess.groupTasksOn(key),
      groupSessionLimits: (key) => this.sessionAccess.groupSessionLimits(key),
      groupSessionModel: (key) => this.sessionAccess.groupSessionModel(key),
      buildGroupContext: (key) => this.buildGroupContext(key),
      isOwnAudienceTurn: (key, agentId) => this.isOwnAudienceTurn(key, agentId),
      // Checked again at injection: the batcher's check came before several awaits.
      refusesSteer: (key) => this.deliveryRouting.hasRoutedTurn(key),
      fullAccess: (key, agentId) => this.fullAccessGroup(key, agentId) !== undefined,
      scopedCallerKey: (key, agentId) => this.scopedCallerKey(key, agentId),
      soleSender: (key, callId) => this.soleSender(key, callId),
      subagents: (key) => this.turnScope.subagentScope(key),
      subagentFromBefore: (key, agentId) => this.subagentFromBefore(key, agentId),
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
          onUsage: (u) => usage.recordSummary(key, u),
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
        !named && this.deliveryRouting.isProactiveToOwner(callerKey) ? this.deliveryRouting.routeProactive(sessionKey, target) : target,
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

    this.rewinds = new RewindCoordinator({
      getSdkSessionId: (key) => this.sessions.getSdkSessionId(key),
      replaceSdkSessionId: (key, expectedId, nextId) => this.sessions.replaceSdkSessionId(key, expectedId, nextId),
      suspendForRewind: (key) => this.liveSessionManager.suspendForRewind(key),
      isStopping: () => this.stopping,
      workspaceDir: () => config.workspaceDir,
      sdkSessionsDir: () => config.sdkSessionsDir,
    } satisfies AllDeps<RewindCoordinatorDeps>);
    this.inboundDispatcher = new InboundDispatcher({
      router: this.router,
      sessions: this.sessions,
      pauses: this.pauses,
      blockedInbound: this.blockedInbound,
      deferredTurns: this.deferredTurns,
      turnScope: this.turnScope,
      deliveryRouting: this.deliveryRouting,
      liveSessionManager: this.liveSessionManager,
      mcpOAuthManager: this.mcpOAuthManager,
      taskRouting: this.taskRouting,
      inboundTurns: () => this.inboundTurns,
      backgroundTurns: () => this.backgroundTurns,
      credentialBroker: () => this.credentialBroker,
      permissionBroker: () => this.permissionBroker,
      inbox: () => this.inbox,
      hasSubsessions: () => this.subsessions !== undefined,
      isOwnAudienceTurn: (key) => this.isOwnAudienceTurn(key),
      isStopping: () => this.stopping,
      isRestoring: () => this.commands.isRestoring,
      enqueueForSession: (key, task) => this.enqueueForSession(key, task),
      queuePendingNote: (sessionKey, note) => this.queuePendingNote(sessionKey, note),
      notifyOwner: (text) => this.notifyOwner(text),
    } satisfies AllDeps<InboundDispatcherDeps>);
    this.inboundTurns = new InboundTurns({
      scope: this.turnScope,
      routing: this.deliveryRouting,
      turnRunner: this.turnRunner,
      router: this.router,
      sessions: this.sessions,
      deferredTurns: this.deferredTurns,
      groupBudget: this.groupBudget,
      sandboxReload: this.sandboxReload,
      isRestoring: () => this.commands.isRestoring,
      activateGroup: (channel, chatId) => this.inboundDispatcher.activateGroup(channel, chatId),
      recordLatestInboundMessage: (key, channel, message, text) => this.recordLatestInboundMessage(key, channel, message, text),
      appendInboundUser: (key, channel, message, content, opts) => this.inboundDispatcher.appendInboundUser(key, channel, message, content, opts),
      deferInbound: (key, items, refused) => this.inboundDispatcher.deferInbound(key, items, refused),
      voiceReplier: () => this.voiceReplier,
      ownerNoticeTarget: (sessionKey, turnKind, groupKey) => this.ownerNoticeTarget(sessionKey, turnKind, groupKey),
      notifyOwner: (text) => this.notifyOwner(text),
      groupLabels: (groups) => this.inboundDispatcher.groupLabels(groups),
    } satisfies AllDeps<InboundTurnsDeps>);
    this.backgroundTurns = new BackgroundTurns({
      scope: this.turnScope,
      access: this.sessionAccess,
      routing: this.deliveryRouting,
      turnRunner: this.turnRunner,
      delivery: this.delivery,
      router: this.router,
      sessions: this.sessions,
      deferredTurns: this.deferredTurns,
      groupBudget: this.groupBudget,
      sandboxReload: this.sandboxReload,
      subsessions: () => this.subsessions,
      enqueueForSession: (key, task) => this.enqueueForSession(key, task),
      summonedDmKeyForGroupSession: (key) => this.summonedDmKeyForGroupSession(key),
      firstChannel: () => this.channels[0],
      getChannel: (name) => this.getChannel(name),
      maybeNudgeCompact: (key) => this.maybeNudgeCompact(key),
      ownerNoticeTarget: (sessionKey, turnKind, groupKey) => this.ownerNoticeTarget(sessionKey, turnKind, groupKey),
      reportSuppressedError: (sessionKey, target, detail) => this.reportSuppressedError(sessionKey, target, detail),
      handleCronMessage: (message, sessionKey, options) => this.handleCronMessage(message, sessionKey, options),
    } satisfies AllDeps<BackgroundTurnsDeps>);

    this.credentialBroker = this.createCredentialBroker();
    this.permissionBroker = this.createPermissionBroker();

    // Load persistent per-session model overrides
    for (const [key, model] of Object.entries(config.sessionModelOverrides)) {
      this.modelOverrides.set(key, model);
    }

    this.subsessionWiring = new SubsessionWiring({
      sessions: this.sessions,
      router: this.router,
      usageLedger: this.usageLedger,
      quotaGate: this.quotaGate,
      turnRunner: this.turnRunner,
      liveSessionManager: this.liveSessionManager,
      pendingNotesQueue: this.pendingNotesQueue,
      wakes: this.wakes,
      opencodeTasks: this.runtime.tasks,
      taskScopeIsGroup: (key) => this.sessionAccess.taskScopeIsGroup(key),
      parentKeyOf: (taskKey) => this.subsessions?.parentKeyOf(taskKey),
      enqueueForSession: (key, task) => this.enqueueForSession(key, task),
      resolveDeliveryTargetForSession: (sessionKey, source) => this.deliveryRouting.resolveDeliveryTargetForSession(sessionKey, source),
      notifyOwner: (text) => this.notifyOwner(text),
      queuePendingNote: (key, note) => this.queuePendingNote(key, note),
      runRelayTurn: (body, parentKey, turnKind, taskId) => this.backgroundTurns.processContinuity(body, parentKey, undefined, turnKind, "task-relay", taskId).then(() => {}),
      hasBackgroundWork: (key) => this.hasBackgroundWork(key),
      isStopping: () => this.stopping,
    } satisfies AllDeps<SubsessionWiringDeps>);
    this.subsessions = this.subsessionWiring.service;
  }

  /** Why a cloud task can't be spawned right now, or undefined when it can (task_spawn backend "managed"). */
  managedReady(): Promise<string | undefined> {
    return managedReady();
  }

  /** Whether a cloud task may work on this repository, and what its record keeps of it (task_spawn `repo`). */
  managedRepo(repo: string, branch?: string): Promise<{ ok: true; repo: RepoSpawn } | { ok: false; error: string }> {
    return managedRepo(repo, branch);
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
      assess: (groupKey, sessionKey, path, access) => this.sessionAccess.assessPermission(groupKey, sessionKey, path, access),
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
      liveTurnIds: (sessionKey) => this.turnScope.turnAudiences.liveTurnIds(sessionKey),
      isTurnLive: (id) => this.turnScope.turnAudiences.isLive(id),
      groupTitle: (groupKey) => this.sessions.getEntry(groupKey)?.chatTitle,
    });
  }

  private grantTarget() {
    return { configPath: CONFIG_PATH, backupPath: CONFIG_BACKUP_PATH, live: config };
  }

  barredGroupAccess(sessionKey: string, groupKey: string, opts: { once: boolean; agentId?: string } = { once: true }): BarredGroupAccess {
    return this.sessionAccess.barredGroupAccess(sessionKey, groupKey, opts);
  }

  taskToolsDenied(taskKey: string): readonly string[] {
    return this.sessionAccess.taskToolsDenied(taskKey);
  }

  mayAskOwner(sessionKey: string, groupKey: string): boolean {
    return this.sessionAccess.mayAskOwner(sessionKey, groupKey);
  }

  groupTaskScope(sessionKey: string): string | undefined {
    return this.sessionAccess.groupTaskScope(sessionKey);
  }

  fullAccessGroup(sessionKey: string, agentId?: string): string | undefined {
    return this.sessionAccess.fullAccessGroup(sessionKey, agentId);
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

  /** Snapshot of group metadata for the system prompt — null for non-group sessions. */
  private buildGroupContext(sessionKey: string): { chatTitle?: string; participants?: string[]; isPassive: boolean } | undefined {
    if (!isGroupSessionKey(sessionKey)) return undefined;
    const parsed = parseRawSessionKey(sessionKey);
    const entry = this.sessions.getEntry(sessionKey);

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
      isPassive: parsed ? this.deliveryRouting.isPassiveListenGroup(parsed.channelName, parsed.chatId) : false,
    };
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
    channel.onMessage((msg) => this.inboundDispatcher.enqueueMessage(channel, msg));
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

  /** The host registers each name once. Shared names use the owner's schema, which also accepts task inputs. */
  private opencodeToolCatalog(): RuntimeTool[] {
    const owner = this.router.ownerSessionKey();
    if (!owner) return [];
    const tools = new Map<string, RuntimeTool>();
    for (const tool of [...buildTomoInternalTools(this, owner), ...ownerTaskToolCatalog(this)]) {
      if (!tools.has(tool.name)) tools.set(tool.name, tool);
    }
    return [...tools.values()];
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

  private createUnownedTurnRequest(key: string): TurnRequest | undefined {
    return this.backgroundTurns.createUnownedTurnRequest(key);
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

  /** A browser just read the sub-sessions. */
  subsessionsViewed(): void { this.subsessionWiring.viewed(); }
  /** Be told whenever the sub-session table changes; returns the unsubscribe. */
  onSubsessionsChanged(listener: () => void): () => void {
    return this.subsessionWiring.onChanged(listener);
  }

  webSubsessions(): WebSubsessionAccess | undefined {
    return this.subsessionWiring.webSubsessions();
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
    return describeSessionModel(this.modelOverrides, sessionKey, this.liveSessionManager.hasTurnInFlight(sessionKey), this.runtime.providerModels.listed(sessionKey));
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
      providerModels: this.runtime.providerModels,
    }, sessionKey, model, { expectedCurrent: from, unchangedIsNoop: true });
    if (outcome.ok && outcome.changed) log.info({ sessionKey, model: outcome.model, previous: outcome.previous }, "Model switched from the web UI");
    else if (!outcome.ok) log.info({ sessionKey, reason: outcome.reason }, "Model switch from the web UI refused");
    return outcome;
  }

  /** Context-pressure nudge after a completed turn — see ContextNudger. */
  private maybeNudgeCompact(key: string, ctx: QueryResult | null = this.liveSessionManager.lastResult(key)): void {
    this.contextNudger.maybeNudgeCompact(key, ctx);
  }

  turnOwnerMessages(sessionKey: string): OwnerTurnMessage[] {
    return this.turnScope.turnOwnerMessages(sessionKey);
  }

  scopedCallerKey(sessionKey: string, agentId?: string): string {
    return this.turnScope.scopedCallerKey(sessionKey, agentId);
  }

  isOwnAudienceTurn(sessionKey: string, agentId?: string): boolean {
    return this.turnScope.isOwnAudienceTurn(sessionKey, agentId);
  }

  /**
   * Is this agent id one of the session's resumable subagents from an earlier
   * process: its transcript is in the session's current SDK conversation
   * (cross-session-guard.ts)?
   */
  private subagentFromBefore(sessionKey: string, agentId: string): boolean {
    return subagentTranscriptExists(config.sdkSessionsDir, this.sessions.getSdkSessionId(sessionKey), agentId);
  }

  ownToolRefusal(sessionKey: string, callId: string | undefined): string | null {
    return this.turnScope.ownToolRefusal(sessionKey, callId);
  }

  memoryOriginFor(sessionKey: string): string | undefined {
    return this.turnScope.memoryOriginFor(sessionKey, this.hasBackgroundWork(sessionKey));
  }

  turnOrigin(sessionKey: string): TurnOrigin | null {
    return this.turnScope.turnOrigin(sessionKey);
  }

  isPrivateMemoryBarred(sessionKey: string): boolean {
    return this.sessionAccess.isPrivateMemoryBarred(sessionKey);
  }

  isAttachmentBarred(sessionKey: string, path: string): boolean {
    return this.sessionAccess.isAttachmentBarred(sessionKey, path);
  }

  soleSender(sessionKey: string, callId: string | undefined): TurnSender | undefined {
    return this.turnScope.soleSender(sessionKey, callId);
  }

  /** Kept as a thin delegate for direct-call defense-in-depth tests. */
  private handleMessage(
    channel: Channel,
    message: IncomingMessage,
    steer = false,
    receiptResolution?: SessionResolution,
    userRecorded = false,
    inboxHooks?: InboxTurnHooks,
    item?: Pick<InboundItem, "recordedSeq" | "inboxId" | "deferredSince">,
  ): Promise<void> {
    return this.inboundTurns.handleMessage(channel, message, steer, receiptResolution, userRecorded, inboxHooks, item);
  }

  /** Thin delegate kept on Agent so TurnRunner's late-bound dep (and tests
   *  that stub it on the instance) dispatch through `this`. */
  private runWithRetry(req: RunWithRetryRequest): Promise<string> {
    return this.liveSessionManager.runWithRetry(req);
  }

  async handleCronMessage(message: string, sessionKey: string, options: CronTurnOptions = {}): Promise<boolean> {
    return this.backgroundTurns.handleCronMessage(message, sessionKey, options);
  }

  async handleContinuity(prompt: string): Promise<void> {
    return this.backgroundTurns.handleContinuity(prompt);
  }

  handleRestartForSession(prompt: string, sessionKey: string): Promise<void> {
    return this.backgroundTurns.handleRestartForSession(prompt, sessionKey);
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
    this.subsessionWiring.pullRequestsNoted();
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
    const statuses = await this.liveSessionManager.mcp.readMcpStatuses();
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
    return this.liveSessionManager.mcp.reconnectMcpServer(key, serverName);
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
    const delivery = this.deliveryRouting.resolveDeliveryTargetForSession(key, "Watch chat");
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
    this.sessionAccess.tellWithheldDirectories();
    this.sessionAccess.tellGroupMcpOff(mcpServersSeen).catch((err) => log.warn({ err }, "Could not tell the owner about the groups' MCP servers; tried again at the next start"));
    this.maintenance.start(this.sessions, this.mcpOAuthManager, (id) => this.liveSessionManager.keyForSdkSession(id) !== undefined);
    log.info("Tomo is running");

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
    this.subsessionWiring.stopService();
    this.wakes.stop();
    // Before any session is closed: closing empties its task set, and what is
    // still running now was interrupted, not finished.
    this.runningAgents?.freeze();
    // Before the live sessions (and the holds and rewrite slots they own) go:
    // a forced compaction must not publish a rewrite after its slot is released.
    await this.forceCompactor.stop();
    this.detachRunningAgents?.();
    this.detachRunningAgents = undefined;
    await this.subsessionWiring.stopBackends();
    this.credentialBroker?.shutdown();
    this.permissionBroker.shutdown();
    const sweep = this.maintenance.stop();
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

    if (sweep) {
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
        this.inboundDispatcher.recordUnprocessedInbound();

        // A rewind still working would otherwise hold its key past shutdown
        // (turns parked behind it) or publish a fork mid-teardown. Abort it —
        // it stops between waits and attempts and discards any fork — and
        // give it a bounded moment to finish. LiveSessionManager.stop()
        // releases any hold a stalled one still has.
        await this.rewinds.stop((run) => this.boundedShutdownStep("rewind", REWIND_SHUTDOWN_TIMEOUT_MS, run));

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
    this.inboundDispatcher.recordUnprocessedInbound();
  }

}

/** How long a group's turn waits for the owner's session when `inboxReplayMaxAgeMinutes` is 0 (which only turns off replay). */
const DEFAULT_DEFERRED_MAX_MINUTES = 360;

/** A channel's fault notice, worded for the owner. */
function channelFaultText(notice: ChannelFaultNotice): OwnerText {
  switch (notice.kind) {
    case "imsgLaneBlocked":
      return ownerT("notices")("imsgLaneBlocked", { restarts: notice.restarts, minutes: Math.round(notice.windowMs / 60_000) });
    case "imsgMessageSkipped":
      return ownerT("notices")("imsgMessageSkipped", { sender: notice.sender, at: formatDateTime(notice.at) });
  }
}
