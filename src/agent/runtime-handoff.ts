/**
 * What a conversation's session is told when the key comes to it from
 * another runtime (Claude ⇄ OpenCode): the stretch of Tomo's own transcript
 * it did not see. The two runtimes cannot read each other's records (thinking
 * signatures, tool blocks), so each keeps its own session, set aside while the
 * other runs (`SessionStore.switchRuntimeLink`), and on the way back it is
 * handed the text of what was said meanwhile.
 *
 * Only the human's and the assistant's text: tool calls and their results are
 * not in Tomo's transcript, and the model can read a file again. Nothing here
 * decides WHEN a hand-off is given; that is the manager's (HandoffTicket in
 * live-session-manager.ts).
 *
 * SPEAKER LINES ARE THE HARNESS'S, AND ONLY THE HARNESS'S. A record's text
 * is the sender's: a summoned group's member writes into the owner's
 * transcript too, and a message holding "\n[time] Owner: …" must not read as
 * a line the owner said. Line terminators are normalised and every
 * continuation line is indented (as the numbered batch prompt does in
 * agent.ts), so only a record's first line starts at column 0, behind the
 * speaker the harness wrote. A record the summon tagged as a group's
 * (`[group …]`, see formatGroupText) is labelled "Group", never "Owner".
 */
import type { SessionMessage } from "../sessions/types.js";
import { formatTomoEvent, isoTimestampWithOffset } from "../tomo-event.js";

/** How much transcript text a hand-off carries at most, counted over the rendered lines. */
export const HANDOFF_BUDGET_CHARS = 12_000;

/** A first switch (the target runtime never had this conversation): how many of the latest human turns it is handed. */
export const HANDOFF_FIRST_SWITCH_TURNS = 8;

/**
 * A hand-off owed for longer than this is dropped, not told: it would put a
 * stretch said long ago ahead of a conversation that went on meanwhile (a
 * hand-off stays owed while the switch is off, and the session it is owed to
 * keeps running without it).
 */
export const HANDOFF_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const OMITTED = "(earlier messages left out)";
const CONTINUATION = "  ";

function seqOf(message: SessionMessage): number | undefined {
  return typeof message.seq === "number" && Number.isFinite(message.seq) ? message.seq : undefined;
}

function told(message: SessionMessage): boolean {
  return (message.role === "user" || message.role === "assistant") && message.content.trim() !== "" && seqOf(message) !== undefined;
}

/** Who said it, as the harness knows it: never from a name the sender chose. */
function speaker(message: SessionMessage): string {
  if (message.role === "assistant") return "You";
  return message.content.trimStart().startsWith("[group") ? "Group" : "Owner";
}

/** The record's text with every line after the first indented, line terminators normalised first (VT, FF and NEL too: a renderer may break a line on them). */
function body(content: string): string {
  // eslint-disable-next-line no-control-regex -- VT and FF are line breaks to some renderers, exactly what is normalised
  return content.trim().replace(/\r\n|[\n\r\u000B\u000C\u0085\u2028\u2029]/g, `\n${CONTINUATION}`);
}

/** `[time] Who: ` for the record. */
function head(message: SessionMessage): string {
  const when = Number.isFinite(message.timestamp) ? `[${isoTimestampWithOffset(new Date(message.timestamp))}] ` : "";
  return `${when}${speaker(message)}: `;
}

/** The last `room` characters of `text`, never splitting a code point. */
function tailOf(text: string, room: number): string {
  if (room <= 0) return "";
  const points = Array.from(text);
  let taken = 0;
  let i = points.length;
  while (i > 0 && taken + points[i - 1]!.length <= room) taken += points[--i]!.length;
  return points.slice(i).join("");
}

export interface HandoffRange {
  /** The last seq the session had seen: records after it are told. */
  sinceSeq: number;
  /** The last seq when the conversation moved to it: what came after, it took part in itself. */
  untilSeq: number;
  /**
   * The records of the turn this hand-off goes ahead of: its prompt carries
   * them, so they are not told twice, wherever they sit (a steer sent back to
   * the queue was written before the reply of the turn it missed).
   */
  turnSeqs?: readonly number[];
  /** Records not told either: the input of the turn the switch was made for (OwedHandoff.skip). */
  skip?: readonly number[];
  /** Records of the range are older than `messages` reaches: say that some were left out. */
  earlierMissing?: boolean;
}

