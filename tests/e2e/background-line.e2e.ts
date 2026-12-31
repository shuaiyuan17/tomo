/** What a conversation started itself (subagents, commands, Monitors): on its own message box, never in the Tasks rail. */
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { chromium, expect as browserExpect, type Browser, type Page } from "@playwright/test";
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
import { spaceSessionKey } from "../../src/sessions/keys.js";
import { watchBus } from "../../src/watch/bus.js";

installAgentTestHooks();
let agent: Agent;
let channel: WebChannel;
let browser: Browser;
let url: string;
let project: string;
let calls: string[];
let answer: boolean;
beforeAll(async () => { browser = await chromium.launch(); });
afterAll(async () => { await browser?.close(); });
beforeEach(async () => {
  watchBus.reset();
  calls = []; answer = true;
  mockConfig.identities = [{ name: "owner", channels: { telegram: "test-owner" }, replyPolicy: "last-active" }];
  const store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
  store.setChatTitle("telegram:-1", "Book club");
  store.append("telegram:-1", { role: "user", content: "A shared group note.", channel: "telegram", timestamp: Date.now() });
  for (let i = 0; i < 24; i++) store.append("dm:owner", { role: i % 2 ? "assistant" : "user", content: `Message number ${i}, about the release.`, channel: "web", timestamp: Date.now() - (30 - i) * 60_000 });
  agent = new Agent();
  channel = new WebChannel(mockConfig.owner, undefined, { spaces: agent.webSpaces(),
    taskControl: { stop: async (key, id) => { calls.push(`stop ${key} ${id}`); return answer; }, background: async (key, id) => { calls.push(`background ${key} ${id}`); return answer; } },
    taskOutput: async (_key, id) => ({ output: `output of ${id}\n`, size: 13 }), toolCommand: () => "scripts/wait-ci.sh . 1430" });
  const supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0 });
  channel.attach(supervisor); agent.addChannel(channel); agent.addChannel(new MockChannel("telegram"));
  project = spaceSessionKey(agent.spaces.create("Autumn launch").id);
  await channel.start();
  url = `http://127.0.0.1:${await webPort(supervisor)}`;
});
afterEach(async () => { await Promise.all(browser?.contexts().map((context) => context.close()) ?? []); await agent.stop(); });

const open = async (viewport = { width: 1280, height: 800 }) => {
  const page = await browser.newPage({ viewport });
  await page.goto(`${url}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}`);
  await browserExpect(page.getByText("Message number 23, about the release.")).toBeVisible();
  return page;
};
const command = (taskId: string, description: string, extra: Record<string, unknown> = {}) =>
  ({ taskId, taskType: "local_bash", description, ambient: false, background: true, toolUseId: `toolu_${taskId}`, startedAt: Date.now() - 65_000, ...extra });
const run = (sessionKey: string, ...tasks: ReturnType<typeof command>[]) => watchBus.publish({ type: "tasks", sessionKey, tasks });
const CI = "scripts/wait-ci.sh . 1430";
const line = (page: Page) => page.getByTestId("conversation-work").getByRole("button");
const panel = (page: Page) => page.getByRole("dialog", { name: "Running in the background" });
const input = (page: Page) => page.getByRole("textbox", { name: "Message Tomo" });

it("a subagent, a command and a Monitor are on the conversation's message box, not in the rail or its number; gone once they end", async () => {
  const page = await open();
  const tasksButton = page.locator("header").getByRole("button", { name: /^Tasks/ });
  await browserExpect(line(page)).toHaveCount(0);
  run("dm:owner", command("b1", CI), command("m1", "Watch the deploy log", { taskType: "monitor", ambient: true, startedAt: Date.now() }));
  await browserExpect(line(page)).toHaveAccessibleName(/^2 running in the background/);
  await browserExpect(line(page)).toContainText("Watch the deploy log");
  await browserExpect(tasksButton).toHaveAccessibleName("Tasks");
  await tasksButton.click();
  const rail = page.getByRole("complementary", { name: "Tasks" });
  await browserExpect(rail).toContainText("No tasks right now.");
  await browserExpect(rail.locator("[data-task-row]")).toHaveCount(0);
  await browserExpect(rail.getByRole("switch")).toHaveCount(0);
  // A subagent is there too, named before a command, whatever it started behind it.
  run("dm:owner", command("b1", CI), command("a1", "Read the changelog", { taskType: "local_agent", startedAt: Date.now() - 90_000 }), command("c1", "npm test", { parentTaskId: "a1" }));
  await browserExpect(line(page)).toHaveAccessibleName(/^2 running in the background/);
  await browserExpect(line(page)).toContainText("Read the changelog");
  await browserExpect(rail.locator("[data-task-row]")).toHaveCount(0);
  await browserExpect(tasksButton).toHaveAccessibleName("Tasks");
  run("dm:owner", command("b1", CI, { status: "failed" }), command("m1", "Watch the deploy log", { taskType: "monitor", ambient: true, status: "completed" }));
  await browserExpect(page.getByTestId("conversation-work")).toHaveCount(0);
  await browserExpect(rail.locator("[data-task-row]")).toHaveCount(0);
});

