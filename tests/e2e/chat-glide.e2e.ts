/**
 * How the chat moves when a message is sent, a reply comes or a suggestion
 * comes and goes (web/src/chat-glide.ts): laid out at once with the end in
 * view, while what was on screen starts from where it was and glides.
 *
 * Nothing here depends on how fast frames come: every Web Animation the page
 * starts is held at its first moment, and the tests move its clock by hand.
 *
 * CHAT_MOTION_BROWSER=webkit runs them in the engine Safari uses (`npx playwright install webkit`).
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { chromium, webkit, expect as browserExpect, type Browser, type BrowserContextOptions, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, SessionStore, installAgentTestHooks, mockConfig, mockSdk } from "../helpers/agent-harness.js";
import { webPort } from "../helpers/e2e-web.js";
import { WebChannel } from "../../src/channels/web.js";
import { WebSupervisor } from "../../src/web/supervisor.js";
import { watchBus } from "../../src/watch/bus.js";
import { uploadsDir } from "../../src/web/uploads.js";
import { solidPng } from "../helpers/png.js";
import { settledBox, settledScroll } from "../helpers/e2e-box.js";

installAgentTestHooks();
let agent: Agent;
let browser: Browser;
let store: SessionStore;
let url: string;
let token: string;
beforeAll(async () => { browser = await (process.env.CHAT_MOTION_BROWSER === "webkit" ? webkit : chromium).launch(); });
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
  url = `http://127.0.0.1:${(await webPort(supervisor))}`;
  token = readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim();
});
afterEach(async () => { await Promise.all(browser?.contexts().map((context) => context.close()) ?? []); await agent.stop(); });

const LAST = "The last thing said before.";
function seed(count: number): void {
  const t = Date.now() - 3_600_000;
  for (let i = 0; i < count; i++) store.append("dm:owner", { role: i % 2 ? "assistant" : "user", channel: "web", timestamp: t + i * 60_000, content: i === count - 1 ? LAST : `Line ${i}\n\nwith a second paragraph` });
}
async function open(options: BrowserContextOptions = {}, opening = false, prepare?: (page: Page) => Promise<unknown>): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, ...options });
  // First, so what the script below wraps is what `prepare` put in place (a held clock's timers).
  await prepare?.(page);
  await page.addInitScript(() => {
    const w = window as typeof window & { held$: Animation[]; sizes$: number[] };
    w.held$ = []; w.sizes$ = [];
    // Every message that fades in, and every one whose fade is cut short.
    const fades = window as typeof window & { came$: Element[]; cut$: string[] }; fades.came$ = []; fades.cut$ = [];
    const message = (event: AnimationEvent) => event.animationName === "motion-enter" && (event.target as Element).matches("[data-slot=message-entrance], article.message") ? event.target as Element : null;
    document.addEventListener("animationstart", (event) => { const el = message(event); if (el) fades.came$.push(el); }, true);
    document.addEventListener("animationcancel", (event) => { const el = message(event); if (el) fades.cut$.push(el.textContent ?? ""); }, true);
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
  // Past the opening, when the rows still take their size.
  if (!opening) await page.waitForTimeout(800); // wait-ok: the opening is a time the page sets (OPENING_MS, 600 ms), not an event
  return page;
}
const input = (page: Page) => page.getByRole("textbox", { name: "Message Tomo" });
const history = (page: Page) => page.getByLabel("Conversation history");
const topOf = (page: Page, text: string) => page.getByText(text, { exact: true }).last().evaluate((el) => el.getBoundingClientRect().top);
const toEnd = (page: Page) => history(page).evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
/** How many of the list's glides run. */
const gliding = (page: Page) => page.evaluate(() => (window as typeof window & { held$: Animation[] }).held$.filter((a) => a.playState === "paused").length);
/** Moves every held glide to `ms`; to its end when left out. */
const clock = (page: Page, ms?: number) => page.evaluate((ms) => {
  for (const a of (window as typeof window & { held$: Animation[] }).held$) if (a.playState === "paused") { if (ms === undefined) a.finish(); else a.currentTime = ms; }
}, ms);
/** The next message's answer, given by hand. */
function hold(): (text: string) => void {
  let answer: ((text: string) => void) | undefined;
  mockSdk.responseFn = () => new Promise<string>((done) => { answer = done; });
  return (text) => answer!(text);
}
const say = (text: string) => mockSdk.queryControllers.at(-1)!.pushEvent({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text }] } });
/** A message of another channel, recorded in the conversation. */
function inbound(content: string, role: "user" | "assistant" = "user"): void {
  store.append("dm:owner", { role, channel: "telegram", content, timestamp: Date.now() });
  watchBus.publish({ type: "transcript", ts: Date.now(), sessionKey: "dm:owner", role, channel: "telegram", text: "x" });
}
/** How often a message with `text` in it faded in. */
const fadedIn = (page: Page, text: string) => page.evaluate((text) => (window as typeof window & { came$: Element[] }).came$.filter((el) => el.textContent?.includes(text)).length, text);
/** The message's entrance class has gone (useAppeared holds it for APPEARED_HOLD_MS): put back in the page, it does not rise again. */
const entranceOver = (page: Page, text: string) =>
  browserExpect(page.locator("[data-slot=message-entrance]").filter({ hasText: text })).not.toHaveClass(/motion-enter/);
