// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { WebSetting, WebSettings } from "../src/web/protocol.js";
import { SettingsCard } from "../web/src/study-settings.js";
import type { Mutator } from "../web/src/study-ui.js";

/** The Settings card (web/src/study-settings.tsx): a change shows at once and goes back when the save is refused. */
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLElement;
let answer: (body: unknown) => void;
const sent: unknown[] = [];
const notify: WebSetting = { key: "notifyOwnerOnSuppressedErrors", value: true, running: true, apply: "live", pending: false };
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  sent.length = 0;
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    if (!init?.method || init.method === "GET") return Promise.resolve(new Response(JSON.stringify({ ok: true, settings: [notify] } satisfies WebSettings), { headers: { "content-type": "application/json" } }));
    sent.push(JSON.parse(String(init.body)));
    return new Promise((resolve) => { answer = (body) => resolve(new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } })); });
  });
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const mutator = { live: true, bootstrap: { csrfToken: "c", epoch: "e" }, refresh: async () => { throw new Error("unused"); } } as unknown as Mutator;
const toggle = () => host.querySelector<HTMLButtonElement>("[role=switch]")!;

it("a live switch turns at once, and turns back with the reason when the save fails", async () => {
  await act(async () => root.render(createElement(SettingsCard, { reload: 0, mutator })));
  await vi.waitFor(() => expect(toggle()).not.toBeNull());
  expect(toggle().getAttribute("aria-checked")).toBe("true");
  await act(async () => toggle().click());
  expect(toggle().getAttribute("aria-checked")).toBe("false");
  expect(toggle().disabled).toBe(true);
  expect(sent).toEqual([{ value: false, from: true, confirm: true }]);
  await act(async () => answer({ ok: false, error: "persist_failed" }));
  expect(toggle().getAttribute("aria-checked")).toBe("true");
  expect(host.querySelector("[role=alert]")!.textContent).toBe("Could not write config.json. Nothing changed.");
});

it("keeps the new value when the save is written", async () => {
  await act(async () => root.render(createElement(SettingsCard, { reload: 0, mutator })));
  await vi.waitFor(() => expect(toggle()).not.toBeNull());
  await act(async () => toggle().click());
  await act(async () => answer({ ok: true, setting: { ...notify, value: false, running: false } }));
  expect(toggle().getAttribute("aria-checked")).toBe("false");
  expect(host.querySelector("[role=alert]")).toBeNull();
});
