import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MAX_ASSET_BYTES } from "../src/home/files.js";
import type { HomeScene } from "../src/home/scene.js";
import type { HomeStatus } from "../src/home/status.js";
import { EmbeddedRoom, type MakeStage } from "../web/src/home/embed/room.js";
import { homeStatusSchema, MAX_PICTURE_CHARS, toPageSchema, type FromPage } from "../web/src/home/embed/protocol.js";
import type { StageState } from "../web/src/home/three/stage.js";

const NOW = 1_800_000_000_000;
const SCENE: HomeScene = { version: 1, room: { size: [6, 3, 6], floor: "#a9825b", walls: "#d9cdb6", backdrop: "#102030" }, objects: [] };
const status = (over: Partial<HomeStatus> = {}): HomeStatus => ({ working: false, subagents: [], tasks: 0, compacting: false, at: 5_000, ...over });
const room = (over: Record<string, unknown> = {}) => ({ v: 1, type: "room", revision: "r1", scene: SCENE, status: status(), ...over });
const display = (over: Record<string, unknown> = {}) => ({ v: 1, type: "display", theme: "light", locale: "en", paused: false, reducedMotion: false, maxFps: null, stats: false,
  insets: { top: 0, right: 0, bottom: 0, left: 0 }, ...over });
const PNG = "data:image/png;base64,iVBORw0KGgo=";

describe("what the page takes", () => {
  it("takes each message as documented", () => {
    for (const message of [room(), { v: 1, type: "status", status: status() }, { v: 1, type: "picture", revision: "r1", name: "art.png", data: PNG },
      { v: 1, type: "picture", revision: "r1", name: "art.png", data: null }, display(), { v: 1, type: "reset-view" }]) expect(toPageSchema.safeParse(message).error).toBeUndefined();
  });
  it("refuses another version, an unknown type or field, and a scene that is not one", () => {
    for (const message of [null, "room", room({ v: 2 }), room({ extra: 1 }), room({ scene: { ...SCENE, script: "alert(1)" } }), room({ revision: "x".repeat(81) }),
      { v: 1, type: "eval", code: "1" }, display({ theme: "sepia" }), display({ maxFps: 0 })]) expect(toPageSchema.safeParse(message).success).toBe(false);
  });
  it("takes a picture only as a data: URL of a picture type, under a plain name", () => {
    const picture = (over: object) => toPageSchema.safeParse({ v: 1, type: "picture", revision: "r1", name: "art.png", data: PNG, ...over }).success;
    for (const data of ["https://example.com/a.png", "data:text/html;base64,AAAA", "javascript:alert(1)", "data:image/png;base64,AA\"AA", "data:image/png;base64," + "A".repeat(MAX_PICTURE_CHARS)]) expect(picture({ data })).toBe(false);
    for (const name of ["../art.png", "a/b.png", "art.html", ""]) expect(picture({ name })).toBe(false);
  });
  it("has room for the largest picture the server serves", () => {
    expect("data:image/svg+xml;base64,".length + Math.ceil(MAX_ASSET_BYTES / 3) * 4).toBeLessThanOrEqual(MAX_PICTURE_CHARS);
  });
  it("keeps every field of a full status", () => {
    const full: Required<HomeStatus> = { working: true, by: "owner", tool: "shell", subagents: [{ id: "a", type: "subsession", task: "<b>title</b>", fill: 0.5 }], tasks: 1, cronAt: 1, nextJobAt: 2,
      compacting: false, fill: 0.25, trouble: "retry", idleSince: 3, pet: "happy", sky: { weather: "rain", phase: "dusk", progress: 0.4, tempC: 8 }, at: 4 };
    expect(homeStatusSchema.parse(full)).toEqual(full);
  });
});

