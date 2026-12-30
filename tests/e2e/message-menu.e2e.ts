/**
 * A message's menu on a touch screen (web/src/message-menu.tsx): a held finger opens it, a tap, a scroll or a
 * glide stopped does not, and it fits wherever the message is. MESSAGE_MENU_BROWSER=webkit runs these in the
 * engine Safari uses; what only a real phone does (its own selection and link menus) is not seen here.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { chromium, webkit, expect as browserExpect, type Browser, type BrowserContextOptions, type Locator, type Page } from "@playwright/test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, SessionStore, installAgentTestHooks, mockConfig, mockSdk } from "../helpers/agent-harness.js";
import { webPort } from "../helpers/e2e-web.js";
import { IPHONE_14 } from "../helpers/e2e-devices.js";
import { WebChannel } from "../../src/channels/web.js";
import { WebSupervisor } from "../../src/web/supervisor.js";
import { watchBus } from "../../src/watch/bus.js";

installAgentTestHooks();
const safari = process.env.MESSAGE_MENU_BROWSER === "webkit";
let agent: Agent, browser: Browser, store: SessionStore, url: string, token: string;
beforeAll(async () => { browser = await (safari ? webkit : chromium).launch(); });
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
});
afterEach(async () => { await Promise.all(browser?.contexts().map((context) => context.close()) ?? []); await agent.stop(); });

const say = (...lines: Array<["user" | "assistant", string]>) => lines.forEach(([role, content], i) =>
  store.append("dm:owner", { role, channel: "web", content, timestamp: Date.now() - (lines.length - i) * 60_000 }));

async function open(options: BrowserContextOptions = IPHONE_14, prepare?: (page: Page) => Promise<void>): Promise<Page> {
  const page = await browser.newPage({ reducedMotion: "reduce", ...options });
  await prepare?.(page);
  await page.addInitScript(() => {
    const w = window as typeof window & { copied: string[]; opened: string[] }; w.copied = []; w.opened = [];
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async (text: string) => { w.copied.push(text); } } });
    window.open = (to) => { w.opened.push(String(to)); return null; };
  });
  await page.goto(`${url}/?t=${token}`);
  await browserExpect(page.locator('[data-connection="live"]')).toBeAttached();
  return page;
}
const menu = (page: Page) => page.getByRole("menu", { name: "Message actions" });
const copied = (page: Page) => page.evaluate(() => (window as typeof window & { copied: string[] }).copied);

interface Touch { x: number; y: number; send: (type: string, dx?: number, dy?: number) => Promise<void> }
/** A finger on `target`, as the page hears of one. */
async function finger(target: Locator, at?: { x: number; y: number }): Promise<Touch> {
  const box = (await target.boundingBox())!, x = at?.x ?? box.x + Math.min(20, box.width / 2), y = at?.y ?? box.y + Math.min(box.height / 2, 200);
  return { x, y, send: (type, dx = 0, dy = 0) => target.dispatchEvent(type, { pointerType: "touch", isPrimary: true, pointerId: 7, button: 0, buttons: type === "pointerup" ? 0 : 1, clientX: x + dx, clientY: y + dy }) };
}
async function hold(page: Page, target: Locator, at?: { x: number; y: number }): Promise<void> {
  const touch = await finger(target, at);
  await touch.send("pointerdown"); await page.waitForTimeout(520); await touch.send("pointerup"); // wait-ok: the gesture itself: a press held long enough to be a long press
}
/** Whole within the part of the page that shows. */
async function fits(page: Page): Promise<{ x: number; y: number; width: number; height: number }> {
  await browserExpect(menu(page)).toBeVisible();
  await browserExpect.poll(() => menu(page).evaluate((el) => {
    const box = el.getBoundingClientRect(), view = window.visualViewport!;
    return [box.left >= view.offsetLeft, box.right <= view.offsetLeft + view.width, box.top >= view.offsetTop, box.bottom <= view.offsetTop + view.height, el.scrollHeight - el.clientHeight <= 1];
  })).toEqual([true, true, true, true, true]);
  return (await menu(page).boundingBox())!;
}

