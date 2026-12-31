import type { HistoryMessage, HistoryPage, SessionTools, SubagentItem, WebRequest, WebSnapshot } from "../../src/web/protocol.js";
import { groupRows, viewRows, type ToolRow, type ViewBlock, type ViewRow } from "./subagent.js";
import { isLeft } from "./left-by.js";
import { leftFamily, sentHere, shownOnMessage, type Here } from "./activity.js";
import { appendedIds } from "./motion.js";
import { i18n } from "./i18n/index.js";

/**
 * The main chat's inline tool calls: pure state, kept out of React so it is
 * testable. The rows, grouping and labels are the task view's (subagent.ts);
 * this only reads them from the session's transcript and places them
 * between the chat's own messages by time.
 */

type TurnStart = NonNullable<SessionTools["turns"]>[number];
/**
 * `complete: false`: the first scan stopped at its cap before reaching the oldest loaded message (older calls are not shown).
 * `unreadable`: the server met transcript lines it could not read since the last fresh scan (some calls may be missing).
 * `turns`: where each turn began, in order (none from an older daemon).
 */
export interface ToolsState { transcript: string; end: number; items: SubagentItem[]; complete: boolean; unreadable: boolean; turns: readonly TurnStart[] }
export const NO_TOOLS: ToolsState = { transcript: "", end: 0, items: [], complete: true, unreadable: false, turns: [] };
/** Items kept in memory for one conversation; the oldest go first. */
const MAX_KEPT_TOOL_ITEMS = 2_000;

/** A turn known by more than one of its records began at the first. */
function mergeTurns(known: readonly TurnStart[], read: readonly TurnStart[] = []): readonly TurnStart[] {
  const byId = new Map(known.map((turn) => [turn.id, turn]));
  const fresh = read.filter((turn) => turn.offset < (byId.get(turn.id)?.offset ?? Infinity));
  if (!fresh.length) return known;
  for (const turn of fresh) byId.set(turn.id, turn);
  return [...byId.values()].sort((a, b) => a.offset - b.offset).slice(-MAX_KEPT_TOOL_ITEMS);
}

/**
 * A tail read (`after`) appends what is new, by item id (a byte offset, so stable). A fresh scan (`from`) brings the
 * latest calls up to a cap: those before them that are here stay. It replaces them when the transcript is another, or shorter.
 * A result read again may have its pictures by now (`picturesFrom`).
 */
export function mergeTools(state: ToolsState, page: SessionTools, kind: "full" | "newer"): ToolsState {
  if (kind === "full" || page.transcript !== state.transcript) {
    const read = new Set(page.items.map((item) => item.id));
    const same = page.transcript === state.transcript && page.end >= state.end;
    const before = same ? state.items.filter((item) => !read.has(item.id)) : [];
    return { transcript: page.transcript, end: page.end, items: [...before, ...page.items].slice(-MAX_KEPT_TOOL_ITEMS), complete: page.complete, unreadable: !!page.unreadable, turns: mergeTurns(same ? state.turns : [], page.turns) };
  }
  const seen = new Set(state.items.map((item) => item.id));
  const fresh = page.items.filter((item) => !seen.has(item.id));
  const end = Math.max(state.end, page.end), unreadable = state.unreadable || !!page.unreadable, turns = mergeTurns(state.turns, page.turns);
  // Nothing new (most polls while a turn runs): the same state, so the chat does not re-render for it.
  const known = withPictures(state.items, page.items);
  if (!fresh.length && known === state.items && end === state.end && unreadable === state.unreadable && turns === state.turns) return state;
  const items = fresh.length ? [...known, ...fresh].slice(-MAX_KEPT_TOOL_ITEMS) : known;
  return { transcript: state.transcript, end, items, complete: state.complete, unreadable, turns };
}

type ResultItem = Extract<SubagentItem, { kind: "result" }>;
const lacksPictures = (item: SubagentItem): item is ResultItem => item.kind === "result" && !!item.images && !item.pictures;

