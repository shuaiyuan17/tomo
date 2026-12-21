import { describe, expect, it } from "vitest";
import { TakeoverHost, type BridgeHandle, type BridgeLauncher } from "../src/web/takeover.js";
import { WebError } from "../src/web/protocol.js";
import type { BridgeInput, BridgeOutput } from "../src/browser-takeover/bridge.js";
import type { WebTakeoverEvent } from "../src/web/takeover-protocol.js";

const ID = "22222222-2222-4222-8222-222222222222";
const TARGET = { space: "shop", tab: "p1", spaceId: "7", targetId: "T1", origin: "https://example.com", site: "example.com" };

/** An in-memory bridge: records what it was sent, emits what the test says. */
function fakeBridge() {
  const sent: BridgeInput[] = [];
  const listeners: Array<(m: BridgeOutput) => void> = [];
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => { resolveClosed = resolve; });
  let stopped = 0;
  const handle: BridgeHandle = {
    send: (m) => { sent.push(m); },
    onMessage: (fn) => { listeners.push(fn); },
    stop: async () => { stopped++; resolveClosed(); return { url: "https://example.com/done", label: "p1" }; },
    closed,
  };
  return { handle, sent, emit: (m: BridgeOutput) => { for (const fn of listeners) fn(m); }, stopped: () => stopped, die: () => resolveClosed() };
}

