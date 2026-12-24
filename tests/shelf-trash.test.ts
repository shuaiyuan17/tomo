import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readShelf } from "../src/shelf/files.js";
import { purgeShelfTrash, restoreShelfFile, SHELF_TRASH_DAYS, trashShelfFile } from "../src/shelf/trash.js";
import { WebData } from "../src/web/data.js";
import { WebChannel } from "../src/channels/web.js";
import { channelRpc, startWebService, type WebService } from "./helpers/web-http.js";

let root: string;
let workspace: string;
let shelf: string;
/** Outside the shelf: what no delete may ever touch. */
let outside: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tomo-shelf-trash-"));
  workspace = join(root, "workspace");
  shelf = join(workspace, "shelf");
  outside = join(root, "outside");
  mkdirSync(shelf, { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(outside, "secret.md"), "SECRET");
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const AT = 1_700_000_000_000;
/** Writes a shelf file with a known mtime; returns its `updatedAt` as a listing gives it. */
function put(path: string, body = "x", at = AT): number {
  const full = join(shelf, path);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, body);
  utimesSync(full, at / 1000, at / 1000);
  return Math.round(statSync(full).mtimeMs);
}
const outsideIntact = () => { expect(readFileSync(join(outside, "secret.md"), "utf8")).toBe("SECRET"); };
const trashEntries = () => existsSync(join(shelf, ".trash")) ? readdirSync(join(shelf, ".trash")) : [];

describe("deleting a shelf file: the failures before and at the move", () => {
  it("no shelf: not found", () => {
    expect(trashShelfFile(join(root, "no-workspace"), "a.md", put("a.md"))).toEqual({ refused: "not_found" });
  });

  // Read-only folders stop everyone but root.
  it.skipIf(process.getuid?.() === 0)("a trash that cannot be made, an entry that cannot be written, a move that fails", () => {
    const at = put("a.md");
    // The shelf read-only: the trash folder cannot be made.
    chmodSync(shelf, 0o500);
    try { expect(trashShelfFile(workspace, "a.md", at)).toEqual({ refused: "failed" }); } finally { chmodSync(shelf, 0o700); }
    expect(existsSync(join(shelf, "a.md"))).toBe(true);
    // The trash read-only: no entry can be made in it.
    mkdirSync(join(shelf, ".trash"), { mode: 0o700 });
    chmodSync(join(shelf, ".trash"), 0o500);
    try { expect(trashShelfFile(workspace, "a.md", at)).toEqual({ refused: "failed" }); } finally { chmodSync(join(shelf, ".trash"), 0o700); }
    // Gone just before the rename: not found, and the entry made for it removed.
    expect(trashShelfFile(workspace, "a.md", at, AT, { beforeRename: () => rmSync(join(shelf, "a.md")) })).toEqual({ refused: "not_found" });
    expect(trashEntries()).toEqual([]);
    // The rename refused (the shelf read-only by then): failed, the file where it was.
    const b = put("b.md");
    expect(trashShelfFile(workspace, "b.md", b, AT, { beforeRename: () => chmodSync(shelf, 0o500) })).toEqual({ refused: "failed" });
    chmodSync(shelf, 0o700);
    expect(existsSync(join(shelf, "b.md"))).toBe(true);
    expect(trashEntries()).toEqual([]);
  });
});

