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

import { Agent, MockChannel, SessionStore, installAgentTestHooks, mockConfig } from "../helpers/agent-harness.js";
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
  url = `http://127.0.0.1:${supervisor.status().port}`;
  token = readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim();
});
afterEach(async () => { await Promise.all(browser?.contexts().map((context) => context.close()) ?? []); await agent.stop(); });

const say = (...lines: Array<["user" | "assistant", string]>) => lines.forEach(([role, content], i) =>
  store.append("dm:owner", { role, channel: "web", content, timestamp: Date.now() - (lines.length - i) * 60_000 }));

async function open(options: BrowserContextOptions = IPHONE_14): Promise<Page> {
  const page = await browser.newPage({ reducedMotion: "reduce", ...options });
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
  await touch.send("pointerdown"); await page.waitForTimeout(520); await touch.send("pointerup");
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
  const none = async () => { await page.waitForTimeout(600); await browserExpect(menu(page)).toHaveCount(0); expect(await page.locator("article[data-held]").count()).toBe(0); };
  const touch = await finger(words);
  await touch.send("pointerdown"); await page.waitForTimeout(150); await touch.send("pointerup"); await none();
  await touch.send("pointerdown"); await page.waitForTimeout(100); await touch.send("pointermove", 0, 14); await none();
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
  const page = await open({ ...IPHONE_14, reducedMotion: "no-preference" });
  const cdp = await page.context().newCDPSession(page);
  const touch = (type: "touchStart" | "touchMove" | "touchEnd", y = 0) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x: 120, y }] });
  const list = page.locator('[data-slot="message-scroller-viewport"]'), top = () => list.evaluate((el) => el.scrollTop);
  await touch("touchStart", 300); await page.waitForTimeout(900);
  await browserExpect(menu(page)).toBeVisible();
  await touch("touchEnd"); await page.waitForTimeout(300);
  await browserExpect(menu(page)).toBeVisible();
  expect(await page.evaluate(() => getSelection()!.toString())).toBe("");
  // A drag closes it and scrolls the list.
  const before = await top();
  await touch("touchStart", 60);
  await browserExpect(menu(page)).toHaveCount(0);
  await touch("touchEnd"); await page.waitForTimeout(500);
  await touch("touchStart", 200);
  for (let y = 210; y <= 420; y += 15) { await touch("touchMove", y); await page.waitForTimeout(8); }
  await touch("touchEnd");
  expect(await top()).toBeLessThan(before - 100);
  await touch("touchStart", 300); await page.waitForTimeout(700); await touch("touchEnd");
  await browserExpect(menu(page)).toHaveCount(0);
  await page.waitForTimeout(300);
  await touch("touchStart", 300); await page.waitForTimeout(700); await touch("touchEnd");
  await browserExpect(menu(page)).toBeVisible();
});