it("a held finger opens a message's menu beside it: a reaction, Reply, Copy; nothing is over the message until then", async () => {
  say(["user", "Shall we go on Saturday?"], ["assistant", "Yes. Leave at **nine**."]);
  const page = await open();
  expect(await page.evaluate(() => matchMedia("(hover: none)").matches)).toBe(true);
  const mine = page.locator("article.message.user"), its = page.locator("article.message.assistant");
  // The three buttons take no room and are not drawn, and are still there to be heard.
  for (const article of [mine, its]) {
    const bar = article.getByRole("toolbar", { name: "Message actions" });
    expect(await bar.evaluate((el) => [el.getBoundingClientRect().width, getComputedStyle(el).clipPath])).toEqual([1, "inset(50%)"]);
    await browserExpect(bar.getByRole("button")).toHaveCount(3);
  }
  const bubble = mine.locator('[data-slot="user-bubble"]');
  await hold(page, bubble);
  const at = await fits(page), under = (await bubble.boundingBox())!;
  expect(at.y - (under.y + under.height)).toBeGreaterThanOrEqual(0);
  expect(at.y - (under.y + under.height)).toBeLessThan(16);
  await browserExpect(menu(page).getByRole("menuitemradio")).toHaveCount(6);
  await browserExpect(menu(page).getByRole("menuitem")).toHaveText(["Reply", "Copy", "Select text"]);
  await menu(page).getByRole("menuitem", { name: "Copy", exact: true }).click();
  await browserExpect(menu(page).getByRole("menuitem", { name: "Copied" })).toBeVisible();
  await browserExpect(menu(page)).toHaveCount(0);
  expect(await copied(page)).toEqual(["Shall we go on Saturday?"]);
  await hold(page, its.locator("p"));
  await menu(page).getByRole("menuitem", { name: "Reply" }).click();
  await browserExpect(page.getByTestId("reply-strip")).toContainText("Leave at");
  await browserExpect(page.locator("#message")).toBeFocused();
  await browserExpect(menu(page)).toHaveCount(0);
  await hold(page, its.locator("p"));
  await menu(page).getByRole("menuitemradio", { name: "Love" }).click();
  await browserExpect(its.locator('[data-slot="reactions"]')).toContainText("❤️");
});

it("a tap, a finger that moves, a second finger and one that stops a gliding list open nothing", async () => {
  say(["assistant", "Yes. Leave at nine."]);
  const page = await open();
  const words = page.locator("article.message.assistant p");
  const none = async () => { await page.waitForTimeout(600); await browserExpect(menu(page)).toHaveCount(0); expect(await page.locator("article[data-held]").count()).toBe(0); }; // wait-ok: a window in which no menu may open
  const touch = await finger(words);
  await touch.send("pointerdown"); await page.waitForTimeout(150); await touch.send("pointerup"); await none(); // wait-ok: the gesture itself: a press too short to be a long press
  await touch.send("pointerdown"); await page.waitForTimeout(100); await touch.send("pointermove", 0, 14); await none(); // wait-ok: the gesture itself: the finger rests, then moves
  await touch.send("pointerdown"); await words.dispatchEvent("pointerdown", { pointerType: "touch", isPrimary: false, pointerId: 8 }); await none();
  // The browser takes the touch to scroll, the list glides on, and a finger stops it.
  await words.evaluate(async (el) => {
    const down = (type: string) => el.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: "touch", isPrimary: true, clientX: 60, clientY: 200 }));
    down("pointerdown"); down("pointercancel");
    for (let i = 0; i < 5; i++) { document.dispatchEvent(new Event("scroll")); await new Promise((r) => setTimeout(r, 16)); }
    down("pointerdown");
  });
  await none();
  await hold(page, words);
  await browserExpect(menu(page)).toBeVisible();
});

