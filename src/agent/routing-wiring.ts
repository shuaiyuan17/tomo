/**
 * How the Agent builds where its words go and who may see what: owner
 * notices, session access, delivery routing, the router's summon hooks, and
 * proactive sends. Part of the Agent's constructor, in its own file: `agent`
 * is the instance under construction, read only at call time (tests stub and
 * spy on its methods), and every `() => …` getter reads a collaborator the
 * constructor has not built yet.
 */
import type { Agent } from "../agent.js";
import type { AllDeps } from "../all-deps.js";
import type { Channel } from "../channels/types.js";
import { config } from "../config.js";
import { ownerT } from "../i18n/index.js";
import { log } from "../logger.js";
import { resolveGroupPolicy } from "../permissions/group-policy.js";
import type { GroupSandboxReload } from "../permissions/sandbox-reload.js";
import type { OwnerRouter } from "../router.js";
import type { SessionStore } from "../sessions/index.js";
import { formatTomoEvent, neutralizeTomoEventTags } from "../tomo-event.js";
import { seesAllMemory } from "../workspace/memory-index.js";
import { createCredentialBroker, createPermissionBroker, type CredentialBrokerWiringDeps, type PermissionBrokerWiringDeps } from "./broker-wiring.js";
import { DeliveryRouting, type DeliveryRoutingDeps } from "./delivery-routing.js";
import type { Doorbell } from "./doorbell.js";
import type { OwnerErrorNotifier } from "./owner-error-notice.js";
import { OwnerNotices } from "./owner-notices.js";
import { ProactiveSendService, type ProactiveSendDeps } from "./proactive-send.js";
import { SessionAccess, type SessionAccessDeps } from "./session-access.js";
import { mirrorMediaToWeb } from "./turn-wiring.js";
import type { TurnRunner } from "./turn-runner.js";
import type { TurnScope } from "./turn-scope.js";

export interface RoutingWiring {
  sessions: SessionStore;
  router: OwnerRouter;
  turnScope: TurnScope;
  turnRunner: TurnRunner;
  sandboxReload: GroupSandboxReload;
  doorbell: Doorbell;
  ownerErrorNotifier: OwnerErrorNotifier;
  lastGoodTurnAt: Map<string, number>;
  isStopping: () => boolean;
  getChannel: (name: string) => Channel | undefined;
  /** Through the Agent instance at call time, like every pending note. */
  queuePendingNote: (sessionKey: string, note: string) => boolean;
}

/** Owner notices, session access and delivery routing; also sets the router's summon hooks. */
export function buildRouting(agent: Agent, w: RoutingWiring) {
  const { sessions, router, turnScope, sandboxReload, doorbell, getChannel } = w;
  const ownerNotices = new OwnerNotices({
    sessions,
    router,
    getChannel,
    isStopping: w.isStopping,
    lastGoodTurnAt: w.lastGoodTurnAt,
    ownerErrorNotifier: w.ownerErrorNotifier,
    routeNotice: (target) => doorbell.route(target),
    recordNotice: (text, channelName) => {
      const key = router.ownerSessionKey();
      if (!key) throw new Error("no owner session to record the notice in");
      sessions.append(key, { role: "assistant", content: `[proactive] ${text}`, channel: channelName, timestamp: Date.now() });
    },
  });
  const sessionAccess = new SessionAccess({
    scope: turnScope,
    sandboxReload,
    permissionBroker: () => agent.permissionBroker,
    parentKeyOf: (taskKey) => agent.subsessions?.parentKeyOf(taskKey),
    sessions,
    isAllowed: (channelName, chatId) => router.isAllowed(channelName, chatId),
    sendNotification: (text) => agent.sendNotification(text),
    notifyOwner: (text) => agent.notifyOwner(text),
  } satisfies AllDeps<SessionAccessDeps>);
  const deliveryRouting = new DeliveryRouting({
    router,
    sessions,
    doorbell,
    getChannel,
    ownerPrivateChat: () => ownerNotices.ownerPrivateChat(),
    hasUserTurnInFlight: (key) => w.turnRunner.hasUserTurnInFlight(key),
    liveAudiences: (key) => turnScope.turnAudiences.liveAudiences(key),
  } satisfies AllDeps<DeliveryRoutingDeps>);
  // A group whose policy limits the memory it sees is not summoned (commands.ts /summon), also when that came later.
  router.summonAllowed = (groupKey) => { sandboxReload.refresh(); return seesAllMemory(resolveGroupPolicy(groupKey, config).barred.memory); };
  // A summon lapsed from inactivity (lazy-detected by the router). The dm
  // session is always told, so its "summoned" context is cleared; the group
  // hears of it only when the lapse was caught while routing a real group
  // message (`notifyGroup`), not on a read from `/summon`, `/status` or
  // `/dismiss`.
  router.onSummonExpired = (channelName, chatId, identity, notifyGroup) => {
    const rawKey = `${channelName}:${chatId}`;
    const groupLabel = sessions.getEntry(rawKey)?.chatTitle ?? rawKey;
    w.queuePendingNote(
      `dm:${identity}`,
      formatTomoEvent(
        "summon-expired",
        `Your summon into the group "${neutralizeTomoEventTags(groupLabel)}" expired after inactivity — its messages no longer reach this session; the group's own Tomo session has taken back over.`,
        { name: rawKey },
      ),
    );
    if (!notifyGroup) return;
    const channel = getChannel(channelName);
    if (!channel) return;
    channel.send({ chatId, text: ownerT("notices")("group.summonExpired") })
      .catch((err) => log.warn({ err, channel: channelName, chatId }, "Could not post summon expiry notice"));
  };
  return { ownerNotices, sessionAccess, deliveryRouting };
}

