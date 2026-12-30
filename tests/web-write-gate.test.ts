import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { deflateSync, crc32 } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HttpDependencies } from "../src/web/http.js";
import type { WebData } from "../src/web/data.js";
import type { TakeoverHost } from "../src/web/takeover.js";
import { ROUTES as ROUTE_TABLE } from "../src/web/api/routes.js";
import type { Route as TableRoute } from "../src/web/api/route.js";
import { startWebService, type Headers, type WebService } from "./helpers/web-http.js";

/**
 * What every write route answers, for every combination of what can be wrong
 * with a request. "Not the owner" is a Tomo with no owner conversation: the
 * login is the owner's own, so there is no other account to be logged in as.
 * What a signed-in page may aim at (only the owner's conversation) is
 * `foreign`, below.
 */
const OWNER = "o".repeat(43);
const GROUP = "g".repeat(43);
const SPACE = "c".repeat(43);
const EPOCH = randomUUID();
const ID = randomUUID();
const REV = "a".repeat(32);

function png(): string {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const head = Buffer.alloc(13); head.writeUInt32BE(1, 0); head.writeUInt32BE(1, 4); head.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", head), chunk("IDAT", deflateSync(Buffer.alloc(5))), chunk("IEND", Buffer.alloc(0))]).toString("base64");
}

