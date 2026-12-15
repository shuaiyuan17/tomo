import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chromium, expect as browserExpect, type Browser, type Page } from "@playwright/test";
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, installAgentTestHooks, mockConfig } from "../helpers/agent-harness.js";
import { WebChannel } from "../../src/channels/web.js";
import { WebSupervisor } from "../../src/web/supervisor.js";
import { watchBus } from "../../src/watch/bus.js";
import { SessionStore } from "../../src/sessions/store.js";
import { groupMemoryDir } from "../../src/workspace/memory-index.js";

/**
 * The Memory page in sections (web/src/study-memory.tsx) over the real server. Set MEMORY_SHOTS
 * to a folder to also save wide and phone screenshots of it (for review; nothing compares them).
 */
installAgentTestHooks();
let agent: Agent;
let browser: Browser;
const SHOTS = process.env.MEMORY_SHOTS;
const DAY = 86_400_000;
beforeEach(() => {
  watchBus.reset();
  mockConfig.identities = [{ name: "owner", channels: { telegram: "test-owner" }, replyPolicy: "last-active" }];
});
afterEach(async () => { await browser?.close(); await agent?.stop(); });

const mem = () => resolve(mockConfig.workspaceDir, "memory");
function put(path: string, text: string, daysAgo = 0) {
  const full = resolve(mem(), path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, text);
  const at = (Date.now() - daysAgo * DAY) / 1000;
  utimesSync(full, at, at);
}
const topic = (description: string, body: string) => `---\ndescription: ${description}\n---\n${body}`;
const person = (fields: string, notes: string) => `---\n${fields}\n---\n${notes}\n`;

/** Made-up memory in the shape the page sorts: nobody here is real. */
function seed() {
  mockConfig.owner = { name: "owner", displayName: "Alex Chen", telegram: ["test-owner"], imessage: [] };
  put("MEMORY.md", "# Memory\n\n住在西雅图，早上喝手冲；讨厌红眼航班，订座位选过道。\n周三晚上固定打球，不要安排事情。\n- [私密](private/notes.md)\n- [咖啡](coffee.md)\n", 1);
  put("private/notes.md", "PRIVATE-NEEDLE");
  put("people/alex.md", person("name: Alex Chen\naliases: 阿晨, Alex\ntimezone: America/Los_Angeles\ntelegram: 1000001\nimessage: alex@example.com", "这是我。"), 3);
  put("people/xiaoman.md", person("name: 林小满\naliases: 小满, Mandy\ntimezone: Asia/Shanghai\nimessage: xm@example.com", "大学同学，养了一只柯基叫年糕。"), 5);
  put("people/mika.md", person("name: Mika Tanaka\naliases: 美香\ntimezone: Asia/Tokyo\ntelegram: 1000002\nimessage: mika@example.com", "徒步搭子；不吃香菜。"), 8);
  put("people/zhou.md", person("name: 老周\naliases: 周哥, Joe\ntimezone: America/Los_Angeles\nimessage: zhou@example.com", "邻居，周末常一起打球。"), 9);
  put("people/priya.md", person("name: Priya Nair\ntimezone: Asia/Kolkatta\ntelegram: 1000003", "读书会的组织者。"), 12);
  put("people/shu.md", person("name: 阿树\naliases: Shu\ntimezone: Europe/London", "还没绑定任何聊天账号。"), 20);
  const hiking = "imessage:any;+;hike-chat-0001"; const books = "telegram:-1004417731";
  const store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir);
  store.touchSession(hiking); store.setChatTitle(hiking, "周末徒步群");
  store.touchSession(books); store.setChatTitle(books, "读书会 · 十二月");
  put(`${groupMemoryDir(hiking)}/notes.md`, "# 徒步群\n\n- 2026-12-13 [said] 下次去 Rattlesnake Ledge。\n", 0);
  put(`${groupMemoryDir(hiking)}/gear.md`, "# 装备\n", 2);
  put(`${groupMemoryDir(books)}/notes.md`, "# 读书会\n\n- 十二月读 Piranesi。\n", 3);
  put("groups/imessage_any___9be0c51cf/notes.md", "# 旧群\n", 60);
  put("coffee.md", topic("手冲参数和在喝的豆子；调参数或买豆前读。", "# 咖啡\n\n## 在喝的豆子\n\n- 2026-12-14 [said] 新开一包埃塞水洗，烘焙日 12/05，养到 12/15 再开始冲。\n- 2026-12-02 [said] 肯尼亚那包喝完了，酸度偏高，不回购。\n- 2026-11-20 [inferred] 下周去店里试新到的瑰夏。\n\n## 参数\n\n- 2026-12-14 [said] V60：15g 粉、240g 水、92°C，三段注水，总时间 2:30。\n- 2026-10-08 [from:group] 小满说冰手冲粉水比改成 1:10 更好。\n"), 0);
  put("travel.md", topic("出行偏好和已订的行程；计划或改行程时读。", "# 出行\n"), 1);
  put("food-spots.md", topic("吃过的店和评分；推荐餐厅前读。", "# 吃\n"), 2);
  put("setup.md", topic("这台机器上 tomo 的配置和已知的坑。", "# Setup\n"), 4);
  put("gift-ideas.md", topic("给朋友的礼物点子，按人分。", "# 礼物\n"), 6);
  put("ideas.md", "# 想法\n\n- 一些还没整理的点子。\n", 14);
  put("projects/README.md", topic("各项目的设计稿和一句话状态。", "# Projects\n"), 30);
  for (const [name, days] of [["garden.md", 0], ["bike.md", 5], ["kitchen.md", 9]] as const) put(`projects/${name}`, topic(`${name.replace(".md", "")} 的进展。`, "# x\n"), days);
  put("sop/README.md", topic("可重复的流程，一件事一个文件；做之前先读。", "# SOP\n"), 5);
  put("sop/release.md", topic("发版步骤。", "# 发版\n"), 5);
  put("technote/sqlite.md", "# SQLite\n", 13);
  for (let i = 0; i < 12; i++) {
    const d = new Date(Date.UTC(2026, 11, 14 - i)).toISOString().slice(0, 10);
    put(`journal/${d}.md`, `# ${d}\n\n今天的流水账。\n`, i);
  }
  put("archive/old-plan.md", "# 旧计划\n", 90);
  put("rabbit-holes/fonts/notes.md", "# 字体\n", 40);
}

