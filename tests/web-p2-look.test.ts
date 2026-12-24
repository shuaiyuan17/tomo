import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ReactionPills } from "../web/src/components/ai/message-actions.js";
import { CodeBlock } from "../web/src/code-block.js";
import { REACTIONS } from "../web/src/reactions.js";

/** The look the owner picked from before/after sheets: kept from drifting back. */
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

describe("edges: space, then one step of fill; a shadow only on what floats, a line only between rows", () => {
  const classes = (html: string, marker: string) => new RegExp(`<[a-z]+[^>]*${marker}[^>]*>`).exec(html)?.[0].match(/ class="([^"]*)"/)?.[1].split(/\s+/) ?? [];
  const framed = (list: string[]) => list.filter((name) => /^(?:border(?:-[trblxy])?|shadow(?:-.*)?|ring-1)$/.test(name));

  it("a table has hairlines between its rows and nothing else; inline code has only its fill", () => {
    const rule = (selector: string) => new RegExp(`^  ${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{ @apply ([^;]*);`, "m").exec(css)?.[1].split(/\s+/) ?? [];
    expect(rule(".markdown table")).toContain("overflow-x-auto");
    expect(framed(rule(".markdown table"))).toEqual([]);
    expect(rule(".markdown td, .markdown th")).toEqual(expect.arrayContaining(["border-0", "border-b"]));
    expect(rule(".markdown td, .markdown th")).not.toContain("border-r");
    expect(rule(".markdown tbody tr:last-child > td")).toEqual(["border-b-0"]);
    expect(rule(".markdown :not(pre) > code")).toContain("bg-foreground/[0.07]");
    expect(framed(rule(".markdown :not(pre) > code"))).toEqual([]);
  });

  it("a code block and a reaction are a fill: no border, no shadow, no strip over the code", () => {
    const code = renderToStaticMarkup(createElement(CodeBlock, { language: "ts", code: "let a;", children: "let a;" }));
    for (const slot of ["code-block", "code-block-header", "code-block-copy-button"]) {
      const list = classes(code, `data-slot="${slot}"`);
      expect(list.length, slot).toBeGreaterThan(0);
      expect(framed(list), slot).toEqual([]);
    }
    const pill = classes(renderToStaticMarkup(createElement(ReactionPills, { reactions: [{ from: "you", reaction: REACTIONS[0] }], agent: "Tomo" })), 'role="img"');
    expect(pill).toContain("rounded-full");
    expect(framed(pill)).toEqual([]);
  });

  it("code reads on its fill in both themes: every syntax colour at 4.5:1 or more", () => {
    const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
    const lum = (c: number[]) => { const [r, g, b] = c.map((v) => { const x = v / 255; return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
    const contrast = (a: number[], b: number[]) => { const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };
    const share = Number(/--block: color-mix\(in srgb, var\(--foreground\) ([\d.]+)%, var\(--background\)\)/.exec(css)![1]) / 100;
    for (const theme of [/^:root \{([\s\S]*?)^\}/m, /^\.dark \{([\s\S]*?)^\}/m]) {
      const block = theme.exec(css)![1];
      const value = (name: string) => rgb(new RegExp(`--${name}: (#[0-9a-f]{6})`).exec(block)![1]);
      const paper = value("background"), fill = value("foreground").map((v, i) => v * share + paper[i] * (1 - share));
      const tokens = [...block.matchAll(/--(tok-[a-z]+):/g)].map((m) => m[1]);
      expect(tokens.length).toBeGreaterThan(6);
      for (const name of [...tokens, "foreground", "muted-foreground"]) expect(contrast(value(name), fill), name).toBeGreaterThanOrEqual(4.5);
    }
  });
});
