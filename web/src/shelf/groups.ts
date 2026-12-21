import type { ShelfKind } from "../../../src/shelf/files.js";

/**
 * How the Shelf sorts: a type filter (in the page's menu), Pinned, and
 * Today, This week and Earlier. The iOS app (TomoKit's Shelf) has yet to
 * follow these rules.
 */
export type ShelfCategory = "apps" | "docs" | "pdf" | "images" | "slides" | "other";
export type ShelfSort = "recent" | "name" | "size";

const SHELF_CATEGORIES: readonly ShelfCategory[] = ["apps", "docs", "pdf", "images", "slides", "other"];

const CATEGORY: Record<ShelfKind, ShelfCategory> = {
  page: "apps",
  markdown: "docs", text: "docs", document: "docs",
  pdf: "pdf",
  image: "images",
  slides: "slides",
  spreadsheet: "other", video: "other", file: "other",
};

/** By kind alone: an .html page is an app even when it is a deck (its name or title is not read). */
export function shelfCategory(kind: ShelfKind): ShelfCategory {
  return CATEGORY[kind] ?? "other";
}

/** The types to offer, in a fixed order: only those with something in them, none when fewer than two (nothing to narrow). */
export function shelfCategories(items: ReadonlyArray<{ kind: ShelfKind }>): ShelfCategory[] {
  const present = new Set(items.map((item) => shelfCategory(item.kind)));
  const categories = SHELF_CATEGORIES.filter((category) => present.has(category));
  return categories.length >= 2 ? categories : [];
}

/** A type not offered shows everything. */
export function shelfFiltered<T extends { kind: ShelfKind }>(items: readonly T[], category: ShelfCategory | "all"): readonly T[] {
  if (category === "all" || !shelfCategories(items).includes(category)) return items;
  return items.filter((item) => shelfCategory(item.kind) === category);
}

/** Local midnight. */
export function dayStart(now: number): number {
  const day = new Date(now);
  return new Date(day.getFullYear(), day.getMonth(), day.getDate()).getTime();
}

/** Local time; always Monday, whatever the locale's first day of the week. */
export function weekStart(now: number): number {
  const day = new Date(now);
  const sinceMonday = (day.getDay() + 6) % 7;
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() - sinceMonday).getTime();
}

export type ShelfWhen = "today" | "thisWeek" | "earlier";
export const SHELF_WHENS: readonly ShelfWhen[] = ["today", "thisWeek", "earlier"];

/** Which section a time falls in. A date in the future counts as today. */
function shelfWhen(at: number, now: number): ShelfWhen {
  return at >= dayStart(now) ? "today" : at >= weekStart(now) ? "thisWeek" : "earlier";
}

/** Newest first in each; the order given is kept within a section. */
export function shelfSections<T extends { updatedAt: number }>(items: readonly T[], now: number): Record<ShelfWhen, T[]> {
  const sections: Record<ShelfWhen, T[]> = { today: [], thisWeek: [], earlier: [] };
  for (const item of items) sections[shelfWhen(item.updatedAt, now)].push(item);
  return sections;
}

interface Listed { name: string; folder?: string; kind: ShelfKind; title: string; size: number; updatedAt: number }

/**
 * The top of the Shelf: Today holds everything changed since midnight,
 * in a folder or not; This week and Earlier only the files at the top (a
 * folder's older files stay in it). Each file once.
 */
export function shelfHome<T extends Listed>(top: readonly T[], folders: ReadonlyArray<{ items: readonly T[] }>, now: number): Record<ShelfWhen, T[]> {
  const start = dayStart(now);
  const sections = shelfSections(top, now);
  const inFolders = folders.flatMap((folder) => folder.items.filter((item) => item.updatedAt >= start));
  sections.today = byRecent([...sections.today, ...inFolders]);
  return sections;
}

/** Every file, the top's and each folder's: what a type filter or a search looks through. */
export function shelfEverything<T>(top: readonly T[], folders: ReadonlyArray<{ items: readonly T[] }>): T[] {
  return [...top, ...folders.flatMap((folder) => folder.items)];
}

const pathOf = (item: { name: string; folder?: string }) => item.folder ? `${item.folder}/${item.name}` : item.name;

const byPath = (a: { name: string; folder?: string }, b: { name: string; folder?: string }) => {
  const [x, y] = [pathOf(a), pathOf(b)];
  return x < y ? -1 : x > y ? 1 : 0;
};

function byRecent<T extends Listed>(items: T[]): T[] {
  return items.sort((a, b) => b.updatedAt - a.updatedAt || byPath(a, b));
}

/** Recent: newest first. Name: by title as people read it (numbers in order). Size: largest first. */
export function shelfSorted<T extends Listed>(items: readonly T[], sort: ShelfSort): T[] {
  const copy = [...items];
  if (sort === "recent") return byRecent(copy);
  if (sort === "size") return copy.sort((a, b) => b.size - a.size || a.title.localeCompare(b.title));
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  return copy.sort((a, b) => collator.compare(a.title, b.title) || collator.compare(a.folder ?? "", b.folder ?? ""));
}

/** The pinned files among `items`, in pin order (`pins`: shelf paths, newest pin first; a folder's ends with a slash). */
export function shelfPinned<T extends Listed>(items: readonly T[], pins: readonly string[]): T[] {
  const atPath = new Map(items.map((item) => [pathOf(item), item]));
  return pins.flatMap((pin) => atPath.get(pin) ?? []);
}

/** Folders, the pinned ones first in pin order, then the rest as they were. */
export function shelfFoldersPinnedFirst<F extends { name: string }>(folders: readonly F[], pins: readonly string[]): F[] {
  const order = new Map(pins.filter((pin) => pin.endsWith("/")).map((pin, index) => [pin.slice(0, -1), index]));
  if (!order.size) return [...folders];
  const pinned = folders.filter((f) => order.has(f.name)).sort((a, b) => order.get(a.name)! - order.get(b.name)!);
  return [...pinned, ...folders.filter((f) => !order.has(f.name))];
}

/** Several of one folder's files in a section, standing as one row for the folder (`name` and `title` are the folder's). */
export interface ShelfFolderGroup { group: string; count: number; name: string; title: string; kind: ShelfKind; size: number; updatedAt: number }

export function isShelfFolderGroup<T>(entry: T | ShelfFolderGroup): entry is ShelfFolderGroup {
  return typeof (entry as Partial<ShelfFolderGroup>).group === "string";
}

/**
 * Two or more files of one folder in a section become one row for the folder, where its newest file
 * was (a day's batch of pictures would fill the section otherwise); one file stays itself, and so
 * does every file at the top. Its size is theirs added up, for the order by size.
 */
export function shelfFoldedByFolder<T extends Listed>(items: readonly T[]): Array<T | ShelfFolderGroup> {
  const byFolder = new Map<string, T[]>();
  for (const item of items) if (item.folder !== undefined) byFolder.set(item.folder, [...byFolder.get(item.folder) ?? [], item]);
  const out: Array<T | ShelfFolderGroup> = [];
  const placed = new Set<string>();
  for (const item of items) {
    const together = item.folder !== undefined ? byFolder.get(item.folder)! : [];
    if (together.length < 2) { out.push(item); continue; }
    if (placed.has(item.folder!)) continue;
    placed.add(item.folder!);
    out.push({ group: item.folder!, count: together.length, name: item.folder!, title: item.folder!, kind: "file",
      size: together.reduce((sum, file) => sum + file.size, 0), updatedAt: Math.max(...together.map((file) => file.updatedAt)) });
  }
  return out;
}
