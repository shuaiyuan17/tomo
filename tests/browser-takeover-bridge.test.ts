import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { connect } from "node:net";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { egoBridgeLauncher, type BridgeHandle } from "../src/web/takeover.js";
import { bridgeScript, type BridgeOutput } from "../src/browser-takeover/bridge.js";

// The real bridge script and launcher, over a real unix socket, run by a fake
// `ego-browser nodejs` (tests/fixtures/fake-ego-browser.mjs).
const FAKE = fileURLToPath(new URL("./fixtures/fake-ego-browser.mjs", import.meta.url));
let dir: string;
let logPath: string;
let bridge: BridgeHandle | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tomo-takeover-bridge-"));
  logPath = join(dir, "ego.log");
});
afterEach(async () => {
  await bridge?.stop();
  bridge = undefined;
  rmSync(dir, { recursive: true, force: true });
});

/** The space and tab as the owner was asked about them (the fake's "shop" is space 7, p1 is target T1 on example.test). */
const P1 = { space: "shop", tab: "p1", spaceId: "7", targetId: "T1", origin: "http://example.test" };
const launch = (target: typeof P1 = P1, ownership = "agent", extra = "") =>
  egoBridgeLauncher({ command: [process.execPath, FAKE, logPath, ownership, extra] })(target);
const press = (x: number, y: number, v: number) => ({ t: "mouse" as const, type: "down" as const, x, y, button: "left" as const, buttons: 1, clickCount: 1, modifiers: 0, v });
const keyA = (v: number) => ({ t: "key" as const, type: "down" as const, key: "a", code: "KeyA", keyCode: 65, text: "a", modifiers: 0, location: 0, v });
const text = (value: string, v: number) => ({ t: "text" as const, text: value, v });
const egoLog = (): Array<{ label?: string; method?: string; params?: Record<string, unknown>; forbidden?: string; error?: string }> =>
  existsSync(logPath) ? readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
const typed = () => egoLog().filter((e) => e.method === "Input.insertText" || e.method === "Input.dispatchKeyEvent").map((e) => e.params?.text);

function collect(handle: BridgeHandle) {
  const seen: BridgeOutput[] = [];
  const waiters: Array<{ test: (m: BridgeOutput) => boolean; done: (m: BridgeOutput) => void }> = [];
  handle.onMessage((m) => {
    seen.push(m);
    for (const w of [...waiters]) if (w.test(m)) { waiters.splice(waiters.indexOf(w), 1); w.done(m); }
  });
  const next = (test: (m: BridgeOutput) => boolean) => {
    const found = seen.find(test);
    return found ? Promise.resolve(found) : new Promise<BridgeOutput>((done) => waiters.push({ test, done }));
  };
  /** A round trip: everything sent before it has been handled. */
  const settle = async () => {
    const before = seen.filter((m) => m.t === "url").length;
    handle.send({ t: "url" });
    await next((m) => m.t === "url" && seen.filter((x) => x.t === "url").length > before);
  };
  return { seen, next, settle };
}

/** p1 on `url` when the owner was asked (or `asked`, moved to `url` since), and where the fake's presses take it. */
async function startedOn(sites: { url: string; go?: string[]; frame?: string }, asked = new URL(sites.url).origin) {
  writeFileSync(`${logPath}.sites`, JSON.stringify(sites));
  return started({ ...P1, origin: asked });
}
const goNext = (v: number) => press(750, 250, v);
const loadFrame = (v: number) => press(100, 450, v);

async function started(target: typeof P1 = P1) {
  bridge = await launch(target);
  const out = collect(bridge);
  await out.next((m) => m.t === "ready");
  bridge.send({ t: "start" });
  await out.next((m) => m.t === "frame");
  return { bridge, out };
}

