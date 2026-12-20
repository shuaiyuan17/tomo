import { afterEach, describe, expect, it, vi } from "vitest";
import { clampGeometry, defaultGeometry, MAX_WIDTH, MIN_WIDTH, parseScreenEvent, readGeometry, readScreen, streamWanted, updatedAgo, windowHeight, writeGeometry } from "../web/src/screen-stream.js";

describe("browser helpers", () => {
  it("parses frame events and ignores heartbeats and junk", () => {
    expect(parseScreenEvent('event: frame\ndata: {"status":"live","capturedAt":1,"jpeg":"/9j/"}')).toEqual({ status: "live", capturedAt: 1, jpeg: "/9j/" });
    expect(parseScreenEvent(": heartbeat")).toBeNull();
    expect(parseScreenEvent('event: frame\ndata: {"status":"live","capturedAt":1,"jpeg":"<script>"}')).toBeNull();
    expect(parseScreenEvent('event: frame\ndata: {"status":"hacked","capturedAt":1}')).toBeNull();
  });
  it("says how fresh the picture is", () => {
    expect(updatedAgo(10_000, 10_500)).toBe("Updated just now");
    expect(updatedAgo(10_000, 17_000)).toBe("Updated 7s ago");
    expect(updatedAgo(0, 125_000)).toBe("Updated 2m ago");
  });
});

describe("floating window", () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  const desktop = { width: 1440, height: 900 };
  it("opens bottom right, about 480 px wide, clear of the composer and inside the viewport", () => {
    const g = defaultGeometry(desktop);
    expect(g.width).toBe(480);
    expect(g.x + g.width).toBeLessThanOrEqual(desktop.width - 12);
    expect(g.y + windowHeight(g.width)).toBeLessThanOrEqual(desktop.height - 160);
    expect(g.y).toBeGreaterThanOrEqual(12);
  });
  it("clamps position and size into the viewport and the size limits", () => {
    expect(clampGeometry({ x: -500, y: -40, width: 100 }, desktop)).toEqual({ x: 12, y: 12, width: MIN_WIDTH });
    const big = clampGeometry({ x: 5000, y: 5000, width: 5000 }, desktop);
    expect(big.width).toBeLessThanOrEqual(MAX_WIDTH);
    expect(big.x + big.width).toBeLessThanOrEqual(desktop.width - 12);
    expect(big.y + windowHeight(big.width)).toBeLessThanOrEqual(desktop.height - 12);
    // A short viewport limits the width through the 16:10 height.
    const short = clampGeometry({ x: 0, y: 0, width: 1200 }, { width: 1440, height: 400 });
    expect(windowHeight(short.width)).toBeLessThanOrEqual(400 - 24);
  });
  it("restores a saved geometry clamped to today's viewport, and ignores junk", () => {
    const store = new Map<string, string>();
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } };
    expect(readGeometry(storage, desktop)).toEqual(defaultGeometry(desktop));
    writeGeometry(storage, { x: 900, y: 500, width: 520 });
    expect(readGeometry(storage, desktop)).toEqual({ x: 900, y: 500, width: 520 });
    expect(readGeometry(storage, { width: 800, height: 600 })).toEqual(clampGeometry({ x: 900, y: 500, width: 520 }, { width: 800, height: 600 }));
    store.set("tomo-screen-window", '{"x":"a"}');
    expect(readGeometry(storage, desktop)).toEqual(defaultGeometry(desktop));
    store.set("tomo-screen-window", "{oops");
    expect(readGeometry(storage, desktop)).toEqual(defaultGeometry(desktop));
    expect(readGeometry(undefined, desktop)).toEqual(defaultGeometry(desktop));
  });
  it("streams only while open, visible, connected and not paused", () => {
    const on = { open: true, live: true, visible: true, paused: false, epoch: "e" };
    expect(streamWanted(on)).toBe(true);
    for (const off of [{ open: false }, { live: false }, { visible: false }, { paused: true }, { epoch: undefined }]) expect(streamWanted({ ...on, ...off })).toBe(false);
  });
  it("closing the window (aborting) ends the read and the request", async () => {
    let aborted = false;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      const body = new ReadableStream<Uint8Array>({ start(controller) {
        controller.enqueue(new TextEncoder().encode('event: frame\ndata: {"status":"live","capturedAt":1,"jpeg":"/9j/"}\n\n'));
        init.signal!.addEventListener("abort", () => { aborted = true; controller.error(new DOMException("aborted", "AbortError")); });
      } });
      return new Response(body, { status: 200 });
    });
    const controller = new AbortController();
    const frames: unknown[] = [];
    const done = readScreen(1, "e", controller.signal, (frame) => { frames.push(frame); controller.abort(); });
    await expect(done).rejects.toThrow();
    expect(frames).toHaveLength(1);
    expect(aborted).toBe(true);
  });
});
