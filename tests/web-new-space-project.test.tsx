// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { WebBootstrap } from "../web/src/api.js";

/** What the form asked the server to make. */
const made: unknown[] = [];
const { SpacesSection } = await import("../web/src/spaces.js");
const { createWebStore } = await import("../web/src/use-web.js");
const { TooltipProvider } = await import("../web/src/components/ui/tooltip.js");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLElement;
beforeEach(async () => {
  made.length = 0;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    if (init.method === "POST") made.push([String(url).replace(/^.*\/api\/v1/, ""), JSON.parse(String(init.body))]);
    return new Response(JSON.stringify({ id: "space-9" }), { status: 200, headers: { "content-type": "application/json" } });
  });
  const store = createWebStore();
  const bootstrap = { csrfToken: "t", epoch: "e", ownerId: "owner" } as unknown as WebBootstrap;
  store.setState((old) => ({ ...old, connection: "live", bootstrap }));
  store.refreshBootstrap = async () => bootstrap;
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => { root.render(createElement(TooltipProvider, null, createElement(SpacesSection, { store, sessions: [], current: undefined, pill: "p", onOpen: () => undefined }))); });
});
afterEach(() => { act(() => root.unmount()); host.remove(); document.body.innerHTML = ""; vi.unstubAllGlobals(); });

const click = (el: Element) => act(async () => { el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })); });
const open = () => click(host.querySelector("button[aria-label='New space']")!);
const name = (text: string) => act(async () => {
  const field = document.querySelector<HTMLInputElement>("#space-title")!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, text);
  field.dispatchEvent(new Event("input", { bubbles: true }));
});
const submit = () => act(async () => { document.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
const projectSwitch = () => document.querySelector<HTMLElement>("[role=switch]")!;
const note = () => document.querySelector("form")!.textContent ?? "";

describe("making a space", () => {
  it("makes a plain space unless the owner turns the project switch on", async () => {
    await open();
    expect(projectSwitch().getAttribute("aria-checked")).toBe("false");
    expect(note()).toContain("A conversation of its own");
    await name("Rewrite");
    await submit();
    expect(made).toEqual([["/spaces", { title: "Rewrite" }]]);
  });

  it("asks for a project with the switch on, saying first what one can do and that it cannot be changed", async () => {
    await open();
    await click(projectSwitch());
    expect(projectSwitch().getAttribute("aria-checked")).toBe("true");
    expect(note()).toContain("run commands");
    expect(note()).toContain("cannot be changed later");
    await name("Launch");
    await submit();
    expect(made).toEqual([["/spaces", { title: "Launch", coordinator: true }]]);
    // The next one starts plain again.
    await open();
    expect(projectSwitch().getAttribute("aria-checked")).toBe("false");
  });
});
