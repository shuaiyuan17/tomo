import { describe, expect, it } from "vitest";
import { shelfFolderSearch, shelfMatch, shelfQuery, shelfSearch } from "../web/src/shelf/search.js";

const item = (name: string, title: string, updatedAt: number, folder?: string) => ({ name, title, updatedAt, ...(folder ? { folder } : {}) });

describe("searching the shelf by name", () => {
  const items = [
    item("trip.md", "The Kyoto trip plan", 1),
    item("kyoto.png", "kyoto.png", 5, "Photos"),
    item("budget.xlsx", "Q4 budget.xlsx", 9),
    item("notes.md", "Reading notes", 3, "Kyoto"),
    item("café.md", "Café list", 2),
    item("体检报告解读.pdf", "体检报告解读.pdf", 4, "健康"),
  ];

  it("ranks a title that starts with it, then one that has it, then a file name, then a folder; newest first within each", () => {
    const hits = shelfSearch(items, "kyoto");
    expect(hits.map((h) => [h.item.name, h.rank])).toEqual([["kyoto.png", 0], ["trip.md", 1], ["notes.md", 3]]);
    expect(shelfSearch([item("plan.md", "Weekly", 1), item("other.md", "Plan", 1)], "plan").map((h) => [h.item.name, h.rank])).toEqual([["other.md", 0], ["plan.md", 2]]);
  });

  it("ignores case, accents, width and extra spaces; finds Chinese inside a name", () => {
    expect(shelfSearch(items, "CAFE").map((h) => h.item.name)).toEqual(["café.md"]);
    expect(shelfSearch(items, "ｑ４").map((h) => h.item.name)).toEqual(["budget.xlsx"]);
    expect(shelfSearch(items, "  trip   plan ").map((h) => h.item.name)).toEqual(["trip.md"]);
    expect(shelfSearch(items, "报告").map((h) => h.item.name)).toEqual(["体检报告解读.pdf"]);
    expect(shelfSearch(items, "健康").map((h) => [h.item.name, h.rank])).toEqual([["体检报告解读.pdf", 3]]);
  });

  it("finds nothing for an empty query", () => {
    expect(shelfSearch(items, "   ")).toEqual([]);
    expect(shelfFolderSearch([{ name: "Kyoto" }], "")).toEqual([]);
  });

  it("marks where it matched in the original title, accents and wide characters included", () => {
    expect(shelfMatch("Café list", shelfQuery("cafe"))).toEqual([0, 4]);
    expect(shelfMatch("Le Cafe\u0301", shelfQuery("café"))).toEqual([3, 5]);
    expect(shelfMatch("体检报告解读", shelfQuery("报告"))).toEqual([2, 2]);
    expect(shelfMatch("a 😀 b", shelfQuery("b"))).toEqual([5, 1]);
    expect(shelfSearch(items, "plan")[0]?.title).toEqual([15, 4]);
  });

  it("finds folders by name", () => {
    expect(shelfFolderSearch([{ name: "Kyoto" }, { name: "Photos" }, { name: "健康" }], "kyo")).toEqual([{ name: "Kyoto" }]);
  });
});
