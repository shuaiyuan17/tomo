import { afterEach, beforeEach, expect, it } from "vitest";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { WebSupervisor } from "../src/web/supervisor.js";
import { WebChannel, WebNotServing } from "../src/channels/web.js";
import { ChannelStartRetrying } from "../src/channels/types.js";
import type { WebBootstrap } from "../src/web/protocol.js";
import { startWebProcess, webAssetsFixture } from "./helpers/web-process.js";
import { WEB_ASSETS_MISSING, WEB_PORT_IN_USE, WEB_TOKEN_UNUSABLE } from "../src/startup-errors.js";

let root: string;
let channel: WebChannel;
let supervisor: WebSupervisor;
const owner = { name: "owner", telegram: ["test-owner"], imessage: [] as string[] };
const headers = { "x-tomo-request": "1", "sec-fetch-site": "same-origin" };
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tomo-web-process-"));
  channel = new WebChannel(owner); channel.onMessage(async () => true);
});
afterEach(async () => { await supervisor?.stop(); await channel.stop(); rmSync(root, { recursive: true, force: true }); });
function options() { return { tomoHome: root, owner, sessionsDir: join(root, "sessions"), sdkSessionsDir: join(root, "sdk"), port: 0, assetsDir: webAssetsFixture(root) }; }

it("fails closed without blocking its channel when the token cannot be persisted", async () => {
  mkdirSync(join(root, "web-token"));
  supervisor = new WebSupervisor(channel, options(), { maxRestarts: 0 });
  channel.attach(supervisor);
  // Settles at once, as a retrying start (never fatal to the daemon's start), not as up.
  const err = await channel.start().then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(WebNotServing);
  expect(err).toBeInstanceOf(ChannelStartRetrying);
  expect(err).toMatchObject({ lastError: WEB_TOKEN_UNUSABLE });
  expect(supervisor.status().port).toBeNull();
});

it("starts again after a completed stop and reuses its access token", async () => {
  supervisor = new WebSupervisor(channel, options());
  await supervisor.start();
  const pid = supervisor.status().pid;
  const token = readFileSync(join(root, "web-token"), "utf8");
  await supervisor.stop(); await supervisor.start();
  expect(supervisor.status().pid).toBeTypeOf("number");
  expect(supervisor.status().pid).not.toBe(pid);
  expect(supervisor.status().port).toBeTypeOf("number");
  expect(readFileSync(join(root, "web-token"), "utf8")).toBe(token);
});

it("keeps receipts and replay across a real web process crash/restart", async () => {
  supervisor = new WebSupervisor(channel, options());
  channel.attach(supervisor); await channel.start();
  expect(supervisor.status().port).toBeTypeOf("number");
  const requestId = randomUUID(); await channel.receive({ requestId, text: "accepted" });
  await channel.send({ chatId: requestId, text: "queued block" });
  const previous = supervisor.status().pid!;
  process.kill(previous, "SIGKILL");
  await expect.poll(() => supervisor.status().pid, { timeout: 6_000 }).not.toBe(previous);
  await expect.poll(() => supervisor.status().port, { timeout: 6_000 }).toBeTypeOf("number");
  const response = await fetch(`http://127.0.0.1:${supervisor.status().port}/api/v1/bootstrap?t=${readFileSync(join(root, "web-token"), "utf8").trim()}`, { headers });
  expect(response.status).toBe(200);
  const bootstrap = await response.json() as WebBootstrap;
  expect(bootstrap.epoch).toBe(channel.events.epoch);
  expect(bootstrap.blocks[0].text).toBe("queued block");
  expect(bootstrap.requests[0].requestId).toBe(requestId);
  const cookie = response.headers.get("set-cookie")!.split(";")[0];
  const message = await fetch(`http://127.0.0.1:${supervisor.status().port}/api/v1/messages`, { method: "POST",
    headers: { ...headers, cookie, origin: `http://127.0.0.1:${supervisor.status().port}`,
      "content-type": "application/json", "x-tomo-csrf": bootstrap.csrfToken, "x-tomo-epoch": randomUUID() },
    body: JSON.stringify({ requestId: randomUUID(), text: "stale browser" }) });
  expect(message.status).toBe(409);
  expect(await message.json()).toEqual({ error: "epoch_changed" });
}, 12_000);

