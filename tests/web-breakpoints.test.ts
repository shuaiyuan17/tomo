import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "tailwindcss";
import { BREAKPOINTS, OVERLAY_QUERY, PHONE_QUERY } from "../web/src/layers.js";

// The page's widths live twice: as Tailwind breakpoints in styles.css (`max-phone:`,
// `max-overlay:`, `min-overlay:`) and as BREAKPOINTS in layers.ts, whose media queries go to matchMedia. They must
// switch at the same pixel: Tailwind's `max-[1024px]` is `width < 1024px` while a script's
// `(max-width: 1024px)` includes 1024, so a mismatch puts each side in the other layout at exactly
// 1024 (or 600) wide.
const styles = readFileSync(new URL("../web/src/styles.css", import.meta.url), "utf8");
const breakpoint = (name: string) => styles.match(new RegExp(`--breakpoint-${name}:\\s*(\\d+)px;`))?.[1];

/** What the stylesheet emits for a class, through Tailwind itself. */
async function mediaOf(className: string): Promise<string> {
  const theme = styles.match(/--breakpoint-[\w-]+:[^;]+;/g)!.join(" ");
  const css = (await compile(`@theme { ${theme} } @tailwind utilities;`, {})).build([className]);
  return css.match(/@media ([^{]+)\{/)![1].trim();
}

/** Width-only media queries, both spellings Tailwind and layers.ts use. */
function matches(query: string, width: number): boolean {
  let m = query.match(/^\(width < (\d+)px\)$/); if (m) return width < +m[1];
  m = query.match(/^\(width >= (\d+)px\)$/); if (m) return width >= +m[1];
  m = query.match(/^not all and \(min-width: (\d+)px\)$/); if (m) return !(width >= +m[1]);
  throw new Error(`unrecognised query: ${query}`);
}

describe("the shell's breakpoints", () => {
  it("are the same named widths in the stylesheet and in the script, none on one side only", () => {
    const inCss = Object.fromEntries([...styles.matchAll(/--breakpoint-([\w-]+):\s*(\d+)px;/g)].map(([, name, px]) => [name, Number(px)]));
    expect(inCss).toEqual(BREAKPOINTS);
    expect([breakpoint("phone"), breakpoint("overlay")]).toEqual(["600", "1024"]);
  });

  it.each([
    ["phone", "max-phone:hidden", PHONE_QUERY, 600],
    ["overlay", "max-overlay:hidden", OVERLAY_QUERY, 1024],
  ])("%s: the script and the stylesheet agree on each side of the edge", async (_name, className, query, edge) => {
    const css = await mediaOf(className);
    for (const width of [edge - 1, edge, edge + 1, 390, 820, 1440]) expect([width, matches(query, width)]).toEqual([width, matches(css, width)]);
    expect(matches(query, edge - 1)).toBe(true);
    expect(matches(query, edge)).toBe(false);
  });

  it("`min-overlay:` is exactly the widths `max-overlay:` is not", async () => {
    const css = await mediaOf("min-overlay:hidden");
    for (const width of [1023, 1024, 1025]) expect(matches(css, width)).toBe(!matches(OVERLAY_QUERY, width));
  });

  it("no page spells a window width as an arbitrary value, which would drift from layers.ts again", () => {
    const dir = fileURLToPath(new URL("../web/src/", import.meta.url));
    const files = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => /\.(tsx?|css)$/.test(f));
    const offenders = files.filter((f) => /(?<!@)\b(max|min)-\[\d+px\]:|@media[^{]*\(width[^{]*\d(?:px|rem)/.test(readFileSync(join(dir, f), "utf8")));
    expect(offenders).toEqual([]);
  });
});