/** What the browser tells the page when its tab is left, and come back to. */
const background = (page: Page, hidden: boolean) => page.evaluate((hidden) => { Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden }); document.dispatchEvent(new Event("visibilitychange")); }, hidden);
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
    const w = window as typeof window & { states$: Set<string> }; w.states$ = new Set();
    const field = document.querySelector<HTMLTextAreaElement>("#message")!;
    const look = () => { w.states$.add(`${field.value ? "draft" : "-"}/${document.querySelector("[data-message-id^='sent:']") ? "bubble" : "-"}`); requestAnimationFrame(look); };
    // The first look is at once: an engine may draw no frame between this and the key press.
    look();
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
  expect(await page.evaluate(() => [...(window as typeof window & { states$: Set<string> }).states$].sort())).toEqual(["-/bubble", "draft/-"]);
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

/** Where the conversation is: the last thing said, the scroll position, the view's height and the composer. */
const places = (page: Page) => page.evaluate((last) => {
  const view = document.querySelector("[data-slot=message-scroller-viewport]")!, said = [...view.querySelectorAll("p")].filter((el) => el.textContent === last).at(-1)!;
  return [said.getBoundingClientRect().top, view.scrollTop, view.clientHeight, document.querySelector("form.composer")!.getBoundingClientRect().top];
}, LAST);
for (const [where, width] of [["", 1280], [", on a phone", 390]] as const) it(`a suggestion comes and goes in place: nothing in the conversation moves for it, and it covers no message${where}`, async () => {
  seed(30);
  const page = await open({ viewport: { width, height: 800 } });
  mockSdk.responseFn = () => "Done.";
  await input(page).fill("Hello"); await input(page).press("Enter");
  await browserExpect(page.getByText("Done.", { exact: true })).toBeVisible();
  await browserExpect(page.locator(".feedback")).toHaveText("", { timeout: 5_000 });
  await clock(page);
  const before = await places(page);
  // Every place the conversation has in any frame from here on, and every glide.
  await page.evaluate(() => {
    const w = window as typeof window & { held$: Animation[]; tops$: Set<string> }, view = document.querySelector("[data-slot=message-scroller-viewport]")!;
    w.held$ = []; w.tops$ = new Set();
    const look = () => { w.tops$.add(`${view.scrollTop} ${view.clientHeight} ${view.querySelector("[data-message-id]:nth-last-child(2) [data-slot=chat-row-box]")!.getBoundingClientRect().top}`); requestAnimationFrame(look); };
    look();
  });
  const long = "Try it again, with every file this time and a summary of what changed at the end of it, in one table. ".repeat(2).trim();
  mockSdk.queryControllers.at(-1)!.pushEvent({ type: "prompt_suggestion", suggestion: long });
  const chip = page.getByRole("button", { name: "Try it again" });
  await browserExpect(chip).toBeVisible();
  await browserExpect.poll(() => chip.evaluate((el) => getComputedStyle(el.parentElement!).opacity)).toBe("1");
  expect(await places(page)).toEqual(before);
  // One line, inside the column, between the last message and the composer.
  const box = (await chip.boundingBox())!, done = (await page.getByText("Done.", { exact: true }).boundingBox())!, form = (await page.locator("form.composer").boundingBox())!;
  expect(box.height).toBeLessThan(40);
  expect(box.width).toBeLessThanOrEqual(form.width + 0.5);
  expect(box.y).toBeGreaterThanOrEqual(done.y + done.height);
  expect(box.y + box.height).toBeLessThanOrEqual(form.y);
  // Another takes its place, and that one is picked: from then until it is gone, what is left of it is not offered.
  mockSdk.queryControllers.at(-1)!.pushEvent({ type: "prompt_suggestion", suggestion: "And the rest" });
  await browserExpect(page.getByRole("button", { name: "And the rest" })).toBeVisible();
  await page.evaluate(() => new Promise<void>((done) => {
    const w = window as typeof window & { offered$: boolean }; w.offered$ = false;
    const left = () => document.querySelector("[data-slot=suggestion] button");
    (left() as HTMLButtonElement).click();
    const look = () => { const el = left(); if (!el) { done(); return; } if (!el.closest("[inert][aria-hidden=true]")) w.offered$ = true; requestAnimationFrame(look); };
    requestAnimationFrame(look);
  }));
  expect(await page.evaluate(() => (window as typeof window & { offered$: boolean }).offered$)).toBe(false);
  await browserExpect(input(page)).toHaveValue("And the rest");
  expect(await places(page)).toEqual(before);
  // Nor did anything move in between.
  expect(await page.evaluate(() => (window as typeof window & { tops$: Set<string> }).tops$.size)).toBe(1);
  expect(await page.evaluate(() => (window as typeof window & { held$: Animation[] }).held$.length)).toBe(0);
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
  await settledScroll(history(page));
  const offsets = await history(page).evaluate((el) => [...el.querySelectorAll("[data-message-id]")]
    .filter((row) => { const r = row.getBoundingClientRect(), v = el.getBoundingClientRect(); return r.bottom > v.top && r.top < v.bottom; })
    .map((row) => Math.round(row.firstElementChild!.getBoundingClientRect().top - row.getBoundingClientRect().top)));
  expect(offsets.length).toBeGreaterThan(2);
  expect(offsets[0]).toBeGreaterThan(5);
  expect(Math.max(...offsets) - Math.min(...offsets), offsets.join(",")).toBeLessThanOrEqual(1);
});

