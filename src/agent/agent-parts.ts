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
import { noteDailyRollupWithoutPass, passSkippedByForcedCompaction } from "../memory/missed-pass.js";
import { ownerSessionKey } from "../owner.js";
import { OwnerActionLog } from "../owner-actions/log.js";
import { groupPolicyChanged } from "../owner-actions/recorders.js";
import type { PermissionBroker } from "../permissions/broker.js";
import { resolveGroupPolicy } from "../permissions/group-policy.js";
import { GroupSandboxReload } from "../permissions/sandbox-reload.js";
import { PushService } from "../push/service.js";
import { KeychainBackend } from "../credentials/store.js";
import type { ShellCall } from "../runtime/session.js";
import { webSessionId } from "../web/owner.js";
import { dmSessionKeyForIdentity, isDmSessionKey, isGroupSessionKey, isSpaceSessionKey, isTaskSessionKey, parseRawSessionKey, rawSessionKey, spaceSessionKey } from "../sessions/keys.js";
import { readHistoryPage } from "../sessions/history-reader.js";
import { ProjectMessages, type ProjectMessagesDeps } from "./project-messages.js";
import { TurnOrigins } from "./turn-origins.js";
import { SpaceStore } from "../spaces/store.js";
import { spaceContextFor } from "../spaces/context.js";
import { isProjectSessionKey } from "../spaces/project.js";
import { PauseStore } from "../sessions/pause-store.js";
import { formatTomoEvent, isMemoryCheckNote, markOwnerAudience, neutralizeTomoEventTags } from "../tomo-event.js";
import { usageDataDir } from "../usage/dir.js";
import { UsageLedger } from "../usage/ledger.js";
import { QuotaGateReader } from "../usage/limits-log.js";
import { ownerTimeZone } from "../usage/owner-zone.js";
import type { VoiceReplier } from "../voice/reply.js";
import { watchBus } from "../watch/bus.js";
import type { TaskBoard } from "../web/tasks.js";
import { buildIdentityPrompt, promptContextSnapshot } from "../workspace/index.js";
import { seesAllMemory } from "../workspace/memory-index.js";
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
import { SpaceFeed, type SpaceFeedDeps } from "./space-feed.js";
import { compactorAsks, ForceCompactor, type ForceCompactorDeps } from "./force-compactor.js";
import { ContextBlock, type ContextBlockDeps } from "./context-block.js";
import { pendingTriggerIsCompact } from "../lcm/compact.js";
import { GroupBudget } from "./group-budget.js";
import { GroupPolicyWeb } from "./group-policy-web.js";
import { StrictDeliveryNudge, type StrictDeliveryNudgeDeps } from "./strict-delivery.js";
import { InboundDispatcher, type InboundDispatcherDeps } from "./inbound-dispatcher.js";
import { InboundQueue, InboxCustody, SteeringGate, type InboundQueueDeps, type InboxCustodyDeps, type SteeringGateDeps } from "./inbound-queue.js";
import { InboxReplay, type InboxReplayDeps } from "./inbound-replay.js";
import { InboundTranscript, type InboundTranscriptDeps } from "./inbound-transcript.js";
import { InboundTurns, type InboundTurnsDeps } from "./inbound-turns.js";
import { InterruptedAgentNotices } from "./interrupted-agent-notices.js";
import { InterruptedWakes, type InterruptedWakesDeps } from "./interrupted-wakes.js";
import { UsageLimitWakeStore, UsageLimitWakes, type UsageLimitWakesDeps } from "./usage-limit-wakes.js";
import { LiveSessionManager } from "./live-session-manager.js";
import type { LiveSessionManagerDeps, PromptVariantNeed } from "./live-session-manager-deps.js";
import { AgentMaintenance } from "./maintenance.js";
import { McpAuthPrompts } from "./mcp-auth-prompts.js";
import { McpWebAdmin, type McpWebAdminDeps } from "./mcp-web-admin.js";
import { OpencodeHostService, opencodeContextNotice } from "./opencode-wiring.js";
import { OwnerAdoption } from "./owner-adoption.js";
import { OwnerNotices } from "./owner-notices.js";
import { claudeNotesContext } from "./context-view.js";
import { groupPromptContext, type GroupPromptContextDeps } from "./group-prompt-context.js";
import { PendingNotesQueue } from "./pending-notes-queue.js";
import { ProactiveSendService, type ProactiveSendDeps } from "./proactive-send.js";
import { RestartCoordinator, type RestartCoordinatorDeps } from "./restart-coordinator.js";
import { PushBell } from "./push-bell.js";
import { SessionAccess, type SessionAccessDeps } from "./session-access.js";
import { groupMemoryView, promptIsOwners } from "./session-prompt.js";
import { SessionQueue } from "./session-queue.js";
import { createSessionRuntime, type SessionRuntimeDeps } from "./session-runtime.js";
import { sessionUsage } from "./session-usage.js";
import { RewindCoordinator, type RewindCoordinatorDeps } from "./settled-rewind.js";
import { openTaskLines } from "./subsessions/commands.js";
import { TaskOwnerRouting, type TaskOwnerRoutingDeps } from "./subsessions/owner-routing.js";
import { openedPullRequests } from "./subsessions/pull-request-refs.js";
import type { SubsessionService } from "./subsessions/service.js";
import { SubsessionWakes } from "./subsessions/wakes.js";
import { SubsessionWiring, type SubsessionWiringDeps } from "./subsessions/wiring.js";
import type { ReplyContext } from "./turn-request.js";
import { turnRan } from "./turn-outcome.js";
import { TurnRunner, type TurnRunnerDeps } from "./turn-runner.js";
import { TurnScope, type TurnScopeDeps } from "./turn-scope.js";
import { ToolImages, toolImagesDir } from "../web/tool-images.js";
import { outgoingMediaStoreMoving } from "../web/outgoing-media.js";
import { webAttachmentRefused } from "./private-memory-guard.js";
import { fileAttachment } from "./subsessions/attachments.js";
import { openInbox, openRouter, openRunningAgents, openSessionStore, quarantineNotice } from "./store-wiring.js";

/** How long a group's turn waits for the owner's session when `inboxReplayMaxAgeMinutes` is 0 (which only turns off replay). */
const DEFAULT_DEFERRED_MAX_MINUTES = 360;

/** What the Agent owns and changes after it is built; parts read it when called. */
export interface AgentState {
  channels: Channel[];
  /**
   * Set when `stop()` begins. A deferred restart claimed after that would
   * spawn a helper that brings the daemon back up, so `tomo stop` right after a
   * restart request would seem to fail. Shutdown wins: the request is dropped,
   * with a log line.
   */
  stopping: boolean;
  /** Speaks replies to voice messages (setVoiceReplier); unset: none. */
  voiceReplier: VoiceReplier | undefined;
  /** The web Tasks panel's board, read by /tasks (unset while the web UI is off). */
  taskSource: Pick<TaskBoard, "listFor"> | undefined;
}

/** A later part an earlier one must reach (a true cycle): set once, right after the part it names is built. */
class Port<T> {
  private value: T | undefined;
  constructor(readonly name: string) {}
  set(value: T): void {
    if (this.value !== undefined) throw new Error(`${this.name} set twice`);
    this.value = value;
  }
  /** For a reader that runs only once the agent is built. */
  get(): T {
    if (this.value === undefined) throw new Error(`${this.name} used before the agent finished building`);
    return this.value;
  }
  isSet(): boolean {
    return this.value !== undefined;
  }
}

/** Every part, in build order (agent/AGENTS.md). */
export type AgentParts = ReturnType<typeof buildAgentParts>;

