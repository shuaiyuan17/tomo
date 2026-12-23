import { describe, expect, it } from "vitest";
import { mapSaid, readSaid, saidBlocks } from "../src/sessions/said-blocks.js";

describe("where each block of a joined reply starts, and when it was written", () => {
  it("finds every block in order, or says nothing", () => {
    expect(saidBlocks("One.\nTwo.\nTwo.", [{ text: "One.", at: 1 }, { text: "Two.", at: 2 }, { text: "Two.", at: 3 }]))
      .toEqual([{ start: 0, at: 1 }, { start: 5, at: 2 }, { start: 10, at: 3 }]);
    // A marker or other words in between: the record is not these blocks joined.
    expect(saidBlocks("[not delivered] One.", [{ text: "One.", at: 1 }])).toBeUndefined();
    expect(saidBlocks("One.", [{ text: "One.", at: 1 }, { text: "Two.", at: 2 }])).toBeUndefined();
    expect(saidBlocks("NO_REPLY", [])).toBeUndefined();
  });
  it("a damaged record is read as one without times", () => {
    const good = [{ start: 0, at: 1 }, { start: 5, at: 2 }];
    expect(readSaid("One.\nTwo.", 9, good)).toEqual(good);
    for (const bad of [undefined, [], "x", [null], [{ start: 0 }], [{ start: 0, at: "1" }], [{ start: 90, at: 1 }], [{ start: 0, at: 10 }], [...good].reverse(), [{ start: -1, at: 1 }]]) {
      expect(readSaid("One.\nTwo.", 9, bad), JSON.stringify(bad)).toBeUndefined();
    }
  });
  it("keeps the places true when a block's text is changed", () => {
    const { content, said } = mapSaid("aa\nMEDIA:/long/path.png\nbb", [{ start: 0, at: 1 }, { start: 3, at: 2 }, { start: 24, at: 3 }], (text) => text.replace("/long/path.png", "x"));
    expect(content).toBe("aa\nMEDIA:x\nbb");
    expect(said.map(({ start }) => content.slice(start))).toEqual([content, "MEDIA:x\nbb", "bb"]);
  });
});
