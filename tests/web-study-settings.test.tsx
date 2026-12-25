// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { WebSetting, WebSettings } from "../src/web/protocol.js";
import { StudySettings } from "../web/src/study-settings.js";
import type { Mutator } from "../web/src/study-ui.js";

/** The Config page's Settings (web/src/study-settings.tsx): a change shows at once and goes back when the save is refused. */
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLElement;
let answer: (body: unknown) => void;
const sent: unknown[] = [];
const notify: WebSetting = { key: "notifyOwnerOnSuppressedErrors", value: true, running: true, apply: "live", pending: false };
const thinking: WebSetting = { key: "showThinking", value: true, running: false, apply: "restart", pending: true };
/** The daemon is restarting: reads fail. */
let away = false;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  sent.length = 0;
  away = false;
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    if (!init?.method || init.method === "GET") {
      if (away) return Promise.reject(new TypeError("Failed to fetch"));
      return Promise.resolve(new Response(JSON.stringify({ ok: true, settings: [notify, thinking] } satisfies WebSettings), { headers: { "content-type": "application/json" } }));
    }
    if (url.endsWith("/restart")) return Promise.resolve(new Response(JSON.stringify({ outcome: "restarting" }), { headers: { "content-type": "application/json" } }));
    sent.push(JSON.parse(String(init.body)));
    return new Promise((resolve) => { answer = (body) => resolve(new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } })); });
  });
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const mutator = { live: true, bootstrap: { csrfToken: "c", epoch: "e" }, refresh: async () => { throw new Error("unused"); } } as unknown as Mutator;
const toggle = () => host.querySelector<HTMLButtonElement>("[data-setting=notifyOwnerOnSuppressedErrors] [role=switch]")!;

it("a live switch turns at once, and turns back with the reason when the save fails", async () => {
  await act(async () => root.render(createElement(StudySettings, { reload: 0, mutator })));
  await vi.waitFor(() => expect(toggle()).not.toBeNull());
  expect(toggle().getAttribute("aria-checked")).toBe("true");
  await act(async () => toggle().click());
  expect(toggle().getAttribute("aria-checked")).toBe("false");
  expect(toggle().disabled).toBe(true);
  expect(sent).toEqual([{ value: false, from: true, confirm: true }]);
  await act(async () => answer({ ok: false, error: "persist_failed" }));
  expect(toggle().getAttribute("aria-checked")).toBe("true");
  expect(host.querySelector("[data-setting=notifyOwnerOnSuppressedErrors] [role=alert]")!.textContent).toBe("Could not write config.json. Nothing changed.");
});

it("keeps the new value when the save is written", async () => {
  await act(async () => root.render(createElement(StudySettings, { reload: 0, mutator })));
  await vi.waitFor(() => expect(toggle()).not.toBeNull());
  await act(async () => toggle().click());
  await act(async () => answer({ ok: true, setting: { ...notify, value: false, running: false } }));
  expect(toggle().getAttribute("aria-checked")).toBe("false");
  expect(host.querySelector("[data-setting=notifyOwnerOnSuppressedErrors] [role=alert]")).toBeNull();
});

it("keeps the settings and says Tomo is restarting while the daemon is away, rather than going blank", async () => {
  await act(async () => root.render(createElement(StudySettings, { reload: 0, mutator })));
  await vi.waitFor(() => expect(host.textContent).toContain("Some settings take effect after a restart."));
  await act(async () => [...host.querySelectorAll("button")].find((b) => b.textContent === "Restart Tomo")!.click());
  await act(async () => [...document.querySelectorAll<HTMLButtonElement>("[role=alertdialog] button")].find((b) => b.textContent === "Restart Tomo")!.click());
  away = true;
  // The page reads again (as the restart poll does) and meets the daemon away.
  await act(async () => root.render(createElement(StudySettings, { reload: 1, mutator })));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  expect(host.querySelector("[data-setting=showThinking]")).not.toBeNull();
  expect(host.textContent).toContain("Restarting Tomo.");
});
