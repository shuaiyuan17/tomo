/**
 * The view of an OpenCode conversation the model is sent: a pure function of
 * the messages the context hook gets (rebuilt from storage for every model
 * call) and Tomo's record (context-store.ts). Each summary block takes its
 * stretch's place as one user message, and pruned tool results become a
 * placeholder (marks only add). Unchanged messages are the hook's own objects;
 * OpenCode's stored history is never written.
 *
 * Deterministic, byte for byte (no clock, map order or environment), so the
 * provider's prompt cache holds across steps, turns and restarts.
 *
 * Ranges and marks are message ids; a `tool` message has none, and goes with
 * the message before it, so a call and its result never sit on two sides.
 *
 * Instruction files: OpenCode injects each `AGENTS.md` once per session,
 * looking in its stored history, so a block never takes one in: it is carried
 * after its block, or the session would lose it for good. Carried files are
 * bounded (`INSTRUCTION_CARRY_CHARS`, newest first; characters, not tokens),
 * and a summary never reads one: a turn that strips them would get it back
 * through the summary.
 *
 * Fails closed: a record that does not fit the messages (unknown id, blocks
 * out of order) makes `renderView` throw, and context.ts sends the plain
 * history and sets the record aside.
 */
import { globalFreshTailStartIdx, localDateTag, type BlockLevel, type BlockScanEvent } from "../../lcm/blocks.js";
import { estimateTokens } from "../../lcm/stats.js";
import { summaryStamp, toolCallText, toolResultText } from "../../lcm/summary-input.js";
import { summaryEventText } from "../../lcm/summary-reader.js";
import type { ContextBlock, ContextState, PruneMark } from "./context-store.js";

/** A message of the context hook, as far as the view reads it. */
interface HookMessage {
  id?: unknown;
  role?: unknown;
  content?: unknown;
  metadata?: unknown;
}

export class ContextViewError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContextViewError";
  }
}

/** What a pruned tool result reads as. */
export function prunedPlaceholder(chars: number): string {
  return `[tool result pruned by Tomo: ${chars} characters]`;
}

/** A block as the model reads it: the same header a block has on the Claude path. */
export function blockText(block: ContextBlock): string {
  return summaryEventText(block.text, block.messages, block.tag);
}

function blockMessage(block: ContextBlock): { role: "user"; content: Array<{ type: "text"; text: string }> } {
  return { role: "user", content: [{ type: "text", text: blockText(block) }] };
}

const idOf = (message: unknown): string | undefined => {
  const id = (message as HookMessage | null)?.id;
  return typeof id === "string" && id !== "" ? id : undefined;
};
const roleOf = (message: unknown): unknown => (message as HookMessage | null)?.role;

/** Positions of the stored ids among `messages`: the first, for an id seen twice. */
function positions(messages: readonly unknown[]): Map<string, number> {
  const at = new Map<string, number>();
  messages.forEach((message, index) => {
    const id = idOf(message);
    if (id !== undefined && !at.has(id)) at.set(id, index);
  });
  return at;
}

/** The last index of the message at `index` together with the tool results answering it. */
function spanEnd(messages: readonly unknown[], index: number): number {
  let end = index;
  while (end + 1 < messages.length && roleOf(messages[end + 1]) === "tool") end += 1;
  return end;
}

interface BlockSpan {
  block: ContextBlock;
  from: number;
  to: number;
}

/** Where each block's stretch is among `messages`. Throws `ContextViewError` when the record does not fit them. */
function blockSpans(messages: readonly unknown[], state: ContextState, at = positions(messages)): BlockSpan[] {
  const spans: BlockSpan[] = [];
  for (const block of state.blocks) {
    const from = at.get(block.firstId);
    const last = at.get(block.lastId);
    if (from === undefined || last === undefined) {
      throw new ContextViewError(`A summary block (${block.tag ?? "untagged"}) covers a message this conversation does not have (${from === undefined ? block.firstId : block.lastId}).`);
    }
    if (last < from) throw new ContextViewError(`A summary block (${block.tag ?? "untagged"}) ends before it starts.`);
    const previous = spans.at(-1);
    if (previous && from <= previous.to) throw new ContextViewError("Two summary blocks cover the same messages, or are out of order.");
    spans.push({ block, from, to: spanEnd(messages, last) });
  }
  return spans;
}