it("reports an occupied port at error level and comes up once the port is free", async () => {
  const occupied = createServer();
  await new Promise<void>((resolve) => occupied.listen(0, "127.0.0.1", resolve));
  const port = (occupied.address() as { port: number }).port;
  const diagnostic: Array<[string, string | undefined]> = [];
  let open = true;
  try {
    supervisor = new WebSupervisor(channel, { ...options(), port, diagnostic: (text, level) => diagnostic.push([text, level]) },
      { baseBackoffMs: 100, maxBackoffMs: 200 });
    await expect(supervisor.start()).resolves.toBeUndefined();
    expect(supervisor.status().port).toBeNull();
    expect(diagnostic).toContainEqual(["Web UI port is in use; choose another web.port and restart.", "error"]);
    await expect.poll(() => supervisor.status().state, { timeout: 2_000 }).toBe("backoff");
    expect(supervisor.isServing()).toBe(false);
    await new Promise<void>((resolve) => occupied.close(() => resolve())); open = false;
    await expect.poll(() => supervisor.status().port, { timeout: 5_000 }).toBe(port);
    expect(supervisor.status().state).toBe("running");
    expect(supervisor.isServing()).toBe(true);
    // One error line for the whole outage, however many retries it took.
    expect(diagnostic.filter(([text, level]) => level === "error" && text.includes("port is in use"))).toHaveLength(1);
  } finally { if (open) await new Promise<void>((resolve) => occupied.close(() => resolve())); }
}, 10_000);

it("does not come up without the built UI: the real web process says so, and the channel is not reported up", async () => {
  const assetsDir = join(root, "no-assets");
  mkdirSync(assetsDir);
  const diagnostic: Array<[string, string | undefined]> = [];
  supervisor = new WebSupervisor(channel, { ...options(), assetsDir, diagnostic: (text, level) => diagnostic.push([text, level]) }, { maxRestarts: 0 });
  channel.attach(supervisor);
  await expect(channel.start()).rejects.toMatchObject({ name: "WebNotServing", lastError: WEB_ASSETS_MISSING });
  expect(supervisor.isServing()).toBe(false);
  expect(supervisor.status()).toMatchObject({ port: null, lastError: WEB_ASSETS_MISSING });
  expect(diagnostic.filter(([text, level]) => level === "error" && text.includes("files are missing"))).toHaveLength(1);
}, 10_000);

it.each([
  ["port_in_use", WEB_PORT_IN_USE, "Web UI port is in use; choose another web.port and restart.", "error"],
  ["assets_missing", WEB_ASSETS_MISSING, "Web UI files are missing from this install (dist/web-assets/index.html); reinstall Tomo, or run `npm run build` in a source checkout.", "error"],
  ["token_unusable", WEB_TOKEN_UNUSABLE, "Web UI access token (web-token) cannot be read or written; fix the file and restart.", "error"],
  ["something_else", "child reported a startup failure", "Web UI could not start.", "warn"],
])("a start the web process reports failed with %s: the failure named, and the operator's line for it", async (reason, lastError, line, level) => {
  const childPath = join(root, "fails.cjs");
  writeFileSync(childPath, `
    process.on("message", (m) => {
      if (m.type === "ping") process.send({ type: "pong" });
      if (m.type === "init") { process.send({ type: "failed", reason: ${JSON.stringify(reason)} }); process.exit(1); }
    });`);
  const diagnostic: Array<[string, string | undefined]> = [];
  supervisor = new WebSupervisor(channel, { ...options(), diagnostic: (text, level) => diagnostic.push([text, level]) }, { childPath, startupMs: 5_000, heartbeatMs: 1_000, maxRestarts: 0 });
  await supervisor.start();
  expect(supervisor.status().lastError).toBe(lastError);
  expect(diagnostic).toContainEqual([line, level]);
}, 10_000);

it("whenServing waits through a failed start for the next ready", async () => {
  // Fails its first start, as a busy port does, and is ready on the next: no real port involved.
  const childPath = join(root, "second-time.cjs");
  const marker = join(root, "tried-once");
  writeFileSync(childPath, `
    const fs = require("node:fs");
    process.on("message", (m) => {
      if (m.type === "ping") process.send({ type: "pong" });
      if (m.type !== "init") return;
      if (!fs.existsSync(${JSON.stringify(marker)})) { fs.writeFileSync(${JSON.stringify(marker)}, ""); process.send({ type: "failed", reason: "port_in_use" }); process.exit(1); }
      process.send({ type: "ready", port: 9465, accessToken: "tomo_web_" + "a".repeat(64) });
    });`);
  supervisor = new WebSupervisor(channel, options(), { childPath, startupMs: 5_000, heartbeatMs: 1_000, baseBackoffMs: 50, maxBackoffMs: 100 });
  await supervisor.start();
  expect(supervisor.isServing()).toBe(false);
  expect(supervisor.status().lastError).toBe(WEB_PORT_IN_USE);
  await supervisor.whenServing();
  expect(supervisor.isServing()).toBe(true);
  await expect(supervisor.whenServing()).resolves.toBeUndefined();
}, 10_000);

