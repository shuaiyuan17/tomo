import type { HistoryMessage, SessionTools, SubagentItem, WebRequest, WebSnapshot } from "../../src/web/protocol.js";
import { groupRows, viewRows, type ViewBlock, type ViewRow } from "./subagent.js";
import { shownOnMessage } from "./activity.js";
import { appendedIds } from "./motion.js";
import { i18n } from "./i18n/index.js";

/**
 * The main chat's inline tool calls: pure state, kept out of React so it is
 * testable. The rows, grouping and labels are the task view's (subagent.ts);
 * this only reads them from the session's transcript and places them
 * between the chat's own messages by time.
 */

/**
 * `complete: false`: the first scan stopped at its cap before reaching the oldest loaded message (older calls are not shown).
 * `unreadable`: the server met transcript lines it could not read since the last fresh scan (some calls may be missing).
 */
export interface ToolsState { transcript: string; end: number; items: SubagentItem[]; complete: boolean; unreadable: boolean }
export const NO_TOOLS: ToolsState = { transcript: "", end: 0, items: [], complete: true, unreadable: false };
/** Items kept in memory for one conversation; the oldest go first. */
const MAX_KEPT_TOOL_ITEMS = 2_000;

/**
 * A tail read (`after`) appends what is new, by item id (a byte offset, so stable). A fresh scan (`from`) brings the
 * latest calls up to a cap: those before them that are here stay. It replaces them when the transcript is another, or shorter.
 */
export function mergeTools(state: ToolsState, page: SessionTools, kind: "full" | "newer"): ToolsState {
  if (kind === "full" || page.transcript !== state.transcript) {
    const read = new Set(page.items.map((item) => item.id));
    const before = page.transcript === state.transcript && page.end >= state.end ? state.items.filter((item) => !read.has(item.id)) : [];
    return { transcript: page.transcript, end: page.end, items: [...before, ...page.items].slice(-MAX_KEPT_TOOL_ITEMS), complete: page.complete, unreadable: !!page.unreadable };
  }
  const seen = new Set(state.items.map((item) => item.id));
  const fresh = page.items.filter((item) => !seen.has(item.id));
  const end = Math.max(state.end, page.end), unreadable = state.unreadable || !!page.unreadable;
  // Nothing new (most polls while a turn runs): the same state, so the chat does not re-render for it.
  if (!fresh.length && end === state.end && unreadable === state.unreadable) return state;
  const items = fresh.length ? [...state.items, ...fresh].slice(-MAX_KEPT_TOOL_ITEMS) : state.items;
  return { transcript: state.transcript, end, items, complete: state.complete, unreadable };
}

/** A tool block in the chat, keyed so its open/closed state survives paging and live updates. */
export type ToolBlock = Extract<ViewBlock, { kind: "tool" | "group" | "todos" | "sources" | "card" | "more" }> & { key: string };
export type LiveBlock = WebSnapshot["blocks"][number];
/** What a turn put out, in order: its steps, and the words of a reply still being written. */
export type TurnOutput = ToolBlock | { kind: "live"; key: string; block: LiveBlock };
/** A recorded reply's words with the steps made between them. */
export type ReplyPart = { kind: "words"; key: string; text: string } | ToolBlock;
/** `parts`: only when steps were made between its words; else the message is its `content` whole. */
export type TimelineEntry = { kind: "message"; message: HistoryMessage; parts?: ReplyPart[] } | { kind: "tools"; block: TurnOutput };

/** A run of calls is keyed by its first call (a run only grows at its end); todos and sources carry their own key. */
const keyed = (block: ToolBlock): ToolBlock => block.kind === "group" ? { ...block, key: `calls:${block.key}` }
  : block.kind === "tool" ? { ...block, key: `call:${block.row.toolUseId}` } : block;
const isToolBlock = (block: ViewBlock): block is ToolBlock => block.kind === "tool" || block.kind === "group" || block.kind === "todos" || block.kind === "sources" || block.kind === "card" || block.kind === "more";

