import { join } from "node:path";
import type { AllDeps } from "../all-deps.js";
import type { Channel } from "../channels/types.js";
import { config, CONFIG_BACKUP_PATH, CONFIG_PATH } from "../config.js";
import { CredentialBroker, type BrokerDeps } from "../credentials/broker.js";
import { captureChannelFor } from "../credentials/capture.js";
import { BrokerStateFile, KeychainBackend } from "../credentials/store.js";
import { log } from "../logger.js";
import { PermissionBroker, PermissionLedger, permissionLedgerPath, type PermissionBrokerDeps, type PermissionRequestView } from "../permissions/broker.js";
import { findGrant, grantForRequest, newGrantId, persistGroupGrant, revokeGroupGrant } from "../permissions/config-grants.js";
import type { GroupSandboxReload } from "../permissions/sandbox-reload.js";
import type { OwnerRouter } from "../router.js";
import type { SessionStore } from "../sessions/index.js";
import { isGroupSessionKey, replyTargetFromRawSessionKey } from "../sessions/keys.js";
import { formatTomoEvent, neutralizeTomoEventTags } from "../tomo-event.js";
import type { BackgroundTurns } from "./background-turns.js";
import type { Doorbell } from "./doorbell.js";
import type { OwnerNotices } from "./owner-notices.js";
import type { SessionAccess } from "./session-access.js";
import type { TurnScope } from "./turn-scope.js";

/**
 * The two brokers: the credential broker (`request_credential`) and the
 * permission broker (`request_permission`). The brokers own their state;
 * this module only says where an answer turn goes and whom it is scoped to.
 */

/** What both brokers reach. */
interface BrokerParts {
  router: Pick<OwnerRouter, "isOwnerSender">;
  getChannel: (name: string) => Channel | undefined;
  backgroundTurns: Pick<BackgroundTurns, "handleCronMessage">;
}

/** The broker when `credentialBroker.enabled`, else null. */
export function createCredentialBroker(parts: BrokerParts & { ownerNotices: Pick<OwnerNotices, "sendNotification">; doorbell: Pick<Doorbell, "routes"> }): CredentialBroker | null {
  const { router, getChannel, backgroundTurns, ownerNotices, doorbell } = parts;
  if (!config.credentialBroker?.enabled) return null;
  const broker = new CredentialBroker({
    backend: new KeychainBackend(),
    stateFile: new BrokerStateFile(join(config.tomoHome, "data", "credentials", "state.json")),
    isOwnerSender: (channelName, senderId) => router.isOwnerSender(channelName, senderId),
    // Asked where the turn came in on: iMessage, Telegram, or the web card.
    captureChannel: (origin) => captureChannelFor(getChannel(origin.channelName), origin.chatId),
    notifySession: (sessionKey, body, origin) => {
      // The answer turn replies in the chat the request was asked in, never
      // routed to the app (agent/doorbell.ts): the owner is there, mid-request.
      // A request asked on the web card has no chat to pin: it is the app already.
      // With the doorbell off nothing is pinned.
      const pinned = doorbell.routes() && origin.channel !== "web" ? { deliveryTarget: { channelName: origin.channel, chatId: origin.chatId } } : {};
      backgroundTurns.handleCronMessage(formatTomoEvent("credential", neutralizeTomoEventTags(body), { name: "result" }), sessionKey, { showTyping: false, ...pinned })
        .catch((err) => log.error({ err, sessionKey }, "Credential result turn failed to queue"));
    },
    // Deferred: the first load runs while the Agent is built, before any channel
    // is added, and the notice would have nowhere to go.
    notifyOwner: (text) => {
      setTimeout(() => {
        ownerNotices.sendNotification(text).catch((err) => log.warn({ err }, "Could not tell the owner about credential redaction"));
      }, 15_000).unref?.();
    },
  } satisfies AllDeps<BrokerDeps, "now" | "timeoutMs">);
  void broker.primeRedaction();
  return broker;
}