/** What a route checks after the login and Origin, in its own order: the first one to fail names the refusal. */
type Check = "csrf" | "epoch" | "epoch-shape" | "owner" | "body";
interface Route { method: string; path: string; body: unknown; checks: Check[]; bytes?: true }
const FULL: Check[] = ["csrf", "epoch", "owner", "body"];
const LIKE_A_MESSAGE: Check[] = ["csrf", "body", "owner", "epoch-shape"];
const confirm = true;
const ROUTES: Record<string, Route> = {
  "change a cron job": { method: "PATCH", path: "/cron/job-1", body: { revision: "a".repeat(64), confirm, enabled: false }, checks: FULL },
  "delete a cron job": { method: "DELETE", path: "/cron/job-1", body: { revision: "a".repeat(64), confirm }, checks: FULL },
  "edit a cron job": { method: "PATCH", path: "/cron/job-1", body: { revision: "a".repeat(64), confirm, name: "Renamed" }, checks: FULL },
  "add a cron job": { method: "POST", path: "/cron", body: { confirm, name: "New", message: "Hello", schedule: { kind: "every", everyMs: 3_600_000 } }, checks: FULL },
  "home snapshot": { method: "POST", path: "/home/snapshot", body: { requestId: ID, revision: "r1", png: png() }, checks: FULL },
  "save a persona file": { method: "PUT", path: "/persona/SOUL.md", body: { content: "soul", rev: null, confirm }, checks: FULL },
  "voice": { method: "POST", path: "/voice", body: { language: "en-US", confirm }, checks: FULL },
  "reconnect an MCP server": { method: "POST", path: "/mcp/reconnect", body: { server: "docs" }, checks: FULL },
  "MCP sign-in": { method: "POST", path: "/mcp/login", body: { server: "docs" }, checks: FULL },
  "finish an MCP sign-in": { method: "POST", path: "/mcp/login/complete", body: { redirect: "http://localhost/cb?code=1" }, checks: FULL },
  "add an MCP server": { method: "POST", path: "/mcp/servers", body: { servers: { docs: {} }, confirm }, checks: FULL },
  "turn an MCP server off": { method: "PATCH", path: "/mcp/servers/docs", body: { enabled: false, rev: REV, confirm }, checks: FULL },
  "remove an MCP server": { method: "DELETE", path: "/mcp/servers/docs", body: { rev: REV, confirm }, checks: FULL },
  "save a group's permissions": { method: "PATCH", path: `/group-policies/${GROUP}`, body: { rev: REV, entry: {}, accepted: [], confirm }, checks: FULL },
  "move a group's permissions": { method: "POST", path: `/group-policies/${GROUP}/move`, body: { rev: REV, move: REV, confirm }, checks: FULL },
  "register a phone for notifications": { method: "PUT", path: "/push/device", body: { token: "ab".repeat(32), env: "production", kid: "0011223344556677", key: `${"A".repeat(43)}=` }, checks: FULL },
  "forget a phone": { method: "DELETE", path: "/push/device", body: { token: "ab".repeat(32) }, checks: FULL },
  "say the page is in use": { method: "POST", path: "/presence", body: { page: "00000000-0000-4000-8000-000000000001", active: true }, checks: FULL },
  "restart": { method: "POST", path: "/restart", body: { confirm }, checks: FULL },
  "delete a shelf file": { method: "DELETE", path: "/shelf/file", body: { name: "a.md", updatedAt: 1, confirm }, checks: FULL },
  "delete an empty shelf folder": { method: "DELETE", path: "/shelf/folder", body: { name: "Trip", confirm }, checks: FULL },
  "make a shelf folder again": { method: "POST", path: "/shelf/folder", body: { name: "Trip" }, checks: FULL },
  "put a shelf file back": { method: "POST", path: "/shelf/restore", body: { id: `${"1".repeat(13)}-${"a".repeat(16)}` }, checks: FULL },
  "close a todo": { method: "POST", path: "/todos/t-1/resolve", body: { action: "done", updatedAt: 1 }, checks: FULL },
  "reopen a todo": { method: "POST", path: "/todos/t-1/reopen", body: { resolvedAt: 1 }, checks: FULL },
  "pin a shelf file": { method: "PUT", path: "/shelf/pin", body: { path: "a.md", pinned: true }, checks: FULL },
  "save a setting": { method: "PATCH", path: "/settings/steering", body: { value: false, from: true, confirm }, checks: FULL },
  "answer a credential card": { method: "POST", path: `/credentials/${ID}`, body: { cancel: true }, checks: FULL },
  "take back a permission": { method: "POST", path: "/permissions/revoke", body: { grantId: "G-ABCDEF" }, checks: FULL },
  "answer a permission card": { method: "POST", path: `/permissions/${ID}`, body: { decision: "deny" }, checks: FULL },
  "pick an option of a question": { method: "POST", path: "/decisions/1/answer", body: { requestId: ID, option: 0 }, checks: FULL },
  "take over the browser": { method: "POST", path: `/takeovers/${ID}/accept`, body: {}, checks: FULL },
  "a new takeover ticket": { method: "POST", path: `/takeovers/${ID}/token`, body: {}, checks: FULL },
  "drive the taken-over tab": { method: "POST", path: `/takeovers/${ID}/input`, body: { viewer: "v".repeat(22), nav: 0, events: [{ t: "release" }] }, checks: FULL },
  "end a takeover": { method: "POST", path: `/takeovers/${ID}/finish`, body: { result: "failed" }, checks: FULL },
  "make a space": { method: "POST", path: "/spaces", body: { title: "Rewrite" }, checks: FULL },
  "rename a space or change its icon": { method: "PATCH", path: `/spaces/${SPACE}`, body: { icon: "🚀" }, checks: FULL },
  "delete a space": { method: "DELETE", path: `/spaces/${SPACE}`, body: { confirm }, checks: FULL },
  "save a space's instructions": { method: "PUT", path: `/spaces/${SPACE}/instructions`, body: { text: "Be brief.", rev: "a".repeat(16) }, checks: FULL },
  "switch the model": { method: "POST", path: "/models", body: { sessionId: OWNER, model: "opus", from: "sonnet", confirm }, checks: ["csrf", "epoch", "body", "owner"] },
  "compact": { method: "POST", path: "/compact-request", body: {}, checks: LIKE_A_MESSAGE },
  "stop the turn": { method: "POST", path: "/stop", body: {}, checks: LIKE_A_MESSAGE },
  "stop a task": { method: "POST", path: `/sessions/${OWNER}/tasks/a1/stop`, body: {}, checks: LIKE_A_MESSAGE },
  "write to a sub-session": { method: "POST", path: "/subsessions/s1/messages", body: { requestId: ID, text: "hi" }, checks: LIKE_A_MESSAGE },
  "mark a sub-session done": { method: "POST", path: "/subsessions/s1/done", body: { report: 1 }, checks: LIKE_A_MESSAGE },
  "send a message": { method: "POST", path: "/messages", body: { requestId: ID, text: "hi" }, checks: LIKE_A_MESSAGE },
  "dismiss a message": { method: "POST", path: `/messages/${ID}/dismiss`, body: {}, checks: ["csrf", "epoch-shape", "body", "owner"] },
  // The bytes are the body, read only once every check has passed.
  "upload": { method: "POST", path: `/uploads?targetId=${OWNER}`, body: "plain text", bytes: true, checks: ["csrf", "owner", "epoch"] },
  // Its body is never looked at, nor the epoch: an upload belongs to no epoch.
  "give an upload back": { method: "DELETE", path: `/uploads/${"0".repeat(32)}`, body: {}, checks: ["csrf", "owner"] },
};
const REFUSALS: Record<Check, string> = {
  csrf: "403 invalid_csrf", epoch: "409 epoch_changed", "epoch-shape": "409 epoch_required", owner: "409 owner_setup_required", body: "400 invalid_json",
};

