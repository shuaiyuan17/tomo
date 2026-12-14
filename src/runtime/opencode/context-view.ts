/**
 * The view of an OpenCode conversation the model is sent: a pure function of
 * the messages OpenCode hands the plugin's context hook (its stored history,
 * rebuilt for every model call) and Tomo's record (context-store.ts).
 *
 *   [older messages] [block] [messages] [block] … [newest messages]
 *
 * Each summary block takes the place of its stretch, as one user message
 * holding the block's text; tool results any prune mark covers are a short
 * placeholder (marks only add: a result pruned once stays pruned). Nothing else changes: the messages are the hook's own
 * objects, passed on untouched, and a changed one is a new object, so
 * OpenCode's stored history is never written (it is re-read from the
 * database on every step either way).
 *
 * DETERMINISTIC. The same record and the same messages give the same view,
 * byte for byte: nothing in it is read from a clock, a map's order or the
 * environment. So the provider's prompt cache holds across steps, turns and
 * restarts; only a new block or a moved prune mark changes the view, from
 * the first message it touches on, as a rollup or prune does on the Claude
 * path.
 *
 * WHERE A MARK FALLS. OpenCode's user and assistant messages carry their
 * stored id (`msg_…`); a `tool` message, the results of the calls the
 * assistant message before it made, carries none. Every range and mark is an
 * id, and its end takes the `tool` messages right after it along: a call and
 * its result are never on two sides of a mark.
 *
 * INSTRUCTION FILES. An `AGENTS.md` OpenCode loads after a `read` is stored
 * as a message of its own (`metadata.instruction`), and OpenCode injects each
 * file once per session: it looks for it in the stored history, not in the
 * view. So a block never takes one in: the view carries it, as it is, right
 * after the block whose stretch holds it, or the session would lose the file
 * for good. Carried files cannot be compacted, so they are bounded: of those
 * under blocks, the newest are carried up to `INSTRUCTION_CARRY_CHARS` in
 * all, and the first one that does not fit and every older one are left out
 * of the view (the caller is told, `renderView`'s `onDropped`). So a session
 * that read many folders cannot pile up more of them than a summary can make
 * room for. The budget is a number of characters, not of the model's
 * tokens, so it is no promise for a small window: an overflow recovery that
 * is still over its safe line after summarizing leaves every carried file out
 * for the rest of the conversation (context.ts, `carryChars` 0), as before
 * they were carried. And a
 * summary call never reads one (`summaryInput`): a turn that
 * strips them (a group's, a summoned one's; the plugin's context hook drops
 * them from every model call) never sent it, and a summary would carry it
 * into every later call, past that strip.
 *
 * FAILS CLOSED. A block or mark naming an id that is not among the messages,
 * blocks out of order or overlapping: the history is not the one the record
 * was written for, and `renderView` throws rather than guess what to leave
 * out. The caller (context.ts) then sends the plain history for that call
 * and sets the record aside.
 */
import { globalFreshTailStartIdx, localDateTag, type BlockLevel, type BlockScanEvent } from "../../lcm/blocks.js";
import { estimateTokens } from "../../lcm/stats.js";
import { summaryEventText } from "../../lcm/summary-reader.js";
import type { ContextBlock, ContextState, PruneMark } from "./context-store.js";

/** A message of the context hook, as far as the view reads it. */
export interface HookMessage {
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

export interface BlockSpan {
  block: ContextBlock;
  from: number;
  to: number;
}

/** Where each block's stretch is among `messages`. Throws `ContextViewError` when the record does not fit them. */
export function blockSpans(messages: readonly unknown[], state: ContextState, at = positions(messages)): BlockSpan[] {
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

/**
 * `message` (at `index`) with the tool results a mark covers replaced; the
 * same object when nothing changes. With `count`, only results `fresh` covers
 * and none of `marks` does are counted (and replaced).
 */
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

/**
 * The messages the model is sent. Throws `ContextViewError` when the record
 * does not fit `messages` (see FAILS CLOSED). `messages` is not changed.
 */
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
    // Instruction files are carried past the block as they are (see INSTRUCTION FILES).
    for (let i = span.from; i <= span.to; i++) if (carried.has(i)) out.push(messages[i]);
    next = span.to + 1;
  }
  keep(messages.length);
  return out;
}

