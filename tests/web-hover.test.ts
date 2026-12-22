import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { cn } from "../web/src/lib/utils.js";

const web = resolve(import.meta.dirname, "../web/src");
const sources = readdirSync(web, { recursive: true, encoding: "utf8" }).filter((path) => path.endsWith(".tsx") || path.endsWith(".ts"));
/** A hover that sets the property itself: in transition, Safari shifts the text painted after it (styles.css, `--fade`). */
const LAYERED = /[\w/:-]*hover[\w/-]*:-?(?:opacity|translate|scale|rotate)-[^\s"'`]+/g;

describe("what a hover shows or moves", () => {
  it("is a number in transition (fade-*, --lift, --grow), nowhere the property itself", () => {
    const found = sources.flatMap((path) => (readFileSync(join(web, path), "utf8").match(LAYERED) ?? []).map((name) => `${path}: ${name}`));
    // The emoji under the pointer: it is in a popover of its own, over everything, with nothing painted after it.
    expect(found).toEqual(["components/ai/message-actions.tsx: hover:scale-[1.18]"]);
  });
  it("a later fade-* replaces an earlier one, and leaves the other variants", () => {
    expect(cn("fade-0 group-hover:fade-100", "fade-80")).toBe("group-hover:fade-100 fade-80");
  });
});
