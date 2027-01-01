import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chromium, expect as browserExpect, type Browser, type BrowserContextOptions, type Locator, type Page } from "@playwright/test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, SessionStore, drainQueue, installAgentTestHooks, makeMsg, mockConfig, mockSdk, resetConfig } from "../helpers/agent-harness.js";
import { webPort } from "../helpers/e2e-web.js";
import { WebChannel } from "../../src/channels/web.js";
import { createTomoInternalMcpServer } from "../../src/mcp/internal-server.js";
import { OWN_THREAD_CALL } from "../../src/runtime/types.js";
import { WebSupervisor } from "../../src/web/supervisor.js";
import { watchBus } from "../../src/watch/bus.js";

/**
 * A project's page while the owner's main conversation leaves it a message, through the real web
 * process, Agent and stores (the model's turns are scripted): the page is open and is not reloaded;
 * what the main conversation left appears as a letter that names who wrote it and to whom, cut to
 * three lines until asked for whole; and what the coordinator answers appears under it. What either
 * side sent has the same letter on its own page.
 */
installAgentTestHooks();
/** Set TOMO_PROJECT_SHOTS to a folder to keep screenshots (light and dark, wide and narrow, cut and whole), for review by eye. */
const SHOTS = process.env.TOMO_PROJECT_SHOTS;
const DM = "dm:owner";
const PROJECT = "space:c1";
const ASK = "ask the launch party project to compare the venues";
const MESSAGE = [
  "Compare three kinds of venue for 40 people: a rented hall, a rooftop bar and a public garden.",
  "For each one give the deposit, the cleaning fee, parking, what happens if it rains, and how early it must be booked.",
  "Use rough typical numbers; say which one is cheapest overall and which one you would pick.",
  "List what you could not find out, and do not spend anything yet.",
].join("\n");
const REPLY = "On it. A first pass:\n\n- **Rented hall**: the cheapest overall, rain is no problem, book six weeks ahead.\n- **Rooftop bar**: no cleaning fee, but a minimum spend; rain moves everyone inside.\n- **Public garden**: a small permit fee, no parking, and nothing to do about rain.\n\nI would pick the hall. I could not find out the garden's permit lead time.";

type SdkTool = { name: string; handler: (args: Record<string, unknown>, extra: unknown) => Promise<{ content: Array<{ text: string }>; isError?: boolean }> };
let agent: Agent; let channel: WebChannel; let supervisor: WebSupervisor; let telegram: MockChannel; let browser: Browser; let page: Page;
beforeEach(async () => {
  watchBus.reset();
  resetConfig({ identities: [{ name: "owner", channels: { telegram: "test-owner" }, replyPolicy: "last-active" }],
    subsessions: { ...mockConfig.subsessions, enabled: true }, web: { enabled: true }, tomoHome: mockConfig.tomoHome } as never);
  agent = new Agent();
  channel = new WebChannel(mockConfig.owner, undefined, { spaces: agent.webSpaces(), subsessions: agent.webSubsessions(), ownerKey: () => DM, questions: agent.webQuestions() });
  supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0, subsessionsViewed: () => agent.subsessionsViewed() });
  telegram = new MockChannel("telegram");
  channel.attach(supervisor); agent.addChannel(channel); agent.addChannel(telegram);
  agent.onSubsessionsChanged(() => channel.publishSubsessionsChanged());
  await agent.start();
  await channel.start();
  browser = await chromium.launch();
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
});
afterEach(async () => { await browser?.close(); await agent.stop(); });