it("opens upwards by the keyboard to the rows, one to its output with Stop and Move to background, and hands the keyboard back at each step", async () => {
  const page = await open();
  run("dm:owner", command("b1", CI, { background: false }), command("b2", "npm test", { startedAt: Date.now() - 5_000 }));
  // The turn waits on one: not all of them are in the background.
  await browserExpect(line(page)).toHaveAccessibleName(/^2 running(?! in)/);
  await browserExpect(line(page)).toHaveAttribute("aria-expanded", "false");
  await line(page).focus();
  // How far down it reaches in any frame: as a row opens and it grows, too.
  const lowest = () => page.evaluate(() => (window as typeof window & { lowest$: number }).lowest$);
  await page.evaluate(() => {
    const w = window as typeof window & { lowest$: number }; w.lowest$ = 0;
    const look = () => { w.lowest$ = Math.max(w.lowest$, document.querySelector('[data-slot="popover-content"]')?.getBoundingClientRect().bottom ?? 0); requestAnimationFrame(look); };
    look();
  });
  await page.keyboard.press("Enter");
  await browserExpect(line(page)).toHaveAttribute("aria-expanded", "true");
  const rows = panel(page).locator("[data-task-row]");
  await browserExpect(rows).toHaveCount(2);
  await browserExpect(rows.first()).toContainText("wait-ci.sh");
  // The shadow is the surface's, not the taller box's it stands in.
  const unseen = /^(none|(rgba\(0, 0, 0, 0\)[^,]*(, )?)+)$/;
  await browserExpect(panel(page)).toHaveCSS("box-shadow", unseen);
  await browserExpect(panel(page).locator('[data-slot="popover-content"]')).not.toHaveCSS("box-shadow", unseen);
  await rows.first().focus();
  await page.keyboard.press("Enter");
  await browserExpect(panel(page)).toContainText("output of b1");
  await browserExpect(panel(page).getByRole("button", { name: "Back", exact: true })).toBeFocused();
  expect(await lowest()).toBeGreaterThan(0);
  expect(await lowest()).toBeLessThanOrEqual((await line(page).boundingBox())!.y);
  // The rail stays out of it.
  await browserExpect(page.getByRole("complementary", { name: "Tasks" })).toHaveCount(0);
  const move = panel(page).getByRole("button", { name: "Move to background" }), stop = panel(page).getByRole("button", { name: "Stop task" });
  answer = false;
  await move.click();
  await browserExpect(panel(page).getByRole("status").filter({ hasText: "Couldn't move it" })).toBeVisible();
  answer = true;
  await move.click();
  await browserExpect.poll(() => calls.at(-1)).toBe("background dm:owner toolu_b1");
  run("dm:owner", command("b1", CI), command("b2", "npm test"));
  await browserExpect(move).toHaveCount(0);
  await stop.click();
  await browserExpect.poll(() => calls.at(-1)).toBe("stop dm:owner b1");
  await panel(page).getByRole("button", { name: "Back", exact: true }).focus();
  await page.keyboard.press("Enter");
  await browserExpect(rows.first()).toBeFocused();
  await page.keyboard.press("Escape");
  await browserExpect(panel(page)).toHaveCount(0);
  await browserExpect(line(page)).toBeFocused();
});

