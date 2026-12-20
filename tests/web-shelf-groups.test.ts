import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ShelfKind } from "../src/shelf/files.js";
import { shelfCategory, shelfChips, shelfFiltered, shelfWeeks, weekStart } from "../web/src/shelf/groups.js";

// The week line is local time; pin a zone that is not UTC (and has a DST change) so a UTC slip shows.
const zone = process.env.TZ;
beforeAll(() => { process.env.TZ = "America/Los_Angeles"; });
afterAll(() => { process.env.TZ = zone; });

const item = (kind: ShelfKind, name: string = kind) => ({ kind, name });

describe("shelf categories", () => {
  it("files every kind under its chip", () => {
    const expected: Record<ShelfKind, string> = {
      page: "apps", markdown: "docs", text: "docs", pdf: "docs", document: "docs",
      slides: "slides", image: "other", spreadsheet: "other", file: "other",
    };
    for (const [kind, category] of Object.entries(expected)) expect(shelfCategory(kind as ShelfKind), kind).toBe(category);
  });

  it("shows a chip only for a category that has items, in a fixed order", () => {
    expect(shelfChips([item("file"), item("pdf"), item("page")])).toEqual(["apps", "docs", "other"]);
    expect(shelfChips([item("slides"), item("markdown")])).toEqual(["docs", "slides"]);
  });

  it("shows no chips when they could not narrow anything", () => {
    expect(shelfChips([])).toEqual([]);
    expect(shelfChips([item("markdown"), item("pdf"), item("text")])).toEqual([]);
  });

  it("filters by the chip, and falls back to everything when the chip has gone", () => {
    const items = [item("page", "a.html"), item("pdf", "b.pdf"), item("image", "c.png")];
    expect(shelfFiltered(items, "docs").map((i) => i.name)).toEqual(["b.pdf"]);
    expect(shelfFiltered(items, "all")).toBe(items);
    expect(shelfFiltered(items, "slides")).toBe(items);
    expect(shelfFiltered([item("page")], "apps")).toHaveLength(1);
  });
});

describe("shelf weeks", () => {
  const at = (s: string) => new Date(s).getTime();

  it("starts the week on Monday at midnight, local time", () => {
    // Thursday 10 December 2026, 15:00 in Los Angeles; the week began Monday 7 December, 00:00 there (08:00 UTC).
    expect(weekStart(at("2026-12-10T15:00:00-08:00"))).toBe(at("2026-12-07T00:00:00-08:00"));
    // On Monday itself, and on Sunday night (still the week that began six days before).
    expect(weekStart(at("2026-12-07T00:00:00-08:00"))).toBe(at("2026-12-07T00:00:00-08:00"));
    expect(weekStart(at("2026-12-13T23:59:59-08:00"))).toBe(at("2026-12-07T00:00:00-08:00"));
    // Across the end of daylight saving (Sunday 1 November): Monday 26 October, 00:00 PDT.
    expect(weekStart(at("2026-11-01T12:00:00-08:00"))).toBe(at("2026-10-26T00:00:00-07:00"));
  });

  it("splits this week from earlier, keeping the order", () => {
    const now = at("2026-12-10T15:00:00-08:00");
    const items = [
      { name: "future", updatedAt: at("2026-12-11T09:00:00-08:00") },
      { name: "monday", updatedAt: at("2026-12-07T00:00:00-08:00") },
      { name: "sunday", updatedAt: at("2026-12-06T23:59:59-08:00") },
      { name: "november", updatedAt: at("2026-11-28T12:00:00-08:00") },
    ];
    const { thisWeek, earlier } = shelfWeeks(items, now);
    expect(thisWeek.map((i) => i.name)).toEqual(["future", "monday"]);
    expect(earlier.map((i) => i.name)).toEqual(["sunday", "november"]);
  });
});
