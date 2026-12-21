/**
 * Searching the Shelf by name, in the browser: titles, file names and folder
 * names, every folder included. The iOS app has yet to follow these rules.
 *
 * The words are split on spaces and every one must be found, each in the
 * title, the file name or the folder's name. Case, width and accents are
 * ignored (NFKD, combining marks dropped, then lower case), except the
 * Japanese voiced and semi-voiced marks: ば is not は. Each character keeps
 * its place, so a match can be marked in the original text.
 */

/** Best first: every word in the title and it starts with one, every word in the title, the file name needed, the folder's name needed. */
type ShelfMatchRank = 0 | 1 | 2 | 3;

/** [start, length] in UTF-16 units of the original text. */
export type ShelfRange = readonly [number, number];

export interface ShelfHit<T> {
  item: T;
  rank: ShelfMatchRank;
  /** Where words matched in the title, in order, never overlapping. */
  title: ShelfRange[];
  /** Where words not in the title matched in the file name. */
  name: ShelfRange[];
}

interface Folded { text: string; /** For each UTF-16 unit of `text`, the unit of the original it came from; one more for the end. */ at: number[] }

/** The voiced and semi-voiced sound marks (combining, and as NFKD gives them from the half-width ones). */
const KANA_MARK = /[\u3099\u309A]/u;
const OTHER_MARKS = /(?![\u3099\u309A])\p{M}/gu;

function fold(original: string): Folded {
  let text = "";
  const at: number[] = [];
  let index = 0;
  for (const char of original) {
    let plain = char.normalize("NFKD").replace(OTHER_MARKS, "").normalize("NFC").toLowerCase();
    // A mark on its own (half-width ﾊﾞ, or a decomposed は + ゛) joins the kana before it, as in the query.
    if (KANA_MARK.test(plain[0] ?? "") && text) {
      const joined = (text.slice(-1) + plain[0]).normalize("NFC");
      if (joined.length === 1) { text = text.slice(0, -1) + joined; plain = plain.slice(1); }
    }
    for (let i = 0; i < plain.length; i++) { text += plain[i]; at.push(index); }
    index += char.length;
  }
  at.push(index);
  return { text, at };
}

/** The words as compared: folded, each once, longest first (so a word inside another marks the longer). */
export function shelfWords(raw: string): string[] {
  const words = new Set(raw.trim().split(/\s+/u).map((word) => fold(word).text).filter(Boolean));
  return [...words].sort((a, b) => b.length - a.length);
}

/** Where `word` first is in `folded`: [start, length] in the original, or undefined. */
function find(folded: Folded, original: string, word: string): ShelfRange | undefined {
  const found = folded.text.indexOf(word);
  if (found < 0) return undefined;
  const start = folded.at[found] ?? 0;
  const end = folded.at[found + word.length] ?? original.length;
  return end > start ? [start, end - start] : undefined;
}

/** In order, overlapping or touching ranges joined. */
function merged(ranges: ShelfRange[]): ShelfRange[] {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  for (const [start, length] of sorted) {
    const last = out.at(-1);
    if (last && start <= last[0] + last[1]) last[1] = Math.max(last[1], start + length - last[0]);
    else out.push([start, length]);
  }
  return out;
}

interface Named { name: string; title: string; folder?: string; updatedAt: number }

/** An item with its names folded once, when the list arrives, not on every key. */
export interface ShelfIndexed<T> { item: T; title: Folded; name: Folded; folder?: Folded }

export function shelfIndex<T extends Named>(items: readonly T[]): ShelfIndexed<T>[] {
  return items.map((item) => ({ item, title: fold(item.title), name: fold(item.name), ...(item.folder !== undefined ? { folder: fold(item.folder) } : {}) }));
}

/** The items where every word is found, best first, newest first within a rank. */
export function shelfSearch<T extends Named>(index: readonly ShelfIndexed<T>[], raw: string): ShelfHit<T>[] {
  const words = shelfWords(raw);
  if (!words.length) return [];
  const hits: ShelfHit<T>[] = [];
  for (const entry of index) {
    const title: ShelfRange[] = [];
    const name: ShelfRange[] = [];
    let inFolder = false;
    let every = true;
    for (const word of words) {
      const inTitle = find(entry.title, entry.item.title, word);
      if (inTitle) { title.push(inTitle); continue; }
      const inName = find(entry.name, entry.item.name, word);
      if (inName) { name.push(inName); continue; }
      if (entry.folder?.text.includes(word)) { inFolder = true; continue; }
      every = false;
      break;
    }
    if (!every) continue;
    const rank: ShelfMatchRank = inFolder ? 3 : name.length ? 2 : title.some(([start]) => start === 0) ? 0 : 1;
    hits.push({ item: entry.item, rank, title: merged(title), name: merged(name) });
  }
  return hits.sort((a, b) => a.rank - b.rank || b.item.updatedAt - a.item.updatedAt || a.item.name.localeCompare(b.item.name));
}
