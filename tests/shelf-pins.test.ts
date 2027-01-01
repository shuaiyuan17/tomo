import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_SHELF_FILE_BYTES, readShelf } from "../src/shelf/files.js";
import { livePins, readShelfPins, setShelfPin } from "../src/shelf/pins.js";
import { WebData } from "../src/web/data.js";
import { WebChannel } from "../src/channels/web.js";
import { channelRpc, startWebService, type WebService } from "./helpers/web-http.js";

let root: string;
let workspace: string;
let shelf: string;
let outside: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tomo-shelf-pins-"));
  workspace = join(root, "workspace");
  shelf = join(workspace, "shelf");
  outside = join(root, "outside");
  mkdirSync(shelf, { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(outside, "secret.md"), "SECRET");
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function put(path: string, body = "x"): void {
  const full = join(shelf, path);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, body);
}
const pinsOnDisk = () => JSON.parse(readFileSync(join(shelf, ".pins.json"), "utf8")) as { v: number; pins: string[] };

describe("pins", () => {
  it("pins a file, a folder's file and a folder, newest first; pinning again moves it up; unpinning takes it off", () => {
    put("a.md"); put("Trip/plan.md");
    expect(setShelfPin(workspace, "a.md", true)).toEqual({ pins: ["a.md"] });
    expect(setShelfPin(workspace, "Trip/plan.md", true)).toEqual({ pins: ["Trip/plan.md", "a.md"] });
    expect(setShelfPin(workspace, "Trip/", true)).toEqual({ pins: ["Trip/", "Trip/plan.md", "a.md"] });
    expect(setShelfPin(workspace, "a.md", true)).toEqual({ pins: ["a.md", "Trip/", "Trip/plan.md"] });
    expect(setShelfPin(workspace, "Trip/plan.md", false)).toEqual({ pins: ["a.md", "Trip/"] });
    expect(pinsOnDisk()).toEqual({ v: 1, pins: ["a.md", "Trip/"] });
    expect(readShelfPins(workspace)).toEqual(["a.md", "Trip/"]);
  });

  it("pins only what is there, as the file routes check it, and writes nothing outside", () => {
    put("kept.md"); put("Folder/inner.md");
    mkdirSync(join(shelf, "Folder", "Deeper"));
    symlinkSync(join(outside, "secret.md"), join(shelf, "link.md"));
    symlinkSync(outside, join(shelf, "Linked"));
    for (const path of ["missing.md", "../outside/secret.md", "..", "/etc/passwd", "Folder/Deeper", "Folder/Deeper/", "Folder/../kept.md", "link.md", "Linked/",
      "Linked/secret.md", ".pins.json", ".trash/", "", "/", "Folder//", "KEPT.md"]) {
      expect([path, setShelfPin(workspace, path, true)]).toEqual([path, { refused: "not_found" }]);
    }
    expect(readdirSync(outside)).toEqual(["secret.md"]);
    expect(readShelfPins(workspace)).toEqual([]);
  });

  it("lists only pins naming something there; a stale one goes with the next write", async () => {
    put("a.md"); put("b.md"); put("Trip/plan.md");
    setShelfPin(workspace, "a.md", true); setShelfPin(workspace, "b.md", true); setShelfPin(workspace, "Trip/", true);
    renameSync(join(shelf, "a.md"), join(shelf, "renamed.md"));
    rmSync(join(shelf, "Trip"), { recursive: true });
    expect(livePins(readShelfPins(workspace), await readShelf(workspace))).toEqual(["b.md"]);
    // Written again under the same name (a new file): still pinned.
    rmSync(join(shelf, "b.md")); put("b.md", "new");
    expect(livePins(readShelfPins(workspace), await readShelf(workspace))).toEqual(["b.md"]);
    expect(setShelfPin(workspace, "renamed.md", true)).toEqual({ pins: ["renamed.md", "b.md"] });
  });

  it("never follows a pins file that is a link, and replaces the link with its own file", () => {
    put("a.md");
    writeFileSync(join(outside, "pins.json"), JSON.stringify({ v: 1, pins: ["a.md"] }));
    symlinkSync(join(outside, "pins.json"), join(shelf, ".pins.json"));
    expect(readShelfPins(workspace)).toEqual([]);
    expect(setShelfPin(workspace, "a.md", true)).toEqual({ pins: ["a.md"] });
    expect(lstatSync(join(shelf, ".pins.json")).isFile()).toBe(true);
    expect(readFileSync(join(outside, "pins.json"), "utf8")).toBe(JSON.stringify({ v: 1, pins: ["a.md"] }));
    expect(statSync(join(outside, "secret.md")).size).toBe(6);
  });

  it("takes a damaged pins file as none, and drops pins that are not shelf paths", () => {
    put("a.md");
    writeFileSync(join(shelf, ".pins.json"), "{not json");
    expect(readShelfPins(workspace)).toEqual([]);
    writeFileSync(join(shelf, ".pins.json"), JSON.stringify({ v: 1, pins: ["a.md", "../x", 3, "a.md", "A/B/c.md"] }));
    expect(readShelfPins(workspace)).toEqual(["a.md"]);
    writeFileSync(join(shelf, ".pins.json"), JSON.stringify({ v: 2, pins: ["a.md"] }));
    expect(readShelfPins(workspace)).toEqual([]);
  });

  it("keeps a damaged pins file aside rather than writing over it", () => {
    put("a.md");
    writeFileSync(join(shelf, ".pins.json"), "{not json");
    expect(setShelfPin(workspace, "a.md", true)).toEqual({ pins: ["a.md"] });
    expect(pinsOnDisk()).toEqual({ v: 1, pins: ["a.md"] });
    const aside = readdirSync(shelf).filter((name) => name.startsWith(".pins.json.damaged-"));
    expect(aside).toHaveLength(1);
    expect(readFileSync(join(shelf, aside[0]!), "utf8")).toBe("{not json");
    // A good file is written over as always, nothing set aside.
    expect(setShelfPin(workspace, "a.md", false)).toEqual({ pins: [] });
    expect(readdirSync(shelf).filter((name) => name.startsWith(".pins.json.damaged-"))).toHaveLength(1);
  });

  // root reads a file whatever its mode.
  it.skipIf(process.getuid?.() === 0)("refuses to change pins it cannot read, and leaves the file as it was", () => {
    put("a.md"); put("b.md");
    setShelfPin(workspace, "a.md", true);
    chmodSync(join(shelf, ".pins.json"), 0o000);
    try {
      expect(readShelfPins(workspace)).toEqual([]);
      expect(setShelfPin(workspace, "b.md", true)).toEqual({ refused: "failed" });
      expect(setShelfPin(workspace, "a.md", false)).toEqual({ refused: "failed" });
    } finally { chmodSync(join(shelf, ".pins.json"), 0o600); }
    expect(pinsOnDisk()).toEqual({ v: 1, pins: ["a.md"] });
    expect(readdirSync(shelf).filter((name) => name.startsWith(".pins.json."))).toEqual([]);
  });

  it("pins a file only as the listing serves it: not one with a second link, not one over the size limit", () => {
    put("a.md"); put("b.md");
    linkSync(join(shelf, "a.md"), join(shelf, "a-again.md"));
    expect(setShelfPin(workspace, "a.md", true)).toEqual({ refused: "not_found" });
    truncateSync(join(shelf, "b.md"), MAX_SHELF_FILE_BYTES + 1);
    expect(setShelfPin(workspace, "b.md", true)).toEqual({ refused: "not_found" });
  });

  it("holds at most 100", () => {
    for (let i = 0; i < 101; i++) put(`f${i}.md`);
    for (let i = 0; i < 100; i++) expect(setShelfPin(workspace, `f${i}.md`, true)).toMatchObject({ pins: expect.any(Array) });
    expect(setShelfPin(workspace, "f100.md", true)).toEqual({ refused: "full" });
    // Pinning one already pinned again is not one more.
    expect(setShelfPin(workspace, "f0.md", true)).toMatchObject({ pins: expect.arrayContaining(["f0.md"]) });
  });
});

