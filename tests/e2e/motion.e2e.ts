/**
 * Motion (the library) in a real browser, frame by frame: the overlays spring
 * open and ease out (kept mounted until they have), turn back mid-way without
 * a jump, and are animated by Motion alone (no CSS animation or transition
 * fighting it); the Study's index highlight glides; the image viewer follows a
 * drag and pages at the speed it is let go with; the screen window stops
 * exactly where it is let go (no inertia). With reduced motion, all of it is instant.
 *
 * An animation is not timed by the machine: where a test looks at its frames, the page's clock
 * is held and stepped (`openHeld`, `watch`): the frames are the same however slow the runner. What only the
 * browser's own clock plays (Web Animations, CSS) is held still while it is read (`holdAnimations`).
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { chromium, expect as browserExpect, type Browser, type BrowserContextOptions, type Page } from "@playwright/test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, SessionStore, installAgentTestHooks, mockConfig } from "../helpers/agent-harness.js";
import { WebChannel } from "../../src/channels/web.js";
import { WebSupervisor } from "../../src/web/supervisor.js";
import { watchBus } from "../../src/watch/bus.js";
import { CronStore } from "../../src/cron/store.js";
import { solidPng } from "../helpers/png.js";
import { EASE_SOFT, MOTION_MS } from "../../web/src/motion.js";

installAgentTestHooks();
let agent: Agent;
let browser: Browser;
let url: string;
let token: string;
beforeAll(async () => { browser = await chromium.launch(); });
afterAll(async () => { await browser?.close(); });
beforeEach(async () => {
  watchBus.reset();
  mockConfig.identities = [{ name: "owner", channels: { telegram: "test-owner" }, replyPolicy: "last-active" }];
  const store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
  // Three pictures in one message: the viewer pages through them.
  const dir = resolve(mockConfig.workspaceDir, "memory", "incoming-images", "2026-11-13");
  mkdirSync(dir, { recursive: true });
  const pictures = ([[640, 400, [0xd9, 0x77, 0x57]], [480, 480, [0x5b, 0x8d, 0xd9]], [400, 560, [0x6a, 0xb0, 0x7a]]] as const).map(([w, h, rgb], i) => {
    const path = resolve(dir, `123534_telegram_test-owner_page${i}.png`);
    writeFileSync(path, solidPng(w, h, rgb));
    return path;
  });
  const t = Date.now() - 60_000;
  store.append("dm:owner", { role: "user", channel: "telegram", timestamp: t, content: `[Sent 3 images, saved to: ${pictures.join(", ")}] three angles` });
  store.append("dm:owner", { role: "assistant", channel: "telegram", timestamp: t + 1_000, content: "Got all three." });
  new CronStore(mockConfig.dbPath).add({ name: "Morning brief", schedule: { kind: "cron", expr: "30 8 * * *" }, message: "Send the morning brief", sessionKey: "dm:owner" });
  agent = new Agent();
  const channel = new WebChannel(mockConfig.owner, undefined, {});
  const supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0, cronDbPath: mockConfig.dbPath });
  channel.attach(supervisor); agent.addChannel(channel); agent.addChannel(new MockChannel("telegram"));
  await channel.start();
  url = `http://127.0.0.1:${supervisor.status().port}`;
  token = readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim();
});
afterEach(async () => { await Promise.all(browser?.contexts().map((context) => context.close()) ?? []); await agent.stop(); });

async function open(hash = "", options: BrowserContextOptions = {}, prepare?: (page: Page) => Promise<unknown>): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, ...options });
  // The screen window is offered only where the daemon can capture (macOS); offer it on every
  // platform, by path: the first bootstrap carries the entry token in its query. Its stream is
  // the one a daemon that cannot capture gives (unavailable), so no real screen is read here.
  let offered = 0;
  await page.route((at) => at.pathname === "/api/v1/bootstrap", async (route) => {
    const response = await route.fetch({ headers: { ...await route.request().allHeaders(), "sec-fetch-site": "same-origin" } });
    const json = await response.json() as { capabilities?: Record<string, unknown> };
    offered++;
    await route.fulfill({ response, body: JSON.stringify({ ...json, capabilities: { ...json.capabilities, screen: true } }) });
  });
  await page.route((at) => at.pathname === "/api/v1/screen", (route) => route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "screen_unavailable" }) }));
  const urls: string[] = [];
  chunks.set(page, urls);
  page.on("response", (response) => { if (response.ok()) urls.push(response.url()); });
  await prepare?.(page);
  await page.goto(`${url}/?t=${token}${hash ? `#${hash}` : ""}`);
  await browserExpect(page.getByText("Connected", { exact: true })).toBeVisible();
  expect(offered).toBeGreaterThan(0);
  return page;
}

const FRAME = 16;
/** What each page has fetched. */
const chunks = new WeakMap<Page, string[]>();
/** A chunk the page fetches by itself has arrived and run. */
async function loaded(page: Page, chunk: string): Promise<void> {
  const url = () => chunks.get(page)!.find((at) => at.includes(`/assets/${chunk}-`)) ?? "";
  await browserExpect.poll(url, { timeout: 10_000 }).not.toBe("");
  // Imported in the page as it would itself (a string: the test's own transform rewrites `import()`).
  await page.evaluate(`import(${JSON.stringify(url())}).then(() => undefined)`);
}
/**
 * `open`, then the page's clock (timers, animation frames, performance.now, event times) stands still and
 * moves only by `frame`. Motion hands opacity and transforms to the browser's own clock where it can; without
 * `Element.prototype.animate` it plays the same curves frame by frame on the page's. `webAnimations` keeps them
 * the browser's: for what Motion asks of it, not for frames.
 */