/** A prune mark with the last index it covers. */
interface PlacedMark {
  mark: PruneMark;
  end: number;
}

/** Where each prune mark ends among `messages`. Throws `ContextViewError` when a mark names a message that is not there. */
function placeMarks(messages: readonly unknown[], marks: readonly PruneMark[], at: Map<string, number>): PlacedMark[] {
  return marks.map((mark) => {
    const index = at.get(mark.through);
    if (index === undefined) throw new ContextViewError(`A prune mark names a message this conversation does not have (${mark.through}).`);
    return { mark, end: spanEnd(messages, index) };
  });
}

/** A tool result's size, and whether it is plain text. */
function resultSize(part: { result?: unknown }): { chars: number; text: boolean } {
  const result = part.result as { type?: unknown; value?: unknown } | undefined;
  if (result?.type === "text" && typeof result.value === "string") return { chars: result.value.length, text: true };
  return { chars: JSON.stringify(result ?? null).length, text: false };
}

const covers = (mark: PruneMark, size: { chars: number; text: boolean }): boolean => (size.text || mark.images) && size.chars >= mark.minChars;

/** Same object when nothing changes. With `count`, only results `fresh` covers and no mark does are counted and replaced. */
function pruned(message: unknown, index: number, marks: readonly PlacedMark[], count?: { fresh: PlacedMark; results: number; chars: number }): unknown {
  if (roleOf(message) !== "tool") return message;
  const content = (message as HookMessage).content;
  if (!Array.isArray(content)) return message;
  const live = marks.filter((placed) => index <= placed.end);
  if (count && index > count.fresh.end) return message;
  if (!count && live.length === 0) return message;
  let changed = false;
  const parts = content.map((part: unknown) => {
    const p = part as { type?: unknown; result?: unknown } | null;
    if (p === null || typeof p !== "object" || p.type !== "tool-result") return part;
    const size = resultSize(p);
    const already = live.some((placed) => covers(placed.mark, size));
    if (count ? already || !covers(count.fresh.mark, size) : !already) return part;
    const placeholder = prunedPlaceholder(size.chars);
    if (count) {
      count.results += 1;
      count.chars += Math.max(0, size.chars - placeholder.length);
    }
    changed = true;
    return { ...p, result: { type: "text", value: placeholder } };
  });
  return changed ? { ...(message as object), content: parts } : message;
}

/** Throws `ContextViewError` when the record does not fit `messages`, which is not changed. */
export function renderView(messages: readonly unknown[], state: ContextState, onDropped?: (dropped: DroppedInstructions) => void, carryChars = INSTRUCTION_CARRY_CHARS): unknown[] {
  if (state.blocks.length === 0 && !state.pruned?.length) return [...messages];
  const at = positions(messages);
  const spans = blockSpans(messages, state, at);
  const marks = placeMarks(messages, state.pruned ?? [], at);
  const carried = carriedInstructions(messages, spans, carryChars, onDropped);
  const out: unknown[] = [];
  let next = 0;
  const keep = (until: number): void => {
    for (; next < until; next++) out.push(pruned(messages[next], next, marks));
  };
  for (const span of spans) {
    keep(span.from);
    out.push(blockMessage(span.block));
    // Instruction files are carried past the block as they are (see "Instruction files" in the header).
    for (let i = span.from; i <= span.to; i++) if (carried.has(i)) out.push(messages[i]);
    next = span.to + 1;
  }
  keep(messages.length);
  return out;
}

/** How many characters of instruction files under blocks the view carries at most (see "Instruction files" in the header). */
export const INSTRUCTION_CARRY_CHARS = 32_000;

/** The instruction files under blocks that the view leaves out: how many, and their size. */
export interface DroppedInstructions {
  count: number;
  chars: number;
}

