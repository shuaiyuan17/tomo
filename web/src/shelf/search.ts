/**
 * Searching the Shelf by name, in the browser: titles, file names and folder
 * names, every folder included. The iOS app keeps the same rules; change both
 * together.
 *
 * Case, width and accents are ignored (NFKD, combining marks dropped, then
 * lower case), and each character keeps its place, so a match can be marked
 * in the original text.
 */

/** Best first: the title starts with it, has it, the file name has it, the folder's name has it. */
type ShelfMatchRank = 0 | 1 | 2 | 3;

export interface ShelfHit<T> { item: T; rank: ShelfMatchRank; /** Where it matched in the title: [start, length] in UTF-16 units; absent when not the title. */ title?: [number, number] }

interface Folded { text: string; /** For each UTF-16 unit of `text`, the unit of the original it came from. */ at: number[] }

function fold(original: string): Folded {
  let text = "";
  const at: number[] = [];
  let index = 0;
  for (const char of original) {
    const plain = char.normalize("NFKD").replace(/\p{M}+/gu, "").toLocaleLowerCase();
    for (let i = 0; i < plain.length; i++) { text += plain[i]; at.push(index); }
    index += char.length;
  }
  at.push(index);
  return { text, at };
}

/** The query as it is compared; empty when there is nothing to look for. */
export function shelfQuery(raw: string): string {
  return fold(raw.trim().replace(/\s+/g, " ")).text;
}

/** Where `query` (shelfQuery's) is in `original`: [start, length] there, or undefined. */
export function shelfMatch(original: string, query: string): [number, number] | undefined {
  if (!query) return undefined;
  const folded = fold(original);
  const found = folded.text.indexOf(query);
  if (found < 0) return undefined;
  const start = folded.at[found] ?? 0;
  const end = folded.at[found + query.length] ?? original.length;
  return [start, end - start];
}

/** The items that match, best first, newest first within a rank. */
export function shelfSearch<T extends { name: string; title: string; folder?: string; updatedAt: number }>(items: readonly T[], raw: string): ShelfHit<T>[] {
  const query = shelfQuery(raw);
  if (!query) return [];
  const hits: ShelfHit<T>[] = [];
  for (const item of items) {
    const title = shelfMatch(item.title, query);
    if (title) { hits.push({ item, rank: title[0] === 0 ? 0 : 1, title }); continue; }
    if (shelfMatch(item.name, query)) { hits.push({ item, rank: 2 }); continue; }
    if (item.folder !== undefined && shelfMatch(item.folder, query)) hits.push({ item, rank: 3 });
  }
  return hits.sort((a, b) => a.rank - b.rank || b.item.updatedAt - a.item.updatedAt || a.item.name.localeCompare(b.item.name));
}

/** Folders whose name matches, as they were listed (most recently changed first). */
export function shelfFolderSearch<T extends { name: string }>(folders: readonly T[], raw: string): T[] {
  const query = shelfQuery(raw);
  return query ? folders.filter((folder) => shelfMatch(folder.name, query)) : [];
}
