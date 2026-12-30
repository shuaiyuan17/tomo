import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { chromium, expect as browserExpect, type Browser, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, installAgentTestHooks, mockConfig, mockSdk } from "../helpers/agent-harness.js";
import { webPort } from "../helpers/e2e-web.js";
import { IPHONE_14 } from "../helpers/e2e-devices.js";
import { WebChannel } from "../../src/channels/web.js";
import { expectSlide, slideFrames } from "../helpers/motion-frames.js";
import { WebSupervisor } from "../../src/web/supervisor.js";
import { watchBus } from "../../src/watch/bus.js";
import { STARTER_SCENE } from "../../src/home/starter.js";
import { homeSnapshotSchema, HOME_SNAPSHOT_MAX_BYTES, type WebHome } from "../../src/web/protocol.js";
import type { HomeScene } from "../../src/home/scene.js";
import type { HomeStatus } from "../../src/home/status.js";
import { animationsDone, boxValue } from "../helpers/e2e-box.js";

/**
 * The Home page against the real web channel: `/api/v1/home`, its assets and
 * the snapshot upload are fulfilled here (the server side is not this
 * page's), while home / home-status / home-look events travel the real
 * event stream. WebGL runs on SwiftShader.
 */
installAgentTestHooks();
let agent: Agent;
let channel: WebChannel;
let browser: Browser;
let url: string;
beforeAll(async () => { browser = await chromium.launch({ args: ["--use-gl=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"] }); });
afterAll(async () => { await browser?.close(); });
beforeEach(async () => {
  watchBus.reset();
  mockConfig.identities = [{ name: "owner", channels: { telegram: "test-owner" }, replyPolicy: "last-active" }];
  agent = new Agent();
  channel = new WebChannel(mockConfig.owner, undefined, { stop: (key) => agent.stopTurn(key),
    models: { view: (key) => agent.webModelView(key), switch: (key, model, from) => agent.switchModelFromWeb(key, model, from) } });
  const supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0 });
  channel.attach(supervisor); agent.addChannel(channel); agent.addChannel(new MockChannel("telegram"));
  await channel.start();
  url = `http://127.0.0.1:${(await webPort(supervisor))}`;
});
afterEach(async () => { await Promise.all(browser?.contexts().map((context) => context.close()) ?? []); await agent.stop(); });

const DAY = { weather: "clear", phase: "day", progress: 0.4, tempC: 14 } as const;
function status(over: Partial<HomeStatus> = {}): HomeStatus {
  return { working: false, subagents: [], tasks: 0, compacting: false, idleSince: Date.now() - 20 * 60_000, sky: { ...DAY }, at: Date.now(), ...over };
}
interface Served { home: WebHome; snapshots: unknown[]; snapshotHeaders: Record<string, string>[]; assets: string[] }
/** Serves /home (whatever `served.home` holds at the time), the asset route and the snapshot upload. */
async function serveHome(page: Page, home: WebHome): Promise<Served> {
  const served: Served = { home, snapshots: [], snapshotHeaders: [], assets: [] };
  await page.route("**/api/v1/home", (route) => route.fulfill({ json: served.home }));
  await page.route("**/api/v1/home/assets/**", (route) => {
    served.assets.push(`${new URL(route.request().url()).pathname}|${route.request().resourceType()}`);
    return route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="60"><rect width="80" height="60" fill="#c7694f"/><circle cx="40" cy="30" r="18" fill="#f3cf6b"/></svg>' });
  });
  await page.route("**/api/v1/home/snapshot", (route) => {
    served.snapshots.push(route.request().postDataJSON()); served.snapshotHeaders.push(route.request().headers());
    return route.fulfill({ json: { ok: true } });
  });
  return served;
}
async function open(options: Parameters<Browser["newPage"]>[0], home: WebHome): Promise<{ page: Page; served: Served; violations: () => Promise<string[]> }> {
  const page = await browser.newPage(options);
  await page.addInitScript(() => {
    (window as typeof window & { cspViolations: string[] }).cspViolations = [];
    document.addEventListener("securitypolicyviolation", (event) => (window as typeof window & { cspViolations: string[] }).cspViolations.push(`${event.violatedDirective} ${event.blockedURI}`));
  });
  const served = await serveHome(page, home);
  await page.goto(`${url}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}`);
  await browserExpect(page.getByRole("textbox", { name: "Message Tomo" })).toBeEnabled();
  return { page, served, violations: () => page.evaluate(() => (window as typeof window & { cspViolations: string[] }).cspViolations) };
}
const homeOf = (over: Partial<WebHome> = {}): WebHome => ({ scene: STARTER_SCENE, revision: "r1", starter: true, status: status(), ...over });
const caption = (page: Page) => page.getByTestId("home-caption");
async function drawn(page: Page): Promise<void> {
  await browserExpect(page.locator('[data-testid="home-room"] [data-state="ready"]')).toBeVisible();
  await page.waitForTimeout(1_800); // let walks and fades finish
}
const publish = (event: Parameters<WebChannel["events"]["publish"]>[0]) => channel.events.publish(event);

/**
 * Every test here draws the room on a software rasteriser (SwiftShader) and waits for walks and
 * fades to finish; the longest takes about 21 s on a quiet machine, which a busy CI runner
 * stretches past the suite's 30 s default.
 */
const ROOM_TEST_TIMEOUT_MS = 90_000;

