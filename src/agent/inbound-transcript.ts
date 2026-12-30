import type { Channel, IncomingMessage } from "../channels/types.js";
import { log } from "../logger.js";
import { createPeopleSnapshot, senderCanonicalName, type PeopleSnapshot } from "../people.js";
import type { OwnerRouter } from "../router.js";
import type { SessionStore } from "../sessions/index.js";
import { isDmSessionKey, rawSessionKey } from "../sessions/keys.js";
import type { SessionMessage, SummonedGroupOrigin } from "../sessions/types.js";
import { SHUTDOWN_NOT_PROCESSED } from "./block-transcript.js";
import type { DurableInbox } from "./durable-inbox.js";
import type { InboundItem } from "./inbound-batcher.js";
import { formatGroupLineHead, formatGroupTag } from "./inbound-markers.js";

export function inboxIdsOf(items: ReadonlyArray<{ inboxId?: string }>): string[] {
  return items.flatMap((item) => (item.inboxId ? [item.inboxId] : []));
}

export interface InboundTranscriptDeps {
  sessions: Pick<SessionStore, "append" | "getEntry" | "get">;
  router: Pick<OwnerRouter, "isOwnerSender">;
  /** Read at call time: a test swaps the inbox after construction. */
  inbox: () => DurableInbox | undefined;
}

/**
 * How inbound text is framed and written to the transcript: the user record
 * of a message (marked on its inbox row), the record of inbound that will
 * never run, and the group labels notices name. Holds no state.
 */
export class InboundTranscript {
  constructor(private readonly deps: InboundTranscriptDeps) {}

  /** The message's user entry, marked on its inbox row; returns its seq. */
  appendInboundUser(
    key: string,
    channel: Pick<Channel, "name">,
    message: IncomingMessage,
    content: string,
    opts: { webRequestId: boolean; inboxId?: string; replayed?: boolean; groupOrigin?: SummonedGroupOrigin },
  ): number | undefined {
    const seq = this.appendUser(key, channel, message, content, opts);
    if (opts.inboxId) this.deps.inbox()?.markRecorded(opts.inboxId, seq);
    return seq;
  }

  /**
   * Write the user entry, carrying its inbox row's id, unless a replayed row's
   * entry is already in the transcript's tail: a crash between the append and
   * the row's mark left it there. Only a replay can meet that: within a run
   * an entry once written is carried as `userRecorded`, and a message the
   * provider sends again past the dedup window is a new run of it, with a
   * line of its own.
   */
  private appendUser(
    key: string,
    channel: Pick<Channel, "name">,
    message: IncomingMessage,
    content: string,
    opts: { webRequestId: boolean; inboxId?: string; replayed?: boolean; groupOrigin?: SummonedGroupOrigin },
  ): number | undefined {
    const existing = opts.inboxId && opts.replayed ? this.recordedEntry(key, opts.inboxId) : undefined;
    if (existing) {
      log.info({ sessionKey: key, seq: existing.seq }, "Inbound message already in the transcript; not writing it again");
      return existing.seq;
    }
    const record: SessionMessage = {
      role: "user",
      content,
      channel: channel.name,
      ...(opts.webRequestId && channel.name === "web" ? { requestId: message.id } : {}),
      ...(opts.inboxId ? { inboxId: opts.inboxId } : {}),
      ...(message.picked ? { picked: message.picked } : {}),
      senderName: message.senderName,
      timestamp: message.timestamp,
      ...(opts.groupOrigin ? { groupOrigin: opts.groupOrigin } : {}),
    };
    this.deps.sessions.append(key, record);
    return record.seq;
  }