it("shows what the main conversation left a project as a letter on the open page, and the coordinator's answer under it, with no reload", async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: "en-US", deviceScaleFactor: 2, reducedMotion: "reduce", colorScheme: "light" });
  page = await context.newPage();
  const url = `http://127.0.0.1:${(await webPort(supervisor))}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}`;
  await page.goto(url);
  await browserExpect(page.getByText("Connected", { exact: true })).toBeVisible();

  // The owner makes a project in the page and stays on it.
  await page.getByRole("button", { name: "New space" }).click();
  await page.getByLabel("Name").fill("Launch party");
  await page.getByRole("switch").click();
  await page.getByRole("button", { name: "Create" }).click();
  await browserExpect(page.getByRole("dialog")).toHaveCount(0);
  await browserExpect(page.getByRole("textbox", { name: "Message Tomo" })).toHaveAttribute("placeholder", "Write in Launch party");

  // In their main conversation (another channel) they ask Tomo to pass something on: its turn calls
  // send_message for the project, and the project's coordinator, woken by that note, answers.
  let sent: Promise<unknown> | undefined;
  mockSdk.responseFn = (prompt: string) => {
    const key = [...mockSdk.promptsBySession].reverse().find((p) => p.text === prompt)?.sessionKey;
    if (key === DM && prompt.includes(ASK)) {
      const tool = (createTomoInternalMcpServer(agent.toolPorts, DM) as unknown as { tools: SdkTool[] }).tools.find((t) => t.name === "send_message")!;
      sent = tool.handler({ target: PROJECT, message: MESSAGE, quote: [ASK] }, OWN_THREAD_CALL);
      return sent.then(() => "Passed on to Launch party.");
    }
    if (key === PROJECT && prompt.includes('type="project-message"')) return REPLY;
    return "ok";
  };
  expect(await telegram.simulateMessage(makeMsg({ chatId: "test-owner", senderId: "test-owner", text: ASK, rawText: ASK }))).toBe(true);
  // Admission returns before the owner turn invokes send_message.
  await drainQueue(agent);
  expect(sent, "The owner turn must invoke send_message").toBeDefined();
  expect(await sent).toMatchObject({ content: [{ text: expect.stringContaining('Left for the coordinator of "Launch party"') }] });

  // The letter is there without a reload: named, smaller than a message, cut to three lines.
  const line = page.locator('[data-slot="letter"]');
  await browserExpect(line).toHaveCount(1);
  await browserExpect(line.locator('[data-slot="letter-from"]')).toHaveText("Main conversation");
  await browserExpect(line.locator('[data-slot="letter-to"]')).toHaveText("Launch party");
  const text = line.locator('[data-slot="letter-text"]');
  await browserExpect(text).toHaveText(MESSAGE);
  const cutHeight = (await text.boundingBox())!.height;
  // Nothing of the old header sentence, and it is no bubble of the owner's.
  await browserExpect(page.getByText("written by Tomo there for this project's coordinator")).toHaveCount(0);
  await browserExpect(page.locator(".message.user")).toHaveCount(0);

  // The coordinator's answer follows it, as its own message.
  const reply = page.locator(".message.assistant").filter({ hasText: "I would pick the hall." });
  await browserExpect(reply).toBeVisible();
  expect((await reply.boundingBox())!.y).toBeGreaterThan((await line.boundingBox())!.y);
  // A step under the reply in size, in the same ink.
  const style = (el: Locator) => el.first().evaluate((node) => { const s = getComputedStyle(node); return { size: Number.parseFloat(s.fontSize), color: s.color }; });
  const [quiet, loud] = [await style(page.locator('[data-slot="letter-text"]')), await style(reply.locator(".markdown"))];
  expect(quiet.size).toBeLessThan(loud.size);
  expect(quiet.color).toBe(loud.color);

  // The whole text on demand, and back.
  const more = line.getByRole("button", { name: "Show all" });
  await browserExpect(more).toHaveAttribute("aria-expanded", "false");
  await more.click();
  await browserExpect(line.getByRole("button", { name: "Show less" })).toHaveAttribute("aria-expanded", "true");
  expect((await text.boundingBox())!.height).toBeGreaterThan(cutHeight);
  await line.getByRole("button", { name: "Show less" }).click();
  await expect.poll(async () => (await text.boundingBox())!.height).toBe(cutHeight);

  // After a reload the page reads the same from the record.
  await page.reload();
  await page.getByRole("region", { name: "Spaces" }).getByRole("button", { name: /Launch party/ }).first().click();
  await browserExpect(line.locator('[data-slot="letter-from"]')).toHaveText("Main conversation");
  await browserExpect(line.locator('[data-slot="letter-to"]')).toHaveText("Launch party");
  await browserExpect(reply).toBeVisible();

  if (SHOTS) {
    for (const [size, viewport] of [["wide", { width: 1280, height: 800 }], ["narrow", { width: 390, height: 844 }]] as const) {
      await page.setViewportSize(viewport);
      for (const theme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
        await browserExpect(line.getByRole("button", { name: "Show all" })).toBeVisible();
        await page.screenshot({ path: `${SHOTS}/project-page-${size}-${theme}-collapsed.png` });
        await line.getByRole("button", { name: "Show all" }).click();
        await browserExpect(line.getByRole("button", { name: "Show less" })).toBeVisible();
        await page.screenshot({ path: `${SHOTS}/project-page-${size}-${theme}-expanded.png` });
        await line.getByRole("button", { name: "Show less" }).click();
      }
    }
  }

  // In Chinese the head is in Chinese.
  const zh = await (await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: "zh-CN", deviceScaleFactor: 2, reducedMotion: "reduce" })).newPage();
  await zh.goto(url);
  await zh.getByRole("button", { name: /Launch party/ }).first().click();
  await browserExpect(zh.locator('[data-slot="letter-from"]')).toHaveText("主会话");
  await browserExpect(zh.locator('[data-slot="letter"]').getByRole("button", { name: "展开全文" })).toBeVisible();
  if (SHOTS) await zh.screenshot({ path: `${SHOTS}/project-page-wide-light-collapsed-zh.png` });
}, 120_000);

