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
 * what the main conversation left appears as a row that names it and opens to the whole of it; and
 * what the coordinator answers appears under it. What either side sent is the same row on its own page,
 * among what its turn left behind.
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
/** The rows of notes, sent and received: the icon, and the name and the words as they are on screen (what only a screen reader has left out). */
const notes = (on: Page) => on.locator('#conversation [data-left="note"]').evaluateAll((all) => all.map((row) => {
  const seen = (slot: string) => { const el = row.querySelector(`[data-slot="${slot}"]`)?.cloneNode(true) as Element | undefined; el?.querySelectorAll(".sr-only").forEach((said) => said.remove()); return el?.textContent ?? ""; };
  return [row.querySelector(".lucide-corner-down-left") ? "from" : row.querySelector(".lucide-corner-down-right") ? "to" : "?", seen("left-name"), seen("left-words")].join(" | ");
}));

it("shows what the main conversation left a project as a row on the open page, and the coordinator's answer under it, with no reload", async () => {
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

  // The row is there without a reload: its arrow and who it is from, and the note's words on one line.
  const line = page.locator('#conversation [data-left="note"]'), row = line.locator('[data-slot="left-row"]');
  const closed = [`from | Main conversation | ${MESSAGE.replaceAll("\n", " ")}`];
  await browserExpect.poll(() => notes(page)).toEqual(closed);
  await browserExpect(row).toHaveAccessibleName(/^Note from Main conversation/);
  const closedHeight = (await line.boundingBox())!.height;
  expect(closedHeight).toBeLessThan(40);
  // Nothing of the old header sentence, and it is no bubble of the owner's.
  await browserExpect(page.getByText("written by Tomo there for this project's coordinator")).toHaveCount(0);
  await browserExpect(page.locator(".message.user")).toHaveCount(0);

  // The coordinator's answer follows it, as its own message.
  const reply = page.locator(".message.assistant").filter({ hasText: "I would pick the hall." });
  await browserExpect(reply).toBeVisible();
  expect((await reply.boundingBox())!.y).toBeGreaterThan((await line.boundingBox())!.y);
  // The whole of it on demand, by keyboard too, and back.
  await browserExpect(row).toHaveAttribute("aria-expanded", "false");
  await row.press("Enter");
  await browserExpect(row).toHaveAttribute("aria-expanded", "true");
  await browserExpect(line.locator('[data-slot="left-text"]')).toHaveText(MESSAGE);
  await browserExpect.poll(() => notes(page)).toEqual(["from | Main conversation | "]);
  await row.click();
  await expect.poll(async () => (await line.boundingBox())!.height).toBe(closedHeight);

  // After a reload the page reads the same from the record.
  await page.reload();
  await page.getByRole("region", { name: "Spaces" }).getByRole("button", { name: /Launch party/ }).first().click();
  await browserExpect.poll(() => notes(page)).toEqual(closed);
  await browserExpect(reply).toBeVisible();

  if (SHOTS) {
    for (const [size, viewport] of [["wide", { width: 1280, height: 800 }], ["narrow", { width: 390, height: 844 }]] as const) {
      await page.setViewportSize(viewport);
      for (const theme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
        await page.screenshot({ path: `${SHOTS}/received-${size}-${theme}-closed.png` });
        await row.click();
        await browserExpect(line.locator('[data-slot="left-text"]')).toBeVisible();
        await page.screenshot({ path: `${SHOTS}/received-${size}-${theme}-open.png` });
        await row.click();
        await browserExpect(line.locator('[data-slot="left-text"]')).toHaveCount(0);
      }
    }
  }

  // In Chinese the name is in Chinese, and so is what a screen reader has.
  const zh = await (await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: "zh-CN", deviceScaleFactor: 2, reducedMotion: "reduce" })).newPage();
  await zh.goto(url);
  await zh.getByRole("button", { name: /Launch party/ }).first().click();
  await browserExpect.poll(async () => (await notes(zh))[0]).toMatch(/^from \| 主会话 \| Compare/);
  await browserExpect(zh.locator('#conversation [data-left="note"] [data-slot="left-row"]')).toHaveAccessibleName(/^来自 主会话/);
}, 120_000);

