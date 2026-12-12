import type { RecentChatMessage } from "./types.js";

/** Per-chat window of recent messages kept for substring targeting. */
export const RECENT_MESSAGES_PER_CHAT = 50;

/**
 * The recent messages of each chat, newest first, at most
 * {@link RECENT_MESSAGES_PER_CHAT} per chat: what backs a channel's
 * `recentMessages` (substring targeting, reply and reaction context) and its
 * `forgetMessage` (a message the credential broker deleted must not stay
 * quotable). A message id is recorded once per chat.
 */
export class RecentMessageRing {
  private readonly byChat = new Map<string, RecentChatMessage[]>();

  record(chatId: string, message: RecentChatMessage): void {
    const ring = this.byChat.get(chatId) ?? [];
    if (ring.some((m) => m.id === message.id)) return;
    ring.unshift(message); // newest first
    if (ring.length > RECENT_MESSAGES_PER_CHAT) ring.pop();
    this.byChat.set(chatId, ring);
  }

  /** Drops one message from one chat; a chat with no ring stays without one. */
  forget(chatId: string, messageId: string): void {
    const ring = this.byChat.get(chatId);
    if (ring) this.byChat.set(chatId, ring.filter((m) => m.id !== messageId));
  }

  /** Drops the message from the first chat that holds it (provider ids are globally unique). */
  forgetAnywhere(messageId: string): void {
    for (const ring of this.byChat.values()) {
      const idx = ring.findIndex((m) => m.id === messageId);
      if (idx !== -1) {
        ring.splice(idx, 1);
        return;
      }
    }
  }

  /** A copy of the chat's messages, newest first; undefined when the chat has no ring (an emptied one is `[]`). */
  messages(chatId: string): RecentChatMessage[] | undefined {
    const ring = this.byChat.get(chatId);
    return ring ? [...ring] : undefined;
  }

  /** The recorded message itself (callers update its text after an edit). */
  find(chatId: string, messageId: string): RecentChatMessage | undefined {
    return this.byChat.get(chatId)?.find((m) => m.id === messageId);
  }

  /** {@link find} across every chat (provider ids are globally unique). */
  findAnywhere(messageId: string): RecentChatMessage | undefined {
    for (const ring of this.byChat.values()) {
      const entry = ring.find((m) => m.id === messageId);
      if (entry) return entry;
    }
    return undefined;
  }

  /** The chats that have a ring. */
  chatIds(): IterableIterator<string> {
    return this.byChat.keys();
  }
}