async function openHeld(hash = "", options: BrowserContextOptions = {}, { webAnimations = false } = {}): Promise<Page> {
  const page = await open(hash, options, async (page) => {
    await page.clock.install();
    if (!webAnimations) await page.addInitScript(() => { delete (Element.prototype as Partial<Element>).animate; });
  });
  await loaded(page, "motion-features");
  await page.clock.pauseAt(await page.evaluate(() => Date.now()) + 10_000);
  await settle(page);
  return page;
}
/** Lets the page finish what it has been given (React renders and runs its effects in tasks of their own), its clock standing still. */
const settle = (page: Page) => page.evaluate(async () => {
  for (let i = 0; i < 10; i++) await new Promise<void>((done) => { const c = new MessageChannel(); c.port1.onmessage = () => { c.port1.close(); done(); }; c.port2.postMessage(0); });
});
/** The held clock on by `count` frames, the page settled after each. */
async function frame(page: Page, count = 1): Promise<void> {
  for (let i = 0; i < count; i++) { await page.clock.runFor(FRAME); await settle(page); }
}
/** The browser's own animations (Web Animations, CSS, view transitions) stand still from now, however long it takes to look at them, until released. */
async function holdAnimations(page: Page): Promise<() => Promise<void>> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Animation.enable");
  await cdp.send("Animation.setPlaybackRate", { playbackRate: 0 });
  return async () => { await cdp.send("Animation.setPlaybackRate", { playbackRate: 1 }); };
}

/** One frame of an element: whether it is there (which node), how it looks, and what animates it. */
interface Sample {
  node: number | null; opacity: number; scale: number; x: number; left: number; top: number; width: number;
  /** The CSS `translate` (a tooltip's shift), its largest component in px (signed); and when (ms). */ shift: number; t: number;
  /** CSS animations or transitions running on it. */ css: number;
  /** Motion's: a Web Animation of its own, or a transform it writes inline. */ motion: boolean;
  exiting: boolean; hidden: boolean;
}
/**
 * Every frame of `selector` (the last match: an arriving element is after a leaving one) on a held clock:
 * as it is once `act` is done, before any frame, then frame by frame until `done(sample)` holds, and a few more.
 * `act` can play frames itself (`step`); they are in the result.
 */
async function watch(page: Page, selector: string, act: (step: (count?: number) => Promise<void>) => Promise<void>, done: (s: Sample) => boolean, pick: "last" | "first" = "last"): Promise<Sample[]> {
  const frames: Sample[] = [];
  const sample = async () => { frames.push(await page.evaluate(sampleOf, { selector, pick })); };
  const step = async (count = 1) => { for (let i = 0; i < count; i++) { await frame(page); await sample(); } };
  await act(step);
  await settle(page);
  await sample();
  // The longest here: a tooltip's delay (350 ms) and an animation under half a second.
  for (let i = 0; i < 120 && !done(frames.at(-1)!); i++) await step();
  expect(done(frames.at(-1)!), `not there after ${120 * FRAME} ms: ${fmt(frames)}`).toBe(true);
  await step(5);
  return frames;
}
/** Runs in the page. */
function sampleOf({ selector, pick }: { selector: string; pick: "last" | "first" }): Sample {
  const w = window as typeof window & { ids$?: WeakMap<Element, number>; n$?: number };
  const ids = w.ids$ ??= new WeakMap(); w.n$ ??= 0;
  const all = document.querySelectorAll<HTMLElement>(selector), el = pick === "last" ? all[all.length - 1] : all[0];
  const t = performance.now();
  if (!el) return { node: null, opacity: 0, scale: 0, x: 0, left: 0, top: 0, width: 0, shift: 0, t, css: 0, motion: false, exiting: false, hidden: false };
  if (!ids.has(el)) ids.set(el, ++w.n$);
  const cs = getComputedStyle(el), m = new DOMMatrix(cs.transform === "none" ? undefined : cs.transform), r = el.getBoundingClientRect();
  const animations = el.getAnimations();
  return {
    node: ids.get(el)!, opacity: Number(cs.opacity), scale: Math.round(m.a * 10_000) / 10_000, x: Math.round(m.e * 10) / 10,
    left: Math.round(r.left * 10) / 10, top: Math.round(r.top * 10) / 10, width: Math.round(r.width * 10) / 10,
    shift: (cs.translate === "none" ? [0] : cs.translate.split(" ").map((v) => parseFloat(v) || 0)).reduce((a, b) => Math.abs(b) > Math.abs(a) ? b : a, 0), t,
    css: animations.filter((a) => a instanceof CSSAnimation || a instanceof CSSTransition).length,
    motion: animations.some((a) => !(a instanceof CSSAnimation || a instanceof CSSTransition)) || !!el.style.transform && el.style.transform !== "none",
    exiting: el.hasAttribute("data-exiting") || el.dataset.state === "closed", hidden: el.closest("[aria-hidden=true]") !== null,
  };
}
const gone = (s: Sample) => s.node === null;
const settledOpen = (s: Sample) => s.node !== null && s.opacity === 1 && Math.abs(s.scale - 1) < 0.0005 && !s.exiting;
const between = (values: number[], low: number, high: number) => values.some((v) => v > low && v < high);
const present = (frames: Sample[]) => frames.filter((s) => s.node !== null);
const fmt = (frames: Sample[]) => frames.map((s) => s.node === null ? "-" : `${s.node}:${s.opacity.toFixed(2)}/${s.scale.toFixed(3)}/${s.x}${s.css ? "!css" : ""}${s.exiting ? "x" : ""}`).join(" ");