it("back from another tab, what came meanwhile is simply there, however late it came; the next message glides and fades in as ever", async () => {
  seed(30);
  const page = await open();
  await background(page, true);
  inbound("While you were away.");
  await browserExpect(page.getByText("While you were away.")).toBeAttached();
  await background(page, false);
  hold();
  const before = await topOf(page, LAST);
  await input(page).fill("Still there?"); await input(page).press("Enter");
  await browserExpect.poll(() => gliding(page)).toBeGreaterThan(1);
  expect(Math.abs(await topOf(page, LAST) - before)).toBeLessThan(1.5);
  await browserExpect.poll(() => fadedIn(page, "Still there?")).toBe(1);
  expect(await fadedIn(page, "While you were away.")).toBe(0);
});

it("what was put on screen while the page was hidden is simply there, even when the page shows again before what follows that render has run", async () => {
  seed(30);
  const page = await open();
  await background(page, true);
  // Shown again at once after the message is put in the page: a slow engine can take a return between a render and its effects.
  await page.evaluate(() => new MutationObserver((_, watch) => {
    if (!document.body.textContent?.includes("While you were away.")) return;
    watch.disconnect();
    Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
    document.dispatchEvent(new Event("visibilitychange"));
  }).observe(document.body, { childList: true, subtree: true, characterData: true }));
  inbound("While you were away.");
  await browserExpect(page.getByText("While you were away.")).toBeAttached();
  hold();
  await input(page).fill("Still there?"); await input(page).press("Enter");
  await browserExpect.poll(() => fadedIn(page, "Still there?")).toBe(1);
  expect(await fadedIn(page, "While you were away.")).toBe(0);
});

/**
 * The page's side of the event stream as a phone has it. `freeze$`: the page is suspended (iOS freezes a page in the
 * background): every stream it has open tells it nothing more, ever (the connection does not survive), and what the
 * server sent meanwhile is kept in `withheld$`. `sleep$`: the wall clock moves on as it does while the page sleeps.
 * `down$` / `up$`: the stream and the bootstrap cannot be reached, the open streams fail, until `up$`.
 */