it("opens Home from the sidebar, loads three.js only then, and follows the status live", async () => {
  const { page, served, violations } = await open({ viewport: { width: 1440, height: 900 } }, homeOf());
  const chunks: string[] = [];
  page.on("request", (request) => { if (/room-view-.*\.js$/.test(request.url())) chunks.push(request.url()); });
  await page.waitForTimeout(300); // wait-ok: a window in which the room chunk must not be fetched
  expect(chunks).toHaveLength(0);
  await page.getByRole("button", { name: "Home" }).click();
  await browserExpect(page).toHaveURL(/#home$/);
  await browserExpect(page.getByRole("button", { name: "Home" })).toHaveAttribute("aria-current", "page");
  await browserExpect(caption(page)).toHaveText(/^Idle for 20 min · 14°C, clear/);
  await browserExpect(page.getByText("This is the starter room; Tomo hasn't made one of its own yet.")).toBeVisible();
  await drawn(page);
  expect(chunks).toHaveLength(1);
  // The room fills the main area.
  const box = (await page.getByTestId("home-room").boundingBox())!;
  expect(box.width).toBeGreaterThan(1000); expect(box.height).toBeGreaterThan(650);

  publish({ type: "home-status", status: status({ working: true, by: "owner", tool: "shell", idleSince: undefined }) });
  await browserExpect(caption(page)).toHaveText(/^Working on your message · running a command/);

  publish({ type: "home-status", status: status({ working: true, by: "owner", tool: "subagent", idleSince: undefined, subagents: [
    { id: "a", type: "explore", task: "Read the cron store" }, { id: "b", type: "general-purpose", task: "Draft the reply" }, { id: "c", task: "Check the tests" }] }) });
  await browserExpect(caption(page)).toHaveText(/^Working on your message · 3 helpers/);

  // An older status (by the daemon's clock) never replaces a newer one.
  publish({ type: "home-status", status: status({ at: Date.now() - 60_000 }) });
  await page.waitForTimeout(300); // wait-ok: a window in which an older status must not show
  await browserExpect(caption(page)).toHaveText(/3 helpers/);

  publish({ type: "home-status", status: status({ cronAt: Date.now(), working: true, by: "cron", idleSince: undefined }) });
  await browserExpect(caption(page)).toHaveText(/^Running a scheduled job/);

  publish({ type: "home-status", status: status({ working: true, by: "owner", trouble: "rate_limit", idleSince: undefined }) });
  await browserExpect(caption(page)).toHaveText(/^Working on your message · rate-limited, waiting/);
  // Settled first, so the picture compared below changes only because of the drag.
  await drawn(page);

  // Dragging turns the room (and nothing is uploaded unasked).
  const room = page.locator('[data-testid="home-room"] [data-state="ready"]');
  const before = await room.screenshot();
  const at = (await room.boundingBox())!;
  await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2); await page.mouse.down();
  await page.mouse.move(at.x + at.width / 2 + 160, at.y + at.height / 2, { steps: 8 }); await page.mouse.up();
  await page.waitForTimeout(200);
  expect(Buffer.compare(before, await room.screenshot())).not.toBe(0);
  expect(served.snapshots).toHaveLength(0);
  expect(await violations()).toEqual([]);
}, ROOM_TEST_TIMEOUT_MS);

