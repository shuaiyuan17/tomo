// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { WebShelfFolder, WebShelfItem } from "../src/web/protocol.js";
import { ApiError } from "../web/src/api.js";
import { DeleteDialog } from "../web/src/shelf/item-actions.js";
import type { ShelfDeleteTarget } from "../web/src/shelf/bulk.js";
import { i18n, registerNamespace } from "../web/src/i18n/index.js";
import { shelf as enShelf } from "../web/src/i18n/catalogs/en/shelf.js";
import { shelf as zhShelf } from "../web/src/i18n/catalogs/zh-Hans/shelf.js";
import { MotionGlobalConfig } from "motion/react";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
registerNamespace("shelf", enShelf, zhShelf);
MotionGlobalConfig.skipAnimations = true;

/** The Shelf's delete confirmation: what it says for one file, several, a folder, and a refusal. */

let root: Root;
let host: HTMLElement;
beforeEach(async () => {
  await i18n.changeLanguage("en");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

const item = (title: string): WebShelfItem => ({ name: `${title}.md`, kind: "markdown", title, size: 1, updatedAt: 1 } as WebShelfItem);
const folder = (name: string, items: WebShelfItem[], count = items.length): WebShelfFolder => ({ name, count, updatedAt: 1, items } as WebShelfFolder);
const dialog = () => document.querySelector<HTMLElement>("[data-shelf-delete-dialog]")!;
const words = () => ({
  title: dialog().querySelector("h2")!.textContent,
  names: dialog().querySelector("[data-shelf-delete-names]")?.textContent ?? null,
  body: dialog().querySelector("p:not([data-shelf-delete-names])")!.textContent,
  alert: dialog().querySelector("[role=alert]")?.textContent ?? null,
  action: dialog().querySelector("[data-shelf-delete-confirm]")!.textContent,
  disabled: (dialog().querySelector("[data-shelf-delete-confirm]") as HTMLButtonElement).disabled,
});

let deleting: { resolve: () => void; reject: (error: unknown) => void; progress: (done: number) => void } | null;
let closed: number, goneCalls: number;
const show = (target: ShelfDeleteTarget | null) => act(async () => root.render(createElement(DeleteDialog, {
  target, onClose: () => { closed++; }, onGone: () => { goneCalls++; },
  onDelete: (_target, progress) => new Promise<void>((resolve, reject) => { deleting = { resolve, reject, progress }; }),
})));
beforeEach(() => { deleting = null; closed = 0; goneCalls = 0; });
const confirm = () => act(async () => { dialog().querySelector<HTMLButtonElement>("[data-shelf-delete-confirm]")!.click(); });

describe("what the delete dialog says", () => {
  it("one file: by its title", async () => {
    await show({ items: [item("Plan")] });
    expect(words()).toEqual({ title: "Delete “Plan”?", names: null, body: "It goes to the shelf's trash and is kept there for 30 days.", alert: null, action: "Delete", disabled: false });
  });

  it("several: how many, and which (three by name, then how many in all)", async () => {
    await show({ items: [item("A"), item("B")] });
    expect(words()).toMatchObject({ title: "Delete 2 files?", names: "“A” and “B”", body: "They go to the shelf's trash and are kept there for 30 days." });
    await show({ items: ["A", "B", "C", "D", "E"].map(item) });
    expect(words()).toMatchObject({ title: "Delete 5 files?", names: "“A”, “B”, “C” and others (5 in all)" });
  });

  it("a folder: its name and its files; one holding more than the list shows cannot be deleted from here", async () => {
    const files = [item("A"), item("B")];
    await show({ items: files, folder: folder("Trip", files) });
    expect(words()).toEqual({ title: "Delete the folder “Trip”?", names: "“A” and “B”",
      body: "Its 2 files go to the shelf's trash for 30 days, then the empty folder goes. Undo brings them all back.", alert: null, action: "Delete", disabled: false });
    await show({ items: files, folder: folder("Big", files, 9) });
    expect(words()).toMatchObject({ title: "Delete the folder “Big”?", alert: "This folder holds more than the list shows; ask Tomo to delete it.", disabled: true });
  });

  it("deleting: one file says it works on it, several count as they go; done, it closes", async () => {
    await show({ items: [item("A")] });
    await confirm();
    expect(words()).toMatchObject({ action: "Deleting…", disabled: true });
    await act(async () => { deleting!.resolve(); });
    expect(closed).toBe(1);
    await show({ items: [item("A"), item("B")] });
    await confirm();
    await act(async () => { deleting!.progress(1); });
    expect(words().action).toBe("Deleting 1 of 2…");
    await act(async () => { deleting!.resolve(); });
  });

  it("refused: changed or gone says so, cannot be tried again and reads the list; anything else can be", async () => {
    const refused = async (error: unknown) => {
      await show(null); await show({ items: [item("A")] });
      await confirm();
      await act(async () => { deleting!.reject(error); });
      return [words().alert, words().disabled];
    };
    expect(await refused(new ApiError(409, "shelf_file_changed"))).toEqual([i18n.t("shelf:error.changed"), true]);
    expect(await refused(new ApiError(404, "shelf_file_not_found"))).toEqual([i18n.t("shelf:error.gone"), true]);
    expect(goneCalls).toBe(2);
    expect(await refused(new Error("down"))).toEqual([i18n.t("shelf:error.delete"), false]);
    expect(goneCalls).toBe(2);
  });
});
