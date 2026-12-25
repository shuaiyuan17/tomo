// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import type { WebTodos } from "../src/web/protocol.js";
import { Section } from "../web/src/cost-charts.js";
import { Todos } from "../web/src/study-todos.js";

// The Study's pages take their card style from study-ui.tsx: a change there reaches every page.
vi.mock("../web/src/study-ui.js", async (original) => ({
  ...await original<typeof import("../web/src/study-ui.js")>(),
  card: "shared-card",
  meta: "shared-meta",
}));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLElement;
beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

it("the cost page's sections stand on the paper, under a heading with what is said of it beside: no card", () => {
  const html = renderToStaticMarkup(createElement(Section, { title: "Title", aside: "aside", children: "body" }));
  expect(html).not.toContain("shared-card");
  expect(html).toMatch(/<section aria-label="Title"[^>]*><div[^>]*><h2[^>]*>Title<\/h2><span[^>]*>aside<\/span><\/div>body<\/section>/);
});

it("the Todos page uses the shared card style, and says so when nothing is open", async () => {
  const todos: WebTodos = { items: [], openTotal: 0, recent: [], moreResolved: false, limits: { maxOpen: 20, maxSnoozes: 3 } };
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(todos), { headers: { "content-type": "application/json" } })));
  await act(async () => { root.render(createElement(Todos, { reload: 0, mutator: { refresh: () => Promise.reject(new Error("unused")), live: true } })); });
  await vi.waitFor(() => expect(host.textContent).toContain("No open todos."));
  expect(host.querySelector("section")?.className).toContain("shared-card");
});
