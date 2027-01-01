// No zod here: the page reads this module, and zod tries `new Function`, which the page's CSP reports.

/** Longest passage "Chat about this" carries, in UTF-16 units; a longer one is cut and ends in "…". */
export const SHELF_QUOTE_MAX = 4_000;

/** The passage as it is sent: trimmed, and cut to the limit between characters. */
export function cutQuote(text: string): string {
  const whole = text.trim();
  if (whole.length <= SHELF_QUOTE_MAX) return whole;
  return `${whole.slice(0, SHELF_QUOTE_MAX - 1).replace(/[\ud800-\udbff]$/, "").trimEnd()}…`;
}