it("hands the child the daemon's HOME, so its homedir() is not the account's", async () => {
  // Under the test setup that HOME is a throwaway one; without it in the
  // child's env, homedir() there would fall back to the real home.
  const childPath = join(root, "home.cjs");
  const seen = join(root, "child-home");
  writeFileSync(childPath, `
    require("node:fs").writeFileSync(${JSON.stringify(seen)}, require("node:os").homedir());
    process.on("message", (m) => {
      if (m.type === "init") process.send({ type: "ready", port: 9465, accessToken: "tomo_web_" + "a".repeat(64) });
      if (m.type === "ping") process.send({ type: "pong" });
    });`);
  supervisor = new WebSupervisor(channel, options(), { childPath, startupMs: 2_000, heartbeatMs: 1_000 });
  await supervisor.start();
  await expect.poll(() => supervisor.status().state, { timeout: 5_000 }).toBe("running");
  expect(readFileSync(seen, "utf8")).toBe(homedir());
  expect(homedir()).not.toBe(userInfo().homedir);
}, 10_000);

it("reaps a process whose event loop hangs after it reports ready", async () => {
  const childPath = join(root, "blocked.cjs");
  writeFileSync(childPath, "process.on('message', (m) => { if (m.type === 'init') { process.send({type:'ready', port:9465, accessToken:'tomo_web_'+'a'.repeat(64)}); setTimeout(() => { for (;;) {} }, 10); } });");
  supervisor = new WebSupervisor(channel, options(), { childPath, startupMs: 1000, heartbeatMs: 50, maxRestarts: 0, loadPerCpu: () => 0 });
  await supervisor.start();
  expect(supervisor.status().pid).toBeTypeOf("number");
  await expect.poll(() => supervisor.status().pid, { timeout: 2000 }).toBeNull();
});

it("an MCP reconnect while the owner's turn runs is a 409, never a reconnect under the turn", async () => {
  let outcome: "busy" | "reconnected" = "busy";
  const asked: string[] = [];
  const child = await startWebProcess(channel, { ...options(), mcpReconnect: async (server) => { asked.push(server); return outcome; } });
  supervisor = child.supervisor;
  await child.bootstrap();
  const post = () => child.post("/api/v1/mcp/reconnect", { server: "docs" });
  expect(await post()).toEqual({ status: 409, body: JSON.stringify({ error: "session_busy" }) });
  outcome = "reconnected";
  expect(await post()).toEqual({ status: 200, body: JSON.stringify({ outcome: "reconnected" }) });
  expect(asked).toEqual(["docs", "docs"]);
}, 12_000);

it("hands an added MCP entry to the daemon, which writes config.json", async () => {
  const edits: unknown[] = [];
  const child = await startWebProcess(channel, { ...options(), mcpEdit: (edit) => { edits.push(edit); return { ok: true, names: ["notes"] }; } });
  supervisor = child.supervisor;
  await child.bootstrap();
  expect(await child.post("/api/v1/mcp/servers", { servers: { notes: { command: "notes-mcp" } }, confirm: true }))
    .toEqual({ status: 200, body: JSON.stringify({ ok: true, names: ["notes"] }) });
  expect(edits).toEqual([{ op: "add", servers: { notes: { command: "notes-mcp" } } }]);
}, 12_000);

it("the group permissions go to the daemon by the group's browser id, and its answer comes back with every problem", async () => {
  const asked: unknown[] = [];
  const problem = { code: "path_closed", settings: ["files.read"] as ["files.read"], path: "~/x", message: "files.read: ~/x is closed" };
  const child = await startWebProcess(channel, { ...options(), groupPolicyPage: {
    view: async () => ({ readable: true, inForce: true, problems: [], groups: [], servers: [] }),
    save: (id, input) => { asked.push([id, input]); return { ok: false, error: "invalid", problems: [problem] }; },
    move: (id, input) => { asked.push([id, input]); return { ok: true, inForce: true }; } } });
  supervisor = child.supervisor;
  await child.bootstrap();
  const id = "g".repeat(43), rev = "a".repeat(32);
  expect(await child.post(`/api/v1/group-policies/${id}/move`, { rev, move: rev, confirm: true })).toEqual({ status: 200, body: JSON.stringify({ ok: true, inForce: true }) });
  const saved = await fetch(`${child.base}/api/v1/group-policies/${id}`, { method: "PATCH", headers: { ...child.headers(), origin: child.base, "content-type": "application/json" },
    body: JSON.stringify({ rev, entry: { files: { read: ["~/x"] } }, accepted: [], confirm: true }) });
  expect(await saved.json()).toEqual({ ok: false, error: "invalid", problems: [problem] });
  expect(asked).toEqual([[id, { rev, move: rev }], [id, { rev, entry: { files: { read: ["~/x"] } }, accepted: [] }]]);
}, 12_000);