/** `items`, each result without its pictures given those `read` has for it; the same array when it has none. */
function withPictures(items: SubagentItem[], read: readonly SubagentItem[]): SubagentItem[] {
  const found = new Map(read.flatMap((item) => item.kind === "result" && item.pictures ? [[item.id, item.pictures] as const] : []));
  if (!items.some((item) => lacksPictures(item) && found.has(item.id))) return items;
  return items.map((item) => { const pictures = lacksPictures(item) ? found.get(item.id) : undefined; return pictures ? { ...item, pictures } : item; });
}

/** How long after a result its pictures may still be on their way, for a page that missed the word that they are kept. */
const PICTURES_LATE_MS = 10 * 60_000;
/** The recent results whose pictures this page does not have, by call. */
export const missingPictures = (items: readonly SubagentItem[], now: number): string[] =>
  items.flatMap((item) => lacksPictures(item) && now - (item.ts ?? 0) < PICTURES_LATE_MS ? [item.toolUseId] : []);

/** A line's items are named by where it begins in the transcript. */
const offsetOf = (item: SubagentItem) => Number.parseInt(item.id, 10);

/**
 * Where a read (`after`) begins that has the results of `calls` with their pictures: at the first one's call, which says
 * whether its result may be shown. Undefined when none lacks them. `results`: where each result that is here lies.
 */
export function picturesFrom(items: readonly SubagentItem[], calls: ReadonlySet<string>): { from: number | undefined; results: ReadonlyMap<string, number> } {
  const here = items.filter((item): item is ResultItem => item.kind === "result" && calls.has(item.toolUseId));
  const lacking = new Set(here.filter(lacksPictures).map((item) => item.toolUseId));
  const starts = items.flatMap((item) => item.kind === "tool" && lacking.has(item.toolUseId) ? [offsetOf(item)] : []);
  return { from: starts.length ? Math.min(...starts) : undefined, results: new Map(here.map((item) => [item.toolUseId, offsetOf(item)])) };
}

/** A tool block in the chat, keyed so its open/closed state survives paging and live updates. */
export type ToolBlock = Extract<ViewBlock, { kind: "tool" | "group" | "todos" | "sources" | "card" }> & { key: string };
/** What a turn left behind (left-items.ts), as one block: under everything else the turn put out. */
export interface LeftBlock { kind: "left"; key: string; calls: [ToolRow, ...ToolRow[]] }
export type LiveBlock = WebSnapshot["blocks"][number];
/** What a turn put out, in order: its steps, and the words of a reply still being written; then what it left behind. */
export type TurnOutput = ToolBlock | LeftBlock | { kind: "live"; key: string; block: LiveBlock };
/** A recorded reply's words with the steps made between them. */
export type ReplyPart = { kind: "words"; key: string; text: string } | ToolBlock;
/** `parts`: only when steps were made between its words; else the message is its `content` whole. `after`: it belongs to the message before it. */
export type TimelineEntry = { kind: "message"; message: HistoryMessage; parts?: ReplyPart[] } | { kind: "tools"; block: TurnOutput; after?: true };

/** A run of calls is keyed by its first call (a run only grows at its end); todos and sources carry their own key. */
const keyed = (block: ToolBlock): ToolBlock => block.kind === "group" ? { ...block, key: `calls:${block.key}` }
  : block.kind === "tool" ? { ...block, key: `call:${block.row.toolUseId}` } : block;
const isToolBlock = (block: ViewBlock): block is ToolBlock => block.kind === "tool" || block.kind === "group" || block.kind === "todos" || block.kind === "sources" || block.kind === "card";

/** A message as it was said (`asSaid`): dated by its last words. `ended`: when its turn was over, which is when it was recorded. */
type SaidMessage = HistoryMessage & { ended?: number };
const pieces = new WeakMap<HistoryMessage, { cuts: string; messages: SaidMessage[] }>();
/**
 * The history as it was said. A reply is recorded once, when its turn is over (`said`: when each of its
 * blocks was written): a message of the owner's that came in between splits it, and each piece stands
 * where, and is dated when, its last words were written. The last piece keeps the record's id. The same
 * record gives the same objects, so memoized rows stay as they are.
 */
