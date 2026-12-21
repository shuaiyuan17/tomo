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

/** Files of one place written one after another at most this far apart are one batch. */
const SHELF_BATCH_GAP_MS = 10 * 60_000;
/** A batch is folded into one row from this many files. */
const SHELF_BATCH_MIN = 3;

/** Files of one place (a folder, or the top: `folder` absent) written in one go: one row, opened in place. */
export interface ShelfBatch<T> { batch: string; folder?: string; items: T[]; updatedAt: number }

export function isShelfBatch<T>(entry: T | ShelfBatch<T>): entry is ShelfBatch<T> {
  return typeof (entry as Partial<ShelfBatch<T>>).batch === "string";
}

/**
 * Batches among `items`: per place, files in time order where each is at most SHELF_BATCH_GAP_MS
 * after the one before; SHELF_BATCH_MIN or more of them. Keyed by each file's path.
 */
export function shelfBatches<T extends Listed>(items: readonly T[]): Map<string, ShelfBatch<T>> {
  const byPlace = new Map<string, T[]>();
  for (const item of items) {
    const place = item.folder ?? "";
    const files = byPlace.get(place);
    if (files) files.push(item); else byPlace.set(place, [item]);
  }
  const out = new Map<string, ShelfBatch<T>>();
  for (const files of byPlace.values()) {
    const ordered = [...files].sort((a, b) => a.updatedAt - b.updatedAt || byPath(a, b));
    let run: T[] = [];
    const close = () => {
      if (run.length >= SHELF_BATCH_MIN) {
        const newest = run[run.length - 1]!;
        const batch: ShelfBatch<T> = { batch: `${newest.folder ?? ""}/${pathOf(newest)}`, ...(newest.folder !== undefined ? { folder: newest.folder } : {}), items: byRecent([...run]), updatedAt: newest.updatedAt };
        for (const file of run) out.set(pathOf(file), batch);
      }
      run = [];
    };
    for (const file of ordered) {
      const last = run[run.length - 1];
      if (last && file.updatedAt - last.updatedAt > SHELF_BATCH_GAP_MS) close();
      run.push(file);
    }
    close();
  }
  return out;
}

/**
 * Sections with each batch as one entry in the section of its newest file, where that file was;
 * the rest as they were. `sections` hold every file once, newest first in each.
 */
export function shelfSectionsBatched<T extends Listed, K extends string>(sections: ReadonlyArray<{ key: K; items: readonly T[] }>): Array<{ key: K; items: Array<T | ShelfBatch<T>> }> {
  const batches = shelfBatches(sections.flatMap((section) => section.items));
  const newestOf = new Map([...new Set(batches.values())].map((batch) => [pathOf(batch.items[0]!), batch]));
  return sections.map(({ key, items }) => ({ key, items: items.flatMap((item): Array<T | ShelfBatch<T>> => {
    if (!batches.has(pathOf(item))) return [item];
    const newest = newestOf.get(pathOf(item));
    return newest ? [newest] : [];
  }) }));
}