it("a second finger on another message, or anywhere else, is a pinch: no menu", async () => {
  say(["user", "Shall we go on Saturday?"], ["assistant", "Yes. Leave at nine."]);
  const page = await open();
  const touch = await finger(page.locator("article.message.assistant p"));
  for (const other of [page.locator('[data-slot="user-bubble"]'), page.locator("header")]) {
    await touch.send("pointerdown"); await page.waitForTimeout(100);
    await browserExpect(page.locator('article[data-held="press"]')).toHaveCount(1);
    await other.dispatchEvent("pointerdown", { pointerType: "touch", isPrimary: false, pointerId: 8 });
    await browserExpect(page.locator("article[data-held]")).toHaveCount(0);
    await page.waitForTimeout(600); // wait-ok: a window in which no menu may open
    await browserExpect(menu(page)).toHaveCount(0);
    await touch.send("pointerup");
  }
  await hold(page, page.locator("article.message.assistant p"));
  await browserExpect(menu(page)).toBeVisible();
});

it("the touch that closes a menu opens no other, however long it is held; the next one does", async () => {
  say(["user", "Shall we go on Saturday?"], ["assistant", "Yes. Leave at nine."]);
  const page = await open();
  const bubble = page.locator('[data-slot="user-bubble"]'), words = page.locator("article.message.assistant p");
  await hold(page, bubble); await browserExpect(menu(page)).toBeVisible();
  const at = (await words.boundingBox())!;
  const press = (type: string) => words.dispatchEvent(type, { pointerType: "touch", isPrimary: true, pointerId: 9, clientX: at.x + 10, clientY: at.y + 10 });
  await press("pointerdown"); await browserExpect(menu(page)).toHaveCount(0);
  await page.waitForTimeout(700); // wait-ok: a window in which no menu may open
  await browserExpect(menu(page)).toHaveCount(0);
  await press("pointerup");
  await hold(page, words);
  await browserExpect(menu(page)).toBeVisible();
});

it("a scroll that closed the menu takes no tap after it, and leaves nothing listening", async () => {
  say(["user", "Shall we go on Saturday?"]);
  const page = await open();
  const bubble = page.locator('[data-slot="user-bubble"]'), toolbar = page.locator('button[aria-controls="tasks-rail"]');
  await hold(page, bubble); await browserExpect(menu(page)).toBeVisible();
  // All in one go, as the 350 ms a click has to come in are short.
  const pressed = await toolbar.evaluate(async (button) => {
    const list = document.querySelector("[data-slot=message-scroller-viewport]")!;
    const send = (type: string, pointerId: number) => list.dispatchEvent(new PointerEvent(type, { bubbles: true, isPrimary: true, pointerType: "touch", pointerId }));
    const click = async () => { button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 })); await new Promise((r) => setTimeout(r, 30)); return button.getAttribute("aria-pressed"); };
    send("pointerdown", 11); send("pointercancel", 11);
    return [await click(), await click()];
  });
  expect(pressed).toEqual(["true", "false"]);
  // One that ended with the finger up may still have its click, until the next press.
  await page.waitForTimeout(400);
  await hold(page, bubble); await browserExpect(menu(page)).toBeVisible();
  const after = await toolbar.evaluate(async (button) => {
    const list = document.querySelector("[data-slot=message-scroller-viewport]")!;
    const send = (type: string, pointerId: number) => list.dispatchEvent(new PointerEvent(type, { bubbles: true, isPrimary: true, pointerType: "touch", pointerId }));
    send("pointerdown", 12); send("pointerup", 12);
    send("pointerdown", 13); send("pointerup", 13);
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
    await new Promise((r) => setTimeout(r, 30));
    return button.getAttribute("aria-pressed");
  });
  expect(after).toBe("true");
});

