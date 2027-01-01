// No zod here: the page reads this module, and zod tries `new Function`, which the page's CSP reports.

/** Longest passage "Chat about this" carries, in UTF-16 units. */
export const SHELF_QUOTE_MAX = 4_000;
