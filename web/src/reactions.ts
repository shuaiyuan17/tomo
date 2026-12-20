import type { HistoryMessage, SubagentItem, WebReaction, WebRequest } from "../../src/web/protocol.js";
// Not from protocol.ts: a value import from there would bring zod (and its eval probe) into the page.
import { WEB_REPLY_TEXT_LIMIT } from "../../src/web/reply-limits.js";
import { parseReply, quotableText, quotedMatches, type ReplyContext } from "./reply.js";
import { i18n } from "./i18n/index.js";

/**
 * Tapbacks in the chat. The owner's reactions (from this page, or an iMessage
 * tapback) are recorded in the transcript as the iMessage channel words them
 * (src/channels/text-utils.ts formatReactionMarker):
 *   [reacting to: "<excerpt>"] [tapback: <reaction>]
 *   [tapback: <reaction> on an earlier message]
 * Tomo's own reactions on web messages are not in the transcript: the daemon
 * keeps them by request id (bootstrap `reactions`, `reaction` events). On a
 * message from another channel (an iMessage, a Telegram message) they are
 * read from the conversation's own react_to_message calls, whose result names
 * the message (agentReactCalls).
 */
/** `kind`: one of the six (absent: a custom emoji tapback from iMessage). */
export interface ReactionKind { kind?: WebReaction; emoji: string; label: string; verb: string }

/** iMessage's six tapbacks, in its order. */
export const REACTIONS: ReadonlyArray<ReactionKind & { kind: WebReaction }> = [
  { kind: "love", emoji: "❤️", get label() { return i18n.t("chat:reaction.label.love"); }, get verb() { return i18n.t("chat:reaction.verb.love"); } },
  { kind: "like", emoji: "👍", get label() { return i18n.t("chat:reaction.label.like"); }, get verb() { return i18n.t("chat:reaction.verb.like"); } },
  { kind: "dislike", emoji: "👎", get label() { return i18n.t("chat:reaction.label.dislike"); }, get verb() { return i18n.t("chat:reaction.verb.dislike"); } },
  { kind: "laugh", emoji: "😂", get label() { return i18n.t("chat:reaction.label.laugh"); }, get verb() { return i18n.t("chat:reaction.verb.laugh"); } },
  { kind: "emphasize", emoji: "‼️", get label() { return i18n.t("chat:reaction.label.emphasize"); }, get verb() { return i18n.t("chat:reaction.verb.emphasize"); } },
  { kind: "question", emoji: "❓", get label() { return i18n.t("chat:reaction.label.question"); }, get verb() { return i18n.t("chat:reaction.verb.question"); } },
];
/** Names a recorded tapback may carry beyond ours (imsg's spellings). */
const ALIASES: Record<string, WebReaction> = { loved: "love", heart: "love", liked: "like", thumbsup: "like", disliked: "dislike",
  thumbsdown: "dislike", haha: "laugh", laughed: "laugh", emphasis: "emphasize", emphasized: "emphasize", exclamation: "emphasize", questioned: "question" };

/** One of the six, or a custom emoji tapback shown as it is. */
export function reactionKind(name: string): ReactionKind {
  const key = name.trim().toLowerCase();
  const found = REACTIONS.find((r) => r.kind === key || r.kind === ALIASES[key]);
  // The verb is read when shown (a getter, like the six), so a parsed and cached tapback follows a language switch.
  return found ?? { emoji: name.trim(), label: name.trim(), get verb() { return i18n.t("chat:reaction.verb.other"); } };
}

const TAPBACK = /^\[tapback: ([^\]\n]+?)\]\s*$/;
const TAPBACK_UNQUOTED = /^\[tapback: ([^\]\n]+?) on an earlier message\]\s*$/;

/** A tapback record, or undefined for any other message. `reply` is what it reacted to (absent: unknown). */
export function parseTapback(content: string): { reaction: ReactionKind; reply?: ReplyContext } | undefined {
  const { reply, body } = parseReply(content);
  if (reply?.verb === "reacting") {
    const name = TAPBACK.exec(body.trim())?.[1];
    return name === undefined ? undefined : { reaction: reactionKind(name), reply };
  }
  if (reply) return undefined;
  const name = TAPBACK_UNQUOTED.exec(content.trim())?.[1];
  return name === undefined ? undefined : { reaction: reactionKind(name) };
}

type ReactionFrom = "you" | "agent" | "participant";
export interface ShownReaction {
  from: ReactionFrom; reaction: ReactionKind; pending?: boolean;
  /** A recorded tapback's own time and channel (its pill says them: the line that would is not shown). */
  at?: number; channel?: string;
}

/** A pending reaction's quote, read as a reply marker reads its excerpt. */
function pendingQuote(request: WebRequest): ReplyContext | undefined {
  const text = request.reply?.text.replace(/\s+/g, " ").trim();
  return text ? { verb: "reacting", excerpt: text, truncated: text.endsWith("…") } : undefined;
}

