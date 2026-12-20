/**
 * How the Agent builds what carries a message to its turn: the inbound
 * dispatcher, the inbound and background turns, and what replays or wakes
 * them after a restart. Part of the Agent's constructor, in its own file:
 * `agent` is the instance under construction, read only at call time (tests
 * stub and spy on its methods), and every `() => …` getter in the wiring
 * objects reads a collaborator the constructor has not built yet.
 */
import type { Agent } from "../agent.js";
import type { AllDeps } from "../all-deps.js";
import type { Channel } from "../channels/types.js";
import { config } from "../config.js";
import { ownerT } from "../i18n/index.js";
import type { McpOAuthManager } from "../mcp/oauth.js";
import type { GroupSandboxReload } from "../permissions/sandbox-reload.js";
import type { OwnerRouter } from "../router.js";
import type { SessionStore } from "../sessions/index.js";
import { isGroupSessionKey, parseRawSessionKey } from "../sessions/keys.js";
import type { PauseStore } from "../sessions/pause-store.js";
import type { VoiceReplier } from "../voice/reply.js";
import { BackgroundTurns, type BackgroundTurnsDeps } from "./background-turns.js";
import type { BlockedInboundLog } from "./blocked-inbound-log.js";
import type { ChatCommandHandler } from "./commands.js";
import type { ContextNudger } from "./context-nudger.js";
import { DeferredGroupTurns, DeferredTurnStore } from "./deferred-group-turns.js";
import type { DeliveryPipeline } from "./delivery-pipeline.js";
import type { DeliveryRouting } from "./delivery-routing.js";
import type { DurableInbox } from "./durable-inbox.js";
import type { GroupBudget } from "./group-budget.js";
import { InboundDispatcher, type InboundDispatcherDeps } from "./inbound-dispatcher.js";
import { InboxReplay } from "./inbound-replay.js";
import { InboundTurns, type InboundTurnsDeps } from "./inbound-turns.js";
import { InterruptedAgentNotices } from "./interrupted-agent-notices.js";
import type { LiveSessionManager } from "./live-session-manager.js";
import type { OwnerNotices } from "./owner-notices.js";
import type { PendingNotesQueue } from "./pending-notes-queue.js";
import type { ProactiveSendService } from "./proactive-send.js";
import type { RunningAgentsLedger } from "./running-agents-ledger.js";
import type { SessionAccess } from "./session-access.js";
import type { SessionQueue } from "./session-queue.js";
import { TaskOwnerRouting } from "./subsessions/owner-routing.js";
import { SubsessionWakes } from "./subsessions/wakes.js";
import type { TurnRunner } from "./turn-runner.js";
import type { TurnScope } from "./turn-scope.js";

/** How long a group's turn waits for the owner's session when `inboxReplayMaxAgeMinutes` is 0 (which only turns off replay). */
const DEFAULT_DEFERRED_MAX_MINUTES = 360;

export interface RecoveryWiring {
  sessionQueue: SessionQueue;
  isStopping: () => boolean;
  getChannel: (name: string) => Channel | undefined;
  sessions: () => SessionStore;
  router: () => OwnerRouter;
  inbox: () => DurableInbox | undefined;
  runningAgents: () => RunningAgentsLedger | undefined;
  pendingNotes: () => PendingNotesQueue;
  /** Through the Agent instance at call time, like every pending note. */
  queuePendingNote: (sessionKey: string, note: string) => boolean;
  liveSessions: () => LiveSessionManager;
  deliveryRouting: () => DeliveryRouting;
  inboundDispatcher: () => InboundDispatcher;
  backgroundTurns: () => BackgroundTurns;
}

