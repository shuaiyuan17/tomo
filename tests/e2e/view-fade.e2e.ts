/**
 * Arriving content, frame by frame in a real browser: a view switched to fades in (opacity only, the
 * view it replaces gone at once), a Study page switched to fades in, and content that kept its skeleton
 * on screen fades in when it comes (a quick load is simply there). Never on the page's first render
 * (the entrance in intro.ts owns it), never on moving around inside a view, never under reduced motion.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { chromium, expect as browserExpect, type Browser, type BrowserContextOptions, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, SessionStore, installAgentTestHooks, mockConfig } from "../helpers/agent-harness.js";
import { webPort } from "../helpers/e2e-web.js";
import { WebChannel } from "../../src/channels/web.js";
import { WebSupervisor } from "../../src/web/supervisor.js";
import { watchBus } from "../../src/watch/bus.js";
import { holdNext, type Held } from "../helpers/motion-frames.js";
import { MOTION_MS } from "../../web/src/motion.js";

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
  const t = Date.now() - 600_000;
  for (let i = 0; i < 30; i++) {
    store.append("dm:owner", { role: "user", channel: "telegram", timestamp: t + i * 10_000, content: `Question ${i}: ${"a few words more ".repeat(6)}` });
    store.append("dm:owner", { role: "assistant", channel: "telegram", timestamp: t + i * 10_000 + 1_000, content: `Answer ${i}. ${"Some longer reply text. ".repeat(8)}` });
  }
  agent = new Agent();
  const channel = new WebChannel(mockConfig.owner, undefined, {});
  const supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0, cronDbPath: mockConfig.dbPath });
  channel.attach(supervisor); agent.addChannel(channel); agent.addChannel(new MockChannel("telegram"));
  await channel.start();
  url = `http://127.0.0.1:${(await webPort(supervisor))}`;
  token = readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim();
});
afterEach(async () => { await Promise.all(browser?.contexts().map((context) => context.close()) ?? []); await agent.stop(); });

/**
 * A page, with every `view-fade` / `motion-fade` animation it ever starts counted (by its `animationstart`, from its
 * first script on: it comes however few frames the machine draws of a 160 ms fade): `window.fades$` maps
 * "<name>:<target>" to how many times one started.
 */
async function open(hash = "", options: BrowserContextOptions = {}, setup?: (page: Page) => Promise<unknown>): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, ...options });
  await page.addInitScript(() => {
    const fades: Record<string, number> = {}, study: Record<string, number> = {};
    (window as typeof window & { fades$: typeof fades; studyFades$: typeof study }).fades$ = fades;
    (window as typeof window & { studyFades$: typeof study }).studyFades$ = study;
    document.addEventListener("animationstart", (event) => {
      const name = event.animationName;
      if (name !== "view-fade" && name !== "motion-fade") return;
      const target = event.target as HTMLElement;
      // A placeholder's own held-back fade (`motion-wait`) is not content arriving.
      if (target.classList.contains("motion-wait")) return;
      const key = `${name}:${target.id || (target.parentElement?.getAttribute("role") === "tabpanel" ? "page" : target.className) || "?"}`;
      fades[key] = (fades[key] ?? 0) + 1;
      if (target.closest("#study")) study[key] = (study[key] ?? 0) + 1;
    }, true);
  });
  await setup?.(page);
  await page.goto(`${url}/?t=${token}${hash ? `#${hash}` : ""}`);
  await browserExpect(page.getByText("Connected", { exact: true })).toBeAttached();
  // The cold-start entrance is over.
  await browserExpect.poll(() => page.evaluate(() => document.documentElement.hasAttribute("data-intro"))).toBe(false);
  return page;
}
const fades = (page: Page) => page.evaluate(() => ({ ...(window as typeof window & { fades$: Record<string, number> }).fades$ }));
const viewFadesRunning = (page: Page) => page.evaluate(() => document.getAnimations().filter((a) => (a as CSSAnimation).animationName === "view-fade").length);

