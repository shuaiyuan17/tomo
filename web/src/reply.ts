import { parseSendMarker } from "./send-marker.js";
import { splitThinking } from "./thinking.js";

/**
 * Threaded-reply prefixes tomo writes for iMessage replies and reactions
 * (src/channels/text-utils.ts formatReplyContextMarker):
 *   [replying to: "<excerpt>"] text      — excerpt is one line, at most 60
 *                                           code points then "…", and its
 *                                           [ ] < > are fullwidth lookalikes
 *   [replying to an earlier message] text — original text unavailable
 *   [reacting to: "<excerpt>"] …
 * Other markers (satellite, attachments) may precede it. Telegram replies
 * carry no such prefix.
 */
/**
 * `excerpt` is the quoted text as written in the marker (a trailing "…" kept);
 * `truncated` says it may be a cut (it ends with "…" or reaches the marker's
 * 60-code-point limit). Matching tries the exact text first either way.
 */
export interface ReplyContext { verb: "replying" | "reacting"; excerpt: string | null; truncated: boolean }
/** formatReplyContextMarker cuts excerpts at this many code points (then adds "…"). */
const REPLY_EXCERPT_LIMIT = 60;

const PREFIX = /^((?:\[[^\]]*\]\s*)*?)\[(replying|reacting) to(?:: "(.*?)"| an earlier message)\]\s*/s;
const FULLWIDTH: Record<string, string> = { "［": "[", "］": "]", "＜": "<", "＞": ">" };

/** Pull the reply context off the front of a message; `body` is the rest (other leading markers kept). */
export function parseReply(content: string): { reply?: ReplyContext; body: string } {
  const match = PREFIX.exec(content);
  if (!match) return { body: content };
  const [whole, before, verb, raw] = match;
  const excerpt = raw === undefined ? null : raw.replace(/[［］＜＞]/g, (c) => FULLWIDTH[c] ?? c);
  const truncated = !!excerpt && (excerpt.endsWith("…") || Array.from(excerpt).length >= REPLY_EXCERPT_LIMIT);
  return { reply: { verb: verb as ReplyContext["verb"], excerpt, truncated },
    body: before + content.slice(whole.length) };
}

// A quoted message Tomo sent on its own is recorded with a send marker in front; the quote never has it.
const normalize = (text: string) => parseReply(parseSendMarker("assistant", text).body).body.replace(/\s+/g, " ").trim();

/**
 * The markers a messaging channel puts in front of an inbound message
 * (attachments: "[Sent an image, saved to: …]", "[Sent 2 files: …]", a
 * Telegram sticker; satellite; a late attachment follow-up). The channel
 * quotes the provider's text, which has none. Only these: a message that
 * itself starts with brackets ("[1, 2, 3]", a markdown link) keeps them.
 */
const LEADING_MARKERS = /^(?:\s*\[(?:Sent (?:an?|\d+) [^\]]*|via satellite[^\]]*|Attachments from an earlier message[^\]]*)\])+\s*/;
/** A picture line Tomo's reply carries (delivery-pipeline MEDIA:/STICKER: tags); never part of the quote. */
const MEDIA_LINE = /^[ \t]*(?:MEDIA|STICKER):\S.*$/gm;

/**
 * The text a reply or reaction quotes for a message, as a messaging channel
 * would: what the sender wrote, without the markers tomo puts in front
 * (send marker, reply quote, attachments), Tomo's thinking or picture tags.
 * Whitespace is collapsed, as the reply marker does.
 */
export function quotableText(role: string, content: string): string {
  return messageText(role, content).replace(/\s+/g, " ").trim();
}

/** The same text with its line breaks (what Copy copies). */
export function messageText(role: string, content: string): string {
  let body = parseReply(parseSendMarker(role, content).body).body;
  // Channel markers lead inbound (user) messages only; Tomo's text is its own.
  body = role === "assistant"
    ? splitThinking(body, "joined").filter((s) => s.kind === "reply").map((s) => s.text).join("\n").replace(MEDIA_LINE, "")
    : body.replace(LEADING_MARKERS, "");
  return body.replace(/\n{3,}/g, "\n\n").trim();
}

interface QuotedMessage { id: string; content: string; timestamp: number; role?: string }

// History pages and their messages are immutable. A prepend changes positions,
// while mergeLatest keeps unchanged message objects and their normalized text.
const formsByMessage = new WeakMap<QuotedMessage, string[]>();
function quoteForms(message: QuotedMessage): string[] {
  let forms = formsByMessage.get(message);
  if (!forms) {
    const raw = normalize(message.content);
    const text = quotableText(message.role ?? "user", message.content);
    forms = raw === text ? [raw] : [raw, text];
    formsByMessage.set(message, forms);
  }
  return forms;
}

// Build only when a quote appears. Both whole and cut excerpts can use
// the same buckets. A short, cut excerpt needs a full scan.
const KEY_LENGTH = 24;
const indexes = new WeakMap<readonly QuotedMessage[], Map<string, number[]>>();
function quoteIndex(messages: readonly QuotedMessage[]): Map<string, number[]> {
  let index = indexes.get(messages);
  if (index) return index;
  index = new Map();
  for (const [i, message] of messages.entries()) {
    for (const form of quoteForms(message)) {
      const key = form.slice(0, KEY_LENGTH);
      const positions = index.get(key);
      if (!positions) index.set(key, [i]);
      else if (positions.at(-1) !== i) positions.push(i);
    }
  }
  indexes.set(messages, index);
  return index;
}

/** Nearest earlier exact match, falling back to a prefix only for a cut excerpt. */
export function findQuoted<T extends QuotedMessage>(messages: readonly T[], replyIndex: number, reply: ReplyContext): T | undefined {
  return quotedMatches(messages, replyIndex, reply, 1)[0];
}

/** Exact matches first, nearest first within each group. Two matches already settle ambiguity for a tapback. */
export function quotedMatches<T extends QuotedMessage>(messages: readonly T[], replyIndex: number, reply: ReplyContext, limit = Infinity): T[] {
  const exact = reply.excerpt?.replace(/\s+/g, " ").trim();
  if (!exact) return [];
  const prefix = reply.truncated ? exact.replace(/…$/, "").trimEnd() : "";
  const replyAt = messages[replyIndex]?.timestamp ?? Infinity;
  const positions = prefix && prefix.length < KEY_LENGTH ? undefined
    : quoteIndex(messages).get(exact.slice(0, KEY_LENGTH)) ?? [];
  const same: T[] = [], partial: T[] = [];
  for (let i = (positions?.length ?? Math.min(replyIndex, messages.length)) - 1; i >= 0; i--) {
    const pos = positions ? positions[i] : i;
    if (pos === undefined || pos >= replyIndex) continue;
    const message = messages[pos];
    if (!message || message.timestamp > replyAt) continue;
    const forms = quoteForms(message);
    if (forms.includes(exact)) {
      same.push(message);
      if (same.length === limit) return same;
    } else if (prefix && partial.length < limit && forms.some((form) => form.startsWith(prefix))) partial.push(message);
  }
  return partial.length ? same.concat(partial.slice(0, limit - same.length)) : same;
}