/** A quote this long names its message even with older history not loaded yet (a short "OK" does not). */
const DISTINCTIVE_QUOTE = 24;

/**
 * The one message a quote can only mean: the only loaded match, and either nothing older is left to load
 * or the quote is long enough to be distinctive. None when nothing matches or it could be another (a pill
 * there would be a guess, and "Load earlier" could move it).
 */
function onlyMatch(list: readonly HistoryMessage[], index: number, quote: ReplyContext, complete: boolean): HistoryMessage | undefined {
  const matches = quotedMatches(list, index, quote, 2);
  if (matches.length !== 1) return undefined;
  const text = (quote.excerpt ?? "").replace(/\s+/g, " ").replace(/…$/, "").trim();
  return complete || [...text].length >= DISTINCTIVE_QUOTE ? matches[0] : undefined;
}

/**
 * The recorded tapbacks whose message was found, and found for sure: target id → the latest tapback
 * on it (its reaction, its own message id, time and channel). A tapback whose quote fits several
 * messages ("OK") gets no pill and keeps its line.
 */
function recordedTapbacks(messages: readonly HistoryMessage[], complete: boolean): Map<string, { reaction: ReactionKind; tapbackId: string; at: number; channel?: string }> {
  const out = new Map<string, { reaction: ReactionKind; tapbackId: string; at: number; channel?: string }>();
  messages.forEach((message, index) => {
    if (message.role !== "user") return;
    const tapback = parseTapback(message.content);
    const target = tapback?.reply && onlyMatch(messages, index, tapback.reply, complete);
    if (target) out.set(target.id, { reaction: tapback.reaction, tapbackId: message.id, at: message.timestamp, channel: message.channel });
  });
  return out;
}

/** This page's pending tapbacks whose message was found: target id → the pending reaction (it replaces a recorded one's pill). */
function pendingTapbacks(messages: readonly HistoryMessage[], pending: readonly WebRequest[], complete: boolean): Map<string, ShownReaction> {
  const out = new Map<string, ShownReaction>();
  for (const request of pending) {
    const quote = request.reply?.reaction ? pendingQuote(request) : undefined;
    const target = quote && onlyMatch(messages, messages.length, quote, complete);
    if (target) out.set(target.id, { from: "you", reaction: reactionKind(request.reply!.reaction!), pending: true });
  }
  return out;
}

/**
 * The recorded tapbacks the chat shows as a pill on the message they reacted to (the latest per
 * message, unless a pending one of this page's has taken its pill): their own line would say the same
 * thing again. A tapback whose message is not loaded or not certain (onlyMatch; `complete`: no older
 * history left to load), one a later tapback replaced, or one whose pill a pending tapback is showing
 * instead keeps its line.
 */
export function pilledTapbacks(messages: readonly HistoryMessage[], pending: readonly WebRequest[] = [], complete = true): Set<string> {
  return reactionState(messages, pending, {}, false, complete).pilled;
}

/**
 * Who reacted to each message, by message id (history messages) or request
 * id (pending web messages). One reaction per sender per message, the latest
 * winning, as on iMessage: the owner's (recorded tapbacks, then this page's
 * pending ones), then Tomo's.
 */
export function collectReactions(messages: readonly HistoryMessage[], pending: readonly WebRequest[],
  agentReactions: Readonly<Record<string, WebReaction>>, group: boolean, complete = true): Map<string, ShownReaction[]> {
  return reactionState(messages, pending, agentReactions, group, complete).reactions;
}

/** One of Tomo's react_to_message calls that went through, with the message the daemon put it on (ToolOutcome `reacted`). */
export interface AgentReactCall { id: string; ts: number; reaction: string; remove: boolean; channel: string; at: number; text: string }

/**
 * Tomo's react_to_message calls that went through and name their message, from a conversation's tool
 * calls, in time order. The daemon names the message only when it is in this conversation's own
 * transcript; a call still running, one that failed, and older records (no `reacted`) are left out.
 */
export function agentReactCalls(items: readonly SubagentItem[]): AgentReactCall[] {
  const asked = new Map<string, { reaction: string; remove: boolean }>();
  for (const item of items) {
    if (item.kind === "tool" && item.activity?.kind === "react_to_message") asked.set(item.toolUseId, { reaction: item.activity.reaction, remove: !!item.activity.remove });
  }
  const out: AgentReactCall[] = [];
  for (const item of items) {
    if (item.kind !== "result" || item.isError || !item.outcome?.reacted) continue;
    const call = asked.get(item.toolUseId);
    if (call) out.push({ id: item.toolUseId, ts: item.ts ?? 0, ...call, ...item.outcome.reacted });
  }
  return out.sort((a, b) => a.ts - b.ts);
}