describe("deleting a shelf file", () => {
  it("moves it into the hidden trash, where no listing shows it, and puts it back as it was", async () => {
    const at = put("Trip/plan.md", "# Plan");
    const result = trashShelfFile(workspace, "Trip/plan.md", at, AT + 5);
    expect(result).toEqual({ trashed: { id: expect.stringMatching(/^\d{13}-[0-9a-f]{16}$/), name: "plan.md", folder: "Trip", expiresAt: AT + 5 + SHELF_TRASH_DAYS * 86_400_000 } });
    expect(existsSync(join(shelf, "Trip", "plan.md"))).toBe(false);
    const listing = await readShelf(workspace);
    expect(listing.folders.map((f) => [f.name, f.count])).toEqual([["Trip", 0]]);
    expect(listing.items).toEqual([]);
    if (!("trashed" in result)) throw new Error("not trashed");
    const back = await restoreShelfFile(workspace, result.trashed.id, AT + 10);
    expect(back).toEqual({ path: "Trip/plan.md", item: { name: "plan.md", folder: "Trip", kind: "markdown", title: "Plan", size: 6, updatedAt: at } });
    expect(readFileSync(join(shelf, "Trip", "plan.md"), "utf8")).toBe("# Plan");
    expect(trashEntries()).toEqual([]);
  });

  it("refuses a version other than the one shown: Tomo may have written it since", () => {
    const at = put("report.md");
    expect(trashShelfFile(workspace, "report.md", at - 1000)).toEqual({ refused: "changed" });
    expect(existsSync(join(shelf, "report.md"))).toBe(true);
  });

  it("refuses every path outside `<name>` or `<folder>/<name>` in the shelf, and anything but an ordinary file, with the same not_found", () => {
    const at = put("kept.md");
    put("Folder/inner.md");
    mkdirSync(join(shelf, "Folder", "Deeper"));
    writeFileSync(join(shelf, "Folder", "Deeper", "deep.md"), "x");
    // A link to a file outside, a link to a file inside, a hard link to a file outside.
    symlinkSync(join(outside, "secret.md"), join(shelf, "link.md"));
    symlinkSync(join(shelf, "kept.md"), join(shelf, "inner-link.md"));
    linkSync(join(outside, "secret.md"), join(shelf, "hard.md"));
    // A folder that is a link to outside, with a file of the same name there.
    symlinkSync(outside, join(shelf, "Linked"));
    // A folder name that is a link to one file outside.
    symlinkSync(join(outside, "secret.md"), join(shelf, "Single"));
    const refusals = ["Single", "Single/secret.md", "../outside/secret.md", "..", "../../etc/passwd", "/etc/passwd", "Folder/../kept.md", "Folder/Deeper/deep.md", "Folder/Deeper",
      "Folder", "Folder/", ".trash", ".trash/x", "link.md", "inner-link.md", "hard.md", "Linked/secret.md", "missing.md", "Folder%2f..%2fkept.md",
      "folder\\kept.md", "", " kept.md"];
    for (const path of refusals) expect([path, trashShelfFile(workspace, path, at)]).toEqual([path, { refused: "not_found" }]);
    outsideIntact();
    expect(lstatSync(join(shelf, "link.md")).isSymbolicLink()).toBe(true);
    expect(existsSync(join(shelf, "Folder", "Deeper", "deep.md"))).toBe(true);
    expect(trashEntries()).toEqual([]);
  });

  it("takes a name only as it is on disk: not in another case, nor in another Unicode form", () => {
    const at = put("kept.md");
    const nfc = put("caf\u00e9.md");
    // On a disk that folds case and Unicode forms (macOS), these name the same file; never taken for it.
    expect(trashShelfFile(workspace, "KEPT.md", at)).toEqual({ refused: "not_found" });
    expect(trashShelfFile(workspace, "cafe\u0301.md", nfc)).toEqual({ refused: "not_found" });
    expect(existsSync(join(shelf, "kept.md")) && existsSync(join(shelf, "caf\u00e9.md"))).toBe(true);
    expect(trashShelfFile(workspace, "caf\u00e9.md", nfc)).toMatchObject({ trashed: { name: "caf\u00e9.md" } });
  });

  it("checks again just before the move: a file swapped, or a folder swapped for a link, stays", () => {
    // The new file is made while the old one still exists, so it cannot reuse its inode number.
    const at = put("Docs/a.md", "mine");
    expect(trashShelfFile(workspace, "Docs/a.md", at, AT, { beforeMove: () => { put("Docs/new.md", "new", at); renameSync(join(shelf, "Docs", "new.md"), join(shelf, "Docs", "a.md")); } })).toEqual({ refused: "not_found" });
    expect(readFileSync(join(shelf, "Docs", "a.md"), "utf8")).toBe("new");
    const at2 = Math.round(statSync(join(shelf, "Docs", "a.md")).mtimeMs);
    const moveAway = () => { renameSync(join(shelf, "Docs"), join(outside, "Docs")); symlinkSync(join(outside, "Docs"), join(shelf, "Docs")); };
    expect(trashShelfFile(workspace, "Docs/a.md", at2, AT, { beforeMove: moveAway })).toEqual({ refused: "not_found" });
    expect(readFileSync(join(outside, "Docs", "a.md"), "utf8")).toBe("new");
    expect(trashEntries()).toEqual([]);
  });

  it("checks what landed in the trash: anything swapped in after the last check (a file, a link, a folder) is kept there, marked suspect, never purged nor put back, and nothing is moved back", async () => {
    // The checked file is kept (moved aside) while its stand-in is made, so the stand-in cannot reuse its inode number.
    const swaps: Record<string, (path: string) => void> = {
      file: (path) => { writeFileSync(`${path}.new`, "swapped"); renameSync(`${path}.new`, path); },
      link: (path) => { renameSync(path, `${path}.old`); symlinkSync(join(outside, "secret.md"), path); },
      folder: (path) => { renameSync(path, `${path}.old`); mkdirSync(path); writeFileSync(join(path, "inside.md"), "inside"); },
    };
    for (const [kind, swap] of Object.entries(swaps)) {
      const path = join(shelf, kind, "a.md");
      const at = put(`${kind}/a.md`, "mine");
      const result = trashShelfFile(workspace, `${kind}/a.md`, at, AT, { beforeRename: () => swap(path) });
      if (!("refused" in result) || result.refused !== "suspect") throw new Error(`${kind}: ${JSON.stringify(result)}`);
      expect(result.id, kind).toMatch(/^\d{13}-[0-9a-f]{16}\.suspect$/);
      // Nothing put back at the path, nothing outside touched; what was moved is in the marked entry.
      expect(lstatSync(path, { throwIfNoEntry: false }), kind).toBeUndefined();
      outsideIntact();
      expect(readdirSync(join(shelf, ".trash", result.id)).sort(), kind).toEqual([".item.json", "a.md"]);
      expect(await restoreShelfFile(workspace, result.id, AT + 1)).toEqual({ refused: "not_found" });
      expect(await restoreShelfFile(workspace, result.id.replace(".suspect", ""), AT + 1)).toEqual({ refused: "not_found" });
    }
    expect(purgeShelfTrash(workspace, AT + (SHELF_TRASH_DAYS + 1) * 86_400_000).removed).toBe(0);
    expect(trashEntries()).toHaveLength(3);
  });

  it.skipIf(process.getuid?.() === 0)("a swap whose entry could be marked neither way leaves an unverified entry: never purged nor put back", async () => {
    const at = put("Docs/a.md", "mine");
    const path = join(shelf, "Docs", "a.md");
    let entry = "";
    const lock = () => {
      entry = join(shelf, ".trash", trashEntries()[0]!);
      chmodSync(join(shelf, ".trash"), 0o500);
      chmodSync(entry, 0o500);
    };
    let result;
    try {
      result = trashShelfFile(workspace, "Docs/a.md", at, AT, { beforeRename: () => { renameSync(path, `${path}.old`); writeFileSync(path, "swapped"); }, beforeMark: lock });
    } finally { chmodSync(join(shelf, ".trash"), 0o700); if (entry) chmodSync(entry, 0o700); }
    if (!("refused" in result) || result.refused !== "suspect") throw new Error(JSON.stringify(result));
    expect(readdirSync(entry).sort()).toEqual([".item.json", "a.md"]);
    expect(await restoreShelfFile(workspace, result.id, AT + 1)).toEqual({ refused: "not_found" });
    expect(purgeShelfTrash(workspace, AT + (SHELF_TRASH_DAYS + 1) * 86_400_000).removed).toBe(0);
    expect(readFileSync(join(entry, "a.md"), "utf8")).toBe("swapped");
  });

  it("an entry without the verified mark (from before it, or its mark unwritten) is never purged nor put back", async () => {
    const at = put("a.md", "mine");
    const result = trashShelfFile(workspace, "a.md", at, AT);
    if (!("trashed" in result)) throw new Error("not trashed");
    rmSync(join(shelf, ".trash", result.trashed.id, ".verified"));
    expect(await restoreShelfFile(workspace, result.trashed.id, AT + 1)).toEqual({ refused: "not_found" });
    expect(purgeShelfTrash(workspace, AT + (SHELF_TRASH_DAYS + 1) * 86_400_000).removed).toBe(0);
    expect(trashEntries()).toEqual([result.trashed.id]);
  });

  it.skipIf(process.getuid?.() === 0)("a mark that cannot be written is said: the file is in the trash, out of the app's reach, and never purged", async () => {
    const at = put("a.md", "mine");
    let entry = "";
    let result;
    try {
      result = trashShelfFile(workspace, "a.md", at, AT, { beforeMark: () => { entry = join(shelf, ".trash", trashEntries()[0]!); chmodSync(entry, 0o500); } });
    } finally { if (entry) chmodSync(entry, 0o700); }
    expect(result).toEqual({ refused: "unverified", id: trashEntries()[0] });
    expect(readFileSync(join(entry, "a.md"), "utf8")).toBe("mine");
    expect(await restoreShelfFile(workspace, trashEntries()[0]!, AT + 1)).toEqual({ refused: "not_found" });
    expect(purgeShelfTrash(workspace, AT + (SHELF_TRASH_DAYS + 1) * 86_400_000).removed).toBe(0);
  });

  it("an entry marked suspect from inside (when it could not be renamed) is never purged nor put back", async () => {
    const at = put("a.md", "mine");
    const result = trashShelfFile(workspace, "a.md", at, AT);
    if (!("trashed" in result)) throw new Error("not trashed");
    writeFileSync(join(shelf, ".trash", result.trashed.id, ".suspect"), "");
    expect(await restoreShelfFile(workspace, result.trashed.id, AT + 1)).toEqual({ refused: "not_found" });
    expect(purgeShelfTrash(workspace, AT + (SHELF_TRASH_DAYS + 1) * 86_400_000).removed).toBe(0);
    expect(trashEntries()).toEqual([result.trashed.id]);
  });

  it.skipIf(process.getuid?.() === 0)("a failure after the checks is `failed`, never not_found, and leaves the file", () => {
    const at = put("a.md");
    mkdirSync(join(shelf, ".trash"));
    chmodSync(join(shelf, ".trash"), 0o500);
    try { expect(trashShelfFile(workspace, "a.md", at)).toEqual({ refused: "failed" }); }
    finally { chmodSync(join(shelf, ".trash"), 0o700); }
    expect(existsSync(join(shelf, "a.md"))).toBe(true);
  });

  it("never deletes through a shelf that is itself a link", () => {
    rmSync(shelf, { recursive: true });
    symlinkSync(outside, shelf);
    const at = Math.round(statSync(join(outside, "secret.md")).mtimeMs);
    expect(trashShelfFile(workspace, "secret.md", at)).toEqual({ refused: "not_found" });
    outsideIntact();
  });

  it("refuses when the trash is a link (never moves a file out of the shelf)", () => {
    const at = put("a.md");
    symlinkSync(outside, join(shelf, ".trash"));
    expect(trashShelfFile(workspace, "a.md", at)).toEqual({ refused: "not_found" });
    expect(existsSync(join(shelf, "a.md"))).toBe(true);
    expect(readdirSync(outside)).toEqual(["secret.md"]);
  });

  it("refuses with no workspace, no shelf, a shelf that is a link, no trash, or an unreadable record", async () => {
    const at = put("a.md");
    const result = trashShelfFile(workspace, "a.md", at, AT);
    if (!("trashed" in result)) throw new Error("not trashed");
    const { id } = result.trashed;
    expect(await restoreShelfFile(join(root, "no-workspace"), id, AT)).toEqual({ refused: "not_found" });
    writeFileSync(join(shelf, ".trash", id, ".item.json"), "{ not json");
    expect(await restoreShelfFile(workspace, id, AT)).toEqual({ refused: "not_found" });
    renameSync(join(shelf, ".trash"), join(root, "kept-trash"));
    expect(await restoreShelfFile(workspace, id, AT)).toEqual({ refused: "not_found" });
    renameSync(shelf, join(root, "real-shelf"));
    expect(await restoreShelfFile(workspace, id, AT)).toEqual({ refused: "not_found" });
    symlinkSync(join(root, "real-shelf"), shelf);
    expect(await restoreShelfFile(workspace, id, AT)).toEqual({ refused: "not_found" });
  });

  // A read-only shelf stops everyone but root.
  it.skipIf(process.getuid?.() === 0)("fails when its folder cannot be made again", async () => {
    const at = put("Gone/a.md");
    const result = trashShelfFile(workspace, "Gone/a.md", at, AT);
    if (!("trashed" in result)) throw new Error("not trashed");
    rmSync(join(shelf, "Gone"), { recursive: true });
    chmodSync(shelf, 0o500);
    try { expect(await restoreShelfFile(workspace, result.trashed.id, AT)).toEqual({ refused: "failed" }); } finally { chmodSync(shelf, 0o700); }
    expect(trashEntries()).toEqual([result.trashed.id]);
  });
});

