import { describe, expect, it } from "vitest";
import { runsMissing } from "../web/src/shelf/glide.js";

const list = (...keys: string[]) => new Map(keys.map((key) => [key, { key, card: key.startsWith("card") }]));
const runs = (boxes: ReturnType<typeof list>, other: ReturnType<typeof list>) => runsMissing(boxes, other).map(({ run, before, after }) => [before, run.map((box) => box.key).join(), after]);

describe("the Shelf's list: what left, between what stayed", () => {
  it("neighbours that go together are one run; ones apart are their own", () => {
    expect(runs(list("start", "a", "b", "c", "d", "end"), list("start", "c", "end"))).toEqual([["start", "a,b", "c"], ["c", "d", "end"]]);
  });
  it("a whole list has its two ends around it, and nothing gone is no run", () => {
    expect(runs(list("start", "a", "b", "end"), list("start", "end"))).toEqual([["start", "a,b", "end"]]);
    expect(runs(list("start", "a", "end"), list("start", "a", "end"))).toEqual([]);
  });
  it("cards move on their own: they are in no run and bound none", () => {
    expect(runs(list("start", "card1", "h", "card2", "end"), list("start", "end"))).toEqual([["start", "h", "end"]]);
  });
});
