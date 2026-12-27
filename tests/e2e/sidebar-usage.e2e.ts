import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { chromium, expect as browserExpect, type Browser, type Locator, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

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

/** The sidebar's ring (context) and foot (plan usage): what stays put, what they open and where it lands. */
installAgentTestHooks();
let agent: Agent;
let supervisor: WebSupervisor;
let browser: Browser;
beforeAll(async () => { browser = await chromium.launch(); });
afterAll(async () => { await browser?.close(); });
beforeEach(async () => {
  watchBus.reset();
  mockConfig.identities = [{ name: "owner", channels: { telegram: "test-owner" }, replyPolicy: "last-active" }];
  agent = new Agent();
  const channel = new WebChannel(mockConfig.owner);
  supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0 });
  channel.attach(supervisor); agent.addChannel(channel); agent.addChannel(new MockChannel("telegram"));
  await channel.start();
});
afterEach(async () => { await Promise.all(browser?.contexts().map((context) => context.close()) ?? []); await agent.stop(); });

const HOUR = 3_600_000;

async function open(width: number, height: number, { spaces = 3, percent = 78 } = {}): Promise<Page> {
  const phone = width < 600;
  const page = await browser.newPage({ viewport: { width, height }, ...(phone ? { hasTouch: true, isMobile: true } : {}) });
  await page.route((at) => at.pathname === "/api/v1/bootstrap", async (route) => {
    const response = await route.fetch({ headers: { ...await route.request().allHeaders(), "sec-fetch-site": "same-origin" } });
    const body = await response.json() as { sessions?: { stats: object }[] };
    const stats = { contextUsed: percent * 10_000, contextMax: 1_000_000, contextEstimated: false };
    if (body.sessions) body.sessions = [...body.sessions.map((s) => ({ ...s, stats })),
      ...Array.from({ length: spaces }, (_, i) => ({ id: `space:s${i}`, title: `Space ${i + 1}`, kind: "space", writable: true, lastActiveAt: null, stats }))];
    await route.fulfill({ response, body: JSON.stringify(body) });
  });
  await page.route("**/api/v1/usage*", (route) => {
    const now = Date.now();
    const window = { label: "", group: "weekly", active: true, elevated: false, resetsAt: now + 69 * HOUR };
    return route.fulfill({ json: { state: "ok", plan: "max", fetchedAt: now, updatedAt: now, nextRefreshAt: now, expiresAt: now + HOUR, serverNow: now,
      windows: [{ ...window, id: "week", scoped: false, percent: 82 }, { ...window, id: "model", kind: "weekly_scoped", model: "Opus", scoped: true, percent: 41 }] } });
  });
  await page.goto(`http://127.0.0.1:${(await webPort(supervisor))}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}`);
  await browserExpect(page.getByRole("textbox", { name: "Message Tomo" })).toBeEnabled();
  if (phone) { await page.getByRole("button", { name: /^Menu/ }).click(); await browserExpect(page.locator("#sidebar")).toHaveAttribute("data-state", "open"); }
  await browserExpect(week(page)).toBeVisible();
  return page;
}
const dial = (page: Page) => page.getByRole("button", { name: /^Context window/ });
const week = (page: Page) => page.getByRole("button", { name: "This week" });
const scroller = (page: Page) => page.getByTestId("sidebar-scroll");

/** All of it on screen, and nothing over or cutting any corner of it. */
async function whole(target: Locator) {
  await settledBox(target);
  await expect.poll(() => target.evaluate((el) => {
    const { left, top, right, bottom } = el.getBoundingClientRect(), inset = 8;
    const seen = [[left + inset, top + inset], [right - inset, top + inset], [left + inset, bottom - inset], [right - inset, bottom - inset]].map(([x, y]) => el.contains(document.elementFromPoint(x!, y!)));
    return { inside: left >= 0 && top >= 0 && right <= innerWidth && bottom <= innerHeight, seen };
  })).toEqual({ inside: true, seen: [true, true, true, true] });
}

