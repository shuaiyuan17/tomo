import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

/** The look the owner picked from before/after sheets (P2 polish): kept from drifting back. */
const web = resolve(import.meta.dirname, "../web/src");
const css = readFileSync(resolve(web, "styles.css"), "utf8");
const source = (file: string) => readFileSync(resolve(web, file), "utf8");
const allTsx = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
  entry.isDirectory() ? allTsx(resolve(dir, entry.name)) : entry.name.endsWith(".tsx") ? [resolve(dir, entry.name)] : []);

describe("dark surfaces", () => {
  it("hairlines recede, fields and floating layers sit a step above the page (both dark blocks: class and system)", () => {
    for (const [name, value] of [["--border", "#342f2a"], ["--input", "#494138"], ["--popover", "#2e2924"]]) {
      expect(css.split(`${name}: ${value};`).length - 1, name).toBe(2);
    }
    expect(css).not.toMatch(/--(?:border|input): #4e463c/);
  });

  it("scrollbars keep their own, brighter colour in the dark: thin thumbs stay findable now that hairlines recede", () => {
    expect(css.split("--scrollbar: #4e463c;").length - 1).toBe(2);
    const sources = [css, ...allTsx(web).map((file) => readFileSync(file, "utf8")), source("rail-scroll.ts")];
    expect(sources.filter((text) => /scrollbar-color:\s?var\(--border\)/.test(text))).toEqual([]);
  });

  it("menus and popovers cast a warm shadow on paper and lift with a top highlight in the dark", () => {
    expect(css).toMatch(/\[data-slot="popover-content"\], \[data-slot="dropdown-menu-content"\][^{]*{\s*box-shadow: 0 10px 28px -8px rgb\(74 52 28/);
    expect(css).toMatch(/\.dark :is\(\[data-slot="popover-content"\][^{]*{\s*box-shadow: inset 0 1px 0 rgb\(255 248 235/);
  });

  it("fields are not tinted in the dark (the input colour is the border's), and destructive buttons and badges keep the full colour with dark text", () => {
    for (const file of ["components/ui/input.tsx", "components/ui/textarea.tsx"]) expect(source(file)).not.toContain("dark:bg-input/30");
    for (const file of ["components/ui/button.tsx", "components/ui/badge.tsx"]) {
      const destructive = /destructive:\s*"([^"]+)"/.exec(source(file))![1];
      expect(destructive).toContain("dark:text-primary-foreground");
      expect(destructive).not.toContain("dark:bg-destructive/60");
    }
  });
});

describe("small type", () => {
  it("labels in the conversation, the Study and the panels are set at 10.5px or more (chart ticks, key caps and the header's count dot keep their size)", () => {
    const kept = ["app-header.tsx", "cost-charts.tsx"].map((file) => resolve(web, file));
    const tiny = allTsx(web).filter((file) => !kept.includes(file) && /text-\[(?:9|9\.5|10)px\]/.test(readFileSync(file, "utf8")));
    expect(tiny).toEqual([]);
  });
});

describe("markdown", () => {
  it("a table sits in a rounded frame with lines inside only; inline code has a faint ring", () => {
    expect(css).toMatch(/\.markdown table \{ @apply [^;]*rounded-xl border border-separate border-spacing-0/);
    expect(css).toMatch(/\.markdown td, \.markdown th \{ @apply border-0 border-r border-b/);
    expect(css).toMatch(/\.markdown tr > :last-child \{ @apply border-r-0; \}/);
    expect(css).toMatch(/\.markdown tbody tr:last-child > td \{ @apply border-b-0; \}/);
    expect(css).toMatch(/\.markdown :not\(pre\) > code \{ @apply [^;]*ring-1 ring-foreground\/\[0\.06\] ring-inset/);
  });
});
