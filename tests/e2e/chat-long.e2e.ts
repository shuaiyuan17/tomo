/**
 * Hours in one tab: once more than two pages are loaded, the chat lets go of what is far above its end
 * (web/src/use-history.ts), and "Load earlier" reads it again. Only while the reader is at the end, and
 * what is on screen never moves for it.
 *
 * CHAT_MOTION_BROWSER=webkit runs them in the engine Safari uses.
 */
import { afterAll, beforeAll, beforeEach, afterEach, expect, it, vi } from "vitest";
import { chromium, webkit, expect as browserExpect, type Browser, type Page } from "@playwright/test";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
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

installAgentTestHooks();
let agent: Agent, browser: Browser, store: SessionStore, url: string, token: string;
let last = -1;
beforeAll(async () => { browser = await (process.env.CHAT_MOTION_BROWSER === "webkit" ? webkit : chromium).launch(); });
afterAll(async () => { await browser?.close(); });
beforeEach(async () => {
  watchBus.reset();
  mockConfig.identities = [{ name: "owner", channels: { telegram: "test-owner" }, replyPolicy: "last-active" }];
  store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
  agent = new Agent();
  const channel = new WebChannel(mockConfig.owner, undefined, {});
  const supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0 });
  channel.attach(supervisor); agent.addChannel(channel); agent.addChannel(new MockChannel("telegram"));
  await channel.start();
  url = `http://127.0.0.1:${(await webPort(supervisor))}`;
  token = readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim();
  last = -1;
});
afterEach(async () => { await Promise.all(browser?.contexts().map((context) => context.close()) ?? []); await agent.stop(); });

const start = Date.now() - 3_600_000;
/** `Line <n>` messages, numbered on from the last. */
function append(count: number, content = (n: number) => `Line ${n}\n\n${"and some more ".repeat(1 + n % 5)}`): void {
  for (let i = 0; i < count; i++) { last++; store.append("dm:owner", { role: last % 2 ? "assistant" : "user", channel: "telegram", timestamp: start + last * 1_000, content: content(last) }); }
}
const publish = () => watchBus.publish({ type: "transcript", ts: Date.now(), sessionKey: "dm:owner", role: "user", channel: "telegram", text: "x" });
const history = (page: Page) => page.getByLabel("Conversation history");
const toEnd = (page: Page) => history(page).evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
/** The numbers of the lines loaded, in order. */
const lines = (page: Page) => history(page).evaluate((el) => [...el.querySelectorAll("article.message")].map((m) => /Line (\d+)/.exec(m.textContent ?? "")?.[1]).filter((n) => n !== undefined).map(Number));
const run = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
async function open(motion = false, count = 150): Promise<Page> {
  append(count);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, reducedMotion: motion ? "no-preference" : "reduce" });
  await page.goto(`${url}/?t=${token}`);
  await browserExpect(page.getByText("Connected", { exact: true })).toBeVisible();
  await browserExpect.poll(() => lines(page)).toEqual(run(Math.max(0, count - 100), count - 1));
  await history(page).hover();
  await browserExpect.poll(async () => { await page.mouse.wheel(0, 4_000); return toEnd(page); }).toBeLessThan(2);
  await page.waitForTimeout(300);
  return page;
}
/** Forty more messages (half a page), read by the page. */
async function more(page: Page): Promise<void> {
  append(40); publish();
  await browserExpect.poll(async () => (await lines(page)).at(-1)).toBe(last);
  await page.waitForTimeout(400); // wait-ok: the window in which the list lets old rows go, or must not: callers read which rows are left after it
}