describe("putting a trashed file back", () => {
  it("never over a file written there meanwhile", async () => {
    const at = put("a.md", "old");
    const result = trashShelfFile(workspace, "a.md", at);
    if (!("trashed" in result)) throw new Error("not trashed");
    put("a.md", "new");
    expect(await restoreShelfFile(workspace, result.trashed.id)).toEqual({ refused: "taken" });
    expect(readFileSync(join(shelf, "a.md"), "utf8")).toBe("new");
    expect(trashEntries()).toEqual([result.trashed.id]);
  });

  it("makes its folder again when the folder went", async () => {
    const at = put("Gone/a.md");
    const result = trashShelfFile(workspace, "Gone/a.md", at);
    if (!("trashed" in result)) throw new Error("not trashed");
    rmSync(join(shelf, "Gone"), { recursive: true });
    expect(await restoreShelfFile(workspace, result.trashed.id)).toMatchObject({ item: { name: "a.md", folder: "Gone" } });
    expect(existsSync(join(shelf, "Gone", "a.md"))).toBe(true);
  });

  it("refuses a folder replaced by a link meanwhile", async () => {
    const at = put("Swap/a.md");
    const result = trashShelfFile(workspace, "Swap/a.md", at);
    if (!("trashed" in result)) throw new Error("not trashed");
    rmSync(join(shelf, "Swap"), { recursive: true });
    symlinkSync(outside, join(shelf, "Swap"));
    expect(await restoreShelfFile(workspace, result.trashed.id)).toEqual({ refused: "not_found" });
    expect(readdirSync(outside)).toEqual(["secret.md"]);
  });

  it("checks after the link: a folder swapped for a link just before it gets nothing outside, and the trash keeps the file", async () => {
    const at = put("Swap/a.md", "mine");
    const result = trashShelfFile(workspace, "Swap/a.md", at);
    if (!("trashed" in result)) throw new Error("not trashed");
    const swap = () => { rmSync(join(shelf, "Swap"), { recursive: true }); mkdirSync(join(outside, "Swap")); symlinkSync(join(outside, "Swap"), join(shelf, "Swap")); };
    expect(await restoreShelfFile(workspace, result.trashed.id, Date.now(), { beforeLink: swap })).toEqual({ refused: "not_found" });
    expect(readdirSync(join(outside, "Swap"))).toEqual([]);
    expect(readFileSync(join(shelf, ".trash", result.trashed.id, "a.md"), "utf8")).toBe("mine");
  });

  it("checks after the link: the trashed file swapped for a symlink just before it leaves no link to the outside file in the shelf", async () => {
    const at = put("Docs/a.md", "mine");
    const result = trashShelfFile(workspace, "Docs/a.md", at);
    if (!("trashed" in result)) throw new Error("not trashed");
    const trashed = join(shelf, ".trash", result.trashed.id, "a.md");
    const swap = () => { rmSync(trashed); symlinkSync(join(outside, "secret.md"), trashed); };
    expect(await restoreShelfFile(workspace, result.trashed.id, Date.now(), { beforeLink: swap })).toEqual({ refused: "not_found" });
    expect(existsSync(join(shelf, "Docs", "a.md"))).toBe(false);
    expect(lstatSync(join(shelf, "Docs", "a.md"), { throwIfNoEntry: false })).toBeUndefined();
    expect(statSync(join(outside, "secret.md")).nlink).toBe(1);
    outsideIntact();
  });

  it.skipIf(process.getuid?.() === 0)("a link that fails is `failed`, and the folder it made for the file goes again", async () => {
    const at = put("Gone/a.md");
    const result = trashShelfFile(workspace, "Gone/a.md", at);
    if (!("trashed" in result)) throw new Error("not trashed");
    rmSync(join(shelf, "Gone"), { recursive: true });
    expect(await restoreShelfFile(workspace, result.trashed.id, Date.now(), { beforeLink: () => chmodSync(join(shelf, "Gone"), 0o500) })).toEqual({ refused: "failed" });
    expect(existsSync(join(shelf, "Gone"))).toBe(false);
    expect(trashEntries()).toEqual([result.trashed.id]);
  });

  it("refuses an unknown, malformed or expired id, and a record naming a path outside", async () => {
    const at = put("a.md");
    const result = trashShelfFile(workspace, "a.md", at, AT);
    if (!("trashed" in result)) throw new Error("not trashed");
    const { id } = result.trashed;
    for (const bad of ["../x", `${id}/..`, "1-a", `${"9".repeat(13)}-${"a".repeat(16)}`]) expect(await restoreShelfFile(workspace, bad, AT)).toEqual({ refused: "not_found" });
    expect(await restoreShelfFile(workspace, id, AT + SHELF_TRASH_DAYS * 86_400_000)).toEqual({ refused: "not_found" });
    // A record rewritten to point outside the shelf (only the daemon's own files are there, but never trusted).
    writeFileSync(join(shelf, ".trash", id, ".item.json"), JSON.stringify({ v: 1, name: "a.md", folder: "../../outside", deletedAt: AT }));
    expect(await restoreShelfFile(workspace, id, AT)).toEqual({ refused: "not_found" });
    writeFileSync(join(shelf, ".trash", id, ".item.json"), JSON.stringify({ v: 1, name: "../a.md", deletedAt: AT }));
    expect(await restoreShelfFile(workspace, id, AT)).toEqual({ refused: "not_found" });
    expect(readdirSync(outside)).toEqual(["secret.md"]);
  });
});

