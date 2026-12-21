import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ShelfKind } from "../src/shelf/files.js";
import { dayStart, shelfCategories, shelfCategory, shelfEverything, shelfBatches, shelfFiltered, shelfFoldersPinnedFirst, shelfHome, shelfSectionsBatched, shelfPinned, shelfSections, shelfSorted, weekStart } from "../web/src/shelf/groups.js";

// The day and week lines are local time; pin a zone that is not UTC (and has a DST change) so a UTC slip shows.
const zone = process.env.TZ;
beforeAll(() => { process.env.TZ = "America/Los_Angeles"; });
afterAll(() => { process.env.TZ = zone; });

const item = (kind: ShelfKind, name: string = kind) => ({ kind, name });
const at = (s: string) => new Date(s).getTime();
const file = (name: string, updatedAt: number, extra: { folder?: string; size?: number; title?: string; kind?: ShelfKind } = {}) =>
  ({ name, kind: extra.kind ?? "markdown" as ShelfKind, title: extra.title ?? name, size: extra.size ?? 1, updatedAt, ...(extra.folder ? { folder: extra.folder } : {}) });

describe("shelf types", () => {
  it("files every kind under its type: PDFs and pictures their own, videos and spreadsheets under Other", () => {
    const expected: Record<ShelfKind, string> = {
      page: "apps", markdown: "docs", text: "docs", document: "docs", pdf: "pdf", image: "images",
      slides: "slides", spreadsheet: "other", video: "other", file: "other",
    };
    for (const [kind, category] of Object.entries(expected)) expect(shelfCategory(kind as ShelfKind), kind).toBe(category);
  });

  it("offers a type only when it has items, in a fixed order", () => {
    expect(shelfCategories([item("file"), item("pdf"), item("page"), item("image")])).toEqual(["apps", "pdf", "images", "other"]);
    expect(shelfCategories([item("slides"), item("markdown")])).toEqual(["docs", "slides"]);
  });

  it("offers none when they could not narrow anything", () => {
    expect(shelfCategories([])).toEqual([]);
    expect(shelfCategories([item("markdown"), item("document"), item("text")])).toEqual([]);
  });

  it("filters by type, and falls back to everything when the type has gone", () => {
    const items = [item("page", "a.html"), item("pdf", "b.pdf"), item("image", "c.png")];
    expect(shelfFiltered(items, "pdf").map((i) => i.name)).toEqual(["b.pdf"]);
    expect(shelfFiltered(items, "images").map((i) => i.name)).toEqual(["c.png"]);
    expect(shelfFiltered(items, "all")).toBe(items);
    expect(shelfFiltered(items, "slides")).toBe(items);
  });
});

describe("shelf days and weeks", () => {
  it("starts the week on Monday at midnight, and the day at midnight, local time", () => {
    // Thursday 10 December 2026, 15:00 in Los Angeles; the week began Monday 7 December, 00:00 there (08:00 UTC).
    expect(weekStart(at("2026-12-10T15:00:00-08:00"))).toBe(at("2026-12-07T00:00:00-08:00"));
    expect(weekStart(at("2026-12-07T00:00:00-08:00"))).toBe(at("2026-12-07T00:00:00-08:00"));
    expect(weekStart(at("2026-12-13T23:59:59-08:00"))).toBe(at("2026-12-07T00:00:00-08:00"));
    // Across the end of daylight saving (Sunday 1 November): Monday 26 October, 00:00 PDT.
    expect(weekStart(at("2026-11-01T12:00:00-08:00"))).toBe(at("2026-10-26T00:00:00-07:00"));
    expect(dayStart(at("2026-12-10T00:30:00-08:00"))).toBe(at("2026-12-10T00:00:00-08:00"));
    expect(dayStart(at("2026-11-01T23:00:00-08:00"))).toBe(at("2026-11-01T00:00:00-07:00"));
  });

  it("splits today, this week and earlier, keeping the order; the future counts as today", () => {
    const now = at("2026-12-10T15:00:00-08:00");
    const items = [
      { name: "future", updatedAt: at("2026-12-11T09:00:00-08:00") },
      { name: "midnight", updatedAt: at("2026-12-10T00:00:00-08:00") },
      { name: "yesterday", updatedAt: at("2026-12-09T23:59:59-08:00") },
      { name: "monday", updatedAt: at("2026-12-07T00:00:00-08:00") },
      { name: "sunday", updatedAt: at("2026-12-06T23:59:59-08:00") },
    ];
    const { today, thisWeek, earlier } = shelfSections(items, now);
    expect(today.map((i) => i.name)).toEqual(["future", "midnight"]);
    expect(thisWeek.map((i) => i.name)).toEqual(["yesterday", "monday"]);
    expect(earlier.map((i) => i.name)).toEqual(["sunday"]);
  });

  it("puts in Today what changed today in a folder too, once each, newest first; older folder files stay in their folder", () => {
    const now = at("2026-12-10T15:00:00-08:00");
    const top = [file("top-today.md", at("2026-12-10T09:00:00-08:00")), file("top-week.md", at("2026-12-08T09:00:00-08:00"))];
    const folders = [
      { items: [file("trip-today.png", at("2026-12-10T14:32:00-08:00"), { folder: "Trip" }), file("trip-old.png", at("2026-12-01T09:00:00-08:00"), { folder: "Trip" })] },
      { items: [file("notes-today.md", at("2026-12-10T11:05:00-08:00"), { folder: "Notes" })] },
    ];
    const home = shelfHome(top, folders, now);
    expect(home.today.map((i) => i.name)).toEqual(["trip-today.png", "notes-today.md", "top-today.md"]);
    expect(home.thisWeek.map((i) => i.name)).toEqual(["top-week.md"]);
    expect(home.earlier).toEqual([]);
    expect(shelfEverything(top, folders)).toHaveLength(5);
  });
});

