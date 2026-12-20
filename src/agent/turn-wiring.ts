/**
 * How the Agent builds its turn machinery: the TurnRunner, the live session
 * manager and the forced compactor. Part of the Agent's constructor, in its
 * own file: `agent` is the instance under construction, read only at call
 * time (tests stub and spy on its methods), and every `() => …` getter in the
 * wiring objects reads a collaborator the constructor has not built yet.
 */
import type { Agent } from "../agent.js";
import type { AllDeps } from "../all-deps.js";
import type { Channel } from "../channels/types.js";
import { config } from "../config.js";
import { log } from "../logger.js";
import { forceCompactSession } from "../lcm/force-compact.js";
import { sdkForceSummarizer } from "../lcm/force-summarizer.js";
import { buildTomoInternalTools, createTomoInternalMcpServer, ownerTaskToolCatalog } from "../mcp/internal-server.js";
import type { McpOAuthManager } from "../mcp/oauth.js";
import { mcpConnectionStatusPath, writeMcpConnectionStatus } from "../mcp/connection-status-file.js";
import { MemoryRuns, SKIP_FORCED_COMPACTION } from "../memory/runs.js";
import { loadPeople, renderParticipantLabels } from "../people.js";
import type { SessionStore } from "../sessions/index.js";
import { isDmSessionKey, isGroupSessionKey, isTaskSessionKey, parseRawSessionKey } from "../sessions/keys.js";
import { formatTomoEvent, markOwnerAudience, neutralizeTomoEventTags } from "../tomo-event.js";
import type { UsageLedger } from "../usage/ledger.js";
import type { VoiceReplier } from "../voice/reply.js";
import { buildIdentityPrompt, promptContextSnapshot } from "../workspace/index.js";
import type { BackgroundTurns } from "./background-turns.js";
import type { ContextNudger } from "./context-nudger.js";
import { subagentTranscriptExists } from "./cross-session-guard.js";
import type { DeliveryPipeline } from "./delivery-pipeline.js";
import type { DeliveryRouting } from "./delivery-routing.js";
import { ForceCompactor, type ForceCompactorDeps } from "./force-compactor.js";
import type { InterruptedAgentNotices } from "./interrupted-agent-notices.js";
import { LiveSessionManager } from "./live-session-manager.js";
import { type LiveSessionManagerDeps, type PromptVariantNeed } from "./live-session-manager-deps.js";
import type { ReplyContext } from "./turn-request.js";
import type { McpAuthPrompts } from "./mcp-auth-prompts.js";
import type { OwnerNotices } from "./owner-notices.js";
import type { PendingNotesQueue } from "./pending-notes-queue.js";
import type { RestartCoordinator } from "./restart-coordinator.js";
import type { RunningAgentsLedger } from "./running-agents-ledger.js";
import type { SessionAccess } from "./session-access.js";
import { groupMemoryView, promptIsOwners } from "./session-prompt.js";
import { createSessionRuntime, type SessionRuntimeDeps } from "./session-runtime.js";
import { sessionUsage } from "./session-usage.js";
import type { SubsessionWakes } from "./subsessions/wakes.js";
import { TurnRunner, type RunWithRetryRequest, type TurnRunnerDeps } from "./turn-runner.js";
import type { TurnScope } from "./turn-scope.js";
import type { ShellCall } from "../runtime/session.js";
import type { RuntimeTool } from "../runtime/types.js";
import type { OwnerRouter } from "../router.js";
import type { QuotaGateReader } from "../usage/limits-log.js";
import { OpencodeHostService, opencodeContextNotice } from "./opencode-wiring.js";
import { SubsessionWiring, type SubsessionWiringDeps } from "./subsessions/wiring.js";

/** An attachment delivered on another channel, filed for the web view (Channel.mirrorMedia); best effort. */
export function mirrorMediaToWeb(web: Channel | undefined, sessionKey: string, ref: string, path: string, opts?: { harnessMade?: boolean }): void {
  try { web?.mirrorMedia?.(sessionKey, ref, path, opts); } catch (err) { log.debug({ err }, "Attachment not mirrored to the web view"); }
}