it("answers a home-look with a PNG inside the limit, re-reads on a home event, and shows a problem quietly", async () => {
  const { page, served } = await open({ viewport: { width: 1280, height: 800 } }, homeOf());
  await page.evaluate(() => { window.location.hash = "home"; });
  await drawn(page);
  const requestId = crypto.randomUUID();
  publish({ type: "home-look", requestId });
  await browserExpect.poll(() => served.snapshots.length).toBe(1);
  const body = homeSnapshotSchema.parse(served.snapshots[0]);
  expect(body.requestId).toBe(requestId);
  expect(body.revision).toBe("r1");
  const png = Buffer.from(body.png, "base64");
  expect(png.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  expect(png.length).toBeLessThanOrEqual(HOME_SNAPSHOT_MAX_BYTES);
  expect(served.snapshotHeaders[0]["x-tomo-csrf"]).toBeTruthy();
  expect(served.snapshotHeaders[0]["x-tomo-epoch"]).toBeTruthy();

  // Tomo wrote a scene with a picture and a mistake: the last good one shows, with a quiet note.
  const scene: HomeScene = { ...STARTER_SCENE, name: "With a picture", objects: [...STARTER_SCENE.objects, { picture: "art.svg", size: [0.8, 0.6, 0.04], at: [2.2, 1.9, -2.97] }] };
  served.home = homeOf({ scene, revision: "r2", starter: false, problems: ["objects[3].on: no object \"tabel\""] });
  publish({ type: "home", revision: "r2" });
  await browserExpect(page.getByText("Tomo's latest change has a problem; showing the last good room.")).toBeVisible();
  await browserExpect(page.getByText("This is the starter room", { exact: false })).toHaveCount(0);
  // Read by the page's own request, once: its header is looked at before any <img> is given the bytes (web/src/home/picture-source.ts).
  await browserExpect.poll(() => served.assets).toEqual(["/api/v1/home/assets/art.svg|fetch"]);
  await page.getByText("Tomo's latest change has a problem").click();
  await browserExpect(page.getByText('objects[3].on: no object "tabel"')).toBeVisible();

  // A look while the Home page is not showing is not answered.
  await page.evaluate(() => { window.location.hash = ""; });
  await browserExpect(page.getByRole("textbox", { name: "Message Tomo" })).toBeVisible();
  publish({ type: "home-look", requestId: crypto.randomUUID() });
  await page.waitForTimeout(500); // wait-ok: a window in which a hidden Home must not answer
  expect(served.snapshots).toHaveLength(1);
}, ROOM_TEST_TIMEOUT_MS);

it("the room sits on the theme: a warm dusk fading into the paper in the light theme, the scene's backdrop in the dark", async () => {
  for (const colorScheme of ["light", "dark"] as const) {
    const { page } = await open({ viewport: { width: 1280, height: 800 }, colorScheme }, homeOf());
    await page.evaluate(() => { window.location.hash = "home"; });
    await drawn(page);
    const room = page.getByTestId("home-room");
    const look = await room.evaluate((el) => ({ image: getComputedStyle(el).backgroundImage, color: getComputedStyle(el).backgroundColor, backdrop: el.dataset.backdrop }));
    if (colorScheme === "light") expect(look).toMatchObject({ backdrop: "light", image: expect.stringContaining("radial-gradient") });
    else expect(look).toMatchObject({ backdrop: "scene", image: "none", color: "rgb(27, 26, 25)" });
    await page.close();
  }
}, ROOM_TEST_TIMEOUT_MS);

it("on a phone: the room fills the width under the header, and its view is the owner's to move", async () => {
  const { page, violations } = await open(IPHONE_14, homeOf());
  await page.getByRole("button", { name: /^Menu/ }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Home" }).click();
  await drawn(page);
  const room = (await page.getByTestId("home-room").boundingBox())!;
  expect(room.width).toBe(390);
  expect(room.y).toBeLessThan(52 + 1);
  // It fills the height down to the caption, with no fixed aspect.
  const line = (await caption(page).boundingBox())!;
  expect(line.y - (room.y + room.height)).toBeLessThan(24);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  publish({ type: "home-status", status: status({ working: true, by: "owner", idleSince: undefined, subagents: [{ id: "a", task: "Look it up" }, { id: "b", type: "explore", task: "Search" }, { id: "c" }] }) });
  await browserExpect(caption(page)).toHaveText(/3 helpers/);
  // touch-action: none: a gesture on the room orbits, pinches or pans it, and never fights the page's scrolling.
  expect(await page.locator('[data-testid="home-room"] [data-state="ready"]').evaluate((element) => getComputedStyle(element).touchAction)).toBe("none");
  expect(await page.locator('[data-testid="home-room"] canvas').evaluate((element) => getComputedStyle(element).touchAction)).toBe("none");
  expect(await violations()).toEqual([]);
}, ROOM_TEST_TIMEOUT_MS);

it("without WebGL, or when the room's code fails to load, still says what Tomo is doing", async () => {
  const noGl = await open({ viewport: { width: 1280, height: 800 } }, homeOf({ status: status({ working: true, by: "cron", idleSince: undefined }) }));
  await noGl.page.addInitScript(() => {
    const original = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, kind: string, ...rest: unknown[]) {
      return kind.startsWith("webgl") || kind === "experimental-webgl" ? null : (original as (...args: unknown[]) => unknown).call(this, kind, ...rest);
    } as typeof original;
  });
  await noGl.page.goto(`${url}/?again=1#home`);
  await browserExpect(noGl.page.getByText("This browser can't draw the 3D room (WebGL is unavailable).", { exact: false })).toBeVisible();
  await browserExpect(caption(noGl.page)).toHaveText(/^Running a scheduled job/);

  const failing = await open({ viewport: { width: 1280, height: 800 } }, homeOf());
  await failing.page.route(/room-view-.*\.js$/, (route) => route.abort());
  await failing.page.evaluate(() => { window.location.hash = "home"; });
  // Only after trying again and reloading once (web/src/chunk.ts, safe-reload.ts).
  await browserExpect(failing.page.getByText("The room's drawing code didn't load.", { exact: false })).toBeVisible({ timeout: 20_000 });
  await browserExpect(caption(failing.page)).toHaveText(/^Idle for 20 min/);
}, ROOM_TEST_TIMEOUT_MS);

it("a scene at the format's limits draws without freezing the page", async () => {
  const objects: HomeScene["objects"] = Array.from({ length: 400 }, (_, i) => i % 4 === 0
    ? { sign: "{status} {idle}", size: [0.5, 0.2, 0.02], at: [-9 + (i % 20) * 0.9, 0.3 + Math.floor(i / 20) * 0.2, -9], color: "#2a2622", background: "#fbf8f1",
      reactions: [{ when: "working", do: "glow" }] }
    : { shape: (["box", "cylinder", "cone", "sphere"] as const)[i % 4], size: [0.4, 0.4, 0.4], at: [-9 + (i % 20) * 0.9, 0, -9 + Math.floor(i / 20) * 0.9],
      color: "#c7694f", reactions: [{ when: "working", do: "bob" }, { when: "working", do: "spin" }, { when: "idle", do: "pulse" }, { when: "cron", do: "swing" }, { when: "trouble", do: "tint", color: "#000000" }, { when: "night", do: "hide" }] });
  const scene: HomeScene = { version: 1, name: "Busy", room: { size: [20, 8, 20], floor: "#a9825b", walls: "#d9cdb6" }, objects };
  const { page } = await open({ viewport: { width: 1280, height: 800 } }, homeOf({ scene, starter: false, status: status({ working: true, by: "owner", idleSince: undefined }) }));
  const started = Date.now();
  await page.evaluate(() => { window.location.hash = "home"; });
  await browserExpect(page.locator('[data-testid="home-room"] [data-state="ready"]')).toBeVisible();
  // The page still answers while every part moves.
  const lag = await page.evaluate(() => new Promise<number>((done) => { const t = performance.now(); setTimeout(() => done(performance.now() - t), 0); }));
  expect(lag).toBeLessThan(1_000);
  expect(Date.now() - started).toBeLessThan(10_000);
}, ROOM_TEST_TIMEOUT_MS);

it("re-reads /home at least once a minute while the page shows in a visible tab", async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.clock.install();
  const served = await serveHome(page, homeOf());
  // No room here: under a fake clock every animation frame would be run out in full.
  await page.route(/room-view-.*\.js$/, (route) => route.abort());
  let reads = 0;
  page.on("request", (request) => { if (new URL(request.url()).pathname === "/api/v1/home") reads++; });
  await page.goto(`${url}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}#home`);
  await browserExpect(caption(page)).toHaveText(/^Idle/);
  const opened = reads;
  expect(opened).toBeGreaterThanOrEqual(1);
  // (The timing rule itself is unit-tested: homeReadDue. Here: the page keeps reading as time passes.)
  await page.clock.runFor(70_000);
  await browserExpect.poll(() => reads).toBeGreaterThan(opened);
  expect(served.snapshots).toHaveLength(0);
}, ROOM_TEST_TIMEOUT_MS);

