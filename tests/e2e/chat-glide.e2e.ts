/**
 * How the chat moves when a message is sent, a reply comes or a suggestion
 * comes and goes (web/src/chat-glide.ts): laid out at once with the end in
 * view, while what was on screen starts from where it was and glides.
 *
 * Nothing here depends on how fast frames come: every Web Animation the page
 * starts is held at its first moment, and the tests move its clock by hand.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { chromium, expect as browserExpect, type Browser, type BrowserContextOptions, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, SessionStore, installAgentTestHooks, mockConfig, mockSdk } from "../helpers/agent-harness.js";
import { WebChannel } from "../../src/channels/web.js";
import { WebSupervisor } from "../../src/web/supervisor.js";
import { watchBus } from "../../src/watch/bus.js";
import { uploadsDir } from "../../src/web/uploads.js";
import { solidPng } from "../helpers/png.js";
import { settledBox } from "../helpers/e2e-box.js";

installAgentTestHooks();
let agent: Agent;
let browser: Browser;
let store: SessionStore;
let url: string;
let token: string;
beforeAll(async () => { browser = await chromium.launch(); });
afterAll(async () => { await browser?.close(); });
beforeEach(async () => {
  watchBus.reset();
  mockConfig.identities = [{ name: "owner", channels: { telegram: "test-owner" }, replyPolicy: "last-active" }];
  store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
  agent = new Agent();
  const channel = new WebChannel(mockConfig.owner, undefined, { uploads: { dir: uploadsDir(mockConfig.tomoHome), workspaceDir: mockConfig.workspaceDir, fileDir: mockConfig.workspaceDir } });
  const supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0, fileUploadsEnabled: true });
  channel.attach(supervisor); agent.addChannel(channel); agent.addChannel(new MockChannel("telegram"));
  await channel.start();
  url = `http://127.0.0.1:${supervisor.status().port}`;
  token = readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim();
});
afterEach(async () => { await Promise.all(browser?.contexts().map((context) => context.close()) ?? []); await agent.stop(); });

const LAST = "The last thing said before.";
function seed(count: number): void {
  const t = Date.now() - 3_600_000;
  for (let i = 0; i < count; i++) store.append("dm:owner", { role: i % 2 ? "assistant" : "user", channel: "web", timestamp: t + i * 60_000, content: i === count - 1 ? LAST : `Line ${i}\n\nwith a second paragraph` });
}
async function open(options: BrowserContextOptions = {}): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, ...options });
  await page.addInitScript(() => {
    const w = window as unknown as { held$: Animation[]; sizes$: number[] };
    w.held$ = []; w.sizes$ = [];
    // A bubble waits at most 400 ms for its send to be answered (HOLD_MS): on a slow machine the answer
    // may take longer, and what happens then is not what these tests are about.
    const later = window.setTimeout.bind(window);
    window.setTimeout = ((fn: () => void, ms?: number) => later(fn, ms === 400 ? 20_000 : ms)) as typeof window.setTimeout;
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (this: Element, ...args: Parameters<typeof animate>) {
      const animation = animate.apply(this, args);
      // The list's own (its rows, and the composer's frame), not Motion's on other elements.
      if (this.matches("[data-slot=chat-row-box], [data-slot=composer-frame]")) { animation.pause(); w.held$.push(animation); }
      return animation;
    };
  });
  await page.goto(`${url}/?t=${token}`);
  await browserExpect(page.getByText("Connected", { exact: true })).toBeVisible();
  await browserExpect(page.getByText(LAST)).toBeVisible();
  await settledBox(page.getByText(LAST));
  // Past the opening, when what comes is part of it.
  await page.waitForTimeout(800);
  return page;
}
const input = (page: Page) => page.getByRole("textbox", { name: "Message Tomo" });
const history = (page: Page) => page.getByLabel("Conversation history");
const topOf = (page: Page, text: string) => page.getByText(text, { exact: true }).last().evaluate((el) => el.getBoundingClientRect().top);
const toEnd = (page: Page) => history(page).evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
/** How many of the list's glides run. */
const gliding = (page: Page) => page.evaluate(() => (window as unknown as { held$: Animation[] }).held$.filter((a) => a.playState === "paused").length);
/** Moves every held glide to `ms`; to its end when left out. */
const clock = (page: Page, ms?: number) => page.evaluate((ms) => {
  for (const a of (window as unknown as { held$: Animation[] }).held$) if (a.playState === "paused") { if (ms === undefined) a.finish(); else a.currentTime = ms; }
}, ms);
/** The next message's answer, given by hand. */
function hold(): (text: string) => void {
  let answer: ((text: string) => void) | undefined;
  mockSdk.responseFn = () => new Promise<string>((done) => { answer = done; });
  return (text) => answer!(text);
}
const say = (text: string) => mockSdk.queryControllers.at(-1)!.pushEvent({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text }] } });
const MULTI = "One\nTwo\nThree\nFour\nFive";