it("what a project and the main conversation sent each other: the same letter on both pages, under the reply of its turn; one that did not go stays a step", async () => {
  mockSdk.responseFn = () => "NO_REPLY";
  agent.webSpaces()!.create("Launch party", undefined, true);
  const toolOf = (key: string, name: string) => (createTomoInternalMcpServer(agent.toolPorts, key) as unknown as { tools: SdkTool[] }).tools.find((t) => t.name === name)!;
  const store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
  const start = Date.now() - 60_000;
  /** A turn as it is recorded: the owner's words, its calls with what the tools really answered, its reply. */
  const turn = async (key: string, sdkId: string, ask: string, reply: string, calls: Array<[name: string, input: Record<string, unknown>]>) => {
    const lines: string[] = [];
    for (const [i, [name, input]] of calls.entries()) {
      const said = await toolOf(key, name).handler(input, OWN_THREAD_CALL), at = new Date(start + 10_000 + i * 1_000).toISOString();
      const line = (role: string, block: object) => lines.push(JSON.stringify({ type: role, isSidechain: false, timestamp: at, message: { role, content: [block] } }));
      line("assistant", { type: "tool_use", id: `${sdkId}-${i}`, name: `mcp__tomo-internal__${name}`, input });
      line("user", { type: "tool_result", tool_use_id: `${sdkId}-${i}`, content: said.content[0]!.text, ...(said.isError ? { is_error: true } : {}) });
    }
    mkdirSync(mockConfig.sdkSessionsDir, { recursive: true });
    writeFileSync(resolve(mockConfig.sdkSessionsDir, `${sdkId}.jsonl`), `${lines.join("\n")}\n`);
    store.append(key, { role: "user", channel: "web", content: ask, timestamp: start });
    store.append(key, { role: "assistant", channel: "web", content: reply, timestamp: start + 30_000 });
    store.setSdkSessionId(key, sdkId);
  };
  const NOTE = `Is Saturday free?\n\n${"The hall holds the date until noon. ".repeat(100)}Last words.`;
  await turn(PROJECT, "sdk-project", "Find a hall.", "The hall is the best of the three.", [["main_notify", { text: NOTE }]]);
  await turn(DM, "sdk-main", "Is Saturday free?", "It is free.", [
    ["send_message", { target: PROJECT, message: "Saturday is free.", reply_to: "c1#1" }], ["send_message", { target: PROJECT, message: "Saturday is free.", reply_to: "c1#1" }]]);

  page = await (await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: "en-US", deviceScaleFactor: 2, reducedMotion: "reduce", colorScheme: "light" })).newPage();
  await page.goto(`http://127.0.0.1:${(await webPort(supervisor))}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}`);
  const letters = page.locator('[data-slot="letter"]'), conversation = page.locator("#conversation");
  const ends = () => letters.evaluateAll((all) => all.map((el) => ["from", "to"].map((end) => el.querySelector(`[data-slot="letter-${end}"]`)!.textContent).join(" > ")));
  const top = async (el: Locator) => (await el.boundingBox())?.y ?? Number.NaN;
  // The main conversation: what went is under the reply; the second answer to the same note was refused, and is a step that says so.
  await browserExpect.poll(ends).toEqual(["Main conversation > Launch party"]);
  expect(await top(letters.first())).toBeGreaterThan(await top(page.getByText("It is free.", { exact: true })));
  await browserExpect(conversation.locator('[data-slot="turn-block"]')).toHaveCount(1);
  await browserExpect(conversation.locator('[data-slot="turn-block"]')).toContainText("Message to a project");
  await browserExpect(conversation.locator('[data-slot="turn-block"]')).toContainText("That is no note of this project");
  await browserExpect(conversation).not.toContainText(/space:c|#1/);

  // The project: its note whole, then the one answer it got.
  await page.getByRole("button", { name: "Launch party, project" }).click();
  await browserExpect.poll(ends).toEqual(["Launch party > Main conversation", "Main conversation > Launch party"]);
  await browserExpect(conversation.locator('[data-slot="turn-block"]')).toHaveCount(0);
  await letters.first().getByRole("button", { name: "Show all" }).click();
  await browserExpect(letters.first()).toContainText("Last words.");
  await page.reload();
  await page.getByRole("button", { name: "Launch party, project" }).click();
  await browserExpect.poll(ends).toEqual(["Launch party > Main conversation", "Main conversation > Launch party"]);
}, 120_000);

