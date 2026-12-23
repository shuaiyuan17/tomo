import type { Channel, SendResult } from "./types.js";
import { inReply, type ReplyFiles } from "./shelf-links.js";

/**
 * Newlines are formatting, not separators: one unit is one bubble, chunked
 * only by the channel at its provider limit. Null when nothing was sent: a
 * one-shot `replyTo` was then not consumed.
 */
export async function deliverText(
  channel: Pick<Channel, "send">,
  chatId: string,
  text: string,
  options: { replyTo?: string; sentFiles?: ReplyFiles; saidAt?: number } = {},
): Promise<SendResult | null> {
  const body = text.trim();
  if (!body) return null;
  const message = {
    chatId,
    text: body,
    ...(options.replyTo ? { replyTo: options.replyTo } : {}),
    ...(options.saidAt !== undefined ? { saidAt: options.saidAt } : {}),
  };
  return await channel.send(options.sentFiles ? inReply(message, options.sentFiles) : message) ?? {};
}