// Each test starts the bridge as a process of its own and waits up to 10 s for its socket and
// for each message; three wait out the bridge's own 1 s poll (2.1 to 3.4 s on a quiet machine
// and on CI alike). The limit is over those waits, so a slow start fails on what did not arrive.
describe("the takeover bridge", { timeout: 30_000 }, () => {
  it("binds the one tab: frames only after start, input to that tab, a popup followed, never the whole browser", async () => {
    bridge = await launch();
    // Once connected, the socket's directory is gone: nothing else can connect, nothing is left behind.
    expect(readdirSync(tmpdir()).filter((name) => name.startsWith("tomo-tk-"))).toEqual([]);
    const out = collect(bridge);
    expect(await out.next((m) => m.t === "ready")).toEqual({ t: "ready", url: "http://example.test/login", label: "p1", v: 0 });
    // A round trip through the bridge: nothing was streamed before it.
    await out.settle();
    expect(out.seen.some((m) => m.t === "frame")).toBe(false);
    expect(egoLog().some((e) => e.method === "Page.startScreencast")).toBe(false);

    bridge.send({ t: "start" });
    const frame = await out.next((m) => m.t === "frame");
    expect(frame).toMatchObject({ t: "frame", meta: { deviceWidth: 800, deviceHeight: 600 } });
    // Acked, so more frames come.
    await out.next((m) => m.t === "frame" && m.seq >= 3);

    bridge.send({ t: "mouse", type: "down", x: 10, y: 20, button: "left", buttons: 1, clickCount: 1, modifiers: 0, v: 0 });
    bridge.send({ t: "mouse", type: "up", x: 10, y: 20, button: "left", buttons: 0, clickCount: 1, modifiers: 0, v: 0 });
    bridge.send(keyA(0));
    bridge.send(text("你好", 0));
    bridge.send({ t: "compose", text: "ni", start: 2, end: 2, v: 0 });
    // Out of range, and not a bridge message at all.
    bridge.send({ t: "wheel", x: -5, y: 1e9, dx: 0, dy: 99_999, modifiers: 99, v: 0 });
    bridge.send({ t: "cdp", method: "Browser.close" } as never);
    await out.settle();
    const calls = egoLog().filter((e) => e.method?.startsWith("Input."));
    expect(calls.map((e) => [e.label, e.method, e.params?.type])).toEqual([
      ["p1", "Input.dispatchMouseEvent", "mousePressed"],
      ["p1", "Input.dispatchMouseEvent", "mouseReleased"],
      ["p1", "Input.dispatchKeyEvent", "keyDown"],
      ["p1", "Input.insertText", undefined],
      ["p1", "Input.imeSetComposition", undefined],
      ["p1", "Input.dispatchMouseEvent", "mouseWheel"],
    ]);
    expect(calls[5]!.params).toMatchObject({ x: 0, y: 100_000, deltaY: 10_000, modifiers: 15 });
    expect(egoLog().some((e) => e.method === "Browser.close")).toBe(false);

    // A press that opens a popup: the bridge follows it (p9, there before, is never shown).
    bridge.send(press(750, 20, 0));
    expect(await out.next((m) => m.t === "tab")).toEqual({ t: "tab", url: "http://example.test/popup", label: "p2", opened: true, v: 1 });
    expect(await out.next((m) => m.t === "hold")).toEqual({ t: "hold", url: "http://example.test/popup", origin: "http://example.test", reason: "tab", v: 1 });
    await out.next((m) => m.t === "frame" && egoLog().some((e) => e.label === "p2" && e.method === "Page.startScreencast"));

    const last = await bridge.stop();
    bridge = undefined;
    expect(last).toEqual({ url: "http://example.test/popup", label: "p2" });
    const log = egoLog();
    expect(log.filter((e) => e.forbidden)).toEqual([]);
    expect(log.some((e) => e.label === "p9")).toBe(false);
    expect(log.filter((e) => e.label === "p2" && e.method?.startsWith("Page.")).at(-1)?.method).toBe("Page.stopScreencast");
  });

  it("turns each input into its CDP call, every number clamped, odd values dropped", async () => {
    const { bridge, out } = await started();
    const inputs: unknown[] = [
      null, "text", { t: 3 },
      { t: "mouse", type: "move", x: 5.5, y: "far", button: "back", buttons: 99, clickCount: -2, modifiers: 3, v: 0 },
      { t: "mouse", type: "down", x: 1, y: 2, button: "right", buttons: 2, clickCount: 9, modifiers: 1, v: 0 },
      { t: "mouse", type: "up", x: 1, y: 2, button: "right", buttons: 0, clickCount: 1, v: 0 },
      { t: "mouse", type: "down", x: 1, y: 2, button: "none", v: 0 },
      { t: "wheel", x: 1, y: 2, dx: -20_000, dy: Infinity, v: 0 },
      { t: "key", type: "down", key: "Enter", code: "Enter", keyCode: 300, modifiers: 2, location: 7, commands: ["selectAll", "rm -rf", "paste"], v: 0 },
      { t: "key", type: "down", key: "x".repeat(40), code: "KeyX", keyCode: 88, text: "xyzxyzxyzxyz", commands: [], v: 0 },
      { t: "key", type: "up", key: "x", code: "KeyX", keyCode: 88, text: "x", commands: ["copy"], v: 0 },
      { t: "key", type: "down", key: "a", code: "KeyA", keyCode: 65, commands: "copy", v: 0 },
      { t: "text", text: "", v: 0 },
      { t: "text", text: 42, v: 0 },
      { t: "compose", text: "nihao", start: -1, end: 99, v: 0 },
      { t: "compose", text: 5, start: 1, end: 1, v: 0 },
      // Meant for a later page: dropped (a move only dropped; a press also held).
      { t: "wheel", x: 1, y: 1, dx: 0, dy: 1, v: 5 },
    ];
    for (const input of inputs) bridge.send(input as never);
    await out.settle();
    const calls = egoLog().filter((e) => e.method?.startsWith("Input.")).map((e) => [e.method, e.params]);
    expect(calls).toMatchSnapshot();
    expect(out.seen.some((m) => m.t === "hold")).toBe(false);
    bridge.send({ t: "dialog", accept: true, text: "y".repeat(20), v: 0 });
    await out.next((m) => m.t === "dialog-closed");
    bridge.send({ t: "dialog", accept: "yes", v: 0 } as never);
    await out.settle();
    expect(egoLog().filter((e) => e.method === "Page.handleJavaScriptDialog").map((e) => e.params)).toEqual([{ accept: true, promptText: "y".repeat(20) }, { accept: false }]);
    bridge.send({ t: "text", text: "late", v: 4 });
    expect(await out.next((m) => m.t === "hold")).toMatchObject({ reason: "stale", v: 0 });
    bridge.send({ t: "text", text: "while held", v: 0 });
    await out.settle();
    expect(typed()).not.toContain("while held");
    expect(typed()).not.toContain("late");
  });

  it("refuses a space that is not under the agent's control", async () => {
    await expect(launch(P1, "agentDelegatedToUser")).rejects.toMatchObject({ status: 503, code: "browser_unavailable" });
    expect(egoLog()).toEqual([{ error: "that space is not under the agent's control" }]);
  });

  it("refuses a tab that is not in the space", async () => {
    await expect(launch({ ...P1, tab: "p5" })).rejects.toMatchObject({ status: 409, code: "takeover_changed" });
    expect(egoLog()).toEqual([{ error: "target_changed" }]);
  });

  it("refuses a tab or space that is not the one the owner was asked about, though the names match", async () => {
    // p1 is another target now (closed and reopened under the same label).
    await expect(launch({ ...P1, targetId: "T-old" })).rejects.toMatchObject({ status: 409, code: "takeover_changed" });
    // A space recreated under the same name.
    await expect(launch({ ...P1, spaceId: "6" })).rejects.toMatchObject({ status: 409, code: "takeover_changed" });
    // Two spaces under the name: which one is meant cannot be told.
    await expect(launch(P1, "agent", "dup")).rejects.toMatchObject({ status: 409, code: "takeover_changed" });
    expect(egoLog()).toEqual([{ error: "target_changed" }, { error: "target_changed" }, { error: "target_changed" }]);
  });

  it("holds input when the page goes to another site until the owner goes on; its own origin goes through", async () => {
    const { bridge, out } = await started();
    // Same origin (a sign-in redirect): a new page, no hold.
    bridge.send(press(100, 600, 0));
    expect(await out.next((m) => m.t === "url" && m.url === "http://example.test/after")).toMatchObject({ v: 1 });
    bridge.send(press(750, 250, 1));
    expect(await out.next((m) => m.t === "hold")).toEqual({ t: "hold", url: "http://other.test/next?code=secret", origin: "http://other.test", reason: "origin", v: 2 });
    expect(out.seen.filter((m) => m.t === "hold")).toHaveLength(1);
    bridge.send(keyA(2));
    bridge.send(text("held-secret", 2));
    bridge.send({ t: "resume", v: 2, origin: "http://other.test" });
    await out.next((m) => m.t === "resumed");
    bridge.send(text("after-resume", 2));
    await out.settle();
    expect(typed()).toEqual(["after-resume"]);
  });

  it("a hold shown is replaced by a newer one: going on from the old one lifts nothing", async () => {
    const { bridge, out } = await started();
    // To other.test, then (before the owner answers) on to third.test.
    bridge.send(press(750, 350, 0));
    await out.next((m) => m.t === "hold" && m.v === 1 && m.url === "http://other.test/next");
    await out.next((m) => m.t === "hold" && m.v === 2 && m.url === "http://third.test/c");
    bridge.send({ t: "resume", v: 1, origin: "http://other.test" });
    bridge.send(text("too-early", 2));
    await out.settle();
    expect(out.seen.some((m) => m.t === "resumed")).toBe(false);
    // The right origin with the old navigation, and the new navigation with the wrong origin: neither.
    bridge.send({ t: "resume", v: 1, origin: "http://third.test" });
    bridge.send({ t: "resume", v: 2, origin: "http://other.test" });
    await out.settle();
    expect(out.seen.some((m) => m.t === "resumed")).toBe(false);
    bridge.send({ t: "resume", v: 2, origin: "http://third.test" });
    expect(await out.next((m) => m.t === "resumed")).toEqual({ t: "resumed", v: 2 });
    bridge.send(text("on-third", 2));
    await out.settle();
    expect(typed()).toEqual(["on-third"]);
  });

  it("drops input that arrives with a navigation the owner has not seen, and holds", async () => {
    const { bridge, out } = await started();
    // The press loads another page of the same site; the key, sent before the owner saw it, is meant for the old one.
    bridge.send(press(100, 600, 0));
    bridge.send(keyA(0));
    expect(await out.next((m) => m.t === "hold")).toEqual({ t: "hold", url: "http://example.test/after", origin: "http://example.test", reason: "stale", v: 1 });
    await out.settle();
    expect(typed()).toEqual([]);
    bridge.send({ t: "resume", v: 1, origin: "http://example.test" });
    await out.next((m) => m.t === "resumed");
    // A pointer move meant for the old page is only dropped.
    bridge.send({ t: "mouse", type: "move", x: 5, y: 5, button: "none", buttons: 0, clickCount: 0, modifiers: 0, v: 0 });
    bridge.send(keyA(1));
    await out.settle();
    expect(typed()).toEqual(["a"]);
    expect(out.seen.filter((m) => m.t === "hold")).toHaveLength(1);
  });

  it("goes on without a hold within one registrable domain: the address is shown, and input for the new page reaches it", async () => {
    const { bridge, out } = await startedOn({ url: "http://login.example.com/", go: ["https://idmsa.example.com/auth?k=1", "https://a.b.example.com:8443/ok", "http://a.b.example.com/plain"] });
    bridge.send(goNext(0));
    expect(await out.next((m) => m.t === "url" && m.v === 1)).toEqual({ t: "url", url: "https://idmsa.example.com/auth?k=1", label: "p1", v: 1 });
    bridge.send(text("first", 1));
    bridge.send(goNext(1));
    await out.next((m) => m.t === "url" && m.v === 2 && m.url === "https://a.b.example.com:8443/ok");
    bridge.send(text("second", 2));
    await out.settle();
    expect(typed()).toEqual(["first", "second"]);
    expect(out.seen.some((m) => m.t === "hold")).toBe(false);
    // The page is on https now, whatever it was when the owner was asked.
    bridge.send(goNext(2));
    expect(await out.next((m) => m.t === "hold")).toMatchObject({ reason: "origin", origin: "http://a.b.example.com", v: 3 });
  });

  it.each([
    ["another registrable domain", "https://www.example.com/", "https://www.example.org/"],
    ["two names on a shared host", "https://alice.github.io/", "https://bob.github.io/"],
    ["https to http", "https://www.example.com/", "http://www.example.com/"],
  ])("holds input when the page goes to %s", async (_what, url, to) => {
    const { bridge, out } = await startedOn({ url, go: [to] });
    bridge.send(goNext(0));
    expect(await out.next((m) => m.t === "hold")).toEqual({ t: "hold", url: to, origin: new URL(to).origin, reason: "origin", v: 1 });
    bridge.send(text("held", 1));
    await out.settle();
    expect(typed()).toEqual([]);
  });

  /** The bridge with the test in the web process's place: `onAsk` answers (or not). */
  async function bridgeAsking(sites: { url: string; go?: string[]; frame?: string }, onAsk: (ask: Extract<BridgeOutput, { t: "ask" }>, answer: (id: number, same: boolean) => void) => void) {
    writeFileSync(`${logPath}.sites`, JSON.stringify(sites));
    const path = join(dir, "b.sock");
    const child = spawn(process.execPath, [FAKE, logPath], { stdio: ["pipe", "ignore", "ignore"] });
    child.stdin.end(bridgeScript({ ...P1, origin: new URL(sites.url).origin, socket: path, maxMs: 20_000, connectMs: 10_000, fps: 10, quality: 60, maxWidth: 800, maxHeight: 800 }));
    const exited = new Promise((resolve) => child.once("exit", resolve));
    await vi.waitFor(() => expect(existsSync(path)).toBe(true), { timeout: 10_000 });
    const socket = connect(path);
    const seen: BridgeOutput[] = [];
    const send = (...messages: unknown[]) => { socket.write(messages.map((m) => `${JSON.stringify(m)}\n`).join("")); };
    let buffer = "";
    socket.setEncoding("utf8").on("data", (chunk: string) => {
      const lines = (buffer + chunk).split("\n");
      buffer = lines.pop()!;
      for (const line of lines) {
        const m = JSON.parse(line) as BridgeOutput;
        seen.push(m);
        if (m.t === "ask") onAsk(m, (id, same) => send({ t: "answer", id, same }));
      }
    });
    return { seen, send, stop: async () => { send({ t: "stop" }); await exited; } };
  }

  it("holds when the web process does not answer whether it is the same site", async () => {
    // An answer to some other question is not this one's.
    const { seen, send, stop } = await bridgeAsking({ url: "https://login.example.com/", go: ["https://www.example.com/"] }, (ask, answer) => answer(ask.id + 1, true));
    send(goNext(0), text("typed", 1));
    await vi.waitFor(() => expect(seen.find((m) => m.t === "hold")).toMatchObject({ reason: "origin", origin: "https://www.example.com" }), { timeout: 10_000 });
    expect(seen.find((m) => m.t === "ask")).toEqual({ t: "ask", id: 1, from: "https://login.example.com", to: "https://www.example.com" });
    await stop();
    expect(typed()).toEqual([]);
  });

  it("input waiting on a frame's answer does not reach another site the page went to meanwhile", async () => {
    const { seen, send, stop } = await bridgeAsking({ url: "https://www.example.com/", frame: "https://auth.example.com/widget" }, (ask, answer) => {
      if (ask.to === "https://auth.example.com") writeFileSync(`${logPath}.go`, "https://www.example.org/");
      answer(ask.id, ask.to === "https://auth.example.com");
    });
    send(loadFrame(0), text("typed", 0));
    await vi.waitFor(() => expect(seen.find((m) => m.t === "hold")).toMatchObject({ reason: "origin", origin: "https://www.example.org", v: 1 }), { timeout: 10_000 });
    await stop();
    expect(typed()).toEqual([]);
  });

  it("a page that never stops moving within its site does not keep input, or the stop behind it, waiting", async () => {
    let n = 0;
    const { seen, send, stop } = await bridgeAsking({ url: "https://www.example.com/", frame: "https://auth.example.com/widget" }, (ask, answer) => {
      writeFileSync(`${logPath}.go`, `https://w${++n}.example.com/`);
      answer(ask.id, true);
    });
    send(loadFrame(0), text("typed", 0));
    await vi.waitFor(() => expect(seen.find((m) => m.t === "hold")).toMatchObject({ reason: "stale" }), { timeout: 5_000 });
    await stop();
    expect(typed()).toEqual([]);
  });

  it("asks once about a frame of the page's own site, however often it loads", async () => {
    const { seen, send, stop } = await bridgeAsking({ url: "https://www.example.com/", frame: "https://auth.example.com/widget" }, (ask, answer) => answer(ask.id, true));
    send(loadFrame(0), loadFrame(0), loadFrame(0), text("typed", 0));
    await vi.waitFor(() => expect(typed()).toHaveLength(1), { timeout: 5_000 });
    await stop();
    expect(seen.filter((m) => m.t === "ask")).toHaveLength(1);
    expect(seen.some((m) => m.t === "hold")).toBe(false);
  });

  it.each([
    ["the site's own", "http://www.example.com/frame", false],
    ["one gone on with", "http://widget.example.org/", true],
  ])("an http frame let in on an http page (%s) holds once the page is on https", async (_what, frame, asks) => {
    const { bridge, out } = await startedOn({ url: "http://www.example.com/", go: ["https://www.example.com/"], frame });
    bridge.send(loadFrame(0));
    let v = 0;
    if (asks) {
      await out.next((m) => m.t === "hold" && m.v === 1);
      bridge.send({ t: "resume", v: 1, origin: new URL(frame).origin });
      await out.next((m) => m.t === "resumed");
      v = 1;
    }
    bridge.send(goNext(v));
    await out.next((m) => m.t === "url" && m.v === v + 1 && m.url === "https://www.example.com/");
    bridge.send(loadFrame(v + 1));
    expect(await out.next((m) => m.t === "hold" && m.v === v + 2)).toMatchObject({ reason: "frame", origin: new URL(frame).origin });
  });

  it("an https frame gone on with stays let in as the page moves within its site", async () => {
    const { bridge, out } = await startedOn({ url: "http://www.example.com/", go: ["https://login.example.com/"], frame: "https://widget.example.org/" });
    bridge.send(loadFrame(0));
    await out.next((m) => m.t === "hold");
    bridge.send({ t: "resume", v: 1, origin: "https://widget.example.org" });
    await out.next((m) => m.t === "resumed");
    bridge.send(goNext(1));
    await out.next((m) => m.t === "url" && m.v === 2 && m.url === "https://login.example.com/");
    bridge.send(loadFrame(2));
    bridge.send(text("typed", 2));
    await out.settle();
    expect(typed()).toEqual(["typed"]);
    expect(out.seen.filter((m) => m.t === "hold")).toHaveLength(1);
  });

  it("input sent before the owner saw the same site's new page is held as stale, not sent", async () => {
    const { bridge, out } = await startedOn({ url: "https://login.example.com/", go: ["https://www.example.com/pay"] });
    bridge.send(goNext(0));
    bridge.send(keyA(0));
    expect(await out.next((m) => m.t === "hold")).toMatchObject({ reason: "stale", origin: "https://www.example.com", v: 1 });
    await out.settle();
    expect(typed()).toEqual([]);
  });

  it("starts without a hold when the tab only moved within its site since the owner was asked", async () => {
    const { bridge, out } = await startedOn({ url: "https://www.example.com/in" }, "https://login.example.com");
    expect(out.seen[0]).toMatchObject({ t: "ready", url: "https://www.example.com/in" });
    bridge.send(text("typed", 0));
    await out.settle();
    expect(typed()).toEqual(["typed"]);
    expect(out.seen.some((m) => m.t === "hold")).toBe(false);
  });

  it("a frame from the page's own site passes; one from another name on a shared host holds", async () => {
    const own = await startedOn({ url: "https://www.example.com/", frame: "https://auth.example.com/widget" });
    own.bridge.send(loadFrame(0));
    own.bridge.send(text("typed", 0));
    await own.out.settle();
    expect(typed()).toEqual(["typed"]);
    expect(own.out.seen.some((m) => m.t === "hold")).toBe(false);
    await own.bridge.stop();
    const shared = await startedOn({ url: "https://alice.github.io/", frame: "https://bob.github.io/widget" });
    shared.bridge.send(loadFrame(0));
    expect(await shared.out.next((m) => m.t === "hold")).toMatchObject({ reason: "frame", origin: "https://bob.github.io" });
  });

  it("starts held when the tab left the site it was on when the owner was asked", async () => {
    bridge = await launch({ ...P1, origin: "http://old.test" });
    const out = collect(bridge);
    await out.next((m) => m.t === "ready");
    expect(await out.next((m) => m.t === "hold")).toEqual({ t: "hold", url: "http://example.test/login", origin: "http://example.test", reason: "start", v: 0, from: "http://old.test" });
    bridge.send({ t: "start" });
    await out.next((m) => m.t === "frame");
    bridge.send(text("before", 0));
    bridge.send({ t: "resume", v: 0, origin: "http://example.test" });
    await out.next((m) => m.t === "resumed");
    bridge.send(text("after", 0));
    await out.settle();
    expect(typed()).toEqual(["after"]);
  });

  it("holds when a frame loads from an origin not seen on the site; one gone on with, or the site's own, passes", async () => {
    const { bridge, out } = await started();
    bridge.send(press(100, 350, 0));
    await out.settle();
    expect(out.seen.some((m) => m.t === "hold")).toBe(false);
    bridge.send(press(100, 450, 0));
    expect(await out.next((m) => m.t === "hold")).toEqual({ t: "hold", url: "http://widget.test/c?k=1", origin: "http://widget.test", reason: "frame", v: 1 });
    bridge.send(text("held", 1));
    bridge.send({ t: "resume", v: 1, origin: "http://widget.test" });
    await out.next((m) => m.t === "resumed");
    bridge.send(press(100, 450, 1));
    bridge.send(text("typed", 1));
    await out.settle();
    expect(out.seen.filter((m) => m.t === "hold")).toHaveLength(1);
    expect(typed()).toEqual(["typed"]);
  });

  it("follows only a tab the shown page opened, never another new tab in the space", async () => {
    const { bridge, out } = await started();
    bridge.send(press(750, 150, 0));
    // Its opener is checked on the next tabs poll (once a second); a second poll proves it was passed over.
    await vi.waitFor(() => expect(egoLog().filter((e) => e.label === "p3" && e.method === "Target.getTargetInfo")).toHaveLength(1), { timeout: 5_000 });
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect(out.seen.some((m) => m.t === "tab" || m.t === "hold")).toBe(false);
    expect(egoLog().filter((e) => e.label === "p3").map((e) => e.method)).toEqual(["Target.getTargetInfo"]);
  });

  it("follows a popup only from the tab shown now, not from one shown before", async () => {
    const { bridge, out } = await started();
    bridge.send(press(750, 20, 0));
    await out.next((m) => m.t === "hold" && m.reason === "tab");
    bridge.send({ t: "resume", v: 1, origin: "http://example.test" });
    await out.next((m) => m.t === "resumed");
    // p2 is shown; p4 opens with p1 as its opener.
    bridge.send(press(750, 20, 1));
    await vi.waitFor(() => expect(egoLog().filter((e) => e.label === "p4" && e.method === "Target.getTargetInfo")).toHaveLength(1), { timeout: 5_000 });
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect(out.seen.filter((m) => m.t === "tab").map((m) => m.t === "tab" && m.label)).toEqual(["p2"]);
  });
});
