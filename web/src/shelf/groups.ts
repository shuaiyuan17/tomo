import type { ShelfKind } from "../../../src/shelf/files.js";

/** How the Shelf sorts: chips by kind and a week line. The iOS app (TomoKit's Shelf) keeps the same rules; change both together. */
export type ShelfCategory = "apps" | "docs" | "slides" | "other";

const SHELF_CATEGORIES: readonly ShelfCategory[] = ["apps", "docs", "slides", "other"];

const CATEGORY: Record<ShelfKind, ShelfCategory> = {
  page: "apps",
  markdown: "docs", text: "docs", pdf: "docs", document: "docs",
  slides: "slides",
  image: "other", spreadsheet: "other", file: "other",
};

/** By kind alone: an .html page is an app even when it is a deck (its name or title is not read). */
export function shelfCategory(kind: ShelfKind): ShelfCategory {
  return CATEGORY[kind] ?? "other";
}

/** None when fewer than two would show: a filter that cannot narrow anything. */
export function shelfChips(items: ReadonlyArray<{ kind: ShelfKind }>): ShelfCategory[] {
  const present = new Set(items.map((item) => shelfCategory(item.kind)));
  const chips = SHELF_CATEGORIES.filter((category) => present.has(category));
  return chips.length >= 2 ? chips : [];
}

/** A chip no longer shown shows everything. */
export function shelfFiltered<T extends { kind: ShelfKind }>(items: readonly T[], chip: ShelfCategory | "all"): readonly T[] {
  if (chip === "all" || !shelfChips(items).includes(chip)) return items;
  return items.filter((item) => shelfCategory(item.kind) === chip);
}

/** Local time; always Monday, whatever the locale's first day of the week. */
export function weekStart(now: number): number {
  const day = new Date(now);
  const sinceMonday = (day.getDay() + 6) % 7;
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() - sinceMonday).getTime();
}

/** A date in the future counts as this week. */
export function shelfWeeks<T extends { updatedAt: number }>(items: readonly T[], now: number): { thisWeek: T[]; earlier: T[] } {
  const start = weekStart(now);
  const thisWeek: T[] = [];
  const earlier: T[] = [];
  for (const item of items) (item.updatedAt >= start ? thisWeek : earlier).push(item);
  return { thisWeek, earlier };
}
