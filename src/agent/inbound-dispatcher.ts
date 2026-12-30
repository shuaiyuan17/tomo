import type { Channel, IncomingMessage } from "../channels/types.js";
import { config } from "../config.js";
import type { CredentialBroker } from "../credentials/broker.js";
import { errorDetail, mcpOAuthNextStep } from "../i18n/error-detail.js";
import { formatDateTime, joinText, ownerT } from "../i18n/index.js";
import { log } from "../logger.js";
import type { McpOAuthManager } from "../mcp/oauth.js";
import type { PermissionBroker } from "../permissions/broker.js";
import type { OwnerRouter, SessionResolution } from "../router.js";
import type { LastSource } from "../sessions/types.js";
import { isDmSessionKey, isSpaceSessionKey, rawSessionKey } from "../sessions/keys.js";
import type { PauseStore } from "../sessions/pause-store.js";
import type { BlockedInboundLog } from "./blocked-inbound-log.js";
import type { InboundQueue, InboxCustody } from "./inbound-queue.js";
import type { OwnerQuestions } from "./owner-questions.js";
import type { TaskOwnerRouting } from "./subsessions/owner-routing.js";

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

export interface InboundDispatcherDeps {
  router: Pick<OwnerRouter, "isAllowed" | "isOwnerSender" | "resolve">;
  pauses: Pick<PauseStore, "isPaused">;
  blockedInbound: Pick<BlockedInboundLog, "record">;
  credentialBroker: Pick<CredentialBroker, "handleInbound"> | null;
  permissionBroker: Pick<PermissionBroker, "handleInbound">;
  /** The owner wrote on their own conversation from the app or the web UI. */
  noteSource(sessionKey: string, source: LastSource): void;
  mcpOAuthManager: Pick<McpOAuthManager, "completeAuthorizationFromChat">;
  taskRouting: Pick<TaskOwnerRouting, "enabled" | "routeOwnerToTask">;
  /** Questions with options the owner may be answering. */
  questions: Pick<OwnerQuestions, "receive" | "choose">;
  custody: InboxCustody;
  queue: Pick<InboundQueue, "dispatchInbound" | "queueGroupSecret">;
  isStopping: () => boolean;
  isRestoring: () => boolean;
}

/**
 * The front door for inbound messages: admission and the other gates in
 * order (the group secret, the brokers, a pasted OAuth callback, /pause, a
 * sub-session address), then the durable inbox, then hand-over to the
 * InboundQueue. Resolves to whether custody was taken.
 */
export class InboundDispatcher {
  constructor(private readonly deps: InboundDispatcherDeps) {}