function grantTarget() {
  return { configPath: CONFIG_PATH, backupPath: CONFIG_BACKUP_PATH, live: config };
}

/** The permission broker, always on: it only acts when a group turn calls `request_permission`. */
export function createPermissionBroker(parts: BrokerParts & {
  sessionAccess: Pick<SessionAccess, "assessPermission">;
  ownerNotices: Pick<OwnerNotices, "ownerPrivateChat">;
  sandboxReload: Pick<GroupSandboxReload, "refresh">;
  turnScope: Pick<TurnScope, "turnAudiences">;
  sessions: Pick<SessionStore, "getEntry">;
}): PermissionBroker {
  const { router, getChannel, backgroundTurns, sessionAccess, ownerNotices, sandboxReload, turnScope, sessions } = parts;
  return new PermissionBroker({
    ledger: new PermissionLedger(permissionLedgerPath(config.tomoHome)),
    workspaceDir: config.workspaceDir,
    assess: (groupKey, sessionKey, path, access) => sessionAccess.assessPermission(groupKey, sessionKey, path, access),
    /**
     * The group's own chat for a permission request's one line (the owner may
     * answer by replying to it): a group key whose channel is running.
     */
    groupChat: (groupKey) => {
      if (!isGroupSessionKey(groupKey)) return undefined;
      const target = replyTargetFromRawSessionKey(groupKey);
      const channel = target && getChannel(target.channelName);
      return channel && target ? { channel, chatId: target.chatId } : undefined;
    },
    ownerChat: () => ownerNotices.ownerPrivateChat(),
    card: () => {
      const web = getChannel("web") as (Channel & { permissionSurfaceReady?(): boolean; publishPermissionRequests?: (r: PermissionRequestView[]) => void }) | undefined;
      return web?.permissionSurfaceReady?.() && typeof web.publishPermissionRequests === "function"
        ? { publish: (requests) => web.publishPermissionRequests!(requests) } : undefined;
    },
    isOwnerSender: (channelName, senderId) => router.isOwnerSender(channelName, senderId),
    // Both write on top of the file as the owner last saved it: an edit not looked at yet counts first.
    persistAlways: (groupKey, access, path, grant) => {
      sandboxReload.refresh();
      return persistGroupGrant(groupKey, access, path, grantTarget(), { ...grant, at: new Date().toISOString() });
    },
    newGrantId: () => newGrantId(config),
    findGrant: (grantId) => {
      const found = findGrant(config, grantId);
      return found ? { groupKey: found.groupKey, path: found.grant.path } : undefined;
    },
    grantForRequest: (requestId) => grantForRequest(config, requestId)?.grantId,
    revokeAlways: (groupKey, path) => {
      sandboxReload.refresh();
      return revokeGroupGrant(groupKey, path, grantTarget());
    },
    notifySession: (sessionKey, groupKey, outcome, body, onTurnBegin, otherGroups) => {
      // Registered with the group as its audience, so a summoned group's
      // answer turn stays scoped to that group; its turn id is handed back
      // so an Allow once binds to this one turn (PermissionBroker.withOnceGrants).
      // The body carries what the group's agent asked for and what the allowed call returned.
      backgroundTurns.handleCronMessage(formatTomoEvent("permission", neutralizeTomoEventTags(body), { name: outcome }), sessionKey,
        { showTyping: false, audiences: [groupKey, ...(otherGroups ?? [])], ...(onTurnBegin ? { onTurnBegin } : {}) })
        .catch((err) => log.error({ err, sessionKey }, "Permission result turn failed to queue"));
    },
    liveTurnIds: (sessionKey) => turnScope.turnAudiences.liveTurnIds(sessionKey),
    isTurnLive: (id) => turnScope.turnAudiences.isLive(id),
    groupTitle: (groupKey) => sessions.getEntry(groupKey)?.chatTitle,
  } satisfies AllDeps<PermissionBrokerDeps, "now" | "timeoutMs">);
}
