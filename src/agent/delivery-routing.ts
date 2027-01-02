import type { Channel, StopTyping, StopTypingOptions } from "../channels/types.js";
import { config } from "../config.js";
import { log } from "../logger.js";
import { isOwnerHandle } from "../owner.js";
import type { OwnerRouter } from "../router.js";
import type { SessionStore } from "../sessions/index.js";
import type { SpaceStore } from "../spaces/store.js";
import {
  dmIdentityFromSessionKey,
  isGroupSessionKey,
  isSpaceSessionKey,
  privateReplyTargetFromSessionKey,
  rawSessionKey,
  replyTargetFromRawSessionKey,
  spaceIdFromSessionKey,
} from "../sessions/keys.js";
import type { ReplyTarget, SaidBlock, SessionMessage } from "../sessions/types.js";
import { DELIVERY_FAILED_MARKER } from "./block-transcript.js";
import { DOORBELL_CHANNEL_NAME, type DeliveryTarget, type Doorbell } from "./doorbell.js";
import type { SpaceFeed } from "./space-feed.js";
import { extractAttachments, UNSEEN } from "./text-utils.js";

export interface DeliveryRoutingDeps {
  router: Pick<OwnerRouter, "ownerSessionKey" | "dmReplyTarget">;
  sessions: Pick<SessionStore, "append" | "listSdkSessionIds">;
  doorbell: Doorbell;
  /** The owner's spaces: only one that is there has a feed to deliver to. */
  spaces: Pick<SpaceStore, "get">;
  spaceFeed: Pick<SpaceFeed, "target" | "recorded" | "unrecorded" | "saidSince">;
  getChannel: (name: string) => Channel | undefined;
  ownerPrivateChat: () => { channel: Channel; chatId: string } | undefined;
  hasUserTurnInFlight: (key: string, answeredOn?: string) => boolean;
  /** PushBell.followsOwner */
  pushFollowsOwner: () => boolean;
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

  /** A proactive message's target on the owner's session: the app conversation per `proactiveDelivery` while the web UI serves, else unchanged. `alone`: see Doorbell.route. */
  routeProactive(sessionKey: string, target: DeliveryTarget, alone = false): DeliveryTarget {
    const owner = config.owner;
    if (!owner || sessionKey !== this.deps.router.ownerSessionKey()) return target;
    if (!isOwnerHandle(owner, target.channel.name, target.chatId)) return target;
    return this.deps.doorbell.route(target, alone);
  }

  /**
   * Does a `send_message` to the owner from `callerKey` go by routeProactive?
   * Not while the owner's message is being answered on their session, unless
   * it came from the app or web UI and pushes follow the owner there (the chat
   * is not where they are); nor from a group's or summoned turn. Anything else
   * (heartbeat, job, task, late agent) does.
   */
  sendFollowsDoorbell(callerKey: string | undefined): boolean {
    if (callerKey === undefined) return true;
    if (isGroupSessionKey(callerKey)) return false;
    if (callerKey !== this.deps.router.ownerSessionKey()) return true;
    if (this.deps.hasUserTurnInFlight(callerKey) && !(this.deps.hasUserTurnInFlight(callerKey, "web") && this.deps.pushFollowsOwner())) return false;
    return !(this.deps.liveAudiences(callerKey) ?? []).some((a) => isGroupSessionKey(a));
  }

  /**
   * Append an assistant record. One routed to the app is the delivery itself:
   * a push waits for it, and if it cannot be written the text goes to the
   * owner's chat in full, the ping is taken back, and nothing throws. Other
   * write errors throw, a space's feed's too: its push is taken back.
   */
  appendAssistantRecord(
    sessionKey: string,
    content: string,
    channelName: string,
    correlation?: { requestId?: string; turnId?: string; mediaRef?: string; said?: SaidBlock[]; asks?: number },
  ): number | void {
    try {
      const entry: SessionMessage = { role: "assistant", ...correlation, content, channel: channelName, timestamp: Date.now() };
      this.deps.sessions.append(sessionKey, entry);
      if (channelName !== DOORBELL_CHANNEL_NAME) return entry.seq;
      if (isSpaceSessionKey(sessionKey)) this.deps.spaceFeed.recorded(sessionKey);
      else this.deps.doorbell.recorded();
      return entry.seq;
    } catch (err) {
      if (channelName === DOORBELL_CHANNEL_NAME && isSpaceSessionKey(sessionKey)) this.deps.spaceFeed.unrecorded(sessionKey);
      const chat = channelName === DOORBELL_CHANNEL_NAME && sessionKey === this.deps.router.ownerSessionKey()
        ? this.deps.ownerPrivateChat()
        : undefined;
      if (!chat) throw err;
      log.warn({ err, sessionKey }, "Doorbell: the message could not be recorded in the app conversation; sending it to the chat in full");
      this.deps.doorbell.cancel(chat.channel, chat.chatId);
      // The record's tags, whether or not their files are still there: the
      // pictures went to the chat already, or never will.
      const unmarked = content
        .split("\n")
        .map((line) => (line.startsWith(DELIVERY_FAILED_MARKER.trimEnd()) ? line.slice(DELIVERY_FAILED_MARKER.trimEnd().length).trimStart() : line))
        .join("\n");
      const text = extractAttachments(unmarked, UNSEEN).cleanText
        .split("\n")
        .filter((line) => line.trim())
        .join("\n")
        .trim();
      if (text) {
        chat.channel.send({ chatId: chat.chatId, text })
          .catch((sendErr: unknown) => log.error({ err: sendErr, sessionKey }, "Doorbell: the chat fallback failed too; the message is lost"));
      }
    }
  }

  /** {@link SpaceFeed.saidSince}: is `text` on the space's page already, said there at or after `since`? */
  saidOnSpacePage(spaceKey: string, text: string, since: number): boolean {
    return this.deps.spaceFeed.saidSince(spaceKey, text, since);
  }

  /** Where a turn on `sessionKey` that answers no message delivers: its chat, or for a space, its own feed. */
  resolveDeliveryTargetForSession(
    sessionKey: string,
    source: string,
  ): { channel: Channel; chatId: string } | undefined {
    let target: ReplyTarget | undefined;

    if (isSpaceSessionKey(sessionKey)) {
      if (!this.spaceIsThere(sessionKey)) {
        log.warn({ sessionKey }, "%s: no such space", source);
        return undefined;
      }
      return this.deps.spaceFeed.target(sessionKey);
    }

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

  /** Not deleted, and readable: a space the store cannot answer for has no feed. */
  private spaceIsThere(spaceKey: string): boolean {
    const id = spaceIdFromSessionKey(spaceKey);
    if (id === undefined) return false;
    try {
      return this.deps.spaces.get(id) !== undefined;
    } catch (err) {
      log.warn({ err, sessionKey: spaceKey }, "Could not read the spaces; nothing is delivered to this one");
      return false;
    }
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
   * Where a turn's reply goes: the router's target when its channel is
   * registered; else the inbound private chat, or for a group, undefined
   * (fail closed: a summoned turn never leaks into the group).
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

  /** Where something private for `key` goes (MCP login link, elicitation, auth failure): the owner's DM; with no owner, the session's private chat. */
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
    return isGroupSessionKey(rawSessionKey(channelName, chatId)) && this.isPassiveListenGroup(channelName, chatId);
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