it("with more spaces than fit, only the middle scrolls: the places, the week and the theme stay on screen", async () => {
  const page = await open(1280, 640, { spaces: 20 });
  const places = page.locator("#sidebar nav"), theme = page.getByRole("radio", { name: "Dark theme" });
  const fixed = async () => [(await settledBox(places)).y, (await settledBox(week(page))).y, (await settledBox(theme)).y];
  const before = await fixed();
  expect(before[2]!).toBeLessThan(640);
  const last = page.getByRole("button", { name: "Space 20", exact: true });
  await last.scrollIntoViewIfNeeded();
  await browserExpect(last).toBeInViewport();
  expect(await scroller(page).evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  expect(await page.locator("#sidebar").evaluate((el) => el.scrollTop)).toBe(0);
  expect(await fixed()).toEqual(before);
});

it("in a window under 520px high the whole sidebar scrolls as one", async () => {
  const page = await open(1280, 480, { spaces: 20 });
  expect(await scroller(page).evaluate((el) => el.scrollHeight > el.clientHeight && getComputedStyle(el).overflowY !== "visible")).toBe(false);
  await page.getByRole("radio", { name: "Dark theme" }).scrollIntoViewIfNeeded();
  expect(await page.locator("#sidebar").evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
});

it.each([[1280, 800], [610, 800], [1280, 540], [1280, 480], [390, 844], [320, 568]])("at %ix%i both open whole: on screen, cut by nothing", async (width, height) => {
  const page = await open(width, height, { spaces: 20 });
  await dial(page).click();
  const context = page.getByRole("dialog", { name: "Context window" });
  await browserExpect(context).toContainText("780K / 1M");
  await whole(context);
  await page.keyboard.press("Escape");
  await browserExpect(context).toHaveCount(0);
  await week(page).click();
  const plan = page.getByRole("dialog", { name: "Plan usage" });
  await browserExpect(plan).toContainText("At this pace it runs out in about 22h, before the reset.");
  await browserExpect(plan).toContainText("Opus");
  await whole(plan);
});

for (const width of [1280, 390]) {
  it(`opens and closes from the keyboard, focus back on what opened it (${width}px)`, async () => {
    const page = await open(width, 844);
    for (const [trigger, name, inside] of [[dial(page), "Context window", "Compact context"], [week(page), "Plan usage", "Refresh plan usage"]] as const) {
      const popover = page.getByRole("dialog", { name, exact: true });
      await trigger.focus();
      await page.keyboard.press("Enter");
      await browserExpect(page.getByRole("button", { name: inside })).toBeFocused();
      await page.keyboard.press("Tab");
      await browserExpect(page.getByRole("button", { name: inside })).toBeFocused();
      await page.keyboard.press("Escape");
      await browserExpect(popover).toHaveCount(0);
      await browserExpect(trigger).toBeFocused();
      // The phone's drawer under it is still open.
      await browserExpect(page.locator("#sidebar")).toBeInViewport();
      if (width < 600) await browserExpect(page.locator("#sidebar")).toHaveAttribute("data-state", "open");
    }
  });
}

it("under a finger the ring takes 44px, and is drawn no bigger", async () => {
  const page = await open(390, 844, { percent: 34 });
  await settledBox(page.locator("#sidebar"));
  const seen = await dial(page).evaluate((el) => {
    const { left, top, right, bottom, width, height } = el.getBoundingClientRect();
    const hits = [[left + 1, top + 1], [right - 1, top + 1], [left + 1, bottom - 1], [right - 1, bottom - 1]].map(([x, y]) => el.contains(document.elementFromPoint(x!, y!)));
    return { width, height, hits, ring: el.querySelector("svg")!.getBoundingClientRect().width };
  });
  expect(seen).toEqual({ width: 44, height: 44, hits: [true, true, true, true], ring: 14 });
});
