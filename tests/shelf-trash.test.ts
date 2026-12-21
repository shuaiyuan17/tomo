import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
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
    expect(back).toEqual({ item: { name: "plan.md", folder: "Trip", kind: "markdown", title: "Plan", size: 6, updatedAt: at } });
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
    const refusals = ["../outside/secret.md", "..", "../../etc/passwd", "/etc/passwd", "Folder/../kept.md", "Folder/Deeper/deep.md", "Folder/Deeper",
      "Folder", "Folder/", ".trash", ".trash/x", "link.md", "inner-link.md", "hard.md", "Linked/secret.md", "missing.md", "Folder%2f..%2fkept.md",
      "folder\\kept.md", "", " kept.md"];
    for (const path of refusals) expect([path, trashShelfFile(workspace, path, at)]).toEqual([path, { refused: "not_found" }]);
    outsideIntact();
    expect(lstatSync(join(shelf, "link.md")).isSymbolicLink()).toBe(true);
    expect(existsSync(join(shelf, "Folder", "Deeper", "deep.md"))).toBe(true);
    expect(trashEntries()).toEqual([]);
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
  it("removes only entries older than the limit, never following a link inside one", () => {
    const old = trashShelfFile(workspace, "old.md", put("old.md"), AT);
    const recent = trashShelfFile(workspace, "new.md", put("new.md"), AT + 20 * 86_400_000);
    if (!("trashed" in old) || !("trashed" in recent)) throw new Error("not trashed");
    symlinkSync(join(outside, "secret.md"), join(shelf, ".trash", old.trashed.id, "link"));
    // Something else in the trash, and a link named like an expired entry: left alone.
    writeFileSync(join(shelf, ".trash", "note"), "x");
    symlinkSync(outside, join(shelf, ".trash", `${AT - 1}-${"b".repeat(16)}`));
    expect(purgeShelfTrash(workspace, AT + SHELF_TRASH_DAYS * 86_400_000 + 1)).toBe(1);
    expect(trashEntries().sort()).toEqual([`${AT - 1}-${"b".repeat(16)}`, recent.trashed.id, "note"].sort());
    outsideIntact();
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

  it("says in bootstrap that the shelf can delete", async () => {
    expect((await web.get("/api/v1/bootstrap")).json<{ capabilities: { shelfDelete?: boolean } }>().capabilities.shelfDelete).toBe(true);
  });
});