/** config.json's `mcpServers`, or those of them named in `names`. */
function mcpServersNamed(names: readonly string[] | undefined): typeof config.mcpServers {
  const all = config.mcpServers ?? {};
  return names ? Object.fromEntries(Object.entries(all).filter(([name]) => names.includes(name))) : all;
}

export interface TurnRunnerWiring {
  pendingNotes: PendingNotesQueue;
  turnScope: TurnScope;
  wakes: SubsessionWakes;
  delivery: DeliveryPipeline;
  lastGoodTurnAt: Map<string, number>;
  /** Through the Agent instance at call time, like every pending note. */
  queuePendingNote: (sessionKey: string, note: string) => boolean;
  voiceReplier: () => VoiceReplier | undefined;
  drainPendingNotes: (sessionKey: string) => string;
  /** Through the Agent instance at call time: tests replace it there. */
  runWithRetry: (req: RunWithRetryRequest) => Promise<string>;
  getChannel: (name: string) => Channel | undefined;
  liveSessions: () => LiveSessionManager;
  deliveryRouting: () => DeliveryRouting;
  backgroundTurns: () => BackgroundTurns;
  ownerNotices: () => OwnerNotices;
}

export function buildTurnRunner(agent: Agent, w: TurnRunnerWiring): TurnRunner {
  return new TurnRunner({
    voiceReply: (target, response, options) => {
      const replier = w.voiceReplier();
      return replier ? replier(target, response, options) : Promise.resolve(null);
    },
    voiceReplyAlone: (target) => w.voiceReplier()?.aloneIn?.(target) ?? false,
    drainPendingNotes: (sessionKey) => w.drainPendingNotes(sessionKey),
    restorePendingNotes: (sessionKey, drained) => w.pendingNotes.restore(sessionKey, drained),
    settlePendingNotes: (sessionKey, drained) => w.pendingNotes.settle(sessionKey, drained),
    restoreInterruptedPendingNotes: (sessionKey, drained) => w.pendingNotes.restoreInterrupted(sessionKey, drained),
    // A live session keeps the MEMORY.md / roster it was built with; a small
    // change rides in ahead of the turn as a note. Not through the durable
    // queue: replayed after a restart it would describe a prompt the new
    // session does not have. A turn that did not complete rolls the
    // session's snapshot back instead.
    takePromptContextNote: (sessionKey) => w.liveSessions().promptNotes.take(sessionKey),
    settlePromptContextNote: (ticket, told) => {
      if (told) w.liveSessions().promptNotes.settle(ticket);
      else w.liveSessions().promptNotes.restore(ticket);
    },
    settleHandoff: (ticket, told) => w.liveSessions().links.settleHandoff(ticket, told),
    // A cron job's, a heartbeat's: no sole sender while it runs (passSender).
    beginUnsentTurn: (sessionKey) => {
      const id = w.turnScope.turnAudiences.beginUnsent(sessionKey);
      return () => w.turnScope.turnAudiences.endUnsent(sessionKey, id);
    },
    // What the owner and this session's sub-sessions said to each other,
    // read from the task table each time (so never replayed stale after a
    // restart) and marked seen only by a turn that completed.
    takeMirrorNote: (sessionKey) => w.wakes.takeMirrorNote(sessionKey),
    settleMirrorNote: (ticket, told) => {
      w.wakes.releaseMirror(ticket.key);
      if (told) agent.subsessions?.markMirrorSeen(ticket.upTo);
    },
    // A durable pending note: a reply the owner never got must still be
    // known to the next turn if the daemon restarts first.
    queueDeliveryFailureNote: (sessionKey, note, ownerOnly) => {
      const event = formatTomoEvent("errors", neutralizeTomoEventTags(note), { name: "delivery" });
      w.queuePendingNote(sessionKey, ownerOnly && isDmSessionKey(sessionKey) ? markOwnerAudience(event) : event);
    },
    runWithRetry: (req) => w.runWithRetry(req),
    mirrorMedia: (sessionKey, ref, path, opts) => mirrorMediaToWeb(w.getChannel("web"), sessionKey, ref, path, opts),
    appendAssistantTranscript: (sessionKey, content, channelName, correlation) =>
      w.deliveryRouting().appendAssistantRecord(sessionKey, content, channelName, correlation),
    queuePendingErrorNote: (sessionKey, visibleError) => w.pendingNotes.queueError(sessionKey, visibleError),
    startTurnTyping: (channel, chatId, passiveListen) => w.deliveryRouting().startTurnTyping(channel, chatId, passiveListen),
    isPrivateMemoryBarred: (sessionKey) => agent.isPrivateMemoryBarred(sessionKey),
    isAttachmentBarred: (sessionKey, path) => agent.isAttachmentBarred(sessionKey, path),
    delivery: w.delivery,
    undeliveredReplyAtTurnEnd: (sessionKey) => w.liveSessions().takeUndeliveredReply(sessionKey),
    requestRestate: (sessionKey, target) => w.backgroundTurns().restateUndeliveredReply(sessionKey, target),
    reportSuppressedError: (sessionKey, target, detail) => w.ownerNotices().reportSuppressedError(sessionKey, target, detail),
    recordTurnOutcome: (sessionKey, ok) => { if (ok) w.lastGoodTurnAt.set(sessionKey, Date.now()); },
  } satisfies AllDeps<TurnRunnerDeps, "blockRetryDelayMs">);
}

