/**
 * What the owner themselves said lately in a conversation, typed or picked as
 * an option of a question put to them: what a `quote`
 * (the owner's words a tool call claims to act on) is checked against.
 *
 * The check is a speed bump, not the gate. The gate is the turn: a call that
 * needs the owner's word runs only on a turn their own message started. The
 * quote then has to be words they wrote in that turn's messages or shortly
 * before, so that text from elsewhere (a pasted page, a note, a group) or
 * from long ago does not pass for what they are asking now.
 */
import { summonedGroupLine } from "./summoned-group-line.js";
import type { SessionMessage } from "./types.js";

/** How many of the owner's messages before Tomo's last reply still count as lately. */
export const QUOTE_REACH = 3;

export interface OwnerWords {
  text: string;
  /** Which message of the conversation it is (its sequence number, else its time). */
  at: number;
  /** They picked it as an option of this question: `text` is that option's label, which Tomo wrote. */
  pickedFor?: string;
}

/** A message the owner wrote there themselves: not a summoned group's line, whoever in the group said it. */
function ownersOwn(record: SessionMessage): boolean {
  return record.role === "user" && record.groupOrigin === undefined && summonedGroupLine(record) === undefined;
}

/** Of a pick, the label alone, as the record of the question holds it: the rest of that line is the harness's. */
function wordsOf(m: SessionMessage): OwnerWords {
  const at = m.seq ?? m.timestamp;
  return m.picked ? { text: m.picked.labels.join("\n"), at, pickedFor: m.picked.question } : { text: m.content, at };
}

/**
 * The owner's own messages since Tomo last replied in the conversation (the
 * turn in flight's, one sent while it runs included), and the QUOTE_REACH
 * before those, oldest first.
 */
export function ownerSaidLately(messages: readonly SessionMessage[]): OwnerWords[] {
  let reply = -1;
  for (const [i, m] of messages.entries()) if (m.role === "assistant") reply = i;
  const words = (list: readonly SessionMessage[]): OwnerWords[] => list.filter(ownersOwn).map(wordsOf);
  return [...words(messages.slice(0, reply + 1)).slice(-QUOTE_REACH), ...words(messages.slice(reply + 1))];
}

const plain = (text: string): string => text.replace(/\s+/g, " ").trim();
/** The line about a pick shows its label with these folded. */
const sameLabel = (a: string, b: string): boolean => plain(a).replace(/["“”]/g, "'") === plain(b).replace(/["“”]/g, "'");

/** What `quote` is of, the latest that fits: words they typed that hold it, or an option they picked whose whole label it is ("Don't send" is no "send"). */
function sourceOf(said: readonly OwnerWords[], quote: string): OwnerWords | undefined {
  if (plain(quote) === "") return undefined;
  return [...said].reverse().find((m) => (m.pickedFor === undefined ? plain(m.text).includes(plain(quote)) : sameLabel(m.text, quote)));
}

/** The first of `quotes` that is in none of `said` (white space aside); an empty quote is in none. */
export function unsaidQuote(said: readonly OwnerWords[], quotes: readonly string[]): string | undefined {
  return quotes.find((q) => sourceOf(said, q) === undefined);
}

/**
 * `quotes` for another conversation to read: a picked one says so and carries
 * its question, so "Yes" is a yes to that and nothing else. `picks`: those alone.
 */
export function markPicks(said: readonly OwnerWords[], quotes: readonly string[]): { quotes: string[]; picks: string[] } {
  const picks: string[] = [];
  const marked = quotes.map((q) => {
    const source = sourceOf(said, q);
    if (source?.pickedFor === undefined) return q;
    const pick = `${plain(source.text)} (an option the owner picked, not typed, as the answer to: "${source.pickedFor.replace(/["“”]/g, "'")}")`;
    picks.push(pick);
    return pick;
  });
  return { quotes: marked, picks };
}