/** `count` tool calls after the last message. */
function calls(count: number): void {
  const at = new Date(start + (last + 1) * 1_000 - 500).toISOString(), id = (k: number) => `c${last + 1}-${k}`;
  const line = (type: string, content: unknown) => `${JSON.stringify({ type, timestamp: at, message: { role: type, content } })}\n`;
  appendFileSync(resolve(mockConfig.sdkSessionsDir, "sdk-long.jsonl"), Array.from({ length: count }, (_, k) => line("assistant", [{ type: "tool_use", id: id(k), name: "Read", input: { file_path: `/repo/${id(k)}.txt` } }]) + line("user", [{ type: "tool_result", tool_use_id: id(k), content: "x" }])).join(""));
}
/** `count` messages, `each` tool calls before each. Eighty of them with five are as many calls as one read brings (session-tools.ts). */
function withCalls(count: number, each = 5): void {
  for (let i = 0; i < count; i++) { calls(each); append(1); }
}
function recordCalls(): void {
  store.setSdkSessionId("dm:owner", "sdk-long");
  mkdirSync(mockConfig.sdkSessionsDir, { recursive: true });
}
/** How many of the latest `count` messages show no calls before them. */
const bare = (page: Page, count: number) => history(page).evaluate((el, count) => [...el.querySelectorAll("[data-message-id]")].slice(-count).filter((row) => !row.querySelector("[data-slot=turn-block]")).length, count);

it("at the end: the old rows go, what is on screen never moves down nor away from the end, and Load earlier has them again", async () => {
  const page = await open(true);
  // Each time the list changes size, once the chat has placed it (chat-glide.ts, whose observer was there first): how
  // far from the end, and whether a line on screen is lower than it was.
  await history(page).evaluate((el) => {
    const w = window as typeof window & { seen$: { off: number; down: number; most: number } }; w.seen$ = { off: 0, down: 0, most: 0 };
    let was = new Map<Element, number>();
    const look = () => {
      const view = el.getBoundingClientRect(), now = new Map<Element, number>(), rows = [...el.querySelectorAll("[data-message-id]")];
      for (const row of rows.slice(-30)) { const box = row.firstElementChild!.getBoundingClientRect(); if (box.bottom > view.top && box.top < view.bottom) now.set(row, box.top); }
      for (const [row, top] of now) if (was.has(row)) w.seen$.down = Math.max(w.seen$.down, top - was.get(row)!);
      w.seen$.off = Math.max(w.seen$.off, el.scrollHeight - el.scrollTop - el.clientHeight); w.seen$.most = Math.max(w.seen$.most, rows.length);
      was = now;
    };
    new ResizeObserver(look).observe(el.querySelector("[data-slot=chat-stage]")!.firstElementChild!);
  });
  await more(page); await more(page);
  expect(await lines(page)).toEqual(run(50, last));
  await more(page);
  await browserExpect.poll(() => lines(page)).toEqual(run(last - 99, last));
  // And again, one message at a time: the list still follows its end.
  for (let i = 0; i < 12; i++) { append(i % 3 ? 1 : 30); publish(); await browserExpect.poll(async () => (await lines(page)).at(-1)).toBe(last); await page.waitForTimeout(i % 2 ? 0 : 150); } // wait-ok: the pace the messages come at, some at once and some apart
  await browserExpect.poll(() => toEnd(page)).toBeLessThan(2);
  const seen = await page.evaluate(() => (window as typeof window & { seen$: { off: number; down: number; most: number } }).seen$);
  expect(seen.down).toBeLessThanOrEqual(1);
  expect(seen.off).toBeLessThanOrEqual(2);
  expect(seen.most).toBeLessThanOrEqual(200 + 30 + 1);

  // Asked for without leaving the end (the keyboard, a screen reader): more than two pages, and they stay until something new comes.
  append(20); publish();
  await browserExpect.poll(async () => (await lines(page)).at(-1)).toBe(last);
  await page.waitForTimeout(400); // wait-ok: the window in which the list lets old rows go; `from` is the first one left
  const from = (await lines(page))[0]!;
  expect(last - from + 1 + 100).toBeGreaterThan(200);
  await page.getByRole("button", { name: "Load earlier messages" }).evaluate((el: HTMLButtonElement) => el.click());
  await browserExpect.poll(() => lines(page)).toEqual(run(from - 100, last));
  await page.waitForTimeout(400); // wait-ok: a window in which nothing must go: the rows asked for stay
  expect(await lines(page)).toEqual(run(from - 100, last));
});