it("the menu goes with its message as a new one moves the list, and closes once its message has left", async () => {
  say(...Array.from({ length: 14 }, (_, i): ["user" | "assistant", string] => [i % 2 ? "user" : "assistant", `Line ${i}\n\nmore`]));
  let answer!: (text: string) => void;
  mockSdk.responseFn = () => new Promise<string>((done) => { answer = done; });
  const page = await open({ ...IPHONE_14, reducedMotion: "no-preference" });
  await page.locator("#message").fill("And now?"); await page.locator("#message").press("Enter");
  await browserExpect.poll(() => typeof answer).toBe("function");
  await page.waitForTimeout(1200);
  const bubble = page.locator('[data-slot="user-bubble"]').filter({ hasText: "Line 13" });
  await hold(page, bubble); await fits(page);
  await page.waitForTimeout(400);
  const gap = () => bubble.evaluate((el) => { const it = el.getBoundingClientRect(), its = document.querySelector("[data-message-menu-content]")!.getBoundingClientRect(); return Math.round(Math.min(Math.abs(its.top - it.bottom), Math.abs(it.top - its.bottom))); });
  const top = async () => (await bubble.boundingBox())!.y, from = await top(), apart = await gap();
  // The list's glides from here on wait where they are (the test moves them), so the menu is looked at with the
  // message at points of its way the test picks, not at the frames a machine happens to draw.
  await page.evaluate(() => {
    const w = window as typeof window & { held$: Animation[]; holding$: boolean }; w.held$ = []; w.holding$ = true;
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (this: Element, ...args: Parameters<typeof animate>) {
      const animation = animate.apply(this, args);
      if (w.holding$ && this.matches("[data-slot=chat-row-box]")) { w.held$.push(animation); queueMicrotask(() => { animation.pause(); animation.currentTime = 0; }); }
      return animation;
    };
  });
  /** Every held glide at this point of its duration (1: its end), and how many frames until the menu is beside its message again. */
  const at = (point: number) => bubble.evaluate((el, { point, apart }) => new Promise<number>((done) => {
    for (const animation of (window as typeof window & { held$: Animation[] }).held$) {
      if (point >= 1) animation.finish(); else animation.currentTime = point * Number(animation.effect!.getComputedTiming().duration);
    }
    let frames = 0;
    // Read after each frame's work (a message posted in its callback): what that frame showed.
    const after = new MessageChannel();
    after.port1.onmessage = () => {
      const its = document.querySelector("[data-message-menu-content]")!.getBoundingClientRect(), it = el.getBoundingClientRect();
      if (Math.abs(Math.round(Math.min(Math.abs(its.top - it.bottom), Math.abs(it.top - its.bottom))) - apart) <= 2 || frames >= 10) { after.port1.close(); done(frames); } else look();
    };
    const look = () => requestAnimationFrame(() => { frames++; after.port2.postMessage(0); });
    look();
  }), { point, apart });
  answer("Two lines.\n\nOf a reply.");
  await browserExpect(page.locator("article.message.assistant").filter({ hasText: "Of a reply." }).first()).toBeVisible();
  await browserExpect.poll(() => page.evaluate(() => (window as typeof window & { held$: Animation[] }).held$.length)).toBeGreaterThan(0);
  // At the glide's start the message is drawn where it was; halfway, part of the way up: the menu is beside it within
  // a frame of either (it follows the message as drawn, not where the layout has already put it).
  expect(await at(0), "at the start").toBeLessThanOrEqual(1);
  expect(Math.abs(await top() - from)).toBeLessThanOrEqual(2);
  expect(await at(0.5), "halfway").toBeLessThanOrEqual(1);
  const half = await top();
  expect(half).toBeLessThan(from - 2);
  // Let go: at its end, and whatever glides come after, it is up there with its menu.
  await page.evaluate(() => { (window as typeof window & { holding$: boolean }).holding$ = false; });
  expect(await at(1), "at the end").toBeLessThanOrEqual(1);
  await browserExpect.poll(top).toBeLessThan(half - 2);
  expect(await top()).toBeLessThan(from - 20);
  await browserExpect(menu(page)).toBeVisible();
  await browserExpect.poll(gap).toBe(apart);
  // A message taller than the view comes, and the list, following its end, carries this one off the top. (Not a write to
  // the scroll position: the scroller hears that only at the next frame, and a row that comes in before then has it,
  // still following, take the list back to the end before any frame shows the message gone.)
  store.append("dm:owner", { role: "assistant", channel: "telegram", content: Array.from({ length: 24 }, (_, i) => `Later ${i}.`).join("\n\n"), timestamp: Date.now() });
  watchBus.publish({ type: "transcript", ts: Date.now(), sessionKey: "dm:owner", role: "assistant", channel: "telegram", text: "x" });
  await browserExpect(page.getByText("Later 23.")).toBeVisible();
  await browserExpect.poll(() => bubble.evaluate((el) => el.getBoundingClientRect().bottom <= el.closest("[data-slot=message-scroller-viewport]")!.getBoundingClientRect().top)).toBe(true);
  await browserExpect(menu(page)).toHaveCount(0);
});

