/**
 * Selection highlights move instead of blinking: the sidebar's current place,
 * the theme toggle's thumb and the Shelf search's type chip are each one shared
 * element (Motion's `layoutId`) that glides from the old choice to the new
 * one, frame by frame in a real browser. It turns mid-way without a jump,
 * stays glued to its item when nothing was picked (a reload, a resize, the
 * phone drawer reopening, the features still loading), and moves at once
 * under reduced motion. Also: the Shelf's title line and the Study's sit at
 * the same height, so the page's name does not jump between the two.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { chromium, expect as browserExpect, type Browser, type BrowserContextOptions, type Page } from "@playwright/test";
import { mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, installAgentTestHooks, mockConfig } from "../helpers/agent-harness.js";
import { webPort } from "../helpers/e2e-web.js";
import { animationsDone } from "../helpers/e2e-box.js";
import { framesUntil, holdAnimations, holdClock, installHeldClock, trackChunks } from "../helpers/held-clock.js";
import { WebChannel } from "../../src/channels/web.js";
import { WebSupervisor } from "../../src/web/supervisor.js";
import { watchBus } from "../../src/watch/bus.js";

installAgentTestHooks();
let agent: Agent;
let browser: Browser;
let url: string;
let token: string;
let shelf: string;
beforeAll(async () => { browser = await chromium.launch(); });
afterAll(async () => { await browser?.close(); });
beforeEach(async () => {
  watchBus.reset();
  mockConfig.identities = [{ name: "owner", channels: { telegram: "test-owner" }, replyPolicy: "last-active" }];
  shelf = join(mockConfig.workspaceDir, "shelf");
  rmSync(shelf, { recursive: true, force: true });
  mkdirSync(shelf, { recursive: true });
  for (const [i, [name, body]] of ([["tool.html", "<title>Pour-over calculator</title><p>hi</p>"], ["weekly-notes.md", "# Week of December 7\n"], ["reading-list.pdf", "%PDF-1.4\n"]] as const).entries()) {
    writeFileSync(join(shelf, name), body);
    const at = Date.now() / 1000 - 60 - 1200 * i;
    utimesSync(join(shelf, name), at, at);
  }
  agent = new Agent();
  const channel = new WebChannel(mockConfig.owner);
  const supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0 });
  channel.attach(supervisor); agent.addChannel(channel); agent.addChannel(new MockChannel("telegram"));
  await channel.start();
  url = `http://127.0.0.1:${(await webPort(supervisor))}`;
  token = readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim();
});
afterEach(async () => { await Promise.all(browser?.contexts().map((context) => context.close()) ?? []); await agent.stop(); rmSync(shelf, { recursive: true, force: true }); });

async function open(hash = "", options: BrowserContextOptions = {}, { before, held = false }: { before?: (page: Page) => Promise<void>; held?: boolean } = {}): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, ...options });
  await before?.(page);
  if (held) { trackChunks(page); await installHeldClock(page); }
  // Motion's features: a chunk of their own, loaded after the first paint.
  const features = before ? null : page.waitForResponse((response) => /\/assets\/motion-features-[\w-]+\.js$/.test(response.url()));
  await page.goto(`${url}/?t=${token}${hash ? `#${hash}` : ""}`);
  await browserExpect(page.getByText("Connected", { exact: true })).toBeVisible();
  // In, and run: the pill is a Motion element now (a pick before that just moves it, as the last test shows).
  const chunk = await features;
  // Run (the page's own import resolves once the module has), and the page drawn since.
  if (chunk) await page.evaluate(`import(${JSON.stringify(new URL(chunk.url()).pathname)}).then(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))`);
  // The page's entrance (intro.ts) over: nothing measured below is still rising into place.
  await browserExpect.poll(() => page.evaluate(() => document.documentElement.hasAttribute("data-intro"))).toBe(false);
  await animationsDone(page);
  return page;
}

const NAV_PILL = '#sidebar nav [data-slot="selection-pill"]';
const THEME_PILL = '#sidebar [data-slot="toggle-group"] [data-slot="selection-pill"]';
const CHIP_PILL = '[data-shelf-chip] [data-slot="selection-pill"]';

interface Box { top: number; left: number; width: number; height: number }
/** One frame: every pill matching (normally exactly one), and an optional extra reading. */
interface Frame { pills: Box[]; extra: unknown }
/** In the page: a {@link Frame} of `selector` now, with `extra` (a function body run in the page). */
const reading = (selector: string, extra: string) => `() => {
  const round = (v) => Math.round(v * 10) / 10;
  const pills = [...document.querySelectorAll(${JSON.stringify(selector)})].map((el) => { const r = el.getBoundingClientRect(); return { top: round(r.top), left: round(r.left), width: round(r.width), height: round(r.height) }; });
  return { pills, extra: (() => { ${extra} })() };
}`;
/**
 * Every frame the browser draws from just before `act`: the boxes of `selector`, as on screen (transforms included),
 * and `extra`. For `ms` after `act`, or until a frame shows `until` and two more are drawn. For what every frame must
 * show: how many frames there are is the machine's, so nothing here may need one partway.
 */