describe("the pin route", () => {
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

  it("pins, lists the pins with the shelf, refuses what is not there, and a delete unpins; bootstrap says pins and asking are on", async () => {
    put("a.md"); put("Trip/plan.md");
    const pinned = await web.send("PUT", "/api/v1/shelf/pin", { path: "Trip/plan.md", pinned: true });
    expect([pinned.status, pinned.json().pins]).toEqual([200, ["Trip/plan.md"]]);
    await web.send("PUT", "/api/v1/shelf/pin", { path: "a.md", pinned: true });
    expect((await web.get("/api/v1/shelf")).json<{ pins: string[] }>().pins).toEqual(["a.md", "Trip/plan.md"]);
    const missing = await web.send("PUT", "/api/v1/shelf/pin", { path: "../outside/secret.md", pinned: true });
    expect([missing.status, missing.json().error]).toEqual([404, "shelf_file_not_found"]);
    expect((await web.send("PUT", "/api/v1/shelf/pin", { path: "a.md" })).status).toBe(400);
    const at = Math.round(statSync(join(shelf, "a.md")).mtimeMs);
    expect((await web.send("DELETE", "/api/v1/shelf/file", { name: "a.md", updatedAt: at, confirm: true })).status).toBe(200);
    expect(pinsOnDisk().pins).toEqual(["Trip/plan.md"]);
    expect((await web.get("/api/v1/bootstrap")).json<{ capabilities: { shelfPin?: boolean } }>().capabilities.shelfPin).toBe(true);
    expect((await web.get("/api/v1/bootstrap")).json<{ capabilities: { shelfAsk?: boolean } }>().capabilities.shelfAsk).toBe(true);
    expect((await web.get("/api/v1/bootstrap")).json<{ capabilities: { shelfQuote?: boolean } }>().capabilities.shelfQuote).toBe(true);
  });
});