it("the Settings go to the daemon one key at a time, and a malformed save or unknown key never reaches it", async () => {
  const asked: unknown[] = [];
  const setting = { key: "steering", value: false, running: true, apply: "restart", pending: true } as const;
  const child = await startWebProcess(channel, { ...options(), settings: {
    view: () => ({ ok: true, settings: [setting] }),
    save: (key, value, from) => { asked.push([key, value, from]); return { ok: true, setting }; } } });
  supervisor = child.supervisor;
  await child.bootstrap();
  const read = await fetch(`${child.base}/api/v1/settings`, { headers: { ...child.headers(), origin: child.base } });
  expect(await read.json()).toEqual({ ok: true, settings: [setting] });
  const patch = (path: string, body: unknown) => fetch(`${child.base}/api/v1/settings/${path}`, { method: "PATCH", headers: { ...child.headers(), origin: child.base, "content-type": "application/json" },
    body: JSON.stringify(body) });
  expect(await (await patch("steering", { value: false, from: true, confirm: true })).json()).toEqual({ ok: true, setting });
  expect((await patch("steering", { value: false, from: true })).status).toBe(400);
  expect((await patch("steering", { value: { nested: 1 }, from: true, confirm: true })).status).toBe(400);
  expect((await patch("telegramToken", { value: "x", from: null, confirm: true })).status).toBe(404);
  expect((await patch("owner", { value: "x", from: null, confirm: true })).status).toBe(404);
  expect(asked).toEqual([["steering", false, true]]);
}, 12_000);

it("a restart while the owner's turn runs is a 409; otherwise the daemon restarts", async () => {
  let outcome: "busy" | "restarting" = "busy";
  let asked = 0;
  const child = await startWebProcess(channel, { ...options(), restart: () => { asked += 1; return outcome; } });
  supervisor = child.supervisor;
  await child.bootstrap();
  const post = () => child.post("/api/v1/restart", { confirm: true });
  expect(await post()).toEqual({ status: 409, body: JSON.stringify({ error: "session_busy" }) });
  outcome = "restarting";
  expect(await post()).toEqual({ status: 200, body: JSON.stringify({ outcome: "restarting" }) });
  expect(asked).toBe(2);
}, 12_000);

it("the Skills page reads the owner's live session through the daemon, and the workspace folder without one", async () => {
  const workspaceDir = join(root, "workspace");
  mkdirSync(join(workspaceDir, ".claude", "skills", "from-disk"), { recursive: true });
  writeFileSync(join(workspaceDir, ".claude", "skills", "from-disk", "SKILL.md"), "---\nname: from-disk\ndescription: On disk.\n---\n");
  let live: Awaited<ReturnType<NonNullable<Parameters<typeof startWebProcess>[1]["skills"]>>> = {
    truncated: false, skills: [{ name: "demo-plugin:plug-skill", description: "From a plugin.", plugin: "demo-plugin" }] };
  const child = await startWebProcess(channel, { ...options(), workspaceDir, skills: async () => live });
  supervisor = child.supervisor;
  await child.bootstrap();
  const read = async () => (await fetch(`${child.base}/api/v1/skills`, { headers: child.headers() })).json();
  const folder = join(workspaceDir, ".claude", "skills") + "/";
  expect(await read()).toEqual({ source: "live", noLive: null, truncated: false, folder, skills: [{ name: "demo-plugin:plug-skill", description: "From a plugin.", plugin: "demo-plugin" }] });
  for (const [none, noLive] of [[undefined, "no-session"], [null, "no-answer"]] as const) {
    live = none;
    expect(await read()).toEqual({ source: "disk", noLive, truncated: false, folder, skills: [{ name: "from-disk", description: "On disk.", plugin: null }] });
  }
}, 12_000);
