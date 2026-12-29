/**
 * A press in a real browser: while the mouse button is held, a small control
 * gives a little (a computed `scale` under 1) and comes back on release; a card
 * that opens something settles (no hover lift); a wide row never scales but its
 * tint deepens; a disabled control does nothing; under reduced motion nothing
 * scales (a control dims instead; the row tint stays). And the browser's own tap highlight is off.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { chromium, expect as browserExpect, type Browser, type BrowserContextOptions, type Locator, type Page } from "@playwright/test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, installAgentTestHooks, mockConfig } from "../helpers/agent-harness.js";
import { webPort } from "../helpers/e2e-web.js";
import { WebChannel } from "../../src/channels/web.js";
import { WebSupervisor } from "../../src/web/supervisor.js";
import { watchBus } from "../../src/watch/bus.js";

installAgentTestHooks();
let agent: Agent;
let browser: Browser;
let link: string;
let shelf: string;
beforeAll(async () => { browser = await chromium.launch(); });
afterAll(async () => { await browser?.close(); });
beforeEach(async () => {
  watchBus.reset();
  mockConfig.identities = [{ name: "owner", channels: { telegram: "test-owner" }, replyPolicy: "last-active" }];
  shelf = join(mockConfig.workspaceDir, "shelf");
  rmSync(shelf, { recursive: true, force: true });
  mkdirSync(shelf, { recursive: true });
  writeFileSync(join(shelf, "tool.html"), "<title>Pour-over calculator</title><p>hi</p>");
  agent = new Agent();
  const channel = new WebChannel(mockConfig.owner);
  const supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0 });
  channel.attach(supervisor); agent.addChannel(channel); agent.addChannel(new MockChannel("telegram"));
  await channel.start();
  link = `http://127.0.0.1:${(await webPort(supervisor))}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}`;
});
afterEach(async () => { await Promise.all(browser?.contexts().map((context) => context.close()) ?? []); await agent.stop(); rmSync(shelf, { recursive: true, force: true }); });

async function open(hash = "", options: BrowserContextOptions = {}): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 820 }, ...options });
  const page = await context.newPage();
  await page.goto(`${link}${hash}`);
  await page.locator('[data-connection="live"]').waitFor({ state: "attached" });
  return page;
}

/** The computed `scale` as a number (`none` is 1). */
const scaleOf = (el: Locator) => el.evaluate((node) => { const value = getComputedStyle(node).scale; return value === "none" ? 1 : Number(value.split(" ")[0]); });
const tintOf = (el: Locator) => el.evaluate((node) => getComputedStyle(node).backgroundImage);

/** Holds the mouse button down on `target` (its centre); returns a release that leaves the pointer elsewhere (no click lands). */
async function hold(page: Page, target: Locator, at?: { x: number; y: number }): Promise<() => Promise<void>> {
  const box = (await target.boundingBox())!;
  await page.mouse.move(at ? box.x + at.x : box.x + box.width / 2, at ? box.y + at.y : box.y + box.height / 2);
  await page.mouse.down();
  return async () => { await page.mouse.move(1, 1); await page.mouse.up(); };
}
/** Polls the scale of `el` until it is below 1 within a few frames, and returns it. */
async function pressedScale(el: Locator): Promise<number> {
  await browserExpect.poll(() => scaleOf(el), { timeout: 400, intervals: [16, 16, 32, 50, 100] }).toBeLessThan(1);
  return scaleOf(el);
}

it("a small control gives under a press (an icon-only one a little more) and comes back on release", async () => {
  const page = await open();
  // (a) A Button of the default size: the top bar's quick-jump.
  const jump = page.getByRole("button", { name: "Quick jump" });
  let release = await hold(page, jump);
  const control = await pressedScale(jump);
  expect(control).toBeGreaterThan(0.95);
  await release();
  await browserExpect.poll(() => scaleOf(jump)).toBe(1);
  // (b) A top-bar icon button gives a little more (3% of 32px would not show).
  const tasks = page.locator('button[aria-controls="tasks-rail"]');
  release = await hold(page, tasks);
  const icon = await pressedScale(tasks);
  expect(icon).toBeLessThan(control);
  expect(icon).toBeGreaterThan(0.9);
  await release();
  await browserExpect.poll(() => scaleOf(tasks)).toBe(1);
});