const suspendable = (page: Page) => page.addInitScript(() => {
  const w = window as typeof window & { freeze$: () => void; sleep$: (ms: number) => void; down$: () => void; up$: () => void; withheld$: string[] };
  w.withheld$ = [];
  const now = Date.now, skew = { ms: 0 };
  Date.now = () => now() + skew.ms;
  w.sleep$ = (ms) => { skew.ms += ms; };
  let down = false;
  const open = new Set<{ dead: boolean; fail: (error: Error) => void }>();
  const real = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const path = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const events = path.includes("/api/v1/events");
    if (down && (events || path.includes("/api/v1/bootstrap"))) throw new TypeError("Failed to fetch");
    const response = await real(input, init);
    if (!events || !response.body) return response;
    const line = { dead: false, fail: (_error: Error) => {} };
    open.add(line);
    const text = new TextDecoder();
    const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      start(controller) { line.fail = (error) => { try { controller.error(error); } catch { /* already closed */ } }; },
      transform(chunk, out) { if (line.dead) w.withheld$.push(text.decode(chunk)); else out.enqueue(chunk); },
      flush() { open.delete(line); },
    }));
    return new Response(body, { status: response.status, headers: response.headers });
  };
  w.freeze$ = () => { for (const line of open) line.dead = true; };
  w.down$ = () => { down = true; for (const line of open) line.fail(new TypeError("network")); open.clear(); };
  w.up$ = () => { down = false; };
});
const visibility = (page: Page, hidden: boolean) => page.evaluate((hidden) => {
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => hidden ? "hidden" : "visible" });
  document.dispatchEvent(new Event("visibilitychange"));
}, hidden);
/** The page goes to the background and is suspended there. */
const suspend = async (page: Page) => { await visibility(page, true); await page.evaluate(() => (window as typeof window & { freeze$: () => void }).freeze$()); };
/** How many frames the server sent while the page was suspended that say `what`. */
const withheld = (page: Page, what: string) => page.evaluate((what) => (window as typeof window & { withheld$: string[] }).withheld$.filter((frame) => frame.includes(what)).length, what);
/** Something recorded while the page sleeps: the server sent word of it, and the page heard none. */
async function whileAsleep(page: Page, text: string) {
  inbound(text);
  await browserExpect.poll(() => withheld(page, "invalidate")).toBeGreaterThan(0);
}
/** What came while the page was not looked at is in it, came in without an entrance, and the next message that comes enters as ever. */
async function thereAtFirstSight(page: Page, text: string, next: string) {
  await browserExpect(page.getByText(text, { exact: true })).toBeAttached();
  await browserExpect(page.getByText("Connected", { exact: true })).toBeVisible();
  inbound(next);
  await browserExpect.poll(() => fadedIn(page, next)).toBe(1);
  await browserExpect.poll(() => gliding(page)).toBeGreaterThan(1);
  expect(await fadedIn(page, text)).toBe(0);
}

it("back from a suspension (the page shows again before what came meanwhile is read): that is simply there; the next message comes in as ever", async () => {
  seed(30);
  const page = await open({}, false, suspendable);
  await suspend(page);
  await whileAsleep(page, "While the page slept.");
  await page.evaluate(() => (window as typeof window & { sleep$: (ms: number) => void }).sleep$(6_000));
  await visibility(page, false);
  await thereAtFirstSight(page, "While the page slept.", "After the return.");
});

it("restored from the back/forward cache: what came meanwhile is simply there; the next message comes in as ever", async () => {
  seed(30);
  const page = await open({}, false, suspendable);
  await suspend(page);
  await whileAsleep(page, "While the page was cached.");
  // Shown again at once by the clock (no reconnect for a brief switch), then the restore says it was frozen.
  await visibility(page, false);
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
  await thereAtFirstSight(page, "While the page was cached.", "After the restore.");
});

it("the stream down while the page is looked at: what came meanwhile was not seen coming and is simply there once it is back; the next message comes in as ever", async () => {
  seed(30);
  const page = await open({}, false, suspendable);
  await page.evaluate(() => (window as typeof window & { down$: () => void }).down$());
  await browserExpect(page.locator("header [role=status]")).toHaveAttribute("data-connection", "reconnecting");
  inbound("During the outage.");
  await page.evaluate(() => (window as typeof window & { up$: () => void }).up$());
  await thereAtFirstSight(page, "During the outage.", "After the outage.");
});

it("a long task between a reply's first block and the frame that paints it delays its entrance, and does not cut it short", async () => {
  seed(30);
  const page = await open();
  hold();
  await input(page).fill("Sent from here"); await input(page).press("Enter");
  await browserExpect.poll(() => fadedIn(page, "Sent from here")).toBe(1);
  // The page busy right after the block is put in it (a long render, a slow phone): its entrance starts only at the next frame.
  // The long task is the next one queued, behind the effects of the render that put the block in.
  await page.evaluate(() => new MutationObserver((_, watch) => {
    if (![...document.querySelectorAll("article.message")].some((el) => el.textContent?.includes("The first block."))) return;
    watch.disconnect();
    const next = new MessageChannel();
    next.port1.onmessage = () => { next.port1.close(); const until = performance.now() + 300; while (performance.now() < until) { /* busy */ } };
    next.port2.postMessage(0);
  }).observe(document.body, { childList: true, subtree: true, characterData: true }));
  say("The first block.");
  await browserExpect.poll(() => fadedIn(page, "The first block.")).toBe(1);
  await browserExpect(page.locator("article.message").filter({ hasText: "The first block." })).not.toHaveClass(/motion-enter/);
  // A cancelled animation's event comes with a later frame.
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  expect(await page.evaluate(() => (window as typeof window & { cut$: string[] }).cut$)).toEqual([]);
});

