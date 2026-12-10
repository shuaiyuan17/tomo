import type { ShelfKind } from "../../../src/shelf/files.js";

/**
 * How the Shelf sorts what it shows: a category per kind (the filter chips)
 * and a week line (the "This week" / "Earlier" sections). Pure, so the rules
 * are tested on their own (tests/web-shelf-groups.test.ts). The iOS app
 * (TomoKit's Shelf) keeps the same rules; change both together.
 */
export type ShelfCategory = "apps" | "docs" | "slides" | "other";

/** The chips' order. */
export const SHELF_CATEGORIES: readonly ShelfCategory[] = ["apps", "docs", "slides", "other"];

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

/**
 * The category chips to show besides "All": those with at least one item, in
 * order; none at all when fewer than two would show (a filter that cannot
 * narrow anything).
 */
export function shelfChips(items: ReadonlyArray<{ kind: ShelfKind }>): ShelfCategory[] {
  const present = new Set(items.map((item) => shelfCategory(item.kind)));
  const chips = SHELF_CATEGORIES.filter((category) => present.has(category));
  return chips.length >= 2 ? chips : [];
}

/** The items a chip shows; `all` (or a chip no longer shown) shows everything. */
export function shelfFiltered<T extends { kind: ShelfKind }>(items: readonly T[], chip: ShelfCategory | "all"): readonly T[] {
  if (chip === "all" || !shelfChips(items).includes(chip)) return items;
  return items.filter((item) => shelfCategory(item.kind) === chip);
}

/**
 * Monday 00:00 of `now`'s week, in the local time zone. Always Monday,
 * whatever the locale's first day of the week.
 */
export function weekStart(now: number): number {
  const day = new Date(now);
  const sinceMonday = (day.getDay() + 6) % 7;
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() - sinceMonday).getTime();
}

/**
 * This week's items (written since Monday 00:00, local time, or with a date
 * in the future) and the earlier ones, each in the order given.
 */
export function shelfWeeks<T extends { updatedAt: number }>(items: readonly T[], now: number): { thisWeek: T[]; earlier: T[] } {
  const start = weekStart(now);
  const thisWeek: T[] = [];
  const earlier: T[] = [];
  for (const item of items) (item.updatedAt >= start ? thisWeek : earlier).push(item);
  return { thisWeek, earlier };
}