it("a new conversation, loaded whole, that grows long: its old rows go too, and Load earlier reads back to the first line", async () => {
  const page = await open(false, 10);
  for (let i = 0; i < 6; i++) await more(page);
  await browserExpect.poll(async () => (await lines(page)).length).toBeLessThanOrEqual(200);
  expect(await toEnd(page)).toBeLessThan(2);
  const earlier = page.getByRole("button", { name: "Load earlier messages" });
  while ((await lines(page))[0] !== 0) {
    const from = (await lines(page))[0]!;
    await earlier.click();
    await browserExpect.poll(async () => (await lines(page))[0]).toBeLessThan(from);
  }
  expect(await lines(page)).toEqual(run(0, last));
  await browserExpect(earlier).toHaveCount(0);
});

it("a day of tool calls, messages close on each other: the calls of what stays are all still there, and the list still follows its end", async () => {
  recordCalls();
  const page = await open(true);
  for (let i = 0; i < 10; i++) { withCalls(10); publish(); await browserExpect.poll(async () => (await lines(page)).at(-1)).toBe(last); }
  await browserExpect.poll(() => bare(page, 99)).toBe(0);
  // One by one from here, over the next cut.
  await history(page).evaluate((el) => {
    const w = window as typeof window & { bare$: number }; w.bare$ = 0;
    const look = () => { w.bare$ = Math.max(w.bare$, [...el.querySelectorAll("[data-message-id]")].slice(-99, -20).filter((row) => !row.querySelector("[data-slot=turn-block]")).length); requestAnimationFrame(look); };
    look();
  });
  let most = 0, cut = false;
  for (let i = 0; i < 110 && !cut; i++) {
    withCalls(1); publish();
    await page.waitForTimeout(120); // wait-ok: the pace the turns come at; the loop ends on the cut, not on a count of sleeps
    const now = (await lines(page)).length;
    cut = now < most - 50; most = Math.max(most, now);
  }
  expect(cut).toBe(true);
  for (let i = 0; i < 8; i++) { withCalls(1); publish(); await page.waitForTimeout(120); } // wait-ok: the pace the turns come at; the polls below wait for the last
  await browserExpect.poll(async () => (await lines(page)).at(-1)).toBe(last);
  await browserExpect.poll(() => toEnd(page)).toBeLessThan(2);
  expect(await page.evaluate(() => (window as typeof window & { bare$: number }).bare$)).toBe(0);
});

it("more tool calls than are kept: as the oldest go in the frame the latest come, the list still follows its end; a reader further up is not taken there", async () => {
  recordCalls();
  const page = await open(true);
  const used = () => watchBus.publish({ type: "tool.end", ts: Date.now(), sessionKey: "dm:owner", tool: "Read", ok: true });
  // A thousand are kept (inline-tools.ts: a call and its result are two items): from here on each read lets as many go as it brings.
  for (let i = 0; i < 5; i++) { withCalls(10, 25); publish(); used(); await browserExpect.poll(async () => (await lines(page)).at(-1)).toBe(last); await browserExpect.poll(() => bare(page, 10)).toBe(0); }
  expect(await bare(page, 39)).toBe(0);
  expect(await bare(page, 50)).toBeGreaterThan(5);
  const without = () => history(page).evaluate((el) => [...el.querySelectorAll("[data-message-id]")].filter((row) => !row.querySelector("[data-slot=turn-block]")).length);
  /** A hundred calls, no message: the rows of four turns go, and one comes under the last message. */
  const work = async () => {
    // For a moment after it went to the end itself the scroller takes nothing for the reader.
    await browserExpect(history(page)).not.toHaveAttribute("data-autoscrolling");
    const was = await without();
    calls(100); used();
    await browserExpect.poll(without).toBeGreaterThan(was + 2);
    await page.waitForTimeout(300); // wait-ok: a window in which the list must not move from where it is: callers read its place after it
  };
  for (let i = 0; i < 3; i++) {
    await work();
    expect(await toEnd(page)).toBeLessThan(2);
    append(1); publish();
    await browserExpect.poll(async () => (await lines(page)).at(-1)).toBe(last);
    await browserExpect.poll(() => toEnd(page)).toBeLessThan(2);
  }
  await page.mouse.wheel(0, -900);
  await browserExpect.poll(() => toEnd(page)).toBeGreaterThan(800);
  await page.waitForTimeout(300);
  await work();
  expect(await toEnd(page)).toBeGreaterThan(700);
});

