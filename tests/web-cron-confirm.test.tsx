// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { WebCronJob } from "../src/web/protocol.js";
import { CronActions } from "../web/src/study-cron.js";
import type { Mutator } from "../web/src/study-ui.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLElement;
beforeEach(() => {
  host = document.createElement("div");
  host.id = "root";
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const job = { id: "j1", name: "Water", enabled: true, revision: "r1", schedule: { kind: "cron", expr: "0 9 * * *" }, scheduleLabel: "0 9 * * *",
  sessionKey: "dm:owner", message: "Drink" } as unknown as WebCronJob;
const mutator = { live: true, bootstrap: { csrfToken: "c", epoch: "e" }, refresh: async () => { throw new Error("unused"); } } as unknown as Mutator;
const dialog = () => document.querySelector<HTMLElement>("[role=alertdialog]");
const escape = () => act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true })); });

it("the Cron confirmation takes focus, holds it through the request, and hands it back", async () => {
  let fail: (error: Error) => void = () => {};
  vi.stubGlobal("fetch", () => new Promise((_resolve, reject) => { fail = reject; }));
  await act(async () => root.render(createElement(CronActions, { job, mutator, onDone: () => {} })));
  const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="Pause Water"]')!;
  trigger.focus();
  await act(async () => trigger.click());
  const [cancel, confirm] = dialog()!.querySelectorAll("button");
  expect(document.activeElement).toBe(cancel);
  expect(host.hasAttribute("inert")).toBe(true);

  await act(async () => confirm.click());
  expect(cancel.disabled).toBe(true);
  expect(document.activeElement).toBe(dialog());
  await escape();
  expect(host.hasAttribute("inert")).toBe(true);

  await act(async () => fail(new Error("offline")));
  expect(dialog()!.querySelector("[role=alert]")).not.toBeNull();
  expect(document.activeElement).toBe(cancel);

  await escape();
  expect(host.hasAttribute("inert")).toBe(false);
  expect(document.activeElement).toBe(trigger);
});

it("Delete is in the row's menu, asks first, and gives the focus back to the menu's button", async () => {
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  await act(async () => root.render(createElement(CronActions, { job, mutator, onDone: () => {}, onEdit: () => {} })));
  // On the row: the job's own control and the menu. Nothing that deletes.
  expect([...host.querySelectorAll("button")].map((b) => b.getAttribute("aria-label"))).toEqual(["Pause Water", "More for Water"]);
  const more = host.querySelector<HTMLButtonElement>('button[aria-label="More for Water"]')!;
  more.focus();
  await act(async () => { more.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
  const items = [...document.querySelectorAll<HTMLElement>("[role=menuitem]")];
  expect(items.map((item) => item.textContent)).toEqual(["Edit", "Delete"]);
  await act(async () => items[1].click());
  expect(dialog()!.textContent).toContain("Delete “Water”?");

  await escape();
  expect(dialog()).toBeNull();
  expect(document.activeElement).toBe(more);
});
