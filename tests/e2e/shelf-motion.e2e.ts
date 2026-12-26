/**
 * How the Shelf moves (web/src/shelf/glide.tsx): laid out at once, then what is on screen travels from where it was,
 * what left is shown by a copy that nothing takes for a row, and nothing is left behind. With reduced motion, all
 * of it is instant.
 *
 * The browser's animation clock is held while a frame is looked at (`hold`), so no test depends on how fast the runner is.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { chromium, expect as browserExpect, type Browser, type BrowserContextOptions, type Locator, type Page } from "@playwright/test";
import { mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, installAgentTestHooks, mockConfig } from "../helpers/agent-harness.js";
import { webPort } from "../helpers/e2e-web.js";
import { settledBox } from "../helpers/e2e-box.js";
import { WebChannel } from "../../src/channels/web.js";
import { WebSupervisor } from "../../src/web/supervisor.js";
import { watchBus } from "../../src/watch/bus.js";

installAgentTestHooks();
let agent: Agent;
let browser: Browser;
let url: string;
let shelf: string;
beforeAll(async () => { browser = await chromium.launch(); });
afterAll(async () => { await browser?.close(); });
beforeEach(async () => {
  watchBus.reset();
  mockConfig.identities = [{ name: "owner", channels: { telegram: "test-owner" }, replyPolicy: "last-active" }];
  shelf = join(mockConfig.workspaceDir, "shelf");
  rmSync(shelf, { recursive: true, force: true });
  agent = new Agent();
  const channel = new WebChannel(mockConfig.owner, undefined, { shelfWorkspace: mockConfig.workspaceDir });
  const supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0 });
  channel.attach(supervisor); agent.addChannel(channel); agent.addChannel(new MockChannel("telegram"));
  await channel.start();
  url = `http://127.0.0.1:${(await webPort(supervisor))}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}`;
});
afterEach(async () => { await Promise.all(browser?.contexts().map((context) => context.close()) ?? []); await agent.stop(); rmSync(shelf, { recursive: true, force: true }); });

function put(name: string, body: string | Buffer, ageS: number) {
  const path = join(shelf, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
  const at = Date.now() / 1000 - ageS;
  utimesSync(path, at, at);
}
const DAY = 86_400;
/** Notes a while apart, all in Earlier or This week. */
const notes = (...names: string[]) => { for (const [i, name] of names.entries()) put(`${name.toLowerCase()}.md`, `# ${name}\n`, 8 * DAY + i * 1200); };
async function open(options: BrowserContextOptions = {}): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 }, ...options });
  await page.goto(url);
  await browserExpect(page.getByRole("textbox", { name: "Message Tomo" })).toBeEnabled();
  await page.evaluate(() => { window.location.hash = "#shelf"; });
  await browserExpect(page.locator("[data-glide]").first()).toBeAttached();
  await still(page);
  return page;
}
/** A window with room for one column of rows. */
const ONE_COLUMN = { viewport: { width: 860, height: 820 } };
/** Every animation on the Shelf is over and nothing of it is left. */
async function still(page: Page) {
  await browserExpect.poll(() => page.evaluate(() => [
    [...document.querySelectorAll("#shelf")].flatMap((el) => el.getAnimations({ subtree: true })).filter((a) => a.playState === "running").length,
    document.querySelector("[data-glide-layer]")?.childElementCount ?? 0,
  ])).toEqual([0, 0]);
}
/** The browser's animations stand still from now; `to(ms)` puts the Shelf's own at that time, `release` lets all go on. */
async function hold(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Animation.enable");
  await cdp.send("Animation.setPlaybackRate", { playbackRate: 0 });
  return {
    to: (ms: number) => page.evaluate((at) => { for (const a of document.querySelector("[data-glide-layer]")!.parentElement!.getAnimations({ subtree: true })) a.currentTime = at; }, ms),
    release: async () => { await cdp.send("Animation.setPlaybackRate", { playbackRate: 1 }); await still(page); },
  };
}
const row = (page: Page, title: string) => page.locator("[data-shelf-item]").filter({ hasText: title });
const top = async (locator: Locator) => (await locator.boundingBox())!.y;
const near = (a: number, b: number) => expect(Math.abs(a - b), `${a} is not ${b}`).toBeLessThan(1.5);
const copies = (page: Page) => page.locator("[data-glide-layer]");
const shiftX = (locator: Locator) => locator.evaluate((el) => new DOMMatrix(getComputedStyle(el).transform).e);
async function remove(page: Page, title: string) {
  await row(page, title).getByRole("button", { name: `Open ${title}` }).focus();
  await page.keyboard.press("Delete");
  await page.locator("[data-shelf-delete-confirm]").click();
}

