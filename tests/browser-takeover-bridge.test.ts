import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { egoBridgeLauncher, type BridgeHandle } from "../src/web/takeover.js";
import type { BridgeOutput } from "../src/browser-takeover/bridge.js";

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

/** The space and tab as the owner was asked about them (the fake's "shop" is space 7, p1 is target T1). */
const P1 = { space: "shop", tab: "p1", spaceId: "7", targetId: "T1" };
const launch = (target: typeof P1 = P1, ownership = "agent", extra = "") =>
  egoBridgeLauncher({ command: [process.execPath, FAKE, logPath, ownership, extra] })(target);
const press = (x: number, y: number) => ({ t: "mouse" as const, type: "down" as const, x, y, button: "left" as const, buttons: 1, clickCount: 1, modifiers: 0 });
const keyA = { t: "key" as const, type: "down" as const, key: "a", code: "KeyA", keyCode: 65, text: "a", modifiers: 0, location: 0 };
const egoLog = (): Array<{ label?: string; method?: string; params?: Record<string, unknown>; forbidden?: string; error?: string }> =>
  existsSync(logPath) ? readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];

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
  return { seen, next };
}

describe("the takeover bridge", () => {
  it("binds the one tab: frames only after start, input to that tab, a popup followed, never the whole browser", async () => {
    bridge = await launch();
    // Once connected, the socket's directory is gone: nothing else can connect, nothing is left behind.
    expect(readdirSync(tmpdir()).filter((name) => name.startsWith("tomo-tk-"))).toEqual([]);
    const out = collect(bridge);
    expect(await out.next((m) => m.t === "ready")).toEqual({ t: "ready", url: "http://example.test/login", label: "p1" });
    // A round trip through the bridge: nothing was streamed before it.
    bridge.send({ t: "url" });
    await out.next((m) => m.t === "url");
    expect(out.seen.some((m) => m.t === "frame")).toBe(false);
    expect(egoLog().some((e) => e.method === "Page.startScreencast")).toBe(false);

    bridge.send({ t: "start" });
    const frame = await out.next((m) => m.t === "frame");
    expect(frame).toMatchObject({ t: "frame", meta: { deviceWidth: 800, deviceHeight: 600 } });
    // Acked, so more frames come.
    await out.next((m) => m.t === "frame" && m.seq >= 3);

    bridge.send({ t: "mouse", type: "down", x: 10, y: 20, button: "left", buttons: 1, clickCount: 1, modifiers: 0 });
    bridge.send({ t: "mouse", type: "up", x: 10, y: 20, button: "left", buttons: 0, clickCount: 1, modifiers: 0 });
    bridge.send({ t: "key", type: "down", key: "a", code: "KeyA", keyCode: 65, text: "a", modifiers: 0, location: 0 });
    bridge.send({ t: "text", text: "你好" });
    bridge.send({ t: "compose", text: "ni", start: 2, end: 2 });
    // Out of range, and not a bridge message at all.
    bridge.send({ t: "wheel", x: -5, y: 1e9, dx: 0, dy: 99_999, modifiers: 99 });
    bridge.send({ t: "cdp", method: "Browser.close" } as never);
    bridge.send({ t: "url" });
    await out.next((m) => m.t === "url" && out.seen.filter((x) => x.t === "url").length >= 2);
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
    bridge.send({ t: "mouse", type: "down", x: 750, y: 20, button: "left", buttons: 1, clickCount: 1, modifiers: 0 });
    expect(await out.next((m) => m.t === "tab")).toEqual({ t: "tab", url: "http://example.test/popup", label: "p2", opened: true });
    expect(await out.next((m) => m.t === "hold")).toEqual({ t: "hold", url: "http://example.test/popup", reason: "tab" });
    await out.next((m) => m.t === "frame" && egoLog().some((e) => e.label === "p2" && e.method === "Page.startScreencast"));

    const last = await bridge.stop();
    bridge = undefined;
    expect(last).toEqual({ url: "http://example.test/popup", label: "p2" });
    const log = egoLog();
    expect(log.filter((e) => e.forbidden)).toEqual([]);
    expect(log.some((e) => e.label === "p9")).toBe(false);
    expect(log.filter((e) => e.label === "p2" && e.method?.startsWith("Page.")).at(-1)?.method).toBe("Page.stopScreencast");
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

  it("holds input when the page goes to another origin until the owner goes on; its own origin goes through", async () => {
    bridge = await launch();
    const out = collect(bridge);
    await out.next((m) => m.t === "ready");
    bridge.send({ t: "start" });
    await out.next((m) => m.t === "frame");
    // Same origin (a sign-in redirect): no hold.
    bridge.send(press(100, 600));
    await out.next((m) => m.t === "url" && m.url === "http://example.test/after");
    bridge.send(press(750, 300));
    expect(await out.next((m) => m.t === "hold")).toEqual({ t: "hold", url: "http://other.test/next?code=secret", reason: "origin" });
    expect(out.seen.filter((m) => m.t === "hold")).toHaveLength(1);
    bridge.send(keyA);
    bridge.send({ t: "text", text: "held-secret" });
    bridge.send({ t: "resume" });
    await out.next((m) => m.t === "resumed");
    bridge.send({ t: "text", text: "after-resume" });
    bridge.send({ t: "url" });
    await out.next((m) => m.t === "url" && out.seen.filter((x) => x.t === "url").length >= 3);
    const typed = egoLog().filter((e) => e.method === "Input.insertText" || e.method === "Input.dispatchKeyEvent").map((e) => e.params?.text);
    expect(typed).toEqual(["after-resume"]);
  });

  it("follows only a tab the shown page opened, never another new tab in the space", async () => {
    bridge = await launch();
    const out = collect(bridge);
    await out.next((m) => m.t === "ready");
    bridge.send({ t: "start" });
    await out.next((m) => m.t === "frame");
    bridge.send(press(750, 150));
    // Its opener is checked on the next tabs poll (once a second); a second poll proves it was passed over.
    await vi.waitFor(() => expect(egoLog().filter((e) => e.label === "p3" && e.method === "Target.getTargetInfo")).toHaveLength(1), { timeout: 5_000 });
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect(out.seen.some((m) => m.t === "tab" || m.t === "hold")).toBe(false);
    expect(egoLog().filter((e) => e.label === "p3").map((e) => e.method)).toEqual(["Target.getTargetInfo"]);
  });
});