export interface LiveSessionsWiring {
  sessions: SessionStore;
  usageLedger: UsageLedger;
  runtime: ReturnType<typeof createSessionRuntime>;
  runningAgents: RunningAgentsLedger | undefined;
  mcpOAuthManager: McpOAuthManager;
  mcpAuthPrompts: McpAuthPrompts;
  sessionAccess: SessionAccess;
  deliveryRouting: DeliveryRouting;
  turnScope: TurnScope;
  contextNudger: ContextNudger;
  interruptedNotices: InterruptedAgentNotices;
  queuePendingNote: (sessionKey: string, note: string) => boolean;
  restarts: RestartCoordinator;
  promptVariantFor: (key: string) => PromptVariantNeed;
  handleToolResult: (key: string, toolName: string, content: unknown, isError: boolean, turn?: ReplyContext, call?: ShellCall) => void;
  backgroundTurns: () => BackgroundTurns;
}

/** The live session manager and the forced compactor it hands a full session to. */
export function buildLiveSessions(agent: Agent, w: LiveSessionsWiring): { liveSessionManager: LiveSessionManager; forceCompactor: ForceCompactor } {
  const { sessions, sessionAccess, mcpOAuthManager, mcpAuthPrompts, runningAgents } = w;
  const usage = sessionUsage(sessions, w.usageLedger);
  const liveSessionManager: LiveSessionManager = new LiveSessionManager({
    buildIdentityPrompt: () => buildIdentityPrompt({ subsessions: config.subsessions.enabled }),
    // As the prompt was built (session-prompt.ts): a full-access group's is the owner's.
    promptContextSnapshot: (key, { strict }) => promptContextSnapshot({ isGroup: isGroupSessionKey(key) && !promptIsOwners(key), strict, memoryView: groupMemoryView(key) }),
    promptVariant: (key) => w.promptVariantFor(key),
    ...w.runtime.live,
    ...usage.live,
    createInternalMcpServer: (key) => createTomoInternalMcpServer(agent, key),
    ...(runningAgents && config.interruptedAgentsAutoResume
      ? { resumeGate: (key: string, taskId: string) => runningAgents.gateResume(key, taskId) ?? null }
      : {}),
    // A sub-session gets no external MCP server (sdk-options.ts drops them
    // too): nothing is built for it, so no OAuth prompt is started for it.
    // Nor for one a group may not use.
    buildExternalMcpServers: async (key) => isTaskSessionKey(key) ? {} : mcpOAuthManager.buildServersWithAuth(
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
    buildGroupContext: (key) => groupContext(sessions, w.deliveryRouting, key),
    isOwnAudienceTurn: (key, agentId) => agent.isOwnAudienceTurn(key, agentId),
    // Checked again at injection: the batcher's check came before several awaits.
    refusesSteer: (key) => w.deliveryRouting.hasRoutedTurn(key),
    fullAccess: (key, agentId) => agent.fullAccessGroup(key, agentId) !== undefined,
    scopedCallerKey: (key, agentId) => agent.scopedCallerKey(key, agentId),
    soleSender: (key, callId) => agent.soleSender(key, callId),
    subagents: (key) => w.turnScope.subagentScope(key),
    // Is this agent id one of the session's resumable subagents from an
    // earlier process: its transcript is in the session's current SDK
    // conversation (cross-session-guard.ts)?
    subagentFromBefore: (key, agentId) => subagentTranscriptExists(config.sdkSessionsDir, sessions.getSdkSessionId(key), agentId),
    groupAccess: (key, groupKey, opts) => agent.barredGroupAccess(key, groupKey, opts),
    noteSandboxedCall: (key, text) => agent.permissionBroker.noteCall(key, text),
    handleMcpElicitation: (key, request) => mcpAuthPrompts.handleMcpElicitation(key, request),
    createUnownedTurnRequest: (key) => w.backgroundTurns().createUnownedTurnRequest(key),
    handleToolResult: (key, toolName, content, isError, turn, call) => {
      w.handleToolResult(key, toolName, content, isError, turn, call);
    },
    // End-of-turn restart fallback (see RestartCoordinator).
    handleTurnComplete: (key) => {
      w.restarts.handleTurnComplete(key);
    },
    onCompacted: (key) => w.contextNudger.noteCompacted(key),
    maybeNudgeCompact: (key, ctx = liveSessionManager.lastResult(key)) => w.contextNudger.maybeNudgeCompact(key, ctx),
    onContextOverflow: (key, reading, reason) => forceCompactor.maybeStart(key, reading, reason),
    refreshExternalMcpToken: (serverName) => mcpOAuthManager
      .refreshServerToken(serverName, config.mcpServers ?? {})
      .catch((err) => {
        log.warn({ serverName, err }, "MCP token refresh after an auth error failed");
        return "failed" as const;
      }),
    notifyOwner: (text) => agent.notifyOwner(text),
    recordMcpServerStates: (servers) =>
      writeMcpConnectionStatus(mcpConnectionStatusPath(config.tomoHome), { pid: process.pid, updatedAt: Date.now(), servers }),
  } satisfies AllDeps<LiveSessionManagerDeps, "resumeGate">);
  const forceCompactor = new ForceCompactor({
    hold: (key) => liveSessionManager.holdForForceCompact(key),
    quiesce: (hold, beforeClose) => liveSessionManager.quiesceForForceCompact(hold, beforeClose),
    markInterrupted: (key) => runningAgents ? runningAgents.markSessionInterrupted(key) : [],
    sessionClosed: (key) => runningAgents?.sessionClosed(key),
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
        boundProfile: () => liveSessionManager.boundProfile(key),
        onUsage: (u) => usage.recordSummary(key, u),
      }),
      signal,
    }),
    persistedWindow: (key) => sessions.getEntry(key)?.stats?.contextMax,
    queueNote: (key, note) => w.queuePendingNote(key, note),
    notifyOwner: (text) => agent.notifyOwner(text),
    groupTitle: (key) => sessions.getEntry(key)?.chatTitle,
    reportInterrupted: (key, records) => w.interruptedNotices.reportForceInterrupted(key, records),
    memoryPassSkipped: (days) => {
      const runs = new MemoryRuns({ dbPath: config.dbPath });
      for (const day of days) runs.skipped("pass", day, SKIP_FORCED_COMPACTION);
    },
  } satisfies AllDeps<ForceCompactorDeps, "now">);
  return { liveSessionManager, forceCompactor };
}