/** Opening: it grows and fades in over several frames, animated by Motion and nothing else. */
function expectSpringOpen(frames: Sample[]): void {
  const shown = present(frames);
  expect(between(shown.map((s) => s.opacity), 0.02, 0.98), fmt(frames)).toBe(true);
  expect(between(shown.map((s) => s.scale), 0.9, 0.9995), fmt(frames)).toBe(true);
  expect(shown.some((s) => s.motion), fmt(frames)).toBe(true);
  expect(shown.every((s) => s.css === 0), `a CSS animation on it: ${fmt(frames)}`).toBe(true);
  expect(shown.at(-1)).toMatchObject({ opacity: 1, scale: 1 });
}
/** Closing: the same node stays for several frames, fading and passing clicks through, then it goes. */
function expectEaseOut(frames: Sample[]): void {
  const leaving = present(frames).filter((s) => s.exiting);
  expect(leaving.length, fmt(frames)).toBeGreaterThanOrEqual(3);
  expect(new Set(leaving.map((s) => s.node)).size).toBe(1);
  expect(between(leaving.map((s) => s.opacity), 0.02, 0.98), fmt(frames)).toBe(true);
  for (let i = 1; i < leaving.length; i++) expect(leaving[i]!.opacity, fmt(frames)).toBeLessThanOrEqual(leaving[i - 1]!.opacity + 0.001);
  expect(leaving.every((s) => s.css === 0), fmt(frames)).toBe(true);
  expect(frames.at(-1)!.node).toBeNull();
}
/** Reopened while closing: the node never left, and its opacity turns back up from where it was (no jump to 0 and back). */
function expectTurnsBack(frames: Sample[]): void {
  const shown = present(frames);
  expect(shown.length).toBe(frames.length);
  expect(new Set(shown.map((s) => s.node)).size, fmt(frames)).toBe(1);
  const opacity = shown.map((s) => s.opacity), lowest = Math.min(...opacity), turn = opacity.indexOf(lowest);
  expect(lowest, fmt(frames)).toBeGreaterThan(0);
  expect(lowest, fmt(frames)).toBeLessThan(0.99);
  // Down to where it was caught, then straight back up: it never starts over from nothing.
  for (let i = 1; i < shown.length; i++) {
    if (i <= turn) expect(opacity[i]!, fmt(frames)).toBeLessThanOrEqual(opacity[i - 1]! + 0.001);
    else expect(opacity[i]!, fmt(frames)).toBeGreaterThanOrEqual(opacity[i - 1]! - 0.001);
  }
  expect(shown.at(-1)!.opacity, fmt(frames)).toBeGreaterThan(0.99);
  expect(shown.at(-1)!.scale, fmt(frames)).toBeCloseTo(1, 2);
  expect(shown.at(-1)!.exiting).toBe(false);
}

it("⌘K springs open, eases out (mounted until it has), and turns back when reopened mid-way", async () => {
  const page = await openHeld();
  await loaded(page, "command-palette");
  const card = '[data-slot="command-dialog"]';
  expectSpringOpen(await watch(page, card, () => page.keyboard.press("ControlOrMeta+k"), settledOpen));
  await browserExpect(page.getByRole("combobox")).toBeFocused();
  expectEaseOut(await watch(page, card, () => page.keyboard.press("Escape"), gone));
  // The page is usable at once: focus is back and the page is no longer inert while the card fades.
  expectSpringOpen(await watch(page, card, () => page.keyboard.press("ControlOrMeta+k"), settledOpen));
  expectTurnsBack(await watch(page, card, async (step) => {
    await page.keyboard.press("Escape");
    await step(2);
    await page.keyboard.press("ControlOrMeta+k");
  }, settledOpen));
  await browserExpect(page.getByRole("combobox")).toBeFocused();
});

it("a dropdown menu and a popover spring open from their trigger and ease out; a popover reopened mid-way turns back", async () => {
  const page = await openHeld();
  const menu = '[data-slot="dropdown-menu-content"]';
  expectSpringOpen(await watch(page, menu, () => page.locator("#sidebar button[aria-labelledby=\"session-label session-value\"]").click(), settledOpen));
  // It grows from its trigger: the transform origin is the trigger's side (Radix), not the centre.
  expect(await page.locator(menu).evaluate((el) => getComputedStyle(el).transformOrigin.split(" ")[1])).toBe("0px");
  expectEaseOut(await watch(page, menu, () => page.keyboard.press("Escape"), gone));

  const reply = page.locator("article.message.assistant").filter({ hasText: "Got all three." });
  const react = reply.getByRole("button", { name: "React" });
  const popover = '[data-slot="popover-content"]';
  await reply.hover();
  expectSpringOpen(await watch(page, popover, () => react.click(), settledOpen));
  expectEaseOut(await watch(page, popover, () => page.keyboard.press("Escape"), gone));
  await reply.hover();
  const at = (await react.boundingBox())!;
  expectSpringOpen(await watch(page, popover, () => react.click(), settledOpen));
  expectTurnsBack(await watch(page, popover, async (step) => {
    await page.keyboard.press("Escape");
    await step(2);
    await page.mouse.click(at.x + at.width / 2, at.y + at.height / 2);
  }, settledOpen));
});

