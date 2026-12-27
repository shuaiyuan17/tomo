import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chromium, expect as browserExpect, type Browser, type Page } from "@playwright/test";
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, installAgentTestHooks, mockConfig } from "../helpers/agent-harness.js";
import { animationsDone } from "../helpers/e2e-box.js";
import { webPort } from "../helpers/e2e-web.js";
import { WebChannel } from "../../src/channels/web.js";
import { WebSupervisor } from "../../src/web/supervisor.js";
import { watchBus } from "../../src/watch/bus.js";
import { SessionStore } from "../../src/sessions/store.js";
import { groupMemoryDir } from "../../src/workspace/memory-index.js";
import { openTomoDb } from "../../src/db/index.js";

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
  // The loop: two lines of coffee.md written today, a finding on another, one on a group's notes, and private ones that never show.
  mkdirSync(dirname(mockConfig.dbPath), { recursive: true });
  const db = openTomoDb(mockConfig.dbPath);
  const now = Date.now();
  const write = (at: number, origin: string, path: string, added: string, verified = "unverified") => db.run(
    "INSERT INTO memory_writes (at, origin, tool, path, removed, added, verified) VALUES (?, ?, 'memory_write', ?, 'REMOVED-NEEDLE', ?, ?)", at, origin, path, added, verified);
  const check = (path: string, lines: string, lens: string) => db.run(
    `INSERT INTO memory_checks (created_at, write_ids, first_write_at, path, lines, lens, verdict, reason, evidence, status) VALUES (?, '[]', ?, ?, ?, ?, 'fail', 'REASON-NEEDLE', 'EVIDENCE-NEEDLE', 'open')`,
    now - 10 * 3_600_000, now - 30 * 3_600_000, path, lines, lens);
  write(now - 60_000, "turn", "coffee.md", "- 2026-12-14 [said] 新开一包埃塞水洗，烘焙日 12/05，养到 12/15 再开始冲。\n- 2026-12-14 [said] V60：15g 粉、240g 水、92°C，三段注水，总时间 2:30。");
  write(now - DAY, "pass:2026-12-13", "travel.md", "# 出行", "verified");
  write(now - 60_000, "group:imessage:any;+;hike-chat-0001", `${groupMemoryDir(hiking)}/notes.md`, "- 2026-12-13 [said] 下次去 Rattlesnake Ledge。");
  write(now - 60_000, "turn", "private/notes.md", "PRIVATE-NEEDLE");
  check("coffee.md", "- 2026-11-20 [inferred] 下周去店里试新到的瑰夏。", "temporal");
  check(`${groupMemoryDir(hiking)}/notes.md`, "- 2026-12-13 [said] 下次去 Rattlesnake Ledge。", "placement");
  check("private/notes.md", "PRIVATE-NEEDLE", "placement");
  db.run("INSERT INTO memory_runs (job, period, started_at, ended_at, outcome, checked) VALUES ('verify', '2026-12-14', ?, ?, 'done', 3)", now - 11 * 3_600_000, now - 10 * 3_600_000);
  db.close();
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
  const url = `http://127.0.0.1:${(await webPort(supervisor))}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}`;
  await page.goto(`${url}${hash}`);
  return { page, url };
}

