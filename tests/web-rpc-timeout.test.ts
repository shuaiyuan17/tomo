import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { fork, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { WebChannel } from "../src/channels/web.js";
import { WebData } from "../src/web/data.js";
import { SessionStore } from "../src/sessions/store.js";
import { REQUEST_RPC_BUDGET_MS, SOCKET_TIMEOUT_MS } from "../src/web/http.js";
import { MCP_RECONNECT_RPC_TIMEOUT_MS, RPC_TIMEOUT_MS, type Rpc, type WebRequest } from "../src/web/protocol.js";
import { startWebProcess, type WebProcess } from "./helpers/web-process.js";
import { API_HEADERS, channelRpc, startWebService, WEB_TEST_TOKEN } from "./helpers/web-http.js";

// A daemon whose event loop stalls (a build or a simulator hogging the
// machine; 10-19 s seen) must not fail the web requests waiting on it. The
// REAL web process runs under the supervisor; the stall is this test process
// (the daemon) blocking its own event loop when an RPC arrives, as a stuck
// daemon does: nothing it owes the web process moves until it is free again.

const owner = { name: "owner", telegram: ["1001"], imessage: [] as string[] };

/** Block the daemon's event loop (this process) for `ms` the moment the next RPC of `method` arrives. */
function stallable() {
  let next: { method: Rpc["method"]; ms: number } | undefined;
  return {
    stall(method: Rpc["method"], ms: number) { next = { method, ms }; },
    fork(entry: string, options: Parameters<typeof fork>[2]): ChildProcess {
      const child = fork(entry, [], options);
      child.prependListener("message", (value: { type?: string; input?: { method?: string } }) => {
        if (!next || value?.type !== "rpc" || value.input?.method !== next.method) return;
        const { ms } = next; next = undefined;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
      });
      return child;
    },
  };
}

interface Daemon { root: string; web: WebChannel; child: WebProcess; handled: string[]; stall(method: Rpc["method"], ms: number): void }
/** The child's deadlines are scaled by `rpcDeadlineScale` (scaled, not capped: a child that ignored the deadline http.ts hands it would still show). */
async function startDaemon(rpcDeadlineScale?: number): Promise<Daemon> {
  const root = mkdtempSync(join(tmpdir(), "tomo-web-rpc-timeout-"));
  const handled: string[] = [];
  const web = new WebChannel(owner);
  web.onMessage(async (message) => { handled.push(message.id); return true; });
  const seam = stallable();
  const child = await startWebProcess(web, { tomoHome: root, owner, sessionsDir: join(root, "sessions"), sdkSessionsDir: join(root, "sdk") },
    { fork: seam.fork, ...(rpcDeadlineScale !== undefined ? { rpcDeadlineScale } : {}) });
  await child.bootstrap();
  return { root, web, child, handled, stall: seam.stall };
}
async function stopDaemon(daemon: Daemon | undefined) {
  await daemon?.child.stop();
  await daemon?.web.stop();
  if (daemon) rmSync(daemon.root, { recursive: true, force: true });
}
const message = (requestId: string, text = "hello") => ({ requestId, text });
/**
 * GET /api/v1/bootstrap on a connection of its own: a pooled keep-alive one
 * may have been closed by the server while this process (the stalled daemon)
 * could not see it, which a real client, not stalled itself, would have seen.
 */
function bootstrap(daemon: Daemon): Promise<{ status: number; body: string }> {
  const token = readFileSync(join(daemon.root, "web-token"), "utf8").trim();
  return new Promise((resolve, reject) => {
    const req = request(`${daemon.child.base}/api/v1/bootstrap?t=${token}`, { agent: false, headers: { ...API_HEADERS } }, (res) => {
      let body = ""; res.setEncoding("utf8"); res.on("data", (part) => { body += part; });
      res.on("end", () => resolve({ status: res.statusCode!, body }));
    });
    req.on("error", reject); req.end();
  });
}

// Production deadlines scaled by 1/10: the 20 s RPC deadline is 2 s, and the
// old hard-coded 5 s one (#731) would be 0.5 s. A 1.2 s stall stands for a
// 12 s one, a 3.5 s stall for one well past the deadline.
const SCALE = 0.1;

describe("a daemon that stalls (production deadlines, scaled by 1/10)", () => {
  let daemon: Daemon;
  beforeAll(async () => { daemon = await startDaemon(SCALE); }, 20_000);
  afterAll(() => stopDaemon(daemon));

  it("still admits the message: 202 once it catches up, not 503 after 5 s", async () => {
    const requestId = randomUUID();
    daemon.stall("message", 1_200);
    const started = Date.now();
    const sent = await daemon.child.post("/api/v1/messages", message(requestId));
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_100);
    expect(sent.status).toBe(202);
    expect(JSON.parse(sent.body)).toMatchObject({ requestId, state: "queued" });
    expect(daemon.handled).toEqual([requestId]);
  }, 15_000);

  it("still serves a bootstrap (the snapshot RPC) once it catches up", async () => {
    daemon.stall("snapshot", 1_200);
    const started = Date.now();
    const response = await bootstrap(daemon);
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_100);
    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).toMatchObject({ epoch: daemon.web.events.epoch });
  }, 15_000);

  it("a message stuck past the deadline answers 503 daemon_timeout, still lands once the daemon catches up: its requestId finds it, a resend does not repeat it", async () => {
    const requestId = randomUUID();
    daemon.stall("message", 3_500);
    const sent = await daemon.child.post("/api/v1/messages", message(requestId));
    expect(sent.status).toBe(503);
    expect(JSON.parse(sent.body)).toEqual({ error: "daemon_timeout" });
    // Once the daemon is free: the receipt is there, under the client's own id.
    await vi.waitFor(async () => {
      const response = await fetch(`${daemon.child.base}/api/v1/messages/${requestId}`, { headers: daemon.child.headers() });
      expect(response.status).toBe(200);
      expect(await response.json() as WebRequest).toMatchObject({ requestId, state: "queued", text: "hello" });
    }, { timeout: 8_000, interval: 300 });
    // The idempotent resend a client makes instead returns the same receipt.
    const again = await daemon.child.post("/api/v1/messages", message(requestId));
    expect(again.status).toBe(202);
    expect(JSON.parse(again.body)).toMatchObject({ requestId, state: "queued" });
    expect(daemon.handled.filter((id) => id === requestId)).toEqual([requestId]);
    expect(daemon.web.snapshot().requests.filter((r) => r.requestId === requestId)).toHaveLength(1);
  }, 20_000);
  it("a bootstrap stuck past the deadline answers 503 daemon_timeout", async () => {
    daemon.stall("snapshot", 3_500);
    const response = await bootstrap(daemon);
    expect(response.status).toBe(503);
    expect(JSON.parse(response.body)).toEqual({ error: "daemon_timeout" });
  }, 15_000);
});