/** Group metadata for the system prompt; undefined for a non-group session. */
function groupContext(sessions: SessionStore, routing: DeliveryRouting, sessionKey: string): { chatTitle?: string; participants?: string[]; isPassive: boolean } | undefined {
  if (!isGroupSessionKey(sessionKey)) return undefined;
  const parsed = parseRawSessionKey(sessionKey);
  const entry = sessions.getEntry(sessionKey);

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
    isPassive: parsed ? routing.isPassiveListenGroup(parsed.channelName, parsed.chatId) : false,
  };
}

/** The OpenCode runtime's host. Its tool catalog is the owner's: each name once, shared names with the owner's schema, which also accepts task inputs. */
export function buildOpencodeHost(agent: Agent, router: () => OwnerRouter): OpencodeHostService {
  return new OpencodeHostService({
    catalog: () => {
      const owner = router().ownerSessionKey();
      if (!owner) return [];
      const tools = new Map<string, RuntimeTool>();
      for (const tool of [...buildTomoInternalTools(agent, owner), ...ownerTaskToolCatalog(agent)]) {
        if (!tools.has(tool.name)) tools.set(tool.name, tool);
      }
      return [...tools.values()];
    },
    onContextBroken: (broken) => {
      void agent.notifyOwner(opencodeContextNotice(broken)).catch((err) => log.warn({ err }, "Could not tell the owner about a broken OpenCode context record"));
    },
  });
}