it("a tooltip fades in while easing a few px away from its trigger (no spring, no scale, 150 ms), eases out, and on its way out it is no longer a tooltip to assistive technology", async () => {
  const page = await openHeld("study/todos");
  const tip = '[data-slot="tooltip-content"]';
  const tab = page.getByRole("tab", { name: "Memory" });
  const opening = await watch(page, tip, () => tab.hover(), (s) => settledOpen(s) && s.shift === 0);
  const shown = present(opening);
  expect(between(shown.map((s) => s.opacity), 0.02, 0.98), fmt(opening)).toBe(true);
  expect(shown.every((s) => s.css === 0), fmt(opening)).toBe(true);
  // It never scales; it moves away from the trigger, from nearer it to its place, never past it.
  expect(shown.every((s) => s.scale === 1), fmt(opening)).toBe(true);
  const side = await page.locator(tip).getAttribute("data-side");
  const box = (await page.locator(tip).boundingBox())!, trigger = (await tab.boundingBox())!;
  // The index's tips open beside it, in the page's margin; with no room there, on the other side.
  if (side === "right") expect(box.x).toBeGreaterThanOrEqual(trigger.x + trigger.width);
  else { expect(side).toBe("left"); expect(box.x + box.width).toBeLessThanOrEqual(trigger.x); }
  const away = shown.map((s) => (side === "right" ? -1 : 1) * s.shift); // > 0: toward the trigger
  expect(between(away, 0.2, 3.9), fmt(opening)).toBe(true);
  expect(away.every((d) => d >= -0.001 && d <= 3.01), fmt(opening)).toBe(true);
  for (let i = 1; i < away.length; i++) expect(away[i]!, fmt(opening)).toBeLessThanOrEqual(away[i - 1]! + 0.001);
  // Short, and timed on the page's own clock: 150 ms from the frame that starts it, which is the first after it is there.
  const start = shown[0]!.t, end = shown.find((s) => s.opacity === 1 && s.shift === 0)!.t;
  expect(end - start, fmt(opening)).toBeLessThanOrEqual(150 + 2 * FRAME);
  await browserExpect(page.getByRole("tooltip")).toHaveCount(1);
  const out = await watch(page, tip, () => page.mouse.move(640, 700, { steps: 4 }), gone);
  expectEaseOut(out);
  expect(present(out).filter((s) => s.exiting).every((s) => s.hidden)).toBe(true);
});

it("a confirmation dialog springs open and eases out over the page, which is usable again at once", async () => {
  const page = await openHeld("study/cron");
  const dialog = '[data-slot="alert-dialog-content"]';
  expectSpringOpen(await watch(page, dialog, () => page.getByRole("button", { name: "Pause Morning brief" }).click(), settledOpen));
  await browserExpect(page.getByRole("button", { name: "Cancel" })).toBeFocused();
  const out = await watch(page, dialog, () => page.keyboard.press("Escape"), gone);
  expectEaseOut(out);
  await browserExpect(page.getByRole("button", { name: "Pause Morning brief" })).toBeFocused();
});

it("the Study's index highlight glides to the page picked (Motion's layout animation) and ends on that page's row", async () => {
  const page = await openHeld("study/todos");
  const pill = '#study [role="tablist"] [data-slot="selection-pill"]';
  const from = await page.locator(pill).evaluate((el) => el.getBoundingClientRect().top);
  const cost = page.getByRole("tab", { name: "Cost" });
  const to = await cost.evaluate((el) => el.getBoundingClientRect().top);
  expect(to - from).toBeGreaterThan(100);
  const frames = await watch(page, pill, () => cost.click(), (s) => s.node !== null && Math.abs(s.top - to) < 0.5 && Math.abs(s.scale - 1) < 0.0005);
  const tops = present(frames).map((s) => s.top);
  // Partway down on some frames: it travels, it does not jump.
  expect(between(tops, from + 20, to - 20), fmt(frames)).toBe(true);
  expect(present(frames).every((s) => s.css === 0), fmt(frames)).toBe(true);
  expect(frames.at(-1)!.width).toBeCloseTo(await cost.evaluate((el) => el.getBoundingClientRect().width), 0);
});

/** The viewer opened at the first picture. */
async function viewer(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Open image" }).first().click();
  await browserExpect(page.locator("[data-lightbox-position]")).toHaveText("1 / 3");
  // It fetches what springs a picture back as it opens: had, before one is let go.
  await loaded(page, "motion-animate");
  // Shown (it takes the pointer from its second frame on).
  await frame(page, 3);
  await browserExpect(page.locator("[data-lightbox]")).toHaveAttribute("data-state", "open");
}
/**
 * A drag across the viewer with the mouse: `dx` px over `steps` moves, a frame apart on the held clock, then
 * held still for `hold` frames. The speed it is let go with is the drag's own, not the test runner's latency.
 */
async function drag(page: Page, dx: number, steps: number, hold = 0, release = true): Promise<void> {
  await page.mouse.move(640, 430);
  await page.mouse.down();
  for (let i = 1; i <= steps; i++) { await frame(page); await page.mouse.move(640 + (dx * i) / steps, 432); }
  await frame(page, hold);
  if (release) await page.mouse.up();
}
const picture = "[data-lightbox] img";

