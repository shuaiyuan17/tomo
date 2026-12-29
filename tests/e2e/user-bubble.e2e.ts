import { afterEach, beforeAll, afterAll, expect, it, vi } from "vitest";
import { chromium, webkit, expect as browserExpect, type Browser, type Page } from "@playwright/test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { SessionStore, mockConfig } from "../helpers/agent-harness.js";
import { url, useChatPage } from "./chat-harness.js";
import { solidPng } from "../helpers/png.js";

/** The owner's bubbles: even on both sides, as wide as their longest line. CHAT_MOTION_BROWSER=webkit runs them in the engine Safari uses. */
useChatPage();
let engine: Browser;
beforeAll(async () => { engine = await (process.env.CHAT_MOTION_BROWSER === "webkit" ? webkit : chromium).launch(); });
afterAll(async () => { await engine?.close(); });
afterEach(async () => { await Promise.all(engine.contexts().map((context) => context.close())); });

const TEXTS = [
  "不卡 没事", "好", "🎉",
  "这个周末要是天气好的话我们早一点出发，先去海边走走，中午在镇上找个地方吃饭，下午看时间再决定要不要去灯塔那边，太晚就直接回来。",
  "ok 发现个很小的问题，safari下 当有一个文件比如markdown在浏览时，hover over扫过文件列表时 文件列表会抖，markdown里表格也会 chrome没抖",
  "Could you double-check the reservation for Saturday and let me know whether the confirmation actually went through?",
  `See example.org${"/a-long-path".repeat(12)} first`,
  '[replying to: "Here is what I would pack for the weekend, sorted by day."] 第二天可以再松一点',
];

async function open(options: Parameters<Browser["newPage"]>[0]): Promise<Page> {
  const store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
  TEXTS.forEach((content, i) => store.append("dm:owner", { role: "user", channel: "web", content, timestamp: Date.now() - (60 - i) * 60_000 }));
  const page = await engine.newPage(options);
  // Every width a bubble is painted at, frame by frame.
  await page.addInitScript(() => {
    const w = window as typeof window & { widths$: Map<Element, Set<number>> }; w.widths$ = new Map();
    // From a message posted in the frame's callback: after its resize observers, so what it painted. Only the
    // bubbles that were there in the callback: one that came between the two has not been in a frame yet.
    const painted = new MessageChannel(); let shown: Element[] = [];
    painted.port1.onmessage = () => {
      for (const el of shown) if (el.isConnected) w.widths$.set(el, (w.widths$.get(el) ?? new Set()).add(el.getBoundingClientRect().width));
      frame();
    };
    const frame = () => requestAnimationFrame(() => { shown = [...document.querySelectorAll('[data-slot="user-bubble"]')]; painted.port2.postMessage(0); });
    frame();
  });
  await page.goto(`${url}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}`);
  await browserExpect(page.locator('[data-slot="user-bubble"]')).toHaveCount(TEXTS.length);
  return page;
}

/** Two frames painted at this width: a rect read before the first is of a layout nobody saw, its observers still to run. */
const painted = (page: Page, width: number) => page.waitForFunction((want) => innerWidth === want && new Promise<boolean>((done) => {
  const channel = new MessageChannel(); let left = 2;
  const frame = () => requestAnimationFrame(() => channel.port2.postMessage(0));
  channel.port1.onmessage = () => { if (--left) frame(); else done(true); };
  frame();
}), width);

/** Each bubble's room left and right of its text, and its height beside what it would have unfitted. */
const measure = (page: Page) => page.locator('[data-slot="user-bubble"]').evaluateAll((all) => all.map((el) => {
  const box = el as HTMLElement, range = document.createRange(), texts = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
  let left = Infinity, right = -Infinity;
  for (let node = texts.nextNode(); node; node = texts.nextNode()) {
    if (!node.nodeValue?.trim() || node.parentElement!.closest(".sr-only")) continue;
    range.selectNodeContents(node);
    const r = range.getBoundingClientRect(); left = Math.min(left, r.left); right = Math.max(right, r.right);
  }
  const b = box.getBoundingClientRect(), width = box.style.width;
  box.style.width = ""; const free = box.getBoundingClientRect().height; box.style.width = width;
  return { text: box.textContent!.slice(0, 12), uneven: Math.abs((left - b.left) - (b.right - right)), refolded: b.height - free };
}));

for (const [where, viewport] of [["a desktop", { width: 1280, height: 900 }], ["a phone", { width: 390, height: 844 }]] as const) {
  it(`on ${where}, every bubble has the same room on both sides of its longest line, breaks no line anew for it, and keeps up with the window`, async () => {
    const page = await open({ viewport });
    const even = async () => { for (const row of await measure(page)) { expect(row.uneven, row.text).toBeLessThan(1.1); expect(Math.abs(row.refolded), row.text).toBeLessThan(0.01); } };
    for (const width of [viewport.width, viewport.width === 1280 ? 700 : 340, viewport.width]) {
      await page.setViewportSize({ width, height: 844 });
      await painted(page, width);
      await even();
    }
  });
}