describe("the trash's expiry", () => {
  const expired = AT + SHELF_TRASH_DAYS * 86_400_000 + 1;
  const entryOf = (id: string) => join(shelf, ".trash", id);
  const trash = (name: string, at = AT) => {
    const result = trashShelfFile(workspace, name, put(name, "mine"), at);
    if (!("trashed" in result)) throw new Error(`not trashed: ${JSON.stringify(result)}`);
    return result.trashed.id;
  };

  it("removes only expired entries exactly as a delete left them, name by name; anything else in the trash is left alone", () => {
    const old = trash("old.md");
    const recent = trash("new.md", AT + 20 * 86_400_000);
    expect(readFileSync(join(entryOf(old), ".verified"), "utf8")).toBe(old);
    writeFileSync(join(shelf, ".trash", "note"), "x");
    symlinkSync(outside, join(shelf, ".trash", `${AT - 1}-${"b".repeat(16)}`));
    expect(purgeShelfTrash(workspace, expired)).toEqual({ removed: 1, kept: [] });
    expect(trashEntries().sort()).toEqual([`${AT - 1}-${"b".repeat(16)}`, recent, "note"].sort());
    outsideIntact();
  });

  it("leaves an expired entry whole when anything in it is not as the delete left it: a folder or a link for the file, another file, something more", () => {
    const changes: Record<string, (entry: string) => void> = {
      folder: (entry) => { rmSync(join(entry, "a.md")); mkdirSync(join(entry, "a.md")); writeFileSync(join(entry, "a.md", "inside.md"), "inside"); },
      link: (entry) => { rmSync(join(entry, "a.md")); symlinkSync(join(outside, "secret.md"), join(entry, "a.md")); },
      other: (entry) => { renameSync(join(entry, "a.md"), join(entry, "kept.md")); writeFileSync(join(entry, "a.md"), "other"); rmSync(join(entry, "kept.md")); },
      more: (entry) => { writeFileSync(join(entry, "extra"), "x"); },
      second: (entry) => { linkSync(join(entry, "a.md"), join(outside, "second-link")); },
    };
    const ids: Record<string, string> = {};
    for (const [kind, change] of Object.entries(changes)) {
      mkdirSync(join(shelf, kind));
      ids[kind] = trash(`${kind}/a.md`);
      change(entryOf(ids[kind]));
    }
    const before = Object.fromEntries(Object.values(ids).map((id) => [id, readdirSync(entryOf(id)).sort()]));
    const result = purgeShelfTrash(workspace, expired);
    expect(result.removed).toBe(0);
    expect(result.kept.sort()).toEqual(Object.values(ids).sort());
    for (const id of Object.values(ids)) expect(readdirSync(entryOf(id)).sort()).toEqual(before[id]);
    expect(readFileSync(join(entryOf(ids.folder!), "a.md", "inside.md"), "utf8")).toBe("inside");
    outsideIntact();
  });

  it.skipIf(process.getuid?.() === 0)("takes an entry as verified only when its mark can be read and names it", async () => {
    const unreadable = trash("a.md");
    const wrong = trash("b.md");
    chmodSync(join(entryOf(unreadable), ".verified"), 0o000);
    writeFileSync(join(entryOf(wrong), ".verified"), "1700000000000-0000000000000000");
    try {
      expect(purgeShelfTrash(workspace, expired).removed).toBe(0);
      expect(await restoreShelfFile(workspace, wrong, AT + 1)).toEqual({ refused: "not_found" });
      expect(await restoreShelfFile(workspace, unreadable, AT + 1)).toEqual({ refused: "not_found" });
    } finally { chmodSync(join(entryOf(unreadable), ".verified"), 0o600); }
    expect(trashEntries().sort()).toEqual([unreadable, wrong].sort());
  });
});