describe("RPC deadlines within one HTTP request", () => {
  it("default to 20 s, and share a budget that stays under the socket timeout", async () => {
    expect(RPC_TIMEOUT_MS).toBe(20_000);
    expect(REQUEST_RPC_BUDGET_MS).toBeLessThan(SOCKET_TIMEOUT_MS);
    const root = mkdtempSync(join(tmpdir(), "tomo-web-rpc-budget-"));
    writeFileSync(join(root, "index.html"), "<!doctype html>");
    const sessionsDir = join(root, "sessions"); const sdkSessionsDir = join(root, "sdk");
    new SessionStore(sessionsDir, 20, sdkSessionsDir).touchSession("dm:owner");
    const channel = new WebChannel(owner); channel.onMessage(async () => true);
    const deadlines: Array<[string, number | undefined]> = [];
    const plain = channelRpc(channel);
    const service = await startWebService({ assetsDir: root, data: new WebData({ sessionsDir, sdkSessionsDir, owner }),
      rpc: async (input, timeoutMs) => {
        deadlines.push([input.method, timeoutMs]);
        // An epoch check that takes 3 s leaves the write after it the rest of the budget.
        if (input.method === "epoch") { await new Promise((resolve) => setTimeout(resolve, 3_000)); return channel.events.epoch; }
        if (input.method === "mcp-reconnect") return { outcome: "reconnected" };
        if (input.method === "message") return { requestId: (input.input as { requestId: string }).requestId, state: "queued" };
        return plain(input);
      } });
    try {
      deadlines.length = 0;
      expect((await service.get(`/api/v1/bootstrap?t=${WEB_TEST_TOKEN}`)).status).toBe(200);
      expect(deadlines).toEqual([["snapshot", RPC_TIMEOUT_MS]]);
      deadlines.length = 0;
      expect((await service.send("POST", "/api/v1/messages", message(randomUUID()))).status).toBe(202);
      expect(deadlines).toEqual([["message", RPC_TIMEOUT_MS]]);
      deadlines.length = 0;
      expect((await service.send("POST", "/api/v1/mcp/reconnect", { server: "demo" })).status).toBe(200);
      expect(deadlines[0]).toEqual(["epoch", RPC_TIMEOUT_MS]);
      const [method, left] = deadlines[1];
      expect(method).toBe("mcp-reconnect");
      expect(left).toBeLessThanOrEqual(REQUEST_RPC_BUDGET_MS - 3_000);
      expect(left).toBeLessThan(MCP_RECONNECT_RPC_TIMEOUT_MS);
      expect(left).toBeGreaterThan(REQUEST_RPC_BUDGET_MS - 6_000);
    } finally {
      await service.close(); await channel.stop();
      rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);
});

describe("event streams waiting on a stalled daemon", () => {
  it("keep their slot until the snapshot RPC settles, even when the client gives up", async () => {
    const root = mkdtempSync(join(tmpdir(), "tomo-web-rpc-streams-"));
    writeFileSync(join(root, "index.html"), "<!doctype html>");
    const sessionsDir = join(root, "sessions"); const sdkSessionsDir = join(root, "sdk");
    const channel = new WebChannel(owner); channel.onMessage(async () => true);
    const plain = channelRpc(channel);
    let held: Array<() => void> | undefined;
    let waiting = 0;
    const service = await startWebService({ assetsDir: root, data: new WebData({ sessionsDir, sdkSessionsDir, owner }),
      subscribe: (fn) => channel.events.subscribe(fn),
      rpc: async (input, timeoutMs) => {
        if (input.method === "snapshot" && held) { waiting++; await new Promise<void>((resolve) => held!.push(resolve)); waiting--; }
        return plain(input, timeoutMs);
      } });
    const open = () => {
      const req = request({ host: "127.0.0.1", port: service.port, path: "/api/v1/events", headers: { ...API_HEADERS, cookie: service.cookie } });
      const status = new Promise<number>((resolve) => { req.on("response", (res) => { resolve(res.statusCode!); res.resume(); }); req.on("error", () => resolve(0)); });
      req.end();
      return { status, abort: () => req.destroy() };
    };
    try {
      held = [];
      // A client that reconnects again and again: every attempt given up on.
      const gone = Array.from({ length: 16 }, open);
      await vi.waitFor(() => expect(waiting).toBe(16));
      for (const attempt of gone) attempt.abort();
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(await open().status).toBe(429);
      expect(waiting).toBe(16);
      // The daemon catches up: the slots come back.
      const release = held; held = undefined;
      for (const resolve of release) resolve();
      await vi.waitFor(() => expect(waiting).toBe(0));
      const back = open();
      expect(await back.status).toBe(200);
      back.abort();
    } finally {
      await service.close(); await channel.stop();
      rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);
});
