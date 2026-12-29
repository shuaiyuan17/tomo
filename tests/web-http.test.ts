import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { startWebHttp } from "../src/web/http.js";
import { WebData } from "../src/web/data.js";
import { SessionStore } from "../src/sessions/store.js";
import { WebChannel } from "../src/channels/web.js";
import { webSessionId } from "../src/web/owner.js";
import { checkRequest, CsrfTokens } from "../src/web/security.js";
import type { WebBootstrap, WebStopResult } from "../src/web/protocol.js";
import { request, type IncomingMessage } from "node:http";
import { OutgoingMediaStore, outgoingImagesDir } from "../src/web/outgoing-media.js";
import { API_HEADERS, channelRpc, startWebService, WEB_TEST_TOKEN, type Headers, type WebService } from "./helpers/web-http.js";
import { MAX_BUFFER_BYTES } from "../src/web/protocol.js";
import type { MessageHandler } from "../src/channels/types.js";

let root: string;
let web: WebService;
let channel: WebChannel;
let handoff: ReturnType<typeof vi.fn<MessageHandler>>;
/** Every write RPC that reached the daemon (one carrying the page's epoch): a refused write must send none. The cron and upload routes write without an RPC, so for them only the response guards the refusal. */
let writeRpcs: string[];
let bootstrap: WebBootstrap;
let snapshots = 0;
const accessToken = WEB_TEST_TOKEN;
const externalOrigin = "https://test-node.test-tailnet.ts.net";
let now: number;

const call = (path: string, options?: { method?: string; headers?: Headers; body?: string }) => web.call(path, options);
const mutationHeaders = (): Headers => web.mutationHeaders();

beforeEach(async () => {
  now = Date.now(); writeRpcs = [];
  root = mkdtempSync(join(tmpdir(), "tomo-web-http-"));
  const sessionsDir = join(root, "sessions"); const sdkSessionsDir = join(root, "sdk");
  const assetsDir = join(root, "assets"); mkdirSync(join(assetsDir, "assets"), { recursive: true });
  writeFileSync(join(assetsDir, "index.html"), "<!doctype html><title>Tomo</title>");
  for (const icon of ["favicon.svg", "favicon.ico", "apple-touch-icon.png", "icon-192.png", "icon-512.png", "manifest.webmanifest"]) writeFileSync(join(assetsDir, icon), icon);
  writeFileSync(join(assetsDir, "assets", "app-test.js"), "export {};");
  const owner = { name: "owner", telegram: ["test-owner"], imessage: [] as string[] };
  const store = new SessionStore(sessionsDir, 20, sdkSessionsDir);
  store.touchSession("telegram:-1"); store.setChatTitle("telegram:-1", "Test group");
  store.append("telegram:-1", { role: "user", content: "Group history", timestamp: Date.now(), channel: "telegram" });
  store.touchSession("dm:peer");
  channel = new WebChannel(owner); handoff = vi.fn(async () => true); channel.onMessage(handoff);
  web = await startWebService({ accessToken, externalOrigin, now: () => now, assetsDir, uploadsDir: join(root, "uploads"),
    data: new WebData({ sessionsDir, sdkSessionsDir, owner, cronDbPath: join(root, "jobs.json") }),
    subscribe: (fn) => channel.events.subscribe(fn), rpc: async (input) => {
      if ("epoch" in input) writeRpcs.push(input.method);
      if (input.method === "epoch") return channel.events.epoch;
      if (input.method === "message") return channel.receive(input.input);
      if (input.method === "request") return channel.request(input.requestId);
      if (input.method === "dismiss") return channel.resolveInterrupted(input.requestId, "dismissed");
      if (input.method === "compact") return channel.requestCompact();
      if (input.method === "stop") return channel.stopOwnerTurn(input.sessionId);
      if (input.method === "task-action") return channel.taskAction(input.sessionId, input.taskId, input.action);
      if (input.method === "task") return channel.task(input.sessionId, input.taskId, input.output);
      if (input.method === "usage") return channel.usage(input.refresh);
      if (input.method === "voice") return channel.voiceSettings();
      if (input.method === "voice-language") return channel.setVoiceLanguage(input.language);
      const asked = (of: { groups?: true; projects?: true }) => ({ ...(of.groups ? { groups: true } : {}), ...(of.projects ? { projects: true } : {}) });
      if (input.method === "subsessions") return channel.subsessionList(input.query, asked(input));
      if (input.method === "subsession") return channel.subsession(input.id, asked(input));
      if (input.method === "subsession-message") return channel.messageSubsession(input.id, input.input, asked(input));
      if (input.method === "subsession-done") return channel.markSubsessionDone(input.id, input.input, asked(input));
      snapshots++;
      return { snapshot: channel.snapshot(), replay: input.method === "snapshot" && input.cursor ? channel.events.after(input.cursor) : null };
    } });
  bootstrap = web.boot;
});
afterEach(async () => { vi.unstubAllGlobals(); await web?.close(); await channel?.stop(); rmSync(root, { recursive: true, force: true }); });

/**
 * Every write route, with what its own gate compares the epoch to: "daemon"
 * asks the daemon for its epoch (a stale one is refused here), "format" only
 * checks that one was sent (the daemon compares it when the RPC lands),
 * "none" checks nothing. Each route repeats its gate inline in http.ts, so
 * each is listed: one forgotten check fails its own row.
 */
interface MutationRoute { name: string; method: string; path: () => string; body?: () => string; contentType?: string; epoch: "daemon" | "format" | "none" }
const message = () => JSON.stringify({ requestId: randomUUID(), text: "hi" });
const MUTATION_ROUTES: MutationRoute[] = [
  { name: "PATCH cron", method: "PATCH", path: () => "/api/v1/cron/job-1", epoch: "daemon" },
  { name: "DELETE cron", method: "DELETE", path: () => "/api/v1/cron/job-1", epoch: "daemon" },
  { name: "POST models", method: "POST", path: () => "/api/v1/models", epoch: "daemon" },
  { name: "POST voice", method: "POST", path: () => "/api/v1/voice", epoch: "daemon" },
  { name: "POST mcp/reconnect", method: "POST", path: () => "/api/v1/mcp/reconnect", epoch: "daemon" },
  { name: "POST restart", method: "POST", path: () => "/api/v1/restart", epoch: "daemon" },
  { name: "POST mcp/servers", method: "POST", path: () => "/api/v1/mcp/servers", epoch: "daemon" },
  { name: "PATCH mcp/servers/<name>", method: "PATCH", path: () => "/api/v1/mcp/servers/docs", epoch: "daemon" },
  { name: "DELETE mcp/servers/<name>", method: "DELETE", path: () => "/api/v1/mcp/servers/docs", epoch: "daemon" },
  { name: "PATCH group-policies/<id>", method: "PATCH", path: () => `/api/v1/group-policies/${webSessionId("telegram:-1")}`, epoch: "daemon" },
  { name: "POST group-policies/<id>/move", method: "POST", path: () => `/api/v1/group-policies/${webSessionId("telegram:-1")}/move`, epoch: "daemon" },
  { name: "POST mcp/login", method: "POST", path: () => "/api/v1/mcp/login", epoch: "daemon" },
  { name: "POST mcp/login/complete", method: "POST", path: () => "/api/v1/mcp/login/complete", epoch: "daemon" },
  { name: "POST home/snapshot", method: "POST", path: () => "/api/v1/home/snapshot", epoch: "daemon" },
  { name: "POST credentials/<id>", method: "POST", path: () => `/api/v1/credentials/${randomUUID()}`, epoch: "daemon" },
  { name: "POST permissions/revoke", method: "POST", path: () => "/api/v1/permissions/revoke", epoch: "daemon" },
  { name: "POST permissions/<id>", method: "POST", path: () => `/api/v1/permissions/${randomUUID()}`, epoch: "daemon" },
  { name: "POST uploads", method: "POST", path: () => `/api/v1/uploads?targetId=${bootstrap.ownerId}`, body: () => "x", contentType: "application/octet-stream", epoch: "daemon" },
  { name: "POST compact-request", method: "POST", path: () => "/api/v1/compact-request", epoch: "format" },
  { name: "POST stop", method: "POST", path: () => "/api/v1/stop", epoch: "format" },
  { name: "POST task stop", method: "POST", path: () => `/api/v1/sessions/${bootstrap.ownerId}/tasks/a1/stop`, epoch: "format" },
  { name: "POST sub-session message", method: "POST", path: () => "/api/v1/subsessions/s1/messages", body: message, epoch: "format" },
  { name: "POST sub-session done", method: "POST", path: () => "/api/v1/subsessions/s1/done", body: () => JSON.stringify({ report: 1 }), epoch: "format" },
  { name: "POST messages", method: "POST", path: () => "/api/v1/messages", body: message, epoch: "format" },
  { name: "POST messages/<id>/dismiss", method: "POST", path: () => `/api/v1/messages/${randomUUID()}/dismiss`, epoch: "format" },
  { name: "DELETE uploads/<id>", method: "DELETE", path: () => `/api/v1/uploads/${"0".repeat(32)}`, epoch: "none" },
];