async function track(page: Page, selector: string, act: () => Promise<void>, until: number | ((frame: Frame) => boolean), extra = "return null"): Promise<Frame[]> {
  await page.evaluate((read) => {
    const pick = new Function(`return (${read})()`) as () => Frame;
    const state = { out: [] as Frame[], stop: false };
    (window as typeof window & { glide$: typeof state }).glide$ = state;
    const tick = () => { state.out.push(pick()); if (!state.stop) requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
  }, reading(selector, extra));
  await act();
  const drawn = () => page.evaluate(() => (window as typeof window & { glide$: { out: Frame[] } }).glide$.out);
  if (typeof until === "number") await page.waitForTimeout(until); // wait-ok: the sampling window of what every frame must show
  else {
    await browserExpect.poll(async () => { const last = (await drawn()).at(-1); return !!last && until(last); }, { timeout: 10_000 }).toBe(true);
    const seen = (await drawn()).length;
    await browserExpect.poll(async () => (await drawn()).length, { timeout: 10_000 }).toBeGreaterThan(seen + 1);
  }
  return page.evaluate(() => { const state = (window as typeof window & { glide$: { out: Frame[]; stop: boolean } }).glide$; state.stop = true; return state.out; });
}
/**
 * On the held clock (`tests/helpers/held-clock.ts`), which Motion plays its glides on: the pills just before `act`,
 * as `act` leaves them (no time gone by), then a frame of the page's time (16 ms) at a time until `done`, then `tail`
 * frames more. The frames are the same on any machine.
 */
const glide = (page: Page, selector: string, act: () => Promise<unknown>, done: (seen: readonly Frame[]) => boolean, { extra = "return null", tail = 5 } = {}) =>
  framesUntil<Frame>(page, reading(selector, extra), act, done, { tail });
/** The pills now. */
const now = (page: Page, selector: string) => page.evaluate((read) => (new Function(`return (${read})()`) as () => Frame)(), reading(selector, "return null"));
const box = (page: Page, selector: string): Promise<Box> => page.locator(selector).first().evaluate((el) => { const r = el.getBoundingClientRect(); return { top: r.top, left: r.left, width: r.width, height: r.height }; });
const navRow = (name: string) => `#sidebar nav button:has-text("${name}")`;
/** In the page (an `extra`): the box of the sidebar's row named `name`. */
const rowBox = (name: string) => `const row = [...document.querySelectorAll("#sidebar nav button")].find((b) => b.textContent.trim() === ${JSON.stringify(name)});
  const r = row.getBoundingClientRect(); return { top: r.top, left: r.left, width: r.width, height: r.height };`;
const tops = (frames: readonly Frame[]) => frames.map((f) => f.pills[0]?.top ?? NaN);
const show = (frames: readonly Frame[]) => frames.map((f) => f.pills.map((p) => `${p.left},${p.top} ${p.width}x${p.height}`).join("+") || "-").join(" | ");
const onBox = (frame: Frame | undefined, target: Box) => frame?.pills.length === 1 && (["top", "left", "width", "height"] as const).every((key) => Math.abs(frame.pills[0]![key] - target[key]) <= 0.6);
/** The last four frames on `target`: the glide has come to rest there. */
const restsOn = (target: Box) => (seen: readonly Frame[]) => seen.length >= 4 && seen.slice(-4).every((frame) => onBox(frame, target));
function expectOnBox(frame: Frame | undefined, target: Box, why = ""): void {
  expect(frame?.pills.length, why).toBe(1);
  const pill = frame!.pills[0]!;
  for (const key of ["top", "left", "width", "height"] as const) expect(Math.abs(pill[key] - target[key]), `${key} ${why}`).toBeLessThanOrEqual(0.6);
}

it("the sidebar's highlight glides from the current place to the new one and ends exactly on its row", async () => {
  const page = await open("", {}, { held: true });
  await holdClock(page);
  const from = await box(page, navRow("Conversation"));
  const to = await box(page, navRow("The Study"));
  expectOnBox(await now(page, NAV_PILL), from, "before");
  const frames = await glide(page, NAV_PILL, () => page.getByRole("button", { name: "The Study" }).click(), restsOn(to));
  // Always one highlight, never none or two (it moves; it does not fade out here and in there).
  expect(frames.every((f) => f.pills.length === 1), show(frames)).toBe(true);
  // On its way: frames between the two rows, not only the two ends (16 ms of the page's time apart).
  const between = tops(frames).filter((top) => top > from.top + 10 && top < to.top - 10);
  expect(between.length, show(frames)).toBeGreaterThanOrEqual(2);
  // Restrained: next to no overshoot past the new row.
  expect(Math.max(...tops(frames)), show(frames)).toBeLessThanOrEqual(to.top + 1.5);
  // Ends on the row, the row's own size (the pill is the row's highlight, not a scaled copy).
  expectOnBox(frames.at(-1), to, show(frames));
  await browserExpect(page.getByRole("button", { name: "The Study" })).toHaveAttribute("aria-current", "page");
  await browserExpect(page.locator(NAV_PILL)).toHaveAttribute("aria-hidden", "true");
});

it("a pick mid-way turns the highlight from where it is, without a jump", async () => {
  const page = await open("", {}, { held: true });
  await holdClock(page);
  const home = await box(page, navRow("Home"));
  const from = await box(page, navRow("Conversation"));
  // On its way to the Study, a frame at a time until it is a little past Home.
  const going = await glide(page, NAV_PILL, () => page.getByRole("button", { name: "The Study" }).click(), (seen) => (seen.at(-1)!.pills[0]?.top ?? 0) > home.top + 8, { tail: 0 });
  // There the owner changes their mind: read just before the pick, and as the pick leaves it, no time gone by.
  const turning = await glide(page, NAV_PILL, () => page.getByRole("button", { name: "Home" }).click(), restsOn(home));
  const [before, after] = turning;
  // It turns from where it is: the pick itself moves it nowhere. Started again from a row's start (Conversation's,
  // the Study's) or put on Home's, it would be a row or more away.
  expect(after!.pills.length, show(turning)).toBe(1);
  for (const key of ["top", "left", "width", "height"] as const) expect(Math.abs(after!.pills[0]![key] - before!.pills[0]![key]), `${key}: ${show(turning)}`).toBeLessThanOrEqual(1);
  const seen = tops([...going, ...turning.slice(1)]);
  // Nor a leap later: frame to frame, 16 ms of the page's time apart, under 30 px (a rate: under 1.9 px a ms).
  for (let i = 1; i < seen.length; i++) expect(Math.abs(seen[i]! - seen[i - 1]!), show(turning)).toBeLessThan(30);
  // It went past Home on its way to the Study, then turned back to Home, heading for it from its turn until it got there.
  const peak = seen.indexOf(Math.max(...seen)), reached = seen.findIndex((top, i) => i > peak && top <= home.top + 0.6);
  expect(seen[peak], show(turning)).toBeGreaterThan(home.top + 8);
  expect(reached, show(turning)).toBeGreaterThan(peak);
  for (let i = peak + 1; i <= reached; i++) expect(seen[i]!, show(turning)).toBeLessThanOrEqual(seen[i - 1]! + 0.1);
  expect(Math.min(...seen.slice(peak)), show(turning)).toBeGreaterThan(from.top + 10);
  expectOnBox(turning.at(-1), home, show(turning));
});

it("the theme toggle's thumb glides sideways to the theme picked", async () => {
  const page = await open("", {}, { held: true });
  await holdClock(page);
  const from = await box(page, '[role="radio"][aria-label="Light theme"]');
  const to = await box(page, '[role="radio"][aria-label="Dark theme"]');
  await glide(page, THEME_PILL, () => page.getByRole("radio", { name: "Light theme" }).click(), restsOn(from));
  await browserExpect.poll(() => page.evaluate(() => document.documentElement.hasAttribute("data-theme-switch"))).toBe(false);
  // The page's crossfade (the browser's own clock) stands still while the thumb glides: the glide is read inside it.
  const release = await holdAnimations(page);
  const viewTransitionName = `return getComputedStyle(document.querySelector("[data-theme-toggle]")).viewTransitionName;`;
  const frames = await glide(page, THEME_PILL, () => page.getByRole("radio", { name: "Dark theme" }).click(), restsOn(to), { extra: viewTransitionName });
  await release();
  expect(frames.every((f) => f.pills.length === 1), show(frames)).toBe(true);
  // The page crossfades to the new theme; the toggle is kept out of its pictures (its own, unanimated layer),
  // so the fading old picture leaves no second thumb behind the gliding one.
  expect(frames.map((f) => f.extra)).toContain("theme-toggle");
  await browserExpect.poll(() => page.evaluate((read) => (new Function(read) as () => string)(), viewTransitionName)).toBe("none");
  expect(frames.map((f) => f.pills[0]!.left).filter((left) => left > from.left + 4 && left < to.left - 4).length, show(frames)).toBeGreaterThanOrEqual(2);
  expectOnBox(frames.at(-1), to, show(frames));
  await browserExpect(page.getByRole("radio", { name: "Dark theme" })).toHaveAttribute("data-state", "on");
  // Focused (it was clicked), the item is not lifted into a stacking context of its own: its pill would
  // travel over the other items' icons.
  expect(await page.getByRole("radio", { name: "Dark theme" }).evaluate((el) => [document.activeElement === el, getComputedStyle(el).zIndex])).toEqual([true, "auto"]);
});

/** The lowest contrast of any chip's label against what is under its middle (the pill, or its own chip's card). */
const LABEL_CONTRAST = `
  const pill = document.querySelector('[data-shelf-chip] [data-slot="selection-pill"]');
  if (!pill) return null;
  // Any CSS colour (a color-mix() computes to oklab) as sRGB, through a canvas.
  const ctx = (window.glideCtx$ ??= Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d", { willReadFrequently: true }));
  // A translucent fill (the chips') is seen over the page, so it is drawn over the page's colour first.
  const page = getComputedStyle(document.body).backgroundColor;
  const rgb = (c) => { ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = page; ctx.fillRect(0, 0, 1, 1); ctx.fillStyle = c; ctx.fillRect(0, 0, 1, 1); return [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3); };
  const lum = (c) => { const [r, g, b] = rgb(c).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const p = pill.getBoundingClientRect();
  let low = Infinity;
  for (const chip of document.querySelectorAll('[data-shelf-chip]')) {
    const label = chip.querySelector('span:not([data-slot])');
    // A chip's fill on its way to another colour counts as where it started, whichever moment of it a frame falls on.
    for (const fade of chip.getAnimations()) if (fade.transitionProperty === "background-color") fade.currentTime = 0;
    const l = label.getBoundingClientRect(), x = l.left + l.width / 2, y = l.top + l.height / 2;
    const covered = p.left <= x && x <= p.right && p.top <= y && y <= p.bottom;
    const a = lum(getComputedStyle(label).color), b = lum(getComputedStyle(covered ? pill : chip).backgroundColor);
    low = Math.min(low, (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05));
  }
  return Math.round(low * 100) / 100;
`;

it("the Shelf search's type chip pill glides to the chip picked, and every label stays readable on the way", async () => {
  for (const scheme of ["light", "dark"] as const) {
    const page = await open("shelf", { colorScheme: scheme }, { held: true });
    // The chips show while searching: an "e" finds all three, so three chips besides All.
    await page.locator("[data-shelf-item]").first().waitFor();
    await page.keyboard.press("/");
    await page.locator("[data-shelf-search]").fill("e");
    await browserExpect(page.locator("[data-shelf-chip]")).toHaveCount(4);
    const last = await page.locator("[data-shelf-chip]").last().getAttribute("data-shelf-chip");
    const lastChip = `[data-shelf-chip=${last}]`;
    // From All to the last chip: the pill passes under the chips between.
    const from = await box(page, "[data-shelf-chip=all]");
    const to = await box(page, lastChip);
    // The pill covers its chip's border too.
    expectOnBox(await now(page, CHIP_PILL), from, "before");
    // The pointer rests on the chip before the click, as a hand would: its hover tint is all the way in.
    await page.locator(lastChip).hover();
    await page.locator(lastChip).evaluate((el) => Promise.all(el.getAnimations().map((fade) => fade.finished)));
    await holdClock(page);
    const frames = await glide(page, CHIP_PILL, () => page.locator(lastChip).click(), restsOn(to), { extra: LABEL_CONTRAST });
    expect(frames.every((f) => f.pills.length === 1), show(frames)).toBe(true);
    // On its way (16 ms of the page's time apart), under the chips between.
    const lefts = frames.map((f) => f.pills[0]!.left);
    expect(lefts.filter((left) => left > from.left + 6 && left < to.left - 6).length, show(frames)).toBeGreaterThanOrEqual(2);
    // Chips differ in width: the pill ends at the new chip's own width.
    expectOnBox(frames.at(-1), to, show(frames));
    // Never a frame where a label is near the colour of what is under it (the pill passing, or its own card).
    const contrast = frames.map((f) => f.extra as number | null).filter((c): c is number => c !== null);
    expect(Math.min(...contrast), contrast.join(",")).toBeGreaterThanOrEqual(3);
    await page.close();
  }
});

it("nothing glides on a reload, on a resize across the breakpoints, or while Motion's features are still loading", async () => {
  // A reload on the Study: the highlight is on its row from the first frame, unmoving.
  const page = await open("study/todos");
  // Sampled from the reloaded document's start, every frame, until the entrance is over and ten frames had the pill.
  await page.addInitScript((selector) => {
    const w = window as typeof window & { reload$: Frame[]; reloaded$: boolean };
    const out: Frame[] = []; w.reload$ = out; w.reloaded$ = false;
    const tick = () => {
      const row = [...document.querySelectorAll("#sidebar nav button")].find((b) => b.textContent?.trim() === "The Study");
      const r = row?.getBoundingClientRect();
      out.push({ pills: [...document.querySelectorAll(selector)].map((el) => { const p = el.getBoundingClientRect(); return { top: p.top, left: p.left, width: p.width, height: p.height }; }),
        extra: r && { top: r.top, left: r.left, width: r.width, height: r.height } });
      if (out.filter((f) => f.pills.length).length >= 10 && !document.documentElement.hasAttribute("data-intro")) w.reloaded$ = true;
      else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }, NAV_PILL);
  await page.reload();
  await browserExpect.poll(() => page.evaluate(() => (window as typeof window & { reloaded$: boolean }).reloaded$), { timeout: 10_000 }).toBe(true);
  const frames = await page.evaluate(() => (window as typeof window & { reload$: Frame[] }).reload$);
  // With its row on every frame (the page's entrance lifts the row and its pill together).
  const shown = frames.filter((f) => f.pills.length);
  expect(shown.length).toBeGreaterThanOrEqual(10);
  for (const frame of shown) expectOnBox(frame, frame.extra as Box, show(frames));
  // Resizing: the sidebar narrows at 1024, 800 and 600 px (rows taller on a phone); the pill follows its row on every frame.
  for (const width of [1000, 790, 1180, 1280]) {
    const resized = await track(page, NAV_PILL, () => page.setViewportSize({ width, height: 860 }), 400, rowBox("The Study"));
    for (const frame of resized.slice(2)) expectOnBox(frame, frame.extra as Box, `at ${width}: ${show(resized)}`);
  }
  // The features chunk held back (until the test lets it through): the highlight is there, in place, as a plain
  // element; a pick moves it at once.
  let features!: () => void;
  const held = new Promise<void>((done) => { features = done; });
  const slow = await open("study/todos", {}, { before: async (p) => { await p.route(/\/assets\/motion-features-[\w-]+\.js$/, async (route) => { await held; await route.continue(); }); } });
  const study = await box(slow, navRow("The Study")), shelf = await box(slow, navRow("Shelf"));
  expectOnBox(await now(slow, NAV_PILL), study, "before the features");
  const jump = await track(slow, NAV_PILL, () => slow.getByRole("button", { name: "Shelf" }).click(), (frame) => onBox(frame, shelf));
  // On every frame on one row or the other, never between.
  expect(jump.every((frame) => onBox(frame, study) || onBox(frame, shelf)), show(jump)).toBe(true);
  expectOnBox(jump.at(-1), shelf, show(jump));
  features();
});

it("with reduced motion the highlight moves at once", async () => {
  const page = await open("", { reducedMotion: "reduce" });
  const from = await box(page, navRow("Conversation"));
  const to = await box(page, navRow("The Study"));
  const frames = await track(page, NAV_PILL, () => page.getByRole("button", { name: "The Study" }).click(), (frame) => onBox(frame, to));
  // Only the two ends, never in between.
  expect(tops(frames).every((top) => Math.abs(top - from.top) < 0.6 || Math.abs(top - to.top) < 0.6), show(frames)).toBe(true);
  expectOnBox(frames.at(-1), to, show(frames));
});

it("in the phone drawer the highlight sits on the current place, also when it changed while the drawer was shut", async () => {
  const page = await open("", { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const menu = page.locator('button[aria-controls="sidebar"]');
  // Somewhere else while the drawer is shut (a link, the address): no glide waits for the drawer.
  await page.evaluate(() => { window.location.hash = "shelf"; });
  await browserExpect(page.getByTestId("shelf")).toBeVisible();
  await animationsDone(page);
  const frames = await track(page, NAV_PILL, () => menu.click(), 600, rowBox("Shelf"));
  // The drawer slides in with the pill on its row in every frame (the row's taller phone height included).
  expect(frames.every((f) => f.pills.length === 1), show(frames)).toBe(true);
  for (const frame of frames) expectOnBox(frame, frame.extra as Box, show(frames));
  expect((frames.at(-1)!.extra as Box).height).toBe(40);
  // A pick in the drawer: it closes, and the highlight is on the new row.
  await page.locator(navRow("The Study")).click();
  await browserExpect(menu).toHaveAttribute("aria-expanded", "false");
  await animationsDone(page);
  await menu.click();
  await browserExpect(menu).toHaveAttribute("aria-expanded", "true");
  await animationsDone(page);
  expectOnBox(await now(page, NAV_PILL), await box(page, navRow("The Study")), "reopened");
});

it("the Shelf's title line and the Study's are at the same height, on a desktop and a phone", async () => {
  for (const viewport of [{ width: 1280, height: 860 }, { width: 900, height: 860 }, { width: 390, height: 844 }]) {
    const page = await open("shelf", { viewport });
    await page.locator("[data-shelf-item]").first().waitFor();
    const line = (selector: string) => page.locator(selector).first().evaluate((el) => { const r = el.getBoundingClientRect(); return [r.top, r.height]; });
    const shelf = await line("#shelf h1");
    await page.evaluate(() => { window.location.hash = "study/todos"; });
    await page.locator("#study [data-study-header]").waitFor();
    expect(await line("#study [data-study-header]"), `at ${viewport.width}`).toEqual(shelf);
    await page.close();
  }
});
