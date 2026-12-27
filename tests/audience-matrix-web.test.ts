import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { WebData } from "../src/web/data.js";
import { ROUTES } from "../src/web/api/routes.js";
import { startWebService, type WebService } from "./helpers/web-http.js";
import { AUDIENCE_IDS, rowsOf } from "./helpers/audience-matrix.js";

// The audience matrix's `web-route` mechanism: everything the web UI reads
// (the feed, a conversation's history, the Tasks rail, files) is behind the
// owner's login, whichever session it belongs to. Only the owner reads the
// browser, so for every column the outlet reaches nobody else.

/** Gates that serve a GET only behind the login cookie (http.ts: every gate but `pair` runs after it). */
const LOGIN_GATES = new Set(["read", "owner-read", "stream", "bootstrap"]);

const SESSION = "s".repeat(43);
const HASH = "a".repeat(32);
/** Values that fill a route's capture groups: each group takes the first that matches it. */
const FILLERS = [SESSION, HASH, "0b8f8d7e-1c2a-4b3c-8d4e-5f6a7b8c9d0e", "s1", "t-1", "a1", "1", "SOUL.md", "x"];

/** One path a route serves: its literal path, or its pattern with each capture group filled. */
function samplePath(path: string | RegExp): string {
  if (typeof path === "string") return path;
  const source = path.source.replace(/^\^/, "").replace(/\$$/, "");
  let out = "";
  for (let i = 0; i < source.length; i++) {
    if (source[i] === "\\") { out += source[++i]; continue; }
    if (source[i] !== "(") { out += source[i]; continue; }
    let depth = 0;
    let j = i;
    for (; j < source.length; j++) {
      if (source[j] === "\\") { j++; continue; }
      if (source[j] === "(") depth++;
      if (source[j] === ")" && --depth === 0) break;
    }
    // An optional group is left out.
    if (source[j + 1] === "?") { i = j + 1; continue; }
    const body = source.slice(i, j + 1);
    const group = new RegExp(`^${body}$`);
    const filler = /^\([\w.-]+(?:\|[\w.-]+)+\)$/.test(body) ? body.slice(1, -1).split("|")[0] : FILLERS.find((f) => group.test(f));
    if (filler === undefined) throw new Error(`no filler for ${source.slice(i, j + 1)} in ${path.source}: add one`);
    out += filler;
    i = j;
  }
  if (!path.test(out)) throw new Error(`sample ${out} does not match ${path.source}`);
  return out;
}

let root: string;
let web: WebService;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "tomo-audience-web-"));
  mkdirSync(join(root, "assets"));
  writeFileSync(join(root, "assets", "index.html"), "<!doctype html>");
  const data = { catalog: () => ({ sessions: [], ownerId: "o".repeat(43), setupRequired: false }), agentName: () => "Tomo", locale: () => undefined,
    shelfDeletable: () => true, todosWritable: () => true, config: { mcp: async () => ({ fingerprints: {} }) } } as unknown as WebData;
  const epoch = randomUUID();
  const rpc = async (input: { method: string }) => (input.method === "epoch" ? epoch : input.method === "snapshot" ? { snapshot: { epoch }, replay: null } : {});
  web = await startWebService({ data, rpc, assetsDir: join(root, "assets"), uploadsDir: join(root, "uploads"), uploadKinds: { images: true, files: true } });
});
afterEach(async () => { await web.close(); rmSync(root, { recursive: true, force: true }); });

describe("mechanism web-route: the web UI's readers", () => {
  it("every GET route is behind the login (a new reader gets a gate that needs it, or a row here)", () => {
    const reads = ROUTES.filter((route) => route.method === "GET");
    expect(reads.length).toBeGreaterThan(40);
    expect(reads.filter((route) => !LOGIN_GATES.has(route.gate)).map((route) => String(route.path))).toEqual([]);
  });

  it("every route but pairing refuses a request without the owner's login: a read with 401 (a file route may be turned away at the front door, 403), anything else with 401, 403 or 405", async () => {
    const served: string[] = [];
    for (const route of ROUTES.filter((r) => r.gate !== "pair")) {
      const path = samplePath(route.path);
      for (const method of ([] as string[]).concat(route.method).map((m) => (m === "*" ? "GET" : m))) {
        const status = (await web.call(path, { method, headers: { cookie: undefined } })).status;
        if (!(method === "GET" ? [401, 403] : [401, 403, 405]).includes(status)) served.push(`${method} ${path}: ${status}`);
      }
    }
    expect(served).toEqual([]);
    expect(ROUTES.length).toBeGreaterThan(90);
  });

  it("so no column of the matrix is checked here: the web's cells are declared, each with this test as the reason", () => {
    const cells = rowsOf("web-route").flatMap((row) => AUDIENCE_IDS.map((audience) => row.cells[audience]));
    expect(cells.length).toBeGreaterThan(0);
    expect(cells.filter((cell) => !/^(declared-only: denied: .*audience-matrix-web\.test\.ts|n\/a: )/.test(cell))).toEqual([]);
  });
});