it("what is being read stays though the command ends meanwhile, and says how it ended; closed, the line is gone and the keyboard is by the conversation", async () => {
  const page = await open();
  run("dm:owner", command("b1", CI));
  await line(page).click();
  await panel(page).locator("[data-task-row]").click();
  await browserExpect(panel(page)).toContainText("output of b1");
  run("dm:owner", command("b1", CI, { status: "failed" }));
  await browserExpect(panel(page)).toContainText("shell · Failed");
  await browserExpect(panel(page)).toContainText("output of b1");
  await browserExpect(panel(page).getByRole("button", { name: "Stop task" })).toHaveCount(0);
  await browserExpect(line(page)).toHaveAccessibleName("Failed");
  await page.keyboard.press("Escape");
  await browserExpect(page.getByTestId("conversation-work")).toHaveCount(0);
  await browserExpect(page.locator("#conversation")).toBeFocused();
});

it("closed, it takes the keyboard from nobody who has moved on while it fades out", async () => {
  const page = await open();
  for (const ended of [true, false]) {
    run("dm:owner", command("b1", CI));
    await line(page).click();
    await panel(page).locator("[data-task-row]").click();
    if (ended) { run("dm:owner", command("b1", CI, { status: "completed" })); await browserExpect(panel(page)).toContainText("shell · Done"); }
    // In one go: the panel is still fading out as the message box has the keyboard.
    await panel(page).getByRole("button", { name: "Back", exact: true }).focus();
    const fading = await page.evaluate(() => {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      document.querySelector<HTMLElement>("#message")!.focus();
      return !!document.querySelector('[data-slot="popover-frame"]');
    });
    expect(fading).toBe(true);
    await browserExpect(page.locator('[data-slot="popover-frame"]')).toHaveCount(0);
    await page.waitForTimeout(100); // wait-ok: a window in which the keyboard must not be taken
    await browserExpect(input(page)).toBeFocused();
  }
});

it("a row that ends and joins the fold gives the keyboard to the fold, when it had it", async () => {
  const page = await open();
  const done = command("b1", "npm run lint", { status: "completed" });
  run("dm:owner", done, command("b2", "npm test"), command("b3", CI, { taskType: "monitor" }));
  await line(page).click();
  await browserExpect(panel(page).locator('[data-task-row="b2"] [data-task-kind]')).toHaveText("shell");
  await browserExpect(panel(page).locator('[data-task-row="b3"] [data-task-kind]')).toHaveText("monitor");
  await panel(page).locator('[data-task-row="b2"]').focus();
  run("dm:owner", done, command("b2", "npm test", { status: "completed" }), command("b3", CI));
  await browserExpect(panel(page).getByRole("button", { name: "2 shell commands done" })).toBeFocused();
  // Not when another row has it.
  await panel(page).locator('[data-task-row="b3"]').focus();
  run("dm:owner", done, command("b2", "npm test", { status: "completed" }), command("b4", "npm run lint", { status: "completed" }), command("b3", CI));
  await browserExpect(panel(page).getByRole("button", { name: "3 shell commands done" })).toBeVisible();
  await browserExpect(panel(page).locator('[data-task-row="b3"]')).toBeFocused();
});