it("a sent message: the draft leaves as its bubble comes, the list is at its end at once, and what was on screen starts from where it was", async () => {
  seed(30);
  const page = await open();
  hold();
  await input(page).fill(MULTI);
  await browserExpect.poll(() => toEnd(page)).toBeLessThan(2);
  await clock(page);
  const before = await topOf(page, LAST);
  // Every state the page is ever in: the bubble and the draft are never both there, nor both gone.
  await page.evaluate(() => {
    const w = window as unknown as { states$: Set<string> }; w.states$ = new Set();
    const field = document.querySelector<HTMLTextAreaElement>("#message")!;
    const look = () => { w.states$.add(`${field.value ? "draft" : "-"}/${document.querySelector("[data-message-id^='sent:']") ? "bubble" : "-"}`); requestAnimationFrame(look); };
    requestAnimationFrame(look);
  });
  await input(page).press("Enter");
  await browserExpect(page.locator("article.message.user").filter({ hasText: "Five" })).toBeAttached();
  await browserExpect(input(page)).toHaveValue("");
  await browserExpect.poll(() => gliding(page)).toBeGreaterThan(1);
  expect(await toEnd(page)).toBeLessThan(2);
  expect(Math.abs(await topOf(page, LAST) - before)).toBeLessThan(1.5);
  // The bar has its one-line height already; the frame drawn behind it is as tall as the draft was.
  const bar = await page.locator("form.composer").evaluate((el) => el.getBoundingClientRect().height);
  expect(await page.locator("[data-slot=composer-frame]").evaluate((el) => el.getBoundingClientRect().height)).toBeGreaterThan(bar + 60);
  // On its way, then there.
  await clock(page, 100);
  const onTheWay = await topOf(page, LAST);
  await clock(page);
  const after = await topOf(page, LAST);
  expect(onTheWay).toBeLessThan(before - 1);
  expect(onTheWay).toBeGreaterThan(after + 1);
  expect(await page.evaluate(() => [...(window as unknown as { states$: Set<string> }).states$].sort())).toEqual(["-/bubble", "draft/-"]);
});

it("what comes while the list still moves carries on from where it is", async () => {
  seed(30);
  const page = await open();
  hold();
  await input(page).fill("Go on");
  await input(page).press("Enter");
  await browserExpect.poll(() => gliding(page)).toBeGreaterThan(1);
  await clock(page, 60);
  const caught = await topOf(page, LAST);
  say("Here is a reply.");
  await browserExpect(page.getByText("Here is a reply.")).toBeAttached();
  await browserExpect.poll(() => toEnd(page)).toBeLessThan(2);
  expect(Math.abs(await topOf(page, LAST) - caught)).toBeLessThan(1.5);
  await clock(page);
  expect(await topOf(page, LAST)).toBeLessThan(caught - 20);
});