const pieces = new WeakMap<HistoryMessage, { cuts: string; messages: HistoryMessage[] }>();
/**
 * The history as it was said. A reply is recorded once, when its turn is over (`said`: when each of its
 * blocks was written): a message of the owner's that came in between splits it, and each piece stands
 * where, and is dated when, its last words were written. The last piece keeps the record's id. The same
 * record gives the same objects, so memoized rows stay as they are.
 */
export function asSaid(messages: readonly HistoryMessage[]): readonly HistoryMessage[] {
  if (!messages.some((message) => message.said?.length)) return messages;
  const others = messages.filter((message) => message.role === "user").map((message) => message.timestamp);
  return messages.flatMap((message) => {
    const said = message.said;
    if (!said?.length) return [message];
    const cuts = said.flatMap(({ at }, i) => i && others.some((time) => time > said[i - 1]!.at && time <= at) ? [i] : []);
    const known = pieces.get(message);
    if (known?.cuts === cuts.join()) return known.messages;
    const made = [0, ...cuts].map((from, i) => {
      const own = said.slice(from, cuts[i]), start = from ? own[0]!.start : 0;
      return { ...message, ...(i < cuts.length ? { id: `${message.id}~${i}` } : {}), content: i < cuts.length ? message.content.slice(start, said[cuts[i]!]!.start).trimEnd() : message.content.slice(start),
        timestamp: own.at(-1)!.at, said: own.map((block) => ({ start: block.start - start, at: block.at })) };
    });
    pieces.set(message, { cuts: cuts.join(), messages: made });
    return made;
  }).sort((a, b) => a.timestamp - b.timestamp);
}

/** When the first words of a message were written. */
export const saidFrom = (message: HistoryMessage) => message.said?.[0]?.at ?? message.timestamp;

/**
 * Messages (`asSaid`) in order with the tool calls made before each placed in front of
 * it: the calls of one turn fold into a group (one call stays a row), the
 * text is never folded; the turn's todo list and the pages it used are their
 * own rows (groupRows). Calls made between a reply's words are among its `parts`.
 * Calls after the last message are `trailing` (the turn still running). Calls before `since`
 * (the oldest loaded message, when older history is not loaded yet), calls without a time and calls whose
 * effect shows on a message itself (a reaction: shownOnMessage) are left out.
 *
 * `live`: the running turn's words, placed among its calls by when they were written (without a time, from
 * an older Tomo: after them). `pending`: the owner's messages not recorded yet; what came before each is `beforePending`.
 */