describe("the embedded room", () => {
  let clock = NOW;
  let said: FromPage[];
  let calls: Array<[string, ...unknown[]]>;
  let pictures: (name: string, revision: string) => Promise<string>;
  type Stage = ReturnType<MakeStage>;
  let stage: Stage;
  const elements = () => ({ page: { className: "light", style: { backgroundColor: "" } }, box: { clientWidth: 390, clientHeight: 700 } });
  let dom: ReturnType<typeof elements>;
  const open = () => new EmbeddedRoom(dom, { width: 780, height: 1400 }, (ask) => { pictures = ask; return stage; }, (message) => said.push(message), () => clock);
  const states = () => calls.filter(([name]) => name === "setState").map(([, state]) => state as StageState);

  beforeEach(() => {
    vi.useFakeTimers();
    clock = NOW; said = []; calls = []; dom = elements();
    const note = (name: string) => (...args: unknown[]) => { calls.push([name, ...args]); };
    stage = { setScene: note("setScene"), setState: note("setState"), setBackdrop: note("setBackdrop"), setInsets: note("setInsets"), resize: note("resize"), redraw: note("redraw"), pause: note("pause"), resume: note("resume"),
      invalidate: note("invalidate"), resetView: note("resetView"), isMoved: () => true, maxFps: Infinity, reducedMotion: false, onFrame: undefined, onView: undefined } as Stage;
  });
  afterEach(() => { vi.useRealTimers(); });

  it("says it is ready, draws nothing until told how, then says the room is drawn", () => {
    const page = open();
    expect(said).toEqual([{ v: 1, type: "ready" }]);
    page.receive(room());
    expect(states()).toHaveLength(0);
    page.receive(display());
    expect(states()).toHaveLength(1);
    stage.onFrame!(4, 0);
    stage.onFrame!(4, 16);
    expect(said.slice(1)).toEqual([{ v: 1, type: "drawn", revision: "r1" }]);
  });
  it("says so when there is no WebGL, and takes messages quietly after", () => {
    const page = new EmbeddedRoom(dom, { width: 1, height: 1 }, () => { throw new Error("no webgl"); }, (message) => said.push(message));
    page.receive(room());
    expect(said).toEqual([{ v: 1, type: "failed", reason: "webgl" }]);
  });
  it("refuses what is not a message, naming only a type it knows", () => {
    const page = open();
    page.receive({ v: 1, type: "room" });
    page.receive({ v: 1, type: "<img src=x>" });
    page.receive(undefined);
    expect(said.slice(1)).toEqual([{ v: 1, type: "refused", what: "room" }, { v: 1, type: "refused", what: "unknown" }, { v: 1, type: "refused", what: "unknown" }]);
    expect(calls.some(([name]) => name === "setScene")).toBe(false);
  });
  it("builds a revision once; the same one again only brings its status", () => {
    const page = open();
    page.receive(display()); page.receive(room());
    page.receive(room({ status: status({ working: true, by: "cron", at: 6_000 }) }));
    expect(calls.filter(([name]) => name === "setScene")).toHaveLength(1);
    expect([...states().at(-1)!.conditions]).toEqual(expect.arrayContaining(["working", "by:cron"]));
    page.receive(room({ revision: "r2" }));
    expect(calls.filter(([name]) => name === "setScene")).toHaveLength(2);
  });
  it("never goes back to an older status (a read and an event that crossed)", () => {
    const page = open();
    page.receive(display()); page.receive(room({ status: status({ working: true, at: 9_000 }) }));
    const before = states().length;
    page.receive({ v: 1, type: "status", status: status({ at: 8_000 }) });
    expect(states()).toHaveLength(before);
  });
  it("puts the daemon's times on its own clock and says them in the app's language", () => {
    const page = open();
    page.receive(display({ locale: "zh-Hans" }));
    page.receive(room({ status: status({ idleSince: 5_000 - 20 * 60_000 }) }));
    expect(states().at(-1)!.values.idle).toMatch(/20\s*分/);
    page.receive(display({ locale: "en" }));
    expect(states().at(-1)!.values.idle).toMatch(/20 min/);
  });
  it("counts a status the app kept from when the app heard it", () => {
    const page = open();
    page.receive(display());
    page.receive(room({ status: status({ idleSince: 5_000 - 20 * 60_000 }), heardAgoMs: 10 * 60_000 }));
    expect(states().at(-1)!.values.idle).toMatch(/30 min/);
  });
  it("asks for a picture and hands it over once, for the revision it belongs to", async () => {
    const page = open();
    page.receive(display()); page.receive(room());
    const art = pictures("art.png", "r1"), gone = pictures("gone.png", "r1");
    expect(said.slice(-2)).toEqual([{ v: 1, type: "need", revision: "r1", name: "art.png" }, { v: 1, type: "need", revision: "r1", name: "gone.png" }]);
    page.receive({ v: 1, type: "picture", revision: "r0", name: "art.png", data: PNG.replace("iV", "AA") });
    page.receive({ v: 1, type: "picture", revision: "r1", name: "art.png", data: PNG });
    page.receive({ v: 1, type: "picture", revision: "r1", name: "gone.png", data: null });
    await expect(art).resolves.toBe(PNG);
    await expect(gone).rejects.toThrow();
  });
  it("lets go of the pictures of a room that was replaced", async () => {
    const page = open();
    page.receive(display()); page.receive(room());
    const art = pictures("art.png", "r1");
    page.receive(room({ revision: "r2" }));
    await expect(art).rejects.toThrow();
  });
  it("paused, it neither draws nor wakes; resumed, it catches up", () => {
    const page = open();
    page.receive(display()); page.receive(room());
    page.receive(display({ paused: true }));
    expect(calls.slice(-2).map(([name]) => name)).toEqual(["pause", "redraw"]);
    page.resize();
    expect(calls.slice(-2).map(([name]) => name)).toEqual(["resize", "redraw"]);
    expect(vi.getTimerCount()).toBe(0);
    page.receive({ v: 1, type: "status", status: status({ working: true, at: 7_000 }) });
    const before = states().length;
    page.receive(display());
    expect(states()).toHaveLength(before + 1);
    expect([...states().at(-1)!.conditions]).toContain("working");
  });
  it("follows the app's display: insets, frame cap, motion, and the backdrop by theme", () => {
    const page = open();
    page.receive(room());
    page.receive(display({ theme: "dark", maxFps: 30, reducedMotion: true, insets: { top: 60, right: 1, bottom: 90, left: 2 } }));
    expect(calls.filter(([name]) => name === "setInsets").at(-1)![1]).toEqual({ top: 60, right: 1, bottom: 90, left: 2 });
    expect(stage).toMatchObject({ maxFps: 30, reducedMotion: true });
    expect(dom.page).toMatchObject({ className: "dark", style: { backgroundColor: "#102030" } });
    page.receive(display());
    expect(dom.page).toMatchObject({ className: "light", style: { backgroundColor: "" } });
    expect(stage.maxFps).toBe(Infinity);
  });
  it("says when the view is moved, and counts frames only when asked", () => {
    const page = open();
    page.receive(display()); page.receive(room());
    stage.onView!({} as never); stage.onView!({} as never);
    expect(said.filter((m) => m.type === "view")).toEqual([{ v: 1, type: "view", moved: true }]);
    page.receive(display({ stats: true }));
    stage.onFrame!(4, 0); stage.onFrame!(6, 33.3);
    vi.advanceTimersByTime(1_000);
    expect(said.at(-1)).toEqual({ v: 1, type: "stats", fps: 2, cpuMs: 5, worstMs: 33.3, width: 780, height: 1400 });
    page.receive(display({ stats: true, paused: true }));
    const before = said.length;
    vi.advanceTimersByTime(3_000);
    expect(said).toHaveLength(before);
    page.receive(display());
    vi.advanceTimersByTime(5_000);
    expect(said).toHaveLength(before);
  });
});