const VIEWS = ["conversation", "study", "shelf", "home"] as const;
/** One frame: each view's opacity while it is on screen (null when it is not), and the chat's scroll position. */
interface Frame { views: Partial<Record<(typeof VIEWS)[number], number>>; scroll: number | null; arrive: string | null }
/** Every frame from just before `act` until `done` holds for one, then a few more. */
async function watchViews(page: Page, act: () => Promise<void>, done: (frame: Frame) => boolean): Promise<Frame[]> {
  await page.evaluate((ids) => {
    const state = { out: [] as unknown[], stop: false };
    (window as typeof window & { views$: typeof state }).views$ = state;
    const tick = () => {
      const views: Record<string, number> = {};
      for (const id of ids) {
        const el = document.getElementById(id);
        if (el && !el.hidden && el.getClientRects().length) views[id] = Number(getComputedStyle(el).opacity);
      }
      const scroller = document.querySelector<HTMLElement>('#conversation [data-slot="message-scroller"] [data-slot="message-scroller-viewport"], #conversation [data-slot="message-scroller"]');
      state.out.push({ views, scroll: views.conversation === undefined || !scroller ? null : Math.round(scroller.scrollTop), arrive: document.querySelector("[data-arrive]")?.getAttribute("data-arrive") ?? null });
      if (!state.stop) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }, [...VIEWS]);
  await act();
  const last = () => page.evaluate(() => (window as typeof window & { views$: { out: Frame[] } }).views$.out.at(-1)!);
  await browserExpect.poll(async () => done(await last()), { timeout: 10_000 }).toBe(true);
  await page.waitForTimeout(150);
  return page.evaluate(() => { const s = (window as typeof window & { views$: { out: Frame[]; stop: boolean } }).views$; s.stop = true; return s.out; });
}
const fmt = (frames: Frame[]) => frames.map((f) => Object.entries(f.views).map(([id, o]) => `${id}:${o.toFixed(2)}`).join("+") || "-").join(" ");
const onScreen = (frame: Frame) => Object.keys(frame.views);
/** Settled on `view`: alone on screen, fully opaque, its fade over and its mark gone. */
const settledOn = (view: (typeof VIEWS)[number]) => (frame: Frame) => onScreen(frame).join() === view && frame.views[view] === 1 && frame.arrive === null;

/** Its opacity (run in the page). */
const opacityOf = "(el) => Number(getComputedStyle(el).opacity)";
/**
 * The next `view-fade` on `selector`, held a quarter of the way through (`--ease-soft` is 95% there at half): a busy
 * machine draws no frame of a 160 ms fade, and this one is read all the same.
 */
const nextFade = (page: Page, selector: string, keep = false) => holdNext<number>(page, selector, opacityOf, { at: [0.25], name: "view-fade", keep });
/** A view-fade of the declared length, part way through. */
function expectPartway(fade: Held<number> | null, why: string): void {
  expect(fade, `no fade: ${why}`).not.toBeNull();
  expect(fade!.duration, why).toBe(MOTION_MS.view);
  expect(fade!.readings[0], why).toBeGreaterThan(0.02);
  expect(fade!.readings[0], why).toBeLessThan(0.98);
}
/** The arriving view fades in (`fade`: its own, held part way), never alongside the one it replaces, and ends at 1. */
function expectFadeIn(frames: Frame[], from: (typeof VIEWS)[number], to: (typeof VIEWS)[number], fade: Held<number> | null): void {
  expect(frames.every((f) => onScreen(f).length <= 1), `two views at once: ${fmt(frames)}`).toBe(true);
  const first = frames.findIndex((f) => f.views[to] !== undefined);
  expect(first, fmt(frames)).toBeGreaterThan(0);
  // The old view is gone from the frame the new one shows (or before).
  expect(frames.slice(first).every((f) => f.views[from] === undefined), fmt(frames)).toBe(true);
  const opacity = frames.slice(first).map((f) => f.views[to]!);
  expect(opacity[0], fmt(frames)).toBeLessThan(0.6);
  expectPartway(fade, fmt(frames));
  for (let i = 1; i < opacity.length; i++) expect(opacity[i]!, fmt(frames)).toBeGreaterThanOrEqual(opacity[i - 1]! - 0.001);
  expect(opacity.at(-1)).toBe(1);
}
const nav = (page: Page, name: string) => page.locator("#sidebar nav").getByRole("button", { name, exact: true }).click();

it("a view switched to fades in (opacity only), the one it replaces gone at once, its fade over at the end; the chat comes back at its end without moving", async () => {
  const page = await open();
  await browserExpect(page.getByLabel("Conversation history")).toContainText("Answer 29");
  for (const [name, from, to] of [["The Study", "conversation", "study"], ["Shelf", "study", "shelf"], ["Home", "shelf", "home"], ["Conversation", "home", "conversation"]] as const) {
    const fade = await nextFade(page, `#${to}`);
    const frames = await watchViews(page, () => nav(page, name), settledOn(to));
    expectFadeIn(frames, from, to, await fade.caught());
    expect(await viewFadesRunning(page)).toBe(0);
    // Opacity only: no transform on the view, ever (it would hold fixed layers inside to its box).
    expect(await page.locator(`#${to}`).evaluate((el) => getComputedStyle(el).transform)).toBe("none");
    if (to === "conversation") {
      // Back at the conversation: it is at its end on the first frame it shows, and does not move during the fade.
      const scrolls = frames.map((f) => f.scroll).filter((s): s is number => s !== null);
      expect(new Set(scrolls).size, scrolls.join(",")).toBe(1);
    }
  }
  expect(await fades(page)).toMatchObject({ "view-fade:study": 1, "view-fade:shelf": 1, "view-fade:home": 1, "view-fade:conversation": 1 });
});

it("a second switch mid-fade simply fades the next view in, and ends clean", async () => {
  const page = await open();
  // The Study's fade stays held part way until the Shelf is picked: mid-fade, however slow the machine.
  const study = await nextFade(page, "#study", true), shelf = await nextFade(page, "#shelf");
  const frames = await watchViews(page, async () => {
    await nav(page, "The Study");
    expect(await study.caught(), "the Study's fade").not.toBeNull();
    await nav(page, "Shelf");
    await study.release();
  }, settledOn("shelf"));
  expect(frames.every((f) => onScreen(f).length <= 1), fmt(frames)).toBe(true);
  // The Shelf, switched to mid-fade, fades in from its own start.
  expectPartway(await shelf.caught(), fmt(frames));
  expect(frames.at(-1)!.views).toEqual({ shelf: 1 });
  expect(await viewFadesRunning(page)).toBe(0);
  expect(await page.locator("[data-arrive]").count()).toBe(0);
  expect(await page.locator("#study").count()).toBe(0);
});

it("the page's first render plays no view fade, whichever view it opens on; moving around inside a view fades nothing", async () => {
  const page = await open();
  for (const hash of ["study/todos", "shelf", "home", ""]) {
    // A cold start on each view (a reload, as the owner would).
    await page.goto(`${url}/#${hash}`);
    await page.reload();
    await browserExpect(page.getByText("Connected", { exact: true })).toBeAttached();
    await browserExpect.poll(() => page.evaluate(() => document.documentElement.hasAttribute("data-intro"))).toBe(false);
    await page.waitForTimeout(200); // wait-ok: a window in which no fade may start
    expect(Object.keys(await fades(page)).filter((key) => key.startsWith("view-fade")), hash).toEqual([]);
    expect(await page.locator("[data-arrive]").count()).toBe(0);
  }
  await browserExpect(page.getByLabel("Conversation history")).toContainText("Answer 29");
  // What came in as the page opened has come (the history's own fade, if its skeleton showed on a slow machine).
  await browserExpect(page.locator(".motion-fade")).toHaveCount(0);
  const opened = await fades(page);
  // The Tasks rail opens and closes; the window narrows to a phone and back; the Study refreshes; the Shelf's layout changes with the width.
  await page.getByRole("button", { name: /tasks/i }).first().click();
  await page.waitForTimeout(300);
  await page.getByRole("button", { name: /tasks/i }).first().click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(200);
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.waitForTimeout(200);
  expect(await fades(page), JSON.stringify(await fades(page))).toEqual(opened);
  await nav(page, "Shelf");
  await browserExpect(page.locator("#shelf")).toBeVisible();
  await browserExpect.poll(() => page.locator("[data-arrive]").count()).toBe(0);
  const before = await fades(page);
  await page.setViewportSize({ width: 700, height: 860 });
  await page.waitForTimeout(200);
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.waitForTimeout(400);
  expect(await fades(page)).toEqual(before);
});

it("a Study page switched to fades in; the page the Study opens on does not fade a second time", async () => {
  const page = await open();
  await nav(page, "The Study");
  await browserExpect(page.getByRole("tabpanel")).toBeVisible();
  await browserExpect.poll(() => page.locator("[data-arrive]").count()).toBe(0);
  // The view faded in; its first page did not (no fade on the page inside a fading view).
  expect(Object.keys(await fades(page)).filter((key) => key.startsWith("view-fade"))).toEqual(["view-fade:study"]);
  const page$ = '[role="tabpanel"] > div';
  const fade = await nextFade(page, page$);
  await page.getByRole("tab", { name: "Cost", exact: true }).click();
  expectPartway(await fade.caught(), "the Cost page");
  await browserExpect(page.locator(page$)).toHaveCSS("opacity", "1");
  expect(await fades(page)).toMatchObject({ "view-fade:page": 1 });
  // Over, and its mark gone: nothing left to replay.
  await browserExpect(page.locator(".view-fade")).toHaveCount(0);
  // The whole view did not fade again.
  expect((await fades(page))["view-fade:study"]).toBe(1);
});

it("content that kept its skeleton on screen fades in when it comes; content that came at once is simply there", async () => {
  let delay = 900;
  const page = await open("", {}, async (p) => {
    // The page's clock is Playwright's (running), so it can be held below.
    await p.clock.install();
    await p.route((at) => at.pathname === "/api/v1/todos", async (route) => {
      await new Promise((done) => setTimeout(done, delay));
      await route.continue();
    });
  });
  const content = page.locator('[role="tabpanel"] > div > div').first();
  await nav(page, "The Study");
  await browserExpect(page.locator('[role="tabpanel"] [role="status"]')).toBeVisible();
  // The todos came after their skeleton had shown: they fade in, once. (The Study's own: how long the conversation
  // took to load as the page opened, and so whether its skeleton showed, is the machine's.)
  const contentFades = async () => Object.entries(await page.evaluate(() => ({ ...(window as typeof window & { studyFades$: Record<string, number> }).studyFades$ }))).filter(([key]) => key.startsWith("motion-fade")).map(([key, n]) => `${key.replace(/ motion-fade$/, "")}=${n}`);
  await browserExpect.poll(contentFades, { timeout: 5_000 }).toEqual(["motion-fade:space-y-[22px]=1"]);
  expect(await fades(page)).toMatchObject({ "view-fade:study": 1 });
  // The class goes once the fade is over: nothing to replay.
  await browserExpect(content).not.toHaveClass(/motion-fade/);
  // A refresh in the background (no skeleton) fades nothing.
  const before = await fades(page);
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.waitForTimeout(delay + 400); // wait-ok: a window in which the refresh may start no fade
  expect(await fades(page)).toEqual(before);

  // At once: no fade on the content. "At once" is before the skeleton's wait (300 ms of the page's clock) runs out, so
  // the page's clock stands still while the Study loads: however slow the machine, the answer comes first.
  delay = 0;
  await nav(page, "Conversation");
  await page.clock.pauseAt(await page.evaluate(() => Date.now()) + 1_000);
  await nav(page, "The Study");
  await browserExpect(page.locator('[role="tabpanel"] > div > .space-y-\\[22px\\]:not(.motion-wait)')).toBeVisible();
  await page.clock.resume();
  await page.waitForTimeout(400);
  expect(await contentFades()).toEqual(["motion-fade:space-y-[22px]=1"]);
});

it("with reduced motion a view and a Study page are simply there, at full opacity from their first frame", async () => {
  const page = await open("", { reducedMotion: "reduce" });
  const frames = await watchViews(page, () => nav(page, "The Study"), settledOn("study"));
  expect(frames.filter((f) => f.views.study !== undefined).every((f) => f.views.study === 1), fmt(frames)).toBe(true);
  await page.getByRole("tab", { name: "Cost", exact: true }).click();
  await browserExpect(page.locator('[role="tabpanel"] > div')).toHaveCSS("opacity", "1");
  expect(await page.evaluate(() => document.getAnimations().filter((a) => ["view-fade", "motion-fade"].includes((a as CSSAnimation).animationName)).length)).toBe(0);
  expect(await fades(page)).toEqual({});
});