/** The newest instruction files under `spans` that fit `budget` together (JSON length); the rest go, and `onDropped` is told how many. */
function carriedInstructions(messages: readonly unknown[], spans: readonly BlockSpan[], budget: number, onDropped?: (dropped: DroppedInstructions) => void): Set<number> {
  const covered: number[] = [];
  for (const span of spans) for (let i = span.from; i <= span.to; i++) if (isInstruction(messages[i])) covered.push(i);
  const carried = new Set<number>();
  let chars = 0;
  let full = false;
  const dropped: DroppedInstructions = { count: 0, chars: 0 };
  for (let k = covered.length - 1; k >= 0; k--) {
    const index = covered[k]!;
    const size = JSON.stringify(messages[index]).length;
    if (!full && chars + size <= budget) {
      carried.add(index);
      chars += size;
      continue;
    }
    full = true;
    dropped.count += 1;
    dropped.chars += size;
  }
  if (dropped.count > 0) onDropped?.(dropped);
  return carried;
}

/** An instruction file OpenCode loaded after a `read` and stored as a message of its own. */
function isInstruction(message: unknown): boolean {
  return (message as { metadata?: { instruction?: unknown } } | null)?.metadata?.instruction !== undefined;
}

/** What `mark` would add to what the record's marks already prune. Throws `ContextViewError` for a mark naming a missing message. */
export function prunable(messages: readonly unknown[], state: ContextState, mark: PruneMark): { results: number; chars: number } {
  const at = positions(messages);
  const marks = placeMarks(messages, state.pruned ?? [], at);
  const [fresh] = placeMarks(messages, [mark], at);
  const count = { fresh: fresh!, results: 0, chars: 0 };
  const covered = new Set<number>();
  for (const span of blockSpans(messages, state, at)) for (let i = span.from; i <= span.to; i++) covered.add(i);
  messages.forEach((message, index) => { if (!covered.has(index)) pruned(message, index, marks, count); });
  return { results: count.results, chars: count.chars };
}

/** With `mark` added, less the marks it makes redundant (ending no later, asking for no smaller results and no more kinds). */
export function withPruneMark(messages: readonly unknown[], state: ContextState, mark: PruneMark): ContextState {
  const at = positions(messages);
  const end = (m: PruneMark): number => at.get(m.through) ?? Number.POSITIVE_INFINITY;
  const kept = (state.pruned ?? []).filter((old) => !(end(old) <= end(mark) && mark.minChars <= old.minChars && (mark.images || !old.images)));
  return { blocks: state.blocks, pruned: [...kept, mark] };
}

function lastUserIndex(messages: readonly unknown[]): number {
  let i = messages.length - 1;
  while (i >= 0 && !(roleOf(messages[i]) === "user" && idOf(messages[i]) !== undefined)) i--;
  return i;
}

/**
 * `promptId` when it is among `messages`, else the last stored user message.
 * The fallback holds because Tomo stores no other user message in a turn
 * before its only forced compaction (no steering; the overflow note comes after).
 */
export function turnMessageId(messages: readonly unknown[], promptId?: string): string | undefined {
  if (promptId !== undefined && messages.some((message) => idOf(message) === promptId)) return promptId;
  const i = lastUserIndex(messages);
  return i < 0 ? undefined : idOf(messages[i]);
}

/** The id of the newest stored message before `id`: where a prune that must leave the turn in flight alone runs through. */
export function idBefore(messages: readonly unknown[], id: string | undefined): string | undefined {
  if (id === undefined) return undefined;
  const i = messages.findIndex((message) => idOf(message) === id);
  return i < 0 ? undefined : newestId(messages.slice(0, i));
}

/** The id of the newest stored message: where a prune made now runs through. */
export function newestId(messages: readonly unknown[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const id = idOf(messages[i]);
    if (id !== undefined) return id;
  }
  return undefined;
}

/** The conversation as `lcm/blocks.ts` reads one; `spans[i]` is where `events[i]` is among the messages. */
export interface ConversationView {
  events: BlockScanEvent[];
  spans: Array<{ from: number; to: number; block?: ContextBlock }>;
}