it("what a project and the main conversation sent each other: the row a note to a task has, on both pages, under the reply of its turn; one that did not go says so", async () => {
  mockSdk.responseFn = (prompt: string) => prompt.includes('type="subsession-start"') && prompt.includes("Book the band") ? "The band is booked for eight." : "NO_REPLY";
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
  const NOTE = "Is **Saturday** free? The hall holds the date until noon, then it goes to the next one on the list.\n\n- Deposit: 200\n- Cleaning: 80\n\nTell me by eleven and I will book it.";
  const ANSWER = "Saturday is free, go ahead and book it.";
  const taskFor = (key: string, title: string) => { const made = agent.subsessions!.spawn(key, { title, brief: "Do it." }); expect(made.ok).toBe(true); return agent.subsessions!.list().find((task) => task.title === title)!.id; };
  const caterers = taskFor(PROJECT, "Compare the caterers"), flowers = taskFor(PROJECT, "Order the flowers"), calendar = taskFor(DM, "Tidy up the calendar");
  await turn(PROJECT, "sdk-project", "Find a hall.", "The hall is the best of the three.", [["start_task", { title: "Book the band", instructions: "Ask for **two sets**." }],
    ["message_task", { task_id: caterers, text: "Leave out the ones without a kitchen." }], ["main_notify", { text: NOTE }], ["cancel_task", { task_id: flowers, reason: "The hall has its own." }],
    ["list_tasks", {}], ["post_message", { text: "Three things are under way." }]]);
  const band = agent.subsessions!.list().find((task) => task.title === "Book the band")!.id;
  await vi.waitFor(() => expect(agent.subsessions!.get(band)?.status).toBe("finished"), 10_000);
  await turn(DM, "sdk-main", "Is Saturday free?", "It is free.", [["task_message", { id: calendar, text: "Keep Saturday free from now on." }],
    ["send_message", { target: PROJECT, message: ANSWER, reply_to: "c1#1" }], ["send_message", { target: PROJECT, message: ANSWER, reply_to: "c1#1" }]]);

  const url = `http://127.0.0.1:${(await webPort(supervisor))}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}`;
  page = await (await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: "en-US", deviceScaleFactor: 2, reducedMotion: "reduce", colorScheme: "light" })).newPage();
  await page.goto(url);
  const conversation = page.locator("#conversation"), rows = conversation.locator('[data-left="note"]');
  const top = async (el: Locator) => (await el.boundingBox())?.y ?? Number.NaN;
  /** What of a row's looks could tell one from another. */
  const looks = (row: Locator) => row.evaluate((el) => { const name = getComputedStyle(el.querySelector('[data-slot="left-name"]')!), words = getComputedStyle(el.querySelector('[data-slot="left-words"]')!), box = getComputedStyle(el);
    return [box.backgroundColor, box.borderRadius, box.height, name.fontSize, name.fontWeight, name.color, words.fontSize, words.color]; });
  // The main conversation: the second answer to the same note was refused, and comes first, in red, as any call that failed.
  const onMain = [expect.stringMatching(/^to \| Not sent to Launch party \| That is no note of this project/), "to | Tidy up the calendar | Keep Saturday free from now on.", `to | Launch party | ${ANSWER}`];
  await browserExpect.poll(() => notes(page)).toEqual(onMain);
  await browserExpect(rows.first()).toHaveAttribute("data-failed", "true");
  await browserExpect(rows.nth(2).locator('[data-slot="left-row"]')).toContainText("Note to Launch party");
  expect(await top(rows.first())).toBeGreaterThan(await top(page.getByText("It is free.", { exact: true })));
  expect(await looks(rows.nth(2))).toEqual(await looks(rows.nth(1)));
  await browserExpect(conversation.locator('[data-slot="turn-block"]')).toHaveCount(0);
  await browserExpect(conversation).not.toContainText(/space:c|#1/);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/main-sent.png` });

  // The project: its note beside the one to its task, then the one answer it got.
  await page.getByRole("button", { name: "Launch party, project" }).click();
  const onProject = ["to | Compare the caterers | Leave out the ones without a kitchen.", expect.stringMatching(/^to \| Main conversation \| Is Saturday free\? The hall/), `from | Main conversation | ${ANSWER}`];
  await browserExpect.poll(() => notes(page)).toEqual(onProject);
  for (const i of [1, 2]) expect(await looks(rows.nth(i))).toEqual(await looks(rows.nth(0)));
  // A task it started is a card that says where it is and leads to it; one it stopped says why. None shows an id.
  const shown = (family: string) => conversation.locator(`[data-left="${family}"]`);
  await browserExpect(shown("task").locator('[data-slot="left-name"]')).toContainText("Book the band");
  await browserExpect(shown("task").locator('[data-slot="left-words"]')).toContainText("The band is booked for eight.");
  await browserExpect(shown("cancel").locator('[data-slot="left-name"]')).toContainText("Order the flowers");
  await browserExpect(shown("cancel").locator('[data-slot="left-words"]')).toContainText("The hall has its own.");
  await browserExpect(conversation).not.toContainText(/\bs[1-9]\d*\b|start_task|message_task|cancel_task/);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/project-sent.png` });
  await rows.nth(1).locator('[data-slot="left-row"]').click();
  await browserExpect(rows.nth(1).locator('[data-slot="left-text"] li')).toHaveText(["Deposit: 200", "Cleaning: 80"]);
  if (SHOTS) {
    await page.screenshot({ path: `${SHOTS}/project-open.png` });
    await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
    await page.screenshot({ path: `${SHOTS}/project-dark.png` });
    const phone = await (await browser.newContext({ viewport: { width: 390, height: 844 }, locale: "zh-CN", deviceScaleFactor: 2, hasTouch: true, isMobile: true, reducedMotion: "reduce", colorScheme: "light" })).newPage();
    await phone.goto(url);
    await phone.getByRole("button", { name: /^菜单/ }).click();
    await phone.getByRole("button", { name: "Launch party，项目" }).click();
    await browserExpect.poll(async () => (await notes(phone)).length).toBe(3);
    await browserExpect.poll(async () => { const drawer = await phone.locator("#sidebar").boundingBox(); return drawer ? drawer.x + drawer.width : 0; }).toBeLessThanOrEqual(0);
    await phone.screenshot({ path: `${SHOTS}/phone.png` });
    await phone.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
    await phone.screenshot({ path: `${SHOTS}/phone-dark.png` });
  }
  // The steps of the turn say the rest in words, and the card opens its task.
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  await conversation.locator('[data-slot="turn-block"] button').first().click();
  await browserExpect(conversation.locator('[data-activity="task_status"]')).toContainText("Checked the tasks");
  await browserExpect(conversation).not.toContainText(/\bs[1-9]\d*\b/);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/project-steps.png` });
  await shown("task").locator('[data-slot="left-row"]').click();
  await browserExpect(page.getByTestId("subsession-result")).toContainText("The band is booked for eight.");

  // Put away, a task is out of the list; the rows about it keep its name.
  for (const [name, input] of [["cancel_task", { task_id: caterers }], ["set_task_resolved", { task_id: caterers, resolved: true }]] as const) {
    expect(await toolOf(PROJECT, name).handler(input, OWN_THREAD_CALL)).not.toMatchObject({ isError: true });
  }
  await page.reload();
  await page.getByRole("button", { name: "Launch party, project" }).click();
  await browserExpect.poll(() => notes(page)).toEqual(onProject);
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

