import { describe, expect, it } from "vitest";
import { shelfIndex, shelfSearch as search, shelfWords } from "../web/src/shelf/search.js";

const item = (name: string, title: string, updatedAt: number, folder?: string) => ({ name, title, updatedAt, ...(folder ? { folder } : {}) });
type Item = ReturnType<typeof item>;
const shelfSearch = (items: Item[], raw: string) => search(shelfIndex(items), raw);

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
    expect(shelfSearch(items, "报告").map((h) => h.item.name)).toEqual(["体检报告解读.pdf"]);
    expect(shelfSearch(items, "健康").map((h) => [h.item.name, h.rank])).toEqual([["体检报告解读.pdf", 3]]);
  });

  it("takes every word, in any order, each in the title, the file name or the folder, and marks each", () => {
    expect(shelfSearch(items, "  plan   trip ").map((h) => [h.item.name, h.title])).toEqual([["trip.md", [[10, 4], [15, 4]]]]);
    expect(shelfSearch(items, "trip budget")).toEqual([]);
    // One word in the folder, one in the title.
    expect(shelfSearch(items, "kyoto reading").map((h) => [h.item.name, h.rank, h.title])).toEqual([["notes.md", 3, [[0, 7]]]]);
    // A word only in the file name is marked there, not in the title.
    const [hit] = shelfSearch([item("2024-tax.pdf", "Tax return", 1)], "tax 2024");
    expect(hit).toMatchObject({ rank: 2, title: [[0, 3]], name: [[0, 4]] });
  });

  it("keeps the Japanese voiced marks: ば is not は, half-width or decomposed alike", () => {
    const kana = [item("a.md", "ばら", 1), item("b.md", "はな", 2), item("c.md", "ﾊﾞｽ", 3), item("d.md", "は\u3099ん", 4)];
    expect(shelfSearch(kana, "ば").map((h) => h.item.name)).toEqual(["d.md", "a.md"]);
    expect(shelfSearch(kana, "は").map((h) => h.item.name)).toEqual(["b.md"]);
    expect(shelfSearch(kana, "バ").map((h) => [h.item.name, h.title])).toEqual([["c.md", [[0, 2]]]]);
    expect(shelfSearch(kana, "ぱ")).toEqual([]);
  });

  it("finds nothing for an empty query", () => {
    expect(shelfSearch(items, "   ")).toEqual([]);
    expect(shelfWords(" \t ")).toEqual([]);
  });

  it("marks where it matched in the original title, accents and wide characters included, never an empty mark", () => {
    const at = (title: string, raw: string) => shelfSearch([item("x", title, 1)], raw)[0]?.title;
    expect(at("Café list", "cafe")).toEqual([[0, 4]]);
    expect(at("Le Cafe\u0301", "café")).toEqual([[3, 5]]);
    expect(at("体检报告解读", "报告")).toEqual([[2, 2]]);
    expect(at("a 😀 b", "b")).toEqual([[5, 1]]);
    expect(shelfSearch(items, "plan")[0]?.title).toEqual([[15, 4]]);
    // A word inside another marks once.
    expect(at("Kyoto", "kyo kyoto")).toEqual([[0, 5]]);
    expect(shelfSearch(items, "plan").flatMap((h) => [...h.title, ...h.name]).every(([, length]) => length > 0)).toBe(true);
  });
});
