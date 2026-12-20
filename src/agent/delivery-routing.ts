import type { Channel, StopTyping, StopTypingOptions } from "../channels/types.js";
import { config } from "../config.js";
import { log } from "../logger.js";
import { isOwnerHandle } from "../owner.js";
import type { OwnerRouter } from "../router.js";
import type { SessionStore } from "../sessions/index.js";
import {
  dmIdentityFromSessionKey,
  isGroupSessionKey,
  privateReplyTargetFromSessionKey,
  replyTargetFromRawSessionKey,
} from "../sessions/keys.js";
import type { ReplyTarget } from "../sessions/types.js";
import { DELIVERY_FAILED_MARKER } from "./block-transcript.js";
import { DOORBELL_CHANNEL_NAME, type DeliveryTarget, type Doorbell } from "./doorbell.js";
import { extractAttachments } from "./text-utils.js";

export interface DeliveryRoutingDeps {
  router: Pick<OwnerRouter, "ownerSessionKey" | "dmReplyTarget">;
  sessions: Pick<SessionStore, "append" | "listSdkSessionIds">;
  doorbell: Doorbell;
  getChannel: (name: string) => Channel | undefined;
  ownerPrivateChat: () => { channel: Channel; chatId: string } | undefined;
  hasUserTurnInFlight: (key: string) => boolean;
  liveAudiences: (key: string) => string[] | undefined;
}

/**
 * Decides where replies and proactive messages go. Owns the count of in-flight
 * doorbell-routed turns, the doorbell's fallback when an assistant record
 * cannot be written, and the typing and passive-listen helpers.
 */
export class DeliveryRouting {
  /** Turns in flight whose delivery the doorbell routed to the app (agent/doorbell.ts), per session. */
  private readonly routedTurns = new Map<string, number>();

  constructor(private readonly deps: DeliveryRoutingDeps) {}

  hasRoutedTurn(key: string): boolean {
    return this.routedTurns.has(key);
  }