/**
 * What an Agent is built from: every part is a const, in build order, that
 * reaches only those above it, closures included (lint: `no-use-before-define`
 * on this file). A later part is reached only through a named port. The
 * constructors with side effects keep their order: the session store, the
 * inbox, the running-agents ledger, the summon store, the credential and
 * permission brokers, the sub-session wiring; the pending notes quarantine
 * hook is installed after the summon store, before any pending note is read.
 */
export function buildAgentParts(state: AgentState) {
  const ports = makePorts();
  const getChannel = (name: string): Channel | undefined => state.channels.find((ch) => ch.name === name);
  /** The sub-session service; undefined until its wiring is built, and while `subsessions.enabled` is off. */
  const subsessionsNow = (): SubsessionService | undefined => (ports.subsessions.isSet() ? ports.subsessions.get().service : undefined);

  // Stores: config and each other only.
  /**
   * Serializes work on a session key across all ingress paths, FIFO, so one
   * send() is in flight per key. With `steering`, LiveSession.steer() is the
   * one sanctioned concurrent path.
   */
  const sessionQueue = new SessionQueue();
  const modelOverrides = new Map<string, string>(Object.entries(config.sessionModelOverrides));
  /** End time of each session's last successful turn this process saw: the
   *  start of the range an owner notice suggests compacting. */
  const lastGoodTurnAt = new Map<string, number>();
  /** Made on the first ignored DM (it reads the file once). */
  let ignoredDms: IgnoredDmRecorder | null = null;
  /** Owner-facing, rate-limited trace of inbound messages the admission gate refused. */
  const blockedInbound = new BlockedInboundLog(undefined, undefined,
    (channelName, chatId, at) => (ignoredDms ??= new IgnoredDmRecorder(ignoredDmsPath(config.tomoHome))).record(channelName, chatId, at));
  const sessions = openSessionStore();
  const turnScope = new TurnScope({
    subagentAudiencesPath: join(config.tomoHome, "data", "subagent-audiences.json"),
    ownerEquivalent: (groupKey) => resolveGroupPolicy(groupKey, config).own.ownerEquivalent,
    groupTitle: (groupKey) => sessions.getEntry(groupKey)?.chatTitle,
  } satisfies AllDeps<TurnScopeDeps>);
  const ownerAdoption = new OwnerAdoption(sessions, modelOverrides);
  const pendingNotesQueue = new PendingNotesQueue(sessions, claudeNotesContext(sessions, config.sdkSessionsDir));
  /** What the owner did by hand in the app (src/owner-actions/). */
  const ownerActions = new OwnerActionLog(config.dbPath);
  const delivery = new DeliveryPipeline({
    queuePendingErrorNote: (sessionKey, visibleError) => pendingNotesQueue.queueError(sessionKey, visibleError),
    noteReplyShown: (sessionKey, at) => sessions.noteReply(sessionKey, at),
  });
  /** The owner's spaces (src/spaces/): their titles and instructions. */
  const spaces = new SpaceStore(config.tomoHome);
  const usageLedger = new UsageLedger(usageDataDir(config.tomoHome));
  const usage = sessionUsage(sessions, usageLedger);
  /** The sub-session quota gate's reading, with a usage read of its own when the samples go stale. The refresh (a real usage read) is wired by the daemon's start (setQuotaRefresh), never in tests. */
  const quotaGate = new QuotaGateReader({ path: join(usageDataDir(config.tomoHome), "limits.ndjson") });
  /** Notifications to Tomo for iOS (src/push/); nothing without `push.relay`. */
  const push = new PushService({
    relay: config.push?.relay ?? null,
    keys: new KeychainBackend(),
    devicesPath: join(config.tomoHome, "data", "push-devices.json"),
  });
  const pushBell = new PushBell({
    service: push,
    lastSource: () => (config.owner ? sessions.getLastSource(ownerSessionKey(config.owner)) : undefined),
  });
  /** Where proactive messages to the owner go (config `proactiveDelivery`, agent/doorbell.ts). */
  const doorbell = new Doorbell({
    mode: () => config.proactiveDelivery,
    appReady: () => {
      const web = getChannel("web") as (Channel & { ownerConversationServing?(): boolean }) | undefined;
      return web?.ownerConversationServing?.() === true;
    },
    pingText: () => ownerT("notices")("doorbellPing"),
    push: pushBell, ownerKey: () => (config.owner ? ownerSessionKey(config.owner) : undefined),
  });
  /** What Tomo says in a space unasked (agent/space-feed.ts). */
  const spaceFeed = new SpaceFeed({ sessions, doorbell, pushBell } satisfies AllDeps<SpaceFeedDeps>);
  const maintenance = new AgentMaintenance();
  /** The durable inbox (agent/durable-inbox.ts); `inboxCustody` below holds it. */
  const inbox = openInbox();
  /** Subagents/background commands running per session, mirrored to disk (see running-agents-ledger.ts). */
  const runningAgents = openRunningAgents(sessions);
  const detachRunningAgents: (() => void) | undefined = runningAgents?.attach(watchBus);
  /** Flush the ignored-DM record, if one was made. */
  const flushIgnoredDms = (): void => { ignoredDms?.flushPending(); };

  // People, owner notices, group policy.
  const router = openRouter({
    sessions, turnScope, ownerAdoption, spaces, pendingNotesQueue, getChannel,
    // A group whose policy limits the memory it sees is not summoned (commands.ts /summon), also when that came later.
    summonAllowed: (groupKey) => {
      ports.sandboxReload.get().refresh();
      return seesAllMemory(resolveGroupPolicy(groupKey, config).barred.memory);
    },
  });
  const ownerNotices = new OwnerNotices({
    sessions, spaces,
    router,
    getChannel,
    isStopping: () => state.stopping,
    lastGoodTurnAt,
    routeNotice: (target) => doorbell.route(target, true),
    recordNotice: (text, channelName) => {
      const key = router.ownerSessionKey();
      if (!key) throw new Error("no owner session to record the notice in");
      sessions.append(key, { role: "assistant", content: `[proactive] ${text}`, channel: channelName, timestamp: Date.now() });
    },
    noticeHandedOver: (outlet) => doorbell.recorded(outlet),
    postToSpace: (spaceKey, text) => spaceFeed.post(spaceKey, text),
  });
  const sandboxReload = new GroupSandboxReload(CONFIG_PATH, config, (notice) => {
    const t = ownerT("permissions");
    ownerNotices.sendNotification(notice.kind === "refused"
      ? t("policyRefused", { problems: notice.problems.slice(0, 5).join("\n") })
      : t("policyNeedsRestart", { groups: notice.groups.map((key) => sessions.getEntry(key)?.chatTitle || key).join(", ") }))
      .catch((err) => log.warn({ err }, "Could not tell the owner about groupPolicies"));
  });
  ports.sandboxReload.set(sandboxReload);
  // /pause state: raw group keys whose inbound messages are dropped at receipt.
  const pauses = new PauseStore(join(config.tomoHome, "data", "pauses.json"));
  /** Owner notices about a moved-aside pending notes file: sent once the channels are up. */
  const pendingNotesNotice = quarantineNotice(sessions, {
    notifyOwner: (text) => ownerNotices.notifyOwner(text),
    hasOwner: () => !!router.ownerSessionKey(),
    stopping: () => state.stopping,
    sessionsDir: () => config.sessionsDir,
  });
  /** The durable inbox, and the throttle on owner notices about its faults (agent/inbound-queue.ts). */
  const inboxCustody = new InboxCustody({
    inbox,
    notifyOwner: (text) => ownerNotices.notifyOwner(text),
  } satisfies AllDeps<InboxCustodyDeps>);
  /** How inbound text is framed and written to the transcript (agent/inbound-transcript.ts). */
  const inboundTranscript = new InboundTranscript({
    sessions,
    router,
    inbox: () => inboxCustody.inbox,
  } satisfies AllDeps<InboundTranscriptDeps>);
  /** What the owner is told about group turns waiting on the owner's session (agent/deferred-group-turns.ts). */
  const groupWaitNotices = new GroupWaitNotices({
    transcript: inboundTranscript,
    inbox: () => inboxCustody.inbox,
    notifyOwner: (text) => ownerNotices.notifyOwner(text),
    queuePendingNote: (key, note) => pendingNotesQueue.queueNote(key, note),
  } satisfies AllDeps<GroupWaitNoticesDeps>);
  const sessionAccess: SessionAccess = new SessionAccess({
    scope: turnScope,
    sandboxReload,
    permissionBroker: () => ports.permissionBroker.get(),
    parentKeyOf: (taskKey) => subsessionsNow()?.parentKeyOf(taskKey),
    sessions,
    isAllowed: (channelName, chatId) => router.isAllowed(channelName, chatId),
    sendNotification: (text) => ownerNotices.sendNotification(text),
    notifyOwner: (text) => ownerNotices.notifyOwner(text),
  } satisfies AllDeps<SessionAccessDeps>);
  /** Groups' daily caps (`budget.dailyUsd`): their spend today, and what was said once over. */
  const groupBudget = new GroupBudget({
    usageDir: () => usageDataDir(config.tomoHome),
    timeZone: () => ownerTimeZone(config.owner, config.workspaceDir),
    groupOfTask: (key) => (isTaskSessionKey(key) ? subsessionsNow()?.parentKeyOf(key) : undefined),
  });
  const restarts = new RestartCoordinator({
    isStopping: () => state.stopping,
    queuePendingErrorNote: (sessionKey, visibleError) => pendingNotesQueue.queueError(sessionKey, visibleError),
    onRestartClaimed: (sessionKey) => { if (isTaskSessionKey(sessionKey)) subsessionsNow()?.onRestartClaimed(sessionKey); },
    onRestartClaimFailed: (sessionKey) => { if (isTaskSessionKey(sessionKey)) subsessionsNow()?.onRestartClaimFailed(sessionKey); },
  } satisfies AllDeps<RestartCoordinatorDeps>);
  const deliveryRouting: DeliveryRouting = new DeliveryRouting({
    router,
    sessions,
    doorbell, spaces, spaceFeed,
    getChannel,
    ownerPrivateChat: () => ownerNotices.ownerPrivateChat(),
    hasUserTurnInFlight: (key, answeredOn) => ports.turnRunner.get().hasUserTurnInFlight(key, answeredOn),
    pushFollowsOwner: () => pushBell.followsOwner(),
    liveAudiences: (key) => turnScope.turnAudiences.liveAudiences(key),
  } satisfies AllDeps<DeliveryRoutingDeps>);
  const mcpAuthPrompts = new McpAuthPrompts({
    resolvePrivateReplyTarget: (key) => deliveryRouting.resolvePrivateReplyTarget(key),
    findPrivateReplyTarget: () => deliveryRouting.findPrivateReplyTarget(),
    getChannel,
  });
  const mcpOAuthManager = new McpOAuthManager({
    workspaceDir: config.workspaceDir,
    onServerAuthError: (serverName, err) => mcpAuthPrompts.handleMcpAuthFailure(serverName, err),
    onServerAuthReady: (serverName, server) => ports.liveSessions.get().mcp.hotMountExternalMcpServer(serverName, server),
  });
  /**
   * The prompt variant the turn being dispatched on `key` needs
   * (LiveSessionManagerDeps.promptVariant); only the owner's dm: session has
   * two. A turn not the owner's alone (`isOwnAudienceTurn`, fail closed) needs
   * the shared one; the owner's own turn wants shared while a group is summoned
   * (so it is ready) and full otherwise. Asking runs the summon's lazy expiry.
   */
  const promptVariantFor = (key: string): PromptVariantNeed => {
    if (!isDmSessionKey(key)) return { shared: false, required: false };
    if (!turnScope.isOwnAudienceTurn(key)) return { shared: true, required: true };
    return { shared: router.hasActiveSummonInto(key), required: false };
  };

  // The engine: runtimes and live sessions.
  /** The OpenCode runtime's host, with the owner's tool catalog. */
  const opencodeHost = new OpencodeHostService({
    catalog: () => {
      const owner = router.ownerSessionKey();
      return owner ? ownerToolCatalog(ports.tools.get(), owner) : [];
    },
    onContextBroken: (broken) => {
      void ownerNotices.notifyOwner(opencodeContextNotice(broken, (key) => ownerNotices.spaceName(key))).catch((err) => log.warn({ err }, "Could not tell the owner about a broken OpenCode context record"));
    },
  });
  /** The runtime selection policy model pickers, task admission and live sessions share (agent/session-runtime.ts). */
  const runtime = createSessionRuntime({
    sessions,
    router,
    host: opencodeHost,
    overrides: modelOverrides,
    subsessions: () => subsessionsNow(),
    subsessionContext: (key) => ports.subsessions.get().subsessionContext(key),
    spaceContext: (key) => spaceContextFor(spaces, config.workspaceDir, key),
    tools: (key) => buildTomoInternalTools(ports.tools.get(), key),
    barred: (key) => sessionAccess.isPrivateMemoryBarred(key),
    handleCronMessage: (message, key, options) => ports.harnessTurns.get().handleCronMessage(message, key, options),
  } satisfies AllDeps<SessionRuntimeDeps>);
  const contextNudger = new ContextNudger(sessions,
    (message, sessionKey, options) => ports.harnessTurns.get().handleCronMessage(message, sessionKey, options));
  /** Automated turns held on a session forced compaction could not shrink (agent/context-block.ts). */
  const contextBlock = new ContextBlock({
    enqueue: (key, task) => sessionQueue.enqueue(key, task),
    ...compactorAsks(() => ports.forceCompactor.get()),
    // A compact `tomo lcm` published from a terminal: nothing in this process ran it.
    compactPending: (key) => pendingTriggerIsCompact(sessions.getSdkSessionId(key), config.sdkSessionsDir),
  } satisfies AllDeps<ContextBlockDeps, "now" | "timers">);
  /** The owner's projects' keys; none when the spaces cannot be read. */
  const projectKeys = (): string[] => {
    try { return spaces.list().filter((s) => s.coordinator === true).map((s) => spaceSessionKey(s.id)); } catch { return []; }
  };
  /** Which project turns read a message from the owner's main conversation (agent/turn-origins.ts). */
  const turnOrigins = new TurnOrigins(() => router.ownerSessionKey());
  const wakes: SubsessionWakes = new SubsessionWakes({
    enqueue: (key, task) => sessionQueue.enqueue(key, task),
    subsessions: () => subsessionsNow(),
    isStopping: () => state.stopping,
    isOwnAudienceTurn: (key) => turnScope.isOwnAudienceTurn(key),
    listActiveEntries: () => sessions.listActiveEntries(),
    onClaude: (key) => sessions.getSessionLink(key)?.runtime === "claude",
    modelOverrides,
    runRelayTurn: (prompt, key, turnKind, { waiting, onUsageLimit, quiet } = {}) => {
      const run = () => pushBell.during(key, waiting, () => ports.harnessTurns.get().runTaskRelay(prompt, key, turnKind, onUsageLimit).then(() => {}));
      return quiet && isSpaceSessionKey(key) ? spaceFeed.quietly(key, run) : run();
    },
    projectKeys: () => projectKeys(),
    contextBlocked: (key) => contextBlock.wouldHold(key),
  });
  /** Restart handshake on a Bash result (see RestartCoordinator). */
  const handleToolResult = (sessionKey: string, toolName: string, content: unknown, isError: boolean, turn?: ReplyContext, call?: ShellCall): void => {
    restarts.handleToolResult(sessionKey, toolName, content, isError, turn);
    if (!isTaskSessionKey(sessionKey)) return;
    subsessionsNow()?.noteToolUse(sessionKey);
    const opened = call ? openedPullRequests(call.command, content) : [];
    if (!call || opened.length === 0) return;
    subsessionsNow()?.noteOpenedPullRequests(sessionKey, opened, call.startedAt);
    ports.subsessions.get().pullRequestsNoted();
  };
  const toolImages = new ToolImages(toolImagesDir(config.tomoHome), { onFiled: (sessionKey, toolUseId) => { watchBus.publish({ type: "tool.pictures", sessionKey, toolUseId }); } });
  /** Only for the conversations whose steps the web chat shows: nobody could look at a sub-session's. */
  const fileToolImages = (sessionKey: string, toolUseId: string, content: unknown, record: readonly unknown[]): void => {
    if (config.web?.enabled && (isDmSessionKey(sessionKey) || isGroupSessionKey(sessionKey))) toolImages.file(sessionKey, toolUseId, content, record);
  };
  const groupContextDeps: GroupPromptContextDeps = {
    entry: (key) => sessions.getEntry(key),
    isPassiveListenGroup: (channelName, chatId) => deliveryRouting.isPassiveListenGroup(channelName, chatId),
  };
  const liveSessionManager: LiveSessionManager = new LiveSessionManager({
    buildIdentityPrompt: () => buildIdentityPrompt({ subsessions: config.subsessions.enabled }),
    // As the prompt was built (session-prompt.ts): a full-access group's is the owner's.
    promptContextSnapshot: (key, { strict }) => promptContextSnapshot({ isGroup: isGroupSessionKey(key) && !promptIsOwners(key), strict, memoryView: groupMemoryView(key) }),
    promptVariant: (key) => promptVariantFor(key),
    ...runtime.live,
    ...usage.live,
    createInternalMcpServer: (key) => createTomoInternalMcpServer(ports.tools.get(), key),
    ...(runningAgents && config.interruptedAgentsAutoResume
      ? { resumeGate: (key: string, taskId: string) => runningAgents?.gateResume(key, taskId) ?? null }
      : {}),
    // A sub-session gets no external MCP server (sdk-options.ts drops them
    // too): nothing is built for it, so no OAuth prompt is started for it.
    // Nor for one a group may not use, nor for a space that is no project.
    buildExternalMcpServers: async (key) => isTaskSessionKey(key) || (isSpaceSessionKey(key) && !isProjectSessionKey(key, spaces)) ? {} : mcpOAuthManager.buildServersWithAuth(
      mcpServersNamed(sessionAccess.groupMcpServers(key)),
      (serverName, url) => mcpAuthPrompts.forwardMcpAuthorizeUrl(key, serverName, url),
      // Interactive OAuth may wait ten minutes for a browser callback. Never
      // put chat/session revival behind that wait: the auth flow continues in
      // the background and the server joins a later live session.
      { authorizationWaitMs: 0 },
    ),
    groupMcpServers: (key) => sessionAccess.groupMcpServers(key),
    groupTasksOn: (key) => sessionAccess.groupTasksOn(key),
    groupSessionLimits: (key) => sessionAccess.groupSessionLimits(key),
    groupSessionModel: (key) => sessionAccess.groupSessionModel(key),
    buildGroupContext: (key) => groupPromptContext(key, groupContextDeps),
    isOwnAudienceTurn: (key, agentId) => turnScope.isOwnAudienceTurn(key, agentId),
    // Checked again at injection: the batcher's check came before several awaits.
    refusesSteer: (key) => deliveryRouting.hasRoutedTurn(key),
    fullAccess: (key, agentId) => sessionAccess.fullAccessGroup(key, agentId) !== undefined,
    scopedCallerKey: (key, agentId) => turnScope.scopedCallerKey(key, agentId),
    soleSender: (key, callId) => turnScope.soleSender(key, callId),
    subagents: (key) => turnScope.subagentScope(key),
    // Is this agent id one of the session's resumable subagents from an
    // earlier process: its transcript is in the session's current SDK
    // conversation (cross-session-guard.ts)?
    subagentFromBefore: (key, agentId) => subagentTranscriptExists(config.sdkSessionsDir, sessions.getSdkSessionId(key), agentId),
    groupAccess: (key, groupKey, opts) => sessionAccess.barredGroupAccess(key, groupKey, opts),
    noteSandboxedCall: (key, text) => ports.permissionBroker.get().noteCall(key, text),
    handleMcpElicitation: (key, request) => mcpAuthPrompts.handleMcpElicitation(key, request),
    createUnownedTurnRequest: (key) => ports.harnessTurns.get().createUnownedTurnRequest(key),
    handleToolResult: (key, toolName, content, isError, turn, call) => handleToolResult(key, toolName, content, isError, turn, call),
    fileToolImages,
    // End-of-turn restart fallback (see RestartCoordinator).
    handleTurnComplete: (key) => { restarts.handleTurnComplete(key); },
    onCompacted: (key) => {
      contextNudger.noteCompacted(key);
      // A compact the session just loaded: the refusal was of the file before it.
      ports.forceCompactor.get().fileChanged(key);
    },
    maybeNudgeCompact: (key, ctx = liveSessionManager.lastResult(key)) => contextNudger.maybeNudgeCompact(key, ctx),
    onContextOverflow: (key, reading, reason) => ports.forceCompactor.get().maybeStart(key, reading, reason),
    turnsOnOpencode: (key) => ports.forceCompactor.get().turnsOnOpencode(key),
    refreshExternalMcpToken: (serverName) => mcpOAuthManager
      .refreshServerToken(serverName, config.mcpServers ?? {})
      .catch((err) => {
        log.warn({ serverName, err }, "MCP token refresh after an auth error failed");
        return "failed" as const;
      }),
    notifyOwner: (text) => ownerNotices.notifyOwner(text),
    recordMcpServerStates: (servers) =>
      writeMcpConnectionStatus(mcpConnectionStatusPath(config.tomoHome), { pid: process.pid, updatedAt: Date.now(), servers }),
  } satisfies AllDeps<LiveSessionManagerDeps, "resumeGate">);
  ports.liveSessions.set(liveSessionManager);

  // The turn runner and harness turns.
  /**
   * Will the turn about to run get the owner's full prompt? Asked when notes
   * are drained: the owner's own turn, no group summoned, on a live session
   * already full (one on shared counts as shared: a note waits a turn) or no
   * live session. Never for groups or tasks.
   */
  const turnRunsOnFullPrompt = (sessionKey: string): boolean => {
    if (!isDmSessionKey(sessionKey)) return false;
    if (promptVariantFor(sessionKey).shared) return false;
    return liveSessionManager.hasSharedPrompt(sessionKey) !== true;
  };
  /** Drain notes queued for this session and return them as a prefix. */
  const drainPendingNotes = (sessionKey: string): string => turnOrigins.read(sessionKey, pendingNotesQueue.drain(sessionKey, {
    holdOwnerAudience: !turnScope.isOwnAudienceTurn(sessionKey),
    live: () => sessionKey === router.ownerSessionKey() && turnScope.isOwnAudienceTurn(sessionKey) ? ownerActions.take() : undefined,
    holdFullPrompt: !turnRunsOnFullPrompt(sessionKey),
    // With `memory.verify.act` off, its urgent note is dropped, not
    // delivered, and its findings are un-noted in the same write, so turning
    // act back on queues a new note at the next tick.
    ...(config.memory?.verify?.act === true ? {} : { drop: isMemoryCheckNote, onDrop: () => { clearUrgentMemoryChecksNotified(sharedTomoDb(config.dbPath)); } }),
  }));
  const turnRunner: TurnRunner = new TurnRunner({
    voiceReply: (target, response, options) => {
      const replier = state.voiceReplier;
      return replier ? replier(target, response, options) : Promise.resolve(null);
    },
    voiceReplyAlone: (target) => state.voiceReplier?.aloneIn?.(target) ?? false,
    drainPendingNotes: (sessionKey) => drainPendingNotes(sessionKey),
    ...pendingNotesQueue.turnPorts(),
    // A live session keeps the MEMORY.md / roster it was built with; a small
    // change rides in ahead of the turn as a note. Not through the durable
    // queue: replayed after a restart it would describe a prompt the new
    // session does not have. A turn that did not complete rolls the
    // session's snapshot back instead.
    takePromptContextNote: (sessionKey) => liveSessionManager.promptNotes.take(sessionKey),
    settlePromptContextNote: (ticket, told) => {
      if (told) liveSessionManager.promptNotes.settle(ticket);
      else liveSessionManager.promptNotes.restore(ticket);
    },
    settleHandoff: (ticket, told) => liveSessionManager.links.settleHandoff(ticket, told),
    // A cron job's, a heartbeat's: no sole sender while it runs (passSender).
    beginUnsentTurn: (sessionKey) => turnScope.beginUnsentTurn(sessionKey),
    messageWordsHandedTo: (sessionKey) => turnScope.messageWordsHandedTo(sessionKey),
    // What the owner and this session's sub-sessions said to each other,
    // read from the task table each time (so never replayed stale after a
    // restart) and marked seen only by a turn that completed.
    takeMirrorNote: (sessionKey) => wakes.takeMirrorNote(sessionKey),
    settleMirrorNote: (ticket, told) => {
      wakes.releaseMirror(ticket.key);
      if (told) subsessionsNow()?.markMirrorSeen(ticket.upTo);
    },
    // A durable pending note: a reply the owner never got must still be
    // known to the next turn if the daemon restarts first.
    queueDeliveryFailureNote: (sessionKey, note, ownerOnly) => {
      const event = formatTomoEvent("errors", neutralizeTomoEventTags(note), { name: "delivery" });
      pendingNotesQueue.queueNote(sessionKey, ownerOnly && isDmSessionKey(sessionKey) ? markOwnerAudience(event) : event);
    },
    noteReplyGoingOut: (sessionKey) => inboxCustody.inbox?.markReplyGoingOut(sessionKey),
    tellReplyUndelivered: (sessionKey, channelName) => {
      ownerNotices.tellReplyUndelivered(sessionKey, channelName).catch((err: unknown) => log.warn({ err, sessionKey }, "Could not tell the owner a reply was not delivered"));
    },
    runWithRetry: (req) => liveSessionManager.runWithRetry(req),
    mirrorMedia: (sessionKey, ref, path, opts) => mirrorMediaToWeb(getChannel("web"), sessionKey, ref, path, opts),
    appendAssistantTranscript: (sessionKey, content, channelName, correlation) =>
      deliveryRouting.appendAssistantRecord(sessionKey, content, channelName, correlation),
    queuePendingErrorNote: (sessionKey, visibleError) => pendingNotesQueue.queueError(sessionKey, visibleError),
    startTurnTyping: (channel, chatId, passiveListen) => deliveryRouting.startTurnTyping(channel, chatId, passiveListen),
    isPrivateMemoryBarred: (sessionKey) => sessionAccess.isPrivateMemoryBarred(sessionKey),
    isAttachmentBarred: (sessionKey, path) => sessionAccess.isAttachmentBarred(sessionKey, path),
    delivery,
    undeliveredReplyAtTurnEnd: (sessionKey) => liveSessionManager.takeUndeliveredReply(sessionKey),
    requestRestate: (sessionKey, target) => ports.harnessTurns.get().restateUndeliveredReply(sessionKey, target),
    reportSuppressedError: (sessionKey, target, detail, facts) => ownerNotices.reportSuppressedError(sessionKey, target, detail, facts),
    pushReply: (sessionKey, text) => {
      const target = router.dmReplyTarget(sessionKey);
      const channel = target && getChannel(target.channelName);
      doorbell.pushReply(text, channel && { channel, chatId: target.chatId }, isSpaceSessionKey(sessionKey) ? webSessionId(sessionKey) : undefined);
    },
    recordTurnOutcome: (sessionKey, outcome, source) => {
      if (!turnRan(outcome)) return;
      lastGoodTurnAt.set(sessionKey, Date.now());
      // Not a scheduled turn: it does its own job, and answers nobody's missed message.
      if (source === "user" && !outcome.cutShort) ports.usageLimitWakes.get().settled(sessionKey);
    },
  } satisfies AllDeps<TurnRunnerDeps, "blockRetryDelayMs">);
  ports.turnRunner.set(turnRunner);
  /** `/rewind`, off the session queue (agent/settled-rewind.ts). */
  const rewinds = new RewindCoordinator({
    getSdkSessionId: (key) => sessions.getSdkSessionId(key),
    replaceSdkSessionId: (key, expectedId, nextId) => sessions.replaceSdkSessionId(key, expectedId, nextId),
    suspendForRewind: (key) => liveSessionManager.suspendForRewind(key),
    isStopping: () => state.stopping,
    workspaceDir: () => config.workspaceDir,
    sdkSessionsDir: () => config.sdkSessionsDir,
    // A shorter conversation may fit: one held turn tries it.
    rewound: (key) => ports.forceCompactor.get().fileChanged(key, true),
  } satisfies AllDeps<RewindCoordinatorDeps>);
  /** Group turns waiting until the owner's session can be reloaded without their private context. */
  const deferredTurns = new DeferredGroupTurns({
    readiness: (key) => liveSessionManager.sharedTurnReadiness(key),
    requeue: (key, turns, done) => ports.inboundQueue.get().requeueDeferredTurns(key, turns, done),
    tellWaiting: (key, turns, never) => groupWaitNotices.tellWaiting(key, turns, never),
    giveUp: (key, turns) => groupWaitNotices.giveUpDeferredTurns(key, turns),
    maxWaitMs: () => (config.inboxReplayMaxAgeMinutes || DEFAULT_DEFERRED_MAX_MINUTES) * 60_000,
    store: new DeferredTurnStore(config.dbPath),
  });

  // Active summon owner for a raw group-session key, without extending the
  // inactivity clock (cron/restart work is not fresh group traffic).
  const summonedDmKeyForGroupSession = (key: string): string | undefined => {
    if (!isGroupSessionKey(key)) return undefined;
    const parsed = parseRawSessionKey(key);
    if (!parsed) return undefined;
    const identity = router.getSummonedIdentity(parsed.channelName, parsed.chatId);
    return identity ? dmSessionKeyForIdentity(identity) : undefined;
  };
  const backgroundTurns: BackgroundTurns = new BackgroundTurns({
    scope: turnScope,
    access: sessionAccess,
    routing: deliveryRouting,
    turnRunner,
    delivery,
    mirrorMedia: (sessionKey, ref, path, opts) => mirrorMediaToWeb(getChannel("web"), sessionKey, ref, path, opts),
    router,
    sessions,
    deferredTurns,
    contextBlock,
    groupBudget,
    sandboxReload,
    subsessions: () => subsessionsNow(),
    enqueueForSession: (key, task) => sessionQueue.enqueue(key, task),
    summonedDmKeyForGroupSession: (key) => summonedDmKeyForGroupSession(key),
    firstChannel: () => state.channels[0],
    getChannel,
    maybeNudgeCompact: (key) => contextNudger.maybeNudgeCompact(key, liveSessionManager.lastResult(key)),
    ownerNoticeTarget: (sessionKey, turnKind, groupKey) => ownerNotices.ownerNoticeTarget(sessionKey, turnKind, groupKey),
    reportSuppressedError: (sessionKey, target, detail, facts) => ownerNotices.reportSuppressedError(sessionKey, target, detail, facts),
    isStopping: () => state.stopping,
  } satisfies AllDeps<BackgroundTurnsDeps>);
  ports.harnessTurns.set(backgroundTurns);

  // The services that answer through harness turns.
  /** A group whose turn failed on a usage limit is woken once it has reset (agent/usage-limit-wakes.ts). */
  const usageLimitWakes = new UsageLimitWakes({
    store: new UsageLimitWakeStore(config.dbPath),
    router,
    pauses,
    getChannel,
    summonedDmKeyForGroupSession: (key) => summonedDmKeyForGroupSession(key),
    enqueueForSession: (key, task) => sessionQueue.enqueue(key, task),
    runWakeTurn: (key, prompt, target, onUsageLimit) => backgroundTurns.runUsageLimitWake(key, prompt, target, onUsageLimit),
    contextBlocked: (key) => contextBlock.wouldHold(key),
    isStopping: () => state.stopping,
  } satisfies AllDeps<UsageLimitWakesDeps, "now">);
  ports.usageLimitWakes.set(usageLimitWakes);
  // What skipped or held its turn for a full context asks again once the session takes turns (a group's messages kept back by its window included).
  contextBlock.onMayRun((key) => { ports.inboundQueue.get().releaseHeldBack(key); wakes.reopened(key); usageLimitWakes.reopened(key); });
  const interruptedNotices = new InterruptedAgentNotices({
    runningAgents: () => runningAgents,
    sessions: () => sessions,
    pendingNotesQueue: () => pendingNotesQueue,
    queuePendingNote: (key, note) => pendingNotesQueue.queueNote(key, note),
    enqueueForSession: (key, task) => sessionQueue.enqueue(key, task),
    processContinuity: (prompt, key, audiences, turnKind, usageSource) => backgroundTurns.processContinuity(prompt, key, audiences, turnKind, usageSource).then(() => {}),
    notifyOwner: (text) => ownerNotices.notifyOwner(text),
  });
  /** The harness compacting a full session itself (lcm.forceCompactAtPct / "Prompt is too long"). */
  const forceCompactor = new ForceCompactor({
    hold: (key) => liveSessionManager.holdForForceCompact(key),
    quiesce: (hold, beforeClose) => liveSessionManager.quiesceForForceCompact(hold, beforeClose),
    sdkSessionId: (key) => sessions.getSdkSessionId(key),
    markInterrupted: (key) => runningAgents ? runningAgents.markSessionInterrupted(key) : [],
    sessionClosed: (key) => runningAgents?.sessionClosed(key),
    compact: ({ key, sdkSessionId, contextUsed, contextMax, provenOver, archiveUnclear, signal }) => forceCompactSession({
      sdkSessionId,
      sdkSessionsDir: config.sdkSessionsDir,
      sessionsDir: config.sessionsDir,
      workspaceDir: config.workspaceDir,
      contextUsed, contextMax, provenOver, archiveUnclear,
      freshTail: config.lcm.dailyFreshTail,
      summarize: sdkForceSummarizer({
        model: config.lcm.forceCompactModel,
        signal,
        boundProfile: () => liveSessionManager.boundProfile(key),
        onUsage: (u) => usage.recordSummary(key, u),
      }),
      signal,
    }),
    persistedWindow: (key) => sessions.getEntry(key)?.stats?.contextMax,
    queueNote: (key, note) => pendingNotesQueue.queueNote(key, note),
    notifyOwner: (text, about, elsewhere) => ownerNotices.noticeAbout(about, text, elsewhere),
    spaceName: (key) => ownerNotices.spaceName(key),
    groupTitle: (key) => sessions.getEntry(key)?.chatTitle,
    reportInterrupted: (key, records) => interruptedNotices.reportForceInterrupted(key, records),
    memoryPassSkipped: (days) => passSkippedByForcedCompaction(days),
    gate: contextBlock,
  } satisfies AllDeps<ForceCompactorDeps, "now">);
  ports.forceCompactor.set(forceCompactor);
  /** Null unless `credentialBroker.enabled`. Read by the internal MCP server. */
  const credentialBroker = createCredentialBroker({ router, backgroundTurns, ownerNotices, getChannel, doorbell });
  /** `request_permission`: a sandboxed group asks the owner for a path. Read by the internal MCP server. */
  const permissionBroker = createPermissionBroker({
    router, backgroundTurns, ownerNotices, getChannel, sessionAccess, sandboxReload, turnScope, sessions,
  });
  ports.permissionBroker.set(permissionBroker);
  /** `browser_takeover`: the owner operates one ego tab from the web UI. Read by the internal MCP server and the web channel. */
  const browserTakeover = createTakeoverService({ backgroundTurns, ownerNotices, getChannel });
  /** send_message and its siblings (agent/proactive-send.ts). */
  const proactive = new ProactiveSendService({
    isPermissionPrompt: (channel, chatId, id) => permissionBroker.isPermissionPrompt(channel, chatId, id),
    getChannel,
    isPrivateMemoryBarred: (sessionKey) => sessionAccess.isPrivateMemoryBarred(sessionKey),
    isAttachmentBarred: (sessionKey, path) => sessionAccess.isAttachmentBarred(sessionKey, path),
    getSummonedIdentity: (channelName, chatId) => router.getSummonedIdentity(channelName, chatId),
    isAllowedChat: (channelName, chatId) => router.isAllowed(channelName, chatId),
    dmReplyTarget: (sessionKey) => router.dmReplyTarget(sessionKey),
    sessionReplyTarget: (sessionKey) => router.sessionReplyTarget(sessionKey),
    appendAssistantTranscript: (sessionKey, content, channelName, correlation) => { sessions.append(sessionKey, { role: "assistant", ...correlation, content, channel: channelName, timestamp: Date.now() }); },
    mirrorMedia: (sessionKey, ref, path) => mirrorMediaToWeb(getChannel("web"), sessionKey, ref, path),
    routedRecorded: (outlet) => doorbell.recorded(outlet),
    cancelPing: (channel, chatId, outlet) => doorbell.cancel(channel, chatId, outlet),
    isPing: (text) => doorbell.isPing(text),
    routeOwnerSend: (sessionKey, callerKey, target, named) =>
      !named && deliveryRouting.sendFollowsDoorbell(callerKey) ? deliveryRouting.routeProactive(sessionKey, target, true) : target,
    setChatTitle: (sessionKey, title) => sessions.setChatTitle(sessionKey, title),
    feed: deliveryRouting,
    listActiveEntries: () => sessions.listActiveEntries(),
    queuePendingNote: (key, note) => pendingNotesQueue.queueNote(key, note),
    originAudience: (key) => turnScope.turnAudiences.originAudience(key),
    runDelegateTurn: (systemMsg, sessionKey, deliveryTarget, audiences) =>
      backgroundTurns.handleCronMessage(systemMsg, sessionKey, {
        usageSource: "delegate",
        ...(deliveryTarget ? { deliveryTarget } : {}),
        ...(audiences ? { audiences } : {}),
      }),
  } satisfies AllDeps<ProactiveSendDeps>);

  // Sub-sessions and chat commands.
  /**
   * Where a report's attached files are copied: the web view's store, under the
   * task's key. Judged as a file the task's turn sends: a group's task only
   * what it may read, and never private memory, Tomo's data or a sign-in.
   */
  const reportFiles = outgoingMediaStoreMoving(config, {
    isPrivate: (key, path) => sessionAccess.isAttachmentBarred(key, path) || webAttachmentRefused(path, sessionAccess.isPrivateMemoryBarred(key)),
  });
  /** Sub-sessions: the service, its backends and the web Tasks rail (agent/subsessions/wiring.ts). */
  const subsessionWiring: SubsessionWiring = new SubsessionWiring({
    sessions,
    router,
    usageLedger,
    quotaGate,
    turnRunner,
    liveSessionManager,
    pendingNotesQueue,
    wakes,
    opencodeTasks: runtime.tasks,
    taskScopeIsGroup: (key) => sessionAccess.taskScopeIsGroup(key),
    // Undefined until this wiring is built: its port is set right after.
    parentKeyOf: (taskKey) => subsessionsNow()?.parentKeyOf(taskKey),
    turnOrigin: (key) => turnOrigins.of(key),
    enqueueForSession: (key, task) => sessionQueue.enqueue(key, task),
    resolveDeliveryTargetForSession: (sessionKey, source) => deliveryRouting.resolveDeliveryTargetForSession(sessionKey, source),
    postToSpace: (spaceKey, text) => spaceFeed.post(spaceKey, text),
    notifyOwner: (text) => ownerNotices.notifyOwner(text),
    queuePendingNote: (key, note) => pendingNotesQueue.queueNote(key, note),
    runRelayTurn: (body, parentKey, turnKind, taskId) => backgroundTurns.processContinuity(body, parentKey, undefined, turnKind, "task-relay", taskId).then(() => {}),
    hasBackgroundWork: (key) => liveSessionManager.hasBackgroundWork(key),
    isStopping: () => state.stopping,
    fileAttachment: (key, path, within) => fileAttachment(reportFiles, key, path, within),
    discardAttachments: (key, ids) => reportFiles.discard(key, ids),
  } satisfies AllDeps<SubsessionWiringDeps>);
  ports.subsessions.set(subsessionWiring);
  /** Sub-sessions (long tasks in their own `task:` sessions); undefined while `subsessions.enabled` is off. */
  const subsessions: SubsessionService | undefined = subsessionWiring.service;
  /** The owner's messages to sub-sessions on the way in (agent/subsessions/owner-routing.ts). */
  const taskRouting = new TaskOwnerRouting({
    subsessions: () => subsessionsNow(),
    router,
    inbox: () => inboxCustody.inbox,
  } satisfies AllDeps<TaskOwnerRoutingDeps>);
  const commands: ChatCommandHandler = new ChatCommandHandler({
    isStopping: () => state.stopping,
    router,
    sessions,
    pauses,
    modelOverrides,
    providerModels: runtime.providerModels,
    closeForNewSession: (key) => {
      liveSessionManager.closeForNewSession(key);
      // /new: the conversation that was too full is left behind, and what the compactor knew of it.
      forceCompactor.startedOver(key);
      usageLimitWakes.settled(key);
    },
    closeToResume: (key) => liveSessionManager.closeToResume(key),
    isSessionLive: (key) => liveSessionManager.isAlive(key),
    rewindSession: (key, count) => rewinds.rewind(key, count),
    queuePendingNote: (key, note) => pendingNotesQueue.queueNote(key, note),
    getExternalMcpStatuses: (key) => mcpOAuthManager.getServerStatuses(config.mcpServers ?? {}, liveSessionManager.mcp.mountedExternalMcpServers(key)),
    readLiveMcpStatus: (key) => liveSessionManager.mcp.readMcpStatus(key),
    reconnectMcpServer: (key, serverName) => liveSessionManager.mcp.reconnectMcpServer(key, serverName),
    startExternalMcpLogin: (serverName) => mcpOAuthManager.startLogin(serverName, config.mcpServers ?? {}),
    openSubsessions: (key) => {
      try {
        const service = subsessionsNow();
        return service ? openTaskLines(ownerT("subsessions"), service, key) : [];
      } catch (err) {
        log.warn({ err }, "/tasks: could not read the sub-sessions");
        return [];
      }
    },
    listTasks: (key, since) => state.taskSource?.listFor(key, since),
    refreshPolicies: () => sandboxReload.refresh(),
    sendToOwnerDm: async (owner, text) => {
      const target = router.dmReplyTarget(ownerSessionKey(owner));
      // Only a private DM: a reply target that is a group must not receive it.
      if (!target || isGroupSessionKey(rawSessionKey(target.channelName, target.chatId))) return false;
      const dm = getChannel(target.channelName);
      if (!dm) return false;
      await dm.send({ chatId: target.chatId, text });
      return true;
    },
  } satisfies AllDeps<ChatCommandDeps, "todoStore">);

  /** The forgotten-send net of strict-delivery groups (agent/strict-delivery.ts). */
  const strictNudge = new StrictDeliveryNudge({
    runTurn: (message, sessionKey, options) => backgroundTurns.handleCronMessage(message, sessionKey, options),
    notifyOwner: (text) => ownerNotices.notifyOwner(text),
    groupLabel: (groupKey) => inboundTranscript.groupLabels([groupKey]),
  } satisfies AllDeps<StrictDeliveryNudgeDeps, "now">);
  // Inbound: turns, steering, the queue, the front door, the replay.
  const inboundTurns: InboundTurns = new InboundTurns({
    scope: turnScope,
    routing: deliveryRouting,
    turnRunner,
    router,
    sessions,
    deferredTurns,
    groupBudget,
    sandboxReload,
    isRestoring: () => commands.isRestoring,
    // `text`: the message's words as its transcript line has them (formatGroupText), for react_to_message's Target.
    recordLatestInboundMessage: (key, channel, message, text) => proactive.recordLatestInboundMessage(key, channel, message, text),
    queue: () => ports.inboundQueue.get(),
    voiceReplier: () => state.voiceReplier,
    ownerNotices,
    transcript: inboundTranscript,
    strictNudge,
    usageLimitWakes,
    contextBlock,
  } satisfies AllDeps<InboundTurnsDeps>);
  /** Whether inbound may steer into a running turn (agent/inbound-queue.ts). */
  const steering = new SteeringGate({
    liveSessions: liveSessionManager,
    turnScope,
    routing: deliveryRouting,
    deferredTurns,
  } satisfies AllDeps<SteeringGateDeps>);
  /** Accepted inbound work until its turn starts: batcher, session queue, deferral, shutdown sweep (agent/inbound-queue.ts). */
  const inboundQueue: InboundQueue = new InboundQueue({
    sessionQueue,
    router,
    pauses,
    custody: inboxCustody,
    transcript: inboundTranscript,
    deferredTurns,
    turns: inboundTurns,
    backgroundTurns,
    taskRouting,
    steering,
    routing: deliveryRouting,
    isStopping: () => state.stopping,
  } satisfies AllDeps<InboundQueueDeps>);
  ports.inboundQueue.set(inboundQueue);
  /** The front door: admission and the gates, the durable inbox, then the queue (agent/inbound-dispatcher.ts). */
  const inboundDispatcher: InboundDispatcher = new InboundDispatcher({
    router,
    pauses,
    blockedInbound,
    credentialBroker,
    permissionBroker,
    // Without a relay nothing asks, and the registry stays as it was.
    noteSource: (key, source) => { if (push.available()) sessions.setLastSource(key, source); },
    mcpOAuthManager,
    taskRouting,
    custody: inboxCustody,
    queue: inboundQueue,
    isStopping: () => state.stopping,
    isRestoring: () => commands.isRestoring,
  } satisfies AllDeps<InboundDispatcherDeps>);
  /** What the durable inbox still holds from the previous run, settled once at start (agent/inbound-replay.ts). */
  const inboxReplay = new InboxReplay({
    inbox: () => inboxCustody.inbox,
    router,
    taskRouting,
    pendingNotesQueue,
    getChannel,
    queue: inboundQueue,
    transcript: inboundTranscript,
    waitNotices: groupWaitNotices,
    notifyOwner: (text) => ownerNotices.notifyOwner(text),
    sessions,
  } satisfies AllDeps<InboxReplayDeps>);
  /** After the replay, a turn on each session owed the interrupted note it wrote (agent/interrupted-wakes.ts). */
  const interruptedWakes = new InterruptedWakes({
    inbox: () => inboxCustody.inbox,
    router,
    pauses,
    pendingNotesQueue,
    getChannel,
    summonedDmKeyForGroupSession: (key) => summonedDmKeyForGroupSession(key),
    enqueueForSession: (key, task) => sessionQueue.enqueue(key, task),
    runWakeTurn: (key, prompt, target) => backgroundTurns.runInterruptedWake(key, prompt, target),
    notifyOwner: (text) => ownerNotices.notifyOwner(text),
    isStopping: () => state.stopping,
  } satisfies AllDeps<InterruptedWakesDeps>);

  // Tomo's tools and the web views.
  /** The owner's main conversation writing to, listing and reading their projects (agent/project-messages.ts). */
  const projectMessages = new ProjectMessages({
    spaces: () => spaces.list(),
    ownerSaid: (key) => sessions.get(key).messages.filter((m) => m.role === "user").map((m) => m.content),
    queueNote: (key, note) => pendingNotesQueue.queueNote(key, note),
    wake: (key) => wakes.message(key),
    heldBy: (key) => subsessionsNow()?.heldBy(key),
    lastActivity: (key) => sessions.get(key).messages.at(-1)?.timestamp,
    history: async (key) => (await readHistoryPage({ sessionsDir: config.sessionsDir, sdkSessionsDir: config.sdkSessionsDir }, key)).messages,
  } satisfies AllDeps<ProjectMessagesDeps>);
  /** What Tomo's own tools are built from (mcp/internal-server.ts). */
  const toolPorts: TomoToolPorts = {
    access: sessionAccess, turns: turnScope, send: proactive, sessions, compact: liveSessionManager,
    subsessions, permissionBroker, credentialBroker, projects: projectMessages,
    notifyOwner: (text) => ownerNotices.notifyOwner(text),
    takeover: config.web?.enabled ? browserTakeover : undefined,
    // The owner's own private turn on their DM, by promptVariantFor's reading, on a live session known to have the full prompt.
    ownerFullPromptTurn: (key) => !!config.owner && key === ownerSessionKey(config.owner) && !promptVariantFor(key).shared && liveSessionManager.hasSharedPrompt(key) === false,
    memoryOriginFor: (key) => turnScope.memoryOriginFor(key, liveSessionManager.hasBackgroundWork(key)),
    dailyRolledUp: (key, day) => noteDailyRollupWithoutPass(pendingNotesQueue, key, day),
  } satisfies AllDeps<TomoToolPorts>;
  ports.tools.set(toolPorts);
  /** The web's group permissions page (agent/group-policy-web.ts). */
  const groupPolicyPage = new GroupPolicyWeb({
    configPath: CONFIG_PATH, backupPath: CONFIG_BACKUP_PATH, config, reload: sandboxReload,
    groups: () => sessions.listActiveEntries().map((entry) => ({ key: entry.channelKey, ...(entry.chatTitle ? { title: entry.chatTitle } : {}) })),
    liveServers: async () => (await liveSessionManager.mcp.readMcpStatuses()).flatMap(({ connections }) => (connections ?? []).map((c) => c.name)),
    changed: (key, title, before, after) => { ownerActions.record(groupPolicyChanged(key, title, before, after)); },
  });
  /** The web Study's MCP view and actions. */
  const mcpWeb = new McpWebAdmin({
    oauth: mcpOAuthManager,
    liveMcp: () => liveSessionManager.mcp,
    liveSessions: () => liveSessionManager,
    ownerSessionKey: () => router.ownerSessionKey(),
    requestRestart: (key, reason) => restarts.requestRestart(key, reason),
  } satisfies AllDeps<McpWebAdminDeps>);

  for (const port of Object.values(ports)) {
    if (!port.isSet()) throw new Error(`${port.name} was never set`);
  }
  // Frozen: the parts hold each other, so a part replaced here would go unseen
  // by them; replacing one throws instead. A part's own members stay patchable.
  return Object.freeze({
    sessionQueue, modelOverrides, lastGoodTurnAt, blockedInbound, sessions, turnScope,
    ownerAdoption, pendingNotesQueue, ownerActions, delivery, spaces, usageLedger, usage, quotaGate, push, doorbell,
    maintenance, runningAgents, detachRunningAgents, flushIgnoredDms, router, ownerNotices,
    sandboxReload, pauses, pendingNotesNotice, inboxCustody, inboundTranscript, groupWaitNotices,
    sessionAccess, groupBudget, restarts, deliveryRouting, mcpAuthPrompts, mcpOAuthManager,
    promptVariantFor, opencodeHost, runtime, contextNudger, contextBlock, wakes, handleToolResult,
    liveSessionManager, drainPendingNotes, turnRunner, rewinds, deferredTurns, backgroundTurns,
    interruptedNotices, forceCompactor, credentialBroker, permissionBroker, browserTakeover,
    proactive, subsessionWiring, subsessions, taskRouting, commands, inboundTurns, steering,
    inboundQueue, inboundDispatcher, inboxReplay, interruptedWakes, usageLimitWakes, toolPorts, groupPolicyPage, mcpWeb, toolImages,
  });
}