let root: string;
let web: WebService;
let ownerId: string | null;
/** The conversations the catalog lists besides the owner's: none unless a test puts some here. */
let listed: { id: string; kind: string }[];
/** What reached past the HTTP layer: the daemon's RPCs (without the epoch read), cron changes, persona saves. */
let reached: string[];

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "tomo-web-gate-"));
  mkdirSync(join(root, "assets"));
  writeFileSync(join(root, "assets", "index.html"), "<!doctype html>");
  ownerId = OWNER; reached = []; listed = [];
  const rpc: HttpDependencies["rpc"] = async (input) => {
    if (input.method === "epoch") return EPOCH;
    if (input.method === "snapshot") return { snapshot: { epoch: EPOCH }, replay: null };
    reached.push(input.method);
    return {};
  };
  const data = {
    catalog: () => ({ sessions: listed, ownerId, setupRequired: ownerId ? false : "owner" }),
    agentName: () => "Tomo", locale: () => undefined, shelfDeletable: () => true, todosWritable: () => true,
    cron: { change: async () => { reached.push("cron"); return { ok: true }; }, edit: async () => { reached.push("cron"); return { ok: true }; },
      create: async () => { reached.push("cron"); return { ok: true }; } },
    config: { mcp: async () => ({ fingerprints: {} }) },
    persona: { write: () => { reached.push("persona"); return { name: "SOUL.md" }; } },
    resolveTodo: () => { reached.push("todos"); return {}; },
    reopenTodo: () => { reached.push("todos"); return {}; },
    shelfDelete: () => { reached.push("shelf"); return { id: "x", name: "a.md", expiresAt: 0 }; },
    shelfDeleteFolder: () => { reached.push("shelf"); },
    shelfMakeFolder: () => { reached.push("shelf"); },
    shelfRestore: async () => { reached.push("shelf"); return { name: "a.md" }; },
    shelfPin: () => { reached.push("shelf"); return ["a.md"]; },
  } as unknown as WebData;
  // Stands in for the web process's takeover host: anything it is asked counts as reaching past the gate.
  const takeover = {
    runningId: undefined,
    start: async () => { reached.push("takeover"); return { token: "t", expiresAt: 0 }; },
    ticket: () => { reached.push("takeover"); return { token: "t", expiresAt: 0 }; },
    input: () => { reached.push("takeover"); },
    finish: async () => false,
    close: () => {},
  } as unknown as TakeoverHost;
  web = await startWebService({ data, rpc, takeover, assetsDir: join(root, "assets"), uploadsDir: join(root, "uploads"), uploadKinds: { images: true, files: true } });
});
afterEach(async () => { await web.close(); rmSync(root, { recursive: true, force: true }); });

async function send(route: Route, headers: Headers = {}, body?: string): Promise<string> {
  const answer = await web.call(`/api/v1${route.path}`, { method: route.method,
    headers: { ...web.mutationHeaders(), ...(route.bytes ? { "content-type": "application/octet-stream" } : {}), ...headers },
    body: body ?? (route.bytes ? String(route.body) : JSON.stringify(route.body)) });
  return answer.status < 300 ? "ok" : `${answer.status} ${answer.json().error}`;
}

describe.each(Object.entries(ROUTES))("%s", (_name, route) => {
  it("is refused without a login, and from another origin", async () => {
    expect(await send(route, { cookie: undefined })).toBe("401 authentication_required");
    expect(await send(route, { origin: "https://elsewhere.example" })).toBe("403 invalid_origin");
    expect(await send(route, { origin: undefined })).toBe("403 origin_required");
    expect(reached).toEqual([]);
  });

  it("takes the owner's request, and for every other combination names the first check it fails", async () => {
    const wrong: string[] = [];
    let taken = 0;
    for (const csrf of [true, false]) for (const epoch of [EPOCH, randomUUID(), undefined]) for (const owner of [OWNER, null]) for (const body of [true, false]) {
      ownerId = owner; reached = [];
      const fails = (check: Check): boolean => check === "csrf" ? !csrf : check === "owner" ? !owner : check === "body" ? !body
        : check === "epoch" ? epoch !== EPOCH : epoch === undefined;
      const failed = route.checks.find(fails);
      const expected = failed ? REFUSALS[failed] : "ok";
      const actual = await send(route, { "x-tomo-epoch": epoch, ...(csrf ? {} : { "x-tomo-csrf": "x" }) }, body || route.bytes ? undefined : "{");
      const past = reached.length > 0;
      if (actual !== expected || (failed && past)) wrong.push(JSON.stringify({ csrf, epoch: epoch === EPOCH ? "current" : epoch ? "stale" : "none", owner: !!owner, body, expected, actual, past }));
      if (!failed) taken++;
    }
    expect(wrong).toEqual([]);
    expect(taken).toBeGreaterThan(0);
  });
});