it("every message that comes while the page is looked at comes in the same way, once: sent, streamed block by block, recorded at once, from another channel, between others, after a failed read", async () => {
  seed(30);
  const page = await open();
  const answer = hold();
  /** It fades in, once, and the list glides for it. */
  const comes = async (text: string) => {
    await browserExpect.poll(() => fadedIn(page, text), { message: text }).toBe(1);
    await browserExpect.poll(() => gliding(page), { message: text }).toBeGreaterThan(1);
    await clock(page);
  };
  await input(page).fill("Sent from here"); await input(page).press("Enter");
  await comes("Sent from here");
  say("The first block."); await comes("The first block.");
  say("The second block."); await comes("The second block.");
  // The last words, and the whole turn written down right behind them.
  answer("The last block.");
  await comes("The last block.");
  await browserExpect(page.locator("[data-slot=message-entrance]").filter({ hasText: "The last block." })).toBeAttached();
  expect(await fadedIn(page, "The last block.")).toBe(1);
  await browserExpect(page.locator(".feedback .sr-only")).toHaveText(/Completed/);

  inbound("From the phone."); await comes("From the phone.");

  // A message of one's own the history does not have yet stays last: what is recorded meanwhile goes in before it.
  await page.route("**/sessions/*/messages*", async (route) => {
    const response = await route.fetch({ headers: { ...await route.request().allHeaders(), "sec-fetch-site": "same-origin" } }), body = await response.json() as { messages: Array<{ content: string }> };
    await route.fulfill({ response, json: { ...body, messages: body.messages.filter((m) => !m.content.includes("Not recorded yet")) } });
  });
  hold();
  await input(page).fill("Not recorded yet"); await input(page).press("Enter");
  await comes("Not recorded yet");
  const mine = await topOf(page, "Not recorded yet"), above = await topOf(page, "From the phone.");
  inbound("From the phone, meanwhile.");
  await browserExpect.poll(() => gliding(page)).toBeGreaterThan(1);
  // Only what is above it makes room.
  expect(Math.abs(await topOf(page, "From the phone.") - above)).toBeLessThan(1.5);
  expect(Math.abs(await topOf(page, "Not recorded yet") - mine)).toBeLessThan(1.5);
  await comes("From the phone, meanwhile.");
  expect(Math.abs(await topOf(page, "Not recorded yet") - mine)).toBeLessThan(1.5);
  expect(await page.locator("[data-message-id]").last().textContent()).toContain("Not recorded yet");
  // Its entrance over before the next read moves it under "Not recorded yet": a move while it rises
  // replays the rise (the pinned test below), which is not what this test is about.
  await entranceOver(page, "From the phone, meanwhile.");
  // Waits for the filtering handler still running, or its answer would land after it was taken away.
  await page.unrouteAll({ behavior: "wait" });

  // A read that fails once.
  await page.route("**/sessions/*/messages*", (route) => route.abort(), { times: 1 });
  inbound("The read of this failed.");
  await browserExpect(page.getByRole("button", { name: "Try again" })).toBeVisible();
  inbound("And then it worked."); await comes("And then it worked.");
  expect(await fadedIn(page, "The read of this failed.")).toBe(1);

  expect(await page.evaluate(() => (window as typeof window & { cut$: string[] }).cut$)).toEqual([]);
  expect(await fadedIn(page, LAST)).toBe(0);
});

