/**
 * Motion (the library) in a real browser, frame by frame: the overlays spring
 * open and ease out (kept mounted until they have), turn back mid-way without
 * a jump, and are animated by Motion alone (no CSS animation or transition
 * fighting it); the Study's tab underline glides; the image viewer follows a
 * drag and pages at the speed it is let go with; the screen window stops
 * exactly where it is let go (no inertia). With reduced motion, all of it is instant.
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

async function open(hash = "", options: BrowserContextOptions = {}): Promise<Page> {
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
  await page.goto(`${url}/?t=${token}${hash ? `#${hash}` : ""}`);
  await browserExpect(page.getByText("Connected", { exact: true })).toBeVisible();
  expect(offered).toBeGreaterThan(0);
  return page;
}

/** One frame of an element: whether it is there (which node), how it looks, and what animates it. */
interface Sample {
  node: number | null; opacity: number; scale: number; x: number; left: number; width: number;
  /** The CSS `translate` (a tooltip's shift), its largest component in px (signed); and when (ms). */ shift: number; t: number;
  /** CSS animations or transitions running on it. */ css: number;
  /** Motion's: a Web Animation of its own, or a transform it writes inline. */ motion: boolean;
  exiting: boolean; hidden: boolean;
}
/**
 * Every frame of `selector` (the last match: an arriving element is after a leaving one) from just
 * before `act` until `done(sample)` holds, then a few frames more.
 */
async function watch(page: Page, selector: string, act: () => Promise<void>, done: (s: Sample) => boolean, pick: "last" | "first" = "last"): Promise<Sample[]> {
  await page.evaluate(({ selector, pick }) => {
    const w = window as unknown as { watch$?: { out: unknown[]; stop: boolean }; ids$?: WeakMap<Element, number>; n$?: number };
    const ids = w.ids$ ??= new WeakMap(); w.n$ ??= 0;
    const state = { out: [] as unknown[], stop: false };
    w.watch$ = state;
    const tick = () => {
      const all = document.querySelectorAll<HTMLElement>(selector);
      const el = pick === "last" ? all[all.length - 1] : all[0];
      if (!el) state.out.push({ node: null });
      else {
        if (!ids.has(el)) ids.set(el, ++w.n$!);
        const cs = getComputedStyle(el), m = new DOMMatrix(cs.transform === "none" ? undefined : cs.transform), r = el.getBoundingClientRect();
        const animations = el.getAnimations();
        state.out.push({
          node: ids.get(el), opacity: Number(cs.opacity), scale: Math.round(m.a * 10_000) / 10_000, x: Math.round(m.e * 10) / 10,
          left: Math.round(r.left * 10) / 10, width: Math.round(r.width * 10) / 10,
          shift: (cs.translate === "none" ? [0] : cs.translate.split(" ").map((v) => parseFloat(v) || 0)).reduce((a, b) => Math.abs(b) > Math.abs(a) ? b : a, 0), t: performance.now(),
          css: animations.filter((a) => a instanceof CSSAnimation || a instanceof CSSTransition).length,
          motion: animations.some((a) => !(a instanceof CSSAnimation || a instanceof CSSTransition)) || !!el.style.transform && el.style.transform !== "none",
          exiting: el.hasAttribute("data-exiting") || el.dataset.state === "closed", hidden: el.closest("[aria-hidden=true]") !== null,
        });
      }
      if (!state.stop) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }, { selector, pick });
  await act();
  const last = () => page.evaluate(() => (window as unknown as { watch$: { out: unknown[] } }).watch$.out.at(-1) as Sample);
  await browserExpect.poll(async () => { const sample = await last(); return !!sample && done(sample); }, { timeout: 10_000 }).toBe(true);
  await page.waitForTimeout(120);
  return page.evaluate(() => { const s = (window as unknown as { watch$: { out: Sample[]; stop: boolean } }).watch$; s.stop = true; return s.out; });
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
  const page = await open();
  const card = '[data-slot="command-dialog"]';
  expectSpringOpen(await watch(page, card, () => page.keyboard.press("ControlOrMeta+k"), settledOpen));
  await browserExpect(page.getByRole("combobox")).toBeFocused();
  expectEaseOut(await watch(page, card, () => page.keyboard.press("Escape"), gone));
  // The page is usable at once: focus is back and the page is no longer inert while the card fades.
  expectSpringOpen(await watch(page, card, () => page.keyboard.press("ControlOrMeta+k"), settledOpen));
  expectTurnsBack(await watch(page, card, async () => {
    await page.keyboard.press("Escape");
    await page.waitForTimeout(20);
    await page.keyboard.press("ControlOrMeta+k");
  }, settledOpen));
  await browserExpect(page.getByRole("combobox")).toBeFocused();
});

