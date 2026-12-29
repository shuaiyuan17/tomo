import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { chromium, expect as browserExpect, type Browser, type Page } from "@playwright/test";
import { mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, installAgentTestHooks, mockConfig } from "../helpers/agent-harness.js";
import { webPort } from "../helpers/e2e-web.js";
import { WebChannel } from "../../src/channels/web.js";
import { WebSupervisor } from "../../src/web/supervisor.js";
import { watchBus } from "../../src/watch/bus.js";
import { solidPng } from "../helpers/png.js";

/**
 * The Shelf's viewers, end to end: pictures page through their folder (keys,
 * the address following), zoom, and close by a drag down, like the system's
 * photo viewer; a note's preview closes by the same drag on its header.
 */
installAgentTestHooks();
let agent: Agent;
let browser: Browser;
let page: Page;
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
  page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.goto(`http://127.0.0.1:${(await webPort(supervisor))}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}`);
  await browserExpect(page.getByRole("textbox", { name: "Message Tomo" })).toBeAttached();
});
afterEach(async () => { await Promise.all(browser?.contexts().map((context) => context.close()) ?? []); await agent.stop(); rmSync(shelf, { recursive: true, force: true }); });

function put(name: string, body: string | Buffer, ageS = 0) {
  const path = join(shelf, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
  const at = Date.now() / 1000 - ageS;
  utimesSync(path, at, at);
}
const goShelf = async (hash = "#shelf") => { await page.evaluate((h) => { window.location.hash = h; }, hash); };
/** Three pictures in a folder, newest first: red, green, blue; and a note beside them that is not one. */
function putPictures() {
  put("Trip/red.png", solidPng(40, 30, [0xd0, 0x30, 0x30]), 60);
  put("Trip/green.png", solidPng(40, 30, [0x30, 0xd0, 0x30]), 120);
  put("Trip/blue.png", solidPng(40, 30, [0x30, 0x30, 0xd0]), 180);
  put("Trip/notes.md", "# Notes\n", 90);
}
/** The colour of the picture the viewer shows, read from its pixels. */
const shownColour = (lightbox: ReturnType<Page["locator"]>) => lightbox.locator("img[data-current]").evaluate(async (img: HTMLImageElement) => {
  await img.decode();
  const canvas = document.createElement("canvas");
  canvas.width = 1; canvas.height = 1;
  const context = canvas.getContext("2d")!;
  context.drawImage(img, 0, 0, 1, 1);
  const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
  return r! > 0x80 ? "red" : g! > 0x80 ? "green" : b! > 0x80 ? "blue" : "?";
});
/**
 * A mouse drag `dy` down (and `dx` across) from `at` (default: the middle of `box`), in steps.
 * `hold`: it comes to rest before it is let go (a slow drag, no flick), as a finger can.
 */
async function dragDown(box: { x: number; y: number; width: number; height: number }, dy: number, { dx = 0, hold = false, at }: { dx?: number; hold?: boolean; at?: { x: number; y: number } } = {}) {
  const { x, y } = at ?? { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await page.mouse.move(x, y);
  await page.mouse.down();
  for (let step = 1; step <= 8; step++) await page.mouse.move(x + (dx * step) / 8, y + (dy * step) / 8);
  // wait-ok: still for longer than the pointer's rest time (web/src/motion.ts REST_MS): the gesture, not a wait for the page.
  if (hold) await page.waitForTimeout(150);
  await page.mouse.up();
}

it("a picture pages through its folder's pictures by key (the address following), zooms on a double click, and a drag down closes it", async () => {
  putPictures();
  await goShelf("#shelf/Trip/");
  await page.getByRole("button", { name: "Open green.png" }).click();
  const lightbox = page.locator("[data-lightbox]");
  await browserExpect(lightbox).toHaveAttribute("data-state", "open");
  await browserExpect(lightbox.getByLabel("Image 2 of 3")).toBeAttached();
  await browserExpect.poll(() => shownColour(lightbox)).toBe("green");
  await page.keyboard.press("ArrowRight");
  await browserExpect(lightbox.getByLabel("Image 3 of 3")).toBeAttached();
  await browserExpect.poll(() => shownColour(lightbox)).toBe("blue");
  await browserExpect(page).toHaveURL(/#shelf\/Trip\/blue\.png$/);
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowLeft");
  await browserExpect(lightbox.getByLabel("Image 1 of 3")).toBeAttached();
  await browserExpect.poll(() => shownColour(lightbox)).toBe("red");
  await browserExpect(page).toHaveURL(/#shelf\/Trip\/red\.png$/);
  // Zoom: a double click in, the 0 key back; a drag while zoomed pans and leaves it open.
  await lightbox.locator("img[data-current]").dblclick();
  await browserExpect(lightbox).toHaveAttribute("data-zoomed", "true");
  await dragDown((await lightbox.boundingBox())!, 200);
  await browserExpect(lightbox).toHaveAttribute("data-state", "open");
  await page.keyboard.press("0");
  await browserExpect(lightbox).not.toHaveAttribute("data-zoomed");
  // A short drag springs back; a long one closes, back to the folder's list.
  await dragDown((await lightbox.boundingBox())!, 60, { hold: true });
  await browserExpect(lightbox).toHaveAttribute("data-state", "open");
  await dragDown((await lightbox.boundingBox())!, 220);
  await browserExpect(lightbox).toHaveCount(0);
  await browserExpect(page).toHaveURL(/#shelf\/Trip\/$/);
});

it("on a wide screen the pane's picture opens the viewer; paged to another, the pane shows that one when it closes", async () => {
  putPictures();
  await page.setViewportSize({ width: 1600, height: 900 });
  await goShelf("#shelf/Trip/red.png");
  const pane = page.getByTestId("shelf-pane");
  await browserExpect(pane.getByRole("heading")).toHaveText("red.png");
  await pane.getByRole("button", { name: "View red.png" }).click();
  const lightbox = page.locator("[data-lightbox]");
  await browserExpect(lightbox.getByLabel("Image 1 of 3")).toBeAttached();
  await page.keyboard.press("ArrowRight");
  await browserExpect.poll(() => shownColour(lightbox)).toBe("green");
  await page.keyboard.press("Escape");
  await browserExpect(lightbox).toHaveCount(0);
  await browserExpect(pane.getByRole("heading")).toHaveText("green.png");
  await browserExpect(page.locator('[data-shelf-item="green.png"] button[aria-current]')).toBeAttached();
  // Over the pane's full screen, Escape leaves the viewer alone; the next one leaves full screen.
  await pane.getByRole("button", { name: "Full screen" }).click();
  await pane.getByRole("button", { name: "View green.png" }).click();
  await browserExpect(lightbox).toHaveAttribute("data-state", "open");
  await browserExpect(lightbox.getByRole("button", { name: "Close image" })).toBeFocused();
  await page.keyboard.press("Escape");
  await browserExpect(lightbox).toHaveCount(0);
  await browserExpect(pane).toHaveAttribute("data-expanded", "true");
  await page.keyboard.press("Escape");
  await browserExpect(pane).not.toHaveAttribute("data-expanded");
});

it("a note's preview closes by a drag down on its header, and a short one springs back", async () => {
  put("weekly-notes.md", "# Week of December 7\n\nThe reading list.\n", 60);
  await goShelf();
  await page.getByRole("button", { name: "Open Week of December 7" }).click();
  const preview = page.locator("[data-file-preview]");
  await browserExpect(preview.locator("[data-preview-markdown]")).toContainText("The reading list.");
  const header = preview.locator("[data-preview-header]");
  const panel = preview.locator("[data-preview-panel]");
  // Let go short of closing, over the backdrop beside the panel: it springs back (the click it ends in is not the backdrop's).
  await browserExpect(preview).toHaveAttribute("data-state", "open");
  await browserExpect.poll(() => panel.evaluate((el) => el.getAnimations().length)).toBe(0);
  const box = (await header.boundingBox())!;
  await dragDown(box, 100, { dx: -20, hold: true, at: { x: box.x + 10, y: box.y + box.height / 2 } });
  expect(await page.evaluate(([x, y]) => document.elementFromPoint(x!, y!)?.hasAttribute("data-file-preview"), [box.x - 10, box.y + box.height / 2 + 100])).toBe(true);
  await browserExpect(preview).toHaveAttribute("data-state", "open");
  await browserExpect.poll(() => panel.evaluate((el) => `${getComputedStyle(el).translate} ${el.getAnimations().length}`)).toMatch(/^(none|0px) 0$/);
  await dragDown((await header.boundingBox())!, 220);
  await browserExpect(preview).toHaveCount(0);
  await browserExpect(page).toHaveURL(/#shelf$/);
});