// A known product bug, pinned as it is (docs/flaky-tests.md): React moves a row's element when the
// order changes, a moved element starts its CSS entrance again from nothing (it blinks out and rises
// again), and the entrance hold ending then cuts that short. Fixed, the count below is 1: make it so.
it("pinned bug: a message moved while it rises (the history catching up with one's own message above it) rises a second time", async () => {
  seed(30);
  const page = await open({}, false, (page) => page.clock.install());
  await page.route("**/sessions/*/messages*", async (route) => {
    const response = await route.fetch({ headers: { ...await route.request().allHeaders(), "sec-fetch-site": "same-origin" } }), body = await response.json() as { messages: Array<{ content: string }> };
    await route.fulfill({ response, json: { ...body, messages: body.messages.filter((m) => !m.content.includes("Not recorded yet")) } });
  });
  hold();
  await input(page).fill("Not recorded yet"); await input(page).press("Enter");
  await browserExpect.poll(() => fadedIn(page, "Not recorded yet")).toBe(1);
  // From here the page's clock stands still and moves 4 ms at a time while the reads are on their way,
  // so the second read lands well inside the entrance hold (APPEARED_HOLD_MS) however slow the machine.
  await page.clock.pauseAt(await page.evaluate(() => Date.now()) + 1_000);
  // `steps` of 4 ms at most: the second read's 60 are under the hold's 400.
  const until = async (text: string, steps: number) => {
    for (let i = 0; i < steps && await fadedIn(page, text) === 0; i++) {
      await page.clock.runFor(4);
      await page.waitForTimeout(50); // wait-ok: a poll's interval while a read is on its way; the held clock bounds the loop, not this
    }
  };
  inbound("From the phone, meanwhile.");
  await until("From the phone, meanwhile.", 200);
  expect(await fadedIn(page, "From the phone, meanwhile.")).toBe(1);
  // Waits for the filtering handler still running, or its answer would land after it was taken away.
  await page.unrouteAll({ behavior: "wait" });
  inbound("And the history caught up.");
  await until("And the history caught up.", 60);
  expect(await fadedIn(page, "And the history caught up.")).toBe(1);
  // Recorded now, one's own message has moved above it.
  const order = await page.locator("[data-message-id]").evaluateAll((rows) => rows.slice(-3).map((row) => row.textContent ?? ""));
  expect(order.map((text) => ["Not recorded yet", "From the phone, meanwhile.", "And the history caught up."].findIndex((said) => text.includes(said)))).toEqual([0, 1, 2]);
  expect(await fadedIn(page, "From the phone, meanwhile.")).toBe(2);
});

it("a message recorded above one still on its way, mid-glide: each row goes on from where it is, and none of them hops", async () => {
  seed(30);
  const page = await open();
  await page.route("**/sessions/*/messages*", async (route) => {
    const response = await route.fetch({ headers: { ...await route.request().allHeaders(), "sec-fetch-site": "same-origin" } }), body = await response.json() as { messages: Array<{ content: string }> };
    await route.fulfill({ response, json: { ...body, messages: body.messages.filter((m) => !m.content.includes("Not recorded yet")) } });
  });
  hold();
  await input(page).fill("Not recorded yet"); await input(page).press("Enter");
  await browserExpect.poll(() => gliding(page)).toBeGreaterThan(1);
  await clock(page, 60);
  const places = async () => [await topOf(page, LAST), await topOf(page, "Not recorded yet")] as const;
  const expectSame = (now: readonly [number, number], was: readonly [number, number]) => {
    expect(Math.abs(now[0] - was[0]), `${was} → ${now}`).toBeLessThan(1.5);
    expect(Math.abs(now[1] - was[1]), `${was} → ${now}`).toBeLessThan(1.5);
  };
  let was = await places();
  inbound("From the phone, meanwhile.");
  await browserExpect(page.getByText("From the phone, meanwhile.")).toBeAttached();
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  expectSame(await places(), was);
  // Further on, the composer grows under both: again from where each is.
  await clock(page, 60);
  was = await places();
  const height = await history(page).evaluate((el) => el.clientHeight);
  await input(page).fill("One\nTwo\nThree");
  await browserExpect.poll(() => history(page).evaluate((el) => el.clientHeight)).toBeLessThan(height - 20);
  // (A size read between two frames is there before the page has answered it.)
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  expectSame(await places(), was);
  await clock(page);
  expect(await toEnd(page)).toBeLessThan(2);
});

it("a message that comes just as the conversation has opened glides as any other", async () => {
  seed(30);
  const page = await open({}, true);
  inbound("Early.");
  await browserExpect(page.getByText("Early.", { exact: true })).toBeAttached();
  await browserExpect.poll(() => gliding(page)).toBeGreaterThan(1);
  // (The browser says that a fade began a frame after the glide did.)
  await browserExpect.poll(() => fadedIn(page, "Early.")).toBe(1);
});

it("a reader up in the history is not moved by what comes, nor by a suggestion", async () => {
  seed(40);
  const page = await open();
  await history(page).hover();
  await page.mouse.wheel(0, -700);
  await browserExpect.poll(() => toEnd(page)).toBeGreaterThan(400);
  await settledScroll(history(page));
  const top = await history(page).evaluate((el) => el.scrollTop), was = await topOf(page, LAST);
  store.append("dm:owner", { role: "assistant", channel: "telegram", content: "Something new.", timestamp: Date.now() });
  watchBus.publish({ type: "transcript", ts: Date.now(), sessionKey: "dm:owner", role: "assistant", channel: "telegram", text: "x" });
  await browserExpect(page.getByText("Something new.")).toBeAttached();
  watchBus.publish({ type: "sdk", ts: Date.now(), sessionKey: "dm:owner", signal: { kind: "suggestion", text: "Show me" } } as Parameters<typeof watchBus.publish>[0]);
  await browserExpect(page.getByRole("button", { name: "Show me" })).toBeVisible();
  await page.waitForTimeout(300); // wait-ok: a window in which the list must not move
  expect(await history(page).evaluate((el) => el.scrollTop)).toBe(top);
  expect(await topOf(page, LAST)).toBeCloseTo(was, 0);
  expect(await gliding(page)).toBe(0);
});