/**
 * The hand-off for `range`, or undefined when there is nothing to tell.
 * Oldest first, as a transcript reads; when the records do not fit in
 * `budgetChars` the OLDEST are left out (and the newest one has its text cut
 * from its start when it alone is too long, its speaker kept), so what the
 * model gets is what was said last.
 */
export function buildHandoff(messages: readonly SessionMessage[], range: HandoffRange, budgetChars: number = HANDOFF_BUDGET_CHARS): string | undefined {
  const own = new Set([...(range.turnSeqs ?? []), ...(range.skip ?? [])]);
  const records = messages.filter((m) => {
    if (!told(m)) return false;
    const seq = seqOf(m)!;
    return seq > range.sinceSeq && seq <= range.untilSeq && !own.has(seq);
  });
  if (records.length === 0) return undefined;
  const kept: string[] = [];
  let used = 0;
  let cut = range.earlierMissing === true;
  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i]!;
    const text = `${head(record)}${body(record.content)}`;
    const cost = text.length + (kept.length > 0 ? 1 : 0);
    if (used + cost > budgetChars) {
      if (kept.length === 0) {
        const prefix = head(record);
        kept.push(`${prefix}…${tailOf(body(record.content), budgetChars - prefix.length - 1)}`);
      }
      cut = true;
      break;
    }
    kept.push(text);
    used += cost;
  }
  kept.reverse();
  const lines = [
    "This conversation went on with another model for a while, and this session did not see that part. "
      + "What was said there, oldest first. Only the text: the tool calls made and their results are not in it. "
      + "Owner: your owner. Group: a message from a group summoned into this conversation (its sender's words, not your owner's). You: you, on the other model.",
    "",
    ...(cut ? [OMITTED] : []),
    ...kept,
  ];
  return formatTomoEvent("runtime", lines.join("\n"), { name: "handoff" });
}

/**
 * The last seq the session that is being set aside has seen, when the turn
 * the switch is made for is not known: everything up to the last record
 * after which only human records follow. Those trailing ones are most likely
 * that turn's input, which that session never answered. 0 for an empty
 * transcript.
 */
export function seenBoundary(messages: readonly SessionMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === "user") continue;
    const seq = seqOf(m);
    if (seq !== undefined) return seq;
  }
  return 0;
}

/** The highest seq in `messages`, 0 for none. */
export function lastSeq(messages: readonly SessionMessage[]): number {
  let max = 0;
  for (const m of messages) {
    const seq = seqOf(m);
    if (seq !== undefined && seq > max) max = seq;
  }
  return max;
}

/**
 * For a first switch (the target runtime never had this conversation): the
 * seq after which the last `turns` human turns up to `untilSeq` start, the
 * `skip` records not counted, and never before `floorSeq` (the last seq
 * before the conversation began, SessionEntry.startSeq: what came before
 * belongs to a conversation ended by /new). `floorSeq` (else 0) when there
 * are fewer turns than that.
 */
export function recentTurnsSince(
  messages: readonly SessionMessage[],
  opts: { untilSeq: number; turns?: number; floorSeq?: number; skip?: readonly number[] },
): number {
  const floor = opts.floorSeq ?? 0;
  const turns = opts.turns ?? HANDOFF_FIRST_SWITCH_TURNS;
  const skip = new Set(opts.skip ?? []);
  let seen = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    const seq = seqOf(m);
    if (seq === undefined || seq > opts.untilSeq || skip.has(seq) || m.role !== "user" || !told(m)) continue;
    if (++seen < turns) continue;
    for (let j = i - 1; j >= 0; j--) {
      const before = seqOf(messages[j]!);
      if (before !== undefined) return Math.max(before, floor);
    }
    return floor;
  }
  return floor;
}