  /** Count a routed turn in flight on `key`; the returned function ends it (once). */
  beginRoutedTurn(key: string): () => void {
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
   * A proactive message's target on the owner's session (agent/doorbell.ts):
   * the app conversation when `proactiveDelivery` says so and the web UI is
   * serving, else `target` unchanged. Only the owner's own session and one of
   * the owner's own private handles: anything else is returned as it is.
   */
  routeProactive(sessionKey: string, target: DeliveryTarget): DeliveryTarget {
    const owner = config.owner;
    if (!owner || sessionKey !== this.deps.router.ownerSessionKey()) return target;
    if (!isOwnerHandle(owner, target.channel.name, target.chatId)) return target;
    return this.deps.doorbell.route(target);
  }

  /**
   * Is a `send_message` to the owner from `callerKey` proactive? Not while
   * the owner's own message is being answered on their session (a reply,
   * whatever channel it came from), and not from a group or a summoned
   * group's turn: what a group started is left as it was. Anything else (a
   * heartbeat, a scheduled job, a sub-session, a background agent after the
   * turn ended) is.
   */
  isProactiveToOwner(callerKey: string | undefined): boolean {
    if (callerKey === undefined) return true;
    if (isGroupSessionKey(callerKey)) return false;
    if (callerKey !== this.deps.router.ownerSessionKey()) return true;
    if (this.deps.hasUserTurnInFlight(callerKey)) return false;
    return !(this.deps.liveAudiences(callerKey) ?? []).some((a) => isGroupSessionKey(a));
  }

  /**
   * Append an assistant record to `sessionKey`'s transcript. A record routed
   * to the app (agent/doorbell.ts) is the delivery of its text, so when it
   * cannot be written the text goes to the owner's chat in full instead, the
   * waiting ping is taken back, and nothing is thrown (it was delivered).
   * Any other record's write error is thrown.
   */
  appendAssistantRecord(
    sessionKey: string,
    content: string,
    channelName: string,
    correlation?: { requestId?: string; turnId?: string; mediaRef?: string },
  ): void {
    try {
      this.deps.sessions.append(sessionKey, { role: "assistant", ...correlation, content, channel: channelName, timestamp: Date.now() });
    } catch (err) {
      const chat = channelName === DOORBELL_CHANNEL_NAME && sessionKey === this.deps.router.ownerSessionKey()
        ? this.deps.ownerPrivateChat()
        : undefined;
      if (!chat) throw err;
      log.warn({ err, sessionKey }, "Doorbell: the message could not be recorded in the app conversation; sending it to the chat in full");
      this.deps.doorbell.cancel(chat.channel, chat.chatId);
      const text = extractAttachments(content).cleanText
        .split("\n")
        .map((line) => (line.startsWith(DELIVERY_FAILED_MARKER.trimEnd()) ? line.slice(DELIVERY_FAILED_MARKER.trimEnd().length) : line))
        .filter((line) => line.trim())
        .join("\n")
        .trim();
      if (text) {
        chat.channel.send({ chatId: chat.chatId, text })
          .catch((sendErr: unknown) => log.error({ err: sendErr, sessionKey }, "Doorbell: the chat fallback failed too; the message is lost"));
      }
    }
  }

  resolveDeliveryTargetForSession(
    sessionKey: string,
    source: string,
  ): { channel: Channel; chatId: string } | undefined {
    let target: ReplyTarget | undefined;

    if (dmIdentityFromSessionKey(sessionKey) !== undefined) {
      target = this.deps.router.dmReplyTarget(sessionKey);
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

  channelDeliveryTarget(
    target: ReplyTarget,
    sessionKey: string,
    source: string,
  ): { channel: Channel; chatId: string } | undefined {
    const channel = this.deps.getChannel(target.channelName);
    if (!channel) {
      log.warn({ sessionKey, channelName: target.channelName }, "%s: channel not loaded", source);
      return undefined;
    }

    return { channel, chatId: target.chatId };
  }

  /**
   * Where a turn's reply goes: the router's reply target when its channel is
   * registered. When it is not:
   * - Inbound private chat: reply on the inbound chat (channel and chatId move together).
   * - Inbound group: fail closed (`undefined`) so a summoned group turn never leaks into the group.
   */
  resolveReplyDestination(
    resolution: { replyTarget: { channelName: string; chatId: string } },
    inboundChannel: Channel,
    inboundChatId: string,
    inboundIsGroup: boolean,
  ): { channel: Channel; chatId: string } | undefined {
    const { channelName, chatId } = resolution.replyTarget;
    const channel = this.deps.getChannel(channelName);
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
   * Where something private for the session `key` goes (an MCP login link,
   * an elicitation, an auth failure). With an owner configured that is always
   * the owner's DM; only an install with no owner falls back to the session's
   * own private chat.
   */
  resolvePrivateReplyTarget(key: string): ReplyTarget | undefined {
    if (config.owner) return this.ownerPrivateReplyTarget();
    if (!isGroupSessionKey(key)) return privateReplyTargetFromSessionKey(key);
    return undefined;
  }

  findPrivateReplyTarget(): ReplyTarget | undefined {
    if (config.owner) return this.ownerPrivateReplyTarget();
    for (const [key] of this.deps.sessions.listSdkSessionIds()) {
      const target = this.resolvePrivateReplyTarget(key);
      if (target) return target;
    }
    return undefined;
  }

  /** The owner's private DM target: last-active, else the first bound handle. */
  ownerPrivateReplyTarget(): ReplyTarget | undefined {
    const owner = config.owner;
    const key = this.deps.router.ownerSessionKey();
    if (!owner || !key) return undefined;
    return this.deps.router.dmReplyTarget(key);
  }

  findLastChatId(channelName: string): string | undefined {
    // Private targets only: a continuity heartbeat must never run on a group
    // session (its prompt would pollute the group's context, and the model
    // could post into the group via send_message).
    for (const [key] of this.deps.sessions.listSdkSessionIds()) {
      const target = privateReplyTargetFromSessionKey(key);
      if (target?.channelName === channelName) return target.chatId;
    }
    return undefined;
  }

  /**
   * Is this group a "passive listen" group? Tomo sees every message (no
   * @mention required) and decides via NO_REPLY whether to respond.
   */
  isPassiveListenGroup(channelName: string, chatId: string): boolean {
    if (channelName === "imessage") return true;
    return (config.passiveGroups[channelName] ?? []).includes(chatId);
  }

  isPassiveReplyTarget(channelName: string, chatId: string): boolean {
    return isGroupSessionKey(`${channelName}:${chatId}`) && this.isPassiveListenGroup(channelName, chatId);
  }

  private typingStartDelayMs(channelName: string, passiveListen = false): number {
    if (channelName !== "imessage") return 0;
    const ms = passiveListen ? config.imessagePassiveTypingStartDelayMs : config.imessageTypingStartDelayMs;
    return Number.isFinite(ms) && ms > 0 ? ms : 0;
  }

  startTurnTyping(channel: Channel, chatId: string, passiveListen = false): StopTyping {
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
}
