// @vitest-environment happy-dom
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import type { WebTodos } from "../src/web/protocol.js";
import { Section } from "../web/src/cost-charts.js";
import { Todos } from "../web/src/study-todos.js";
import { avatarMark } from "../web/src/study-ui.js";

// The Study's pages take their gutter and caption styles from study-ui.tsx: a change there reaches every page.
vi.mock("../web/src/study-ui.js", async (original) => ({
  ...await original<typeof import("../web/src/study-ui.js")>(),
  gutter: "shared-gutter",
  meta: "shared-meta",
}));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLElement;
beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

it("the cost page's sections stand on the paper, under a heading with what is said of it beside", () => {
  const html = renderToStaticMarkup(createElement(Section, { title: "Title", aside: "aside", children: "body" }));
  expect(html).toMatch(/<section aria-label="Title"[^>]*><div[^>]*><h2[^>]*>Title<\/h2><span[^>]*>aside<\/span><\/div>body<\/section>/);
});

it("the Todos page takes its gutter from the kit, and says so when nothing is open", async () => {
  const todos: WebTodos = { items: [], openTotal: 0, recent: [], moreResolved: false, limits: { maxOpen: 20, maxSnoozes: 3 } };
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(todos), { headers: { "content-type": "application/json" } })));
  await act(async () => { root.render(createElement(Todos, { reload: 0, mutator: { refresh: () => Promise.reject(new Error("unused")), live: true } })); });
  await vi.waitFor(() => expect(host.textContent).toContain("No open todos."));
  expect(host.querySelector("section")?.className).toContain("shared-gutter");
});

it("an avatar's mark tells people on one letter apart, and leads with a name's own emoji", () => {
  // A person: first and last word. A title of more words: its first two.
  expect(["Haoqiang Lyu", "Hang Zhou", "mary jane smith", "Weekend climbing crew — Yosemite trip"].map(avatarMark)).toEqual(["HL", "HZ", "MS", "WC"]);
  expect(["Mika", "强哥", "王 小明", "Book 俱乐部", "", "  "].map(avatarMark)).toEqual(["M", "强", "王", "B", "", ""]);
  expect(["🪅 Fiesta", "👨‍👩‍👧 Family", "🇯🇵 trip", "Family 👪"].map(avatarMark)).toEqual(["🪅", "👨‍👩‍👧", "🇯🇵", "F"]);
});

it("no Study page draws a card: nothing there has the card's edge and shadow", () => {
  const web = resolve(import.meta.dirname, "../web/src");
  const pages = readdirSync(web, { recursive: true, encoding: "utf8" })
    .filter((path) => /^(study|cost|context|cron|language-setting|voice-setting|groups\/)/.test(path) && path.endsWith(".tsx"));
  expect(pages.length).toBeGreaterThan(15);
  expect(pages.filter((path) => readFileSync(join(web, path), "utf8").includes("shadow-(--shadow-card)"))).toEqual([]);
});
