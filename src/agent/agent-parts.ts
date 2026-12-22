import { join } from "node:path";
import type { AllDeps } from "../all-deps.js";
import type { Channel } from "../channels/types.js";
import { config, CONFIG_BACKUP_PATH, CONFIG_PATH } from "../config.js";
import { sharedTomoDb } from "../db/index.js";
import { ownerT } from "../i18n/index.js";
import { IgnoredDmRecorder, ignoredDmsPath } from "../ignored-dms.js";
import { forceCompactSession } from "../lcm/force-compact.js";
import { sdkForceSummarizer } from "../lcm/force-summarizer.js";
import { log } from "../logger.js";
import { mcpConnectionStatusPath, writeMcpConnectionStatus } from "../mcp/connection-status-file.js";
import type { TomoToolPorts } from "../mcp/caller-scope.js";
import { buildTomoInternalTools, createTomoInternalMcpServer, ownerToolCatalog } from "../mcp/internal-server.js";
import { McpOAuthManager } from "../mcp/oauth.js";
import { clearUrgentMemoryChecksNotified } from "../memory/checks.js";
import { MemoryRuns, SKIP_FORCED_COMPACTION } from "../memory/runs.js";
import { ownerSessionKey } from "../owner.js";
import { loadPeople, renderParticipantLabels } from "../people.js";
import { resolveGroupPolicy } from "../permissions/group-policy.js";
import { GroupSandboxReload } from "../permissions/sandbox-reload.js";
import { OwnerRouter } from "../router.js";
import type { ShellCall } from "../runtime/session.js";
import { SessionStore } from "../sessions/index.js";
import { isDmSessionKey, isGroupSessionKey, isSpaceSessionKey, isTaskSessionKey, parseRawSessionKey, spaceIdFromSessionKey } from "../sessions/keys.js";
import { SpaceStore } from "../spaces/store.js";
import { spaceContextFor } from "../spaces/context.js";
import { PauseStore } from "../sessions/pause-store.js";
import { SummonStore } from "../sessions/summon-store.js";
import type { ChannelHealth } from "../startup-report.js";
import { formatTomoEvent, isMemoryCheckNote, markOwnerAudience, neutralizeTomoEventTags } from "../tomo-event.js";
import { usageDataDir } from "../usage/dir.js";
import { UsageLedger } from "../usage/ledger.js";
import { QuotaGateReader } from "../usage/limits-log.js";
import { ownerTimeZone } from "../usage/owner-zone.js";
import type { VoiceReplier } from "../voice/reply.js";
import { watchBus } from "../watch/bus.js";
import type { TaskBoard } from "../web/tasks.js";
import { buildIdentityPrompt, promptContextSnapshot, setMemoryGroupLabels } from "../workspace/index.js";
import { groupMemoryDir, seesAllMemory } from "../workspace/memory-index.js";
import { MIXED_AUDIENCE_KEY } from "./audience.js";
import { BackgroundTurns, type BackgroundTurnsDeps } from "./background-turns.js";
import { BlockedInboundLog } from "./blocked-inbound-log.js";
import { createCredentialBroker, createPermissionBroker } from "./broker-wiring.js";
import { createTakeoverService } from "./takeover-wiring.js";
import { ChatCommandHandler, type ChatCommandDeps } from "./commands.js";
import { ContextNudger } from "./context-nudger.js";
import { subagentTranscriptExists } from "./cross-session-guard.js";
import { DeferredGroupTurns, DeferredTurnStore, GroupWaitNotices, type GroupWaitNoticesDeps } from "./deferred-group-turns.js";
import { DeliveryPipeline } from "./delivery-pipeline.js";
import { DeliveryRouting, type DeliveryRoutingDeps } from "./delivery-routing.js";
import { Doorbell } from "./doorbell.js";
import { DurableInbox, LEGACY_INBOX_FILENAME } from "./durable-inbox.js";
import { ForceCompactor, type ForceCompactorDeps } from "./force-compactor.js";
import { GroupBudget } from "./group-budget.js";
import { GroupPolicyWeb } from "./group-policy-web.js";
import { InboundDispatcher, type InboundDispatcherDeps } from "./inbound-dispatcher.js";
import { InboundQueue, InboxCustody, SteeringGate, type InboundQueueDeps, type InboxCustodyDeps, type SteeringGateDeps } from "./inbound-queue.js";
import { InboxReplay } from "./inbound-replay.js";
import { InboundTranscript, type InboundTranscriptDeps } from "./inbound-transcript.js";
import { InboundTurns, type InboundTurnsDeps } from "./inbound-turns.js";
import { InterruptedAgentNotices } from "./interrupted-agent-notices.js";
import { LiveSessionManager } from "./live-session-manager.js";
import type { LiveSessionManagerDeps, PromptVariantNeed } from "./live-session-manager-deps.js";
import { AgentMaintenance } from "./maintenance.js";
import { McpAuthPrompts } from "./mcp-auth-prompts.js";
import { McpWebAdmin, type McpWebAdminDeps } from "./mcp-web-admin.js";
import { OpencodeHostService, opencodeContextNotice } from "./opencode-wiring.js";
import { OwnerAdoption } from "./owner-adoption.js";
import { OwnerErrorNotifier } from "./owner-error-notice.js";
import { OwnerNotices } from "./owner-notices.js";
import { PendingNotesNotice } from "./pending-notes-notice.js";
import { PendingNotesQueue } from "./pending-notes-queue.js";
import { ProactiveSendService, type ProactiveSendDeps } from "./proactive-send.js";
import { RestartCoordinator, type RestartCoordinatorDeps } from "./restart-coordinator.js";
import { RunningAgentsLedger } from "./running-agents-ledger.js";
import { SessionAccess, type SessionAccessDeps } from "./session-access.js";
import { groupMemoryView, promptIsOwners } from "./session-prompt.js";
import { SessionQueue } from "./session-queue.js";
import { createSessionRuntime, type SessionRuntimeDeps } from "./session-runtime.js";
import { sessionUsage } from "./session-usage.js";
import { RewindCoordinator, type RewindCoordinatorDeps } from "./settled-rewind.js";
import { openTaskLines } from "./subsessions/commands.js";
import { TaskOwnerRouting } from "./subsessions/owner-routing.js";
import { openedPullRequests } from "./subsessions/pull-request-refs.js";
import type { SubsessionService } from "./subsessions/service.js";
import { SubsessionWakes } from "./subsessions/wakes.js";
import { SubsessionWiring, type SubsessionWiringDeps } from "./subsessions/wiring.js";
import type { ReplyContext } from "./turn-request.js";
import { TurnRunner, type TurnRunnerDeps } from "./turn-runner.js";
import { TurnScope, type TurnScopeDeps } from "./turn-scope.js";