describe("the voice language routes", () => {
  it("reads and sets through the daemon, refusing a body without confirm", async () => {
    // This channel has no voice settings: the daemon answers 503 for both, after the gate let them through.
    expect([(await call("/api/v1/voice")).status]).toEqual([503]);
    const post = (body: unknown) => call("/api/v1/voice", { method: "POST", body: JSON.stringify(body), headers: { ...mutationHeaders(), "content-type": "application/json" } });
    const refused = await post({ language: "zh-CN" });
    expect([refused.status, refused.json().error]).toEqual([400, "invalid_voice_language"]);
    expect(writeRpcs).toEqual([]);
    const sent = await post({ language: "zh-CN", confirm: true });
    expect([sent.status, sent.json().error]).toEqual([503, "service_unavailable"]);
    expect(writeRpcs).toEqual(["voice-language"]);
  });
});

describe("the group permissions routes", () => {
  const id = webSessionId("telegram:-1");
  const rev = "a".repeat(32);
  it("hand the daemon a well-formed save or move and nothing else: no grant records, no unknown setting, confirmed, one group", async () => {
    const good = { rev, entry: { files: { write: ["~/garden"] }, mcpServers: ["mail"] }, accepted: [{ kind: "server", name: "mail" }], confirm: true };
    const bad: unknown[] = [{ ...good, confirm: undefined }, { ...good, rev: "x" }, { ...good, key: "telegram:-1" }, { ...good, accepted: undefined }, { ...good, accepted: [{ kind: "all" }] },
      { ...good, entry: { grants: {} } }, { ...good, entry: { closed: false } }, { ...good, entry: { files: { denied: ["~/x"] } } }, { ...good, entry: { shell: "on" } }, []];
    for (const body of bad) {
      const refused = await web.send("PATCH", `/api/v1/group-policies/${id}`, body);
      expect([refused.status, refused.json().error], JSON.stringify(body)).toEqual([400, "invalid_group_policy"]);
    }
    expect((await web.send("POST", `/api/v1/group-policies/${id}/move`, { rev, confirm: true })).status).toBe(400);
    expect((await web.send("POST", `/api/v1/group-policies/${id}`, good)).status).toBe(405);
    expect((await web.send("PATCH", "/api/v1/group-policies/telegram:-1", good)).status).toBe(404);
    expect(writeRpcs).toEqual([]);
    expect((await web.send("PATCH", `/api/v1/group-policies/${id}`, good)).status).toBe(200);
    expect((await web.send("POST", `/api/v1/group-policies/${id}/move`, { rev, move: rev, confirm: true })).status).toBe(200);
    expect(writeRpcs).toEqual(["group-policy-save", "group-policy-move"]);
  });
  it("reading them needs the owner's session as well", async () => {
    expect((await call("/api/v1/group-policies", { headers: { cookie: undefined } })).status).toBe(401);
    expect((await call("/api/v1/group-policies", { headers: { "x-tomo-request": undefined } })).status).toBe(403);
    expect((await call("/api/v1/group-policies", { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
    expect((await call("/api/v1/group-policies")).status).toBe(200);
  });
});

describe("the write gate", () => {
  const send = (route: MutationRoute, headers: Headers) => call(route.path(), { method: route.method, body: route.body?.() ?? "{}",
    headers: { ...mutationHeaders(), "content-type": route.contentType ?? "application/json", ...headers } });
  const refusals: Array<[string, Headers, number, string]> = [
    ["no cookie", { cookie: undefined }, 401, "authentication_required"],
    ["no Origin", { origin: undefined }, 403, "origin_required"],
    ["a foreign Origin", { origin: "https://evil.example" }, 403, "invalid_origin"],
    ["a wrong CSRF token", { "x-tomo-csrf": "wrong" }, 403, "invalid_csrf"],
    ["a non-ASCII CSRF token of the right length", { "x-tomo-csrf": "é".repeat(43) }, 403, "invalid_csrf"],
    ["a body that is not the route's type", { "content-type": "text/plain" }, 415, ""],
  ];
  it.each(MUTATION_ROUTES)("$name refuses a request missing any part of the gate", async (route) => {
    for (const [name, headers, status, error] of refusals) {
      const response = await send(route, headers);
      expect(response.status, name).toBe(status);
      if (error) expect(response.json().error, name).toBe(error);
      expect(writeRpcs, name).toEqual([]);
    }
    expect(handoff).not.toHaveBeenCalled();
  });
  it.each(MUTATION_ROUTES.filter((route) => route.epoch === "daemon"))("$name refuses a missing epoch, and one that is not the daemon's", async (route) => {
    for (const epoch of [undefined, randomUUID()]) {
      const response = await send(route, { "x-tomo-epoch": epoch });
      expect([response.status, response.json().error], String(epoch)).toEqual([409, "epoch_changed"]);
      expect(writeRpcs, String(epoch)).toEqual([]);
    }
  });
  it.each(MUTATION_ROUTES.filter((route) => route.epoch === "format"))("$name refuses a missing or malformed epoch", async (route) => {
    for (const epoch of [undefined, "not-an-epoch"]) {
      const response = await send(route, { "x-tomo-epoch": epoch });
      expect([response.status, response.json().error], String(epoch)).toEqual([409, "epoch_required"]);
      expect(writeRpcs, String(epoch)).toEqual([]);
    }
    expect(handoff).not.toHaveBeenCalled();
  });
  it("DELETE uploads/<id> does not check the epoch, by design: CSRF and the owner are its only write checks", async () => {
    // Every other write needs the epoch. A discard only removes the browser's
    // own staged file, and refusing it after a daemon restart would leave the
    // file until the TTL sweep, so skipping the epoch here is intended.
    const response = await call(`/api/v1/uploads/${"0".repeat(32)}`, { method: "DELETE", body: "{}", headers: { ...mutationHeaders(), "x-tomo-epoch": undefined } });
    expect([response.status, response.text]).toEqual([200, "{}"]);
  });
});

describe("local HTTP boundary", () => {
  it("refuses to listen with an external origin and no access token", async () => {
    await expect(startWebHttp(0, { accessToken: "", externalOrigin, assetsDir: root,
      data: {} as WebData, rpc: async () => ({}), subscribe: () => () => {} })).rejects.toThrow("Web access token required");
  });
  it("offers mobile heartbeats alone after the first login", async () => {
    const text = await web.readSse("/api/v1/events?heartbeat=fast", read => read.includes("event: snapshot"));
    expect(text).toContain("event: snapshot");
    expect(text).not.toContain("csrfToken");
  });
  it("never trades an access token for a login on the events route", async () => {
    const result = await call(`/api/v1/events?bootstrap=1&t=${accessToken}`, { headers: { cookie: undefined } });
    expect(result.status).toBe(401);
    expect(result.headers["set-cookie"]).toBeUndefined();
  });
  it("sends a space's reply and typing to the signed-in owner's stream only; a second client without that login gets nothing", async () => {
    const space = webSessionId("space:c1");
    const owner = openStream("/api/v1/events");
    try {
      await owner.until((read) => read.includes("event: snapshot"));
      for (const cookie of [undefined, "tomo_web_session=forged"]) {
        const other = await call("/api/v1/events", { headers: { cookie } });
        expect(other.status, String(cookie)).toBe(401);
        expect(other.text, String(cookie)).not.toContain("SPACE-REPLY-MARK");
      }
      channel.events.publish({ type: "typing", sessionId: space, active: true });
      channel.events.publish({ type: "block", sessionId: space, requestId: randomUUID(), id: "b1", text: "SPACE-REPLY-MARK" });
      const read = await owner.until((text) => text.includes("SPACE-REPLY-MARK"));
      expect(read).toContain(`"type":"typing","sessionId":"${space}"`);
    } finally { owner.close(); }
  });
  it("bootstraps a cookie session and replays transient events with one snapshot", async () => {
    expect(bootstrap.capabilities?.streamBootstrap).toBe(true);
    expect(bootstrap.externalOrigin).toBe(externalOrigin);
    const before = snapshots;
    channel.events.publish({ type: "invalidate" });
    const cursor = channel.events.cursor();
    channel.events.publish({ type: "tool", sessionId: bootstrap.ownerId!, tool: "Read", state: "completed" });
    const text = await web.readSse(`/api/v1/events?bootstrap=1&cursor=${cursor}`, read => read.includes('"tool":"Read"'));
    expect(snapshots - before).toBe(1);
    expect(text).not.toContain("event: snapshot");
    expect(text.indexOf("event: bootstrap")).toBeLessThan(text.indexOf("event: update"));
    expect(text).toContain("event: bootstrap");
    expect(JSON.parse(text.split("data: ")[1]!.split("\n")[0]!)).toMatchObject({
      csrfToken: bootstrap.csrfToken, ownerId: bootstrap.ownerId, epoch: bootstrap.epoch,
      cursor: channel.events.cursor(), capabilities: bootstrap.capabilities, resync: false,
    });
  });
  /** An open SSE stream read over node:http (no timers of its own), for tests that fake setInterval. */
  function openStream(path: string) {
    let text = ""; let closed = false;
    const waiters: Array<() => void> = [];
    const wake = () => { for (const waiter of waiters.splice(0)) waiter(); };
    const req = request({ host: "127.0.0.1", port: web.port, path, headers: { ...API_HEADERS, cookie: web.cookie } }, (res) => {
      res.setEncoding("utf8");
      res.on("data", (part: string) => { text += part; wake(); });
      res.on("close", () => { closed = true; wake(); });
    });
    req.on("error", () => { closed = true; wake(); });
    req.end();
    const until = async (holds: (read: string) => boolean) => {
      while (!holds(text)) {
        if (closed) throw new Error(`stream closed before the condition held: ${text.slice(0, 200)}`);
        await new Promise<void>((resolve) => waiters.push(resolve));
      }
      return text;
    };
    return { until, closed: () => until(() => closed), get text() { return text; }, close: () => req.destroy() };
  }
  const heartbeats = (text: string) => text.split(": heartbeat\n\n").length - 1;
  /** Advance the faked interval clock, then publish a marker and wait for it: every heartbeat due by then has arrived before it. */
  async function heartbeatsAfter(stream: ReturnType<typeof openStream>, ms: number) {
    vi.advanceTimersByTime(ms);
    const marks = stream.text.split("event: update").length;
    channel.events.publish({ type: "invalidate" });
    return heartbeats(await stream.until((read) => read.split("event: update").length > marks));
  }
  it.each([["bootstrap=1", "event: bootstrap"], ["heartbeat=fast", "event: snapshot"]])("sends a mobile stream (%s) a heartbeat every 5 seconds", async (query, first) => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const stream = openStream(`/api/v1/events?${query}`);
    try {
      await stream.until((read) => read.includes(first));
      expect(await heartbeatsAfter(stream, 4_999)).toBe(0);
      expect(await heartbeatsAfter(stream, 1)).toBe(1);
      // One step per beat: two beats in one synchronous advance would find the first unflushed and drop the client as slow.
      expect(await heartbeatsAfter(stream, 5_000)).toBe(2);
      expect(await heartbeatsAfter(stream, 5_000)).toBe(3);
    } finally { stream.close(); vi.useRealTimers(); }
  });
  it("keeps a plain browser stream at a heartbeat every 15 seconds", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const stream = openStream("/api/v1/events");
    try {
      await stream.until((read) => read.includes("event: snapshot"));
      expect(await heartbeatsAfter(stream, 14_999)).toBe(0);
      expect(await heartbeatsAfter(stream, 1)).toBe(1);
      expect(await heartbeatsAfter(stream, 15_000)).toBe(2);
    } finally { stream.close(); vi.useRealTimers(); }
  });
  it("starts no heartbeat for a stream whose first frame overflowed the buffer", async () => {
    await web.close();
    let oversized = false;
    web = await startWebService({ assetsDir: join(root, "assets"),
      data: new WebData({ sessionsDir: join(root, "sessions"), sdkSessionsDir: join(root, "sdk"), owner: { name: "owner", telegram: ["test-owner"], imessage: [] } }),
      subscribe: (fn) => channel.events.subscribe(fn),
      rpc: async () => ({ snapshot: { ...channel.snapshot(), ...(oversized ? { pad: "x".repeat(MAX_BUFFER_BYTES) } : {}) }, replay: null }) });
    oversized = true;
    const intervals = vi.spyOn(globalThis, "setInterval");
    try {
      const stream = openStream("/api/v1/events?bootstrap=1");
      await stream.closed();
      expect(stream.text).not.toContain("csrfToken");
      expect(intervals).not.toHaveBeenCalled();
    } finally { intervals.mockRestore(); }
  });
  it("refuses a bootstrap stream from another site without leaking its CSRF token", async () => {
    for (const headers of [{ origin: "https://evil.example" }, { "sec-fetch-site": "cross-site" }, { "x-tomo-request": undefined }]) {
      const before = snapshots;
      const result = await call("/api/v1/events?bootstrap=1", { headers });
      expect(result.status, JSON.stringify(headers)).toBe(403);
      expect(result.text).not.toContain("csrfToken");
      expect(result.text).not.toContain(bootstrap.csrfToken);
      expect(snapshots).toBe(before);
    }
  });
  it("marks a bootstrap stream no-store and resyncs it without a cursor or with another epoch's", async () => {
    const statuses: Array<string | undefined> = [];
    for (const query of ["", `&cursor=${randomUUID()}:3`]) {
      const response = await fetch(`${web.base}/api/v1/events?bootstrap=1${query}`, { headers: { ...API_HEADERS, cookie: web.cookie } });
      statuses.push(response.headers.get("cache-control") ?? undefined);
      const reader = response.body!.getReader();
      let text = "";
      while (!text.includes("\n\n")) text += new TextDecoder().decode((await reader.read()).value);
      await reader.cancel();
      expect(text, query).toContain("event: bootstrap");
      expect(JSON.parse(text.split("data: ")[1]!.split("\n")[0]!), query).toMatchObject({ resync: true, csrfToken: bootstrap.csrfToken, cursor: channel.events.cursor() });
    }
    expect(statuses).toEqual(["no-store", "no-store"]);
  });
  it("delivers in order only the events after the bootstrap frame's watermark", async () => {
    await web.close();
    let armed = false;
    web = await startWebService({ assetsDir: join(root, "assets"),
      data: new WebData({ sessionsDir: join(root, "sessions"), sdkSessionsDir: join(root, "sdk"), owner: { name: "owner", telegram: ["test-owner"], imessage: [] } }),
      subscribe: (fn) => channel.events.subscribe(fn), rpc: async (input) => {
        if (input.method !== "snapshot") throw new Error(`unexpected rpc: ${input.method}`);
        if (!armed) return { snapshot: channel.snapshot(), replay: null };
        // The stream is subscribed by now: one event lands before the watermark, two after it, all before the RPC answers.
        channel.events.publish({ type: "tool", sessionId: "s", tool: "Covered", state: "completed" });
        const snapshot = channel.snapshot();
        channel.events.publish({ type: "tool", sessionId: "s", tool: "First", state: "completed" });
        channel.events.publish({ type: "tool", sessionId: "s", tool: "Second", state: "completed" });
        await Promise.resolve();
        return { snapshot, replay: null };
      } });
    armed = true;
    const text = await web.readSse("/api/v1/events?bootstrap=1", (read) => read.includes('"tool":"Second"'));
    const frames = text.split("\n\n").filter(Boolean);
    expect(frames[0]).toContain("event: bootstrap");
    const watermark = Number(JSON.parse(frames[0]!.split("data: ")[1]!).cursor.split(":")[1]);
    const updates = frames.slice(1).filter((frame) => frame.includes("event: update"));
    expect(updates.map((frame) => JSON.parse(frame.split("data: ")[1]!).tool)).toEqual(["First", "Second"]);
    expect(updates.map((frame) => Number(/^id: [^:]+:(\d+)$/m.exec(frame)![1]))).toEqual([watermark + 1, watermark + 2]);
  });
  it("delivers snapshot before transient replay without resurrecting settled blocks", async () => {
    channel.events.publish({ type: "invalidate" });
    const cursor = channel.events.cursor();
    channel.events.publish({ type: "block", sessionId: bootstrap.ownerId!, requestId: randomUUID(), id: "old-block", text: "already settled" });
    channel.events.publish({ type: "tool", sessionId: bootstrap.ownerId!, tool: "Read", state: "completed" });
    const text = await web.readSse(`/api/v1/events?cursor=${cursor}`, (read) => read.includes('"tool":"Read"'));
    expect(text).toContain('"tool":"Read"');
    expect(text).toContain("event: snapshot");
    expect(text.indexOf("event: snapshot")).toBeLessThan(text.indexOf("event: update"));
    expect(text).not.toContain("already settled");
  });
  it("leaves locale out of bootstrap when config has none, so the browser's language decides", async () => {
    const fresh = JSON.parse((await call("/api/v1/bootstrap")).text) as WebBootstrap;
    expect(fresh).not.toHaveProperty("locale");
    expect(new WebData({ sessionsDir: "/nonexistent", sdkSessionsDir: "/nonexistent", locale: "zh-Hans" }).locale()).toBe("zh-Hans");
  });
  it("serves current tasks in bootstrap and the SSE snapshot, without replaying stale task lists", async () => {
    const { watchBus } = await import("../src/watch/bus.js");
    const task = (taskId: string) => ({ taskId, taskType: "local_agent", description: `work ${taskId}`, ambient: false, background: true, startedAt: 1 });
    watchBus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [task("old")] });
    const cursor = channel.events.cursor();
    watchBus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [task("current")] });
    const fresh = JSON.parse((await call("/api/v1/bootstrap")).text) as WebBootstrap;
    expect(fresh.tasks.map((t) => [t.taskId, t.state])).toEqual([["current", "running"], ["old", "ended"]]);
    let published = false;
    const text = await web.readSse(`/api/v1/events?cursor=${cursor}`, (read) => {
      // Once the snapshot is in, a live update follows it on the same stream.
      if (!published && read.includes("event: snapshot")) { published = true; watchBus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [task("current"), task("next")] }); }
      return read.includes('"taskId":"next"');
    });
    const snapshot = text.split("\n\n").find((frame) => frame.includes("event: snapshot"))!;
    expect(snapshot).toContain('"taskId":"current"');
    // The replayed range held a task list; only the snapshot and live updates carry tasks.
    const updates = text.split("\n\n").filter((frame) => frame.includes("event: update") && frame.includes('"type":"tasks"'));
    expect(updates).toHaveLength(1);
    expect(updates[0]).toContain('"taskId":"next"');
  });
  it("serves a shown subagent's transcript pages and refuses tasks the panel does not show", async () => {
    const { watchBus } = await import("../src/watch/bus.js");
    const sessionsDir = join(root, "sessions"), sdkSessionsDir = join(root, "sdk");
    new SessionStore(sessionsDir, 20, sdkSessionsDir).setSdkSessionId("dm:owner", "sdk-1");
    mkdirSync(join(sdkSessionsDir, "sdk-1", "subagents"), { recursive: true });
    const line = (content: unknown[]) => JSON.stringify({ type: "assistant", message: { content } }) + "\n";
    writeFileSync(join(sdkSessionsDir, "sdk-1", "subagents", "agent-a1.jsonl"),
      JSON.stringify({ type: "user", message: { content: "Check the config" } }) + "\n" + line([{ type: "text", text: "Reading the config." }]));
    writeFileSync(join(sdkSessionsDir, "sdk-1", "subagents", "agent-zz.jsonl"), line([{ type: "text", text: "not on the board" }]));
    const task = { taskId: "a1", taskType: "local_agent", description: "x", ambient: false, background: true, startedAt: 1 };
    watchBus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [task, { ...task, taskId: "b1", taskType: "local_bash" }] });
    const base = `/api/v1/sessions/${bootstrap.ownerId}/tasks`;
    const page = await call(`${base}/a1/transcript`);
    expect(page.status).toBe(200);
    const body = JSON.parse(page.text);
    expect(body.items).toMatchObject([{ kind: "text", text: "Reading the config." }]);
    expect((await call(`${base}/a1/transcript?after=${body.end}`)).status).toBe(200);
    expect(JSON.parse((await call(`${base}/a1/brief`)).text)).toEqual({ text: "Check the config", truncated: false });
    expect((await call(`${base}/zz/brief`)).status).toBe(404);
    expect((await call(`${base}/a1/transcript?after=abc`)).status).toBe(400);
    // On disk but never shown by the panel: refused by the daemon gate.
    const refused = await call(`${base}/zz/transcript`);
    expect(refused.status).toBe(404);
    // The browser tells "left the panel" from "not written yet" by this code.
    expect(JSON.parse(refused.text).error).toBe("task_not_found");
    expect(JSON.parse((await call(`${base}/b1/transcript`)).text).error).toBe("transcript_not_found");
    // A shown task whose transcript does not exist (yet).
    expect((await call(`${base}/b1/transcript`)).status).toBe(404);
    // No live SDK session to read a shell tail from.
    expect((await call(`${base}/b1/output`)).status).toBe(503);
    expect((await call(`${base}/a1/output`)).status).toBe(400);
  });
  it("lets a same-origin <img> reach the media endpoint without the API header, and nothing else", async () => {
    const path = `/api/v1/sessions/${bootstrap.ownerId}/media?path=${encodeURIComponent("/nope.png")}`;
    const img = { "x-tomo-request": undefined, "sec-fetch-dest": "image" };
    expect((await call(path, { headers: img })).status).toBe(404); // authenticated; not a shown image
    expect((await call(path, { headers: { ...img, cookie: undefined } })).status).toBe(401);
    expect((await call(path, { headers: { ...img, "sec-fetch-site": "cross-site" } })).status).toBe(403);
    expect((await call(path, { headers: { ...img, "sec-fetch-dest": "document" } })).status).toBe(403);
    // Other APIs still require the header.
    expect((await call("/api/v1/sessions", { headers: img })).status).toBe(403);
  });
  it("serves plan usage through the daemon, passing a forced refresh", async () => {
    const usage = vi.spyOn(channel, "usage");
    const plain = await call("/api/v1/usage");
    expect(plain.status).toBe(200);
    expect(JSON.parse(plain.text)).toMatchObject({ state: "unavailable", windows: [] });
    await call("/api/v1/usage?refresh=1");
    expect(usage.mock.calls).toEqual([[false], [true]]);
  });
  it("turns a daemon that misses the usage deadline into a named timeout state", async () => {
    vi.spyOn(channel, "usage").mockRejectedValueOnce(new (await import("../src/web/protocol.js")).WebError(503, "daemon_timeout"));
    const res = await call("/api/v1/usage");
    expect(res.status).toBe(200);
    expect(JSON.parse(res.text)).toMatchObject({ state: "timeout", windows: [] });
  });
  it("compact requests reach the owner's compact, and are refused while tasks run", async () => {
    const compact = vi.fn((_key: string, _settled: (outcome: "done" | "unverified" | "failed") => void) => "queued" as const);
    (channel as unknown as { compact: typeof compact }).compact = compact;
    const post = (headers: Headers) => call("/api/v1/compact-request", { method: "POST", headers, body: "{}" });
    const ok = await post(mutationHeaders());
    expect(ok.status).toBe(202);
    expect(JSON.parse(ok.text)).toMatchObject({ status: "queued", requestId: expect.any(String) });
    expect(compact).toHaveBeenCalledTimes(1);
    const { watchBus } = await import("../src/watch/bus.js");
    watchBus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [{ taskId: "a1", taskType: "local_agent", description: "x", ambient: false, background: true, startedAt: 1 }] });
    const busy = await post(mutationHeaders());
    expect(busy.status).toBe(409);
    expect(JSON.parse(busy.text)).toEqual({ error: "tasks_running" });
    expect(compact).toHaveBeenCalledTimes(1);
  });
  it("the owner writes to a sub-session through its own route; groups stay read-only", async () => {
    const task = { id: "s1", title: "T", status: "waiting" as const, waitingOn: "owner" as const, working: false, createdAt: 1, lastActivityAt: 1, activeMs: 0, revision: 1, writable: true };
    const message = vi.fn((_id: string, _text: string, _requestId: string, _scope?: { groups?: boolean }) => ({ ok: true as const, duplicate: false, task }));
    const get = vi.fn((id: string, _scope?: { groups?: boolean }) => id === "s1" ? { ...task, brief: "b", conversation: [] } : undefined);
    const list = vi.fn((query?: string, _scope?: { groups?: boolean }) => ({ available: true, tasks: query === undefined || query === "waiting" ? [task] : [] }));
    (channel as unknown as { subsessionAccess: unknown }).subsessionAccess = { list, get, message };
    expect(JSON.parse((await call("/api/v1/subsessions")).text)).toEqual({ available: true, tasks: [task] });
    // `?q=` is a search, answered by the daemon; an empty one is the plain list.
    expect(JSON.parse((await call("/api/v1/subsessions?q=%20waiting%20")).text)).toEqual({ available: true, tasks: [task] });
    expect(JSON.parse((await call("/api/v1/subsessions?q=nothing")).text)).toEqual({ available: true, tasks: [] });
    expect(JSON.parse((await call("/api/v1/subsessions?q=")).text)).toEqual({ available: true, tasks: [task] });
    expect(JSON.parse((await call("/api/v1/subsessions/s1")).text)).toMatchObject({ id: "s1", brief: "b" });
    expect((await call("/api/v1/subsessions/s2")).status).toBe(404);
    // Groups' tasks only for a client that asks for them (`?groups=1`); any other value, or none, is the owner's own only.
    expect(list.mock.calls.map(([, scope]) => scope)).toEqual([{}, {}, {}, {}]);
    await call("/api/v1/subsessions?groups=1");
    await call("/api/v1/subsessions?q=waiting&groups=1");
    await call("/api/v1/subsessions?groups=true");
    expect(list.mock.calls.slice(4)).toEqual([[undefined, { groups: true }], ["waiting", { groups: true }], [undefined, {}]]);
    expect(get.mock.calls.map(([, scope]) => scope)).toEqual([{}, {}]);
    await call("/api/v1/subsessions/s1?groups=1");
    expect(get).toHaveBeenLastCalledWith("s1", { groups: true });
    // The projects' tasks likewise (`?projects=1`), on their own or with the groups'.
    await call("/api/v1/subsessions?projects=1");
    await call("/api/v1/subsessions?groups=1&projects=1");
    await call("/api/v1/subsessions?projects=yes");
    expect(list.mock.calls.slice(7)).toEqual([[undefined, { projects: true }], [undefined, { groups: true, projects: true }], [undefined, {}]]);
    await call("/api/v1/subsessions/s1?projects=1");
    expect(get).toHaveBeenLastCalledWith("s1", { projects: true });
    for (const bad of ["dm:owner", "task:s1", "s0", "..%2Fs1"]) expect((await call(`/api/v1/subsessions/${bad}`)).status).toBe(404);
    const post = (path: string, body: unknown) => web.send("POST", `/api/v1/subsessions/${path}/messages`, body);
    const requestId = randomUUID();
    expect((await post("s1", { requestId, text: "  " })).status).toBe(400);
    expect((await post("task:s1", { requestId, text: "hi" })).status).toBe(404);
    expect(message).not.toHaveBeenCalled();
    const ok = await post("s1", { requestId, text: "use plan B" });
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.text)).toEqual({ status: "delivered", task });
    expect(message).toHaveBeenCalledWith("s1", "use plan B", requestId, {});
    await web.send("POST", "/api/v1/subsessions/s1/messages?groups=1", { requestId: randomUUID(), text: "again" });
    expect(message).toHaveBeenLastCalledWith("s1", "again", expect.any(String), { groups: true });
    // Nothing went through the DM's ingress, and a group is still not writable through /messages.
    expect(handoff).not.toHaveBeenCalled();
    const group = bootstrap.sessions.find((s) => s.id !== bootstrap.ownerId)!;
    const refused = await call("/api/v1/messages", { method: "POST", headers: mutationHeaders(), body: JSON.stringify({ requestId: randomUUID(), targetId: group.id, text: "hi" }) });
    expect(refused.status).toBe(403);
  });
  it("the owner's Done on a sub-session names the report it answers, through its own route", async () => {
    const task = { id: "s1", title: "T", status: "finished" as const, working: false, createdAt: 1, lastActivityAt: 1, activeMs: 0, revision: 2, writable: true };
    const done = vi.fn((_id: string, _report: number, _scope?: { groups?: boolean }) => ({ ok: true as const, task }));
    (channel as unknown as { subsessionAccess: unknown }).subsessionAccess = { list: () => ({ available: true, tasks: [task] }), get: () => undefined, message: vi.fn(), done };
    const post = (path: string, body: unknown) => web.send("POST", `/api/v1/subsessions/${path}/done`, body);
    for (const bad of [{}, { report: 0 }, { report: "2" }, { report: 2, extra: 1 }]) expect((await post("s1", bad)).status).toBe(400);
    expect((await post("task:s1", { report: 2 })).status).toBe(404);
    expect(done).not.toHaveBeenCalled();
    const ok = await post("s1", { report: 2 });
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.text)).toEqual({ task });
    expect(done).toHaveBeenCalledWith("s1", 2, {});
    expect((await web.send("POST", "/api/v1/subsessions/s1/done?groups=1", { report: 2 })).status).toBe(200);
    expect(done).toHaveBeenLastCalledWith("s1", 2, { groups: true });
    expect(handoff).not.toHaveBeenCalled();
    done.mockReturnValueOnce({ ok: false, reason: "newer" } as never);
    const newer = await post("s1", { report: 1 });
    expect(newer.status).toBe(409);
    expect(JSON.parse(newer.text)).toEqual({ error: "subsession_newer_report" });
  });
  it("serves a file a sub-session's report carries only when that task's view lists it, by the task's key", async () => {
    const id = "c".repeat(32), past = "d".repeat(32), picture = "e".repeat(32);
    const task = { id: "s1", title: "T", status: "finished" as const, working: false, createdAt: 1, lastActivityAt: 1, activeMs: 0, revision: 2, writable: true };
    const detail = { ...task, brief: "b", conversation: [], report: "r", attachments: [{ id, name: "总结.md", title: "Summary", size: 5 }, { id: picture, name: "p.png", size: 3, image: true }],
      pastReports: [{ round: 1, text: "old", attachments: [{ id: past, name: "old.txt", size: 2 }] }] };
    const view = vi.fn((key: string, _scope?: { groups?: boolean }) => key === "s1" ? detail : undefined);
    (channel as unknown as { subsessionAccess: unknown }).subsessionAccess = { list: () => ({ available: true, tasks: [task] }), get: view, message: vi.fn() };
    const read = vi.spyOn(WebData.prototype, "subsessionAttachment").mockImplementation((_task, fileId) => fileId === picture
      ? { type: "image/png", bytes: Buffer.from("png") } : { type: "application/octet-stream", bytes: Buffer.from("# hi\n"), name: "___.md" });
    // A page's fetch says so (Sec-Fetch-Dest: empty), as for a chat's sent files.
    const get = (path: string) => call(path, { headers: { "sec-fetch-dest": "empty" } });
    const file = await get(`/api/v1/subsessions/s1/attachments/${id}?groups=1`);
    expect(file.status).toBe(200);
    expect(file.text).toBe("# hi\n");
    expect(file.headers).toMatchObject({ "content-type": "application/octet-stream", "x-content-type-options": "nosniff", "content-security-policy": "sandbox; default-src 'none'" });
    expect(file.headers["content-disposition"]).toBe(`attachment; filename="__.md"; filename*=UTF-8''${encodeURIComponent("总结.md")}`);
    expect(view).toHaveBeenLastCalledWith("s1", { groups: true });
    expect(read).toHaveBeenLastCalledWith("s1", id);
    expect((await get(`/api/v1/subsessions/s1/attachments/${past}`)).status).toBe(200);
    // Not listed by that task, or no such task: never read.
    read.mockClear();
    expect((await get(`/api/v1/subsessions/s1/attachments/${"f".repeat(32)}`)).status).toBe(404);
    expect((await get(`/api/v1/subsessions/s2/attachments/${id}`)).status).toBe(404);
    expect((await get(`/api/v1/subsessions/s1/attachments/${id.slice(1)}`)).status).toBe(404);
    expect(read).not.toHaveBeenCalled();
    // A picture loads in an <img>, which cannot send the API header; a document navigation cannot.
    const img = { "x-tomo-request": undefined, "sec-fetch-dest": "image" };
    const shown = await call(`/api/v1/subsessions/s1/attachments/${picture}?groups=1`, { headers: img });
    expect(shown.status).toBe(200);
    for (const asking of ["projects=1", "groups=1&projects=1"]) expect((await call(`/api/v1/subsessions/s1/attachments/${picture}?${asking}`, { headers: img })).status, asking).toBe(200);
    expect((await call(`/api/v1/subsessions/s1/attachments/${picture}?projects=1&x=1`, { headers: img })).status).toBe(403);
    expect(shown.headers["content-type"]).toBe("image/png");
    expect(shown.headers["content-disposition"]).toBeUndefined();
    expect((await call(`/api/v1/subsessions/s1/attachments/${picture}`, { headers: { ...img, "sec-fetch-dest": "document" } })).status).toBe(403);
    // Without the header, a picture only.
    expect((await call(`/api/v1/subsessions/s1/attachments/${id}`, { headers: img })).status).toBe(404);
    expect((await call(`/api/v1/subsessions/s1/attachments/${picture}?groups=2`, { headers: img })).status).toBe(403);
    read.mockRestore();
  });
  it("marks a report's file the store no longer has as gone, on the task's detail only", async () => {
    const workspaceDir = join(root, "workspace");
    const store = new OutgoingMediaStore(outgoingImagesDir(workspaceDir));
    const filed = (key: string, name: string) => { writeFileSync(join(root, name), name); return { id: store.file(key, [], join(root, name)).id, name, size: name.length }; };
    const kept = filed("task:s1", "kept.txt"), pruned = filed("task:s1", "pruned.txt"), unlinked = filed("task:s1", "unlinked.txt"), others = filed("task:s2", "others.txt");
    store.discard("task:s1", [pruned.id]);
    rmSync(join(outgoingImagesDir(workspaceDir), `${unlinked.id}.bin`));
    const task = { id: "s1", title: "T", status: "finished" as const, working: false, createdAt: 1, lastActivityAt: 1, activeMs: 0, revision: 2, writable: true };
    const detail = { ...task, brief: "b", conversation: [], report: "r", attachments: [kept, pruned], pastReports: [{ round: 1, text: "old", attachments: [unlinked, kept, others] }, { round: 2, text: "none" }] };
    (channel as unknown as { subsessionAccess: unknown }).subsessionAccess = { list: () => ({ available: true, tasks: [task] }), get: () => detail, message: vi.fn() };
    const has = vi.spyOn(OutgoingMediaStore.prototype, "has");
    const own = await startWebService({ accessToken, externalOrigin, now: () => now, assetsDir: join(root, "assets"), uploadsDir: join(root, "uploads"),
      data: new WebData({ sessionsDir: join(root, "sessions"), sdkSessionsDir: join(root, "sdk"), owner: { name: "owner", telegram: ["test-owner"], imessage: [] }, cronDbPath: join(root, "jobs.json"), workspaceDir }),
      subscribe: (fn) => channel.events.subscribe(fn), rpc: channelRpc(channel, {
        subsessions: () => channel.subsessionList(undefined, {}), subsession: (input: { id: string }) => channel.subsession(input.id, {}) }) });
    try {
      expect((await own.call("/api/v1/subsessions")).status).toBe(200);
      expect(has).not.toHaveBeenCalled();
      const shown = JSON.parse((await own.call("/api/v1/subsessions/s1")).text) as typeof detail;
      expect(shown.attachments).toEqual([kept, { ...pruned, gone: true }]);
      expect(shown.pastReports).toEqual([{ round: 1, text: "old", attachments: [{ ...unlinked, gone: true }, kept, { ...others, gone: true }] }, { round: 2, text: "none" }]);
      const status = async (id: string) => (await own.call(`/api/v1/subsessions/s1/attachments/${id}`, { headers: { "sec-fetch-dest": "empty" } })).status;
      expect([await status(kept.id), await status(pruned.id), await status(unlinked.id)]).toEqual([200, 404, 404]);
    } finally { has.mockRestore(); await own.close(); }
  });
  it("frames a report's PDF only when the task lists it, by its name and its bytes; a fetch only asks", async () => {
    const pdf = "a".repeat(32), fake = "b".repeat(32), text = "c".repeat(32);
    const task = { id: "s1", title: "T", status: "finished" as const, working: false, createdAt: 1, lastActivityAt: 1, activeMs: 0, revision: 2, writable: true };
    const detail = { ...task, brief: "b", conversation: [], report: "r", attachments: [{ id: pdf, name: "报告.pdf", size: 9 }, { id: fake, name: "fake.pdf", size: 2 }, { id: text, name: "a.txt", size: 9 }] };
    (channel as unknown as { subsessionAccess: unknown }).subsessionAccess = { list: () => ({ available: true, tasks: [task] }), get: () => detail, message: vi.fn() };
    const read = vi.spyOn(WebData.prototype, "subsessionAttachment").mockImplementation((_task, id) => ({ type: "application/octet-stream", bytes: Buffer.from(id === fake ? "hi" : "%PDF-1.4\n"), name: "x" }));
    const url = (id: string) => `/api/v1/subsessions/s1/attachments/${id}/pdf?groups=1`;
    const frame = { "x-tomo-request": undefined, "sec-fetch-dest": "iframe", "sec-fetch-mode": "navigate" };
    const framed = await call(url(pdf), { headers: frame });
    expect(framed.status).toBe(200);
    expect(framed.text).toBe("%PDF-1.4\n");
    expect(framed.headers).toMatchObject({ "content-type": "application/pdf", "x-content-type-options": "nosniff", "cache-control": "no-store" });
    expect(framed.headers["content-disposition"]).toMatch(/^inline;/);
    expect(framed.headers["content-security-policy"]).toContain("sandbox");
    expect((await call(`${url(pdf)}&viewer=webkit`, { headers: frame })).headers["content-security-policy"]).not.toContain("sandbox");
    const asked = await call(url(pdf));
    expect([asked.status, asked.text]).toEqual([204, ""]);
    for (const id of [fake, text, "d".repeat(32)]) expect((await call(url(id), { headers: frame })).status).toBe(404);
    expect((await call(url(pdf), { headers: { ...frame, "sec-fetch-site": "cross-site" } })).status).toBe(403);
    expect((await call(url(pdf), { headers: { ...frame, "sec-fetch-dest": "document" } })).status).toBe(403);
    read.mockRestore();
  });
  it("stop reaches the owner conversation's running turn", async () => {
    const stop = vi.fn(async (_key: string): Promise<WebStopResult["outcome"]> => "stopped");
    (channel as unknown as { stopTurn: typeof stop }).stopTurn = stop;
    const post = (headers: Headers) => call("/api/v1/stop", { method: "POST", headers, body: "{}" });
    const ok = await post(mutationHeaders());
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.text)).toEqual({ stopped: true, outcome: "stopped" });
    expect(stop).toHaveBeenCalledWith("dm:owner");
    stop.mockResolvedValueOnce("nothing-running");
    expect(JSON.parse((await post(mutationHeaders())).text)).toEqual({ stopped: false, outcome: "nothing-running" });
  });
  it("stop reaches a group's running turn by the group's conversation id; a conversation the catalog does not show is refused", async () => {
    const stop = vi.fn(async (_key: string): Promise<WebStopResult["outcome"]> => "stopped");
    (channel as unknown as { stopTurn: typeof stop }).stopTurn = stop;
    (channel as unknown as { sessionKeys: () => string[] }).sessionKeys = () => ["dm:owner", "telegram:-1"];
    const group = bootstrap.sessions.find((s) => s.kind === "group")!;
    const ok = await web.send("POST", "/api/v1/stop", { sessionId: group.id });
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.text)).toEqual({ stopped: true, outcome: "stopped" });
    expect(stop).toHaveBeenCalledWith("telegram:-1");
    const unknown = await web.send("POST", "/api/v1/stop", { sessionId: webSessionId("telegram:-2") });
    expect(unknown.status).toBe(403); expect(JSON.parse(unknown.text)).toEqual({ error: "owner_dm_only" });
    expect(stop).toHaveBeenCalledTimes(1);
  });
  it("a task action needs the owner conversation, and reaches the task by its id", async () => {
    const stop = vi.fn(async (_key: string, _taskId: string) => true);
    const background = vi.fn(async (_key: string, _toolUseId: string) => true);
    const { watchBus } = await import("../src/watch/bus.js");
    (channel as unknown as { taskControl: unknown }).taskControl = { stop, background };
    watchBus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [
      { taskId: "a1", taskType: "local_agent", description: "x", ambient: false, background: false, toolUseId: "toolu_1", startedAt: 1 }] });
    const post = (path: string) => web.send("POST", `/api/v1/sessions/${path}`, {});
    const own = `${bootstrap.ownerId}/tasks/a1`;
    const group = bootstrap.sessions.find((s) => s.id !== bootstrap.ownerId)!;
    const refused = await post(`${group.id}/tasks/a1/stop`);
    expect(refused.status).toBe(403); expect(JSON.parse(refused.text)).toEqual({ error: "owner_dm_only" });
    expect((await post(`${own}/kill`)).status).toBe(404);
    expect((await post(`${bootstrap.ownerId}/tasks/zz/stop`)).status).toBe(404);
    expect(stop).not.toHaveBeenCalled();
    const moved = await post(`${own}/background`);
    expect(moved.status).toBe(200); expect(JSON.parse(moved.text)).toEqual({ done: true });
    expect(background).toHaveBeenCalledWith("dm:owner", "toolu_1");
    expect(JSON.parse((await post(`${own}/stop`)).text)).toEqual({ done: true });
    expect(stop).toHaveBeenCalledWith("dm:owner", "a1");
  });
  it("gates every private API including SSE, while keeping static assets public", async () => {
    const paths = ["/api/v1/bootstrap", "/api/v1/sessions", `/api/v1/sessions/${bootstrap.ownerId}/messages`, `/api/v1/messages/${randomUUID()}`, "/api/v1/events",
      `/api/v1/sessions/${bootstrap.ownerId}/tasks/a1/transcript`, `/api/v1/sessions/${bootstrap.ownerId}/tasks/b1/output`, "/api/v1/usage", "/api/v1/cost",
      `/api/v1/uploads/${"a".repeat(32)}`,
      // The Study reads: their feature tests only check the routes behind this gate.
      "/api/v1/todos", "/api/v1/memory/tree", "/api/v1/memory/file?path=TODO.md", "/api/v1/memory/search?q=test", "/api/v1/memory/overview", "/api/v1/memory/checks",
      "/api/v1/memory/folder?path=topics", "/api/v1/cron",
      "/api/v1/config", "/api/v1/mcp", "/api/v1/skills", `/api/v1/sessions/${bootstrap.ownerId}/context`];
    for (const path of paths) {
      const result = await call(path, { headers: { cookie: undefined } });
      expect(result.status, path).toBe(401); expect(result.text, path).toBe('{"error":"authentication_required"}');
    }
    // With the cookie but without the same-origin API header, every read is refused before it is served.
    for (const path of paths) {
      const result = await call(path, { headers: { "x-tomo-request": undefined } });
      expect([result.status, result.text], path).toEqual([403, '{"error":"same_origin_required"}']);
    }
    // A staged upload is an ordinary API read, not a media read: an <img> (no API header) is refused.
    const image = await call(`/api/v1/uploads/${"a".repeat(32)}`, { headers: { "x-tomo-request": undefined, "sec-fetch-dest": "image" } });
    expect([image.status, image.text]).toEqual([403, '{"error":"same_origin_required"}']);
    expect((await call("/", { headers: { cookie: undefined } })).status).toBe(200);
    expect((await call("/api/v1/bootstrap")).status).toBe(200);
  });
  it("serves the app icons and manifest publicly (no cookie, no custom header) with their MIME types; nothing else at the root", async () => {
    const types: Record<string, string> = { "/favicon.svg": "image/svg+xml", "/favicon.ico": "image/x-icon", "/apple-touch-icon.png": "image/png",
      "/icon-192.png": "image/png", "/icon-512.png": "image/png", "/manifest.webmanifest": "application/manifest+json" };
    for (const [path, type] of Object.entries(types)) {
      const result = await call(path, { headers: { cookie: undefined, "x-tomo-csrf": undefined } });
      expect(result.status).toBe(200);
      expect(result.headers["content-type"]).toBe(type);
    }
    expect((await call("/favicon.png", { headers: { cookie: undefined } })).status).toBe(404);
    expect((await call("/index.html", { headers: { cookie: undefined } })).status).toBe(404);
  });
  it("supports an exact Serve Host/Origin pair with independent secure authentication", async () => {
    const host = new URL(externalOrigin).host;
    expect((await call("/api/v1/bootstrap", { headers: { host } })).status).toBe(401);
    const login = await call(`/api/v1/bootstrap?t=${accessToken}`, { headers: { host, cookie: undefined } });
    expect(login.status).toBe(200); expect(login.headers["set-cookie"]![0]).toContain("; Secure");
    const session = JSON.parse(login.text) as WebBootstrap;
    const headers = { ...mutationHeaders(), host, origin: externalOrigin, cookie: login.headers["set-cookie"]![0].split(";")[0], "x-tomo-csrf": session.csrfToken };
    expect((await call("/api/v1/messages", { method: "POST", headers, body: JSON.stringify({ requestId: randomUUID(), text: "from Serve" }) })).status).toBe(202);
    for (const extra of [{ host: `${host}.evil.example` }, { origin: `${externalOrigin}.evil.example` }, { origin: web.base }]) {
      expect((await call("/api/v1/bootstrap", { headers: { ...headers, ...extra } })).status).toBe(403);
    }
  });
  it("marks a message from Tomo for iOS by its X-Tomo-Client header only", async () => {
    const send = (headers: Headers, extra: Record<string, unknown> = {}) => call("/api/v1/messages", { method: "POST",
      headers: { ...mutationHeaders(), ...headers }, body: JSON.stringify({ requestId: randomUUID(), text: "hi", ...extra }) });
    expect((await send({ "x-tomo-client": "ios/0.1.28" })).status).toBe(202);
    expect(handoff).toHaveBeenLastCalledWith(expect.objectContaining({ client: "ios" }));
    expect((await send({ "x-tomo-client": "ios" })).status).toBe(202);
    expect(handoff).toHaveBeenLastCalledWith(expect.objectContaining({ client: "ios" }));
    // The browser, an older app, an unknown client, or a body that claims it: the web, no client recorded.
    for (const [headers, extra] of [[{}, {}], [{ "x-tomo-client": "android/1" }, {}], [{ "x-tomo-client": "ios/1 2" }, {}], [{}, { client: "ios" }], [{}, { client: "android" }], [{}, { client: null }]] as const) {
      expect((await send(headers, extra)).status).toBe(202);
      expect(handoff.mock.lastCall![0]).not.toHaveProperty("client");
    }
    // With the header, a body's own value (any value) neither counts nor refuses the message.
    expect((await send({ "x-tomo-client": "ios/0.1.28" }, { client: "android" })).status).toBe(202);
    expect(handoff).toHaveBeenLastCalledWith(expect.objectContaining({ client: "ios" }));
  });
  it.each(["€".repeat(16_000), "😀".repeat(8_000), "\u0000".repeat(16_000)])("accepts every advertised UTF-16 unit within the JSON byte limit %#", async (text) => {
    const response = await call("/api/v1/messages", { method: "POST", headers: mutationHeaders(), body: JSON.stringify({ requestId: randomUUID(), text }) });
    expect(response.status).toBe(202); expect(handoff).toHaveBeenCalledWith(expect.objectContaining({ text }));
  });
  it("answers an expired CSRF token with invalid_csrf, keeps the login, and takes the same send once with a renewed token", async () => {
    // The page's client resends once on exactly this answer (web-api.test.ts).
    now += 12 * 60 * 60_000 + 1;
    const body = JSON.stringify({ requestId: randomUUID(), text: "after expiry" });
    const stale = await call("/api/v1/messages", { method: "POST", headers: mutationHeaders(), body });
    expect(stale.status).toBe(403); expect(JSON.parse(stale.text)).toMatchObject({ error: "invalid_csrf" });
    expect(handoff).not.toHaveBeenCalled();
    const renewed = await call("/api/v1/bootstrap");
    expect(renewed.status).toBe(200);
    const { csrfToken } = JSON.parse(renewed.text) as WebBootstrap;
    const resent = await call("/api/v1/messages", { method: "POST", headers: { ...mutationHeaders(), "x-tomo-csrf": csrfToken }, body });
    expect(resent.status).toBe(202); expect(JSON.parse(resent.text)).toMatchObject({ state: "queued" });
    expect(handoff).toHaveBeenCalledOnce();
  });
  it("reports malformed and stale cursors separately from service failures", async () => {
    const path = `/api/v1/sessions/${bootstrap.ownerId}/messages?cursor=`;
    expect((await call(`${path}bad-cursor`)).status).toBe(400);
    const cursor = Buffer.from(JSON.stringify({ time: 1, order: 1, revision: "old" })).toString("base64url");
    const response = await call(`${path}${cursor}`);
    expect(response.status).toBe(409); expect(JSON.parse(response.text)).toEqual({ error: "history_changed" });
  });
  it.each([
    ["host", "evil.example"], ["host", "localhost:9465"], ["origin", "null"], ["origin", "https://evil.example"],
    ["sec-fetch-site", "cross-site"], ["sec-fetch-site", "same-site"], ["sec-fetch-site", undefined], ["x-tomo-request", undefined],
  ])("denies hostile/missing %s=%s before private bootstrap", async (key, value) => {
    const response = await call("/api/v1/bootstrap", { headers: { [key!]: value } });
    expect(response.status).toBe(403);
    expect(response.text).not.toContain("csrfToken");
    expect(response.headers["access-control-allow-origin"]).toBeUndefined();
  });
  it("serves the page shell to a top-level navigation a phone re-issues as cross-site, and nothing else", async () => {
    const nav = { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
    for (const site of ["cross-site", "same-site"]) {
      // A discarded tab first opened from another app comes back labelled cross-site.
      const page = await call("/", { headers: { "x-tomo-request": undefined, "sec-fetch-site": site, ...nav } });
      expect(page.status).toBe(200);
      expect(page.text).not.toContain("csrfToken");
      // The same label on anything that is not a top-level document GET is still refused.
      for (const headers of [{ "sec-fetch-mode": "no-cors", "sec-fetch-dest": "document" }, { "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe" }, {}]) {
        const other = await call("/", { headers: { "x-tomo-request": undefined, "sec-fetch-site": site, ...headers } });
        expect(other.status).toBe(403);
      }
      // An API call never gets the exemption, even dressed as a navigation.
      const api = await call("/api/v1/bootstrap", { headers: { "sec-fetch-site": site, ...nav } });
      expect(api.status).toBe(403);
      expect(api.text).not.toContain("csrfToken");
    }
  });
  it("accepts a message behind the full gate, whose CSRF token is not the cookie", async () => {
    // The refusals of each missing part are rows of "the write gate" above.
    const accepted = await web.send("POST", "/api/v1/messages", { requestId: randomUUID(), text: "accepted" });
    expect(accepted.status).toBe(202); expect(handoff).toHaveBeenCalledOnce();
    expect(bootstrap.csrfToken).not.toBe(web.cookie);
  });
  it("dismisses only an interrupted request awaiting the owner", async () => {
    const requestId = randomUUID();
    // Only an interrupted request awaiting the owner can be dismissed.
    const notInterrupted = await call(`/api/v1/messages/${requestId}/dismiss`, { method: "POST", headers: mutationHeaders(), body: "{}" });
    expect(notInterrupted.status).toBe(404);
    expect(JSON.parse(notInterrupted.text).error).toBe("not_interrupted");
  });
  it("offers only owner DM and read-only groups, rejecting forged group sends", async () => {
    expect(bootstrap.sessions.map((s) => [s.kind, s.writable]).sort()).toEqual([["dm", true], ["group", false]]);
    expect(JSON.stringify(bootstrap)).not.toContain("dm:peer");
    expect(JSON.stringify(bootstrap)).not.toContain("test-owner");
    const id = webSessionId("telegram:-1");
    const history = await call(`/api/v1/sessions/${id}/messages`);
    expect(history.status).toBe(200); expect(JSON.parse(history.text).messages[0].content).toBe("Group history");
    const denied = await call("/api/v1/messages", { method: "POST", headers: mutationHeaders(),
      body: JSON.stringify({ requestId: randomUUID(), targetId: id, text: "blocked" }) });
    expect(denied.status).toBe(403); expect(handoff).not.toHaveBeenCalled();
  });
  it("rejects malformed, extra-field, oversized and non-JSON bodies", async () => {
    for (const body of ["{", JSON.stringify({ requestId: randomUUID(), text: "", senderId: "test-owner" }),
      JSON.stringify({ requestId: randomUUID(), text: "x".repeat(40_000) })]) {
      const response = await call("/api/v1/messages", { method: "POST", headers: mutationHeaders(), body });
      expect([400, 413]).toContain(response.status);
    }
    expect(handoff).not.toHaveBeenCalled();
  });
  it("a page's burst of bundle files is served whole: past the limit they wait, none is refused", async () => {
    // Big enough that its first compression keeps every request at it at once; written now, so it is not made ready at startup.
    writeFileSync(join(root, "assets", "assets", "big.js"), Array.from({ length: 20_000 }, (_, i) => `export const v${i} = ${(i * 7919) % 10_007};`).join("\n"));
    const statuses = await Promise.all(Array.from({ length: 40 }, () => call("/assets/big.js", { headers: { "accept-encoding": "br" } }).then((r) => r.status)));
    expect(statuses).toEqual(Array(40).fill(200));
  });
  it("serves only packaged assets with CSP, and denies preflights and path escapes", async () => {
    const page = await call("/"); expect(page.status).toBe(200);
    expect(page.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(page.headers["content-security-policy"]).not.toContain("unsafe-inline");
    // The app's manifest may load: Safari fetches it with the page, and refused it with `default-src 'none'` alone.
    expect(page.headers["content-security-policy"]).toContain("manifest-src 'self'");
    expect(page.headers["x-content-type-options"]).toBe("nosniff");
    expect(page.headers["referrer-policy"]).toBe("no-referrer");
    expect((await call("/assets/app-test.js")).headers["content-type"]).toContain("javascript");
    writeFileSync(join(root, "private.js"), "private data");
    symlinkSync(join(root, "private.js"), join(root, "assets", "assets", "escape.js"));
    for (const path of ["/config.json", "/../private.js", "/assets/escape.js", "/assets/%2e%2e/private.js"]) {
      const response = await call(path); expect([400, 404], path).toContain(response.status); expect(response.text).not.toContain("private data");
    }
    expect((await call("/api/v1/messages", { method: "OPTIONS", headers: { origin: "https://evil.example" } })).status).toBe(403);
  });
  it("sends /events heartbeats on the `limits.heartbeatMs` cadence", async () => {
    await web.close();
    web = await startWebService({ assetsDir: join(root, "assets"), limits: { heartbeatMs: 50 },
      data: new WebData({ sessionsDir: join(root, "sessions"), sdkSessionsDir: join(root, "sdk"), owner: { name: "owner", telegram: ["test-owner"], imessage: [] } }),
      subscribe: (fn) => channel.events.subscribe(fn), rpc: async () => ({ snapshot: channel.snapshot(), replay: null }) });
    const text = await web.readSse("/api/v1/events", (read) => read.split(": heartbeat").length > 2, { timeoutMs: 1_500 });
    expect(text).toContain("event: snapshot");
    expect(text.split(": heartbeat").length).toBeGreaterThan(2);
  });
  it("sends an SSE snapshot and live completed blocks without a browser read acknowledgment", async () => {
    const requestId = randomUUID();
    await channel.receive({ requestId, text: "stream" });
    let sent = false;
    const text = await web.readSse("/api/v1/events", (read) => {
      if (!sent && read.includes("event: snapshot")) { sent = true; void channel.send({ chatId: requestId, text: "completed block" }); }
      return read.includes("completed block");
    });
    expect(text).toContain("event: snapshot");
    expect(text).toContain('"type":"block"');
    expect(channel.snapshot().blocks[0].text).toBe("completed block");
  });
});

