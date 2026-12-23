// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { WebBootstrap, WebShelfFolder, WebShelfItem } from "../src/web/protocol.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** What deleting from the Shelf sends, and what it says after: one file, several, a whole folder. */

type Reply = { trashed: { id: string } } | { removed: true } | Error;
const sent: Array<[string, string, Record<string, unknown>]> = [];
let replies: Reply[] = [];
vi.mock("../web/src/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../web/src/api.js")>()),
  mutate: (path: string, method: string, body: Record<string, unknown>) => {
    sent.push([path, method, body]);
    const reply = replies.shift();
    return reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply);
  },
}));
const { ApiError } = await import("../web/src/api.js");
const { useShelfDelete } = await import("../web/src/shelf/bulk.js");
const { i18n, registerNamespace } = await import("../web/src/i18n/index.js");
const { shelf: enShelf } = await import("../web/src/i18n/catalogs/en/shelf.js");
const { shelf: zhShelf } = await import("../web/src/i18n/catalogs/zh-Hans/shelf.js");
registerNamespace("shelf", enShelf, zhShelf);

const item = (name: string, folder?: string): WebShelfItem => ({ name, kind: "markdown", title: name.toUpperCase(), size: 1, updatedAt: 5, ...folder ? { folder } : {} } as WebShelfItem);
const folderOf = (name: string, items: WebShelfItem[]): WebShelfFolder => ({ name, count: items.length, updatedAt: 5, items } as WebShelfFolder);
const mutator = { bootstrap: { epoch: "e" } as WebBootstrap, refresh: () => Promise.resolve({} as WebBootstrap) };

let host: HTMLDivElement;
let root: Root;
let said: Array<[string, boolean]>;
let kept: Array<{ id: string; text: string; undo: boolean }>;
let gone: Array<[string[], string | undefined]>;
let restored: unknown[];
let quarantined: unknown[];
let refreshed: number;
let undos: Array<() => void>;
let run: ReturnType<typeof useShelfDelete>;

function Harness() {
  run = useShelfDelete({
    mutator, refresh: () => { refreshed++; },
    notify: (text, undo) => { said.push([text, !!undo]); if (undo) undos.push(undo); },
    restore: (entry) => { restored.push(["one", entry]); return Promise.resolve(); },
    restoreMany: (entries, folder) => { restored.push(["many", entries.map((e) => e.path), folder]); return Promise.resolve(); },
    quarantined: (...args) => { quarantined.push(args); },
    keep: (notice) => { kept.push({ id: notice.id.replace(/^delete:\d+$/, "delete:<time>"), text: notice.text, undo: !!notice.undo }); },
    gone: (items, folder) => { gone.push([items.map((i) => i.name), folder]); },
  });
  return null;
}

beforeEach(async () => {
  await i18n.changeLanguage("en");
  sent.length = 0; replies = []; said = []; kept = []; gone = []; restored = []; quarantined = []; refreshed = 0; undos = [];
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root.render(<Harness />); });
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

const deleting = async (target: Parameters<typeof run>[0]) => {
  const progress: number[] = [];
  await act(async () => { await run(target, (done) => progress.push(done)); });
  return progress;
};

describe("deleting one file", () => {
  it("goes to the trash with its time, says so with Undo for it, and reads the list again", async () => {
    replies = [{ trashed: { id: "t1" } }];
    await deleting({ items: [item("a.md", "Trip")] });
    expect(sent).toEqual([["/shelf/file", "DELETE", { name: "Trip/a.md", updatedAt: 5, confirm: true }]]);
    expect([gone, said, refreshed]).toEqual([[[["a.md"], undefined]], [["Deleted “A.MD”", true]], 1]);
    undos[0]!();
    expect(restored).toEqual([["one", { id: "t1", title: "A.MD", path: "Trip/a.md" }]]);
  });

  it("set aside by the server: its notice only; refused: thrown for the dialog", async () => {
    replies = [new ApiError(409, "shelf_file_quarantined", { trashId: "q1", trashPath: "shelf/.trash/q1", reason: "unverified" })];
    await deleting({ items: [item("a.md")] });
    expect([quarantined, gone, said, refreshed]).toEqual([[["q1", "shelf/.trash/q1", true]], [], [], 1]);
    replies = [new ApiError(409, "shelf_file_changed")];
    await expect(act(() => run({ items: [item("a.md")] }, () => {}))).rejects.toMatchObject({ code: "shelf_file_changed" });
  });
});