function harness(opts: { launch?: BridgeLauncher } = {}) {
  let now = 5_000_000;
  const bridge = fakeBridge();
  const reports: Array<[string, string, string?, string?]> = [];
  const host = new TakeoverHost({
    launch: opts.launch ?? (async () => bridge.handle),
    report: async (id, result, url, label) => { reports.push([id, result, url, label]); },
    now: () => now,
    tickMs: 60_000,
    idleMs: 1_000,
    maxMs: 10_000,
    ticketMs: 500,
  });
  const viewer = () => {
    const events: WebTakeoverEvent[] = [];
    let closed = false;
    return { events, send: (e: WebTakeoverEvent) => { events.push(e); return true; }, close: () => { closed = true; }, closed: () => closed };
  };
  const deadlines = () => (host as unknown as { checkDeadlines(live: unknown): void }).checkDeadlines((host as unknown as { live: unknown }).live);
  return { host, bridge, reports, viewer, advance: (ms: number) => { now += ms; }, deadlines };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const code = (fn: () => unknown) => { try { fn(); } catch (e) { return e instanceof WebError ? `${e.status} ${e.code}` : String(e); } return "ok"; };

describe("TakeoverHost", () => {
  it("starts no bridge before accept, and one bridge per takeover", async () => {
    let launches = 0;
    const h = harness({ launch: async () => { launches++; return fakeBridge().handle; } });
    expect(code(() => h.host.ticket(ID))).toBe("404 takeover_closed");
    expect(launches).toBe(0);
    await h.host.start(ID, TARGET);
    await h.host.start(ID, TARGET);
    expect(launches).toBe(1);
    await expect(h.host.start("33333333-3333-4333-8333-333333333333", TARGET)).rejects.toMatchObject({ status: 409, code: "takeover_busy" });
  });

  it("a ticket opens one view once, and only before it expires", async () => {
    const h = harness();
    const { token } = await h.host.start(ID, TARGET);
    const v = h.viewer();
    h.host.attach(ID, token, v.send, v.close);
    expect(v.events[0]).toMatchObject({ type: "viewer", site: "example.com" });
    expect(code(() => h.host.attach(ID, token, v.send, v.close))).toBe("403 takeover_ticket");
    const late = h.host.ticket(ID);
    h.advance(500);
    expect(code(() => h.host.attach(ID, late.token, v.send, v.close))).toBe("403 takeover_ticket");
    expect(code(() => h.host.attach(ID, "x".repeat(32), v.send, v.close))).toBe("403 takeover_ticket");
  });

  it("the first view starts the picture; a newer view replaces the older, whose input is refused", async () => {
    const h = harness();
    const first = h.viewer();
    h.host.attach(ID, (await h.host.start(ID, TARGET)).token, first.send, first.close);
    expect(h.bridge.sent).toEqual([{ t: "start" }]);
    h.bridge.emit({ t: "frame", seq: 1, data: "AAAA", meta: { deviceWidth: 800, deviceHeight: 600 } });
    const firstKey = (first.events[0] as { viewer: string }).viewer;
    // Input carries the page the view had shown.
    h.host.input(ID, firstKey, 3, [{ t: "text", text: "a" }]);
    expect(h.bridge.sent.at(-1)).toEqual({ t: "text", text: "a", v: 3 });

    const second = h.viewer();
    h.host.attach(ID, h.host.ticket(ID).token, second.send, second.close);
    expect(first.events.at(-1)).toEqual({ type: "replaced" });
    expect(first.closed()).toBe(true);
    expect(second.events).toContainEqual({ type: "frame", seq: 1, jpeg: "AAAA", width: 800, height: 600 });
    expect(h.bridge.sent.slice(-2)).toEqual([{ t: "release" }, { t: "shot" }]);
    expect(code(() => h.host.input(ID, firstKey, 3, [{ t: "text", text: "b" }]))).toBe("409 takeover_viewer");
    expect(h.bridge.sent.some((m) => m.t === "text" && m.text === "b")).toBe(false);
  });

  it("give back stops the bridge and reports done with the tab's last address", async () => {
    const h = harness();
    const v = h.viewer();
    h.host.attach(ID, (await h.host.start(ID, TARGET)).token, v.send, v.close);
    expect(await h.host.finish(ID, "done")).toBe(true);
    expect(h.bridge.stopped()).toBe(1);
    expect(h.reports).toEqual([[ID, "done", "https://example.com/done", "p1"]]);
    expect(v.events.at(-1)).toEqual({ type: "ended", reason: "finished" });
    expect(h.host.runningId).toBeUndefined();
    expect(await h.host.finish(ID, "done")).toBe(false);
  });

  it("ends as expired after the idle time without input, and after the hard limit with it", async () => {
    const h = harness();
    await h.host.start(ID, TARGET);
    h.advance(999);
    h.deadlines();
    expect(h.reports).toEqual([]);
    h.advance(1);
    h.deadlines();
    await settle();
    expect(h.reports).toEqual([[ID, "expired", "https://example.com/done", "p1"]]);

    const g = harness();
    const v = g.viewer();
    g.host.attach(ID, (await g.host.start(ID, TARGET)).token, v.send, v.close);
    const key = (v.events[0] as { viewer: string }).viewer;
    for (let i = 0; i < 11; i++) { g.advance(900); g.host.input(ID, key, 0, [{ t: "release" }]); g.deadlines(); }
    expect(g.reports).toEqual([]);
    g.advance(100);
    g.deadlines();
    await settle();
    expect(g.reports.map((r) => r[1])).toEqual(["expired"]);
  });

  it("a launch that fails reports unreachable and leaves nothing running", async () => {
    const h = harness({ launch: async () => { throw new Error("no ego"); } });
    await expect(h.host.start(ID, TARGET)).rejects.toMatchObject({ status: 503, code: "browser_unavailable" });
    expect(h.reports).toEqual([[ID, "unreachable", undefined, undefined]]);
    expect(h.host.runningId).toBeUndefined();
  });

  it("stops when the daemon no longer has it active, and says so once the bridge is gone", async () => {
    let gone!: () => void;
    const bridge = fakeBridge();
    const slow: BridgeHandle = { ...bridge.handle, stop: () => new Promise((resolve) => { gone = () => resolve({ url: "https://example.com/x?y=1", label: "p1" }); }) };
    const h = harness({ launch: async () => slow });
    await h.host.start(ID, TARGET);
    h.host.daemonList([{ id: ID, state: "active" }]);
    expect(h.host.runningId).toBe(ID);
    h.host.daemonList([]);
    await settle();
    // Still stopping: the daemon keeps the browser held.
    expect(h.reports).toEqual([]);
    gone();
    await settle();
    expect(h.reports).toEqual([[ID, "stopped", "https://example.com/x", "p1"]]);
    expect(h.host.runningId).toBeUndefined();
  });

  it("a bridge that goes by itself ends the takeover as expired", async () => {
    const h = harness();
    await h.host.start(ID, TARGET);
    h.bridge.die();
    await settle();
    await settle();
    expect(h.reports.map((r) => r[1])).toEqual(["expired"]);
  });

  it("given up while the bridge is still starting: the bridge stops as soon as it is up, and nothing is shown", async () => {
    let up!: (handle: BridgeHandle) => void;
    const bridge = fakeBridge();
    const h = harness({ launch: () => new Promise<BridgeHandle>((resolve) => { up = resolve; }) });
    const starting = h.host.start(ID, TARGET);
    // Can't do it from the card: taken here, and the daemon is told only once the bridge is gone.
    expect(await h.host.finish(ID, "failed")).toBe(true);
    expect(h.reports).toEqual([]);
    up(bridge.handle);
    await expect(starting).rejects.toMatchObject({ status: 409, code: "takeover_closed" });
    expect(bridge.stopped()).toBe(1);
    expect(bridge.sent).toEqual([]);
    expect(h.host.runningId).toBeUndefined();
    expect(h.reports).toEqual([[ID, "failed", undefined, undefined]]);
  });

  it("given up while the bridge is starting and its launch then fails: told after, as the owner ended it", async () => {
    let fail!: () => void;
    const h = harness({ launch: () => new Promise<BridgeHandle>((_resolve, reject) => { fail = () => reject(new Error("no ego")); }) });
    const starting = h.host.start(ID, TARGET);
    expect(await h.host.finish(ID, "failed")).toBe(true);
    fail();
    await expect(starting).rejects.toMatchObject({ status: 409, code: "takeover_closed" });
    expect(h.reports).toEqual([[ID, "failed", undefined, undefined]]);
  });

  it("closed by the daemon while the bridge is still starting: the same", async () => {
    let up!: (handle: BridgeHandle) => void;
    const bridge = fakeBridge();
    const h = harness({ launch: () => new Promise<BridgeHandle>((resolve) => { up = resolve; }) });
    const starting = h.host.start(ID, TARGET);
    h.host.daemonList([{ id: ID, state: "pending" }]);
    h.host.daemonList([]);
    up(bridge.handle);
    await expect(starting).rejects.toMatchObject({ status: 409, code: "takeover_closed" });
    expect(bridge.stopped()).toBe(1);
    expect(h.host.runningId).toBeUndefined();
    expect(h.reports).toEqual([[ID, "stopped", undefined, undefined]]);
  });

  it("a tab that changed since the request is reported as changed", async () => {
    const h = harness({ launch: async () => { throw new WebError(409, "takeover_changed"); } });
    await expect(h.host.start(ID, TARGET)).rejects.toMatchObject({ status: 409, code: "takeover_changed" });
    expect(h.reports).toEqual([[ID, "changed", undefined, undefined]]);
  });

  it("shows addresses without query or fragment, and a hold reaches a view that opens later", async () => {
    const h = harness();
    await h.host.start(ID, TARGET);
    h.bridge.emit({ t: "ready", url: "https://example.com/login?next=/x#y", label: "p1", v: 0 });
    h.bridge.emit({ t: "hold", url: "https://other.example/cb?code=one-time", origin: "https://other.example", reason: "start", v: 0, from: "https://example.com" });
    const v = h.viewer();
    h.host.attach(ID, h.host.ticket(ID).token, v.send, v.close);
    expect(v.events).toContainEqual({ type: "page", url: "https://example.com/login", label: "p1", v: 0 });
    expect(v.events).toContainEqual({ type: "hold", url: "https://other.example/cb", origin: "https://other.example", reason: "start", v: 0, from: "https://example.com" });
    expect(JSON.stringify(v.events)).not.toContain("one-time");
    const key = (v.events[0] as { viewer: string }).viewer;
    // Going on names the hold it answers; the page number of the batch is not stamped on it.
    h.host.input(ID, key, 4, [{ t: "resume", v: 0, origin: "https://other.example" }]);
    expect(h.bridge.sent.at(-1)).toEqual({ t: "resume", v: 0, origin: "https://other.example" });
    h.bridge.emit({ t: "resumed", v: 0 });
    const w = h.viewer();
    h.host.attach(ID, h.host.ticket(ID).token, w.send, w.close);
    expect(w.events.some((e) => e.type === "hold")).toBe(false);
  });
});