/** How long a group's turn waits for the owner's session when `inboxReplayMaxAgeMinutes` is 0 (which only turns off replay). */
const DEFAULT_DEFERRED_MAX_MINUTES = 360;

/**
 * What an Agent is built from, in build order: each field is made by its
 * initializer before the Agent's constructor runs. A part read inside a lambda
 * may be declared further down. One read directly in an initializer must be
 * declared above: the compiler checks a direct `this.x`, but not reads inside a
 * helper called from an initializer (`openRouter()`, `quarantineNotice`), which
 * must likewise read only parts declared above it.
 */
export class AgentParts {
  protected channels: Channel[] = [];
  protected channelHealthListener: ((channel: string, health: ChannelHealth) => void) | undefined;
  /** Made on the first ignored DM (it reads the file once). */
  protected ignoredDms: IgnoredDmRecorder | null = null;
  /** Owner-facing, rate-limited trace of inbound messages the admission gate refused. */
  protected readonly blockedInbound = new BlockedInboundLog(undefined, undefined,
    (channelName, chatId, at) => (this.ignoredDms ??= new IgnoredDmRecorder(ignoredDmsPath(config.tomoHome))).record(channelName, chatId, at));
  /**
   * Serializes work on a session key across all ingress paths, FIFO, so one
   * send() is in flight per key. With `steering`, LiveSession.steer() is the
   * one sanctioned concurrent path.
   */
  protected readonly sessionQueue = new SessionQueue();
  /** The web Tasks panel's board, read by /tasks (unset while the web UI is off). */
  protected taskSource: Pick<TaskBoard, "listFor"> | undefined;
  protected readonly modelOverrides = new Map<string, string>(Object.entries(config.sessionModelOverrides));
  /** The OpenCode runtime's host, with the owner's tool catalog. */
  protected readonly opencodeHost = new OpencodeHostService({
    catalog: () => {
      const owner = this.router.ownerSessionKey();
      return owner ? ownerToolCatalog(this.toolPorts, owner) : [];
    },
    onContextBroken: (broken) => {
      void this.ownerNotices.notifyOwner(opencodeContextNotice(broken)).catch((err) => log.warn({ err }, "Could not tell the owner about a broken OpenCode context record"));
    },
  });
  protected readonly sandboxReload = new GroupSandboxReload(CONFIG_PATH, config, (notice) => {
    const t = ownerT("permissions");
    this.ownerNotices.sendNotification(notice.kind === "refused"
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
  /**
   * Set when `stop()` begins. A deferred restart claimed after that would
   * spawn a helper that brings the daemon back up, so `tomo stop` right after a
   * restart request would seem to fail. Shutdown wins: the request is dropped,
   * with a log line.
   */
  protected stopping = false;
  /** End time of each session's last successful turn this process saw: the
   *  start of the range an owner notice suggests compacting. */
  protected readonly lastGoodTurnAt = new Map<string, number>();
  /** Owner DMs for errors kept out of a chat (rate-limited). */
  protected readonly ownerErrorNotifier = new OwnerErrorNotifier({
    send: (text, report) => this.ownerNotices.sendOwnerNotice(text, report.deliverTo),
    enabled: () => config.notifyOwnerOnSuppressedErrors !== false,
  });
  /** Where proactive messages to the owner go (config `proactiveDelivery`, agent/doorbell.ts). */
  protected readonly doorbell = new Doorbell({
    mode: () => config.proactiveDelivery,
    appReady: () => {
      const web = this.getChannel("web") as (Channel & { ownerConversationServing?(): boolean }) | undefined;
      return web?.ownerConversationServing?.() === true;
    },
    pingText: () => ownerT("notices")("doorbellPing"),
  });
  protected readonly maintenance = new AgentMaintenance();
  /** Speaks replies to voice messages (setVoiceReplier); unset: none. */
  protected voiceReplier: VoiceReplier | undefined;

  /** Group turns waiting until the owner's session can be reloaded without their private context. */
  protected readonly deferredTurns = new DeferredGroupTurns({
    readiness: (key) => this.liveSessionManager.sharedTurnReadiness(key),
    requeue: (key, turns, done) => this.inboundQueue.requeueDeferredTurns(key, turns, done),
    tellWaiting: (key, turns, never) => this.groupWaitNotices.tellWaiting(key, turns, never),
    giveUp: (key, turns) => this.groupWaitNotices.giveUpDeferredTurns(key, turns),
    maxWaitMs: () => (config.inboxReplayMaxAgeMinutes || DEFAULT_DEFERRED_MAX_MINUTES) * 60_000,
    store: new DeferredTurnStore(config.dbPath),
  });
  /** Mirror notes and the silent turns that wake a session for its tasks' notes. */
  protected readonly taskRouting = new TaskOwnerRouting({
    subsessions: () => this.subsessions,
    router: () => this.router,
    inbox: () => this.inboxCustody.inbox,
    dispatchInbound: (channel, message, resolution, inboxId) => this.inboundQueue.dispatchInbound(channel, message, resolution, inboxId),
  });
  protected readonly inboxReplay = new InboxReplay({
    inbox: () => this.inboxCustody.inbox,
    router: () => this.router,
    taskRouting: () => this.taskRouting,
    pendingNotesQueue: () => this.pendingNotesQueue,
    getChannel: (name) => this.getChannel(name),
    queuePendingNote: (key, note) => this.pendingNotesQueue.queueNote(key, note),
    dispatchInbound: (channel, message, resolution, inboxId, recorded) => this.inboundQueue.dispatchInbound(channel, message, resolution, inboxId, recorded),
    keepWaiting: (channel, message, resolution, inboxId, since) => this.inboundQueue.keepWaiting(channel, message, resolution, inboxId, since),
    groupMessagesGivenUp: (key, messages, channelName) =>
      this.groupWaitNotices.tellDeferredGivenUp(key, [...new Set(messages.map((m) => `${channelName}:${m.chatId}`))], messages.length, []),
    recordInboundItems: (pending, marker) => this.inboundTranscript.recordInboundItems(pending, marker),
    notifyOwner: (text) => this.ownerNotices.notifyOwner(text),
  });
  protected readonly interruptedNotices = new InterruptedAgentNotices({
    runningAgents: () => this.runningAgents,
    sessions: () => this.sessions,
    pendingNotesQueue: () => this.pendingNotesQueue,
    queuePendingNote: (key, note) => this.pendingNotesQueue.queueNote(key, note),
    enqueueForSession: (key, task) => this.sessionQueue.enqueue(key, task),
    processContinuity: (prompt, key, audiences, turnKind, usageSource) => this.backgroundTurns.processContinuity(prompt, key, audiences, turnKind, usageSource).then(() => {}),
    notifyOwner: (text) => this.ownerNotices.notifyOwner(text),
  });
  protected readonly wakes: SubsessionWakes = new SubsessionWakes({
    enqueue: (key, task) => this.sessionQueue.enqueue(key, task),
    subsessions: () => this.subsessions,
    isStopping: () => this.stopping,
    isOwnAudienceTurn: (key) => this.turnScope.isOwnAudienceTurn(key),
    listActiveEntries: () => this.sessions.listActiveEntries(),
    runRelayTurn: (prompt, key, turnKind) => this.backgroundTurns.processContinuity(prompt, key, undefined, turnKind, "task-relay").then(() => {}),
  });

  protected readonly sessions = openSessionStore();
  protected readonly turnScope = new TurnScope({
    subagentAudiencesPath: join(config.tomoHome, "data", "subagent-audiences.json"),
    ownerEquivalent: (groupKey) => resolveGroupPolicy(groupKey, config).own.ownerEquivalent,
    groupTitle: (groupKey) => this.sessions.getEntry(groupKey)?.chatTitle,
  } satisfies AllDeps<TurnScopeDeps>);
  protected readonly ownerAdoption = new OwnerAdoption(this.sessions, this.modelOverrides);
  protected readonly contextNudger = new ContextNudger(this.sessions,
    (message, sessionKey, options) => this.backgroundTurns.handleCronMessage(message, sessionKey, options));
  protected readonly restarts = new RestartCoordinator({
    isStopping: () => this.stopping,
    queuePendingErrorNote: (sessionKey, visibleError) => this.pendingNotesQueue.queueError(sessionKey, visibleError),
    onRestartClaimed: (sessionKey) => { if (isTaskSessionKey(sessionKey)) this.subsessions?.onRestartClaimed(sessionKey); },
    onRestartClaimFailed: (sessionKey) => { if (isTaskSessionKey(sessionKey)) this.subsessions?.onRestartClaimFailed(sessionKey); },
  } satisfies AllDeps<RestartCoordinatorDeps>);
  protected readonly mcpAuthPrompts = new McpAuthPrompts({
    resolvePrivateReplyTarget: (key) => this.deliveryRouting.resolvePrivateReplyTarget(key),
    findPrivateReplyTarget: () => this.deliveryRouting.findPrivateReplyTarget(),
    getChannel: (name) => this.getChannel(name),
  });
  protected readonly pendingNotesQueue = new PendingNotesQueue(this.sessions);
  /** Owner notices about a moved-aside pending notes file: sent once the channels are up. */
  protected readonly pendingNotesNotice = quarantineNotice(this.sessions, {
    notifyOwner: (text) => this.ownerNotices.notifyOwner(text),
    hasOwner: () => !!this.router.ownerSessionKey(),
    stopping: () => this.stopping,
    sessionsDir: () => config.sessionsDir,
  });
  /** The durable inbox, and the throttle on owner notices about its faults (agent/inbound-queue.ts). */
  protected readonly inboxCustody = new InboxCustody({
    inbox: openInbox(),
    notifyOwner: (text) => this.ownerNotices.notifyOwner(text),
  } satisfies AllDeps<InboxCustodyDeps>);
  /** Subagents/background commands running per session, mirrored to disk (see running-agents-ledger.ts). */
  protected readonly runningAgents = openRunningAgents(this.sessions);
  protected detachRunningAgents: (() => void) | undefined = this.runningAgents?.attach(watchBus);
  protected readonly delivery = new DeliveryPipeline({
    queuePendingErrorNote: (sessionKey, visibleError) => this.pendingNotesQueue.queueError(sessionKey, visibleError),
  });
  protected readonly turnRunner: TurnRunner = new TurnRunner({
    voiceReply: (target, response, options) => {
      const replier = this.voiceReplier;
      return replier ? replier(target, response, options) : Promise.resolve(null);
    },
    voiceReplyAlone: (target) => this.voiceReplier?.aloneIn?.(target) ?? false,
    drainPendingNotes: (sessionKey) => this.drainPendingNotes(sessionKey),
    restorePendingNotes: (sessionKey, drained) => this.pendingNotesQueue.restore(sessionKey, drained),
    settlePendingNotes: (sessionKey, drained) => this.pendingNotesQueue.settle(sessionKey, drained),
    restoreInterruptedPendingNotes: (sessionKey, drained) => this.pendingNotesQueue.restoreInterrupted(sessionKey, drained),
    // A live session keeps the MEMORY.md / roster it was built with; a small
    // change rides in ahead of the turn as a note. Not through the durable
    // queue: replayed after a restart it would describe a prompt the new
    // session does not have. A turn that did not complete rolls the
    // session's snapshot back instead.
    takePromptContextNote: (sessionKey) => this.liveSessionManager.promptNotes.take(sessionKey),
    settlePromptContextNote: (ticket, told) => {
      if (told) this.liveSessionManager.promptNotes.settle(ticket);
      else this.liveSessionManager.promptNotes.restore(ticket);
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
    // A durable pending note: a reply the owner never got must still be
    // known to the next turn if the daemon restarts first.
    queueDeliveryFailureNote: (sessionKey, note, ownerOnly) => {
      const event = formatTomoEvent("errors", neutralizeTomoEventTags(note), { name: "delivery" });
      this.pendingNotesQueue.queueNote(sessionKey, ownerOnly && isDmSessionKey(sessionKey) ? markOwnerAudience(event) : event);
    },
    runWithRetry: (req) => this.liveSessionManager.runWithRetry(req),
    mirrorMedia: (sessionKey, ref, path, opts) => mirrorMediaToWeb(this.getChannel("web"), sessionKey, ref, path, opts),
    appendAssistantTranscript: (sessionKey, content, channelName, correlation) =>
      this.deliveryRouting.appendAssistantRecord(sessionKey, content, channelName, correlation),
    queuePendingErrorNote: (sessionKey, visibleError) => this.pendingNotesQueue.queueError(sessionKey, visibleError),
    startTurnTyping: (channel, chatId, passiveListen) => this.deliveryRouting.startTurnTyping(channel, chatId, passiveListen),
    isPrivateMemoryBarred: (sessionKey) => this.sessionAccess.isPrivateMemoryBarred(sessionKey),
    isAttachmentBarred: (sessionKey, path) => this.sessionAccess.isAttachmentBarred(sessionKey, path),
    delivery: this.delivery,
    undeliveredReplyAtTurnEnd: (sessionKey) => this.liveSessionManager.takeUndeliveredReply(sessionKey),
    requestRestate: (sessionKey, target) => this.backgroundTurns.restateUndeliveredReply(sessionKey, target),
    reportSuppressedError: (sessionKey, target, detail) => this.ownerNotices.reportSuppressedError(sessionKey, target, detail),
    recordTurnOutcome: (sessionKey, ok) => { if (ok) this.lastGoodTurnAt.set(sessionKey, Date.now()); },
  } satisfies AllDeps<TurnRunnerDeps, "blockRetryDelayMs">);
  protected readonly router = this.openRouter();
  /** How inbound text is framed and written to the transcript (agent/inbound-transcript.ts). */
  protected readonly inboundTranscript = new InboundTranscript({
    sessions: this.sessions,
    router: this.router,
    inbox: () => this.inboxCustody.inbox,
  } satisfies AllDeps<InboundTranscriptDeps>);
  /** What the owner is told about group turns waiting on the owner's session (agent/deferred-group-turns.ts). */
  protected readonly groupWaitNotices = new GroupWaitNotices({
    transcript: this.inboundTranscript,
    inbox: () => this.inboxCustody.inbox,
    notifyOwner: (text) => this.ownerNotices.notifyOwner(text),
    queuePendingNote: (key, note) => this.pendingNotesQueue.queueNote(key, note),
  } satisfies AllDeps<GroupWaitNoticesDeps>);
  protected readonly ownerNotices: OwnerNotices = new OwnerNotices({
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
  protected readonly sessionAccess: SessionAccess = new SessionAccess({
    scope: this.turnScope,
    sandboxReload: this.sandboxReload,
    permissionBroker: () => this.permissionBroker,
    parentKeyOf: (taskKey) => this.subsessions?.parentKeyOf(taskKey),
    sessions: this.sessions,
    isAllowed: (channelName, chatId) => this.router.isAllowed(channelName, chatId),
    sendNotification: (text) => this.ownerNotices.sendNotification(text),
    notifyOwner: (text) => this.ownerNotices.notifyOwner(text),
  } satisfies AllDeps<SessionAccessDeps>);
  protected readonly deliveryRouting: DeliveryRouting = new DeliveryRouting({
    router: this.router,
    sessions: this.sessions,
    doorbell: this.doorbell,
    getChannel: (name) => this.getChannel(name),
    ownerPrivateChat: () => this.ownerNotices.ownerPrivateChat(),
    hasUserTurnInFlight: (key) => this.turnRunner.hasUserTurnInFlight(key),
    liveAudiences: (key) => this.turnScope.turnAudiences.liveAudiences(key),
  } satisfies AllDeps<DeliveryRoutingDeps>);
  // /pause state: raw group keys whose inbound messages are dropped at receipt.
  protected readonly pauses = new PauseStore(join(config.tomoHome, "data", "pauses.json"));
  /** The owner's spaces (src/spaces/): their titles and instructions. */
  readonly spaces = new SpaceStore(config.tomoHome);
  protected readonly usageLedger = new UsageLedger(usageDataDir(config.tomoHome));
  /** Groups' daily caps (`budget.dailyUsd`): their spend today, and what was said once over. */
  protected readonly groupBudget = new GroupBudget({
    usageDir: () => usageDataDir(config.tomoHome),
    timeZone: () => ownerTimeZone(config.owner, config.workspaceDir),
    groupOfTask: (key) => (isTaskSessionKey(key) ? this.subsessions?.parentKeyOf(key) : undefined),
  });
  /** The sub-session quota gate's reading, with a usage read of its own when the samples go stale. The refresh (a real usage read) is wired by the daemon's start (setQuotaRefresh), never in tests. */
  protected readonly quotaGate = new QuotaGateReader({ path: join(usageDataDir(config.tomoHome), "limits.ndjson") });
  /** The runtime selection policy model pickers, task admission and live sessions share (agent/session-runtime.ts). */
  protected readonly runtime = createSessionRuntime({
    sessions: this.sessions,
    router: this.router,
    host: this.opencodeHost,
    overrides: this.modelOverrides,
    subsessions: () => this.subsessions,
    subsessionContext: (key) => this.subsessionWiring.subsessionContext(key),
    spaceContext: (key) => spaceContextFor(this.spaces, config.workspaceDir, key),
    tools: (key) => buildTomoInternalTools(this.toolPorts, key),
    barred: (key) => this.sessionAccess.isPrivateMemoryBarred(key),
    handleCronMessage: (message, key, options) => this.backgroundTurns.handleCronMessage(message, key, options),
  } satisfies AllDeps<SessionRuntimeDeps>);
  protected readonly commands: ChatCommandHandler = new ChatCommandHandler({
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
    queuePendingNote: (key, note) => this.pendingNotesQueue.queueNote(key, note),
    getExternalMcpStatuses: (key) => this.mcpOAuthManager.getServerStatuses(config.mcpServers ?? {}, this.liveSessionManager.mcp.mountedExternalMcpServers(key)),
    readLiveMcpStatus: (key) => this.liveSessionManager.mcp.readMcpStatus(key),
    reconnectMcpServer: (key, serverName) => this.liveSessionManager.mcp.reconnectMcpServer(key, serverName),
    startExternalMcpLogin: (serverName) => this.mcpOAuthManager.startLogin(serverName, config.mcpServers ?? {}),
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
  protected readonly mcpOAuthManager = new McpOAuthManager({
    workspaceDir: config.workspaceDir,
    onServerAuthError: (serverName, err) => this.mcpAuthPrompts.handleMcpAuthFailure(serverName, err),
    onServerAuthReady: (serverName, server) => this.liveSessionManager.mcp.hotMountExternalMcpServer(serverName, server),
  });
  /** The web Study's MCP view and actions. */
  readonly mcpWeb = new McpWebAdmin({
    oauth: this.mcpOAuthManager,
    liveMcp: () => this.liveSessionManager.mcp,
    liveSessions: () => this.liveSessionManager,
    ownerSessionKey: () => this.router.ownerSessionKey(),
    requestRestart: (key, reason) => this.restarts.requestRestart(key, reason),
  } satisfies AllDeps<McpWebAdminDeps>);
  private readonly usage = sessionUsage(this.sessions, this.usageLedger);
  protected readonly liveSessionManager: LiveSessionManager = new LiveSessionManager({
    buildIdentityPrompt: () => buildIdentityPrompt({ subsessions: config.subsessions.enabled }),
    // As the prompt was built (session-prompt.ts): a full-access group's is the owner's.
    promptContextSnapshot: (key, { strict }) => promptContextSnapshot({ isGroup: isGroupSessionKey(key) && !promptIsOwners(key), strict, memoryView: groupMemoryView(key) }),
    promptVariant: (key) => this.promptVariantFor(key),
    ...this.runtime.live,
    ...this.usage.live,
    createInternalMcpServer: (key) => createTomoInternalMcpServer(this.toolPorts, key),
    ...(this.runningAgents && config.interruptedAgentsAutoResume
      ? { resumeGate: (key: string, taskId: string) => this.runningAgents?.gateResume(key, taskId) ?? null }
      : {}),
    // A sub-session gets no external MCP server (sdk-options.ts drops them
    // too): nothing is built for it, so no OAuth prompt is started for it.
    // Nor for one a group may not use.
    buildExternalMcpServers: async (key) => isTaskSessionKey(key) || isSpaceSessionKey(key) ? {} : this.mcpOAuthManager.buildServersWithAuth(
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
    buildGroupContext: (key) => this.groupContext(key),
    isOwnAudienceTurn: (key, agentId) => this.turnScope.isOwnAudienceTurn(key, agentId),
    // Checked again at injection: the batcher's check came before several awaits.
    refusesSteer: (key) => this.deliveryRouting.hasRoutedTurn(key),
    fullAccess: (key, agentId) => this.sessionAccess.fullAccessGroup(key, agentId) !== undefined,
    scopedCallerKey: (key, agentId) => this.turnScope.scopedCallerKey(key, agentId),
    soleSender: (key, callId) => this.turnScope.soleSender(key, callId),
    subagents: (key) => this.turnScope.subagentScope(key),
    // Is this agent id one of the session's resumable subagents from an
    // earlier process: its transcript is in the session's current SDK
    // conversation (cross-session-guard.ts)?
    subagentFromBefore: (key, agentId) => subagentTranscriptExists(config.sdkSessionsDir, this.sessions.getSdkSessionId(key), agentId),
    groupAccess: (key, groupKey, opts) => this.sessionAccess.barredGroupAccess(key, groupKey, opts),
    noteSandboxedCall: (key, text) => this.permissionBroker.noteCall(key, text),
    handleMcpElicitation: (key, request) => this.mcpAuthPrompts.handleMcpElicitation(key, request),
    createUnownedTurnRequest: (key) => this.backgroundTurns.createUnownedTurnRequest(key),
    handleToolResult: (key, toolName, content, isError, turn, call) => this.handleToolResult(key, toolName, content, isError, turn, call),
    // End-of-turn restart fallback (see RestartCoordinator).
    handleTurnComplete: (key) => { this.restarts.handleTurnComplete(key); },
    onCompacted: (key) => this.contextNudger.noteCompacted(key),
    maybeNudgeCompact: (key, ctx = this.liveSessionManager.lastResult(key)) => this.contextNudger.maybeNudgeCompact(key, ctx),
    onContextOverflow: (key, reading, reason) => this.forceCompactor.maybeStart(key, reading, reason),
    refreshExternalMcpToken: (serverName) => this.mcpOAuthManager
      .refreshServerToken(serverName, config.mcpServers ?? {})
      .catch((err) => {
        log.warn({ serverName, err }, "MCP token refresh after an auth error failed");
        return "failed" as const;
      }),
    notifyOwner: (text) => this.ownerNotices.notifyOwner(text),
    recordMcpServerStates: (servers) =>
      writeMcpConnectionStatus(mcpConnectionStatusPath(config.tomoHome), { pid: process.pid, updatedAt: Date.now(), servers }),
  } satisfies AllDeps<LiveSessionManagerDeps, "resumeGate">);
  /** The harness compacting a full session itself (lcm.forceCompactAtPct / "Prompt is too long"). */
  protected readonly forceCompactor = new ForceCompactor({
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
        onUsage: (u) => this.usage.recordSummary(key, u),
      }),
      signal,
    }),
    persistedWindow: (key) => this.sessions.getEntry(key)?.stats?.contextMax,
    queueNote: (key, note) => this.pendingNotesQueue.queueNote(key, note),
    notifyOwner: (text) => this.ownerNotices.notifyOwner(text),
    groupTitle: (key) => this.sessions.getEntry(key)?.chatTitle,
    reportInterrupted: (key, records) => this.interruptedNotices.reportForceInterrupted(key, records),
    memoryPassSkipped: (days) => {
      const runs = new MemoryRuns({ dbPath: config.dbPath });
      for (const day of days) runs.skipped("pass", day, SKIP_FORCED_COMPACTION);
    },
  } satisfies AllDeps<ForceCompactorDeps, "now">);
  /** send_message and its siblings (agent/proactive-send.ts). */
  protected readonly proactive = new ProactiveSendService({
    isPermissionPrompt: (channel, chatId, id) => this.permissionBroker.isPermissionPrompt(channel, chatId, id),
    getChannel: (name) => this.getChannel(name),
    isPrivateMemoryBarred: (sessionKey) => this.sessionAccess.isPrivateMemoryBarred(sessionKey),
    isAttachmentBarred: (sessionKey, path) => this.sessionAccess.isAttachmentBarred(sessionKey, path),
    getSummonedIdentity: (channelName, chatId) => this.router.getSummonedIdentity(channelName, chatId),
    dmReplyTarget: (sessionKey) => this.router.dmReplyTarget(sessionKey),
    sessionReplyTarget: (sessionKey) => this.router.sessionReplyTarget(sessionKey),
    appendAssistantTranscript: (sessionKey, content, channelName, correlation) => {
      this.sessions.append(sessionKey, { role: "assistant", ...correlation, content, channel: channelName, timestamp: Date.now() });
    },
    mirrorMedia: (sessionKey, ref, path) => mirrorMediaToWeb(this.getChannel("web"), sessionKey, ref, path),
    cancelPing: (channel, chatId) => this.doorbell.cancel(channel, chatId),
    isPing: (text) => this.doorbell.isPing(text),
    routeOwnerSend: (sessionKey, callerKey, target, named) =>
      !named && this.deliveryRouting.isProactiveToOwner(callerKey) ? this.deliveryRouting.routeProactive(sessionKey, target) : target,
    setChatTitle: (sessionKey, title) => this.sessions.setChatTitle(sessionKey, title),
    listActiveEntries: () => this.sessions.listActiveEntries(),
    queuePendingNote: (key, note) => this.pendingNotesQueue.queueNote(key, note),
    originAudience: (key) => this.turnScope.turnAudiences.originAudience(key),
    runDelegateTurn: (systemMsg, sessionKey, deliveryTarget, audiences) =>
      this.backgroundTurns.handleCronMessage(systemMsg, sessionKey, {
        usageSource: "delegate",
        ...(deliveryTarget ? { deliveryTarget } : {}),
        ...(audiences ? { audiences } : {}),
      }),
  } satisfies AllDeps<ProactiveSendDeps>);
  /** `/rewind`, off the session queue (agent/settled-rewind.ts). */
  protected readonly rewinds = new RewindCoordinator({
    getSdkSessionId: (key) => this.sessions.getSdkSessionId(key),
    replaceSdkSessionId: (key, expectedId, nextId) => this.sessions.replaceSdkSessionId(key, expectedId, nextId),
    suspendForRewind: (key) => this.liveSessionManager.suspendForRewind(key),
    isStopping: () => this.stopping,
    workspaceDir: () => config.workspaceDir,
    sdkSessionsDir: () => config.sdkSessionsDir,
  } satisfies AllDeps<RewindCoordinatorDeps>);
  protected readonly inboundTurns: InboundTurns = new InboundTurns({
    scope: this.turnScope,
    routing: this.deliveryRouting,
    turnRunner: this.turnRunner,
    router: this.router,
    sessions: this.sessions,
    deferredTurns: this.deferredTurns,
    groupBudget: this.groupBudget,
    sandboxReload: this.sandboxReload,
    isRestoring: () => this.commands.isRestoring,
    // `text`: the message's words as its transcript line has them (formatGroupText), for react_to_message's Target.
    recordLatestInboundMessage: (key, channel, message, text) => this.proactive.recordLatestInboundMessage(key, channel, message, text),
    deferInbound: (key, items, refused) => this.inboundQueue.deferInbound(key, items, refused),
    voiceReplier: () => this.voiceReplier,
    ownerNotices: this.ownerNotices,
    transcript: this.inboundTranscript,
  } satisfies AllDeps<InboundTurnsDeps>);
  protected readonly backgroundTurns: BackgroundTurns = new BackgroundTurns({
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
    enqueueForSession: (key, task) => this.sessionQueue.enqueue(key, task),
    // Active summon owner for a raw group-session key, without extending the
    // inactivity clock (cron/restart work is not fresh group traffic).
    summonedDmKeyForGroupSession: (key) => {
      if (!isGroupSessionKey(key)) return undefined;
      const parsed = parseRawSessionKey(key);
      if (!parsed) return undefined;
      const identity = this.router.getSummonedIdentity(parsed.channelName, parsed.chatId);
      return identity ? `dm:${identity}` : undefined;
    },
    firstChannel: () => this.channels[0],
    getChannel: (name) => this.getChannel(name),
    maybeNudgeCompact: (key) => this.contextNudger.maybeNudgeCompact(key, this.liveSessionManager.lastResult(key)),
    ownerNoticeTarget: (sessionKey, turnKind, groupKey) => this.ownerNotices.ownerNoticeTarget(sessionKey, turnKind, groupKey),
    reportSuppressedError: (sessionKey, target, detail) => this.ownerNotices.reportSuppressedError(sessionKey, target, detail),
    isStopping: () => this.stopping,
  } satisfies AllDeps<BackgroundTurnsDeps>);
  /** Null unless `credentialBroker.enabled`. Read by the internal MCP server. */
  readonly credentialBroker = createCredentialBroker({
    router: this.router, backgroundTurns: this.backgroundTurns, ownerNotices: this.ownerNotices, getChannel: (name) => this.getChannel(name),
  });
  /** `request_permission`: a sandboxed group asks the owner for a path. Read by the internal MCP server. */
  readonly permissionBroker = createPermissionBroker({
    router: this.router, backgroundTurns: this.backgroundTurns, ownerNotices: this.ownerNotices, getChannel: (name) => this.getChannel(name),
    sessionAccess: this.sessionAccess, sandboxReload: this.sandboxReload, turnScope: this.turnScope, sessions: this.sessions,
  });
  /** `browser_takeover`: the owner operates one ego tab from the web UI. Read by the internal MCP server and the web channel. */
  readonly browserTakeover = createTakeoverService({
    backgroundTurns: this.backgroundTurns, ownerNotices: this.ownerNotices, getChannel: (name) => this.getChannel(name),
  });
  /** Sub-sessions: the service, its backends and the web Tasks rail (agent/subsessions/wiring.ts). */
  protected readonly subsessionWiring: SubsessionWiring = new SubsessionWiring({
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
    enqueueForSession: (key, task) => this.sessionQueue.enqueue(key, task),
    resolveDeliveryTargetForSession: (sessionKey, source) => this.deliveryRouting.resolveDeliveryTargetForSession(sessionKey, source),
    notifyOwner: (text) => this.ownerNotices.notifyOwner(text),
    queuePendingNote: (key, note) => this.pendingNotesQueue.queueNote(key, note),
    runRelayTurn: (body, parentKey, turnKind, taskId) => this.backgroundTurns.processContinuity(body, parentKey, undefined, turnKind, "task-relay", taskId).then(() => {}),
    hasBackgroundWork: (key) => this.hasBackgroundWork(key),
    isStopping: () => this.stopping,
  } satisfies AllDeps<SubsessionWiringDeps>);
  /** Sub-sessions (long tasks in their own `task:` sessions); undefined while `subsessions.enabled` is off. */
  readonly subsessions: SubsessionService | undefined = this.subsessionWiring.service;
  /** Whether inbound may steer into a running turn (agent/inbound-queue.ts). */
  protected readonly steering = new SteeringGate({
    liveSessions: this.liveSessionManager,
    turnScope: this.turnScope,
    routing: this.deliveryRouting,
    deferredTurns: this.deferredTurns,
  } satisfies AllDeps<SteeringGateDeps>);
  /** Accepted inbound work until its turn starts: batcher, session queue, deferral, shutdown sweep (agent/inbound-queue.ts). */
  protected readonly inboundQueue: InboundQueue = new InboundQueue({
    sessionQueue: this.sessionQueue,
    router: this.router,
    pauses: this.pauses,
    custody: this.inboxCustody,
    transcript: this.inboundTranscript,
    deferredTurns: this.deferredTurns,
    turns: this.inboundTurns,
    backgroundTurns: this.backgroundTurns,
    taskRouting: this.taskRouting,
    steering: this.steering,
    routing: this.deliveryRouting,
  } satisfies AllDeps<InboundQueueDeps>);
  /** The front door: admission and the gates, the durable inbox, then the queue (agent/inbound-dispatcher.ts). */
  protected readonly inboundDispatcher: InboundDispatcher = new InboundDispatcher({
    router: this.router,
    pauses: this.pauses,
    blockedInbound: this.blockedInbound,
    credentialBroker: this.credentialBroker,
    permissionBroker: this.permissionBroker,
    mcpOAuthManager: this.mcpOAuthManager,
    taskRouting: this.taskRouting,
    custody: this.inboxCustody,
    queue: this.inboundQueue,
    hasSubsessions: () => this.subsessions !== undefined,
    isStopping: () => this.stopping,
    isRestoring: () => this.commands.isRestoring,
  } satisfies AllDeps<InboundDispatcherDeps>);
  /** What Tomo's own tools are built from (mcp/internal-server.ts). */
  readonly toolPorts: TomoToolPorts = {
    access: this.sessionAccess, turns: this.turnScope, send: this.proactive, sessions: this.sessions, compact: this.liveSessionManager,
    subsessions: this.subsessions, permissionBroker: this.permissionBroker, credentialBroker: this.credentialBroker,
    takeover: config.web?.enabled ? this.browserTakeover : undefined,
    // The owner's own private turn on their DM, by promptVariantFor's reading, on a live session known to have the full prompt.
    ownerFullPromptTurn: (key) => !!config.owner && key === ownerSessionKey(config.owner) && !this.promptVariantFor(key).shared && this.liveSessionManager.hasSharedPrompt(key) === false,
    memoryOriginFor: (key) => this.turnScope.memoryOriginFor(key, this.hasBackgroundWork(key)),
  } satisfies AllDeps<TomoToolPorts>;

  protected getChannel(name: string): Channel | undefined {
    return this.channels.find((ch) => ch.name === name);
  }

  /** Does the key's live session have background work a compact reload would cut? */
  hasBackgroundWork(sessionKey: string): boolean {
    const state = this.liveSessionManager.backgroundState(sessionKey);
    return state.activeBackgroundTasks > 0 || state.awaitingTaskReport;
  }

  /**
   * The prompt variant the turn being dispatched on `key` needs
   * (LiveSessionManagerDeps.promptVariant); only the owner's dm: session has
   * two. A turn not the owner's alone (`isOwnAudienceTurn`, fail closed) needs
   * the shared one; the owner's own turn wants shared while a group is summoned
   * (so it is ready) and full otherwise. Asking runs the summon's lazy expiry.
   */
  protected promptVariantFor(key: string): PromptVariantNeed {
    if (!isDmSessionKey(key)) return { shared: false, required: false };
    if (!this.turnScope.isOwnAudienceTurn(key)) return { shared: true, required: true };
    return { shared: this.router.hasActiveSummonInto(key), required: false };
  }

  /** Restart handshake on a Bash result (see RestartCoordinator). */
  protected handleToolResult(sessionKey: string, toolName: string, content: unknown, isError: boolean, turn?: ReplyContext, call?: ShellCall): void {
    this.restarts.handleToolResult(sessionKey, toolName, content, isError, turn);
    if (!isTaskSessionKey(sessionKey)) return;
    this.subsessions?.noteToolUse(sessionKey);
    const opened = call ? openedPullRequests(call.command, content) : [];
    if (!call || opened.length === 0) return;
    this.subsessions?.noteOpenedPullRequests(sessionKey, opened, call.startedAt);
    this.subsessionWiring.pullRequestsNoted();
  }

  /** Drain notes queued for this session and return them as a prefix. */
  protected drainPendingNotes(sessionKey: string): string {
    return this.pendingNotesQueue.drain(sessionKey, {
      holdOwnerAudience: !this.turnScope.isOwnAudienceTurn(sessionKey),
      holdFullPrompt: !this.turnRunsOnFullPrompt(sessionKey),
      // With `memory.verify.act` off, its urgent note is dropped, not
      // delivered, and its findings are un-noted in the same write, so turning
      // act back on queues a new note at the next tick.
      ...(config.memory?.verify?.act === true ? {} : { drop: isMemoryCheckNote, onDrop: () => { clearUrgentMemoryChecksNotified(sharedTomoDb(config.dbPath)); } }),
    });
  }

  /**
   * Will the turn about to run get the owner's full prompt? Asked when notes
   * are drained: the owner's own turn, no group summoned, on a live session
   * already full (one on shared counts as shared: a note waits a turn) or no
   * live session. Never for groups or tasks.
   */
  private turnRunsOnFullPrompt(sessionKey: string): boolean {
    if (!isDmSessionKey(sessionKey)) return false;
    if (this.promptVariantFor(sessionKey).shared) return false;
    return this.liveSessionManager.hasSharedPrompt(sessionKey) !== true;
  }

  /** The router, with the summons the last run left and the summon hooks it calls back. */
  private openRouter(): OwnerRouter {
    const summons = new SummonStore(join(config.tomoHome, "data", "summons.json"), config.summonExpiryMinutes * 60_000);
    // A summon from before this start: the owner's session may hold agents of its group (of an unknown one, when the file is unreadable).
    if (config.owner) this.turnScope.noteInitialSummons(ownerSessionKey(config.owner), summons.isUnreadable() ? [MIXED_AUDIENCE_KEY] : summons.keys());
    const router = new OwnerRouter(config.owner, this.sessions, config.channelAllowlists, summons,
      (from, to) => this.ownerAdoption.adoptLegacySession(from, to));
    // A group whose policy limits the memory it sees is not summoned (commands.ts /summon), also when that came later.
    router.spaceExists = (key) => {
      const id = spaceIdFromSessionKey(key);
      try { return id !== undefined && this.spaces.get(id) !== undefined; } catch { return false; }
    };
    router.summonAllowed = (groupKey) => { this.sandboxReload.refresh(); return seesAllMemory(resolveGroupPolicy(groupKey, config).barred.memory); };
    // A summon lapsed from inactivity (lazy-detected by the router). The dm
    // session is always told, so its "summoned" context is cleared; the group
    // hears of it only when the lapse was caught while routing a real group
    // message (`notifyGroup`), not on a read from `/summon`, `/status` or
    // `/dismiss`.
    router.onSummonExpired = (channelName, chatId, identity, notifyGroup) => {
      const rawKey = `${channelName}:${chatId}`;
      const groupLabel = this.sessions.getEntry(rawKey)?.chatTitle ?? rawKey;
      this.pendingNotesQueue.queueNote(`dm:${identity}`, formatTomoEvent("summon-expired",
        `Your summon into the group "${neutralizeTomoEventTags(groupLabel)}" expired after inactivity — its messages no longer reach this session; the group's own Tomo session has taken back over.`,
        { name: rawKey }));
      if (!notifyGroup) return;
      const channel = this.getChannel(channelName);
      if (!channel) return;
      channel.send({ chatId, text: ownerT("notices")("group.summonExpired") })
        .catch((err) => log.warn({ err, channel: channelName, chatId }, "Could not post summon expiry notice"));
    };
    return router;
  }

  /** Group metadata for the system prompt; undefined for a non-group session. */
  private groupContext(sessionKey: string): { chatTitle?: string; participants?: string[]; isPassive: boolean } | undefined {
    if (!isGroupSessionKey(sessionKey)) return undefined;
    const parsed = parseRawSessionKey(sessionKey);
    const entry = this.sessions.getEntry(sessionKey);
    const participants = parsed && entry?.participants && entry.participants.length > 0
      ? renderParticipantLabels({ channelName: parsed.channelName, participants: entry.participants, participantIds: entry.participantIds, people: loadPeople({ includePrivate: false }) })
      : undefined;
    return {
      ...(entry?.chatTitle ? { chatTitle: entry.chatTitle } : {}),
      ...(participants && participants.length > 0 ? { participants } : {}),
      isPassive: parsed ? this.deliveryRouting.isPassiveListenGroup(parsed.channelName, parsed.chatId) : false,
    };
  }
}

/** The session store; the owner's memory files list names each group's folder by its chat title from it. */
function openSessionStore(): SessionStore {
  const sessions = new SessionStore(config.sessionsDir, config.historyLimit, config.sdkSessionsDir, { dbPath: config.dbPath, dbMaintenance: true });
  setMemoryGroupLabels((dir) => {
    for (const entry of sessions.listAllSessions()) {
      if (entry.chatTitle && isGroupSessionKey(entry.channelKey) && groupMemoryDir(entry.channelKey) === dir) return entry.chatTitle;
    }
    return undefined;
  });
  return sessions;
}

/** The notice about a moved-aside pending notes file, told whenever the store moves one aside. */
function quarantineNotice(sessions: SessionStore, host: Pick<ConstructorParameters<typeof PendingNotesNotice>[0], "notifyOwner" | "hasOwner" | "stopping" | "sessionsDir">): PendingNotesNotice {
  const notice = new PendingNotesNotice({
    quarantined: () => sessions.quarantinedPendingNotes(),
    clear: (asides) => sessions.clearQuarantinedPendingNotes(asides),
    ...host,
  });
  sessions.onPendingNotesQuarantined = () => notice.tell();
  return notice;
}

function openInbox(): DurableInbox | undefined {
  if (!config.inbox) return undefined;
  try {
    return new DurableInbox({ dbPath: config.dbPath, legacyPath: join(config.tomoHome, "data", LEGACY_INBOX_FILENAME) });
  } catch (err) {
    log.error({ err }, "Durable inbox unavailable; inbound messages are held in memory only");
    return undefined;
  }
}

/** With `config.interruptedAgents` off its file is discarded. */
function openRunningAgents(sessions: SessionStore): RunningAgentsLedger | undefined {
  const path = join(config.tomoHome, "data", "running-agents.json");
  if (!config.interruptedAgents) {
    RunningAgentsLedger.discard(path, (obj, msg) => log.warn(obj, msg));
    return undefined;
  }
  try {
    return new RunningAgentsLedger({
      path,
      resolveTranscriptPath: (sessionKey, taskId) => {
        const sdkSessionId = sessions.getSdkSessionId(sessionKey);
        return sdkSessionId ? join(config.sdkSessionsDir, sdkSessionId, "subagents", `agent-${taskId}.jsonl`) : undefined;
      },
      warn: (obj, msg) => log.warn(obj, msg),
      autoResume: config.interruptedAgentsAutoResume,
    });
  } catch (err) {
    log.warn({ err }, "Running-agents ledger unavailable; interrupted subagents will not be reported after a restart");
    return undefined;
  }
}

/** An attachment delivered on another channel, filed for the web view (Channel.mirrorMedia); best effort. */
function mirrorMediaToWeb(web: Channel | undefined, sessionKey: string, ref: string, path: string, opts?: { harnessMade?: boolean }): void {
  try { web?.mirrorMedia?.(sessionKey, ref, path, opts); } catch (err) { log.debug({ err }, "Attachment not mirrored to the web view"); }
}

/** config.json's `mcpServers`, or those of them named in `names`. */
function mcpServersNamed(names: readonly string[] | undefined): typeof config.mcpServers {
  const all = config.mcpServers ?? {};
  return names ? Object.fromEntries(Object.entries(all).filter(([name]) => names.includes(name))) : all;
}