/** The whole Study panel, however tall: the panel scrolls, not the page, so it is shot by growing the window to fit. */
async function shoot(page: Page, name: string, width: number) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  const height = await page.locator("#study [role=tabpanel]").evaluate((panel) => panel.scrollHeight + panel.getBoundingClientRect().top + 8);
  await page.setViewportSize({ width, height: Math.max(700, Math.ceil(height)) });
  await animationsDone(page);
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
  // A file or folder nothing describes says so, in the warning colour: the agent cannot tell when to read it.
  const undescribed = page.locator('[data-memory-section="folders"] [data-memory-no-description]');
  await browserExpect(undescribed).toHaveCount(2);
  await browserExpect(undescribed.first()).toContainText("还没有说明");
  expect(await undescribed.first().evaluate((el) => getComputedStyle(el).color === getComputedStyle(document.querySelector("[data-memory-mark=check]")!).color)).toBe(true);
  await browserExpect(page.locator('[data-memory-section="topics"] [data-memory-no-description]')).toHaveCount(1);
  await browserExpect(page.locator('[data-memory-section="journals"]')).toContainText("12 篇");
  // The loop: its strip, and marks on the rows (a tint and a badge, never a side bar).
  await browserExpect(page.locator("[data-memory-loop]")).toContainText("不含私密文件");
  // What the numbers leave out is a caption under them, not one more fact at the end of their line.
  const loopLines = await page.locator("[data-memory-loop]").evaluate((loop) => {
    const note = loop.querySelector("[data-memory-loop-note]")!, facts = note.previousElementSibling!;
    return { under: note.getBoundingClientRect().top >= facts.getBoundingClientRect().bottom, facts: facts.textContent, note: note.textContent };
  });
  expect(loopLines).toMatchObject({ under: true, note: "不含私密文件" });
  expect(loopLines.facts).not.toContain("不含私密文件");
  // Core self: what a file is leads its row, its name is the caption under.
  expect(await page.locator('[data-memory-self-file="SOUL.md"]').evaluate((row) => {
    const [role, name] = [...row.querySelectorAll("span span")].filter((el) => el.textContent && !el.children.length);
    return { role: role!.textContent, name: name!.textContent, bigger: parseFloat(getComputedStyle(role!).fontSize) > parseFloat(getComputedStyle(name!).fontSize), mono: /mono/i.test(getComputedStyle(name!).fontFamily) };
  })).toEqual({ role: "Tomo 的性格与价值观", name: "SOUL.md", bigger: true, mono: true });
  await browserExpect(page.locator("[data-memory-loop]")).toContainText("2 条待处理");
  const coffeeRow = page.locator('[data-memory-section="topics"]').getByRole("button", { name: /coffee\.md/ });
  await browserExpect(coffeeRow.locator('[data-memory-mark="check"]')).toHaveText("核对 1");
  await browserExpect(coffeeRow.locator('[data-memory-mark="changed"]')).toHaveText("改过");
  await browserExpect(page.locator('[data-memory-section="groups"] [data-memory-mark="check"]')).toHaveText("核对 1");
  const text = await page.locator("#study").textContent();
  expect(text).not.toMatch(/REASON-NEEDLE|EVIDENCE-NEEDLE|REMOVED-NEEDLE/);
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
  // The lines: two changed today, one a finding points at; the banner says what and when, never why.
  await browserExpect(file.locator("li.memory-line-changed")).toHaveCount(2);
  await browserExpect(file.locator("li.memory-line-check")).toContainText("瑰夏");
  await browserExpect(file.locator("li.memory-line-check .memory-line-badge")).toHaveText("核对 · 时间");
  await browserExpect(file.locator("li.memory-line-changed .memory-line-note").first()).toContainText("当轮写入");
  await browserExpect(file.locator("[data-memory-banner]")).toContainText("夜间核对发现 1 处 · 时间");
  await browserExpect(file.locator("[data-memory-legend]")).toContainText("最近 7 天改过的行");
  expect(await file.locator(".memory-line").evaluateAll((lines) => lines.map((line) => getComputedStyle(line).borderLeftWidth))).toEqual(["0px", "0px", "0px"]);
  expect(await page.locator("#study").textContent()).not.toMatch(/REASON-NEEDLE|EVIDENCE-NEEDLE|REMOVED-NEEDLE|PRIVATE-NEEDLE/);
  await shoot(page, "memory-file-wide", 1440);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goBack();
  await home.waitFor();
  await page.locator('[data-memory-section="folders"]').getByRole("button", { name: /projects\// }).click();
  await browserExpect(page.locator('[data-memory-folder="projects"]')).toContainText("garden.md");
  await shoot(page, "memory-folder-wide", 1440);
  await page.setViewportSize({ width: 1440, height: 900 });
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

  // The findings: by file, what and where it stands; one opens its file at the lines.
  await page.goto(page.url().replace(/#.*$/, "#study/memory"));
  await page.locator("[data-memory-loop]").getByRole("button", { name: "看全部发现" }).click();
  const checks = page.locator("[data-memory-checks]");
  await browserExpect(checks).toContainText("coffee.md");
  await browserExpect(checks).toContainText("核对 · 位置");
  expect(await checks.textContent()).not.toMatch(/private|REASON-NEEDLE|EVIDENCE-NEEDLE/);
  await shoot(page, "memory-checks-wide", 1440);
  await page.setViewportSize({ width: 1440, height: 900 });
  await checks.getByRole("button", { name: /时间/ }).click();
  await page.locator('[data-memory-file="coffee.md"] li.memory-line-check').waitFor();

  // Search: hits by section, in place of the page's sections; Escape gives the page back. A section's own page.
  await page.goto(page.url().replace(/#.*$/, "#study/memory"));
  const field = page.getByRole("textbox", { name: "搜索记忆" });
  await field.fill("手冲");
  await field.press("Enter");
  const hits = page.locator("[data-memory-search]");
  await browserExpect(hits.getByRole("button", { name: /coffee\.md:/ }).first()).toBeVisible();
  await browserExpect(hits).toContainText("MEMORY.md:3");
  await browserExpect(home).toBeHidden();
  await shoot(page, "memory-search-wide", 1440);
  await page.setViewportSize({ width: 1440, height: 900 });
  await field.press("Escape");
  await home.waitFor();
  await browserExpect(field).toHaveValue("");
  await page.goto(page.url().replace(/#.*$/, "#study/memory/~people"));
  await browserExpect(page.locator('[data-memory-view="section"] [data-memory-person]')).toHaveCount(5);
  await shoot(page, "memory-people-wide", 1440);
});

it("with no people record of your own, what Tomo remembers about you takes the row; previews are words, without markdown marks", async () => {
  mockConfig.owner = { name: "owner", displayName: "Alex Chen", telegram: ["test-owner"], imessage: [] };
  put("MEMORY.md", "# Memory\n\n- 住在**西雅图**，早上喝 `手冲`。\n", 1);
  put("people/mika.md", person("name: Mika Tanaka\naliases: Mi-chan\ntelegram: 1000002", "aka Mi-chan。\n**徒步**搭子，不吃香菜。"), 2);
  put("people/hao.md", person("name: Haoqiang Lyu\ntelegram: 1000003", "同事。"), 2);
  put("people/hang.md", person("name: Hang Zhou\ntelegram: 1000004", "邻居。"), 2);
  const { page } = await open({ width: 1440, height: 900 }, "#study/memory");
  await page.locator("[data-memory-home]").waitFor();
  const core = page.locator("[data-memory-core]");
  await browserExpect(core).toContainText("住在西雅图，早上喝 手冲。");
  await browserExpect(core).not.toContainText("*");
  // Alone in its section, it is as wide as the two columns of people under it.
  const widths = await page.evaluate(() => {
    const width = (selector: string) => document.querySelector(selector)!.closest("li")!.getBoundingClientRect().width;
    return { core: width("[data-memory-core]"), person: width('[data-memory-person="people/mika.md"]') };
  });
  expect(widths.core).toBeGreaterThan(widths.person * 1.9);
  // A card says what is known of someone: not the names its header already shows, and not the marks round a word.
  const mika = page.locator('[data-memory-person="people/mika.md"]');
  await browserExpect(mika).toContainText("徒步搭子，不吃香菜。");
  await browserExpect(mika).not.toContainText("aka Mi-chan");
  await browserExpect(mika).not.toContainText("*");
  // Two people on one letter still differ: two initials, and a tint by name.
  const marks = await page.locator('[data-memory-section="people"] li').evaluateAll((rows) => rows.map((row) => { const avatar = row.querySelector('[aria-hidden="true"].rounded-full')!; return [avatar.textContent, getComputedStyle(avatar).color]; }));
  expect(marks.map(([mark]) => mark).sort()).toEqual(["HL", "HZ", "MT"]);
  expect(new Set(marks.map(([, color]) => color)).size).toBeGreaterThan(1);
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

it("an old link to a file still opens it, and the file tree keeps a long name inside its list", async () => {
  const long = "083000_telegram_test-owner_a-rather-long-attachment-name.pdf.md";
  put("MEMORY.md", "# Memory\n");
  put(`incoming-files/2026-11-13/${long}`, "# A file\n");
  const { page } = await open({ width: 390, height: 844 }, "#study/memory/MEMORY.md");
  await page.locator('[data-memory-file="MEMORY.md"]').waitFor();
  await page.goto(page.url().replace(/#.*$/, "#study/memory"));
  await page.getByRole("button", { name: /文件树/ }).click();
  const tree = page.locator("[data-memory-tree]");
  const row = tree.getByRole("button", { name: long });
  // The list has no frame: a row is as wide as the list, and the list no wider than the page's panel.
  const box = await row.evaluate((button) => {
    const list = button.closest("[data-memory-tree]")!.getBoundingClientRect();
    const panel = button.closest('[role="tabpanel"]')!;
    const name = button.lastElementChild as HTMLElement;
    return { inside: button.getBoundingClientRect().right <= list.right && list.right <= panel.getBoundingClientRect().right && panel.scrollWidth <= panel.clientWidth,
      cut: name.scrollWidth > name.clientWidth, ellipsis: getComputedStyle(name).textOverflow, title: name.title };
  });
  await shoot(page, "memory-tree-phone", 390);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(box).toEqual({ inside: true, cut: true, ellipsis: "ellipsis", title: long });
  await row.click();
  await page.locator(`[data-memory-file="incoming-files/2026-11-13/${long}"]`).waitFor();
});