it("the image viewer: a picture follows the drag; let go fast, it carries on out and the next springs in; let go slowly, it springs back", async () => {
  const page = await openHeld();
  await viewer(page);
  // Held mid-drag: the picture is where the pointer took it (and the first picture's left end gives only a little).
  await drag(page, -150, 6, 1, false);
  expect(await page.locator(picture).evaluate((el) => new DOMMatrix(getComputedStyle(el).transform).e)).toBeCloseTo(-150, 0);
  await page.mouse.up();
  await browserExpect(page.locator("[data-lightbox-position]")).toHaveText("2 / 3");

  // That page turn over (the leaving picture gone), a quick flick, short of the swipe distance: it turns the
  // page, the leaving picture carrying on the way it went.
  await watch(page, `${picture}[aria-hidden=true]`, async () => {}, gone);
  const leaving = await watch(page, `${picture}[aria-hidden=true]`, () => drag(page, -40, 3), gone);
  await browserExpect(page.locator("[data-lightbox-position]")).toHaveText("3 / 3");
  const xs = present(leaving).map((s) => s.x);
  expect(new Set(present(leaving).map((s) => s.node)).size, fmt(leaving)).toBe(1);
  expect(Math.min(...xs), fmt(leaving)).toBeLessThan(-80);
  for (let i = 1; i < xs.length; i++) expect(xs[i]!, fmt(leaving)).toBeLessThanOrEqual(xs[i - 1]! + 0.5);

  // A short, slow drag: no turn; it springs back over several frames.
  const back = await watch(page, picture, () => drag(page, 40, 3, 16), (s) => s.node !== null && Math.abs(s.x) < 0.1);
  await browserExpect(page.locator("[data-lightbox-position]")).toHaveText("3 / 3");
  expect(between(present(back).map((s) => s.x), 1, 39), fmt(back)).toBe(true);
  // A tap still closes it; the keys and the buttons still page.
  await page.keyboard.press("ArrowLeft");
  await browserExpect(page.locator("[data-lightbox-position]")).toHaveText("2 / 3");
  await page.getByRole("button", { name: "Next image" }).click();
  await browserExpect(page.locator("[data-lightbox-position]")).toHaveText("3 / 3");
  await page.mouse.click(1200, 120);
  await frame(page, 15);
  await browserExpect(page.locator("[data-lightbox]")).toHaveCount(0);
});

it("the screen window, flung by its title bar, stops exactly where the pointer lets go (no inertia) and is saved there", async () => {
  const page = await open();
  await page.getByRole("button", { name: /^Screen/ }).click();
  const win = page.locator("#screen-window");
  await browserExpect.poll(() => win.evaluate((el) => Number(getComputedStyle(el).opacity))).toBe(1);
  const box = (await win.boundingBox())!;
  await page.mouse.move(box.x + 60, box.y + 18);
  await page.mouse.down();
  const at = () => win.evaluate((el) => { const r = el.getBoundingClientRect(); return { x: r.left, y: r.top }; });
  // A fling up and to the left; the window follows the pointer all the way.
  for (let i = 1; i <= 4; i++) {
    await page.mouse.move(box.x + 60 - i * 40, box.y + 18 - i * 16);
    // Drawn on Motion's next frame: waited for, not read at once.
    await browserExpect.poll(async () => { const p = await at(); return [Math.round(p.x), Math.round(p.y)]; }, { timeout: 2000 })
      .toEqual([Math.round(box.x - i * 40), Math.round(box.y - i * 16)]);
  }
  // The end of the fling, timed in the page (Playwright's calls can be far apart on a loaded runner): three
  // quick moves a frame apart, then the release a frame after the last, so it is let go while still moving
  // fast (a glide, if there were one, would start).
  await page.locator("#screen-window > div").first().evaluate((bar, from) => new Promise<void>((done) => {
    const send = (type: string, x: number, y: number) => bar.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 1, isPrimary: true, clientX: x, clientY: y, button: 0, buttons: type === "pointerup" ? 0 : 1 }));
    let step = 0;
    const next = () => {
      step++;
      const x = from.x - step * 40 / 3, y = from.y - step * 16 / 3;
      if (step <= 3) { send("pointermove", x, y); setTimeout(next, 16); } else { send("pointerup", from.x - 40, from.y - 16); done(); }
    };
    next();
  }), { x: box.x + 60 - 4 * 40, y: box.y + 18 - 4 * 16 });
  await page.mouse.up();
  const released = await at();
  // Where the pointer let it go: 200px left, 80px up from where it was grabbed (the window is well inside the page).
  expect(released.x).toBeCloseTo(box.x - 200, 0);
  expect(released.y).toBeCloseTo(box.y - 80, 0);
  // And it stays there: sampled every frame for half a second, it never moves.
  const drift = await page.evaluate(() => new Promise<number>((done) => {
    const el = document.getElementById("screen-window")!;
    const first = el.getBoundingClientRect();
    let most = 0;
    const end = performance.now() + 500;
    const tick = () => {
      const r = el.getBoundingClientRect();
      most = Math.max(most, Math.abs(r.left - first.left), Math.abs(r.top - first.top));
      if (performance.now() < end) requestAnimationFrame(tick); else done(most);
    };
    requestAnimationFrame(tick);
  }));
  expect(drift).toBeLessThan(0.5);
  // Committed at once: placed by its left (no transform left over), and saved.
  const placed = await win.evaluate((el) => ({ left: parseFloat(el.style.left), x: el.getBoundingClientRect().left, transform: getComputedStyle(el).transform }));
  expect(placed.transform).toBe("none");
  expect(placed.x).toBeCloseTo(placed.left, 0);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("tomo-screen-window")!).x)).toBe(placed.left);
});