/** The same calls (each poll of the tool calls makes a new list): the chat keeps the old one, and recomputes nothing. */
export function sameReactCalls(a: readonly AgentReactCall[], b: readonly AgentReactCall[]): boolean {
  return a === b || (a.length === b.length && a.every((call, i) => call.id === b[i]?.id));
}

const squeezed = (text: string) => text.replace(/\s+/g, " ").trim();
/** The daemon's cut of a Target's text (proactive-send REACTED_TEXT_LIMIT), in code points. */
const REACTED_TEXT_LIMIT = 60;

/**
 * Whether a recorded message's content is the one a Target's text names: the daemon sends the record's
 * own words (a group line with its sender in front), whitespace squeezed, cut at REACTED_TEXT_LIMIT code points. Shorter
 * than that, it is the whole text: equal, not merely contained ("ok" is not "ok, looks good").
 */
function contentFits(content: string, text: string): boolean {
  const whole = squeezed(content);
  return [...text].length < REACTED_TEXT_LIMIT ? whole === text : whole.startsWith(text);
}

/**
 * Each call's message, by its id: the one message of the owner's (or a participant's) with the call's
 * channel and timestamp whose words are the call's (contentFits). None when it is not loaded, or more
 * than one fits: no pill is better than one on the wrong bubble.
 */
function reactTargets(messages: readonly HistoryMessage[], calls: readonly AgentReactCall[]): Map<string, HistoryMessage> {
  const out = new Map<string, HistoryMessage>();
  if (!calls.length) return out;
  const found = new Map<string, HistoryMessage[]>(calls.map((call) => [`${call.channel}\u0000${call.at}`, []]));
  for (const message of messages) {
    if (message.role === "user") found.get(`${message.channel}\u0000${message.timestamp}`)?.push(message);
  }
  for (const call of calls) {
    const fits = found.get(`${call.channel}\u0000${call.at}`)!.filter((m) => !parseTapback(m.content) && contentFits(m.content, call.text));
    const [fit, ...others] = fits;
    if (fit && !others.length) out.set(call.id, fit);
  }
  return out;
}

/** Derive hidden lines and their pills together so each tapback is matched once. */
export function reactionState(messages: readonly HistoryMessage[], pending: readonly WebRequest[],
  agentReactions: Readonly<Record<string, WebReaction>>, group: boolean, complete: boolean, agentCalls: readonly AgentReactCall[] = []) {
  const recorded = recordedTapbacks(messages, complete);
  const replaced = pendingTapbacks(messages, pending, complete);
  const pilled = new Set<string>();
  for (const [target, tapback] of recorded) if (!replaced.has(target)) pilled.add(tapback.tapbackId);
  const owner = new Map<string, ShownReaction>();
  for (const [targetId, { reaction, at, channel }] of recorded) owner.set(targetId, { from: group ? "participant" : "you", reaction, at, channel });
  for (const [targetId, reaction] of replaced) owner.set(targetId, reaction);
  const out = new Map<string, ShownReaction[]>();
  for (const [id, reaction] of owner) out.set(id, [reaction]);
  const byRequest = new Map(messages.filter((m) => m.role === "user" && m.requestId).map((m) => [m.requestId!, m.id]));
  for (const [requestId, kind] of Object.entries(agentReactions)) {
    const id = byRequest.get(requestId) ?? (pending.some((r) => r.requestId === requestId) ? requestId : undefined);
    if (id) out.set(id, [...(out.get(id) ?? []), { from: "agent", reaction: reactionKind(kind) }]);
  }
  // On other channels' messages, from the calls (the daemon names each one's message): one per message, the
  // latest winning, a removal taking it back. A web message's is the daemon's record (above).
  const called = new Map<string, string>();
  const targets = reactTargets(messages, agentCalls);
  for (const call of agentCalls) {
    const target = targets.get(call.id);
    if (!target || target.requestId) continue;
    called.delete(target.id);
    if (!call.remove) called.set(target.id, call.reaction);
  }
  for (const [id, kind] of called) out.set(id, [...(out.get(id) ?? []), { from: "agent", reaction: reactionKind(kind) }]);
  return { pilled, reactions: out };
}

/**
 * What a reply or reaction from this page quotes of a message (the agent sees
 * its first 60 code points). Cut to the server's limit, which counts UTF-16
 * units as every string length does (an emoji is two), never between the two
 * halves of a surrogate pair.
 */
export function quoteFor(message: { role: string; content: string }, limit = WEB_REPLY_TEXT_LIMIT): string {
  const text = quotableText(message.role, message.content);
  if (text.length <= limit) return text;
  const high = text.charCodeAt(limit - 1);
  return text.slice(0, high >= 0xd800 && high <= 0xdbff ? limit - 1 : limit);
}