export interface SubsessionsWiring {
  sessions: SessionStore;
  router: OwnerRouter;
  usageLedger: UsageLedger;
  quotaGate: QuotaGateReader;
  turnRunner: TurnRunner;
  liveSessionManager: LiveSessionManager;
  pendingNotesQueue: PendingNotesQueue;
  wakes: SubsessionWakes;
  runtime: ReturnType<typeof createSessionRuntime>;
  sessionAccess: SessionAccess;
  deliveryRouting: DeliveryRouting;
  backgroundTurns: BackgroundTurns;
  isStopping: () => boolean;
  enqueueForSession: <T>(key: string, task: () => Promise<T>) => Promise<T>;
  queuePendingNote: (sessionKey: string, note: string) => boolean;
}

/** Sub-sessions: the service, its backends and the web Tasks rail (agent/subsessions/wiring.ts). */
export function buildSubsessionWiring(agent: Agent, w: SubsessionsWiring): SubsessionWiring {
  return new SubsessionWiring({
    sessions: w.sessions,
    router: w.router,
    usageLedger: w.usageLedger,
    quotaGate: w.quotaGate,
    turnRunner: w.turnRunner,
    liveSessionManager: w.liveSessionManager,
    pendingNotesQueue: w.pendingNotesQueue,
    wakes: w.wakes,
    opencodeTasks: w.runtime.tasks,
    taskScopeIsGroup: (key) => w.sessionAccess.taskScopeIsGroup(key),
    parentKeyOf: (taskKey) => agent.subsessions?.parentKeyOf(taskKey),
    enqueueForSession: w.enqueueForSession,
    resolveDeliveryTargetForSession: (sessionKey, source) => w.deliveryRouting.resolveDeliveryTargetForSession(sessionKey, source),
    notifyOwner: (text) => agent.notifyOwner(text),
    queuePendingNote: w.queuePendingNote,
    runRelayTurn: (body, parentKey, turnKind, taskId) => w.backgroundTurns.processContinuity(body, parentKey, undefined, turnKind, "task-relay", taskId).then(() => {}),
    hasBackgroundWork: (key) => agent.hasBackgroundWork(key),
    isStopping: w.isStopping,
  } satisfies AllDeps<SubsessionWiringDeps>);
}

export interface SessionRuntimeWiring {
  sessions: SessionStore;
  router: OwnerRouter;
  host: OpencodeHostService;
  overrides: ReadonlyMap<string, string>;
  subsessionWiring: () => SubsessionWiring;
}

/** The runtime selection policy model pickers, task admission and live sessions share (agent/session-runtime.ts). */
export function buildSessionRuntime(agent: Agent, w: SessionRuntimeWiring): ReturnType<typeof createSessionRuntime> {
  return createSessionRuntime({
    sessions: w.sessions,
    router: w.router,
    host: w.host,
    overrides: w.overrides,
    subsessions: () => agent.subsessions,
    subsessionContext: (key) => w.subsessionWiring().subsessionContext(key),
    tools: (key) => buildTomoInternalTools(agent, key),
    barred: (key) => agent.isPrivateMemoryBarred(key),
    handleCronMessage: (message, key, options) => agent.handleCronMessage(message, key, options),
  } satisfies AllDeps<SessionRuntimeDeps>);
}