it("the browser window shrinking mid-drag pulls the screen window in and narrows it at once, and it is let go (and saved) as it is shown", async () => {
  const page = await open();
  await page.getByRole("button", { name: /^Screen/ }).click();
  const win = page.locator("#screen-window");
  await browserExpect.poll(() => win.evaluate((el) => Number(getComputedStyle(el).opacity))).toBe(1);
  const box = (await win.boundingBox())!;
  await page.mouse.move(box.x + 60, box.y + 18);
  await page.mouse.down();
  await page.mouse.move(box.x + 50, box.y + 18);
  // Narrower and so short that the window must also get narrower (its height follows its width).
  await page.setViewportSize({ width: 1000, height: 340 });
  const rect = () => win.evaluate((el) => { const r = el.getBoundingClientRect(); return { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width) }; });
  // Pulled in and narrowed at once, still held.
  await browserExpect.poll(async () => { const r = await rect(); return r.x + r.width <= 1000 && r.width < box.width - 20; }, { timeout: 2000 }).toBe(true);
  const pulled = await rect();
  // The drag goes on from there: 10px more to the left moves it 10px (not pinned until the pointer catches up).
  await page.mouse.move(box.x + 40, box.y + 18);
  await browserExpect.poll(async () => (await rect()).x, { timeout: 2000 }).toBe(pulled.x - 10);
  const shown = await rect();
  expect(shown.width).toBe(pulled.width);
  await page.mouse.up();
  expect(await rect()).toEqual(shown);
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("tomo-screen-window")!) as { x: number; y: number; width: number });
  expect({ x: saved.x, width: saved.width }).toEqual({ x: shown.x, width: shown.width });
});

it("caught mid-motion, a picture stops where it is", async () => {
  const page = await openHeld();
  await viewer(page);
  // Let go short of a turn, then pressed again two frames later: it stops there (no spring pulling it from the
  // pointer) and stays.
  const drawnX = () => page.locator(picture).evaluate((el) => new DOMMatrix(getComputedStyle(el).transform).e);
  await drag(page, -45, 3, 16);
  await settle(page);
  await frame(page, 2);
  await page.mouse.down();
  await frame(page);
  const caught = await drawnX();
  expect(caught).toBeLessThan(-2);
  expect(caught).toBeGreaterThan(-45);
  await frame(page, 30);
  expect(await drawnX()).toBeCloseTo(caught, 0);
  // The drag carries on from there (the press is where the last drag let go; leftwards is not an end).
  await page.mouse.move(640 - 45 - 30, 432, { steps: 3 });
  await frame(page);
  expect(await drawnX()).toBeCloseTo(caught - 30, 0);
  await page.mouse.up();
});

it("with reduced motion all of it is instant: an overlay is drawn where it ends from the first, before any frame, and goes in one", async () => {
  const page = await openHeld("study/cron", { reducedMotion: "reduce" });
  await loaded(page, "command-palette");
  const still = (s: Sample) => s.opacity === 1 && s.scale === 1 && s.x === 0 && s.shift === 0 && !s.css;
  const overlays: Array<{ name: string; selectors: string[]; open: () => Promise<void>; close?: () => Promise<void>; delay?: number }> = [
    { name: "the palette", selectors: ['[data-slot="command-dialog"]', '[data-slot="command-overlay"]'], open: () => page.keyboard.press("ControlOrMeta+k") },
    { name: "a dialog", selectors: ['[data-slot="alert-dialog-content"]', '[data-slot="alert-dialog-overlay"]'], open: () => page.getByRole("button", { name: "Pause Morning brief" }).click() },
    { name: "a menu", selectors: ['[data-slot="dropdown-menu-content"]'], open: () => page.locator(pill).click() },
    { name: "a tooltip", selectors: ['[data-slot="tooltip-content"]'], open: () => page.getByRole("tab", { name: "Memory" }).hover(), close: () => page.mouse.move(640, 700, { steps: 4 }) },
  ];
  for (const { name, selectors, open, close = () => page.keyboard.press("Escape") } of overlays) for (const selector of selectors) {
    const opening = await watch(page, selector, open, (s) => s.node !== null);
    // Its first drawing, whatever comes after it, is its last: React puts it there finished, and no frame changes it.
    expect(present(opening).length, name).toBeGreaterThan(3);
    expect(present(opening).every(still), `${name}: ${fmt(opening)}`).toBe(true);
    const closing = await watch(page, selector, close, gone);
    // Motion's own next frame takes it away; until then it is as it was.
    expect(present(closing).length, `${name}: ${fmt(closing)}`).toBeLessThanOrEqual(2);
    expect(present(closing).every(still), `${name}: ${fmt(closing)}`).toBe(true);
  }
});

it("without Motion's features (the chunk refused), overlays are simply there and simply go: never left invisible", async () => {
  let refused = 0;
  const page = await open("study/cron", {}, (page) => page.route(/\/assets\/motion-features-/, (route) => { refused++; return route.fulfill({ status: 429 }); }));
  await browserExpect.poll(() => refused).toBeGreaterThan(0);
  const dialog = page.locator('[data-slot="alert-dialog-content"]');
  await page.getByRole("button", { name: "Pause Morning brief" }).click();
  await browserExpect(dialog).toHaveCSS("opacity", "1");
  await browserExpect(dialog).toHaveCSS("transform", "none");
  await page.keyboard.press("Escape");
  await browserExpect(dialog).toHaveCount(0);
  await page.getByRole("tab", { name: "Memory" }).hover();
  await browserExpect(page.locator('[data-slot="tooltip-content"]')).toHaveCSS("opacity", "1");
});