it("each conversation has its own only: a project's and a group's look the same, and there offer nothing to act on", async () => {
  const page = await open();
  run("telegram:-1", command("g1", "make book-list"));
  run(project, command("p1", "npm run build"));
  // Nothing tells of another conversation's.
  await browserExpect(page.getByRole("button", { name: "Tasks", exact: true })).toBeVisible();
  await browserExpect(page.getByTestId("conversation-work")).toHaveCount(0);
  for (const [name, output, own] of [["Autumn launch", "output of p1", "npm run"], ["Book club", "output of g1", "make"]] as const) {
    if (name === "Book club") { await page.getByRole("button", { name: /^Session/ }).click(); await page.getByRole("menuitemradio", { name: /Book club/ }).click();
      // Gone, it has handed focus back: that would close what is opened before.
      await browserExpect(page.getByRole("menu")).toHaveCount(0); await browserExpect(page.getByRole("button", { name: /^Session/ })).toBeFocused(); }
    else await page.locator("#sidebar").getByText(name, { exact: true }).click();
    await browserExpect(line(page)).toHaveAccessibleName(new RegExp(`^1 running in the background.*${own}`));
    await line(page).click();
    await browserExpect(panel(page).locator("[data-task-row]")).toHaveCount(1);
    await panel(page).locator("[data-task-row]").click();
    await browserExpect(panel(page)).toContainText(output);
    await browserExpect(panel(page).getByRole("button", { name: /Stop task|Move to background/ })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await browserExpect(panel(page)).toHaveCount(0);
  }
});

it("a secret in a command is not shown", async () => {
  const page = await open();
  run("dm:owner", command("b1", "Bearer=1 curl -H 'Authorization: Bearer sk-ant-api03-abcdefghijklmnopqrstuvwxyz' https://example.com"));
  await line(page).click();
  await browserExpect(panel(page).locator("[data-task-row]")).toBeVisible();
  expect(await page.content()).not.toContain("sk-ant-api03");
});

for (const width of [1280, 390]) it(`beside the status line and a suggestion nothing overlaps and nothing moves, ${width} wide`, async () => {
  const page = await open({ width, height: 800 });
  mockSdk.responseFn = () => "Done.";
  await input(page).fill("Hello"); await input(page).press("Enter");
  await browserExpect(page.getByText("Done.", { exact: true })).toBeVisible();
  await browserExpect(page.locator(".feedback")).toHaveText("", { timeout: 5_000 });
  const sdk = mockSdk.queryControllers.at(-1)!;
  // Everything the conversation's place is, in any frame from here on.
  const places = () => page.evaluate(() => (window as typeof window & { places$: Set<string> }).places$.size);
  await browserExpect.poll(() => page.evaluate(() => document.querySelector("[data-slot=message-scroller-viewport]")!.getAnimations({ subtree: true }).length)).toBe(0);
  await page.evaluate(() => {
    const w = window as typeof window & { places$: Set<string> }, view = document.querySelector("[data-slot=message-scroller-viewport]")!;
    w.places$ = new Set();
    const look = () => { w.places$.add(`${view.scrollTop} ${view.clientHeight} ${document.querySelector("form.composer")!.getBoundingClientRect().top}`); requestAnimationFrame(look); };
    look();
  });
  const apart = async (left: ReturnType<Page["locator"]>) => {
    const [a, b, form] = [(await left.boundingBox())!, (await page.getByTestId("conversation-work").boundingBox())!, (await page.locator("form.composer").boundingBox())!];
    expect(a.x + a.width).toBeLessThanOrEqual(b.x);
    expect(b.x + b.width).toBeLessThanOrEqual(form.x + form.width + 0.5);
    expect(Math.max(a.y + a.height, b.y + b.height)).toBeLessThanOrEqual(form.y);
    // Whole, and what is cut is cut by an ellipsis inside its own box.
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  };
  sdk.pushEvent({ type: "prompt_suggestion", suggestion: "Try it again, with every file this time and a summary of what changed at the end of it, in one table, please." });
  const chip = page.getByRole("button", { name: /^Try it again/ });
  await browserExpect(chip).toBeVisible();
  run("dm:owner", command("b1", CI));
  await browserExpect(line(page)).toHaveAccessibleName(/^1 running in the background/);
  await browserExpect(page.getByTestId("conversation-work")).toHaveCSS("opacity", "1");
  await apart(chip);
  // Opened, it lies over the messages; they stay where they are.
  await line(page).click();
  await browserExpect(panel(page).locator("[data-task-row]")).toBeVisible();
  const over = (await panel(page).boundingBox())!;
  expect(over.x).toBeGreaterThanOrEqual(0);
  expect(over.x + over.width).toBeLessThanOrEqual(width);
  await page.keyboard.press("Escape");
  await browserExpect(panel(page)).toHaveCount(0);
  expect(await places()).toBe(1);

  // The status line speaks: the suggestion goes, the line keeps its place.
  const at = (await line(page).boundingBox())!;
  mockSdk.responseFn = () => new Promise(() => {});
  await input(page).fill("Go on"); await input(page).press("Enter");
  await browserExpect(page.getByRole("button", { name: "Stop Tomo" })).toBeVisible();
  mockSdk.queryControllers.at(-1)!.pushEvent({ type: "tool_progress", tool_use_id: "t1", tool_name: "Bash", parent_tool_use_id: null, elapsed_time_seconds: 42 });
  await browserExpect(page.locator(".feedback")).toContainText(/Bash · 4\ds/);
  await browserExpect(chip).toHaveCount(0);
  await apart(page.locator(".feedback"));
  const now = (await line(page).boundingBox())!;
  expect([now.x, now.y, now.width]).toEqual([at.x, at.y, at.width]);
  // It ends: gone, the composer where it was.
  const top = (await page.locator("form.composer").boundingBox())!.y;
  run("dm:owner");
  await browserExpect(page.getByTestId("conversation-work")).toHaveCount(0);
  expect((await page.locator("form.composer").boundingBox())!.y).toBe(top);
});