it("one project writes to another: a row under the sender's reply and the row turned round on the other's open page; one it could not send says so; the one that runs into the limit says so to the owner once", async () => {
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
    let calls = "";
    for (const [i, to] of ["park", "garden"].entries()) {
      const said = await send(PROJECT, to, LEFT);
      calls += line("assistant", { type: "tool_use", id: `p${i}`, name: "mcp__tomo-internal__send_message", input: { to, text: LEFT } }) + line("user", { type: "tool_result", tool_use_id: `p${i}`, content: said.text, is_error: said.isError });
    }
    mkdirSync(mockConfig.sdkSessionsDir, { recursive: true });
    writeFileSync(resolve(mockConfig.sdkSessionsDir, "mock-sdk-session-123.jsonl"), calls);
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

  // The sender's page: to whom, by its title, and what; the try before it named nobody, and says why. No key anywhere.
  const WORDS = LEFT.replaceAll("**", "");
  const sent = ["to | Not sent to park | No other project is called \"park\". There are: \"Garden\". Nothing was sent.", `to | Garden | ${WORDS}`];
  await browserExpect.poll(() => notes(page)).toEqual(sent);
  await browserExpect(page.getByText("Told them.")).toBeVisible();
  expect(await page.locator("body").innerText()).not.toMatch(/space:c\d/);

  // The other's, open all along: the same row with its arrow turned round, no message of either side.
  const received = (from: string) => [`from | ${from} | ${WORDS}`];
  await browserExpect.poll(() => notes(other)).toEqual(received("Launch party"));
  await browserExpect(other.locator(".message.user")).toHaveCount(0);
  await shot(other, "peer-1-receiving");
  await shot(page, "peer-2-sending");

  const phone = await open({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, locale: "zh-CN" });
  await phone.getByRole("button", { name: /^菜单/ }).click();
  await phone.getByRole("button", { name: "Garden，项目", exact: true }).click();
  await browserExpect.poll(() => notes(phone)).toEqual(received("Launch party"));
  expect(await phone.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await browserExpect(phone.locator("#sidebar")).not.toBeInViewport();
  await shot(phone, "peer-3-phone");

  // A renamed project is named as it is called now, on both pages.
  agent.webSpaces()!.update("c1", { title: "Summer party" });
  await other.reload();
  await other.getByRole("button", { name: "Garden, project", exact: true }).click();
  await browserExpect.poll(() => notes(other)).toEqual(received("Summer party"));
  await page.reload();
  await page.getByRole("button", { name: "Summer party, project", exact: true }).click();
  await browserExpect.poll(() => notes(page)).toEqual(sent);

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