it("back from another app on a phone: the scrim is gone, nothing stays inert, and the status is read again", async () => {
  const { page, served } = await open(IPHONE_14, homeOf());
  let reads = 0;
  page.on("request", (request) => { if (new URL(request.url()).pathname === "/api/v1/home") reads++; });
  await page.getByRole("button", { name: /^Menu/ }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Home" }).click();
  await browserExpect(caption(page)).toHaveText(/^Idle for 20 min/);
  // While the page is away a background subagent starts; the stream never says so.
  served.home = homeOf({ status: status({ subagents: [{ id: "bg", type: "general-purpose" }] }) });
  const before = reads;
  // The drawer is open when the owner switches apps.
  await page.getByRole("button", { name: /^Menu/ }).click();
  await browserExpect(page.getByRole("dialog")).toBeVisible();
  await page.evaluate(() => {
    let hidden = true;
    Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => hidden ? "hidden" : "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
    hidden = false;
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
  });
  await browserExpect(page.getByRole("button", { name: /^Menu/ })).toHaveAttribute("aria-expanded", "false");
  await browserExpect(page.getByRole("dialog")).toHaveCount(0);
  // No backdrop left over the page, the header is on top at its own spot, nothing is inert.
  await browserExpect(page.locator(".fixed.inset-0.bg-black\\/20")).toHaveCount(0);
  expect(await page.evaluate(() => {
    const header = document.querySelector("header")!;
    const box = header.getBoundingClientRect();
    return { top: box.top, hit: header.contains(document.elementFromPoint(box.left + box.width / 2, box.bottom - 4)), scrolled: scrollY,
      inert: [...document.querySelectorAll("main, header")].some((el) => (el as HTMLElement).inert) };
  })).toEqual({ top: 0, hit: true, scrolled: 0, inert: false });
  // The page reconnected and read /home again: the visitor shows.
  await browserExpect(caption(page)).toHaveText(/1 helper/);
  expect(reads).toBeGreaterThan(before);
});

interface View { distance: number; azimuth: number; elevation: number; target: [number, number, number] }
const viewOf = async (page: Page): Promise<View> => JSON.parse((await page.getByTestId("home-view").getAttribute("data-view"))!) as View;
/** Waits for the damped glide to settle: the view stops changing. */
async function settled(page: Page): Promise<View> {
  let last = "";
  for (let i = 0; i < 40; i++) {
    const now = (await page.getByTestId("home-view").getAttribute("data-view")) ?? "";
    if (now === last) break;
    last = now; await page.waitForTimeout(150); // wait-ok: the interval of a poll that ends when the view stops changing
  }
  return viewOf(page);
}

it("the owner looks round the room: orbit all the way, zoom and pan within limits, double-click to reset", async () => {
  const { page } = await open({ viewport: { width: 1280, height: 800 } }, homeOf());
  await page.evaluate(() => { window.location.hash = "home"; });
  await drawn(page);
  const start = await viewOf(page);
  const box = (await page.getByTestId("home-view").boundingBox())!;
  const mid = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const drag = async (dx: number, dy: number, options: { button?: "left" | "right"; shift?: boolean } = {}) => {
    if (options.shift) await page.keyboard.down("Shift");
    await page.mouse.move(mid.x, mid.y); await page.mouse.down({ button: options.button ?? "left" });
    await page.mouse.move(mid.x + dx, mid.y + dy, { steps: 12 }); await page.mouse.up({ button: options.button ?? "left" });
    if (options.shift) await page.keyboard.up("Shift");
    return settled(page);
  };

  // Orbit: far past ±40°, round to the other side of the room.
  const turned = await drag(-300, 0);
  const swing = Math.abs(((turned.azimuth - start.azimuth + Math.PI * 3) % (Math.PI * 2)) - Math.PI);
  expect(swing).toBeGreaterThan(1.2);
  await browserExpect(page.getByRole("button", { name: "Reset view" })).toBeVisible();
  // Tilt: never under the floor, never straight down.
  const low = await drag(0, -2000);
  expect(low.elevation).toBeGreaterThanOrEqual(10 * Math.PI / 180 - 0.01);
  expect(low.elevation).toBeLessThan(start.elevation);
  const high = await drag(0, 2000);
  expect(high.elevation).toBeLessThanOrEqual(85 * Math.PI / 180 + 0.01);
  expect(high.elevation).toBeGreaterThan(start.elevation);

  // Zoom: the wheel brings the camera in, and only so far (it never goes through a wall), then out, and only so far.
  await page.mouse.move(mid.x, mid.y);
  for (let i = 0; i < 30; i++) await page.mouse.wheel(0, -400);
  const near = await settled(page);
  expect(near.distance).toBeLessThan(start.distance);
  expect(near.distance).toBeGreaterThanOrEqual(Math.hypot(6, 6) / 2 - 0.01); // the starter room is 6 x 6
  for (let i = 0; i < 60; i++) await page.mouse.wheel(0, 400);
  const far = await settled(page);
  expect(far.distance).toBeGreaterThan(start.distance);
  expect(far.distance).toBeLessThanOrEqual(start.distance * 1.8 + 0.01);

  // Pan: right drag and Shift drag move what the camera looks at, never far from the room.
  const before = (await settled(page)).target;
  const panned = (await drag(4000, 2500, { button: "right" })).target;
  expect(panned).not.toEqual(before);
  const shifted = (await drag(-4000, -2500, { shift: true })).target;
  expect(shifted).not.toEqual(panned);
  for (const target of [panned, shifted]) expect(Math.hypot(target[0] - start.target[0], target[1] - start.target[1], target[2] - start.target[2])).toBeLessThanOrEqual(6 / 4 + 0.01);

  // Double-click: back to the default view.
  await page.mouse.dblclick(mid.x, mid.y);
  expect(await settled(page)).toEqual(start);
  await browserExpect(page.getByRole("button", { name: "Reset view" })).toHaveCount(0);

  // The keyboard still turns it (and Home resets it); so does the reset button.
  await page.getByTestId("home-view").focus();
  await page.keyboard.press("ArrowLeft"); await page.keyboard.press("ArrowUp"); await page.keyboard.press("-");
  const keyed = await settled(page);
  expect(keyed.azimuth).not.toBe(start.azimuth); expect(keyed.elevation).toBeGreaterThan(start.elevation); expect(keyed.distance).toBeGreaterThan(start.distance);
  await page.getByRole("button", { name: "Reset view" }).click();
  expect(await settled(page)).toEqual(start);
}, ROOM_TEST_TIMEOUT_MS);

it("with reduced motion the view stops where the owner lets go (no glide)", async () => {
  const { page } = await open({ viewport: { width: 1280, height: 800 }, reducedMotion: "reduce" }, homeOf());
  await page.evaluate(() => { window.location.hash = "home"; });
  await drawn(page);
  const box = (await page.getByTestId("home-view").boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 - 200, box.y + box.height / 2, { steps: 4 }); await page.mouse.up();
  const released = await viewOf(page);
  await page.waitForTimeout(600); // wait-ok: a window in which the view must not drift
  expect(await viewOf(page)).toEqual(released);
}, ROOM_TEST_TIMEOUT_MS);

it("the conversation opens beside the room: same stream as the Conversation page, the canvas re-fits; narrow, it is an overlay", async () => {
  const { page } = await open({ viewport: { width: 1440, height: 900 } }, homeOf());
  mockSdk.responseFn = () => "Seen from the room.";
  await page.evaluate(() => { window.location.hash = "home"; });
  await drawn(page);
  const canvas = page.locator('[data-testid="home-view"] canvas');
  const before = (await canvas.boundingBox())!.width;
  const toggle = page.getByRole("button", { name: /^Conversation beside the room/ });
  await browserExpect(toggle).toHaveAttribute("aria-pressed", "false");
  // It slides in beside the room at its full width, and the room gives up exactly what is on screen.
  const opening = await slideFrames(page, '[data-testid="home-view"]', "main#conversation", () => toggle.click());
  const panel = page.getByRole("main", { name: "Conversation" });
  await browserExpect(panel).toBeVisible();
  const input = panel.getByRole("textbox", { name: "Message Tomo" });
  await browserExpect(input).toBeFocused();
  await input.fill("Hello from Home"); await input.press("Enter");
  await browserExpect(panel.getByText("Seen from the room.", { exact: true })).toBeVisible();
  // The room gives up the panel's width and re-fits its drawing buffer (no stretching).
  await browserExpect.poll(() => boxValue(canvas, "width")).toBeLessThan(before - 300);
  const box = (await panel.boundingBox())!;
  expect(box.width).toBeGreaterThanOrEqual(380); expect(box.width).toBeLessThanOrEqual(440);
  await browserExpect.poll(() => canvas.evaluate((c: HTMLCanvasElement) => Math.abs(c.width / c.clientWidth - c.height / c.clientHeight))).toBeLessThan(0.02);
  expect(await page.evaluate(() => localStorage.getItem("tomo-home-chat-open"))).toBe("1");
  expectSlide(opening, box.width, "in");
  // Closing slides it out the same way: the room takes its width back frame by frame, never an empty column.
  expectSlide(await slideFrames(page, '[data-testid="home-view"]', "main#conversation", () => page.keyboard.press("Escape")), box.width, "out");
  await browserExpect(panel).toBeHidden();
  await browserExpect(toggle).toBeFocused();
  // The Conversation page is the same conversation: the message once, the reply once.
  await page.getByRole("button", { name: "Conversation", exact: true }).click();
  await browserExpect(page.getByText("Seen from the room.", { exact: true })).toHaveCount(1);
  await browserExpect(page.getByText("Hello from Home", { exact: true })).toHaveCount(1);
  await page.close();

  // Narrow: a modal sheet over the room with a scrim; a click on the scrim closes it, and so does a resume.
  const narrow = await open({ viewport: { width: 820, height: 900 } }, homeOf());
  await narrow.page.evaluate(() => { window.location.hash = "home"; });
  await narrow.page.getByRole("button", { name: /^Conversation beside the room/ }).click();
  const sheet = narrow.page.getByRole("dialog", { name: "Conversation" });
  await browserExpect(sheet).toBeVisible();
  await browserExpect(sheet.getByRole("textbox", { name: "Message Tomo" })).toBeEnabled();
  await browserExpect(sheet.getByText("Seen from the room.", { exact: true })).toBeVisible();
  await browserExpect(narrow.page.locator("#home")).toHaveAttribute("inert", "");
  await narrow.page.evaluate(() => {
    const seen = window as typeof window & { composerFocused?: boolean };
    seen.composerFocused = false;
    document.addEventListener("focusin", (event) => { if ((event.target as Element).matches("#conversation textarea")) seen.composerFocused = true; });
  });
  await narrow.page.getByTestId("chat-scrim").click({ position: { x: 20, y: 300 } });
  await browserExpect(sheet).toBeHidden();
  await browserExpect(narrow.page.locator("#home")).not.toHaveAttribute("inert", "");
  // Focus went back to the button and stayed there: never into the closing sheet's composer (a phone's keyboard would come up).
  await browserExpect(narrow.page.getByRole("button", { name: /^Conversation beside the room/ })).toBeFocused();
  expect(await narrow.page.evaluate(() => (window as typeof window & { composerFocused?: boolean }).composerFocused)).toBe(false);
  await narrow.page.getByRole("button", { name: /^Conversation beside the room/ }).click();
  await browserExpect(sheet).toBeVisible();
  // While it fades out the scrim lets clicks through to the room.
  expect(await narrow.page.evaluate(async () => {
    const scrim = document.querySelector<HTMLElement>('[data-testid="chat-scrim"]')!;
    while (scrim.dataset.state !== "open") await new Promise(requestAnimationFrame);
    const open = getComputedStyle(scrim).pointerEvents;
    const closing = new Promise<string>((resolve) => new MutationObserver(() => resolve(getComputedStyle(scrim).pointerEvents)).observe(scrim, { attributeFilter: ["data-state"] }));
    scrim.click();
    return [open, await closing];
  })).toEqual(["auto", "none"]);
  await browserExpect(sheet).toBeHidden();
  await narrow.page.getByRole("button", { name: /^Conversation beside the room/ }).click();
  await browserExpect(sheet).toBeVisible();
  await narrow.page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
  await browserExpect(sheet).toBeHidden();
}, ROOM_TEST_TIMEOUT_MS);

it("below 1440px the room is never squeezed between both side columns: the one opened last is shown", async () => {
  const widths = (page: Page) => page.evaluate(() => ({
    roomy: document.querySelector('[data-testid="home-room"]')!.getBoundingClientRect().width >= 280,
    chat: !!document.querySelector("main#conversation:not([hidden])"), rail: !!document.querySelector("#tasks-rail:not([inert]):not([hidden])"),
    sideways: document.documentElement.scrollWidth > innerWidth }));
  for (const width of [1024, 1280]) {
    const { page } = await open({ viewport: { width, height: 760 } }, homeOf());
    // Both remembered open from an earlier visit.
    await page.evaluate(() => { localStorage.setItem("tomo-home-chat-open", "1"); localStorage.setItem("tomo-tasks-open", "1"); window.location.hash = "home"; });
    await page.reload();
    await browserExpect(page.getByTestId("home-room")).toBeVisible();
    const tasks = page.locator('button[aria-controls="tasks-rail"]');
    const chat = page.getByRole("button", { name: /^Conversation beside the room/ });
    expect(await widths(page)).toEqual({ roomy: true, chat: true, rail: false, sideways: false });
    await browserExpect(tasks).toHaveAttribute("aria-pressed", "false");
    // Tasks pressed: the rail comes back, the conversation goes.
    await tasks.click();
    await browserExpect.poll(() => widths(page)).toEqual({ roomy: true, chat: false, rail: true, sideways: false });
    await browserExpect(tasks).toHaveAttribute("aria-pressed", "true");
    // The conversation again: the rail waits, still open (mounted, so an unsent draft in it survives), and is back once the conversation closes.
    // It slides out as the conversation slides in (gone at once, it would make the room jump wider first).
    await browserExpect.poll(() => page.locator("#tasks-rail").evaluate((el) => getComputedStyle(el).marginRight)).toBe("0px");
    const railFull = (await page.locator("#tasks-rail").boundingBox())!.width;
    const swap = await slideFrames(page, '[data-testid="home-room"]', "#tasks-rail", () => chat.click());
    expect(swap.midway?.shown, swap.frames.map((frame) => frame.shown).join(",")).toBeGreaterThan(2);
    expect(swap.midway!.shown).toBeLessThan(railFull - 2);
    await browserExpect.poll(() => widths(page)).toEqual({ roomy: true, chat: true, rail: false, sideways: false });
    await browserExpect(page.locator("#tasks-rail")).toBeAttached();
    if (width === 1280) {
      // Narrowed into the overlay layout after the close transition's time, the rail (and what is typed in it) is the same one, never remounted.
      await page.locator("#tasks-rail").evaluate((el) => { (el as HTMLElement & { kept: boolean }).kept = true; });
      await animationsDone(page);
      await page.setViewportSize({ width: 900, height: 760 });
      await page.waitForTimeout(100); // wait-ok: a window in which the rail must not be remounted
      expect(await page.locator("#tasks-rail").evaluate((el) => (el as HTMLElement & { kept?: boolean }).kept)).toBe(true);
      // Now a dialog over the room, it takes focus in (once it is back on screen, a render after it was hidden).
      await browserExpect.poll(() => page.evaluate(() => !!document.activeElement?.closest("#tasks-rail"))).toBe(true);
      await page.setViewportSize({ width, height: 760 });
    }
    await chat.click();
    await browserExpect.poll(() => widths(page)).toEqual({ roomy: true, chat: false, rail: true, sideways: false });
    // From the conversation alone (Tasks closed), one press of Tasks shows the rail.
    await tasks.click();
    await browserExpect.poll(() => widths(page)).toEqual({ roomy: true, chat: false, rail: false, sideways: false });
    await chat.click();
    await browserExpect.poll(() => widths(page)).toEqual({ roomy: true, chat: true, rail: false, sideways: false });
    await tasks.click();
    await browserExpect.poll(() => widths(page)).toEqual({ roomy: true, chat: false, rail: true, sideways: false });
    await page.close();
  }
  // Wide enough, both stay pinned beside the room.
  const { page } = await open({ viewport: { width: 1440, height: 900 } }, homeOf());
  await page.evaluate(() => { localStorage.setItem("tomo-home-chat-open", "1"); localStorage.setItem("tomo-tasks-open", "1"); window.location.hash = "home"; });
  await page.reload();
  await browserExpect(page.getByTestId("home-room")).toBeVisible();
  expect(await widths(page)).toEqual({ roomy: true, chat: true, rail: true, sideways: false });
}, 90_000);

it("the conversation and the room trade places on wide screens, remembered; never while the conversation is closed or narrow", async () => {
  const { page } = await open({ viewport: { width: 1440, height: 900 } }, homeOf());
  await page.evaluate(() => { localStorage.setItem("tomo-home-chat-open", "1"); window.location.hash = "home"; });
  await page.reload();
  await drawn(page);
  // Null until both columns are on the page: right after a reload the room view may not have rendered yet.
  const columns = () => page.evaluate(() => {
    const home = document.querySelector<HTMLElement>("#home"), main = document.querySelector("main#conversation");
    if (!home || !main) return null;
    const room = home.getBoundingClientRect(), chat = main.getBoundingClientRect();
    return { chatFirst: chat.left < room.left, room: Math.round(room.width), chat: Math.round(chat.width), side: home.dataset.side === "true" };
  });
  const laidOut = async () => { await browserExpect.poll(columns).not.toBeNull(); return (await columns())!; };
  const swap = page.getByRole("button", { name: "Conversation in the middle" });
  await browserExpect(swap).toHaveAttribute("aria-pressed", "false");
  const before = await laidOut();
  expect(before.chatFirst).toBe(false);
  expect(before.chat).toBeLessThanOrEqual(440);
  // Hovered, it says what it does.
  await swap.hover();
  await browserExpect(page.getByRole("tooltip")).toHaveText("Put the conversation in the middle");
  // A long reply in the narrow column first: the conversation must still be at its end once it is wide.
  const panel = page.getByRole("main", { name: "Conversation" });
  const input = panel.getByRole("textbox", { name: "Message Tomo" });
  mockSdk.responseFn = () => Array.from({ length: 40 }, (_, i) => `Line ${i + 1} of a long answer.`).join("\n\n");
  await input.fill("A long one, please"); await input.press("Enter");
  await browserExpect(panel.getByText("Line 40 of a long answer.", { exact: true })).toBeInViewport();
  // Pressed: the conversation is the middle column and the room a side column on the right. Each glides there
  // (a transform animation starts on both in the press's own commit, and none is left behind), and the room
  // re-fits its canvas, unstretched. What started is recorded as it starts (a Web Animation of a transform from
  // an offset, or the transform written while it plays), so a slow runner cannot miss it: no counting of frames.
  await page.evaluate(() => {
    const seen = new Set<string>();
    (window as typeof window & { glides: Set<string> }).glides = seen;
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (this: Element, keyframes, options) {
      if (this.id && /translateX\((?!0px)/.test(JSON.stringify(keyframes))) seen.add(this.id);
      return animate.call(this, keyframes, options);
    };
    for (const id of ["home", "conversation"]) {
      const element = document.getElementById(id)!;
      new MutationObserver(() => { if (/translateX\((?!0px)/.test(element.style.transform)) seen.add(id); }).observe(element, { attributeFilter: ["style"] });
    }
  });
  await swap.click();
  await browserExpect.poll(() => page.evaluate(() => [...(window as typeof window & { glides: Set<string> }).glides].sort())).toEqual(["conversation", "home"]);
  await browserExpect(swap).toHaveAttribute("aria-pressed", "true");
  await browserExpect.poll(() => page.evaluate(() => ["home", "conversation"].map((id) => document.getElementById(id)!.getAnimations().length + getComputedStyle(document.getElementById(id)!).transform))).toEqual(["0none", "0none"]);
  await browserExpect(panel.getByText("Line 40 of a long answer.", { exact: true })).toBeInViewport();
  // No "jump to latest" offered: the view is at the end.
  expect(await page.evaluate(() => document.querySelector<HTMLElement>('[data-slot="jump-to-latest"]')?.dataset.state ?? "none")).not.toBe("open");
  const after = await laidOut();
  expect(after).toMatchObject({ chatFirst: true, side: true });
  expect(after.room).toBeGreaterThanOrEqual(280); expect(after.room).toBeLessThanOrEqual(420);
  expect(after.chat).toBeGreaterThan(after.room);
  const canvas = page.locator('[data-testid="home-view"] canvas');
  await browserExpect.poll(() => boxValue(canvas, "width")).toBeLessThan(420);
  await browserExpect.poll(() => canvas.evaluate((c: HTMLCanvasElement) => Math.abs(c.width / c.clientWidth - c.height / c.clientHeight))).toBeLessThan(0.02);
  expect(await page.evaluate(() => localStorage.getItem("tomo-home-chat-main"))).toBe("1");
  // In the middle it is the same conversation: write and read the reply.
  mockSdk.responseFn = () => "Answered from the middle.";
  await input.fill("Hello from the middle"); await input.press("Enter");
  await browserExpect(panel.getByText("Answered from the middle.", { exact: true })).toBeVisible();
  // Reloaded: still traded.
  await page.reload();
  await drawn(page);
  await browserExpect(page.getByRole("button", { name: "Conversation in the middle" })).toHaveAttribute("aria-pressed", "true");
  expect(await laidOut()).toMatchObject({ chatFirst: true, side: true });
  // The conversation closed: no swap button, and the room takes the page back.
  await page.keyboard.press("Escape");
  await browserExpect(page.getByRole("main", { name: "Conversation" })).toBeHidden();
  await browserExpect(page.getByRole("button", { name: "Conversation in the middle" })).toHaveCount(0);
  await browserExpect(page.locator("#home")).not.toHaveAttribute("data-side");
  // Opened again, it comes back in the middle.
  await page.getByRole("button", { name: /^Conversation beside the room/ }).click();
  await browserExpect.poll(columns).toMatchObject({ chatFirst: true, side: true });
  // From the keyboard, back to the room in the middle.
  await page.getByRole("button", { name: "Conversation in the middle" }).focus();
  await page.keyboard.press("Enter");
  await browserExpect.poll(columns).toMatchObject({ chatFirst: false, side: false });
  expect(await page.evaluate(() => localStorage.getItem("tomo-home-chat-main"))).toBe("0");
  // With the Tasks rail dragged as wide as it goes, the conversation in the middle keeps a usable width.
  await page.evaluate(() => { localStorage.setItem("tomo.tasksRailWidth", "720"); localStorage.setItem("tomo-tasks-open", "1"); localStorage.setItem("tomo-home-chat-main", "1"); });
  await page.reload();
  await browserExpect(page.locator("#tasks-rail")).toBeVisible();
  await browserExpect.poll(columns).toMatchObject({ chatFirst: true, side: true });
  expect((await laidOut()).chat).toBeGreaterThanOrEqual(480);
  await page.close();

  // Narrow, the conversation is a sheet over the room: nothing to trade, so no button, even with the choice stored.
  const narrow = await open({ viewport: { width: 820, height: 900 } }, homeOf());
  await narrow.page.evaluate(() => { localStorage.setItem("tomo-home-chat-main", "1"); window.location.hash = "home"; });
  await narrow.page.getByRole("button", { name: /^Conversation beside the room/ }).click();
  await browserExpect(narrow.page.getByRole("dialog", { name: "Conversation" })).toBeVisible();
  await browserExpect(narrow.page.getByRole("button", { name: "Conversation in the middle" })).toHaveCount(0);
  await browserExpect(narrow.page.locator("#home")).not.toHaveAttribute("data-side");
}, ROOM_TEST_TIMEOUT_MS);

it("the embedded page draws the same room from messages alone, with no request and no policy violation", async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 700 }, deviceScaleFactor: 2 });
  const page = await context.newPage();
  const requests: string[] = [];
  const html = readFileSync(resolve(import.meta.dirname, "../../dist/web-assets/home-page.html"), "utf8");
  await page.route("**/*", (route) => {
    requests.push(route.request().url());
    return requests.length === 1 ? route.fulfill({ contentType: "text/html; charset=utf-8", body: html }) : route.abort();
  });
  // What an app's web view gives the page: a message handler, and nothing else.
  await page.addInitScript(() => {
    const said: unknown[] = [], violations: string[] = [];
    Object.assign(window, { said, violations, webkit: { messageHandlers: { tomoHome: { postMessage: (message: unknown) => said.push(message) } } } });
    document.addEventListener("securitypolicyviolation", (event) => violations.push(`${event.violatedDirective} ${event.blockedURI}`));
  });
  await page.goto("http://room.test/");
  const said = () => page.evaluate(() => (window as typeof window & { said: Array<{ type: string; name?: string }> }).said);
  const send = (message: object) => page.evaluate((value) => (window as typeof window & { tomoHome: { receive(m: unknown): void } }).tomoHome.receive(value), message);
  await browserExpect.poll(async () => (await said()).map((m) => m.type)).toEqual(["ready"]);
  const display = { v: 1, type: "display", theme: "dark", locale: "en", paused: false, reducedMotion: true, maxFps: null, stats: false, insets: { top: 50, right: 0, bottom: 80, left: 0 } };
  await send(display);
  const scene: HomeScene = { ...STARTER_SCENE, objects: [...STARTER_SCENE.objects, { size: [2, 1.5, 0.05], at: [0, 1, 0], picture: "art.svg" }] };
  await send({ v: 1, type: "room", revision: "r1", scene, status: status() });
  await browserExpect.poll(async () => (await said()).map((m) => m.type), { timeout: 30_000 }).toEqual(expect.arrayContaining(["need", "drawn"]));
  expect((await said()).find((m) => m.type === "need")).toMatchObject({ name: "art.svg", revision: "r1" });
  const art = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="60"><rect width="80" height="60" fill="#ff0000"/></svg>').toString("base64");
  await send({ v: 1, type: "picture", revision: "r1", name: "art.svg", data: `data:image/svg+xml;base64,${art}` });
  // The picture is the one all-red thing in the room: count its pixels, in a page that may read them.
  const reader = await context.newPage();
  const red = async () => {
    const shot = (await page.screenshot()).toString("base64");
    return reader.evaluate(async (data) => {
      const image = new Image(); image.src = `data:image/png;base64,${data}`; await image.decode();
      const canvas = document.createElement("canvas"); canvas.width = image.width; canvas.height = image.height;
      const context = canvas.getContext("2d")!; context.drawImage(image, 0, 0);
      const { data: px } = context.getImageData(0, 0, canvas.width, canvas.height);
      let count = 0;
      for (let i = 0; i < px.length; i += 4) if (px[i] > 90 && px[i + 1] < px[i] * 0.2 && px[i + 2] < px[i] * 0.2) count++;
      return count;
    }, shot);
  };
  await browserExpect.poll(red, { timeout: 10_000 }).toBeGreaterThan(2_000);
  expect(await page.locator("#room").boundingBox()).toEqual({ x: 0, y: 0, width: 390, height: 700 });
  expect(await page.evaluate(() => (window as typeof window & { violations: string[] }).violations)).toEqual([]);
  expect(requests).toHaveLength(1);
}, ROOM_TEST_TIMEOUT_MS);