it("Escape, a touch elsewhere and a scroll close it, and that touch does nothing else", async () => {
  say(["user", "First"], ["assistant", "See [the map](https://example.org/map) here."]);
  const page = await open();
  const bubble = page.locator('[data-slot="user-bubble"]');
  await hold(page, bubble); await browserExpect(menu(page)).toBeVisible();
  await page.keyboard.press("Escape"); await browserExpect(menu(page)).toHaveCount(0);
  await hold(page, bubble); await browserExpect(menu(page)).toBeVisible();
  const composer = await finger(page.locator("header"));
  await composer.send("pointerdown"); await browserExpect(menu(page)).toHaveCount(0); await composer.send("pointercancel");
  await page.waitForTimeout(400);
  const toolbar = page.locator('button[aria-controls="tasks-rail"]');
  await hold(page, bubble); await browserExpect(menu(page)).toBeVisible();
  await toolbar.tap(); await browserExpect(menu(page)).toHaveCount(0);
  await page.waitForTimeout(400);
  await browserExpect(toolbar).toHaveAttribute("aria-pressed", "false");
  await toolbar.tap();
  await browserExpect(toolbar).toHaveAttribute("aria-pressed", "true");
});

it("fits at the top, at the bottom, over a message taller than the screen, and in what a keyboard leaves", async () => {
  say(["user", "Top"], ...Array.from({ length: 8 }, (_, i): ["user" | "assistant", string] => [i % 2 ? "user" : "assistant", `Line ${i}\n\nmore`]), ["assistant", "A long one. ".repeat(400)], ["user", "Last"]);
  const page = await open();
  await hold(page, page.locator('[data-slot="user-bubble"]').last());
  const last = await fits(page), under = (await page.locator('[data-slot="user-bubble"]').last().boundingBox())!;
  expect(last.y + last.height).toBeLessThanOrEqual(under.y);
  await page.keyboard.press("Escape"); await browserExpect(menu(page)).toHaveCount(0);
  const long = page.locator("article.message.assistant").last();
  await long.evaluate((el) => { const list = el.closest("[data-slot=message-scroller-viewport]")!; list.scrollTop += el.getBoundingClientRect().top + el.getBoundingClientRect().height / 2 - innerHeight / 2; });
  for (const y of [120, 330, 560]) {
    await page.waitForTimeout(200);
    await hold(page, long.locator("p"), { x: 80, y });
    const box = await fits(page);
    expect(box.y <= y + 20 && box.y + box.height >= y - 20, `${y}: ${JSON.stringify(box)}`).toBe(true);
    await page.keyboard.press("Escape"); await browserExpect(menu(page)).toHaveCount(0);
  }
  await page.setViewportSize({ width: 390, height: 400 });
  await page.waitForTimeout(300);
  await hold(page, long.locator("p"), { x: 80, y: 180 }); await fits(page);
  await page.keyboard.press("Escape"); await browserExpect(menu(page)).toHaveCount(0);
  await page.locator('[data-slot="message-scroller-viewport"]').evaluate((el) => { el.scrollTop = 0; });
  await page.waitForTimeout(300);
  await hold(page, page.locator('[data-slot="user-bubble"]').first()); await fits(page);
});

it("Select text gives the message's text back to the reader, all of it selected, until a touch elsewhere", async () => {
  say(["assistant", "Yes. Leave at nine."], ["user", '[replying to: "Yes. Leave at nine."] Which gate?']);
  const page = await open();
  const article = page.locator("article.message.user"), bubble = article.locator('[data-slot="user-bubble"]');
  const selectable = () => bubble.evaluate((el) => { const s = getComputedStyle(el); return s.webkitUserSelect || s.userSelect; });
  expect(await selectable()).toBe("none");
  await hold(page, bubble);
  await menu(page).getByRole("menuitem", { name: "Select text" }).click();
  await browserExpect.poll(() => page.evaluate(() => getSelection()!.toString().trim())).toBe("Which gate?");
  await browserExpect.poll(selectable).not.toBe("none");
  // Held again, it is the browser's to select with.
  await hold(page, bubble); await browserExpect(menu(page)).toHaveCount(0);
  const away = await finger(page.locator("article.message.assistant p"));
  await away.send("pointerdown"); await away.send("pointerup");
  await browserExpect.poll(() => page.evaluate(() => getSelection()!.toString())).toBe("");
  expect(await selectable()).toBe("none");
});