it("a folder's list comes in from the right as the other goes, and goes back the other way", async () => {
  notes("Alpha", "Bravo");
  put("Trip/hotel.md", "# Hotel\n", 9 * DAY);
  const page = await open();
  const list = page.locator("[data-glide-stage]");
  let held = await hold(page);
  await page.locator('[data-shelf-folder="Trip"]').click();
  await browserExpect(row(page, "Hotel")).toHaveCount(1);
  expect(await shiftX(list)).toBeGreaterThan(20);
  // What goes is a copy: seen, but no row, nothing to press or read out.
  await browserExpect(copies(page)).toContainText("Alpha");
  await browserExpect(page.locator("[data-shelf-item]")).toHaveCount(1);
  await browserExpect(copies(page)).toHaveAttribute("inert", "");
  await browserExpect(copies(page)).toHaveAttribute("aria-hidden", "true");
  expect(await copies(page).locator("[id], [data-shelf-path], [role]").count()).toBe(0);
  await held.release();
  expect(await shiftX(list)).toBe(0);
  held = await hold(page);
  await page.locator("[data-shelf-back]").click();
  await browserExpect(row(page, "Alpha")).toHaveCount(1);
  expect(await shiftX(list)).toBeLessThan(-20);
  await browserExpect(copies(page)).toContainText("Hotel");
  await held.release();
});