it("on the browser's own clock: the palette's fade and spring, and a tooltip's fade, are Web Animations of the declared length and curve, and they play to their end", async () => {
  const page = await open("study/todos");
  await loaded(page, "motion-features");
  await loaded(page, "command-palette");
  const running = (selector: string) => page.locator(selector).evaluateAll((all) => all.flatMap((el) => el.getAnimations().flatMap((a) => {
    const effect = a.effect as KeyframeEffect, { duration, easing } = effect.getTiming(), frames = effect.getKeyframes();
    const curve = easing === "linear" ? String(frames[0]!.easing) : String(easing);
    return Object.keys(frames[0]!).filter((key) => !["offset", "computedOffset", "easing", "composite"].includes(key))
      .map((property) => ({ property, css: a instanceof CSSAnimation || a instanceof CSSTransition, duration: Number(duration), curve: curve.startsWith("linear(") ? "a spring's" : curve }));
  })).sort((a, b) => a.property.localeCompare(b.property)));
  const fade = { property: "opacity", css: false, curve: `cubic-bezier(${EASE_SOFT.join(", ")})` };
  const card = '[data-slot="command-dialog"]', tip = '[data-slot="tooltip-content"]';
  for (const { selector, open, close, declared } of [
    { selector: card, open: () => page.keyboard.press("ControlOrMeta+k"), close: () => page.keyboard.press("Escape"),
      declared: [{ ...fade, duration: MOTION_MS.enter }, { property: "transform", css: false, duration: expect.any(Number) as number, curve: "a spring's" }] },
    { selector: tip, open: () => page.getByRole("tab", { name: "Memory" }).hover(), close: () => page.mouse.move(640, 700, { steps: 4 }),
      declared: [{ ...fade, duration: MOTION_MS.quick }] },
  ]) {
    const release = await holdAnimations(page);
    await open();
    await browserExpect.poll(async () => (await running(selector)).length).toBeGreaterThan(0);
    expect(await running(selector)).toEqual(declared);
    await release();
    await browserExpect(page.locator(selector)).toHaveCSS("opacity", "1");
    await browserExpect(page.locator(selector)).toHaveCSS("transform", "none");
    await browserExpect.poll(() => running(selector)).toEqual([]);
    await close();
    await browserExpect(page.locator(selector)).toHaveCount(0);
  }
});

it("as Web Animations too, a palette reopened while it closes carries on from the opacity it had (the same node, never from nothing)", async () => {
  const page = await openHeld("", {}, { webAnimations: true });
  await loaded(page, "command-palette");
  const card = page.locator('[data-slot="command-dialog"]');
  // Motion reads where an animation is from the page's clock, which is held, so the moment it is caught is exact.
  const fades = () => card.evaluate((el) => el.getAnimations().flatMap((a) => {
    const values = (a.effect as KeyframeEffect).getKeyframes().map((k) => k.opacity);
    return values[0] === undefined ? [] : [values.map(Number)];
  }));
  await page.keyboard.press("ControlOrMeta+k");
  // React shows a lazy view after a delay of its own.
  await frame(page, 30);
  await browserExpect(card).toHaveCount(1);
  await card.evaluate((el) => { for (const a of el.getAnimations()) a.finish(); });
  await browserExpect(card).toHaveCSS("opacity", "1");
  await browserExpect.poll(fades).toEqual([]);
  const node = await card.elementHandle();
  await page.keyboard.press("Escape");
  await frame(page, 4);
  expect(await fades()).toEqual([[1, 0]]);
  await page.keyboard.press("ControlOrMeta+k");
  await frame(page, 1);
  const [back, ...others] = await fades();
  expect(others).toEqual([]);
  expect(back![0]).toBeGreaterThan(0.02);
  expect(back![0]).toBeLessThan(0.98);
  expect(back![1]).toBe(1);
  expect(await card.evaluate((el, was) => el === was, node)).toBe(true);
});

it("with reduced motion a flung window stops where it is let go", async () => {
  const page = await open("", { reducedMotion: "reduce" });
  await page.getByRole("button", { name: /^Screen/ }).click();
  const win = page.locator("#screen-window");
  // Opened and placed (reduced motion still fades it in): measured and grabbed only then, as the other
  // window tests do. On a loaded machine the grab could land while it was still being shown, and not take.
  await browserExpect.poll(() => win.evaluate((el) => ({ opacity: Number(getComputedStyle(el).opacity), transform: getComputedStyle(el).transform })))
    .toEqual({ opacity: 1, transform: "none" });
  const left = await win.evaluate((el) => parseFloat(el.style.left));
  const box = (await win.boundingBox())!;
  await page.mouse.move(box.x + 60, box.y + 18);
  await page.mouse.down();
  for (let i = 1; i <= 5; i++) { await page.mouse.move(box.x + 60 - i * 40, box.y + 18); await page.waitForTimeout(16); }
  await page.mouse.up();
  await browserExpect.poll(() => win.evaluate((el) => parseFloat(el.style.left))).toBeCloseTo(left - 200, 0);
});

/** One frame of a theme switch: the page's theme, the session picker's colour, and what animates. */
interface ThemeFrame { dark: boolean; switching: string | null; pill: string; pillTransitions: number; fades: Array<{ pseudo: string; duration: number }> }
const pill = '#sidebar button[aria-labelledby="session-label session-value"]';
/**
 * Every frame from just before `act` until the switch to `dark` is over (the attribute gone, nothing animating), then a
 * few more. With `fades`, the crossfade is held still until a frame has seen it (a slow machine could draw none of its 200 ms).
 */