it("a dropdown menu and a popover spring open from their trigger and ease out; a popover reopened mid-way turns back", async () => {
  const page = await open();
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
  await react.click();
  await browserExpect.poll(() => page.locator(popover).evaluate((el) => Number(getComputedStyle(el).opacity))).toBe(1);
  expectTurnsBack(await watch(page, popover, async () => {
    await page.keyboard.press("Escape");
    await page.mouse.click(at.x + at.width / 2, at.y + at.height / 2);
  }, settledOpen));
});

it("a tooltip fades in while easing a few px away from its trigger (no spring, no scale, 150 ms), eases out, and on its way out it is no longer a tooltip to assistive technology", async () => {
  const page = await open("study/todos");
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
  if (side === "bottom") expect(box.y).toBeGreaterThanOrEqual(trigger.y + trigger.height);
  else { expect(side).toBe("top"); expect(box.y + box.height).toBeLessThanOrEqual(trigger.y); }
  const away = shown.map((s) => (side === "bottom" ? -1 : 1) * s.shift); // > 0: toward the trigger
  expect(between(away, 0.2, 3.9), fmt(opening)).toBe(true);
  expect(away.every((d) => d >= -0.001 && d <= 3.01), fmt(opening)).toBe(true);
  for (let i = 1; i < away.length; i++) expect(away[i]!, fmt(opening)).toBeLessThanOrEqual(away[i - 1]! + 0.001);
  // Short: from its first frame to settled within 150 ms (plus a frame or two of sampling).
  const start = shown[0]!.t, end = shown.find((s) => s.opacity === 1 && s.shift === 0)!.t;
  expect(end - start, fmt(opening)).toBeLessThanOrEqual(150 + 50);
  await browserExpect(page.getByRole("tooltip")).toHaveCount(1);
  const out = await watch(page, tip, () => page.mouse.move(640, 700, { steps: 4 }), gone);
  expectEaseOut(out);
  expect(present(out).filter((s) => s.exiting).every((s) => s.hidden)).toBe(true);
});

it("a confirmation dialog springs open and eases out over the page, which is usable again at once", async () => {
  const page = await open("study/cron");
  const dialog = '[data-slot="alert-dialog-content"]';
  expectSpringOpen(await watch(page, dialog, () => page.getByRole("button", { name: "Pause Morning brief" }).click(), settledOpen));
  await browserExpect(page.getByRole("button", { name: "Cancel" })).toBeFocused();
  const out = await watch(page, dialog, () => page.keyboard.press("Escape"), gone);
  expectEaseOut(out);
  await browserExpect(page.getByRole("button", { name: "Pause Morning brief" })).toBeFocused();
});

it("the Study's tab underline glides to the new tab (Motion's layout animation) and ends at the tab's own width", async () => {
  const page = await open("study/todos");
  const line = '[data-slot="tabs-indicator"]';
  const from = await page.locator(line).evaluate((el) => el.getBoundingClientRect().left);
  const cost = page.getByRole("tab", { name: "Cost" });
  const to = await cost.evaluate((el) => el.getBoundingClientRect().left + 6);
  const frames = await watch(page, line, () => cost.click(), (s) => s.node !== null && Math.abs(s.left - to) < 0.5 && Math.abs(s.scale - 1) < 0.0005);
  const lefts = present(frames).map((s) => s.left);
  // Partway across on some frames: it travels, it does not jump.
  expect(between(lefts, from + 20, to - 20), fmt(frames)).toBe(true);
  expect(present(frames).every((s) => s.css === 0), fmt(frames)).toBe(true);
  expect(frames.at(-1)!.width).toBeCloseTo(await cost.evaluate((el) => el.getBoundingClientRect().width - 12), 0);
});