it("a letter that is code, or a table, is cut too and opens whole; one of three lines is shown whole, with nothing to open", async () => {
  mockSdk.responseFn = () => "NO_REPLY";
  agent.webSpaces()!.create("Launch party", undefined, true);
  const store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
  const rows = Array.from({ length: 12 }, (_, i) => i + 1), sentence = "The hall holds the date until noon on Friday. ".repeat(12);
  const code = (count: number, language = "") => `\`\`\`${language}\n${rows.slice(0, count).map((n) => `echo step ${n}`).join("\n")}\n\`\`\``;
  const LONG = [sentence, "One.\n\nTwo.\n\nThree.\n\nFour.", code(12, "sh"), `| Hall | Price |\n| --- | --- |\n${rows.map((n) => `| Hall ${n} | ${n}00 |`).join("\n")}`, `Run this:\n\n${code(12)}`];
  const SHORT = ["- Hall\n- Garden\n- Rooftop", "Look at:\n- Hall\n- Garden", "> The hall is free.\n\nBook it.\n\nThen tell me.", code(3), code(3, "sh")];
  const LETTERS = [...LONG, ...SHORT];
  LETTERS.forEach((content, i) => store.append(PROJECT, { role: "assistant", channel: "app", content, timestamp: Date.now() - 60_000 + i, fromMain: true }));
  page = await (await browser.newContext({ viewport: { width: 1280, height: 1600 }, locale: "en-US", deviceScaleFactor: 2, colorScheme: "light" })).newPage();
  await page.goto(`http://127.0.0.1:${(await webPort(supervisor))}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}`);
  await page.getByRole("button", { name: "Launch party, project" }).click();
  const letters = page.locator('[data-slot="letter"]');
  await browserExpect(letters).toHaveCount(LETTERS.length);
  const height = async (i: number) => (await letters.nth(i).locator('[data-slot="letter-text"]').boundingBox())!.height;
  const button = (i: number, name: string) => letters.nth(i).getByRole("button", { name });
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/project-page-letters-cut.png` });
  for (const [i, text] of LONG.entries()) {
    const cut = await height(i);
    expect(cut, text).toBeLessThanOrEqual(128);
    await button(i, "Show all").click();
    await expect.poll(() => height(i), { message: text }).toBeGreaterThan(cut + 20);
    await button(i, "Show less").click();
    await expect.poll(() => height(i), { message: text }).toBe(cut);
  }
  for (const [i, text] of SHORT.entries()) {
    const words = letters.nth(LONG.length + i).locator('[data-slot="letter-text"]');
    await browserExpect(button(LONG.length + i, "Show all"), text).toHaveCount(0);
    expect(await words.evaluate((el) => [el.scrollHeight - el.clientHeight, getComputedStyle(el).maskImage]), text).toEqual([0, "none"]);
  }
}, 120_000);

it("a question on a project's page: the project's row carries the mark while it waits, wherever the owner is, and a click there answers it", async () => {
  mockSdk.responseFn = () => "NO_REPLY";
  agent.webSpaces()!.create("Launch party", undefined, true);
  agent.webSpaces()!.create("Garden", undefined, true);
  const url = `http://127.0.0.1:${(await webPort(supervisor))}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}`;
  const open = async (options: BrowserContextOptions) => {
    const opened = await (await browser.newContext({ locale: "en-US", deviceScaleFactor: 2, reducedMotion: "reduce", colorScheme: "light", ...options })).newPage();
    await opened.goto(url);
    await opened.locator('[data-connection="live"]').waitFor({ state: "attached" });
    return opened;
  };
  page = await open({ viewport: { width: 1280, height: 800 } });
  const phone = await open({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, colorScheme: "dark", locale: "zh-CN" });
  const shot = async (on: Page, name: string) => { if (SHOTS) await on.screenshot({ path: `${SHOTS}/${name}.png` }); };
  const mark = page.getByTestId("space-asks");
  const row = (name: string) => page.getByRole("button", { name, exact: true });
  await browserExpect(row("Launch party, project")).toBeVisible();
  await browserExpect(mark).toHaveCount(0);
  await shot(page, "1-nothing-waits");

  const question = "Which slogan goes on the invitation?";
  const options = [{ label: "Doors open", detail: "Short, and it fits the small card." }, { label: "Come as you are" }, { label: "Write me two more" }];
  const tool = (createTomoInternalMcpServer(agent.toolPorts, PROJECT) as unknown as { tools: SdkTool[] }).tools.find((t) => t.name === "ask_owner")!;
  expect(await tool.handler({ question, options, recommended: 1 }, OWN_THREAD_CALL)).not.toMatchObject({ isError: true });
  // No reload, and on the asking project alone.
  await browserExpect(row("Launch party, project, waiting for you")).toBeVisible();
  await browserExpect(row("Garden, project")).toBeVisible();
  await browserExpect(mark).toHaveCount(1);
  const right = async (el: Locator) => { const b = (await el.boundingBox())!; return b.x + b.width; };
  expect(await right(row("Launch party, project, waiting for you")) - await right(mark)).toBeLessThan(12);
  await shot(page, "2-waits");
  // The row's own button takes the mark's place under the pointer.
  await row("Launch party, project, waiting for you").hover();
  await browserExpect(mark).toHaveCSS("opacity", "0");
  await shot(page, "3-waits-pointer-on-row");

  await row("Launch party, project, waiting for you").click();
  const asked = page.getByRole("group", { name: question });
  await browserExpect(asked.getByRole("button")).toHaveCount(3);
  // On the row on screen both show, side by side.
  await browserExpect(mark).toHaveCSS("opacity", "1");
  const actions = page.getByRole("button", { name: "Launch party: more" });
  expect(await right(mark)).toBeLessThanOrEqual((await actions.boundingBox())!.x + 1);
  await page.mouse.move(900, 600);
  await shot(page, "4-on-the-project-page");

  await phone.getByRole("button", { name: /^菜单/ }).click();
  await browserExpect(phone.getByRole("button", { name: "Launch party，项目，等你回复" })).toBeVisible();
  await browserExpect(phone.getByTestId("space-asks")).toHaveCSS("opacity", "1");
  await browserExpect.poll(async () => (await phone.locator("#sidebar").boundingBox())!.x).toBe(0);
  await shot(phone, "5-phone-drawer");
  await phone.getByRole("button", { name: "Launch party，项目，等你回复" }).click();
  await browserExpect(phone.getByRole("group", { name: question }).getByRole("button")).toHaveCount(3);
  await shot(phone, "6-phone-project-page");

  await asked.getByRole("button", { name: "Come as you are" }).click();
  await browserExpect(asked).toHaveAttribute("data-state", "picked");
  await browserExpect(phone.getByRole("group", { name: question })).toHaveAttribute("data-state", "picked");
  await browserExpect(mark).toHaveCount(0);
  await browserExpect(row("Launch party, project")).toBeVisible();
  await browserExpect.poll(() => mockSdk.promptsBySession.filter((p) => p.sessionKey === PROJECT).map((p) => p.text).join("\n")).toContain("[The owner picked option 2");
  expect(telegram.sent).toEqual([]);
  await shot(page, "7-answered");

  // A project's task: its page takes the pick, and the list says it waits once the project asked.
  const service = agent.subsessions!;
  expect(service.spawn(PROJECT, { title: "Print the invitations", brief: "Print them." }).ok).toBe(true);
  await vi.waitFor(() => expect(service.get("s1")?.lastTurnAt).toBeDefined(), 10_000);
  expect(await service.ask("task:s1", "Which paper?", { options: [{ label: "Matte", detail: "Arrives on Tuesday." }, { label: "Glossy" }], recommended: 0 })).toMatchObject({ ok: true });
  expect(await tool.handler({ task: "s1" }, OWN_THREAD_CALL)).not.toMatchObject({ isError: true });
  const task = page.locator('[data-subsession-row="s1"]');
  if (!await task.isVisible()) await page.getByRole("button", { name: /^Tasks/ }).click();
  await browserExpect(task).toHaveAttribute("data-asks", "true");
  await task.getByRole("button").first().click();
  const onTask = page.getByTestId("subsession-question");
  await browserExpect(onTask.getByRole("button")).toHaveCount(2);
  await shot(page, "8-project-task-page");
  await onTask.getByRole("button", { name: "Matte" }).click();
  await browserExpect.poll(() => mockSdk.promptsBySession.filter((p) => p.sessionKey === "task:s1").map((p) => p.text).join("\n")).toContain("[The owner picked option 1");
  await browserExpect(mark).toHaveCount(0);
}, 120_000);