it("Load earlier reads the tool calls anew, the latest ones only: none that is shown goes", async () => {
  recordCalls();
  const page = await open();
  for (let i = 0; i < 9; i++) { withCalls(10); publish(); await browserExpect.poll(async () => (await lines(page)).at(-1)).toBe(last); }
  await browserExpect.poll(() => bare(page, 90)).toBe(0);
  const read = page.waitForResponse((response) => response.url().includes("/tools?from="));
  await page.getByRole("button", { name: "Load earlier messages" }).click();
  await read;
  await browserExpect.poll(() => lines(page)).toEqual(run(0, last));
  await page.waitForTimeout(300); // wait-ok: a window in which no call shown must go
  expect(await bare(page, 90)).toBe(0);
});

it("a reader anywhere above the end keeps every row and their place; once back at the end, the next message lets the old ones go", async () => {
  const page = await open();
  await page.mouse.wheel(0, -900);
  await browserExpect.poll(() => toEnd(page)).toBeGreaterThan(500);
  await page.waitForTimeout(300);
  const place = () => history(page).evaluate((el) => {
    const view = el.getBoundingClientRect().top;
    return [...el.querySelectorAll<HTMLElement>("[data-message-id]")].map((row) => [row.dataset.messageId!, Math.round(row.getBoundingClientRect().top - view)] as const).find(([, top]) => top > 0)!;
  });
  const before = await place();
  for (let i = 0; i < 5; i++) await more(page);
  expect(await lines(page)).toEqual(run(50, last));
  expect(await place()).toEqual(before);
  // Only a little up is up, too.
  await browserExpect.poll(async () => { await page.mouse.wheel(0, 9_000); return toEnd(page); }).toBeLessThan(2);
  await page.waitForTimeout(300);
  await page.mouse.wheel(0, -120);
  await browserExpect.poll(() => toEnd(page)).toBeGreaterThan(40);
  await more(page);
  expect(await lines(page)).toEqual(run(50, last));
  await browserExpect.poll(async () => { await page.mouse.wheel(0, 9_000); return toEnd(page); }).toBeLessThan(2);
  await page.waitForTimeout(200); // wait-ok: a window in which nothing must go: coming back to the end lets no row go, the next message does
  expect(await lines(page)).toEqual(run(50, last));
  await more(page);
  await browserExpect.poll(() => lines(page)).toEqual(run(last - 99, last));
  await browserExpect.poll(() => toEnd(page)).toBeLessThan(2);
});

it("an earlier page still on its way: nothing goes until it is there, and no line is lost or doubled", async () => {
  const page = await open();
  await more(page); await more(page);
  let release!: () => void; const held = new Promise<void>((done) => { release = done; });
  await page.route(/\/messages\?cursor=/, async (route) => { await held; await route.continue(); });
  // Asked for without leaving the end (a screen reader, the keyboard).
  await page.getByRole("button", { name: "Load earlier messages" }).evaluate((el: HTMLButtonElement) => el.click());
  await more(page);
  expect(await lines(page)).toEqual(run(50, last));
  release();
  await browserExpect.poll(async () => (await lines(page))[0]).toBe(0);
  expect(await lines(page)).toEqual(run(0, last));
  // All of it is loaded now, and the next message lets the old ones go again.
  await more(page);
  await browserExpect.poll(() => lines(page)).toEqual(run(last - 99, last));
});

