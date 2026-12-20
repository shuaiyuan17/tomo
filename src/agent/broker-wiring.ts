import { join } from "node:path";
import type { Channel } from "../channels/types.js";
import { config, CONFIG_BACKUP_PATH, CONFIG_PATH } from "../config.js";
import { CredentialBroker } from "../credentials/broker.js";
import { captureChannelFor } from "../credentials/capture.js";
import { BrokerStateFile, KeychainBackend } from "../credentials/store.js";
import type { OwnerText } from "../i18n/index.js";
import { log } from "../logger.js";
import { PermissionBroker, PermissionLedger, permissionLedgerPath, type PermissionBrokerDeps, type PermissionRequestView } from "../permissions/broker.js";
import { findGrant, grantForRequest, newGrantId, persistGroupGrant, revokeGroupGrant } from "../permissions/config-grants.js";
import type { GroupSandboxReload } from "../permissions/sandbox-reload.js";
import { isGroupSessionKey, replyTargetFromRawSessionKey } from "../sessions/keys.js";
import { formatTomoEvent, neutralizeTomoEventTags } from "../tomo-event.js";
import type { CronTurnOptions } from "./agent-turn-types.js";
import type { TurnAudienceRegistry } from "./audience.js";

/**
 * How the two brokers reach the rest of the agent: the credential broker
 * (`request_credential`) and the permission broker (`request_permission`).
 * Each is built once by Agent; the brokers own their state, this module only
 * says where an answer turn goes and whom it is scoped to.
 */

export interface CredentialBrokerWiringDeps {
  isOwnerSender: (channelName: string, senderId: string | undefined) => boolean;
  getChannel: (name: string) => Channel | undefined;
  handleCronMessage: (message: string, sessionKey: string, options: CronTurnOptions) => Promise<boolean>;
  sendNotification: (text: OwnerText) => Promise<void>;
}

/** The broker when `credentialBroker.enabled`, else null. */
export function createCredentialBroker(deps: CredentialBrokerWiringDeps): CredentialBroker | null {
  if (!config.credentialBroker?.enabled) return null;
  const broker = new CredentialBroker({
    backend: new KeychainBackend(),
    stateFile: new BrokerStateFile(join(config.tomoHome, "data", "credentials", "state.json")),
    isOwnerSender: (channelName, senderId) => deps.isOwnerSender(channelName, senderId),
    // Asked where the turn came in on: iMessage, Telegram, or the web card.
    captureChannel: (origin) => captureChannelFor(deps.getChannel(origin.channelName), origin.chatId),
    notifySession: (sessionKey, body, origin) => {
      // The answer turn replies in the chat the request was asked in, never
      // routed to the app (agent/doorbell.ts): the owner is there, mid-request.
      // A request asked on the web card has no chat to pin: it is the app already.
      // With the doorbell off nothing is pinned.
      const pinned = config.proactiveDelivery !== "chat" && origin.channel !== "web" ? { deliveryTarget: { channelName: origin.channel, chatId: origin.chatId } } : {};
      deps.handleCronMessage(formatTomoEvent("credential", neutralizeTomoEventTags(body), { name: "result" }), sessionKey, { showTyping: false, ...pinned })
        .catch((err) => log.error({ err, sessionKey }, "Credential result turn failed to queue"));
    },
    // Deferred: the first load runs in Agent's constructor, before any channel
    // is added, and the notice would have nowhere to go.
    notifyOwner: (text) => {
      setTimeout(() => {
        deps.sendNotification(text).catch((err) => log.warn({ err }, "Could not tell the owner about credential redaction"));
      }, 15_000).unref?.();
    },
  });
  void broker.primeRedaction();
  return broker;
}

export interface PermissionBrokerWiringDeps {
  assess: PermissionBrokerDeps["assess"];
  ownerChat: PermissionBrokerDeps["ownerChat"];
  isOwnerSender: PermissionBrokerDeps["isOwnerSender"];
  getChannel: (name: string) => Channel | undefined;
  sandboxReload: Pick<GroupSandboxReload, "refresh">;
  handleCronMessage: (message: string, sessionKey: string, options: CronTurnOptions) => Promise<boolean>;
  turnAudiences: () => Pick<TurnAudienceRegistry, "liveTurnIds" | "isLive">;
  groupTitle: (groupKey: string) => string | undefined;
}

function grantTarget() {
  return { configPath: CONFIG_PATH, backupPath: CONFIG_BACKUP_PATH, live: config };
}

/** The permission broker, always on: it only acts when a group turn calls `request_permission`. */
export function createPermissionBroker(deps: PermissionBrokerWiringDeps): PermissionBroker {
  return new PermissionBroker({
    ledger: new PermissionLedger(permissionLedgerPath(config.tomoHome)),
    workspaceDir: config.workspaceDir,
    assess: deps.assess,
    /**
     * The group's own chat for a permission request's one line (the owner may
     * answer by replying to it): a group key whose channel is running.
     */
    groupChat: (groupKey) => {
      if (!isGroupSessionKey(groupKey)) return undefined;
      const target = replyTargetFromRawSessionKey(groupKey);
      const channel = target && deps.getChannel(target.channelName);
      return channel && target ? { channel, chatId: target.chatId } : undefined;
    },
    ownerChat: deps.ownerChat,
    card: () => {
      const web = deps.getChannel("web") as (Channel & { permissionSurfaceReady?(): boolean; publishPermissionRequests?: (r: PermissionRequestView[]) => void }) | undefined;
      return web?.permissionSurfaceReady?.() && typeof web.publishPermissionRequests === "function"
        ? { publish: (requests) => web.publishPermissionRequests!(requests) } : undefined;
    },
    isOwnerSender: deps.isOwnerSender,
    // Both write on top of the file as the owner last saved it: an edit not looked at yet counts first.
    persistAlways: (groupKey, access, path, grant) => {
      deps.sandboxReload.refresh();
      return persistGroupGrant(groupKey, access, path, grantTarget(), { ...grant, at: new Date().toISOString() });
    },
    newGrantId: () => newGrantId(config),
    findGrant: (grantId) => {
      const found = findGrant(config, grantId);
      return found ? { groupKey: found.groupKey, path: found.grant.path } : undefined;
    },
    grantForRequest: (requestId) => grantForRequest(config, requestId)?.grantId,
    revokeAlways: (groupKey, path) => {
      deps.sandboxReload.refresh();
      return revokeGroupGrant(groupKey, path, grantTarget());
    },
    notifySession: (sessionKey, groupKey, outcome, body, onTurnBegin) => {
      // Registered with the group as its audience, so a summoned group's
      // answer turn stays scoped to that group; its turn id is handed back
      // so an Allow once binds to this one turn (PermissionBroker.withOnceGrants).
      // The body carries what the group's agent asked for and what the allowed call returned.
      deps.handleCronMessage(formatTomoEvent("permission", neutralizeTomoEventTags(body), { name: outcome }), sessionKey,
        { showTyping: false, audiences: [groupKey], ...(onTurnBegin ? { onTurnBegin } : {}) })
        .catch((err) => log.error({ err, sessionKey }, "Permission result turn failed to queue"));
    },
    liveTurnIds: (sessionKey) => deps.turnAudiences().liveTurnIds(sessionKey),
    isTurnLive: (id) => deps.turnAudiences().isLive(id),
    groupTitle: deps.groupTitle,
  });
}
