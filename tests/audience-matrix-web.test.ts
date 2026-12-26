import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { WebData } from "../src/web/data.js";
import { ROUTES } from "../src/web/api/routes.js";
import { startWebService, type WebService } from "./helpers/web-http.js";
import { AUDIENCE_IDS, expectedOf, isChecked, rowsOf } from "./helpers/audience-matrix.js";

// The audience matrix's `web-route` mechanism: everything the web UI reads
// (the feed, a conversation's history, the Tasks rail, files) is behind the
// owner's login, whichever session it belongs to. Only the owner reads the
// browser, so for every column the outlet reaches nobody else.

/** Gates that serve a GET only behind the login cookie (http.ts: every gate but `pair` runs after it). */
const LOGIN_GATES = new Set(["read", "owner-read", "stream", "bootstrap"]);

const SESSION = "s".repeat(43);
const HASH = "a".repeat(32);
/** A path for one route of each kind of reader: the feed, a history, its files, a task's record, the Shelf, memory. */
const SAMPLES = [
  "/api/v1/events",
  "/api/v1/sessions",
  `/api/v1/sessions/${SESSION}/messages`,
  `/api/v1/sessions/${SESSION}/media`,
  `/api/v1/sessions/${SESSION}/outgoing/${HASH}`,
  `/api/v1/sessions/${SESSION}/tasks/a1/transcript`,
  "/api/v1/subsessions",
  `/api/v1/subsessions/s1/attachments/${HASH}`,
  "/api/v1/shelf",
  "/api/v1/memory/file",
  "/api/v1/settings",
  "/api/v1/group-policies",
];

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

  it("each sampled reader refuses a request without the owner's login", async () => {
    for (const path of SAMPLES) {
      const served = ROUTES.some((route) => route.method === "GET" && (typeof route.path === "string" ? route.path === path : route.path.test(path)));
      expect(served, `${path} is not a route any more: pick another sample`).toBe(true);
      // 401 at the login; a file route may be turned away at the front door first (403).
      expect([401, 403], path).toContain((await web.call(path, { headers: { cookie: undefined } })).status);
    }
    expect((await web.call("/api/v1/bootstrap", { headers: { cookie: undefined } })).status).toBe(401);
  });

  it("so for every column of the matrix, the readers reach only the owner", () => {
    const wrong: string[] = [];
    for (const row of rowsOf("web-route")) {
      for (const audience of AUDIENCE_IDS) {
        const cell = row.cells[audience];
        if (isChecked(cell) && expectedOf(cell) !== "denied") wrong.push(`${row.id} × ${audience}: the login lets only the owner read, so it is denied`);
      }
    }
    expect(wrong).toEqual([]);
  });
});