it("Select text takes every stretch of a reply and none of the steps between; what the turn left behind opens no menu", async () => {
  const t = Date.now() - 60_000, line = (role: string, content: object, at: number) => JSON.stringify({ type: role, isSidechain: false, timestamp: new Date(at).toISOString(), message: { role, content: [content] } }) + "\n";
  store.setSdkSessionId("dm:owner", "sdk-parts");
  store.append("dm:owner", { role: "user", channel: "web", content: "Look it up.", timestamp: t });
  store.append("dm:owner", { role: "assistant", channel: "web", content: "Looking now.\n\nIt opens at nine.\n\nBring water.", timestamp: t + 9_000,
    said: [{ start: 0, at: t + 1_000 }, { start: 14, at: t + 3_000 }, { start: 33, at: t + 8_000 }] });
  mkdirSync(mockConfig.sdkSessionsDir, { recursive: true });
  const call = (id: string, name: string, input: object, out: string, at: number) => line("assistant", { type: "tool_use", id, name, input }, at) + line("user", { type: "tool_result", tool_use_id: id, content: out }, at + 100);
  writeFileSync(resolve(mockConfig.sdkSessionsDir, "sdk-parts.jsonl"), line("assistant", { type: "text", text: "Looking now." }, t + 1_000)
    + call("b1", "Bash", { command: "true", description: "Read the hours" }, "ok", t + 2_000) + line("assistant", { type: "text", text: "It opens at nine." }, t + 3_000)
    + call("b2", "Bash", { command: "true", description: "Check the weather" }, "ok", t + 4_000)
    + call("a1", "mcp__tomo-internal__todo_add", { title: "Pack a bag", next: "look", waiting_on: "me", review_in: "1d" }, "Added t-1 Pack a bag · next: look · waiting on me · review Nov 15", t + 5_000)
    + line("assistant", { type: "text", text: "Bring water." }, t + 8_000));
  const page = await open();
  const article = page.locator("article.message.assistant"), steps = article.locator("[data-slot=turn-block]");
  await browserExpect(steps).toHaveCount(2);
  await browserExpect(steps.first()).toContainText("Read the hours");
  const selected = () => page.evaluate(() => getSelection()!.toString().split("\n").map((l) => l.trim()).filter(Boolean));
  for (const held of [0, 2]) {
    await hold(page, article.locator(".markdown").nth(held));
    await menu(page).getByRole("menuitem", { name: "Select text" }).click();
    await browserExpect.poll(selected).toEqual(["Looking now.", "It opens at nine.", "Bring water."]);
    await page.keyboard.press("Escape");
    await browserExpect.poll(selected).toEqual([]);
  }
  const style = (target: Locator) => target.evaluate((el) => { const s = getComputedStyle(el); return s.webkitUserSelect || s.userSelect; });
  expect(await style(steps.first())).toBe("text");
  const left = page.locator("[data-slot=left-behind] li");
  await browserExpect(left).toContainText("Pack a bag");
  const nothing = async (target: Locator) => { await hold(page, target); await browserExpect(menu(page)).toHaveCount(0); await browserExpect(page.locator("article[data-held]")).toHaveCount(0); };
  await nothing(steps.first());
  await nothing(left.getByRole("button").first());
  await left.getByRole("button").first().click();
  const card = left.locator("[data-slot=left-body]");
  await browserExpect(card).toBeVisible();
  await nothing(card);
  expect(await style(card)).not.toBe("none");
});

