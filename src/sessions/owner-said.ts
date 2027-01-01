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
import { ownWords } from "./leading-markers.js";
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

/**
 * Of a message, what they typed or spoke: not the passage, title or earlier
 * message the server quoted ahead of it, which holds someone else's words.
 * Of a pick, the label alone, as the record of the question holds it: the rest
 * of that line is the harness's.
 */
function wordsOf(m: SessionMessage): OwnerWords {
  const at = m.seq ?? m.timestamp;
  return m.picked ? { text: m.picked.labels.join("\n"), at, pickedFor: m.picked.question } : { text: ownWords(m.content, m.channel === "web"), at };
}

/**
 * The owner's own messages since Tomo last replied in the conversation (the
 * turn in flight's, one sent while it runs included), and the QUOTE_REACH
 * before those, oldest first.
 */
export function ownerSaidLately(messages: readonly SessionMessage[]): OwnerWords[] {
  let reply = -1;
  // What another project left is no reply of Tomo's here: it does not move the owner's words further back.
  for (const [i, m] of messages.entries()) if (m.role === "assistant" && !m.fromProject) reply = i;
  const words = (list: readonly SessionMessage[]): OwnerWords[] => list.filter(ownersOwn).map(wordsOf);
  return [...words(messages.slice(0, reply + 1)).slice(-QUOTE_REACH), ...words(messages.slice(reply + 1))];
}

/** The owner's own messages from the transcript seq `since` on, oldest first: those of a turn that began there. */
export function ownerSaidSince(messages: readonly SessionMessage[], since: number): OwnerWords[] {
  return messages.filter((m) => m.seq !== undefined && m.seq >= since && ownersOwn(m)).map(wordsOf);
}

/** When the owner themselves last wrote or picked something in the conversation; undefined when nothing kept in it is theirs. */
export function ownerSpokeAt(messages: readonly SessionMessage[]): number | undefined {
  return messages.filter(ownersOwn).at(-1)?.timestamp;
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

/** Letters and digits a quote needs to say anything; a character of a script written without spaces counts as two. */
const QUOTE_WEIGHT = 4;
const weightOf = (text: string): number =>
  (text.match(/[\p{L}\p{N}]/gu) ?? []).reduce((sum, c) => sum + (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(c) ? 2 : 1), 0);

/** The first of `quotes` too short to stand for anything ("a" is in most messages). One that is all of a message or a pick stands: a "yes", or a "4" to "how many?". */
export function slightQuote(said: readonly OwnerWords[], quotes: readonly string[]): string | undefined {
  return quotes.find((q) => weightOf(q) < QUOTE_WEIGHT && !said.some((m) => sameLabel(m.text, q)));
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