describe("the built page", () => {
  it("is one file that allows itself only its own script and style, and names nothing to fetch", { timeout: 60_000 }, async () => {
    const { build } = await import("vite");
    const out = mkdtempSync(join(tmpdir(), "tomo-home-page-"));
    try {
      await build({ configFile: resolve(import.meta.dirname, "../web/vite.embed.config.ts"), logLevel: "silent", build: { outDir: out, emptyOutDir: false } });
      const html = readFileSync(join(out, "home-page.html"), "utf8");
      const script = /<script>([\s\S]*)<\/script>\n<\/body>/.exec(html)![1], style = /<style>([\s\S]*?)<\/style>/.exec(html)![1];
      const policy = /http-equiv="content-security-policy" content="([^"]+)"/.exec(html)![1];
      const hash = (text: string) => `'sha256-${createHash("sha256").update(text).digest("base64")}'`;
      expect(policy).toBe(`default-src 'none'; script-src ${hash(script)}; style-src ${hash(style)}; img-src data:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'`);
      expect(script).not.toMatch(/<\/script/i);
      const shell = html.replace(script, "").replace(style, "");
      expect(shell).not.toMatch(/\b(?:src|href)=/);
      expect(style.replace(/url\(data:font\/woff2;base64,[A-Za-z0-9+/=]+\)/g, "")).not.toMatch(/url\(|@import/);
      // The policy comes before anything it governs, the script after the canvas it draws on.
      expect(html.indexOf("content-security-policy")).toBeLessThan(html.indexOf("<style>"));
      expect(html.indexOf("<canvas")).toBeLessThan(html.indexOf("<script>"));
    } finally { rmSync(out, { recursive: true, force: true }); }
  });
  it("sits the room on the web UI's light backdrop", () => {
    const read = (path: string) => readFileSync(resolve(import.meta.dirname, "..", path), "utf8");
    const web = read("web/src/styles.css"), page = read("web/src/home/embed/embed.css");
    const paper = /--background: (#[0-9a-f]{6});/.exec(web)![1];
    const gradient = /\.home-backdrop-light \{ background: (.+?); \}/.exec(web)![1].replace("var(--background)", paper);
    expect(page).toContain(`body.light { background: ${gradient}; }`);
  });
});