export interface ProactiveSendWiring {
  sessions: SessionStore;
  router: OwnerRouter;
  doorbell: Doorbell;
  deliveryRouting: DeliveryRouting;
  getChannel: (name: string) => Channel | undefined;
  queuePendingNote: (sessionKey: string, note: string) => boolean;
}

/** send_message and its siblings (agent/proactive-send.ts). */
export function buildProactiveSend(agent: Agent, w: ProactiveSendWiring): ProactiveSendService {
  const { sessions, router, doorbell, deliveryRouting } = w;
  return new ProactiveSendService({
    isPermissionPrompt: (channel, chatId, id) => agent.permissionBroker.isPermissionPrompt(channel, chatId, id),
    getChannel: w.getChannel,
    isPrivateMemoryBarred: (sessionKey) => agent.isPrivateMemoryBarred(sessionKey),
    isAttachmentBarred: (sessionKey, path) => agent.isAttachmentBarred(sessionKey, path),
    getSummonedIdentity: (channelName, chatId) => router.getSummonedIdentity(channelName, chatId),
    dmReplyTarget: (sessionKey) => router.dmReplyTarget(sessionKey),
    sessionReplyTarget: (sessionKey) => router.sessionReplyTarget(sessionKey),
    appendAssistantTranscript: (sessionKey, content, channelName, correlation) => {
      sessions.append(sessionKey, {
        role: "assistant",
        ...correlation,
        content,
        channel: channelName,
        timestamp: Date.now(),
      });
    },
    mirrorMedia: (sessionKey, ref, path) => mirrorMediaToWeb(w.getChannel("web"), sessionKey, ref, path),
    cancelPing: (channel, chatId) => doorbell.cancel(channel, chatId),
    isPing: (text) => doorbell.isPing(text),
    routeOwnerSend: (sessionKey, callerKey, target, named) =>
      !named && deliveryRouting.isProactiveToOwner(callerKey) ? deliveryRouting.routeProactive(sessionKey, target) : target,
    setChatTitle: (sessionKey, title) => sessions.setChatTitle(sessionKey, title),
    listActiveEntries: () => sessions.listActiveEntries(),
    queuePendingNote: w.queuePendingNote,
    runDelegateTurn: (systemMsg, sessionKey, deliveryTarget, audiences) =>
      agent.handleCronMessage(systemMsg, sessionKey, {
        usageSource: "delegate",
        ...(deliveryTarget ? { deliveryTarget } : {}),
        ...(audiences ? { audiences } : {}),
      }),
  } satisfies AllDeps<ProactiveSendDeps>);
}

export interface BrokersWiring {
  sessions: SessionStore;
  router: OwnerRouter;
  turnScope: TurnScope;
  sessionAccess: SessionAccess;
  ownerNotices: OwnerNotices;
  sandboxReload: GroupSandboxReload;
  getChannel: (name: string) => Channel | undefined;
}

/** The credential broker (null unless `credentialBroker.enabled`) and the permission broker (agent/broker-wiring.ts). */
export function buildBrokers(agent: Agent, w: BrokersWiring) {
  const { router, getChannel } = w;
  const credentialBroker = createCredentialBroker({
    isOwnerSender: (channelName, senderId) => router.isOwnerSender(channelName, senderId),
    getChannel,
    handleCronMessage: (message, sessionKey, options) => agent.handleCronMessage(message, sessionKey, options),
    sendNotification: (text) => agent.sendNotification(text),
  } satisfies AllDeps<CredentialBrokerWiringDeps>);
  const permissionBroker = createPermissionBroker({
    assess: (groupKey, sessionKey, path, access) => w.sessionAccess.assessPermission(groupKey, sessionKey, path, access),
    ownerChat: () => w.ownerNotices.ownerPrivateChat(),
    isOwnerSender: (channelName, senderId) => router.isOwnerSender(channelName, senderId),
    getChannel,
    sandboxReload: w.sandboxReload,
    handleCronMessage: (message, sessionKey, options) => agent.handleCronMessage(message, sessionKey, options),
    turnAudiences: () => w.turnScope.turnAudiences,
    groupTitle: (groupKey) => w.sessions.getEntry(groupKey)?.chatTitle,
  } satisfies AllDeps<PermissionBrokerWiringDeps>);
  return { credentialBroker, permissionBroker };
}