/** What waits for, replays or wakes a session's turns: deferred group turns, the inbox replay, interrupted-agent notices, sub-session wakes. */
export function buildRecovery(agent: Agent, w: RecoveryWiring) {
  const enqueue = <T>(key: string, task: () => Promise<T>): Promise<T> => w.sessionQueue.enqueue(key, task);
  /** Group turns waiting until the owner's session can be reloaded without their private context. */
  const deferredTurns = new DeferredGroupTurns({
    readiness: (key) => w.liveSessions().sharedTurnReadiness(key),
    requeue: (key, turns, done) => w.inboundDispatcher().requeueDeferredTurns(key, turns, done),
    tellWaiting: (_key, turns, never) => agent.notifyOwner(never
      ? ownerT("notices")("group.waitingOwnerModel", w.inboundDispatcher().deferredTurnsLabel(turns))
      : ownerT("notices")("group.waitingOwner", w.inboundDispatcher().deferredTurnsLabel(turns))),
    giveUp: (key, turns) => w.inboundDispatcher().giveUpDeferredTurns(key, turns),
    maxWaitMs: () => (config.inboxReplayMaxAgeMinutes || DEFAULT_DEFERRED_MAX_MINUTES) * 60_000,
    store: new DeferredTurnStore(config.dbPath),
  });
  /** Mirror notes and the silent turns that wake a session for its tasks' notes. */
  const taskRouting = new TaskOwnerRouting({
    subsessions: () => agent.subsessions,
    router: w.router,
    inbox: w.inbox,
    dispatchInbound: (channel, message, resolution, inboxId) => w.inboundDispatcher().dispatchInbound(channel, message, resolution, inboxId),
  });
  const inboxReplay = new InboxReplay({
    inbox: w.inbox,
    router: w.router,
    taskRouting: () => taskRouting,
    pendingNotesQueue: w.pendingNotes,
    getChannel: w.getChannel,
    queuePendingNote: w.queuePendingNote,
    dispatchInbound: (channel, message, resolution, inboxId, recorded) => w.inboundDispatcher().dispatchInbound(channel, message, resolution, inboxId, recorded),
    keepWaiting: (channel, message, resolution, inboxId, since) => {
      deferredTurns.add(resolution.sessionKey, {
        kind: "inbound", since, items: [{ channel, message, resolution, inboxId, userRecorded: true, deferredSince: since }],
        passive: w.deliveryRouting().isPassiveListenGroup(channel.name, message.chatId),
      }, false);
    },
    groupMessagesGivenUp: (key, messages, channelName) =>
      w.inboundDispatcher().tellDeferredGivenUp(key, [...new Set(messages.map((m) => `${channelName}:${m.chatId}`))], messages.length, []),
    recordInboundItems: (pending, marker) => w.inboundDispatcher().recordInboundItems(pending, marker),
    notifyOwner: (text) => agent.notifyOwner(text),
  });
  const interruptedNotices = new InterruptedAgentNotices({
    runningAgents: w.runningAgents,
    sessions: w.sessions,
    pendingNotesQueue: w.pendingNotes,
    queuePendingNote: w.queuePendingNote,
    enqueueForSession: enqueue,
    processContinuity: (prompt, key, audiences, turnKind, usageSource) => w.backgroundTurns().processContinuity(prompt, key, audiences, turnKind, usageSource).then(() => {}),
    notifyOwner: (text) => agent.notifyOwner(text),
  });
  const wakes = new SubsessionWakes({
    enqueue,
    subsessions: () => agent.subsessions,
    isStopping: w.isStopping,
    isOwnAudienceTurn: (key) => agent.isOwnAudienceTurn(key),
    listActiveEntries: () => w.sessions().listActiveEntries(),
    runRelayTurn: (prompt, key, turnKind) => w.backgroundTurns().processContinuity(prompt, key, undefined, turnKind, "task-relay").then(() => {}),
  });
  return { deferredTurns, taskRouting, inboxReplay, interruptedNotices, wakes };
}

export interface InboundTurnsWiring {
  sessionQueue: SessionQueue;
  sessions: SessionStore;
  router: OwnerRouter;
  pauses: PauseStore;
  blockedInbound: BlockedInboundLog;
  deferredTurns: DeferredGroupTurns;
  taskRouting: TaskOwnerRouting;
  turnScope: TurnScope;
  sessionAccess: SessionAccess;
  deliveryRouting: DeliveryRouting;
  delivery: DeliveryPipeline;
  turnRunner: TurnRunner;
  liveSessionManager: LiveSessionManager;
  contextNudger: ContextNudger;
  mcpOAuthManager: McpOAuthManager;
  groupBudget: GroupBudget;
  sandboxReload: GroupSandboxReload;
  queuePendingNote: (sessionKey: string, note: string) => boolean;
  ownerNotices: OwnerNotices;
  proactive: ProactiveSendService;
  commands: ChatCommandHandler;
  inbox: () => DurableInbox | undefined;
  isStopping: () => boolean;
  voiceReplier: () => VoiceReplier | undefined;
  firstChannel: () => Channel | undefined;
  getChannel: (name: string) => Channel | undefined;
}