it("rows under a deleted one close over it, and make room again as Undo puts it back", async () => {
  notes("Alpha", "Bravo", "Charlie", "Delta");
  const page = await open(ONE_COLUMN);
  const [bravo, charlie] = [await top(row(page, "Bravo")), await top(row(page, "Charlie"))];
  let held = await hold(page);
  await remove(page, "Bravo");
  await browserExpect(row(page, "Bravo")).toHaveCount(0);
  await browserExpect(copies(page)).toContainText("Bravo");
  near(await top(row(page, "Charlie")), charlie);
  await held.to(100);
  const midway = await top(row(page, "Charlie"));
  expect(midway).toBeGreaterThan(bravo + 2);
  expect(midway).toBeLessThan(charlie - 2);
  await held.release();
  near(await top(row(page, "Charlie")), bravo);
  held = await hold(page);
  await page.locator("[data-toast]").getByRole("button", { name: "Undo" }).click();
  await browserExpect(row(page, "Bravo")).toHaveCount(1);
  // Bravo is in its place, covered; what is under it starts from where it was.
  near(await top(row(page, "Bravo")), bravo);
  near(await top(row(page, "Charlie")), bravo);
  expect(await row(page, "Bravo").evaluate((el) => getComputedStyle(el.closest("li")!).clipPath)).toMatch(/^inset\(/);
  await held.release();
  near(await top(row(page, "Charlie")), charlie);
});

it("with room for two columns the rows read across them, and one that takes a deleted one's place slides over to it", async () => {
  notes("Alpha", "Bravo", "Charlie", "Delta");
  const page = await open();
  const at = async (title: string) => (await row(page, title).boundingBox())!;
  const [alpha, bravo, charlie] = [await at("Alpha"), await at("Bravo"), await at("Charlie")];
  near(bravo.y, alpha.y);
  expect(bravo.x).toBeGreaterThan(alpha.x + alpha.width);
  near(charlie.x, alpha.x);
  expect(charlie.y).toBeGreaterThan(alpha.y);
  const held = await hold(page);
  await remove(page, "Alpha");
  await browserExpect(row(page, "Alpha")).toHaveCount(0);
  await held.to(0);
  near((await at("Bravo")).x, bravo.x);
  // Charlie, on its way to another line, is caught half faded as Undo sends it back: it goes on from there.
  await held.to(60);
  const faded = () => row(page, "Charlie").evaluate((el) => Number(getComputedStyle(el.closest("li")!).opacity));
  const caught = await faded();
  expect(caught).toBeGreaterThan(0.05);
  expect(caught).toBeLessThan(0.95);
  await page.locator("[data-toast]").getByRole("button", { name: "Undo" }).click();
  await browserExpect(row(page, "Alpha")).toHaveCount(1);
  await held.to(0);
  expect(Math.abs(await faded() - caught)).toBeLessThan(0.05);
  await held.release();
  await remove(page, "Alpha");
  await browserExpect(row(page, "Alpha")).toHaveCount(0);
  await still(page);
  near((await at("Bravo")).x, alpha.x);
  near((await at("Charlie")).x, bravo.x);
  await page.setViewportSize(ONE_COLUMN.viewport);
  await browserExpect.poll(async () => (await at("Charlie")).x - (await at("Bravo")).x).toBe(0);
});

it("a delete undone mid-way turns back from where it is", async () => {
  notes("Alpha", "Bravo", "Charlie");
  const page = await open(ONE_COLUMN);
  const charlie = row(page, "Charlie"), there = await top(charlie);
  const held = await hold(page);
  await remove(page, "Bravo");
  await browserExpect(row(page, "Bravo")).toHaveCount(0);
  await held.to(80);
  const caught = await top(charlie);
  expect(caught).toBeLessThan(there - 5);
  await page.locator("[data-toast]").getByRole("button", { name: "Undo" }).click();
  await browserExpect(row(page, "Bravo")).toHaveCount(1);
  near(await top(charlie), caught);
  await held.release();
  near(await top(charlie), there);
});

it("choosing: the checkboxes fade in as the rows make room for them", async () => {
  notes("Alpha", "Bravo");
  const page = await open();
  const icon = row(page, "Bravo").locator("[data-glide-face]").first();
  const x = (await icon.boundingBox())!.x;
  await row(page, "Alpha").click({ button: "right" });
  const held = await hold(page);
  await page.getByRole("menuitem", { name: "Select" }).click();
  const check = row(page, "Bravo").locator("[data-shelf-check]");
  await browserExpect(check).toBeAttached();
  expect(await check.evaluate((el) => getComputedStyle(el).opacity)).toBe("0");
  near((await icon.boundingBox())!.x, x);
  await held.release();
  expect((await icon.boundingBox())!.x).toBeGreaterThan(x + 20);
});

it("the preview comes in beside the list and gives its place to the next; Tasks opening moves the same one, a video plays on", async () => {
  notes("Alpha", "Bravo");
  put("clip.webm", readFileSync(resolve(import.meta.dirname, "../fixtures/shelf-clip.webm")), 9 * DAY);
  const page = await open({ viewport: { width: 1600, height: 900 } });
  const pane = page.getByTestId("shelf-pane");
  const list = page.locator("[data-glide-section]");
  const wide = (await settledBox(row(page, "Alpha"))).x;
  let held = await hold(page);
  await page.getByRole("button", { name: "Open Alpha" }).click();
  await browserExpect(pane).toBeAttached();
  near((await row(page, "Alpha").boundingBox())!.x, wide);
  await held.release();
  held = await hold(page);
  await page.getByRole("button", { name: "Open clip.webm" }).click();
  // Both are there for the crossfade; only the new one is the pane.
  await browserExpect(pane).toHaveAttribute("aria-label", "clip.webm");
  await browserExpect(page.locator('section[aria-label="Alpha"]')).toHaveCount(1);
  await held.release();
  await browserExpect(page.locator('section[aria-label="Alpha"]')).toHaveCount(0);
  const video = pane.getByTestId("shelf-video");
  await video.evaluate((v: HTMLVideoElement & { mine?: boolean }) => { v.mine = true; v.muted = true; v.loop = true; return v.play(); });
  const tasks = page.getByRole("button", { name: /^Tasks/ });
  for (const beside of [false, true]) {
    await tasks.click();
    await browserExpect(list).toHaveCount(beside ? 1 : 0);
    await still(page);
    expect(await video.evaluate((v: HTMLVideoElement & { mine?: boolean }) => [v.mine, v.paused, getComputedStyle(v).transform])).toEqual([true, false, "none"]);
  }
  await pane.getByRole("button", { name: "Close preview" }).click();
  await browserExpect(pane).toHaveCount(0);
  await still(page);
  expect((await row(page, "Alpha").boundingBox())!.x).toBe(wide);
});

it("a video closed, or given up for another, stops as it starts to go", async () => {
  const clip = readFileSync(resolve(import.meta.dirname, "../fixtures/shelf-clip.webm"));
  put("one.webm", clip, 9 * DAY);
  put("two.webm", clip, 10 * DAY);
  const page = await open({ viewport: { width: 1600, height: 900 } });
  const pane = page.getByTestId("shelf-pane");
  const going = (name: string) => page.locator(`[inert] section[aria-label="${name}"] video`);
  const play = () => pane.getByTestId("shelf-video").evaluate((v: HTMLVideoElement) => { v.muted = true; v.loop = true; return v.play(); });
  const paused = (video: Locator) => video.evaluate((v: HTMLVideoElement) => v.paused);
  await page.getByRole("button", { name: "Open one.webm" }).click();
  await play();
  let held = await hold(page);
  await page.getByRole("button", { name: "Open two.webm" }).click();
  await browserExpect(going("one.webm")).toHaveCount(1);
  expect(await paused(going("one.webm"))).toBe(true);
  await play();
  expect(await paused(pane.getByTestId("shelf-video"))).toBe(false);
  await held.release();
  held = await hold(page);
  await pane.getByRole("button", { name: "Close preview" }).click();
  await browserExpect(going("two.webm")).toHaveCount(1);
  expect(await paused(going("two.webm"))).toBe(true);
  await held.release();
});

it("a preview left in full screen has no say over keys and focus as it goes", async () => {
  notes("Alpha", "Bravo", "Charlie");
  put("photo.png", Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"), 9 * DAY);
  put("tool.html", "<title>Tool</title><input id=field><script>keys = 0; addEventListener('keydown', () => { keys++; })</script>", 9 * DAY);
  const page = await open({ viewport: { width: 1600, height: 900 } });
  const pane = page.getByTestId("shelf-pane");
  const going = (name: string) => page.locator(`[inert] section[aria-label="${name}"]`);
  const openRow = (name: string) => page.getByRole("button", { name: `Open ${name}` });
  await openRow("Alpha").click();
  await pane.getByRole("button", { name: "Full screen" }).click();
  let held = await hold(page);
  await page.goBack();
  await browserExpect(going("Alpha")).toHaveCount(1);
  await browserExpect(page.locator('[role="dialog"], [aria-modal="true"]')).toHaveCount(0);
  await openRow("Bravo").focus();
  await page.keyboard.press("Tab");
  await browserExpect(openRow("Bravo")).not.toBeFocused();
  // The next preview's Escape is its own, with the last one still to be seen.
  await openRow("Charlie").focus();
  await page.keyboard.press("Enter");
  await browserExpect(pane).toHaveAttribute("aria-label", "Charlie");
  await browserExpect(going("Alpha")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await browserExpect(pane).toHaveCount(0);
  await held.release();
  // The picture viewer opened from the preview goes with it.
  await openRow("photo.png").click();
  await pane.locator("[data-shelf-picture]").click();
  await browserExpect(page.locator('[data-lightbox][data-state="open"]')).toHaveCount(1);
  held = await hold(page);
  await page.goBack();
  await browserExpect(going("photo.png")).toHaveCount(1);
  await browserExpect(page.locator('[data-lightbox][data-state="open"]')).toHaveCount(0);
  await held.release();
  // What is typed no longer goes to a page's own frame.
  await openRow("Tool").click();
  await pane.getByTestId("shelf-frame").contentFrame().locator("#field").click();
  const frame = page.frames().find((f) => f !== page.mainFrame())!;
  await page.keyboard.press("a");
  expect(await frame.evaluate("keys")).toBe(1);
  held = await hold(page);
  await page.goBack();
  await browserExpect(going("Tool")).toHaveCount(1);
  await page.keyboard.press("b");
  expect(await frame.evaluate("keys")).toBe(1);
  await held.release();
});

it("in a list of hundreds only the rows on screen are animated", async () => {
  put("aaa/one.md", "# One\n", 60);
  for (let i = 0; i < 400; i++) put(`item ${String(i).padStart(3, "0")}.md`, `# Item ${String(i).padStart(3, "0")}\n`, 8 * DAY + i * 1200);
  const page = await open();
  await browserExpect(page.locator("[data-shelf-item]")).toHaveCount(401);
  const held = await hold(page);
  await remove(page, "Item 002");
  await browserExpect(row(page, "Item 002")).toHaveCount(0);
  const moving = await page.evaluate(() => [...document.querySelectorAll("[data-glide]")].filter((el) => el.getAnimations().length).length);
  expect(moving).toBeGreaterThan(3);
  expect(moving).toBeLessThan(25);
  await held.release();
});

it("with reduced motion everything is where it ends at once, and no copy is made", async () => {
  notes("Alpha", "Bravo", "Charlie");
  put("Trip/hotel.md", "# Hotel\n", 9 * DAY);
  put("tool.html", "<title>Tool</title>hi", 9 * DAY);
  const page = await open({ viewport: { width: 1600, height: 900 }, reducedMotion: "reduce" });
  // Anything that ever goes in the layer, or any animation asked for on the Shelf, however short.
  await page.evaluate(() => {
    const w = window as typeof window & { seen$: string[] };
    w.seen$ = [];
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (...args) { if (this.closest("[data-glide-layer], #shelf")) { const timing = args[1], ms = typeof timing === "number" ? timing : Number(timing?.duration ?? 0); if (ms > 0) w.seen$.push(`${this.tagName} ${ms}`); } return animate.apply(this, args); };
    new MutationObserver((all) => { for (const m of all) if (m.addedNodes.length) w.seen$.push("copy"); }).observe(document.querySelector("[data-glide-layer]")!, { childList: true });
  });
  const bravo = await top(row(page, "Bravo"));
  await remove(page, "Bravo");
  await browserExpect(row(page, "Bravo")).toHaveCount(0);
  near(await top(row(page, "Charlie")), bravo);
  await page.locator("[data-toast]").getByRole("button", { name: "Undo" }).click();
  await browserExpect(row(page, "Bravo")).toHaveCount(1);
  near(await top(row(page, "Bravo")), bravo);
  await page.locator('[data-shelf-folder="Trip"]').click();
  await browserExpect(row(page, "Hotel")).toHaveCount(1);
  await page.locator("[data-shelf-back]").click();
  await page.getByRole("button", { name: "Open Alpha" }).click();
  await browserExpect(page.getByTestId("shelf-pane")).toHaveCSS("opacity", "1");
  await page.getByTestId("shelf-pane").getByRole("button", { name: "Close preview" }).click();
  await browserExpect(page.locator('section[aria-label="Alpha"]')).toHaveCount(0);
  expect(await page.evaluate(() => (window as typeof window & { seen$: string[] }).seen$)).toEqual([]);
  // Narrow: a page fills the Shelf and gives it back, at once too.
  await page.setViewportSize({ width: 390, height: 800 });
  await page.getByRole("button", { name: "Open Tool" }).click();
  await browserExpect(page.getByTestId("shelf-page")).toHaveCSS("opacity", "1");
  await page.getByTestId("shelf-page").getByRole("button", { name: "Back" }).click();
  await browserExpect(page.locator("#shelf")).toHaveCount(1);
  await browserExpect(row(page, "Alpha")).toHaveCount(1);
});

it("a row's button fades in under the pointer, and a card lifts, by a number: Safari would shift the text after a fading or moving layer", async () => {
  notes("Alpha", "Bravo");
  const page = await open();
  const listen = () => page.evaluate(() => {
    const ran: string[] = [];
    Object.assign(window, { ran });
    document.addEventListener("transitionrun", (e) => { if (e.target instanceof Element && e.target.closest("[data-shelf-item]")) ran.push(e.propertyName); });
  });
  await listen();
  const ran = () => page.evaluate(() => (window as unknown as { ran: string[] }).ran);
  const layered = async () => (await ran()).filter((name) => ["opacity", "translate", "scale", "rotate", "transform", "filter"].includes(name));
  const more = row(page, "Alpha").locator("[data-shelf-more]");
  await browserExpect(more).toHaveCSS("opacity", "0");
  await row(page, "Alpha").hover();
  await browserExpect(more).toHaveCSS("opacity", "1");
  expect(await ran()).toContain("--fade");
  expect(await layered()).toEqual([]);
  await page.evaluate(() => { localStorage.setItem("tomo.shelf.view", "grid"); });
  await page.reload();
  await browserExpect(row(page, "Alpha")).toHaveCSS("translate", "0px");
  await still(page);
  await listen();
  await row(page, "Alpha").hover();
  await browserExpect(row(page, "Alpha")).toHaveCSS("translate", "0px -1px");
  expect(await ran()).toContain("--lift");
  expect(await layered()).toEqual([]);
});