export function asSaid(messages: readonly HistoryMessage[]): readonly SaidMessage[] {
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
        timestamp: own.at(-1)!.at, ended: message.timestamp, said: own.map((block) => ({ start: block.start - start, at: block.at })) };
    });
    pieces.set(message, { cuts: cuts.join(), messages: made });
    return made;
  }).sort((a, b) => a.timestamp - b.timestamp);
}

/** When the first words of a message were written. */
export const saidFrom = (message: HistoryMessage) => message.said?.[0]?.at ?? message.timestamp;

/** What a reply's turn put out (`blocks`; `words`: which of its own words each text is), as what came before its words, those with the steps between them, and after. */
function aroundWords(message: SaidMessage, words: ReadonlyMap<string, number>, blocks: readonly ViewBlock[], output: (blocks: readonly ViewBlock[]) => TurnOutput[]):
  { ahead: TurnOutput[]; parts: ReplyPart[]; rest: TurnOutput[] } {
  const said = message.said ?? [];
  const wordsAt = (block: ViewBlock | undefined) => block?.kind === "text" ? words.get(block.row.id) : undefined;
  const first = blocks.findIndex((block) => wordsAt(block) !== undefined);
  let end = blocks.length;
  while (end && wordsAt(blocks[end - 1]) === undefined) end--;
  const parts: ReplyPart[] = [];
  for (let i = first; i < end; i++) {
    const block = blocks[i]!, from = wordsAt(block);
    if (from === undefined) { if (isToolBlock(block)) parts.push(keyed(block)); continue; }
    let to = from + 1;
    while (wordsAt(blocks[i + 1]) === to) { to++; i++; }
    parts.push({ kind: "words", key: `words:${from}`, text: message.content.slice(from ? said[from]!.start : 0, said[to]?.start) });
  }
  // (Another turn's words still being written, or what it left behind, have no place inside this one.)
  const strays = [...output(blocks.slice(first, end)).filter((block) => block.kind === "live" || block.kind === "left"), ...output(blocks.slice(end)).filter((block) => block.kind === "live")];
  return { ahead: [...output(blocks.slice(0, first)), ...strays], parts, rest: output(blocks.slice(end)).filter((block) => block.kind !== "live") };
}

const lineOf = (row: ViewRow) => Number(row.id.split(":")[0]);
/** The message before the oldest loaded one, as `asSaid` would have it, without its words. */
const unloaded = ({ id, role, at, saidAt }: NonNullable<HistoryPage["previous"]>): SaidMessage => ({ id, role, channel: "", content: "", timestamp: saidAt ?? at,
  ...(saidAt !== undefined ? { ended: at, said: [{ start: 0, at: saidAt }] } : {}) });

export interface Timeline { entries: TimelineEntry[]; beforePending: TurnOutput[][]; trailing: TurnOutput[] }
/**
 * Messages (`asSaid`) in order with the tool calls made before each placed in front of
 * it: the calls of one turn fold into a group (one call stays a row), the
 * text is never folded; the turn's todo list and the pages it used are their
 * own rows (groupRows). Calls made between a reply's words are among its `parts`.
 * What the turn left behind (left-items.ts) goes under all of it, whenever it was made: under the reply (`after`), or
 * under the steps of a turn without one. So does a step made after the reply's last words, up to the turn's end.
 * A turn that ended without a word (a heartbeat, a schedule) keeps what it left behind to itself, where it happened: `turns`
 * says where each began, so the next turn's reply never takes it. (Without them, from an older daemon, it does.)
 * Calls after the last message are `trailing` (the turn still running). Calls before `since`
 * (when older history is not loaded yet), those that are `previous`'s (the message before the oldest loaded one), calls without a time and calls whose
 * effect shows on a message itself (a reaction: shownOnMessage) are left out.
 *
 * `live`: the running turn's words, placed among its calls by when they were written (without a time, from
 * an older Tomo: after them). `pending`: the owner's messages not recorded yet; what came before each is `beforePending`.
 * `here`: the conversation on screen.
 */