it("one project writes to another: a letter under the sender's reply and the same letter on the other's open page; the one that runs into the limit says so to the owner once", async () => {
  const OTHER = "space:c2";
  const ASKED = "Tell the garden project when the hall is free.";
  const LEFT = "The hall is free from ten on Saturday, and the **long tables** can stay until Sunday noon.";
  agent.webSpaces()!.create("Launch party", undefined, true);
  agent.webSpaces()!.create("Garden", undefined, true);
  const toolOf = (key: string) => (createTomoInternalMcpServer(agent.toolPorts, key) as unknown as { tools: SdkTool[] }).tools.find((t) => t.name === "send_message")!;
  const send = async (key: string, to: string, text: string) => { const r = await toolOf(key).handler({ to, text }, OWN_THREAD_CALL); return { text: r.content[0]!.text, isError: r.isError === true }; };
  const line = (role: string, content: object) => JSON.stringify({ type: role, isSidechain: false, timestamp: new Date().toISOString(), message: { role, content: [content] } }) + "\n";
  // The coordinator's turn: the call and its result are in its transcript, as the SDK writes them.
  mockSdk.responseFn = async (prompt: string) => {
    if (!prompt.includes(ASKED)) return "NO_REPLY";
    const input = { to: "garden", text: LEFT };
    const called = line("assistant", { type: "tool_use", id: "p1", name: "mcp__tomo-internal__send_message", input });
    const sent = await send(PROJECT, input.to, input.text);
    mkdirSync(mockConfig.sdkSessionsDir, { recursive: true });
    writeFileSync(resolve(mockConfig.sdkSessionsDir, "mock-sdk-session-123.jsonl"), called + line("user", { type: "tool_result", tool_use_id: "p1", content: sent.text, is_error: sent.isError }));
    return "Told them.";
  };
  const url = `http://127.0.0.1:${(await webPort(supervisor))}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}`;
  const open = async (options: BrowserContextOptions) => {
    const opened = await (await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: "en-US", deviceScaleFactor: 2, reducedMotion: "reduce", colorScheme: "light", ...options })).newPage();
    await opened.goto(url);
    await opened.locator('[data-connection="live"]').waitFor({ state: "attached" });
    return opened;
  };
  const shot = async (on: Page, name: string) => { if (SHOTS) for (const theme of ["light", "dark"] as const) {
    await on.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
    await on.screenshot({ path: `${SHOTS}/${name}-${theme}.png` });
  } };
  page = await open({});
  const other = await open({});
  await other.getByRole("button", { name: "Garden, project", exact: true }).click();
  await page.getByRole("button", { name: "Launch party, project", exact: true }).click();
  await page.getByRole("textbox", { name: "Message Tomo" }).fill(ASKED);
  await page.keyboard.press("Enter");

  // The sender's page: to whom, by its title, and what; no key anywhere.
  const ends = (on: Page) => on.locator('[data-slot="letter"]').evaluateAll((all) => all.map((el) => ["from", "to"].map((end) => el.querySelector(`[data-slot="letter-${end}"]`)!.textContent).join(" > ")));
  const words = (on: Page) => on.locator('[data-slot="letter-text"]');
  await browserExpect.poll(() => ends(page)).toEqual(["Launch party > Garden"]);
  await browserExpect(words(page)).toHaveText(LEFT.replaceAll("**", ""));
  await browserExpect(page.getByText("Told them.")).toBeVisible();
  expect(await page.locator("body").innerText()).not.toMatch(/space:c\d/);

  // The other's, open all along: the same letter, no message of either side.
  await browserExpect.poll(() => ends(other)).toEqual(["Launch party > Garden"]);
  await browserExpect(words(other)).toHaveText(LEFT.replaceAll("**", ""));
  await browserExpect(other.locator(".message.user")).toHaveCount(0);
  await shot(other, "peer-1-receiving");
  await shot(page, "peer-2-sending");

  const phone = await open({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, locale: "zh-CN" });
  await phone.getByRole("button", { name: /^菜单/ }).click();
  await phone.getByRole("button", { name: "Garden，项目", exact: true }).click();
  await browserExpect.poll(() => ends(phone)).toEqual(["Launch party > Garden"]);
  expect(await phone.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await browserExpect(phone.locator("#sidebar")).not.toBeInViewport();
  await shot(phone, "peer-3-phone");

  // A renamed project is named as it is called now, on both pages.
  agent.webSpaces()!.update("c1", { title: "Summer party" });
  await other.reload();
  await other.getByRole("button", { name: "Garden, project", exact: true }).click();
  await browserExpect.poll(() => ends(other)).toEqual(["Summer party > Garden"]);
  await page.reload();
  await page.getByRole("button", { name: "Summer party, project", exact: true }).click();
  await browserExpect.poll(() => ends(page)).toEqual(["Summer party > Garden"]);

  // Nobody of the owner's says a word, and the two go on to their tenth message; one more is refused.
  for (let n = 2; n <= 10; n++) expect(await send(n % 2 ? PROJECT : OTHER, n % 2 ? "Garden" : "Summer party", `Note ${n}.`)).toMatchObject({ isError: false });
  for (let again = 0; again < 2; again++) expect(await send(PROJECT, "Garden", "Note 11.")).toMatchObject({ isError: true, text: expect.stringContaining("Nothing was sent") });
  const stopped = page.getByText("have sent each other 10 messages without a word from you");
  await browserExpect(stopped).toHaveCount(1);
  await browserExpect(page.locator(".message.assistant").filter({ hasText: "Note 11." })).toHaveCount(0);
  await stopped.scrollIntoViewIfNeeded();
  await shot(page, "peer-4-stopped");
  expect(telegram.sent).toEqual([]);
}, 120_000);