/** Sets the room under rows, counted from the first (from the last when negative), all in one frame; resolves once the page has answered it. */
const pad = (page: Page, rows: Record<number, number>) => history(page).evaluate((el, rows) => new Promise<void>((done) => {
  const all = [...el.querySelectorAll<HTMLElement>("[data-message-id]")];
  for (const [at, px] of Object.entries(rows)) all.at(Number(at))!.style.paddingBottom = `${px}px`;
  requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => done())));
}), rows);

it("a reader up in the history keeps their place as rows above change height, and as earlier messages load", async () => {
  seed(140);
  const page = await open();
  await history(page).hover();
  await page.mouse.wheel(0, -1500);
  await browserExpect.poll(() => toEnd(page)).toBeGreaterThan(1000);
  await settledScroll(history(page));
  /** The first row on screen, and where it is. */
  const place = () => history(page).evaluate((el) => {
    const top = el.getBoundingClientRect().top, row = [...el.querySelectorAll<HTMLElement>("[data-message-id]")].find((row) => row.getBoundingClientRect().bottom > top)!;
    return { id: row.dataset.messageId!, top: row.getBoundingClientRect().top - top };
  });
  const expectStill = async (was: { id: string; top: number }, what: string) => {
    const now = await place();
    expect(now.id, what).toBe(was.id);
    expect(Math.abs(now.top - was.top), what).toBeLessThan(1.5);
  };
  const was = await place();
  await pad(page, { 5: 200 }); await expectStill(was, "taller above");
  await pad(page, { 5: 0, [-1]: 200 }); await expectStill(was, "shorter above, taller below");
  const rows = page.locator("[data-message-id]"), shown = await rows.count();
  // (Pressed by script: a real click would first scroll the button into view.)
  await page.getByRole("button", { name: "Load earlier messages" }).evaluate((el: HTMLElement) => el.click());
  await browserExpect.poll(() => rows.count()).toBeGreaterThan(shown);
  await page.waitForTimeout(300); // wait-ok: a window in which what is read must not move
  await expectStill(was, "earlier messages");
});

