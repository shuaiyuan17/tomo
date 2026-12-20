import { describe, expect, it } from "vitest";
import { truncate, truncateLine } from "../src/truncate.js";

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
});
