import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { cn, TEXT_SIZES } from "../web/src/lib/utils.js";

/** The type scale, the tints and the durations are named once, in styles.css; a page takes a name, never a number of its own. */
const web = resolve(import.meta.dirname, "../web/src");
const css = readFileSync(join(web, "styles.css"), "utf8");
const sources = readdirSync(web, { recursive: true, encoding: "utf8" }).filter((path) => /\.(tsx?|css)$/.test(path))
  .map((path) => ({ path, text: readFileSync(join(web, path), "utf8") }));
const uses = (pattern: RegExp) => sources.flatMap(({ path, text }) => (text.match(pattern) ?? []).map((name) => `${path}: ${name}`));

describe("type", () => {
  const scale = [...css.matchAll(/^ {2}--text-([a-z]+): [\d.]+rem;/gm)].map(([, name]) => name);

  it("every size has its line height and tracking, and tailwind-merge knows it by name", () => {
    expect(scale).toEqual([...TEXT_SIZES]);
    for (const name of scale) for (const part of ["line-height", "letter-spacing"]) expect(css, name).toContain(`--text-${name}--${part}:`);
  });

  it("no page sets a size of its own (the wordmark and the emoji to pick from are drawings, not type)", () => {
    expect(uses(/text-\[[\d.]+(?:px|rem)\]/g).sort()).toEqual([
      "app-header.tsx: text-[21px]", "components/ai/message-actions.tsx: text-[19px]", "message-menu.tsx: text-[23px]",
    ]);
  });

  it("nor one of Tailwind's, which are off and would set nothing", () => {
    expect(css).toContain("--text-*: initial;");
    expect(uses(/(?<![\w-])text-(?:xs|sm|base|lg|xl|\dxl)(?![\w-])/g)).toEqual(["styles.css: text-sm"]); // named in the scale's comment
  });

  it("a size and a colour stand side by side, and a later size replaces an earlier one", () => {
    expect(cn("text-ui text-muted-foreground")).toBe("text-ui text-muted-foreground");
    expect(cn("text-body text-foreground", "text-meta")).toBe("text-foreground text-meta");
  });
});

describe("tints", () => {
  it("hover, selected, pressed and fills are named: no share of the ink written out", () => {
    expect(uses(/bg-foreground\/\[[\d.]+\]/g)).toEqual([]);
  });
  it("each name has its share, and a hover also tells the shimmer's veil its ground", () => {
    for (const name of ["well", "hover", "fill", "selected", "pressed", "track"]) {
      expect(css).toMatch(new RegExp(`--tint-${name}: \\d+%;`));
      expect(css).toContain(`@utility bg-${name} { background-color: color-mix(in oklab, var(--foreground) var(--tint-${name}), transparent);`);
    }
    expect(css).toMatch(/@utility bg-hover \{[^}]*--hovered: color-mix\(in srgb, var\(--foreground\) var\(--tint-hover\), var\(--surface\)\);/);
  });
  it("what is picked in a list is `selected`, never a meter's track, which is half as strong again", () => {
    const pills = uses(/<SelectionPill[^>]*className="[^"]*"/g);
    expect(pills.length).toBeGreaterThan(3);
    expect(pills.filter((pill) => /bg-(?:track|pressed|well|hover)/.test(pill))).toEqual([]);
  });
  it("a later tint replaces an earlier one", () => {
    expect(cn("bg-fill hover:bg-pressed", "bg-selected")).toBe("hover:bg-pressed bg-selected");
  });
});

describe("durations", () => {
  it("a transition takes a --motion-* token, in a class and in a style set by script", () => {
    expect(uses(/(?<![\w-])duration-(?:\d+|\[[^\]]+\])/g)).toEqual([]);
    expect(uses(/(?:transform|translate|opacity|scale) \d+ms/g)).toEqual([]);
  });
});
