import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { deflateSync, crc32 } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HttpDependencies } from "../src/web/http.js";
import type { WebData } from "../src/web/data.js";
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
  "restart": { method: "POST", path: "/restart", body: { confirm }, checks: FULL },
  "save a setting": { method: "PATCH", path: "/settings/steering", body: { value: false, from: true, confirm }, checks: FULL },
  "answer a credential card": { method: "POST", path: `/credentials/${ID}`, body: { cancel: true }, checks: FULL },
  "take back a permission": { method: "POST", path: "/permissions/revoke", body: { grantId: "G-ABCDEF" }, checks: FULL },
  "answer a permission card": { method: "POST", path: `/permissions/${ID}`, body: { decision: "deny" }, checks: FULL },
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
/** What reached past the HTTP layer: the daemon's RPCs (without the epoch read), cron changes, persona saves. */
let reached: string[];

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "tomo-web-gate-"));
  mkdirSync(join(root, "assets"));
  writeFileSync(join(root, "assets", "index.html"), "<!doctype html>");
  ownerId = OWNER; reached = [];
  const rpc: HttpDependencies["rpc"] = async (input) => {
    if (input.method === "epoch") return EPOCH;
    if (input.method === "snapshot") return { snapshot: { epoch: EPOCH }, replay: null };
    reached.push(input.method);
    return {};
  };
  const data = {
    catalog: () => ({ sessions: [], ownerId, setupRequired: ownerId ? false : "owner" }),
    agentName: () => "Tomo", locale: () => undefined,
    cron: { change: async () => { reached.push("cron"); return { ok: true }; }, edit: async () => { reached.push("cron"); return { ok: true }; },
      create: async () => { reached.push("cron"); return { ok: true }; } },
    config: { mcp: async () => ({ fingerprints: {} }) },
    persona: { write: () => { reached.push("persona"); return { name: "SOUL.md" }; } },
  } as unknown as WebData;
  web = await startWebService({ data, rpc, assetsDir: join(root, "assets"), uploadsDir: join(root, "uploads"), uploadKinds: { images: true, files: true } });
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
    { ...ROUTES["upload"]!, path: `/uploads?targetId=${GROUP}` },
  ];
  for (const route of foreign) expect(await send(route)).toBe("403 owner_dm_only");
  expect(reached).toEqual([]);
});

// A reminder, not a proof: it counts the branches of the one chain the writes are in.
it("a write branch added to http.ts's chain needs a row here", () => {
  const source = readFileSync(new URL("../src/web/http.ts", import.meta.url), "utf8");
  const branches = source.split(/\n {6}\} else if \(/).slice(1).map((part) => part.slice(0, part.indexOf(") {\n")));
  // MCP sign-in (2), MCP servers (3), group permissions (2) and cron changes (3: pause, edit, delete) share a branch each.
  expect(branches.length + 1 + 2 + 1 + 2).toBe(Object.keys(ROUTES).length);
});
