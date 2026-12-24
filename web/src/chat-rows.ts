import type { HistoryMessage, WebRequest } from "../../src/web/protocol.js";
import { messageKey, pendingKey, type ReplyPart, type TimelineEntry, type TurnOutput } from "./inline-tools.js";
import type { DayStamp } from "./message-meta.js";

/**
 * The chat's scroller rows, pure so their shapes are testable. The Message Scroller infers what happened
 * from how its children changed (a new first row is a prepend; rows past the old count are appended; a
 * same-length list that changed is a fresh transcript), so the list must only ever grow at its ends:
 * - Tool calls ride in the row of the message after them: they load later and would be inserted mid-list.
 *   Those made between a reply's words ride inside it (`parts`).
 * - What a turn left behind rides under its reply, in the reply's row (`after`).
 * - Live content rides in the last row; what came before a message of the owner's, in that message's row.
 * - A web message keeps one id (`sent:<requestId>`) from pending to recorded, so its element stays.
 * - Only the latest user message the conversation opened with is a scroll anchor (`openingAnchors`); a
 *   later turn is followed at the end, with no near-screen spacer under it.
 */
export type ChatRow =
  | { kind: "message"; id: string; key: string; anchor: boolean; before: TurnOutput[]; message: HistoryMessage; parts?: ReplyPart[]; /** What its turn put out after its last words. */ after: TurnOutput[] }
  | { kind: "pending"; id: string; key: string; anchor: boolean; before: TurnOutput[]; request: WebRequest }
  /** Live content with no row to ride in (an empty conversation). */
  | { kind: "live"; id: string; key: string; anchor: false };

export function rowId(message: Pick<HistoryMessage, "id" | "role" | "requestId">): string {
  return message.role === "user" && message.requestId ? `sent:${message.requestId}` : message.id;
}

export function chatRows(entries: readonly TimelineEntry[], pending: readonly WebRequest[], live: boolean, beforePending: readonly TurnOutput[][] = []): ChatRow[] {
  const rows: ChatRow[] = [];
  let before: TurnOutput[] = [];
  for (const entry of entries) {
    if (entry.kind !== "message") {
      const row = rows.at(-1);
      if (entry.after && row?.kind === "message") row.after.push(entry.block); else before.push(entry.block);
      continue;
    }
    const { message, parts } = entry;
    rows.push({ kind: "message", id: rowId(message), key: messageKey(message), anchor: false, before, after: [], message, ...(parts ? { parts } : {}) });
    before = [];
  }
  for (const [i, request] of pending.entries()) rows.push({ kind: "pending", id: pendingKey(request), key: pendingKey(request), anchor: false, before: beforePending[i] ?? [], request });
  if (live && !rows.length) rows.push({ kind: "live", id: "live", key: "live", anchor: false });
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (row?.kind === "pending" || (row?.kind === "message" && row.message.role === "user")) { rows[i] = { ...row, anchor: true }; break; }
  }
  return rows;
}

/**
 * Each row's time for the day dividers (`dayDividers`). A message row that shows nothing (`hidden`:
 * Tomo's silence, a tapback said by its pill) and carries no tool calls is `empty`; a pending or
 * live row is `late`.
 */
export function rowStamps(rows: readonly ChatRow[], hidden: (message: HistoryMessage) => boolean): DayStamp[] {
  return rows.map((row) => row.kind === "message"
    ? { at: row.message.timestamp, empty: !row.before.length && !row.after.length && hidden(row.message) }
    : { at: row.kind === "pending" ? row.request.timestamp : undefined, late: true });
}

/**
 * The keys that may be scroll anchors: the rows the conversation opened with
 * (its first non-empty `keys`), less any this tab sent (`claimed`): a first
 * message into an empty conversation is followed like any other.
 */
export function openingAnchors(keys: readonly string[], claimed: ReadonlySet<string>): ReadonlySet<string> {
  return new Set(keys.filter((key) => !claimed.has(key)));
}

/**
 * A turn is running and has shown nothing of itself yet (no step, no text):
 * the chat says so with the thinking dots, which go the moment it does.
 */
export function awaitingOutput(turnActive: boolean, trailingSteps: number, liveBlocks: number): boolean {
  return turnActive && trailingSteps === 0 && liveBlocks === 0;
}

const lastCall = (block: TurnOutput) => block.kind === "tool" || block.kind === "card" ? block.row : block.kind === "group" ? block.tools.at(-1)
  : block.kind === "left" ? block.calls.at(-1) : undefined;

/** The step a turn is still on when only the owner's own messages follow it (they wrote while it ran): its call has no result yet. */
export function runningStep(rows: readonly ChatRow[]): string | undefined {
  for (const row of [...rows].reverse()) {
    if (row.kind === "live" || (row.kind === "message" && row.message.role !== "user")) return undefined;
    if (!row.before.length) continue;
    // What was left behind stands last whenever it was made: the step before it can be the later one.
    const last = row.before.slice(row.before.at(-1)!.kind === "left" ? -2 : -1).map((block) => ({ key: block.key, call: lastCall(block) }))
      .sort((a, b) => (a.call?.ts ?? 0) - (b.call?.ts ?? 0)).at(-1);
    return last?.call && !last.call.result ? last.key : undefined;
  }
  return undefined;
}