/** The inbound dispatcher and the user and background turns it hands work to. */
export function buildInboundTurns(agent: Agent, w: InboundTurnsWiring) {
  const { router, sessions, turnScope, deliveryRouting, turnRunner, deferredTurns, groupBudget, sandboxReload, ownerNotices } = w;
  const enqueueForSession = <T>(key: string, task: () => Promise<T>): Promise<T> => w.sessionQueue.enqueue(key, task);
  const inboundDispatcher: InboundDispatcher = new InboundDispatcher({
    router,
    sessions,
    pauses: w.pauses,
    blockedInbound: w.blockedInbound,
    deferredTurns,
    turnScope,
    deliveryRouting,
    liveSessionManager: w.liveSessionManager,
    mcpOAuthManager: w.mcpOAuthManager,
    taskRouting: w.taskRouting,
    inboundTurns: () => inboundTurns,
    backgroundTurns: () => backgroundTurns,
    credentialBroker: () => agent.credentialBroker,
    permissionBroker: () => agent.permissionBroker,
    inbox: w.inbox,
    hasSubsessions: () => agent.subsessions !== undefined,
    isOwnAudienceTurn: (key) => agent.isOwnAudienceTurn(key),
    isStopping: w.isStopping,
    isRestoring: () => w.commands.isRestoring,
    enqueueForSession,
    queuePendingNote: w.queuePendingNote,
    notifyOwner: (text) => agent.notifyOwner(text),
  } satisfies AllDeps<InboundDispatcherDeps>);
  const inboundTurns: InboundTurns = new InboundTurns({
    scope: turnScope,
    routing: deliveryRouting,
    turnRunner,
    router,
    sessions,
    deferredTurns,
    groupBudget,
    sandboxReload,
    isRestoring: () => w.commands.isRestoring,
    activateGroup: (channel, chatId) => inboundDispatcher.activateGroup(channel, chatId),
    // `text`: the message's words as its transcript line has them (formatGroupText), for react_to_message's Target.
    recordLatestInboundMessage: (key, channel, message, text) => w.proactive.recordLatestInboundMessage(key, channel, message, text),
    appendInboundUser: (key, channel, message, content, opts) => inboundDispatcher.appendInboundUser(key, channel, message, content, opts),
    deferInbound: (key, items, refused) => inboundDispatcher.deferInbound(key, items, refused),
    voiceReplier: w.voiceReplier,
    ownerNoticeTarget: (sessionKey, turnKind, groupKey) => ownerNotices.ownerNoticeTarget(sessionKey, turnKind, groupKey),
    notifyOwner: (text) => agent.notifyOwner(text),
    groupLabels: (groups) => inboundDispatcher.groupLabels(groups),
  } satisfies AllDeps<InboundTurnsDeps>);
  const backgroundTurns: BackgroundTurns = new BackgroundTurns({
    scope: turnScope,
    access: w.sessionAccess,
    routing: deliveryRouting,
    turnRunner,
    delivery: w.delivery,
    router,
    sessions,
    deferredTurns,
    groupBudget,
    sandboxReload,
    subsessions: () => agent.subsessions,
    enqueueForSession,
    // Active summon owner for a raw group-session key, without extending the
    // inactivity clock (cron/restart work is not fresh group traffic).
    summonedDmKeyForGroupSession: (key) => {
      if (!isGroupSessionKey(key)) return undefined;
      const parsed = parseRawSessionKey(key);
      if (!parsed) return undefined;
      const identity = router.getSummonedIdentity(parsed.channelName, parsed.chatId);
      return identity ? `dm:${identity}` : undefined;
    },
    firstChannel: w.firstChannel,
    getChannel: w.getChannel,
    maybeNudgeCompact: (key) => w.contextNudger.maybeNudgeCompact(key, w.liveSessionManager.lastResult(key)),
    ownerNoticeTarget: (sessionKey, turnKind, groupKey) => ownerNotices.ownerNoticeTarget(sessionKey, turnKind, groupKey),
    reportSuppressedError: (sessionKey, target, detail) => ownerNotices.reportSuppressedError(sessionKey, target, detail),
    handleCronMessage: (message, sessionKey, options) => agent.handleCronMessage(message, sessionKey, options),
  } satisfies AllDeps<BackgroundTurnsDeps>);
  return { inboundDispatcher, inboundTurns, backgroundTurns };
}
