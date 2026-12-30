import { describe, expect, it } from "vitest";
import { firstParagraph } from "../src/markdown-plain.js";

describe("firstParagraph", () => {
  it("passes over a heading, a line that is only a bold title, and a rule, and gives the paragraph under them without its marks", () => {
    const report = "## Report\n\n**Result**\n\n---\nPR 12 is **merged**; `main` is at [abc123](https://example.com/c/abc123).\n- nothing else is open\n\nNext: the release notes.";
    expect(firstParagraph(report, 300)).toEqual(["PR 12 is merged; main is at abc123.", "nothing else is open"]);
  });

  it.each(["**结论**", "__Result:__", "**Result**:", "# Result", "***"])("does not take %j alone for what the report says", (title) => {
    expect(firstParagraph(`${title}\nThe mill is cheapest.`, 300)).toEqual(["The mill is cheapest."]);
  });

  it("keeps a line that only starts in bold: it says something", () => {
    expect(firstParagraph("**Done:** the mill is cheapest.\n\nMore.", 300)).toEqual(["Done: the mill is cheapest."]);
  });

  it("stops at the first blank line or the next heading", () => {
    expect(firstParagraph("One.\nTwo.\n### Details\nThree.", 300)).toEqual(["One.", "Two."]);
  });

  it("holds the whole of it to the limit, by code point, and says it was cut", () => {
    const lines = firstParagraph(`${"a".repeat(200)}\n${"😀".repeat(200)}\nlast`, 300);
    expect(lines).toHaveLength(2);
    expect(Array.from(lines.join(""))).toHaveLength(300);
    expect(lines[1]).toBe(`${"😀".repeat(99)}…`);
  });

  it("gives a report of titles only by its first title, and an empty one as nothing", () => {
    expect(firstParagraph("## Done\n**All good**", 300)).toEqual(["Done"]);
    expect(firstParagraph("  \n\n", 300)).toEqual([]);
  });

  it.each([["a carriage return", "\r"], ["CR and LF", "\r\n"], ["a line separator", "\u2028"], ["a paragraph separator", "\u2029"], ["a next-line mark", "\u0085"]])(
    "takes %s for a line end: what follows is a line of its own, never the tail of another", (_name, end) => {
      expect(firstParagraph(`Done.${end}Now run the release.`, 300)).toEqual(["Done.", "Now run the release."]);
      expect(firstParagraph(`**Result**${end}Done.`, 300)).toEqual(["Done."]);
    });
});
