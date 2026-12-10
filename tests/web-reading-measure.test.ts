import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/** Tomo's replies are set in a 16px serif in a 740px column: about 100 characters a line, unless prose is held narrower. */
const css = readFileSync(resolve(import.meta.dirname, "../web/src/styles.css"), "utf8");

it("a reply's prose keeps a comfortable measure; tables, code and pictures keep the column's width", () => {
  const rule = /\.reading > :is\(([^)]*)\) \{ max-width: (\d+)ch; \}/.exec(css);
  expect(rule, "a max-width on the reply's prose").not.toBeNull();
  const blocks = rule![1].split(",").map((s) => s.trim());
  for (const block of ["p", "ul", "ol", "blockquote", "h2", "h3"]) expect(blocks).toContain(block);
  for (const wide of ["pre", "table", "img", "div"]) expect(blocks).not.toContain(wide);
  const ch = Number(rule![2]);
  expect(ch).toBeGreaterThanOrEqual(60);
  expect(ch).toBeLessThanOrEqual(75);
});
