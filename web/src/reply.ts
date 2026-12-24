import { parseSendMarker } from "./send-marker.js";
import { splitThinking } from "./thinking.js";

/**
 * Reply prefixes from src/channels/text-utils.ts formatReplyContextMarker: `[replying to: "<excerpt>"]`,
 * `[replying to an earlier message]`, `[reacting to: "<excerpt>"]`. The excerpt is one line, its [ ] < >
 * fullwidth lookalikes. Other markers may precede it; Telegram replies carry none.
 */
/** `truncated`: it may be a cut. Matching tries the exact text first either way. */
export interface ReplyContext { verb: "replying" | "reacting"; excerpt: string | null; truncated: boolean }
/** formatReplyContextMarker cuts excerpts at this many code points (then adds "…"). */
const REPLY_EXCERPT_LIMIT = 60;

const PREFIX = /^((?:\[[^\]]*\]\s*)*?)\[(replying|reacting) to(?:: "(.*?)"| an earlier message)\]\s*/s;
const FULLWIDTH: Record<string, string> = { "［": "[", "］": "]", "＜": "<", "＞": ">" };

/** `body` keeps other leading markers. */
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

/** Only these: a message that itself starts with brackets ("[1, 2, 3]", a markdown link) keeps them. */
const LEADING_MARKERS = /^(?:\s*\[(?:Sent (?:an?|\d+) [^\]]*|via satellite[^\]]*|Attachments from an earlier message[^\]]*)\])+\s*/;
/** A picture line Tomo's reply carries (delivery-pipeline MEDIA:/STICKER: tags); never part of the quote. */
const MEDIA_LINE = /^[ \t]*(?:MEDIA|STICKER):\S.*$/gm;

/** As a channel would quote it: without Tomo's markers, thinking or picture tags; whitespace collapsed. */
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

const TABLE_RULE = /\|?(?:\s*:?-{3,}:?\s*\|)+(?:\s*:?-{3,}:?)?/;
/** Stands for a stretch of code while the marks around it go. Private use: no message types it. */
const CODE = "\uE000";

/**
 * A quote as the words it reads as: markdown's marks left out, what is in code kept to the letter. Only for
 * showing: findQuoted matches the excerpt as it was sent. Not a parse: the excerpt is one line and may be a
 * cut, so its fences, tables and headings are not where markdown would look for them.
 */
export function quoteWords(excerpt: string): string {
  const code: string[] = [];
  let text = excerpt.replaceAll(CODE, "").replace(/(?<!`)(`+)(?!`)(.*?)(?:(?<!`)\1(?!`)|$)/gs, (_, run: string, inside: string) => {
    // A fence's language: its line break, now a space, set it apart from the code.
    code.push(run.length < 3 ? inside : inside.replace(/^[A-Za-z0-9_+#.-]{1,24}\s+(?=\S)/, "").trim());
    return CODE;
  });
  if (/^\s*\|/.test(text) || TABLE_RULE.test(text)) text = text.replace(TABLE_RULE, " ").replace(/\s*\|\s*/g, " ");
  text = text
    .replace(/!?\[([^\]]*)\]\([^\s)]*(?:\)|$)/g, "$1")
    .replace(/^\s*(?:#{1,6}|>|[-*+](?:\s+\[[ xX]\])?)\s+(?=\S)/, "")
    .replace(/\s#{2,6}\s+(?=\S)/g, " ")
    .replace(/(\*\*|~~)(?=\S)(.+?)(?<=\S)\1/g, "$2")
    .replace(/(?<!\w)__(?=\S)(.+?)(?<=\S)__(?!\w)/g, "$1")
    .replace(/(?<![\w*])\*(?=[^\s*])([^*]+?)(?<=\S)\*(?![\w*])/g, "$1")
    .replace(/(?<!\w)_(?=[^\s_])([^_]+?)(?<=\S)_(?!\w)/g, "$1")
    // One whose end the cut took.
    .replace(/(?<![\w*~])(?:\*\*?|~~)(?=[^\s*~][^*~]*…$)/, "")
    .replace(/\\([\\`*_{}[\]()#+\-.!|~>])/g, "$1")
    .replaceAll(CODE, () => code.shift() ?? "");
  return text.replace(/\s+/g, " ").trim() || excerpt;
}

/** `group`: a summoned group's line, quoted by the words it shows (without the head `content` keeps). */
interface QuotedMessage { id: string; content: string; timestamp: number; role?: string; group?: { text: string } }

// Messages are immutable and mergeLatest keeps unchanged objects, so this survives a prepend.
const formsByMessage = new WeakMap<QuotedMessage, string[]>();
function quoteForms(message: QuotedMessage): string[] {
  let forms = formsByMessage.get(message);
  if (!forms) {
    const sources = message.group ? [message.content, message.group.text] : [message.content];
    forms = [...new Set(sources.flatMap((source) => [normalize(source), quotableText(message.role ?? "user", source)]))];
    formsByMessage.set(message, forms);
  }
  return forms;
}

// Built only when a quote appears. A short, cut excerpt needs a full scan.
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
