import { describe, expect, it } from "vitest";
import { cutTo, truncate, truncateLine } from "../src/truncate.js";

/** `String.prototype.isWellFormed` (Node 20+), which the ES2022 lib the tests compile against does not declare. */
const isWellFormed = (text: string): boolean => (text as string & { isWellFormed(): boolean }).isWellFormed();

describe("truncate", () => {
  it("keeps text of exactly max units and cuts one more, the ellipsis counted", () => {
    expect(truncate("abcde", 5)).toBe("abcde");
    expect(truncate("abcdef", 5)).toBe("abcd…");
    expect(truncate("abcdef", 5)).toHaveLength(5);
  });

  it("truncateLine folds whitespace and trims before it cuts", () => {
    expect(truncateLine("  a\n\tb   c  ", 10)).toBe("a b c");
    expect(truncateLine("one\ntwo three", 8)).toBe("one two…");
  });

  it("never cuts inside a surrogate pair, at any boundary around one", () => {
    const text = "ab😀cd";
    for (let max = 1; max <= text.length + 1; max++) {
      expect(isWellFormed(truncate(text, max)), `truncate at ${max}`).toBe(true);
      expect(truncate(text, max).length).toBeLessThanOrEqual(max);
      expect(isWellFormed(cutTo(text, max)), `cutTo at ${max}`).toBe(true);
    }
    expect(truncate(text, 4)).toBe("ab…");
    expect(cutTo(text, 3)).toBe("ab");
  });
});
