/**
 * `text` cut to at most `max` UTF-16 code units, the closing "…" counted.
 * `clip` in `watch/protocol.ts` differs: it keeps `limit` units and adds the
 * "…" after them.
 */
export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** `truncate` after every run of whitespace, newlines included, becomes one space and the ends are trimmed. */
export function truncateLine(text: string, max: number): string {
  return truncate(text.replace(/\s+/g, " ").trim(), max);
}