async function themeFrames(page: Page, dark: boolean, act: () => Promise<void>, { fades = true } = {}): Promise<ThemeFrame[]> {
  const release = fades ? await holdAnimations(page) : undefined;
  await page.evaluate((selector) => {
    const state = { out: [] as ThemeFrame[], stop: false };
    (window as typeof window & { theme$: typeof state }).theme$ = state;
    const tick = () => {
      const el = document.querySelector(selector)!;
      state.out.push({
        dark: document.documentElement.classList.contains("dark"), switching: document.documentElement.getAttribute("data-theme-switch"),
        pill: getComputedStyle(el).backgroundColor, pillTransitions: el.getAnimations().filter((a) => a instanceof CSSTransition).length,
        fades: document.getAnimations().map((a) => ({ pseudo: (a.effect as KeyframeEffect | null)?.pseudoElement ?? "", duration: Number(a.effect?.getTiming().duration) }))
          .filter((a) => a.pseudo.startsWith("::view-transition")),
      });
      if (!state.stop) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }, pill);
  await act();
  if (release) {
    await browserExpect.poll(() => page.evaluate(() => (window as typeof window & { theme$: { out: ThemeFrame[] } }).theme$.out.some((f) => f.fades.length > 0)), { timeout: 10_000 }).toBe(true);
    await release();
  }
  const last = () => page.evaluate(() => (window as typeof window & { theme$: { out: ThemeFrame[] } }).theme$.out.at(-1));
  await browserExpect.poll(async () => { const frame = await last(); return !!frame && frame.dark === dark && frame.switching === null && !frame.fades.length && !frame.pillTransitions; }, { timeout: 10_000 }).toBe(true);
  await page.waitForTimeout(100);
  return page.evaluate(() => { const state = (window as typeof window & { theme$: { out: ThemeFrame[]; stop: boolean } }).theme$; state.stop = true; return state.out; });
}
const themeFmt = (frames: ThemeFrame[]) => frames.map((f) => `${f.dark ? "D" : "L"}${f.switching === null ? "" : `[${f.switching}]`}:${f.pill}${f.pillTransitions ? "!t" : ""}${f.fades.length ? `~${f.fades.length}` : ""}`).join(" ");

it("a theme switch crossfades the page as one surface: no control trails behind in its own transition", async () => {
  const page = await open();
  await page.getByRole("radio", { name: "Light theme" }).click();
  await browserExpect.poll(() => page.evaluate(() => document.documentElement.hasAttribute("data-theme-switch"))).toBe(false);
  for (const [to, dark] of [["Dark theme", true], ["Light theme", false]] as const) {
    const before = await page.locator(pill).evaluate((el) => getComputedStyle(el).backgroundColor);
    const frames = await themeFrames(page, dark, () => page.getByRole("radio", { name: to }).click());
    const final = frames.at(-1)!.pill;
    expect(final, themeFmt(frames)).not.toBe(before);
    expect(frames.at(-1)!.dark).toBe(dark);
    // (a) The root crossfades, old and new, over --motion-move (200 ms).
    const fades = frames.flatMap((f) => f.fades);
    for (const pseudo of ["::view-transition-old(root)", "::view-transition-new(root)"]) {
      expect(fades.some((f) => f.pseudo === pseudo && f.duration === 200), `${pseudo} in ${JSON.stringify(fades.slice(0, 6))}`).toBe(true);
    }
    // (b) From the first frame in the new theme, the pill is already in its final colour: never between the two.
    const switched = frames.filter((f) => f.dark === dark);
    expect(switched.every((f) => f.pill === final && !f.pillTransitions), themeFmt(frames)).toBe(true);
    expect(frames.every((f) => f.pill === before || f.pill === final), themeFmt(frames)).toBe(true);
    // (c) Afterwards nothing is left switched off.
    expect(frames.at(-1)!.switching).toBeNull();
  }
  // (c) …and a hover transitions as before.
  const release = await holdAnimations(page);
  await page.locator(pill).hover();
  await browserExpect.poll(() => page.locator(pill).evaluate((el) => el.getAnimations().some((a) => a instanceof CSSTransition))).toBe(true);
  await release();
});

it("the OS theme changing on System takes the same crossfade: nothing recolours ahead of it", async () => {
  const page = await open();
  await page.getByRole("radio", { name: "System theme" }).click();
  await browserExpect.poll(() => page.evaluate(() => document.documentElement.hasAttribute("data-theme-switch"))).toBe(false);
  const before = await page.locator(pill).evaluate((el) => getComputedStyle(el).backgroundColor);
  const frames = await themeFrames(page, true, () => page.emulateMedia({ colorScheme: "dark" }));
  const final = frames.at(-1)!.pill;
  expect(final, themeFmt(frames)).not.toBe(before);
  expect(frames.flatMap((f) => f.fades).some((f) => f.pseudo === "::view-transition-new(root)" && f.duration === 200), themeFmt(frames)).toBe(true);
  expect(frames.every((f) => f.pill === (f.dark ? final : before)), themeFmt(frames)).toBe(true);
  expect(frames.filter((f) => f.dark).every((f) => !f.pillTransitions), themeFmt(frames)).toBe(true);
});

it("with reduced motion a theme switch is instant: no crossfade, no transition, one frame", async () => {
  const page = await open("", { reducedMotion: "reduce" });
  await page.getByRole("radio", { name: "Light theme" }).click();
  const before = await page.locator(pill).evaluate((el) => getComputedStyle(el).backgroundColor);
  const frames = await themeFrames(page, true, () => page.getByRole("radio", { name: "Dark theme" }).click(), { fades: false });
  expect(frames.at(-1)!.dark).toBe(true);
  expect(frames.at(-1)!.pill, themeFmt(frames)).not.toBe(before);
  expect(frames.every((f) => !f.fades.length && !f.pillTransitions), themeFmt(frames)).toBe(true);
  expect(frames.every((f) => f.pill === (f.dark ? frames.at(-1)!.pill : before)), themeFmt(frames)).toBe(true);
});