it("pulled past the end (Safari's bounce): nothing goes and nothing is scrolled until it is back", async () => {
  const page = await open();
  await more(page); await more(page);
  await history(page).evaluate((el) => {
    const w = window as typeof window & { pulled$: boolean; writes$: number }, place = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop")!;
    w.pulled$ = true; w.writes$ = 0;
    Object.defineProperty(Element.prototype, "scrollTop", { configurable: true,
      get(this: Element) { return this === el && w.pulled$ ? el.scrollHeight - el.clientHeight + 30 : place.get!.call(this) as number; },
      set(this: Element, v: number) { if (this === el) w.writes$++; place.set!.call(this, v); } });
  });
  append(40); publish();
  await browserExpect.poll(async () => (await lines(page)).at(-1)).toBe(last);
  await page.waitForTimeout(300); // wait-ok: a window in which nothing must go
  expect(await lines(page)).toEqual(run(50, last));
  await page.evaluate(() => { (window as typeof window & { pulled$: boolean }).pulled$ = false; });
  await browserExpect.poll(async () => { await page.mouse.wheel(0, 9_000); return toEnd(page); }).toBeLessThan(2);
  await more(page);
  await browserExpect.poll(() => lines(page)).toEqual(run(last - 99, last));
  await browserExpect.poll(() => toEnd(page)).toBeLessThan(2);
});

it("while a reply comes: it goes on at the end, once; a message sent hours ago does not come back as a new one", async () => {
  let answer!: (text: string) => void;
  const page = await open();
  const input = page.getByRole("textbox", { name: "Message Tomo" });
  mockSdk.responseFn = () => "The first answer.";
  await input.fill("The first question"); await input.press("Enter");
  await browserExpect(history(page).getByText("The first answer.", { exact: true })).toBeVisible();
  mockSdk.responseFn = () => new Promise<string>((done) => { answer = done; });
  await input.fill("The second question"); await input.press("Enter");
  await browserExpect(history(page).getByText("The second question", { exact: true })).toBeVisible();
  await browserExpect.poll(() => mockSdk.queryControllers.length).toBeGreaterThan(0);
  mockSdk.queryControllers.at(-1)!.pushEvent({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "Part one." }] } });
  await browserExpect(history(page).getByText("Part one.", { exact: true })).toBeVisible();
  // (Recorded now: after the two questions.)
  for (let i = 0; i < 4; i++) {
    for (let k = 0; k < 40; k++) { last++; store.append("dm:owner", { role: "user", channel: "telegram", timestamp: Date.now(), content: `Line ${last}` }); }
    publish();
    await browserExpect.poll(async () => (await lines(page)).at(-1)).toBe(last);
    await page.waitForTimeout(250); // wait-ok: the pace the batches come at; the poll below waits for what is kept
  }
  await browserExpect.poll(async () => (await lines(page)).length).toBeLessThanOrEqual(200);
  await browserExpect(history(page).getByText("The first question", { exact: true })).toHaveCount(0);
  await browserExpect(history(page).getByText("The first answer.", { exact: true })).toHaveCount(0);
  // What was said before those lines stays above them; what is said now comes at the end.
  await browserExpect(history(page).getByText("Part one.", { exact: true })).toHaveCount(1);
  expect(await history(page).evaluate((el) => {
    const top = (text: string) => [...el.querySelectorAll("p")].find((p) => p.textContent === text)!.getBoundingClientRect().top;
    return top("Part one.") < top([...el.querySelectorAll("p")].find((p) => /^Line \d+$/.test(p.textContent ?? ""))!.textContent!);
  })).toBe(true);
  mockSdk.queryControllers.at(-1)!.pushEvent({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "Part two." }] } });
  await browserExpect(history(page).getByText("Part two.", { exact: true })).toBeInViewport();
  await browserExpect(history(page).getByText("The second question", { exact: true })).toHaveCount(0);
  answer("The second answer.");
  await browserExpect(history(page).getByText("The second answer.", { exact: true })).toHaveCount(1);
  await browserExpect.poll(() => toEnd(page)).toBeLessThan(2);
  await browserExpect(history(page).getByText("The second question", { exact: true })).toHaveCount(0);
});