describe("shelf sorting", () => {
  const items = [file("b", 2, { title: "Report 10", size: 5 }), file("a", 3, { title: "report 9", size: 50 }), file("c", 1, { title: "Älpha", size: 1 })];
  it("by recent, by name as people read it, by size", () => {
    expect(shelfSorted(items, "recent").map((i) => i.name)).toEqual(["a", "b", "c"]);
    expect(shelfSorted(items, "name").map((i) => i.title)).toEqual(["Älpha", "report 9", "Report 10"]);
    expect(shelfSorted(items, "size").map((i) => i.size)).toEqual([50, 5, 1]);
  });

  it("by recent, the same time ordered by path, so a folder's file and a top one never swap between reads", () => {
    const same = [file("a.md", 5, { folder: "x" }), file("b.md", 5)];
    expect(shelfSorted(same, "recent").map((i) => i.folder ? `${i.folder}/${i.name}` : i.name)).toEqual(["b.md", "x/a.md"]);
    expect(shelfSorted([...same].reverse(), "recent").map((i) => i.name)).toEqual(["b.md", "a.md"]);
  });
});

describe("shelf pins", () => {
  it("takes the pinned files in pin order, a folder's by its path, skipping pins of nothing listed", () => {
    const a = file("a.md", 1), b = file("b.md", 2), plan = file("plan.md", 3, { folder: "Trip" });
    expect(shelfPinned([a, b, plan], ["Trip/plan.md", "gone.md", "a.md", "Trip/"])).toEqual([plan, a]);
    expect(shelfPinned([a, b], [])).toEqual([]);
  });

  it("puts pinned folders first, in pin order, the rest as they were", () => {
    const folders = [{ name: "A" }, { name: "B" }, { name: "C" }, { name: "D" }];
    expect(shelfFoldersPinnedFirst(folders, ["C/", "a.md", "A/"]).map((f) => f.name)).toEqual(["C", "A", "B", "D"]);
    expect(shelfFoldersPinnedFirst(folders, ["A"]).map((f) => f.name)).toEqual(["A", "B", "C", "D"]);
  });
});

describe("shelf batches", () => {
  const M = 60_000;
  const base = at("2026-11-14T10:00:00-08:00");
  const paths = (batches: Map<string, { items: Array<{ name: string; folder?: string }> }>) =>
    [...new Set(batches.values())].map((b) => b.items.map((i) => (i.folder ? `${i.folder}/` : "") + i.name));
  it("folds three or more files of one place written at most ten minutes apart, one after another", () => {
    const shots = Array.from({ length: 8 }, (_, i) => file(`shot-${i}.png`, base + i * 1000, { folder: "Pics", kind: "image" }));
    expect(paths(shelfBatches(shots))).toEqual([shots.map((s) => `Pics/${s.name}`).reverse()]);
  });
  it("leaves one and two alone, and files hours apart in the same folder (a note in the morning, two in the afternoon)", () => {
    const docs = [file("am.md", base, { folder: "Notes" }), file("pm1.md", base + 300 * M, { folder: "Notes" }), file("pm2.md", base + 305 * M, { folder: "Notes" })];
    expect(shelfBatches(docs).size).toBe(0);
  });
  it("chains gaps of exactly ten minutes and breaks at a minute more", () => {
    const chain = [0, 10, 20].map((m, i) => file(`c${i}.md`, base + m * M));
    expect(shelfBatches(chain).size).toBe(3);
    const broken = [0, 10, 21].map((m, i) => file(`b${i}.md`, base + m * M));
    expect(shelfBatches(broken).size).toBe(0);
  });
  it("never joins files of different places, the top being one", () => {
    const mixed = [file("a.md", base), file("b.md", base + M, { folder: "X" }), file("c.md", base + 2 * M), file("d.md", base + 3 * M, { folder: "Y" })];
    expect(shelfBatches(mixed).size).toBe(0);
    const top = [file("a.md", base), file("c.md", base + 2 * M), file("e.md", base + 4 * M), file("b.md", base + M, { folder: "X" })];
    expect(paths(shelfBatches(top))).toEqual([["e.md", "c.md", "a.md"]]);
  });
  it("puts a batch in the section of its newest file, where that file was, once", () => {
    const old = file("old.md", base - 60 * M);
    const late = file("late.md", base - 5 * M), early = file("early.md", base - 12 * M), mid = file("mid.md", base - 8 * M);
    const newest = file("new.md", base + 2 * M);
    const sections = shelfSectionsBatched([{ key: "today", items: [newest] }, { key: "earlier", items: [late, mid, early, old] }]);
    expect(sections.map((s) => s.items.map((e) => "batch" in e ? `batch:${e.items.length}` : e.name))).toEqual([["batch:4"], ["old.md"]]);
  });
});