describe("deleting several files", () => {
  it("each in turn, counting as it goes; one notice with Undo for those that went, one kept naming those that did not", async () => {
    replies = [{ trashed: { id: "t1" } }, new ApiError(404, "shelf_file_not_found"), new ApiError(409, "shelf_file_quarantined", { trashId: "q" }), { trashed: { id: "t4" } }];
    const progress = await deleting({ items: [item("a.md"), item("b.md"), item("c.md"), item("d.md")] });
    expect(progress).toEqual([1, 2, 3, 4]);
    expect(quarantined).toEqual([["q", "shelf/.trash", false]]);
    expect(gone).toEqual([[["a.md", "d.md"], undefined]]);
    expect(said).toEqual([["Deleted 2 files", true]]);
    expect(kept).toEqual([{ id: "delete:<time>", text: "Couldn't delete “B.MD”: changed, gone, or refused. Look again and try once more.", undo: false }]);
    undos[0]!();
    expect(restored).toEqual([["many", ["a.md", "d.md"], undefined]]);
    expect(refreshed).toBe(1);
  });

  it("none went: nothing said but the files kept", async () => {
    replies = [new Error("offline"), new Error("offline")];
    await deleting({ items: [item("a.md"), item("b.md")] });
    expect([gone, said]).toEqual([[], []]);
    expect(kept.map((k) => k.text)).toEqual(["Couldn't delete “A.MD”, “B.MD”: changed, gone, or refused. Look again and try once more."]);
  });
});

describe("deleting a folder", () => {
  const files = [item("a.md", "Trip"), item("b.md", "Trip")];

  it("its files, then the empty folder; one notice whose Undo makes the folder again with its files", async () => {
    replies = [{ trashed: { id: "t1" } }, { trashed: { id: "t2" } }, { removed: true }];
    await deleting({ items: files, folder: folderOf("Trip", files) });
    expect(sent.map(([path, method, body]) => [path, method, body.name])).toEqual([["/shelf/file", "DELETE", "Trip/a.md"], ["/shelf/file", "DELETE", "Trip/b.md"], ["/shelf/folder", "DELETE", "Trip"]]);
    expect(gone).toEqual([[["a.md", "b.md"], undefined], [[], "Trip"]]);
    expect(said).toEqual([["Deleted the folder “Trip”", true]]);
    undos[0]!();
    expect(restored).toEqual([["many", ["Trip/a.md", "Trip/b.md"], "Trip"]]);
  });

  it("a file that did not go, or one set aside, keeps the folder without asking", async () => {
    replies = [{ trashed: { id: "t1" } }, new ApiError(409, "shelf_file_quarantined", {})];
    await deleting({ items: files, folder: folderOf("Trip", files) });
    expect(sent.map(([path]) => path)).toEqual(["/shelf/file", "/shelf/file"]);
    expect(said).toEqual([["Deleted 1 file", true]]);
  });

  it("a folder that could not be removed says why, as the error says it, with Undo for what went", async () => {
    const why = async (error: Error, went = true) => {
      replies = went ? [{ trashed: { id: "t1" } }, { trashed: { id: "t2" } }, error] : [error];
      kept = []; said = [];
      const items = went ? files : [];
      await deleting({ items, folder: folderOf("Trip", items) });
      return [...kept.map((k) => [k.id, k.text, k.undo]), ...said];
    };
    expect(await why(new Error("down"))).toEqual([["folder:Trip", "The folder “Trip” wasn't removed: not connected. Its 2 files are in the shelf's trash; Undo puts them back.", true], ["Deleted 2 files", true]]);
    expect((await why(new ApiError(0, "unavailable")))[0]![1]).toContain("not connected.");
    expect((await why(new ApiError(409, "shelf_folder_not_empty")))[0]![1]).toContain("it still holds something the list doesn't show. Ask Tomo.");
    expect((await why(new ApiError(401, "x")))[0]![1]).toContain("not allowed from this browser.");
    expect((await why(new ApiError(403, "x")))[0]![1]).toContain("not allowed from this browser.");
    expect((await why(new ApiError(404, "shelf_folder_not_found")))[0]![1]).toContain(i18n.t("shelf:error.folderWhy.gone"));
    expect((await why(new ApiError(500, "shelf_folder_delete_failed")))[0]![1]).toContain(i18n.t("shelf:error.folderWhy.server"));
    expect(await why(new ApiError(409, "shelf_folder_not_empty"), false)).toEqual([["folder:Trip", "The folder “Trip” wasn't removed: it still holds something the list doesn't show. Ask Tomo.", false]]);
  });
});