/** How many characters of instruction files under blocks the view carries at most (see INSTRUCTION FILES). */
export const INSTRUCTION_CARRY_CHARS = 32_000;

/** The instruction files under blocks that the view leaves out: how many, and their size. */
export interface DroppedInstructions {
  count: number;
  chars: number;
}

/**
 * The indexes of the instruction files under `spans` that the view carries:
 * the newest, while they fit in `budget` together (a
 * message's size is its JSON's length). The first one that does not fit and
 * every older one are left out, and `onDropped` is told how many.
 */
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
export function isInstruction(message: unknown): boolean {
  return (message as { metadata?: { instruction?: unknown } } | null)?.metadata?.instruction !== undefined;
}

/**
 * What adding `mark` would take out of the view that the record's marks do
 * not already: results outside any block that `mark` covers and no earlier
 * mark does. Throws `ContextViewError` when a mark names a message that is
 * not there.
 */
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

/**
 * The record's marks with `mark` added, less those it makes redundant (one
 * that ends no later, asks for no smaller results and no more kinds).
 */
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
 * The id of the turn in flight's user message: `promptId` (the id OpenCode
 * gave the turn's prompt) when it is among `messages`; else the last stored
 * user message. That fallback holds while nothing else is stored as a user
 * message after the turn's prompt: Tomo sends no steering, and the one
 * other prompt it sends in a turn (the overflow note) comes after the
 * turn's only forced compaction.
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

/**
 * The conversation as the rollup logic of `lcm/blocks.ts` reads one: each
 * block as a summary record, each stored user or assistant message as a
 * record of its own, in view order. `spans[i]` is where `events[i]` is among
 * the messages.
 */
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

/**
 * The record with a new block in place of events `fromIdx`…`toIdx` of
 * `view` (raw messages and earlier blocks alike: a block inside the range is
 * replaced by the new one). Throws `ContextViewError` for a range that is
 * not one.
 */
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

const pad = (n: number): string => String(n).padStart(2, "0");
function localStamp(time: string | undefined): string {
  if (!time) return "?";
  const d = new Date(time);
  if (Number.isNaN(d.getTime())) return "?";
  return `${localDateTag(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const clip = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max)}… [${text.length - max} more chars]`);
const TOOL_RESULT_CHARS = 1_500;
const TOOL_INPUT_CHARS = 300;

/**
 * One message as a summary call reads it (as `renderEventForSummary` renders an SDK record).
 * An instruction file is not read at all (see INSTRUCTION FILES).
 */
function renderMessage(message: unknown, stamp: string): string {
  if (isInstruction(message)) return "";
  const role = roleOf(message);
  const content = (message as HookMessage | null)?.content;
  const parts: string[] = [];
  for (const part of typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : []) {
    const p = part as { type?: unknown; text?: unknown; name?: unknown; input?: unknown; result?: unknown } | null;
    if (p === null || typeof p !== "object") continue;
    if (p.type === "text" && typeof p.text === "string") parts.push(p.text);
    else if (p.type === "tool-call") parts.push(`[called ${String(p.name ?? "tool")} ${clip(JSON.stringify(p.input ?? {}), TOOL_INPUT_CHARS)}]`);
    else if (p.type === "tool-result") {
      const result = p.result as { type?: unknown; value?: unknown } | undefined;
      const text = typeof result?.value === "string" ? result.value : JSON.stringify(result ?? null);
      parts.push(`[tool result: ${clip(text, TOOL_RESULT_CHARS)}]`);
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
    const stamp = `[${localStamp(view.events[i]!.timestamp)}]`;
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
 * The oldest raw stretch to summarize when the window overflowed, or null:
 * contiguous raw messages of one local day, from the oldest one outside a
 * block, stopping before the fresh tail (`freshTail` conversational turns,
 * or `minTail` when that leaves nothing), before event `stopBefore` (the
 * turn in flight's user message), before any block, and before
 * `maxInputTokens` of rendered text (one message at least). The counterpart
 * of `selectOldestStretch` (lcm/force-compact.ts) for a view, where a cut
 * between a call and its result cannot happen.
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
    from: localStamp(events[start]!.timestamp),
    to: localStamp(events[end]!.timestamp),
    events: end - start + 1,
    label: day === undefined ? "messages with no date" : wholeDay ? `whole day ${day}` : `part of ${day}`,
  };
}
