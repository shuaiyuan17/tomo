/**
 * `text` cut to at most `max` UTF-16 code units, the closing "…" counted, and
 * never inside a surrogate pair (`cutTo`): half a pair is not well-formed
 * text, which an API may refuse. `clip` in `watch/protocol.ts` differs: it
 * keeps `limit` units and adds the "…" after them.
 */
export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${cutTo(text, max - 1)}…`;
}

/** `truncate` after every run of whitespace, newlines included, becomes one space and the ends are trimmed. */
export function truncateLine(text: string, max: number): string {
  return truncate(text.replace(/\s+/g, " ").trim(), max);
}

/** The first `max` code units of `text`, cut between characters (never inside a surrogate pair). */
export function cutTo(text: string, max: number): string {
  let end = Math.max(0, max);
  if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1] ?? "")) end--;
  return text.slice(0, end);
}