/** The viewer opened at the first picture. */
async function viewer(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Open image" }).first().click();
  await browserExpect(page.locator("[data-lightbox-position]")).toHaveText("1 / 3");
}
/** A drag across the viewer with the mouse: `dx` px over `steps` moves, a frame apart, then held still for `hold` ms. */
async function drag(page: Page, dx: number, steps: number, hold = 0, release = true): Promise<void> {
  await page.mouse.move(640, 430);
  await page.mouse.down();
  for (let i = 1; i <= steps; i++) { await page.mouse.move(640 + (dx * i) / steps, 432); await page.waitForTimeout(16); }
  if (hold) await page.waitForTimeout(hold);
  if (release) await page.mouse.up();
}
const picture = "[data-lightbox] img";
/**
 * A quick drag played in the page (pointer events 16 ms apart, from the shown picture's centre): the
 * speed it is let go with is the drag's own, not the test runner's latency between steps.
 */
async function flick(page: Page, dx: number, steps: number): Promise<void> {
  await page.locator(`${picture}[data-current]`).evaluate(async (el, { dx, steps }) => {
    const r = el.getBoundingClientRect(), y = r.top + r.height / 2, x0 = r.left + r.width / 2;
    const fire = (type: string, x: number) => el.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 7, pointerType: "mouse", isPrimary: true, button: 0, buttons: type === "pointerup" ? 0 : 1, clientX: x, clientY: y }));
    fire("pointerdown", x0);
    for (let i = 1; i <= steps; i++) { await new Promise((done) => setTimeout(done, 16)); fire("pointermove", x0 + (dx * i) / steps); }
    fire("pointerup", x0 + dx);
  }, { dx, steps });
}

it("the image viewer: a picture follows the drag; let go fast, it carries on out and the next springs in; let go slowly, it springs back", async () => {
  const page = await open();
  await viewer(page);
  // Held mid-drag: the picture is where the pointer took it (and the first picture's left end gives only a little).
  await drag(page, -150, 6, 0, false);
  expect(await page.locator(picture).evaluate((el) => new DOMMatrix(getComputedStyle(el).transform).e)).toBeCloseTo(-150, 0);
  await page.mouse.up();
  await browserExpect(page.locator("[data-lightbox-position]")).toHaveText("2 / 3");

  // A quick flick, short of the swipe distance: it turns the page, the leaving picture carrying on the way it went.
  const leaving = await watch(page, `${picture}[aria-hidden=true]`, async () => {
    await flick(page, -40, 3);
    await page.locator(`${picture}[aria-hidden=true]`).last().waitFor({ state: "attached" });
  }, gone);
  await browserExpect(page.locator("[data-lightbox-position]")).toHaveText("3 / 3");
  // The picture let go (the last to leave: the one before may still be on its way out).
  const last = [...leaving].reverse().find((s) => s.node !== null)!.node;
  const xs = leaving.filter((s) => s.node === last).map((s) => s.x);
  expect(Math.min(...xs), fmt(leaving)).toBeLessThan(-80);
  for (let i = 1; i < xs.length; i++) expect(xs[i]!, fmt(leaving)).toBeLessThanOrEqual(xs[i - 1]! + 0.5);

  // A short, slow drag: no turn; it springs back over several frames.
  const back = await watch(page, picture, () => drag(page, 40, 3, 250), (s) => s.node !== null && Math.abs(s.x) < 0.1);
  await browserExpect(page.locator("[data-lightbox-position]")).toHaveText("3 / 3");
  expect(between(present(back).map((s) => s.x), 1, 39), fmt(back)).toBe(true);
  // A tap still closes it; the keys and the buttons still page.
  await page.keyboard.press("ArrowLeft");
  await browserExpect(page.locator("[data-lightbox-position]")).toHaveText("2 / 3");
  await page.getByRole("button", { name: "Next image" }).click();
  await browserExpect(page.locator("[data-lightbox-position]")).toHaveText("3 / 3");
  await page.mouse.click(1200, 120);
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
  const page = await open();
  await viewer(page);
  // Let go short of a turn, then pressed again at once: it stops there (no spring pulling it from the
  // pointer) and stays. The press can come too late on a loaded machine (the spring is over), so it tries again.
  const drawnX = () => page.locator(picture).evaluate((el) => new DOMMatrix(getComputedStyle(el).transform).e);
  let caught = 0;
  for (let attempt = 0; attempt < 4 && caught > -2; attempt++) {
    if (attempt) { await page.mouse.up(); await page.waitForTimeout(400); }
    await drag(page, -45, 3, 250);
    await page.mouse.down();
    await page.waitForTimeout(400);
    caught = await drawnX();
  }
  expect(caught).toBeLessThan(-2);
  await page.waitForTimeout(200);
  expect(await drawnX()).toBeCloseTo(caught, 0);
  // The drag carries on from there (the press is where the last drag let go; leftwards is not an end).
  await page.mouse.move(640 - 45 - 30, 432, { steps: 3 });
  expect(await drawnX()).toBeCloseTo(caught - 30, 0);
  await page.mouse.up();
});