  /**
   * Admit an inbound message, write it to the durable inbox, and hand it to
   * the queue. Resolves to whether the agent took custody of the message.
   */
  async enqueueMessage(channel: Channel, message: IncomingMessage): Promise<boolean> {
    if (channel.name === "web" && (this.deps.isStopping() || this.deps.isRestoring() || message.isGroup || (message.chatId !== "owner" && !isSpaceSessionKey(message.chatId)))) return false;
    const isGroup = message.isGroup ?? false;

    if (!this.deps.router.isAllowed(channel.name, message.chatId)) {
      if (isGroup && config.groupSecret && message.text.trim() === config.groupSecret) {
        this.deps.queue.queueGroupSecret(channel, message);
      } else {
        this.deps.blockedInbound.record(channel.name, message.chatId, isGroup);
      }
      return true;
    }

    const credBroker = this.deps.credentialBroker;
    if (credBroker && await credBroker.handleInbound(channel, message)) {
      return true;
    }
    if (await this.deps.permissionBroker.handleInbound(channel, message)) {
      return true;
    }

    // Provider evidence is ephemeral; never persist a second copy of quoted text in the inbox.
    delete message.replyToText;
    delete message.replyToEdited;

    if (!isGroup && this.deps.router.isOwnerSender(channel.name, message.senderId)) {
      const consumed = await this.handlePastedMcpCallback(channel, message);
      if (consumed) return true;
    }

    if (isGroup && this.deps.pauses.isPaused(rawSessionKey(channel.name, message.chatId))) {
      log.debug({ channel: channel.name, chatId: message.chatId }, "Message dropped (group is paused via /pause)");
      return true;
    }

    let taskKey: string | undefined;
    if (this.deps.taskRouting.enabled() && !isGroup && channel.name !== "web" && this.deps.router.isOwnerSender(channel.name, message.senderId)) {
      const routed = await this.deps.taskRouting.routeOwnerToTask(channel, message);
      if (routed === "consumed") return true;
      if (routed) ({ message, taskKey } = routed);
    }

    let resolution = channel.name === "web" ? this.resolveWeb(message) : this.deps.router.resolve(channel.name, message.chatId, isGroup);
    if (taskKey) resolution = { ...resolution, sessionKey: taskKey };

    // One the owner addressed to a sub-session answers that one, not the question in the chat.
    const received = (): IncomingMessage => taskKey ? message : this.deps.questions.receive(channel.name, message, resolution.sessionKey);
    let inboxId: string | undefined;
    const inbox = this.deps.custody.inbox;
    if (inbox && channel.name !== "web" && !(config.groupSecret && message.text.trim() === config.groupSecret)) {
      let kept = message;
      const persisted = inbox.accept(channel.name, message, resolution, () => (kept = received()));
      if (persisted.status === "duplicate") {
        log.info({ channel: channel.name, messageId: message.id }, "Inbound message already in the durable inbox; not dispatching it twice");
        return true;
      }
      if (persisted.status === "accepted") {
        inboxId = persisted.id;
        message = kept;
      }
      else if (persisted.reason === "failed") {
        if (channel.redeliversUnacknowledged) {
          throw new InboxPersistError(channel.name, message.id);
        }
        this.deps.custody.reportFault(
          ownerT("notices")("inbox.unsaved", { channel: channel.name }),
          { channel: channel.name, messageId: message.id },
        );
      }
    } else {
      message = received();
    }

    const accepted = this.deps.queue.dispatchInbound(channel, message, resolution, inboxId);
    return accepted || inboxId !== undefined;
  }

  private resolveWeb(message: IncomingMessage): SessionResolution {
    const resolution = this.deps.router.resolve("web", message.chatId, false);
    resolution.replyTarget = { channelName: "web", chatId: message.id };
    // Not a space, nor a legacy key whose adoption is deferred (router.resolve).
    if (isDmSessionKey(resolution.sessionKey)) this.deps.noteSource(resolution.sessionKey, message.client === "ios" ? "ios" : "web");
    return resolution;
  }

  /**
   * The owner chose an option in the app. Picked and queued in one go, past
   * the gates a typed message goes through: none of them asked for this.
   * `over`: the question was settled before, and nothing is queued.
   */
  chooseOption(channel: Channel, message: IncomingMessage, question: number, option: number): "taken" | "over" | "refused" {
    if (this.deps.isStopping() || this.deps.isRestoring() || !this.deps.router.isAllowed("web", message.chatId)) return "refused";
    const resolution = this.resolveWeb(message);
    const picked = this.deps.questions.choose(question, option, message, resolution.sessionKey);
    if (!picked) return "over";
    return this.deps.queue.dispatchInbound(channel, picked, resolution, undefined) ? "taken" : "refused";
  }

  private async handlePastedMcpCallback(channel: Channel, message: IncomingMessage): Promise<boolean> {
    const result = await this.deps.mcpOAuthManager.completeAuthorizationFromChat(message.text);
    if (result.status === "not-matched") return false;
    const t = ownerT("notices");
    if (result.status === "unknown-state") {
      log.warn({ channel: channel.name, chatId: message.chatId }, "Ignored MCP OAuth callback with no matching pending state");
      await channel.send({ chatId: message.chatId, text: t("mcpOAuth.callbackUnknown") });
      return true;
    }
    if (result.status === "ambiguous") {
      await channel.send({ chatId: message.chatId, text: t("mcpOAuth.callbackAmbiguous") });
      return true;
    }
    if (result.status === "already-completed") {
      await channel.send({ chatId: message.chatId, text: t("mcpOAuth.callbackUsed", { server: result.serverName }) });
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

}