export function interleave(messages: readonly HistoryMessage[], items: readonly SubagentItem[], since = 0,
  { live = [], pending = [] }: { live?: readonly LiveBlock[]; pending?: readonly WebRequest[] } = {}):
  { entries: TimelineEntry[]; beforePending: TurnOutput[][]; trailing: TurnOutput[] } {
  const times = new Map<string, number>();
  for (const item of items) if ((item.kind === "tool" || item.kind === "todos") && item.ts !== undefined) times.set(item.id, item.ts);
  const rows = viewRows([...items]).filter((row) => (row.kind === "tool" || row.kind === "todos") && (times.get(row.id) ?? -1) >= since
    && !(row.kind === "tool" && shownOnMessage(row)));
  let nextRow = 0, nextLive = 0;
  /** What the turn put out before `time` and was not placed yet. Words written in the same instant as a call lead to it. */
  const outputBefore = (time: number): ViewRow[] => {
    const run: ViewRow[] = [];
    for (;;) {
      const row = rows[nextRow], block = live[nextLive];
      const rowAt = row ? times.get(row.id)! : Infinity, liveAt = block ? block.at ?? Infinity : Infinity;
      if (block && liveAt < time && liveAt <= rowAt) { run.push({ kind: "text", id: block.id, text: "", truncated: false }); nextLive++; }
      else if (row && rowAt < time) { run.push(row); nextRow++; }
      else return run;
    }
  };
  const byId = new Map(live.map((block) => [block.id, block]));
  const output = (blocks: readonly ViewBlock[]): TurnOutput[] => blocks.flatMap((block): TurnOutput[] => {
    if (isToolBlock(block)) return [keyed(block)];
    const words = block.kind === "text" ? byId.get(block.row.id) : undefined;
    return words ? [{ kind: "live", key: words.id, block: words }] : [];
  });
  const before = (blocks: readonly ViewBlock[]) => output(blocks).map((block) => ({ kind: "tools" as const, block }));

  const entries: TimelineEntry[] = [];
  for (const message of messages) {
    const said = message.said ?? [];
    if (!said.length) { entries.push(...before(groupRows(outputBefore(message.timestamp))), { kind: "message", message }); continue; }
    const run: ViewRow[] = [], words = new Map<string, number>();
    for (const [i, { at }] of said.entries()) {
      const id = `${message.id}:${i}`;
      words.set(id, i);
      run.push(...outputBefore(at), { kind: "text", id, text: "", truncated: false });
    }
    const blocks = groupRows(run);
    const wordsAt = (block: ViewBlock | undefined) => block?.kind === "text" ? words.get(block.row.id) : undefined;
    const first = blocks.findIndex((block) => wordsAt(block) !== undefined);
    const parts: ReplyPart[] = [];
    for (let i = first; i < blocks.length; i++) {
      const block = blocks[i]!, from = wordsAt(block);
      if (from === undefined) { if (isToolBlock(block)) parts.push(keyed(block)); continue; }
      let to = from + 1;
      while (wordsAt(blocks[i + 1]) === to) { to++; i++; }
      parts.push({ kind: "words", key: `words:${from}`, text: message.content.slice(from ? said[from]!.start : 0, said[to]?.start) });
    }
    // (Another turn's words still being written have no place inside this one.)
    const strays = before(blocks.slice(first)).filter((entry) => entry.block.kind === "live");
    entries.push(...before(blocks.slice(0, first)), ...strays, { kind: "message", message, ...(parts.length > 1 ? { parts } : {}) });
  }
  const beforePending = pending.map((request) => output(groupRows(outputBefore(request.timestamp ?? -Infinity))));
  const rest = outputBefore(Infinity);
  for (const block of live.slice(nextLive)) rest.push({ kind: "text", id: block.id, text: "", truncated: false });
  return { entries, beforePending, trailing: output(groupRows(rest)) };
}

// ---- "N new messages ↓" ----

/** What counts as one message for the counter: a turn's reply once, whether streamed or recorded. */
export function messageKey(message: Pick<HistoryMessage, "id" | "role" | "requestId" | "turnId">): string {
  if (message.role === "assistant") return `reply:${message.turnId ?? message.requestId ?? message.id}`;
  return message.requestId ? `sent:${message.requestId}` : `msg:${message.id}`;
}
export const blockKey = (block: { requestId: string; turnId?: string }) => `reply:${block.turnId ?? block.requestId}`;
export const pendingKey = (request: { requestId: string }) => `sent:${request.requestId}`;

/** Messages that arrived after the reader left the end (paged-in older ones never count). */
export function unseenKeys(baseline: ReadonlySet<string>, keys: readonly string[]): Set<string> {
  return appendedIds(baseline, [...new Set(keys)]);
}

/**
 * The jump pill: shown while there is conversation below the view (the
 * scroller's `end` edge) and either the last row is out of view or something
 * arrived while the reader was away from the end.
 */
export function jumpVisible(input: { canScrollEnd: boolean; lastRowVisible: boolean; unseen: number }): boolean {
  if (!input.canScrollEnd) return false;
  return input.unseen > 0 || !input.lastRowVisible;
}

export function jumpLabel(unseen: number): string {
  return unseen > 0 ? i18n.t("chat:scroll.newMessages", { count: unseen }) : "";
}