  /**
   * The user entry for this inbox row in the transcript's loaded tail (bounded
   * by the store). A tail that cannot be read is not taken as holding it, so
   * the append is tried; the store's append reads the session the same way and
   * fails with it, and the row stays `received` for the next start.
   */
  private recordedEntry(key: string, inboxId: string): SessionMessage | undefined {
    let messages: readonly SessionMessage[];
    try {
      messages = this.deps.sessions.get(key).messages;
    } catch (err) {
      log.warn({ err, sessionKey: key }, "Could not read the transcript's tail to check for this message's entry; trying the append");
      return undefined;
    }
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m?.role === "user" && m.inboxId === inboxId) return m;
    }
    return undefined;
  }

  /** `markerNote`: a line the item's marker carries under it (attachments the record drops). */
  recordInboundItems(
    pending: Map<string, Array<Pick<InboundItem, "message" | "inboxId" | "userRecorded" | "replayed"> & { channel: Pick<Channel, "name">; markerNote?: string }>>,
    marker: string = SHUTDOWN_NOT_PROCESSED,
  ): void {
    const people = createPeopleSnapshot();
    const inbox = this.deps.inbox();
    for (const [key, all] of pending) {
      const items = all.filter((it) => !(it.inboxId && inbox?.isPending(it.inboxId) && marker === SHUTDOWN_NOT_PROCESSED));
      const leftForReplay = all.length - items.length;
      if (leftForReplay > 0) {
        log.info({ sessionKey: key, count: leftForReplay }, "Inbound messages left in the durable inbox for replay on next start");
      }
      if (items.length === 0) continue;
      for (const { channel, message, userRecorded, inboxId, replayed, markerNote } of items) {
        if (!userRecorded) {
          const groupOrigin = this.summonedGroupOrigin(channel, message, key, people);
          // Not marked recorded: the done mark below closes the row.
          this.appendUser(key, channel, message, this.formatGroupText(channel, message, key, people), { webRequestId: true, ...(inboxId ? { inboxId } : {}), ...(replayed ? { replayed } : {}), ...(groupOrigin ? { groupOrigin } : {}) });
        }
        this.deps.sessions.append(key, {
          role: "assistant",
          content: markerNote ? `${marker}\n${markerNote}` : marker,
          channel: channel.name,
          ...(channel.name === "web" ? { requestId: message.id } : {}),
          timestamp: Date.now(),
        });
      }
      inbox?.markDone(inboxIdsOf(items));
      log.info(
        { sessionKey: key, count: items.length },
        "Recorded inbound messages shutdown will not process",
      );
    }
  }

  groupLabels(groups: readonly string[]): string {
    return groups.map((g) => this.deps.sessions.getEntry(g)?.chatTitle ?? g).join(", ");
  }

  /**
   * Prompt/transcript text for an inbound message. Group messages carry the
   * sender's name; summoned group messages additionally carry a [group ...] tag.
   */
  formatGroupText(
    channel: Pick<Channel, "name">,
    message: IncomingMessage,
    sessionKey: string,
    people: PeopleSnapshot,
  ): string {
    if (!message.isGroup) return message.text;
    const canonical = this.canonicalSender(channel, message, people);
    // The name the group sees first: that is who Tomo addresses.
    const prefixed = `${formatGroupLineHead(message.senderName, canonical)}${message.text}`;
    if (!isDmSessionKey(sessionKey)) return prefixed;
    return `${formatGroupTag(this.groupLabel(channel, message))} ${prefixed}`;
  }

  /**
   * What the owner's transcript records beside a summoned group's message, so
   * the owner's own apps show it as the group's and not as the owner's: the
   * same title and name formatGroupText put in its text, and whether the
   * owner said it (by the provider-verified sender id only). Undefined
   * for anything else.
   */
  summonedGroupOrigin(
    channel: Pick<Channel, "name">,
    message: IncomingMessage,
    sessionKey: string,
    people: PeopleSnapshot,
  ): SummonedGroupOrigin | undefined {
    if (!message.isGroup || !isDmSessionKey(sessionKey)) return undefined;
    const title = this.groupLabel(channel, message);
    const canonical = this.canonicalSender(channel, message, people);
    const owner = this.deps.router.isOwnerSender(channel.name, message.senderId);
    return {
      ...(title ? { title } : {}),
      ...(canonical ? { canonical } : {}),
      ...(owner ? { owner: true } : {}),
      chat: rawSessionKey(channel.name, message.chatId),
    };
  }

  private canonicalSender(channel: Pick<Channel, "name">, message: IncomingMessage, people: PeopleSnapshot): string | undefined {
    return senderCanonicalName(people.scoped(false), channel.name, message.senderName, message.senderId);
  }

  private groupLabel(channel: Pick<Channel, "name">, message: IncomingMessage): string | undefined {
    return message.chatTitle ?? this.deps.sessions.getEntry(rawSessionKey(channel.name, message.chatId))?.chatTitle;
  }
}