export function interleave(messages: readonly SaidMessage[], items: readonly SubagentItem[], since = 0,
  { live = [], pending = [], here = {}, turns = [], previous }: { live?: readonly LiveBlock[]; pending?: readonly WebRequest[]; here?: Here; turns?: readonly TurnStart[]; previous?: HistoryPage["previous"] } = {}):
  Timeline {
  const times = new Map<string, number>();
  for (const item of items) if ((item.kind === "tool" || item.kind === "todos") && item.ts !== undefined) times.set(item.id, item.ts);
  const rows = viewRows([...items]).filter((row) => (row.kind === "tool" || row.kind === "todos") && (times.get(row.id) ?? -1) >= since
    && !(row.kind === "tool" && shownOnMessage(row)));
  let nextRow = 0, nextLive = 0, nextTurn = 0;
  /** What the turn put out before `time` and was not placed yet. Words written in the same instant as a call lead to it. */
  let left: ToolRow[] = [];
  const leftBehind = (): LeftBlock[] => {
    const [first, ...rest] = left;
    left = [];
    return first ? [{ kind: "left", key: `left:${first.toolUseId}`, calls: [first, ...rest] }] : [];
  };
  /** What a turn left behind that ended with nothing after it, by the row that stands for it in a run. */
  const closed = new Map<string, LeftBlock>();
  /** `run` without what was left behind, which waits for the end of its turn. `within`: only what is the running turn's. */
  const outputBefore = (time: number, within = false): ViewRow[] => {
    const run: ViewRow[] = [];
    for (;;) {
      const row = rows[nextRow], block = live[nextLive];
      const rowAt = row ? times.get(row.id)! : Infinity, liveAt = block ? block.at ?? Infinity : Infinity;
      const words = liveAt < time && liveAt <= rowAt;
      // By its place among the calls, which the transcript gives; among words and messages, by when it was written.
      const turn = turns[nextTurn], ahead = !row || (turn && turn.offset <= lineOf(row));
      if (turn && ahead && ((!words && rowAt < time) || turn.at <= Math.min(liveAt, time))) {
        if (within) return run;
        nextTurn++;
        for (const it of leftBehind()) { closed.set(it.key, it); run.push({ kind: "message", id: it.key, text: "", truncated: false }); }
        continue;
      }
      if (block && words) { run.push({ kind: "text", id: block.id, text: "", truncated: false }); nextLive++; }
      else if (row && rowAt < time) {
        if (row.kind === "tool" && leftFamily(row) && !sentHere(row, here)) left.push(row); else run.push(row);
        nextRow++;
      }
      else return run;
    }
  };
  const byId = new Map(live.map((block) => [block.id, block]));
  const output = (blocks: readonly ViewBlock[]): TurnOutput[] => blocks.flatMap((block): TurnOutput[] => {
    if (isToolBlock(block)) return [keyed(block)];
    if (block.kind === "message") return [closed.get(block.row.id)!];
    const words = block.kind === "text" ? byId.get(block.row.id) : undefined;
    return words ? [{ kind: "live", key: words.id, block: words }] : [];
  });
  const before = (blocks: readonly TurnOutput[]) => blocks.map((block) => ({ kind: "tools" as const, block }));
  const after = (blocks: readonly TurnOutput[]) => blocks.map((block) => ({ kind: "tools" as const, block, after: true as const }));

  const entries: TimelineEntry[] = [];
  // The message before is placed as if it were loaded: the calls of its own instant are its, or the next one's, by the same rules.
  const placed = previous ? [unloaded(previous), ...messages] : messages;
  for (const [at, message] of placed.entries()) {
    // (Words still being written are nobody's yet: they stay, above what came after them.)
    if (previous && at === 1) entries.splice(0, entries.length, ...entries.flatMap((entry) => entry.kind === "tools" && entry.block.kind === "live" ? [{ kind: entry.kind, block: entry.block }] : []));
    const said = message.said ?? [];
    if (!said.length) {
      const steps = output(groupRows(outputBefore(message.timestamp)));
      // Another conversation's words can come in the middle of a turn that is not about them: what that turn left behind waits for its own end.
      if (isLeft(message)) entries.push(...before(steps), { kind: "message", message });
      else if (message.role === "assistant") entries.push(...before(steps), { kind: "message", message }, ...after(leftBehind()));
      else entries.push(...before([...steps, ...leftBehind()]), { kind: "message", message });
      continue;
    }
    const run: ViewRow[] = [], words = new Map<string, number>();
    for (const [i, { at }] of said.entries()) {
      const id = `${message.id}:${i}`;
      words.set(id, i);
      run.push(...outputBefore(at), { kind: "text", id, text: "", truncated: false });
    }
    // The rest of its turn, unless somebody wrote meanwhile. (`+ 1`: a call in the instant it was recorded is its own.)
    const next = placed[at + 1];
    run.push(...outputBefore(Math.min(next?.role === "user" ? next.timestamp : Infinity, (message.ended ?? message.timestamp) + 1), true));
    const { ahead, parts, rest } = aroundWords(message, words, groupRows(run), output);
    entries.push(...before(ahead), { kind: "message", message, ...(parts.length > 1 ? { parts } : {}) }, ...after([...rest, ...leftBehind()]));
  }
  const beforePending = pending.map((request) => [...output(groupRows(outputBefore(request.timestamp ?? -Infinity))), ...leftBehind()]);
  const rest = outputBefore(Infinity);
  for (const block of live.slice(nextLive)) rest.push({ kind: "text", id: block.id, text: "", truncated: false });
  return { entries, beforePending, trailing: [...output(groupRows(rest)), ...leftBehind()] };
}