it("an address in a sentence is the browser's; code adds Copy code; a link's card adds Copy link and Open link", async () => {
  say(["assistant", "See [the map](https://example.org/map).\n\n```sh\nnpm test\n```"], ["user", "Shall we? https://example.org/walks"]);
  const page = await open();
  await hold(page, page.getByRole("link", { name: "the map" }));
  await browserExpect(menu(page)).toHaveCount(0);
  await hold(page, page.locator('[data-slot="code-block"] pre'));
  await menu(page).getByRole("menuitem", { name: "Copy code" }).click();
  await browserExpect.poll(() => copied(page)).toEqual(["npm test"]);
  await browserExpect(menu(page)).toHaveCount(0);
  const card = page.locator("[data-link-card] a").last();
  await browserExpect(card).toBeVisible();
  await hold(page, card);
  await browserExpect(menu(page).getByRole("menuitem")).toHaveText(["Reply", "Copy", "Select text", "Copy link", "Open link"]);
  await menu(page).getByRole("menuitem", { name: "Open link" }).click();
  expect(await page.evaluate(() => (window as typeof window & { opened: string[] }).opened)).toEqual(["https://example.org/walks"]);
});

it("a file sent alone has nothing to select; opened over the page, its text is the browser's to select, and holding it opens nothing", async () => {
  const dir = resolve(mockConfig.workspaceDir, "memory", "incoming-files", "2026-12-09"), path = resolve(dir, "101112_web_owner_dddd0001_notes.md");
  mkdirSync(dir, { recursive: true }); writeFileSync(path, "Bring water.");
  say(["user", `[Sent a file: notes.md (text/markdown, 12 B) saved to ${path}. Contents not attached to this message — open the path if you need them.]`]);
  const page = await open();
  const card = page.locator("[data-file-card]").getByRole("button").first();
  await hold(page, card);
  await browserExpect(menu(page).getByRole("menuitem", { name: "Select text" })).toHaveCount(0);
  await browserExpect(menu(page).getByRole("menuitem", { name: "Reply" })).toBeVisible();
  await page.keyboard.press("Escape"); await browserExpect(menu(page)).toHaveCount(0);
  await card.click();
  const words = page.locator("[data-file-preview]").getByText("Bring water.");
  await browserExpect(words).toBeVisible();
  expect(await words.evaluate((el) => { const s = getComputedStyle(el.closest("[role=dialog]")!); return s.webkitUserSelect || s.userSelect; })).toBe("text");
  await hold(page, words);
  await browserExpect(menu(page)).toHaveCount(0);
});

it("with a pointer that hovers the buttons show as ever, a right click is the browser's, and a held finger works too", async () => {
  say(["user", "Shall we go on Saturday?"]);
  const page = await open({ viewport: { width: 1280, height: 800 } });
  const article = page.locator("article.message.user"), bar = article.getByRole("toolbar"), bubble = article.locator('[data-slot="user-bubble"]');
  await bubble.hover();
  await browserExpect.poll(() => bar.evaluate((el) => getComputedStyle(el).opacity)).toBe("1");
  expect(await bubble.evaluate((el) => { const s = getComputedStyle(el); return s.webkitUserSelect || s.userSelect; })).not.toBe("none");
  const taken = (type: string) => bubble.evaluate((el, pointerType) => {
    el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, isPrimary: true, pointerType, button: pointerType === "mouse" ? 2 : 0 }));
    return !el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 900, clientY: 300 }));
  }, type);
  expect(await taken("mouse")).toBe(false);
  await browserExpect(menu(page)).toHaveCount(0);
  // Windows and Android send one for the hold: ours opens in its place.
  expect(await taken("touch")).toBe(true);
  await browserExpect(menu(page)).toBeVisible();
});

it("a mouse on a touch screen has the buttons and the text to select; a finger there has the menu", async () => {
  say(["user", "Shall we go on Saturday?"], ["assistant", "Yes. Leave at nine."]);
  const page = await open();
  expect(await page.evaluate(() => matchMedia("(hover: none)").matches)).toBe(true);
  for (const role of ["user", "assistant"]) {
    const article = page.locator(`article.message.${role}`), bar = article.getByRole("toolbar"), words = article.locator(".markdown, [data-slot=user-bubble]").first();
    const look = () => bar.evaluate((el) => ({ shown: getComputedStyle(el).opacity === "1" && el.getBoundingClientRect().width > 60 }));
    const select = () => words.evaluate((el) => { const s = getComputedStyle(el); return s.webkitUserSelect || s.userSelect; });
    const at = (await words.boundingBox())!, tall = (await article.boundingBox())!.height;
    await page.mouse.move(at.x + 5, at.y + 5);
    await browserExpect.poll(look).toEqual({ shown: true });
    expect(await select()).not.toBe("none");
    expect((await article.boundingBox())!.height).toBe(tall);
    await page.mouse.move(2, 2);
    await browserExpect.poll(look).toEqual({ shown: false });
    await words.dispatchEvent("pointerover", { pointerType: "touch", isPrimary: true, pointerId: 7 });
    expect(await select()).toBe("none");
    expect(await bar.evaluate((el) => el.getBoundingClientRect().width)).toBe(1);
    await hold(page, words); await browserExpect(menu(page)).toBeVisible();
    await page.keyboard.press("Escape"); await browserExpect(menu(page)).toHaveCount(0);
  }
});