it("an upload given back with no owner conversation stays where it is", async () => {
  const staged = await web.call(`/api/v1/uploads?targetId=${OWNER}`, { method: "POST", headers: { ...web.mutationHeaders(), "content-type": "application/octet-stream" }, body: "plain text" });
  expect(staged.status).toBe(201);
  const path = `/uploads/${staged.json<{ uploadId: string }>().uploadId}`;
  const route: Route = { method: "DELETE", path, body: {}, checks: [] };
  ownerId = null;
  expect(await send(route)).toBe("409 owner_setup_required");
  ownerId = OWNER;
  expect((await web.get(`/api/v1${path}`)).status).toBe(200);
  expect(await send(route)).toBe("ok");
  expect((await web.get(`/api/v1${path}`)).status).toBe(404);
});

it("only the owner's own conversation can be aimed at", async () => {
  const foreign: Route[] = [
    { ...ROUTES["switch the model"]!, body: { sessionId: GROUP, model: "opus", from: "sonnet", confirm } },
    { ...ROUTES["stop a task"]!, path: `/sessions/${GROUP}/tasks/a1/stop` },
    { ...ROUTES["send a message"]!, body: { requestId: ID, text: "hi", targetId: GROUP } },
    // Not one of the owner's spaces (the catalog lists none here).
    { ...ROUTES["send a message"]!, body: { requestId: ID, text: "hi", targetId: SPACE } },
    { ...ROUTES["stop the turn"]!, body: { sessionId: GROUP } },
    { ...ROUTES["upload"]!, path: `/uploads?targetId=${GROUP}` },
  ];
  for (const route of foreign) expect(await send(route)).toBe("403 owner_dm_only");
  expect(reached).toEqual([]);
});

it("Stop reaches a space or a group the catalog lists by its id, and no other kind of conversation", async () => {
  const TASK = "t".repeat(43), DM = "d".repeat(43);
  listed = [{ id: SPACE, kind: "space" }, { id: GROUP, kind: "group" }, { id: TASK, kind: "task" }, { id: DM, kind: "dm" }];
  expect(await send({ ...ROUTES["stop the turn"]!, body: { sessionId: SPACE } })).toBe("ok");
  expect(await send({ ...ROUTES["stop the turn"]!, body: { sessionId: GROUP } })).toBe("ok");
  expect(await send({ ...ROUTES["stop the turn"]!, body: { sessionId: TASK } })).toBe("403 owner_dm_only");
  expect(await send({ ...ROUTES["stop the turn"]!, body: { sessionId: DM } })).toBe("403 owner_dm_only");
  expect(reached).toEqual(["stop", "stop"]);
});

it("Stop still takes a body with fields it does not know, as it did before spaces", async () => {
  expect(await send({ ...ROUTES["stop the turn"]!, body: { reason: "user" } })).toBe("ok");
});

describe("the route table (src/web/api/routes.ts)", () => {
  const pathOf = (row: Route) => `/api/v1${row.path.split("?")[0]}`;
  const methods = (route: TableRoute) => route.method === "*" ? ["*"] : typeof route.method === "string" ? [route.method] : [...route.method];
  const writes = ROUTE_TABLE.filter((route) => route.method !== "GET" && route.gate !== "pair");

  it("serves each row here by exactly one route, which names a write's gate", () => {
    for (const [name, row] of Object.entries(ROUTES)) {
      const serving = ROUTE_TABLE.filter((route) => methods(route).includes(row.method)
        && (typeof route.path === "string" ? route.path === pathOf(row) : route.path.test(pathOf(row))));
      expect(serving.map((route) => route.gate), name).toHaveLength(1);
      // The table's `owner` gate is the whole of ownerWrite before anything else.
      if (serving[0]!.gate === "owner") expect(row.checks, name).toEqual(FULL);
      else expect([serving[0]!.gate, row.checks[0]], name).toEqual(["csrf", "csrf"]);
    }
  });

  it("has a row here for every write it lists, by each of its methods", () => {
    const missing = writes.flatMap((route) => methods(route).filter((method) => !Object.values(ROUTES).some((row) => row.method === method
      && (typeof route.path === "string" ? route.path === pathOf(row) : route.path.test(pathOf(row))))).map((method) => `${method} ${String(route.path)}`));
    expect(missing).toEqual([]);
    expect(writes.length).toBeGreaterThan(0);
  });
});