/** `times`: when each stored message was created (ms), by id. A message without one matches no day. */
export function conversationView(messages: readonly unknown[], state: ContextState, times: ReadonlyMap<string, number>): ConversationView {
  const spans = blockSpans(messages, state);
  const view: ConversationView = { events: [], spans: [] };
  let next = 0;
  const raw = (until: number): void => {
    for (; next < until; next++) {
      const message = messages[next] as HookMessage;
      const id = idOf(message);
      const role = message?.role;
      if (id === undefined || (role !== "user" && role !== "assistant")) continue;
      const time = times.get(id);
      view.events.push({
        type: role,
        uuid: id,
        ...(time !== undefined ? { timestamp: new Date(time).toISOString() } : {}),
        message: { content: Array.isArray(message.content) || typeof message.content === "string" ? message.content : [] },
      });
      view.spans.push({ from: next, to: spanEnd(messages, next) });
    }
  };
  for (const span of spans) {
    raw(span.from);
    view.events.push({
      type: "user",
      uuid: `block:${span.block.firstId}`,
      isCompactSummary: true,
      ...(span.block.tag ? { blockTag: span.block.tag } : {}),
      timestamp: span.block.createdAt,
      message: { content: blockText(span.block) },
    });
    view.spans.push({ from: span.from, to: span.to, block: span.block });
    next = span.to + 1;
  }
  raw(messages.length);
  return view;
}

/** What a new block over events `fromIdx`…`toIdx` of `view` is, less where it is. */
export interface NewBlock {
  tag?: string;
  level?: BlockLevel;
  period?: string;
  text: string;
  createdAt: string;
  forced?: boolean;
}

/** A new block in place of events `fromIdx`…`toIdx` (earlier blocks inside are replaced). Throws `ContextViewError` for a range that is not one. */
export function withBlock(messages: readonly unknown[], state: ContextState, view: ConversationView, fromIdx: number, toIdx: number, block: NewBlock): ContextState {
  if (!(fromIdx >= 0 && toIdx >= fromIdx && toIdx < view.events.length)) throw new ContextViewError("The range to summarize is not in the conversation.");
  const first = view.spans[fromIdx]!;
  const last = view.spans[toIdx]!;
  const firstId = first.block?.firstId ?? idOf(messages[first.from]);
  const lastId = last.block?.lastId ?? idOf(messages[last.from]);
  if (firstId === undefined || lastId === undefined) throw new ContextViewError("The range to summarize does not start and end on stored messages.");
  let count = 0;
  for (let i = fromIdx; i <= toIdx; i++) count += view.spans[i]!.block?.messages ?? 1;
  const inside = new Set(view.spans.slice(fromIdx, toIdx + 1).flatMap((span) => (span.block ? [span.block] : [])));
  const created: ContextBlock = {
    ...(block.tag ? { tag: block.tag } : {}),
    ...(block.level ? { level: block.level } : {}),
    ...(block.period ? { period: block.period } : {}),
    firstId,
    lastId,
    text: block.text,
    tokens: estimateTokens(block.text),
    messages: count,
    createdAt: block.createdAt,
    ...(block.forced ? { forced: true } : {}),
  };
  const kept = state.blocks.filter((existing) => !inside.has(existing));
  // In conversation order: before the first kept block that starts after the new one.
  const at = positions(messages);
  const insertAt = kept.findIndex((existing) => (at.get(existing.firstId) ?? -1) > first.from);
  const blocks = insertAt < 0 ? [...kept, created] : [...kept.slice(0, insertAt), created, ...kept.slice(insertAt)];
  const next: ContextState = { blocks, ...(state.pruned?.length ? { pruned: state.pruned } : {}) };
  // The new record must render: the same check every model call makes.
  blockSpans(messages, next, at);
  return next;
}

/** An instruction file renders as nothing (see the header). */
function renderMessage(message: unknown, stamp: string): string {
  if (isInstruction(message)) return "";
  const role = roleOf(message);
  const content = (message as HookMessage | null)?.content;
  const parts: string[] = [];
  for (const part of typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : []) {
    const p = part as { type?: unknown; text?: unknown; name?: unknown; input?: unknown; result?: unknown } | null;
    if (p === null || typeof p !== "object") continue;
    if (p.type === "text" && typeof p.text === "string") parts.push(p.text);
    else if (p.type === "tool-call") parts.push(toolCallText(p.name, p.input));
    else if (p.type === "tool-result") {
      const result = p.result as { type?: unknown; value?: unknown } | undefined;
      const text = typeof result?.value === "string" ? result.value : JSON.stringify(result ?? null);
      parts.push(toolResultText(text));
    } else if (p.type === "file" || p.type === "image") parts.push("[file]");
  }
  const body = parts.join("\n").trim();
  if (!body) return "";
  return role === "tool" ? `${stamp} ${body}` : `${stamp} ${String(role)}: ${body}`;
}

