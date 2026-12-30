/**
 * What the owner themselves wrote lately in a conversation: what a `quote`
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
}

/** A message the owner wrote there themselves: not a summoned group's line, whoever in the group said it. */
function ownersOwn(record: SessionMessage): boolean {
  return record.role === "user" && record.groupOrigin === undefined && summonedGroupLine(record) === undefined;
}

/**
 * The owner's own messages since Tomo last replied in the conversation (the
 * turn in flight's, one sent while it runs included), and the QUOTE_REACH
 * before those, oldest first.
 */
export function ownerSaidLately(messages: readonly SessionMessage[]): OwnerWords[] {
  let reply = -1;
  for (const [i, m] of messages.entries()) if (m.role === "assistant") reply = i;
  const words = (list: readonly SessionMessage[]): OwnerWords[] => list.filter(ownersOwn).map((m) => ({ text: m.content, at: m.seq ?? m.timestamp }));
  return [...words(messages.slice(0, reply + 1)).slice(-QUOTE_REACH), ...words(messages.slice(reply + 1))];
}

const plain = (text: string): string => text.replace(/\s+/g, " ").trim();

/** The first of `quotes` that is in none of `said` (white space aside); an empty quote is in none. */
export function unsaidQuote(said: readonly string[], quotes: readonly string[]): string | undefined {
  const texts = said.map(plain);
  return quotes.find((q) => plain(q) === "" || !texts.some((message) => message.includes(plain(q))));
}