it("a reply on a phone zoomed far in is as wide as its longest line shown, not as the label only a screen reader has", async () => {
  const store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
  const page = await open({ viewport: { width: 1280, height: 900 } });
  store.append("dm:owner", { role: "user", channel: "web", content: '[replying to: "hi"] twelve twenty', timestamp: Date.now() });
  await page.reload();
  const bubbles = page.locator('[data-slot="user-bubble"]');
  await browserExpect(bubbles).toHaveCount(TEXTS.length + 1);
  await page.setViewportSize({ width: 160, height: 800 });
  await painted(page, 160);
  const label = await bubbles.last().locator(".sr-only").evaluate((el) => { const range = document.createRange(); range.selectNodeContents(el); return range.getBoundingClientRect().right; });
  const shown = await bubbles.last().getByText("twelve twenty").evaluate((el) => { const range = document.createRange(); range.selectNodeContents(el); return range.getBoundingClientRect().right; });
  expect(label).toBeGreaterThan(shown + 10);
  expect((await measure(page)).at(-1)!.uneven).toBeLessThan(1.1);
});

it("a history's bubbles are painted at one width from the first frame", async () => {
  const page = await open({ viewport: { width: 1280, height: 900 } });
  await page.waitForTimeout(500); // wait-ok: the time over which the widths are sampled
  const widths = await page.evaluate(() => [...(window as typeof window & { widths$: Map<Element, Set<number>> }).widths$.values()].map((seen) => seen.size));
  expect(widths).toHaveLength(TEXTS.length);
  expect(Math.max(...widths)).toBe(1);
});

it("fonts that come in late have every bubble measured again, one whose row keeps its size too", async () => {
  const page = await open({ viewport: { width: 1280, height: 900 } });
  await painted(page, 1280);
  // Another font in the bubble, as a late one swaps in: narrower or wider lines, the row no taller.
  const fitted = await page.locator('[data-slot="user-bubble"]').nth(3).evaluate((el: HTMLElement) => el.style.width);
  expect(fitted).not.toBe("");
  await page.locator('[data-slot="user-bubble"]').evaluateAll((all) => { for (const el of all) (el as HTMLElement).style.letterSpacing = "-0.4px"; });
  await painted(page, 1280);
  const uneven = (await measure(page)).map((row) => row.uneven);
  expect(Math.max(...uneven)).toBeGreaterThan(5);
  // One of the page's own that nothing here has used yet.
  expect(await page.evaluate(async () => (await document.fonts.load('italic 600 16px "Source Serif 4"')).length)).toBe(1);
  await painted(page, 1280);
  for (const row of await measure(page)) expect(row.uneven, row.text).toBeLessThan(1.5);
});

it("pictures have no frame: one keeps its shape, several are a full rectangle of squares before any has loaded", async () => {
  const dir = resolve(mockConfig.workspaceDir, "memory", "incoming-images", "2026-12-09");
  mkdirSync(dir, { recursive: true });
  const files = Array.from({ length: 5 }, (_, i) => { const file = resolve(dir, `20541${i}_web_owner_dddd000${i}.png`); writeFileSync(file, solidPng(300 + i * 90, 260)); return file; });
  const store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
  store.append("dm:owner", { role: "user", channel: "web", content: `[Sent an image, saved to: ${files[4]}]`, timestamp: Date.now() - 90 * 60_000 });
  store.append("dm:owner", { role: "user", channel: "web", content: `[Sent 5 images, saved to: ${files.join(", ")}] which one?`, timestamp: Date.now() - 80 * 60_000 });
  const page = await engine.newPage({ viewport: { width: 1280, height: 900 } });
  let serve!: () => void; const held = new Promise<void>((done) => { serve = done; });
  await page.route("**/media?path=*", async (route) => { await held; await route.continue(); });
  await page.goto(`${url}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}`);
  const several = page.locator('[data-slot="user-pictures"]').nth(1);
  await browserExpect(several.getByRole("button")).toHaveCount(5);
  const size = () => several.evaluate((el) => {
    const all = el.getBoundingClientRect(), tiles = [...el.children].map((t) => t.getBoundingClientRect());
    return { height: Math.round(all.height), square: tiles.every((t) => Math.abs(t.width - t.height) < 1), full: Math.abs(tiles[1]!.right - all.right) < 1 && Math.abs(tiles[4]!.right - all.right) < 1 };
  });
  const one = page.locator('[data-slot="user-pictures"]').first().getByRole("button"), room = () => one.evaluate((el) => { const r = el.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)]; });
  expect(await room()).toEqual([280, 110]);
  const before = await size();
  expect(before).toMatchObject({ square: true, full: true });
  serve();
  await browserExpect(several.locator("[data-loaded=true]")).toHaveCount(5);
  expect(await size()).toEqual(before);
  await browserExpect(one).toHaveAttribute("data-loaded", "true");
  expect(await room()).toEqual([280, 110]);
  expect(await one.evaluate((el) => { const s = getComputedStyle(el); return [s.borderTopWidth, s.boxShadow, s.backgroundColor]; })).toEqual(["0px", "none", "rgba(0, 0, 0, 0)"]);
});