const sameList = (a: readonly unknown[], b: readonly unknown[]) => a.length === b.length && a.every((it, i) => it === b[i]);
function sameBlock(a: TurnOutput, b: TurnOutput): boolean {
  if (a.kind === "group") return b.kind === "group" && sameList(a.steps, b.steps);
  if (a.kind === "left") return b.kind === "left" && sameList(a.calls, b.calls);
  if (a.kind === "live") return b.kind === "live" && a.block === b.block;
  if (a.kind === "sources") return b.kind === "sources" && a.sources.length === b.sources.length && a.sources.every(({ url, title }, i) => url === b.sources[i]!.url && title === b.sources[i]!.title);
  return a.kind === b.kind && a.row === b.row;
}
/**
 * `next`, with every block and every reply's parts that say the same as in `old` being the same objects: a call in the
 * running turn then renders that turn, not all the history's (their rows are memoized).
 */
export function keepSame(old: Timeline, next: Timeline): Timeline {
  const blocks = new Map<string, TurnOutput>(), parts = new Map<string, ReplyPart[]>();
  for (const entry of old.entries) {
    if (entry.kind === "tools") blocks.set(entry.block.key, entry.block);
    else if (entry.parts) { parts.set(entry.message.id, entry.parts); for (const part of entry.parts) if (part.kind !== "words") blocks.set(part.key, part); }
  }
  for (const block of [...old.beforePending.flat(), ...old.trailing]) blocks.set(block.key, block);
  const kept = <T extends TurnOutput>(block: T): T => { const known = blocks.get(block.key); return known && sameBlock(known, block) ? known as T : block; };
  const keptParts = (id: string, made: ReplyPart[]): ReplyPart[] => {
    const known = parts.get(id), now = made.map((part) => part.kind === "words" ? part : kept(part));
    return known?.length === now.length && now.every((part, i) => { const was = known[i]!; return part === was || (part.kind === "words" && was.kind === "words" && part.key === was.key && part.text === was.text); }) ? known : now;
  };
  return { entries: next.entries.map((entry) => entry.kind === "tools" ? { ...entry, block: kept(entry.block) } : entry.parts ? { ...entry, parts: keptParts(entry.message.id, entry.parts) } : entry),
    beforePending: next.beforePending.map((list) => list.map(kept)), trailing: next.trailing.map(kept) };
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