it("a suggestion takes its room at once and the list glides for it; picked, it gives the room back the same way, and is no longer offered while it fades", async () => {
  seed(30);
  const page = await open();
  mockSdk.responseFn = () => "Done.";
  await input(page).fill("Hello"); await input(page).press("Enter");
  await browserExpect(page.locator(".feedback .sr-only")).toHaveText(/Completed/);
  await browserExpect(page.locator(".feedback")).toHaveText("", { timeout: 5_000 });
  await clock(page);
  const height = () => history(page).evaluate((el) => el.clientHeight);
  const tall = await height(), before = await topOf(page, LAST);
  // Every height the list is ever given.
  await history(page).evaluate((el) => { const w = window as unknown as { sizes$: number[] }; w.sizes$ = []; new ResizeObserver(() => { if (w.sizes$.at(-1) !== el.clientHeight) w.sizes$.push(el.clientHeight); }).observe(el); });
  await browserExpect.poll(() => page.evaluate(() => (window as unknown as { sizes$: number[] }).sizes$)).toEqual([tall]);
  mockSdk.queryControllers.at(-1)!.pushEvent({ type: "prompt_suggestion", suggestion: "Try it again" });
  const chip = page.getByRole("button", { name: "Try it again" });
  await browserExpect(chip).toBeVisible();
  await browserExpect.poll(() => gliding(page)).toBeGreaterThan(1);
  const short = await height();
  expect(short).toBeLessThan(tall - 20);
  expect(Math.abs(await topOf(page, LAST) - before)).toBeLessThan(1.5);
  await clock(page);
  expect(await topOf(page, LAST)).toBeCloseTo(before - (tall - short), 0);
  expect(await toEnd(page)).toBeLessThan(2);
  const low = await topOf(page, LAST);
  // From the moment it is picked until it is gone, whatever is left of it is not offered.
  await page.evaluate(() => new Promise<void>((done) => {
    const w = window as unknown as { offered$: boolean }; w.offered$ = false;
    const left = () => document.querySelector("[data-slot=suggestion] button");
    (left() as HTMLButtonElement).click();
    const look = () => { const el = left(); if (!el) { done(); return; } if (!el.closest("[inert][aria-hidden=true]")) w.offered$ = true; requestAnimationFrame(look); };
    requestAnimationFrame(look);
  }));
  expect(await page.evaluate(() => (window as unknown as { offered$: boolean }).offered$)).toBe(false);
  await browserExpect(input(page)).toHaveValue("Try it again");
  await browserExpect.poll(height).toBe(tall);
  await browserExpect.poll(() => gliding(page)).toBeGreaterThan(1);
  expect(Math.abs(await topOf(page, LAST) - low)).toBeLessThan(1.5);
  await clock(page);
  expect(await topOf(page, LAST)).toBeCloseTo(before, 0);
  expect(await page.evaluate(() => (window as unknown as { sizes$: number[] }).sizes$)).toEqual([tall, short, tall]);
});

it("rows the reader scrolls to while the list moves move with it: no gap opens between them", async () => {
  seed(40);
  const page = await open();
  hold();
  await input(page).fill("Go on"); await input(page).press("Enter");
  await browserExpect.poll(() => gliding(page)).toBeGreaterThan(1);
  await clock(page, 60);
  await history(page).hover();
  await page.mouse.wheel(0, -900);
  await browserExpect.poll(() => toEnd(page)).toBeGreaterThan(800);
  await page.waitForTimeout(200);
  const offsets = await history(page).evaluate((el) => [...el.querySelectorAll("[data-message-id]")]
    .filter((row) => { const r = row.getBoundingClientRect(), v = el.getBoundingClientRect(); return r.bottom > v.top && r.top < v.bottom; })
    .map((row) => Math.round(row.firstElementChild!.getBoundingClientRect().top - row.getBoundingClientRect().top)));
  expect(offsets.length).toBeGreaterThan(2);
  expect(offsets[0]).toBeGreaterThan(5);
  expect(Math.max(...offsets) - Math.min(...offsets), offsets.join(",")).toBeLessThanOrEqual(1);
});

it("back from another tab, the next message glides as ever; what came meanwhile is simply there", async () => {
  seed(30);
  const page = await open();
  const shown = (hidden: boolean) => page.evaluate((hidden) => { Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden }); document.dispatchEvent(new Event("visibilitychange")); }, hidden);
  await shown(true);
  await shown(false);
  hold();
  const before = await topOf(page, LAST);
  await input(page).fill("Still there?"); await input(page).press("Enter");
  await browserExpect.poll(() => gliding(page)).toBeGreaterThan(1);
  expect(Math.abs(await topOf(page, LAST) - before)).toBeLessThan(1.5);
});