describe("the delete and restore routes", () => {
  let web: WebService;
  let channel: WebChannel;
  beforeEach(async () => {
    const assetsDir = join(root, "web-assets");
    mkdirSync(assetsDir);
    writeFileSync(join(assetsDir, "index.html"), "<!doctype html>");
    const owner = { name: "owner", telegram: ["1"], imessage: [] as string[] };
    channel = new WebChannel(owner); channel.onMessage(async () => true);
    web = await startWebService({ assetsDir, data: new WebData({ sessionsDir: join(root, "sessions"), sdkSessionsDir: join(root, "sdk"), owner, workspaceDir: workspace }),
      subscribe: (fn) => channel.events.subscribe(fn), rpc: channelRpc(channel) });
  });
  afterEach(async () => { await web?.close(); await channel?.stop(); });

  it("deletes, refuses a stale version or a path outside with fixed codes, and restores", async () => {
    const at = put("Docs/plan.md", "# Plan");
    const stale = await web.send("DELETE", "/api/v1/shelf/file", { name: "Docs/plan.md", updatedAt: at + 1, confirm: true });
    expect([stale.status, stale.json().error]).toEqual([409, "shelf_file_changed"]);
    const outsideTry = await web.send("DELETE", "/api/v1/shelf/file", { name: "../outside/secret.md", updatedAt: at, confirm: true });
    expect([outsideTry.status, outsideTry.json().error]).toEqual([404, "shelf_file_not_found"]);
    const unconfirmed = await web.send("DELETE", "/api/v1/shelf/file", { name: "Docs/plan.md", updatedAt: at });
    expect(unconfirmed.status).toBe(400);
    const deleted = await web.send("DELETE", "/api/v1/shelf/file", { name: "Docs/plan.md", updatedAt: at, confirm: true });
    expect(deleted.status).toBe(200);
    const { trashed } = deleted.json() as { trashed: { id: string } };
    expect((await web.get("/api/v1/shelf")).json<{ folders: { count: number }[] }>().folders[0]?.count).toBe(0);
    const restored = await web.send("POST", "/api/v1/shelf/restore", { id: trashed.id });
    expect([restored.status, restored.json().item]).toEqual([200, expect.objectContaining({ name: "plan.md", folder: "Docs", updatedAt: at })]);
    const again = await web.send("POST", "/api/v1/shelf/restore", { id: trashed.id });
    expect([again.status, again.json().error]).toEqual([404, "shelf_trash_not_found"]);
    outsideIntact();
  });

  it("removes a folder only once it is empty: never what is in it, never through a link, and its pin goes", async () => {
    const at = put("Docs/plan.md", "# Plan");
    put("Docs/.hidden", "kept");
    mkdirSync(join(shelf, "Empty"));
    symlinkSync(outside, join(shelf, "Linked"));
    writeFileSync(join(shelf, ".pins.json"), JSON.stringify({ v: 1, pins: ["Empty/"] }));
    const answer = async (name: string) => { const r = await web.send("DELETE", "/api/v1/shelf/folder", { name, confirm: true }); return [r.status, r.json().error ?? r.json().removed]; };
    expect(await answer("Docs")).toEqual([409, "shelf_folder_not_empty"]);
    expect(await web.send("DELETE", "/api/v1/shelf/file", { name: "Docs/plan.md", updatedAt: at, confirm: true })).toMatchObject({ status: 200 });
    // A dot file the list never shows still keeps it.
    expect(await answer("Docs")).toEqual([409, "shelf_folder_not_empty"]);
    expect(readFileSync(join(shelf, "Docs", ".hidden"), "utf8")).toBe("kept");
    for (const name of ["Linked", "../outside", "Missing", ".trash", "Docs/.hidden"]) expect(await answer(name)).toEqual([404, "shelf_folder_not_found"]);
    expect((await web.send("DELETE", "/api/v1/shelf/folder", { name: "Empty" })).status).toBe(400);
    expect(await answer("Empty")).toEqual([200, true]);
    expect(existsSync(join(shelf, "Empty"))).toBe(false);
    expect(JSON.parse(readFileSync(join(shelf, ".pins.json"), "utf8")).pins).toEqual([]);
    expect(existsSync(join(shelf, "Linked"))).toBe(true);
    outsideIntact();
  });

  it("makes an empty folder again (a folder's Undo) only as a plain new folder in the shelf, never over what is there", async () => {
    put("a.md");
    symlinkSync(outside, join(shelf, "Linked"));
    const answer = async (name: string) => { const r = await web.send("POST", "/api/v1/shelf/folder", { name }); return [r.status, r.json().error ?? r.json().made]; };
    expect(await answer("Drafts")).toEqual([200, true]);
    expect(lstatSync(join(shelf, "Drafts")).isDirectory()).toBe(true);
    expect(await answer("Drafts")).toEqual([409, "shelf_folder_exists"]);
    expect(await answer("a.md")).toEqual([409, "shelf_folder_exists"]);
    expect(await answer("Linked")).toEqual([409, "shelf_folder_exists"]);
    for (const name of ["../escape", ".trash", "a/b", ".hidden"]) expect(await answer(name)).toEqual([400, "invalid_shelf_folder"]);
    expect(existsSync(join(shelf, "..", "escape"))).toBe(false);
    expect(lstatSync(join(shelf, "Linked")).isSymbolicLink()).toBe(true);
    outsideIntact();
  });

  it.skipIf(process.getuid?.() === 0)("answers 500 when the move fails after the checks, the file still there", async () => {
    const at = put("a.md");
    mkdirSync(join(shelf, ".trash"));
    chmodSync(join(shelf, ".trash"), 0o500);
    try {
      const failed = await web.send("DELETE", "/api/v1/shelf/file", { name: "a.md", updatedAt: at, confirm: true });
      expect([failed.status, failed.json().error]).toEqual([500, "shelf_delete_failed"]);
    } finally { chmodSync(join(shelf, ".trash"), 0o700); }
    expect(existsSync(join(shelf, "a.md"))).toBe(true);
  });

  it("empties expired trash at most once an hour", async () => {
    const data = new WebData({ sessionsDir: join(root, "sessions"), sdkSessionsDir: join(root, "sdk"), owner: { name: "owner", telegram: ["1"], imessage: [] }, workspaceDir: workspace });
    let now = AT + SHELF_TRASH_DAYS * 86_400_000 + 1;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const first = trashShelfFile(workspace, "one.md", put("one.md"), AT);
      if (!("trashed" in first)) throw new Error("not trashed");
      await data.shelf();
      expect(trashEntries()).toEqual([]);
      const second = trashShelfFile(workspace, "two.md", put("two.md"), AT);
      if (!("trashed" in second)) throw new Error("not trashed");
      now += 3_599_000;
      await data.shelf();
      expect(trashEntries()).toEqual([second.trashed.id]);
      now += 1000;
      await data.shelf();
      expect(trashEntries()).toEqual([]);
    } finally { clock.mockRestore(); }
  });

  it("says in bootstrap that the shelf can delete, and not with no workspace", async () => {
    expect((await web.get("/api/v1/bootstrap")).json<{ capabilities: { shelfDelete?: boolean } }>().capabilities.shelfDelete).toBe(true);
    expect(new WebData({ sessionsDir: join(root, "sessions"), sdkSessionsDir: join(root, "sdk"), owner: { name: "owner", telegram: ["1"], imessage: [] } }).shelfDeletable()).toBe(false);
  });
});