it("refuses a path the URL parser would rewrite, with or without a login", async () => {
  const rewritten = ["/./api/v1/events", "/x/../api/v1/events", "/%2e/api/v1/events", "/x/%2E%2e/api/v1/screen?epoch=1", "/\\api/v1/events",
    "/.\\api/v1/events", "/./api/v1/pair", "/api/v1/x/../bootstrap", "/./"];
  for (const path of rewritten) for (const headers of [{ cookie: undefined, "x-tomo-request": undefined, "sec-fetch-site": undefined }, {}]) {
    const result = await call(path, { headers });
    expect([result.status, result.text], path).toEqual([400, '{"error":"invalid_url"}']);
  }
  // Escapes the parser leaves alone, and anything in the query, are ordinary requests.
  expect((await call("/api/v1/memory/search?q=/../a%20b")).status).not.toBe(400);
  expect((await call("/%E4%BD%A0%20.png")).text).not.toContain("invalid_url");
});

it("rejects duplicate Host and absolute-form targets", () => {
  const fake = (rawHeaders: string[], url: string) => ({ rawHeaders, headers: { host: "127.0.0.1:9465" }, url, method: "GET" }) as IncomingMessage;
  expect(() => checkRequest(fake(["Host", "127.0.0.1:9465", "Host", "evil.example"], "/"), 9465, false)).toThrow();
  expect(() => checkRequest(fake(["Host", "127.0.0.1:9465"], "http://127.0.0.1:9465/"), 9465, false)).toThrow();
});