it("a Shelf row never scales under a press, its tint deepens; a grid card lifts on hover, settles under a press and comes back", async () => {
  const page = await open("#shelf");
  const row = page.locator("[data-shelf-item]").first();
  await browserExpect(row).toContainText("Pour-over calculator");
  let release = await hold(page, row, { x: 40, y: 20 });
  await browserExpect.poll(() => tintOf(row), { timeout: 400 }).toMatch(/gradient/);
  expect(await scaleOf(row)).toBe(1);
  await release();
  await page.evaluate(() => { localStorage.setItem("tomo.shelf.view", "grid"); });
  await page.reload();
  const card = page.locator("[data-shelf-item]").first();
  await browserExpect(card).toHaveAttribute("data-press", "card");
  // Hovered, it lifts a pixel; pressed, it settles back down and a hair smaller.
  await card.hover();
  await browserExpect.poll(() => card.evaluate((node) => getComputedStyle(node).translate)).toBe("0px -1px");
  release = await hold(page, card, { x: 40, y: 30 });
  const scale = await pressedScale(card);
  expect(scale).toBeGreaterThan(0.97);
  await browserExpect.poll(() => card.evaluate((node) => getComputedStyle(node).translate), { timeout: 400 }).toBe("0px");
  await release();
  await browserExpect.poll(() => scaleOf(card)).toBe(1);
  // Its own button, held, presses itself, not the card round it.
  const own = card.locator("button").nth(1);
  await card.hover();
  const releaseOwn = await hold(page, own);
  await pressedScale(own);
  expect(await scaleOf(card)).toBe(1);
  await releaseOwn();
});

it("a sidebar row never scales: its tint deepens instead; a disabled control does nothing", async () => {
  const page = await open();
  const row = page.locator("#sidebar nav").getByRole("button", { name: "Shelf", exact: true });
  await row.hover();
  expect(await tintOf(row)).toBe("none");
  const release = await hold(page, row);
  await browserExpect.poll(() => tintOf(row), { timeout: 400 }).toMatch(/gradient/);
  expect(await scaleOf(row)).toBe(1);
  await release();
  // The composer's send button is disabled while the draft is empty.
  const send = page.getByRole("button", { name: "Send" });
  await browserExpect(send).toBeDisabled();
  const releaseSend = await hold(page, send);
  await page.waitForTimeout(150); // wait-ok: how long the press is held before the scale is read
  expect(await scaleOf(send)).toBe(1);
  await releaseSend();
});

it("under reduced motion nothing scales (a control dims instead); the row tint stays", async () => {
  const page = await open("", { reducedMotion: "reduce" });
  const tasks = page.locator('button[aria-controls="tasks-rail"]');
  let release = await hold(page, tasks);
  await page.waitForTimeout(150); // wait-ok: how long the press is held before the scale is read
  expect(await scaleOf(tasks)).toBe(1);
  // It dims a little instead, at once (the browser's own tap box is off).
  expect(Number(await tasks.evaluate((node) => getComputedStyle(node).opacity))).toBeLessThan(1);
  await release();
  const row = page.locator("#sidebar nav").getByRole("button", { name: "Shelf", exact: true });
  release = await hold(page, row);
  await browserExpect.poll(() => tintOf(row), { timeout: 400 }).toMatch(/gradient/);
  await release();
});

it("everything that scales on a press eases it (its transition lists scale), on the chat and the Shelf", async () => {
  for (const hash of ["", "#shelf"]) {
    const page = await open(hash);
    if (hash) await browserExpect(page.locator("[data-shelf-item]")).toHaveCount(1);
    else {
      // The quick-jump palette with a query: its clear button shows.
      await page.getByRole("button", { name: "Quick jump" }).click();
      await page.getByRole("combobox").fill("sh");
      await browserExpect(page.getByRole("button", { name: "Close quick jump" })).toBeVisible();
    }
    const missing = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('[data-press="control"], [data-press="icon"], [data-press="card"]')]
      .filter((el) => {
        // The duration that applies to `scale` (the lists pair up, the shorter one repeating); none at all is 0s.
        const style = getComputedStyle(el);
        const props = style.transitionProperty.split(", "), durations = style.transitionDuration.split(", ");
        const at = props.findIndex((prop) => prop === "scale" || prop === "all");
        return at < 0 || parseFloat(durations[at % durations.length]!) <= 0;
      })
      .map((el) => el.outerHTML.slice(0, 120)));
    expect(missing).toEqual([]);
    expect(await page.locator('[data-press="control"], [data-press="icon"], [data-press="card"]').count()).toBeGreaterThan(3);
    await page.context().close();
  }
});

it("the browser's tap highlight is off, and the text cursor and native controls take the palette", async () => {
  const page = await open();
  const styles = await page.evaluate(() => {
    const button = document.querySelector('button[aria-controls="tasks-rail"]')!;
    const field = document.querySelector("form.composer textarea")!;
    const primary = getComputedStyle(document.documentElement).getPropertyValue("--primary").trim();
    const probe = document.createElement("span"); probe.style.color = primary; document.body.append(probe);
    const rgb = getComputedStyle(probe).color; probe.remove();
    return {
      tap: getComputedStyle(button).getPropertyValue("-webkit-tap-highlight-color"),
      caret: getComputedStyle(field).caretColor, accent: getComputedStyle(document.documentElement).accentColor, rgb,
    };
  });
  expect(styles.tap).toBe("rgba(0, 0, 0, 0)");
  expect(styles.caret).toBe(styles.rgb);
  expect(styles.accent).toBe(styles.rgb);
});