it("a reader up in the history is not moved by what comes, nor by a suggestion", async () => {
  seed(40);
  const page = await open();
  await history(page).hover();
  await page.mouse.wheel(0, -700);
  await browserExpect.poll(() => toEnd(page)).toBeGreaterThan(400);
  await page.waitForTimeout(300);
  const top = await history(page).evaluate((el) => el.scrollTop), was = await topOf(page, LAST);
  store.append("dm:owner", { role: "assistant", channel: "telegram", content: "Something new.", timestamp: Date.now() });
  watchBus.publish({ type: "transcript", ts: Date.now(), sessionKey: "dm:owner", role: "assistant", channel: "telegram", text: "x" });
  await browserExpect(page.getByText("Something new.")).toBeAttached();
  watchBus.publish({ type: "sdk", ts: Date.now(), sessionKey: "dm:owner", signal: { kind: "suggestion", text: "Show me" } } as Parameters<typeof watchBus.publish>[0]);
  await browserExpect(page.getByRole("button", { name: "Show me" })).toBeVisible();
  await page.waitForTimeout(300);
  expect(await history(page).evaluate((el) => el.scrollTop)).toBe(top);
  expect(await topOf(page, LAST)).toBeCloseTo(was, 0);
  expect(await gliding(page)).toBe(0);
});

it("a sent picture has its size from the first moment: its message never changes height, from the local copy to the filed one", async () => {
  seed(30);
  const page = await open({ viewport: { width: 390, height: 760 } });
  // The filed copy comes late: until then the local one shows, at the same size.
  let filed!: () => void; const late = new Promise<void>((done) => { filed = done; });
  await page.route("**/media?path=*", async (route) => { await late; await route.continue(); });
  await page.evaluate(() => {
    const w = window as unknown as { heights$: Set<number> }; w.heights$ = new Set();
    const look = () => { const row = document.querySelector("[data-message-id^='sent:']"); if (row) w.heights$.add(Math.round(row.getBoundingClientRect().height)); requestAnimationFrame(look); };
    requestAnimationFrame(look);
  });
  await page.locator("input[type=file]").setInputFiles([{ name: "map.png", mimeType: "image/png", buffer: solidPng(320, 220, [0x6a, 0xb0, 0x7a]) }]);
  await browserExpect(page.getByRole("listitem", { name: "map.png, attached" })).toBeVisible();
  await browserExpect.poll(() => page.locator("li img").evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(320);
  hold();
  await input(page).fill("The map"); await input(page).press("Enter");
  const thumb = page.locator("article.message.user").filter({ hasText: "The map" }).getByRole("button", { name: /image/i });
  await browserExpect(thumb).toBeVisible();
  await browserExpect(thumb).not.toHaveAttribute("data-loaded");
  expect(await thumb.locator("img").first().evaluate((el: HTMLImageElement) => [el.src.slice(0, 5), el.complete && el.naturalWidth])).toEqual(["blob:", 320]);
  filed();
  await browserExpect(thumb).toHaveAttribute("data-loaded", "true");
  await page.waitForTimeout(100);
  expect(await page.evaluate(() => [...(window as unknown as { heights$: Set<number> }).heights$])).toHaveLength(1);
});

it("text selected in the conversation stays selected as messages come and the list moves", async () => {
  seed(30);
  const page = await open();
  await page.getByText(LAST).selectText();
  store.append("dm:owner", { role: "assistant", channel: "telegram", content: "Something new.", timestamp: Date.now() });
  watchBus.publish({ type: "transcript", ts: Date.now(), sessionKey: "dm:owner", role: "assistant", channel: "telegram", text: "x" });
  await browserExpect.poll(() => gliding(page)).toBeGreaterThan(1);
  await clock(page);
  await browserExpect(page.getByText("Something new.")).toBeVisible();
  expect(await page.evaluate(() => getSelection()!.toString())).toBe(LAST);
});

it("with reduced motion everything is simply in place: no glide for a message, a reply or a suggestion", async () => {
  seed(30);
  const page = await open({ reducedMotion: "reduce" });
  const answer = hold();
  await input(page).fill(MULTI); await input(page).press("Enter");
  await browserExpect(page.locator("article.message.user").filter({ hasText: "Five" })).toBeVisible();
  await page.waitForTimeout(200);
  answer("Done.");
  await browserExpect(page.getByText("Done.", { exact: true })).toBeVisible();
  mockSdk.queryControllers.at(-1)!.pushEvent({ type: "prompt_suggestion", suggestion: "Try it again" });
  await browserExpect(page.getByRole("button", { name: "Try it again" })).toBeVisible();
  await browserExpect.poll(() => toEnd(page)).toBeLessThan(2);
  expect(await page.evaluate(() => (window as unknown as { held$: Animation[] }).held$.length)).toBe(0);
});
