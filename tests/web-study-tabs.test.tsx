import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { STUDY_GROUPS, STUDY_PAGES } from "../web/src/study-data.js";
import { Study } from "../web/src/study.js";

// The Study's pages are a list beside the page while there is room for it, and the menu behind the
// page's name below that: one of the two is always there, never both.
describe("the Study's page index", () => {
  const html = renderToStaticMarkup(<Study page="todos" onPage={() => {}} reload={0} mutator={{ refresh: async () => { throw new Error("unused"); }, live: true }} />);

  it("is a vertical list of every page, in its groups, the current one selected", () => {
    const list = /<div[^>]*role="tablist"[^>]*>/.exec(html)?.[0] ?? "";
    expect(list).toContain('aria-label="Study sections"');
    expect(list).toContain('aria-orientation="vertical"');
    expect(list).toContain('data-variant="index"');
    const tabs = [...html.matchAll(/<button[^>]*role="tab"[^>]*>/g)].map((m) => m[0]);
    expect(tabs).toHaveLength(STUDY_PAGES.length);
    expect(tabs.filter((tab) => tab.includes('aria-selected="true"'))).toHaveLength(1);
    expect(tabs[0]).toContain('aria-selected="true"');
    expect(STUDY_GROUPS.flatMap((group) => group.pages)).toEqual(STUDY_PAGES);
  });

  it("gives way to the title's menu where the page needs the width", () => {
    const list = /<div[^>]*role="tablist"[^>]*>/.exec(html)?.[0] ?? "";
    const classes = (tag: string) => /class="([^"]*)"/.exec(tag)?.[1].split(/\s+/) ?? [];
    expect(classes(list)).toContain("max-overlay:hidden");
    const menu = /<button[^>]*data-study-pages[^>]*>/.exec(html)?.[0] ?? "";
    expect(menu).toContain('aria-label="Todos: choose a page"');
    expect(classes(menu)).toContain("min-overlay:hidden");
    // The page's name is a heading either way: read out where the menu shows it.
    expect(/<h1[^>]*>Todos<\/h1>/.test(html)).toBe(true);
  });
});
