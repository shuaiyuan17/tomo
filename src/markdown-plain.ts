/** What of one line is read for its words: far more than a card shows, and little enough that unmatched marks cost nothing. */
const LINE_READ = 2_000;
/**
 * Emphasis marks round words, never the `*` or `_` of a sum, a name or a path: `2**10`, `*.png`,
 * `snake_case`, `__init__.py` and `src/__tests__/x` stay as written.
 */
const STRONG = /(?:(?<![A-Za-z0-9*])\*\*|(?<=[A-Za-z0-9])\*\*(?![A-Za-z0-9]))(?=\S)(.+?)(?<=\S)\*\*|~~(?=\S)(.+?)(?<=\S)~~|(?<![\p{L}\p{N}_/])__(?=\S)(.+?)(?<=\S)__(?!\.?[\p{L}\p{N}_]|\/)/gu;
const SOFT = /(?<![\p{L}\p{N}*])\*(?![\s./*])([^*]+?)(?<=\S)\*(?![\p{L}\p{N}*])|(?<![\p{L}\p{N}_/])_(?=[^\s_])([^_]+?)(?<=\S)_(?!\.?[\p{L}\p{N}_]|\/)/gu;
/**
 * One markdown line as the plain words a card shows: no list marker, task box or quote mark, a link or a
 * picture by its text, emphasis without its marks, code without its backticks (and left as written).
 */
export function plainWords(line: string): string {
  const code: string[] = [];
  // Code is set aside first, so a mark round it goes and a mark in it stays.
  let words = line.slice(0, LINE_READ).replace(/[\uE000\uE001]/g, "").replace(/`([^`]+)`/g, (_all, held: string) => `\uE000${code.push(held) - 1}\uE001`)
    .replace(/^\s*(?:>\s*)*(?:(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?)?/, "").replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1");
  const inner = (_all: string, ...held: unknown[]) => held.slice(0, 3).find((part): part is string => typeof part === "string") ?? "";
  // Twice: `***both***` is one mark inside another.
  for (let i = 0; i < 2; i++) words = words.replace(STRONG, inner).replace(SOFT, inner);
  return words.replace(/\uE000(\d+)\uE001/g, (_all, i: string) => code[Number(i)] ?? "").trim();
}

/** Every way a line can end. Text of someone else's is cut at each, so no part of it starts a line without the data prefix. */
export const LINE_ENDS = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/;
const HEADING = /^\s{0,3}#{1,6}\s/;
const RULE = /^\s{0,3}(?:[-*_]\s*){3,}$/;
/** A line that is only a title in bold ("**Result**", "__Result:__"). */
const BOLD_TITLE = /^\s*(\*\*|__)(?=\S)[^*_]+\1\s*[:：]?\s*$/;
const isTitle = (line: string) => HEADING.test(line) || BOLD_TITLE.test(line) || RULE.test(line);

/**
 * The first paragraph of a markdown text that says something, as plain
 * lines: headings, lines that are only a bold title and rules before it are
 * passed over, its marks are taken off, and it ends at the first blank line
 * or the next heading. At most `max` code points in all (an ellipsis says it
 * was cut). A text of titles only gives its first title's words.
 */
export function firstParagraph(text: string, max: number): string[] {
  const lines = text.split(LINE_ENDS);
  const start = lines.findIndex((line) => line.trim() !== "" && !isTitle(line));
  if (start === -1) {
    const title = lines.map(plainWords).find((words) => words.replace(/^#+\s*/, "") !== "");
    return title ? [Array.from(title.replace(/^#+\s*/, "")).slice(0, max).join("")] : [];
  }
  const out: string[] = [];
  let room = max;
  for (const line of lines.slice(start)) {
    if (line.trim() === "" || HEADING.test(line)) break;
    const words = Array.from(plainWords(line));
    if (words.length === 0) continue;
    if (words.length > room) { out.push(`${words.slice(0, Math.max(0, room - 1)).join("").trimEnd()}…`); break; }
    out.push(words.join(""));
    room -= words.length;
    if (room <= 0) break;
  }
  return out;
}