it("with reduced motion all of it is instant: overlays appear and go at once, a flung window stops where it is let go", async () => {
  const page = await open("", { reducedMotion: "reduce" });
  const card = '[data-slot="command-dialog"]';
  const opening = await watch(page, card, () => page.keyboard.press("ControlOrMeta+k"), settledOpen);
  expect(present(opening).filter((s) => s.opacity < 1).length, fmt(opening)).toBeLessThanOrEqual(1);
  const closing = await watch(page, card, () => page.keyboard.press("Escape"), gone);
  expect(present(closing).filter((s) => s.exiting).length, fmt(closing)).toBeLessThanOrEqual(2);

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
/** Every frame from just before `act` until the switch to `dark` is over (the attribute gone, nothing animating), then a few more. */
async function themeFrames(page: Page, dark: boolean, act: () => Promise<void>): Promise<ThemeFrame[]> {
  await page.evaluate((selector) => {
    const state = { out: [] as ThemeFrame[], stop: false };
    (window as unknown as { theme$: typeof state }).theme$ = state;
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
  const last = () => page.evaluate(() => (window as unknown as { theme$: { out: ThemeFrame[] } }).theme$.out.at(-1));
  await browserExpect.poll(async () => { const frame = await last(); return !!frame && frame.dark === dark && frame.switching === null && !frame.fades.length && !frame.pillTransitions; }, { timeout: 10_000 }).toBe(true);
  await page.waitForTimeout(100);
  return page.evaluate(() => { const state = (window as unknown as { theme$: { out: ThemeFrame[]; stop: boolean } }).theme$; state.stop = true; return state.out; });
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
  await page.locator(pill).hover();
  await browserExpect.poll(() => page.locator(pill).evaluate((el) => el.getAnimations().some((a) => a instanceof CSSTransition))).toBe(true);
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
  const frames = await themeFrames(page, true, () => page.getByRole("radio", { name: "Dark theme" }).click());
  expect(frames.at(-1)!.dark).toBe(true);
  expect(frames.at(-1)!.pill, themeFmt(frames)).not.toBe(before);
  expect(frames.every((f) => !f.fades.length && !f.pillTransitions), themeFmt(frames)).toBe(true);
  expect(frames.every((f) => f.pill === (f.dark ? frames.at(-1)!.pill : before)), themeFmt(frames)).toBe(true);
});