it("the keyboard still reaches the three buttons on a touch screen, and sees them", async () => {
  say(["assistant", "Yes. Leave at nine."]);
  const page = await open();
  const reply = page.locator("article.message.assistant").getByRole("button", { name: "Reply" });
  await reply.focus();
  expect((await reply.boundingBox())!.width).toBeGreaterThan(20);
  await page.keyboard.press("Enter");
  await browserExpect(page.getByTestId("reply-strip")).toContainText("Leave at nine");
});

it.skipIf(safari)("a real touch: held, it opens the menu and selects nothing, and letting go chooses nothing; dragged, it scrolls; one that stops the glide opens nothing", async () => {
  say(...Array.from({ length: 40 }, (_, i): ["user" | "assistant", string] => [i % 2 ? "user" : "assistant", `Line ${i}\n\n${"and some more words ".repeat(8)}`]));
  const page = await open({ ...IPHONE_14, reducedMotion: "no-preference" }, (page) => page.clock.install());
  const cdp = await page.context().newCDPSession(page);
  const touch = (type: "touchStart" | "touchMove" | "touchEnd", y = 0) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x: 120, y }] });
  const list = page.locator('[data-slot="message-scroller-viewport"]'), top = () => list.evaluate((el) => el.scrollTop);
  // The list is still filling and scrolling to its end when the page connects: a finger down then is on a row that moves away.
  await browserExpect(page.getByText("Line 39")).toBeVisible();
  await browserExpect.poll(() => list.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(2);
  await touch("touchStart", 300); await page.waitForTimeout(900); // wait-ok: the gesture itself: a touch held past the long press
  await browserExpect(menu(page)).toBeVisible();
  await touch("touchEnd"); await page.waitForTimeout(300); // wait-ok: a window in which the menu must stay
  await browserExpect(menu(page)).toBeVisible();
  expect(await page.evaluate(() => getSelection()!.toString())).toBe("");
  // A drag closes it and scrolls the list.
  const before = await top();
  await touch("touchStart", 60);
  await browserExpect(menu(page)).toHaveCount(0);
  await touch("touchEnd"); await page.waitForTimeout(500);
  // A glide and a long press are timed on the page's clock (web/src/long-press.ts), held still from here: the touch
  // that stops the glide lands on its last moment. With the clock running it came a round trip of the test's after
  // the drag, and this drag's glide is short (a quarter of a second, or none when its last move came late): on a
  // loaded runner it found the list still, where a held finger rightly opens the menu.
  await page.clock.pauseAt(await page.evaluate(() => Date.now()) + 1_000);
  // Time passes for the page (past its long press, 450 ms), then for the browser, whose own long press is on its time.
  const pass = async (ms: number) => { await page.clock.runFor(ms); await page.waitForTimeout(ms); }; // wait-ok: the gesture itself: a touch held past the long press, or a window in which no menu may open
  await touch("touchStart", 200);
  for (let y = 210; y <= 420; y += 15) { await touch("touchMove", y); await page.waitForTimeout(8); } // wait-ok: the gesture itself: the pace of a finger moving
  await touch("touchEnd");
  expect(await top()).toBeLessThan(before - 100);
  await touch("touchStart", 300); await pass(700); await touch("touchEnd");
  await browserExpect(menu(page)).toHaveCount(0);
  await pass(300);
  await touch("touchStart", 300); await pass(700); await touch("touchEnd");
  await browserExpect(menu(page)).toBeVisible();
});