it("expires CSRF capabilities and does not accept a token from another browser", () => {
  let now = 0;
  const tokens = new CsrfTokens(() => now);
  const token = tokens.bootstrap("test-session");
  const verified = { headers: { "x-tomo-csrf": token, "content-type": "application/json" } } as unknown as IncomingMessage;
  expect(() => tokens.verify(verified, "test-session")).not.toThrow();
  expect(() => tokens.verify(verified, "other-session")).toThrow();
  now = 12 * 60 * 60_000 + 1;
  expect(() => tokens.verify(verified, "test-session")).toThrow();
});

describe("the front door's own refusals", () => {
  it("refuses a write to a page (not the API) with 405", async () => {
    const posted = await call("/", { method: "POST", headers: { origin: web.base }, body: "" });
    expect([posted.status, posted.text]).toEqual([405, '{"error":"method_not_allowed"}']);
  });

  it("refuses a ninth API request while eight are in flight, and takes one again once they finish", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let arrived = 0;
    const busy = await startWebService({ accessToken, assetsDir: join(root, "assets"), uploadsDir: join(root, "busy-uploads"),
      data: new WebData({ sessionsDir: join(root, "sessions"), sdkSessionsDir: join(root, "sdk"), owner: { name: "owner", telegram: ["test-owner"], imessage: [] }, cronDbPath: join(root, "jobs.json") }),
      rpc: async (input) => {
        if (input.method === "epoch") return channel.events.epoch;
        if (input.method !== "voice") return { snapshot: channel.snapshot(), replay: null };
        arrived++; await held;
        return { language: "auto" };
      } });
    try {
      const first = Array.from({ length: 8 }, () => busy.call("/api/v1/voice"));
      await vi.waitFor(() => expect(arrived).toBe(8));
      const ninth = await busy.call("/api/v1/voice");
      expect([ninth.status, ninth.text]).toEqual([429, '{"error":"request_limit"}']);
      release();
      expect((await Promise.all(first)).map((r) => r.status)).toEqual(Array(8).fill(200));
      expect((await busy.call("/api/v1/voice")).status).toBe(200);
    } finally { release(); await busy.close(); }
  });
});