/** The original text of events `fromIdx`…`toIdx`, for a summary call. */
export function summaryInput(messages: readonly unknown[], view: ConversationView, fromIdx: number, toIdx: number): string {
  const lines: string[] = [];
  for (let i = fromIdx; i <= toIdx; i++) {
    const span = view.spans[i]!;
    const stamp = `[${summaryStamp(view.events[i]!.timestamp)}]`;
    if (span.block) {
      lines.push(`${stamp} [earlier summary]\n${span.block.text}`);
      continue;
    }
    for (let m = span.from; m <= span.to; m++) {
      const line = renderMessage(messages[m], stamp);
      if (line) lines.push(line);
    }
  }
  return lines.join("\n\n");
}

/** The stretch a forced compaction summarizes. */
export interface ForcedStretch {
  fromIdx: number;
  toIdx: number;
  /** `daily <day>` when the day has no other block (an adjacent one of that day is absorbed into this one). */
  tag?: string;
  period?: string;
  from: string;
  to: string;
  events: number;
  label: string;
}

/**
 * The oldest raw stretch of one local day to summarize on overflow, or null.
 * It stops before the fresh tail (`minTail` when `freshTail` leaves nothing),
 * `stopBefore`, any block, and `maxInputTokens` (one message at least). The
 * view's `selectOldestStretch`, where a call and its result cannot be split.
 */
export function selectForcedStretch(messages: readonly unknown[], view: ConversationView, opts: { freshTail: number; minTail: number; maxInputTokens: number; stopBefore?: number }): ForcedStretch | null {
  const { events } = view;
  // The turn in flight (from `stopBefore`, its user message) is never summarized, however few messages the tail counts.
  const limit = opts.stopBefore ?? events.length;
  let tailStart = Math.min(globalFreshTailStartIdx(events, opts.freshTail), limit);
  const firstRaw = events.findIndex((event) => !event.isCompactSummary);
  if (firstRaw < 0) return null;
  if (tailStart <= firstRaw) tailStart = Math.min(globalFreshTailStartIdx(events, opts.minTail), limit);
  if (tailStart <= firstRaw) return null;

  const start = firstRaw;
  const day = events[start]!.timestamp ? localDateTag(new Date(events[start]!.timestamp!)) : undefined;
  let end = start;
  let tokens = estimateTokens(summaryInput(messages, view, start, start));
  for (let i = start + 1; i < tailStart; i++) {
    const event = events[i]!;
    if (event.isCompactSummary) break;
    if (day === undefined || !event.timestamp || localDateTag(new Date(event.timestamp)) !== day) break;
    const more = estimateTokens(summaryInput(messages, view, i, i));
    if (tokens + more > opts.maxInputTokens) break;
    tokens += more;
    end = i;
  }

  let fromIdx = start;
  let tag: string | undefined;
  if (day !== undefined) {
    const dayTag = `daily ${day}`;
    const before = events[start - 1];
    const others = events.filter((event, index) => event.isCompactSummary && event.blockTag === dayTag && index !== start - 1);
    if (before?.isCompactSummary && before.blockTag === dayTag && others.length === 0) {
      // The day's own block right before the stretch: it is folded into the new one.
      fromIdx = start - 1;
      tag = dayTag;
    } else if (!events.some((event) => event.isCompactSummary && event.blockTag === dayTag)) {
      tag = dayTag;
    }
  }
  const wholeDay = day !== undefined && !events.slice(end + 1).some((event) => !event.isCompactSummary && event.timestamp && localDateTag(new Date(event.timestamp)) === day);
  return {
    fromIdx,
    toIdx: end,
    ...(tag ? { tag, period: day } : {}),
    from: summaryStamp(events[start]!.timestamp),
    to: summaryStamp(events[end]!.timestamp),
    events: end - start + 1,
    label: day === undefined ? "messages with no date" : wholeDay ? `whole day ${day}` : `part of ${day}`,
  };
}