async function open(viewport: { width: number; height: number }, hash: string): Promise<{ page: Page; url: string }> {
  agent = new Agent();
  const channel = new WebChannel(mockConfig.owner, undefined, { stop: (key) => agent.stopTurn(key) });
  const supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0 });
  channel.attach(supervisor); agent.addChannel(channel); agent.addChannel(new MockChannel("telegram"));
  await channel.start();
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport, locale: "zh-CN", timezoneId: "America/Los_Angeles", deviceScaleFactor: viewport.width < 600 ? 2 : 1, reducedMotion: "reduce" });
  const page = await context.newPage();
  const url = `http://127.0.0.1:${supervisor.status().port}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}`;
  await page.goto(`${url}${hash}`);
  return { page, url };
}

/** The whole Study panel, however tall: the panel scrolls, not the page, so it is shot by growing the window to fit. */
async function shoot(page: Page, name: string, width: number) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  const height = await page.locator("#study [role=tabpanel]").evaluate((panel) => panel.scrollHeight + panel.getBoundingClientRect().top + 8);
  await page.setViewportSize({ width, height: Math.max(700, Math.ceil(height)) });
  await page.waitForTimeout(250);
  await page.screenshot({ path: resolve(SHOTS, `${name}.png`) });
}

it("sorts memory into sections, opens a file beside its section, and Back returns to the page", async () => {
  seed();
  const { page } = await open({ width: 1440, height: 900 }, "#study/memory");
  const home = page.locator("[data-memory-home]");
  await home.waitFor();
  await browserExpect(page.locator("[data-memory-core]")).toContainText("MEMORY.md");
  await browserExpect(page.locator("[data-memory-core]")).not.toContainText("](");
  await browserExpect(page.locator('[data-memory-person="people/alex.md"]')).toContainText("这是你自己的人物卡");
  await browserExpect(page.locator('[data-memory-section="people"]')).toContainText("林小满");
  await browserExpect(page.locator('[data-memory-section="people"]')).toContainText("时区写错了");
  await browserExpect(page.locator('[data-memory-section="groups"]')).toContainText("周末徒步群");
  await browserExpect(page.locator('[data-memory-section="groups"]')).toContainText("找不到这个群的会话");
  await browserExpect(page.locator('[data-memory-section="folders"]')).toContainText("technote/");
  await browserExpect(page.locator('[data-memory-section="journals"]')).toContainText("12 篇");
  const text = await page.locator("#study").textContent();
  expect(text).not.toContain("PRIVATE-NEEDLE");
  expect(text).not.toMatch(/1000001|alex@example\.com/);
  await shoot(page, "memory-wide", 1440);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.locator('[data-memory-section="topics"]').getByRole("button", { name: /coffee\.md/ }).click();
  const file = page.locator('[data-memory-file="coffee.md"]');
  await browserExpect(file).toContainText("手冲参数和在喝的豆子");
  await browserExpect(file.locator(".memory-source").first()).toHaveText("said");
  await browserExpect(page.locator("[data-memory-side]")).toContainText("travel.md");
  expect(page.url()).toContain("#study/memory/coffee.md");
  await shoot(page, "memory-file-wide", 1440);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goBack();
  await home.waitFor();
  await page.locator('[data-memory-section="folders"]').getByRole("button", { name: /projects\// }).click();
  await browserExpect(page.locator('[data-memory-folder="projects"]')).toContainText("garden.md");
  // Every place is a hash: the browser's Back walks the page, the back arrow too.
  expect(page.url()).toContain("#study/memory/~dprojects%2F");
  await page.getByRole("button", { name: /garden\.md/ }).click();
  await page.locator('[data-memory-file="projects/garden.md"]').waitFor();
  await page.getByRole("button", { name: "返回" }).click();
  await page.locator('[data-memory-folder="projects"]').waitFor();
  await page.goBack();
  await page.locator('[data-memory-file="projects/garden.md"]').waitFor();
  await page.goto(page.url().replace(/#.*$/, "#study/memory/~dprojects%2F"));
  await page.goBack();
  await page.locator('[data-memory-file="projects/garden.md"]').waitFor();
});

it("on a phone: one column, the reader without its section beside it", async () => {
  seed();
  const { page } = await open({ width: 390, height: 844 }, "#study/memory");
  await page.locator("[data-memory-home]").waitFor();
  await shoot(page, "memory-phone", 390);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('[data-memory-section="topics"]').getByRole("button", { name: /coffee\.md/ }).click();
  await page.locator('[data-memory-file="coffee.md"]').waitFor();
  await browserExpect(page.locator("[data-memory-side]")).toBeHidden();
  await shoot(page, "memory-file-phone", 390);
});

it("an old link to a file still opens it, and the file tree keeps a long name inside its card", async () => {
  const long = "083000_telegram_test-owner_a-rather-long-attachment-name.pdf.md";
  put("MEMORY.md", "# Memory\n");
  put(`incoming-files/2026-11-13/${long}`, "# A file\n");
  const { page } = await open({ width: 390, height: 844 }, "#study/memory/MEMORY.md");
  await page.locator('[data-memory-file="MEMORY.md"]').waitFor();
  await page.goto(page.url().replace(/#.*$/, "#study/memory"));
  await page.getByRole("button", { name: /文件树/ }).click();
  const tree = page.locator("[data-memory-tree]");
  const row = tree.getByRole("button", { name: long });
  const box = await row.evaluate((button) => {
    const card = button.closest("[data-memory-tree]")!.getBoundingClientRect();
    const name = button.lastElementChild as HTMLElement;
    return { inside: button.getBoundingClientRect().right <= card.right - 1, cut: name.scrollWidth > name.clientWidth, ellipsis: getComputedStyle(name).textOverflow, title: name.title };
  });
  expect(box).toEqual({ inside: true, cut: true, ellipsis: "ellipsis", title: long });
  await row.click();
  await page.locator(`[data-memory-file="incoming-files/2026-11-13/${long}"]`).waitFor();
});