it("a quote of a message that went is only text; one of a message still there goes to it", async () => {
  const errors: string[] = [];
  const page = await open();
  page.on("pageerror", (error) => errors.push(error.message));
  append(1, () => "Quote me: the old one, far up.");
  await more(page); await more(page); await more(page); await more(page);
  append(1, () => "Quote me: the new one, near by.");
  append(30);
  append(1, () => '[replying to: "Quote me: the old one, far up."] about the old one');
  append(1, () => '[replying to: "Quote me: the new one, near by."] about the new one');
  publish();
  await browserExpect(page.getByText("about the new one", { exact: true })).toBeVisible();
  await more(page); await browserExpect.poll(async () => (await lines(page)).length).toBeLessThanOrEqual(200);
  const quote = (text: string) => page.locator("article.message").filter({ hasText: text });
  await quote("about the new one").getByRole("button", { name: /Replying to/ }).click();
  await browserExpect(page.getByText("Quote me: the new one, near by.", { exact: true }).first()).toBeInViewport();
  await browserExpect(quote("about the old one").getByRole("button", { name: /Replying to/ })).toHaveCount(0);
  expect(errors).toEqual([]);
});

it("text selected, or focus, in a row that would go keeps it", async () => {
  const page = await open();
  const old = history(page).getByText("Line 60", { exact: true });
  await old.evaluate((el) => { getSelection()!.selectAllChildren(el); });
  await more(page); await more(page); await more(page);
  expect(await lines(page)).toEqual(run(50, last));
  expect(await page.evaluate(() => getSelection()!.toString().trim())).toBe("Line 60");
  await page.evaluate(() => getSelection()!.removeAllRanges());
  await old.evaluate((el) => { el.tabIndex = 0; el.focus({ preventScroll: true }); });
  await more(page);
  expect(await lines(page)).toEqual(run(50, last));
  await old.evaluate((el) => { el.blur(); });
  await more(page);
  await browserExpect.poll(() => lines(page)).toEqual(run(last - 99, last));
});

it("behind another view the old rows go too, if it was left at the end: back at the end; left further up, everything is as it was", async () => {
  const page = await open();
  await page.evaluate(() => { window.location.hash = "study/todos"; });
  await browserExpect(page.locator("#study")).toBeVisible();
  for (let i = 0; i < 4; i++) await more(page);
  expect((await lines(page)).length).toBeLessThanOrEqual(200);
  await page.evaluate(() => { window.location.hash = ""; });
  await browserExpect(history(page)).toBeVisible();
  await browserExpect.poll(() => toEnd(page)).toBeLessThan(2);
  await more(page);
  await browserExpect.poll(() => toEnd(page)).toBeLessThan(2);

  await page.mouse.wheel(0, -900);
  await browserExpect.poll(() => toEnd(page)).toBeGreaterThan(500);
  await page.waitForTimeout(300);
  const first = (await lines(page))[0]!;
  await page.evaluate(() => { window.location.hash = "study/todos"; });
  await browserExpect(page.locator("#study")).toBeVisible();
  for (let i = 0; i < 4; i++) await more(page);
  expect(await lines(page)).toEqual(run(first, last));
});