it("a sent picture has its size from the first moment: its message never changes height, from the local copy to the filed one", async () => {
  seed(30);
  const page = await open({ viewport: { width: 390, height: 760 } });
  // The filed copy comes late: until then the local one shows, at the same size.
  let filed!: () => void; const late = new Promise<void>((done) => { filed = done; });
  await page.route("**/media?path=*", async (route) => { await late; await route.continue(); });
  await page.evaluate(() => {
    const w = window as typeof window & { heights$: Set<number> }; w.heights$ = new Set();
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
  await page.waitForTimeout(100); // wait-ok: a window in which the row must keep its height
  expect(await page.evaluate(() => [...(window as typeof window & { heights$: Set<number> }).heights$])).toHaveLength(1);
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

/** Counts every time the page puts the list somewhere. */
const countWrites = (page: Page) => history(page).evaluate((el) => {
  const w = window as typeof window & { writes$: number; pulled$: number | null }, place = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop")!, to = Element.prototype.scrollTo;
  w.writes$ = 0; w.pulled$ = null;
  // `pulled$`: where the list is, past its end, as Safari has it in a bounce. A write ends that.
  Object.defineProperty(Element.prototype, "scrollTop", { configurable: true,
    get(this: Element) { return this === el && w.pulled$ !== null ? w.pulled$ : place.get!.call(this) as number; },
    set(this: Element, v: number) { if (this === el) { w.writes$++; w.pulled$ = null; } place.set!.call(this, v); } });
  Element.prototype.scrollTo = function (this: Element, ...args: unknown[]) { if (this === el) { w.writes$++; w.pulled$ = null; } return (to as (...args: unknown[]) => void).apply(this, args); } as typeof to;
});
const writes = (page: Page) => page.evaluate(() => (window as typeof window & { writes$: number }).writes$);

it("a flick that goes on past the end never scrolls the list (it would end Safari's bounce), and the end is still followed", async () => {
  seed(30);
  const page = await open();
  await history(page).hover();
  await countWrites(page);
  const wheels = () => page.evaluate(() => (window as typeof window & { wheels$: number }).wheels$);
  await history(page).evaluate((el) => { const w = window as typeof window & { wheels$: number }; w.wheels$ = 0; el.addEventListener("wheel", () => { w.wheels$++; }); });
  for (let i = 0; i < 8; i++) await page.mouse.wheel(0, 40);
  await browserExpect.poll(wheels).toBe(8);
  await page.waitForTimeout(200); // wait-ok: a window in which nothing may write the scroll position
  expect(await writes(page)).toBe(0);
  inbound("Came after.\n\nWith more.", "assistant");
  await browserExpect(page.getByText("Came after.")).toBeAttached();
  await browserExpect.poll(() => toEnd(page)).toBeLessThan(2);
});

it("what comes while the list is pulled past its end: no write as long as it is past it, and what goes further starts from where the bounce had it", async () => {
  seed(30);
  const page = await open();
  await countWrites(page);
  // Three frames: the Message Scroller answers a frame after the change.
  const grow = (px: number) => page.evaluate((px) => new Promise<void>((done) => {
    ([...document.querySelectorAll<HTMLElement>("[data-message-id]")].at(-1)!).style.paddingBottom = `${px}px`;
    requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => done())));
  }), px);
  const pull = () => history(page).evaluate((el) => { (window as typeof window & { pulled$: number }).pulled$ = el.scrollHeight - el.clientHeight + 30; el.dispatchEvent(new Event("scroll")); return el.scrollHeight; });
  /** Where the rows' glides start. */
  const starts = () => page.evaluate(() => (window as typeof window & { held$: Animation[] }).held$.filter((a) => a.playState === "paused" && (a.effect as KeyframeEffect).target!.matches("[data-slot=chat-row-box]"))
    .map((a) => new DOMMatrix(String((a.effect as KeyframeEffect).getKeyframes()[0]!.transform)).m42));
  await pull();
  // 12px more at the end: the list is still 18px past it, and the browser brings it back.
  await grow(12);
  expect(await writes(page)).toBe(0);
  expect(await gliding(page)).toBe(0);
  // 88px more: the end is now 70px further than where the list is.
  await grow(100);
  expect(await writes(page)).toBeGreaterThan(0);
  expect(await toEnd(page)).toBeLessThan(2);
  const from = await starts();
  expect(from.length).toBeGreaterThan(1);
  for (const y of from) expect(y).toBeCloseTo(70, 0);
  await clock(page);
  // A message, which the scroller itself goes to first: all the same.
  const was = await pull();
  inbound("Came meanwhile.", "assistant");
  await browserExpect(page.getByText("Came meanwhile.")).toBeAttached();
  await browserExpect.poll(() => gliding(page)).toBeGreaterThan(1);
  const more = await history(page).evaluate((el) => el.scrollHeight) - was;
  expect(more).toBeGreaterThan(40);
  for (const y of await starts()) expect(y).toBeCloseTo(more - 30, 0);
  await clock(page);
  // A reply growing in its row while the list springs back (30px past its end, then 12px): the scroll is heard before
  // the growth is, and it went up, but not by the reader. The end is still followed.
  // (For a moment after it went to the end itself the scroller takes nothing for the reader.)
  await browserExpect(history(page)).not.toHaveAttribute("data-autoscrolling");
  await pull();
  await history(page).evaluate((el) => {
    const w = window as typeof window & { pulled$: number };
    w.pulled$ -= 18;
    ([...el.querySelectorAll<HTMLElement>("[data-message-id]")].at(-1)!).style.paddingBottom = "100px";
    el.dispatchEvent(new Event("scroll"));
  });
  await browserExpect.poll(() => gliding(page)).toBeGreaterThan(1);
  for (const y of await starts()) expect(y).toBeCloseTo(88, 0);
  expect(await toEnd(page)).toBeLessThan(2);
  await grow(300);
  expect(await toEnd(page)).toBeLessThan(2);
});

it("with reduced motion everything is simply in place: no glide for a message, a reply or a suggestion", async () => {
  seed(30);
  const page = await open({ reducedMotion: "reduce" });
  const answer = hold();
  await input(page).fill(MULTI); await input(page).press("Enter");
  await browserExpect(page.locator("article.message.user").filter({ hasText: "Five" })).toBeVisible();
  await page.waitForTimeout(200); // wait-ok: a window in which a glide would have started; none may
  answer("Done.");
  await browserExpect(page.getByText("Done.", { exact: true })).toBeVisible();
  mockSdk.queryControllers.at(-1)!.pushEvent({ type: "prompt_suggestion", suggestion: "Try it again" });
  await browserExpect(page.getByRole("button", { name: "Try it again" })).toBeVisible();
  await browserExpect.poll(() => toEnd(page)).toBeLessThan(2);
  expect(await page.evaluate(() => (window as typeof window & { held$: Animation[] }).held$.length)).toBe(0);
});