/** Each port is a cycle: the part it names is built from parts that call back into it. */
function makePorts() {
  return {
    /** Finishing a turn, a compaction, a task note or a session's own report starts a harness turn, which runs on the turn runner and live sessions. */
    harnessTurns: new Port<BackgroundTurns>("harnessTurns"),
    usageLimitWakes: new Port<UsageLimitWakes>("usageLimitWakes"),
    /** The sub-session wiring (task context, pull-request notes): its service runs on the turn runner, live sessions, session access and harness turns, which ask it about `task:` keys. */
    subsessions: new Port<SubsessionWiring>("subsessions"),
    /** Group policy consults the broker's grants; the broker answers by running a turn that policy gates. */
    permissionBroker: new Port<PermissionBroker>("permissionBroker"),
    /** Tomo's tools are built from the parts that run sessions, and sessions mount the tools. */
    tools: new Port<TomoToolPorts>("tools"),
    /** Live sessions report an overflow; the compactor holds and quiesces them. */
    forceCompactor: new Port<ForceCompactor>("forceCompactor"),
    /** Routing asks whether a person's turn is running; the runner routes its own output through routing. */
    turnRunner: new Port<Pick<TurnRunner, "hasUserTurnInFlight">>("turnRunner"),
    /** A server whose sign-in completes is mounted into live sessions, which build their servers through the OAuth manager. */
    liveSessions: new Port<LiveSessionManager>("liveSessions"),
    /** A waiting group turn goes back through the queue that put it there; a refused one goes back to wait. */
    inboundQueue: new Port<InboundQueue>("inboundQueue"),
    /** Routing asks whether a summon's group policy still allows it; the policy reload tells the owner through notices built on routing. */
    sandboxReload: new Port<GroupSandboxReload>("sandboxReload"),
  };
}

/** An attachment delivered on another channel, filed for the web view (Channel.mirrorMedia); best effort. */
function mirrorMediaToWeb(web: Channel | undefined, sessionKey: string, ref: string, path: string, opts?: { harnessMade?: boolean }): boolean {
  try { return web?.mirrorMedia?.(sessionKey, ref, path, opts) === true; } catch (err) { log.info({ err }, "A delivered attachment was not filed for the web view"); return false; }
}

/** config.json's `mcpServers`, or those of them named in `names`. */
function mcpServersNamed(names: readonly string[] | undefined): typeof config.mcpServers {
  const all = config.mcpServers ?? {};
  return names ? Object.fromEntries(Object.entries(all).filter(([name]) => names.includes(name))) : all;
}
