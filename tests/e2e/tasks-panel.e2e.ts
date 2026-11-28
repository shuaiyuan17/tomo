/** The Tasks rail: how each kind of task is marked, the tree lines under a parent, and rows that leave. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chromium, expect as browserExpect, type Browser, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, SessionStore, installAgentTestHooks, mockConfig } from "../helpers/agent-harness.js";
import { WebChannel } from "../../src/channels/web.js";
import { WebSupervisor } from "../../src/web/supervisor.js";
import { watchBus } from "../../src/watch/bus.js";
import { OutgoingMediaStore, outgoingImagesDir } from "../../src/web/outgoing-media.js";
import { uploadsDir } from "../../src/web/uploads.js";

installAgentTestHooks();
let agent: Agent;
let channel: WebChannel;
let provider: MockChannel;
let supervisor: WebSupervisor;
let browser: Browser;
let page: Page;
let url: string;
/** The model a subagent's transcript names, when a test gives one. */
let taskModel: string | undefined;
beforeEach(async () => {
  taskModel = undefined;
  watchBus.reset();
  mockConfig.identities = [{ name: "owner", channels: { telegram: "test-owner" }, replyPolicy: "last-active" }];
  const store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
  store.setChatTitle("telegram:-1", "Test group");
  store.append("telegram:-1", { role: "user", content: "A shared group note.", channel: "telegram", timestamp: Date.now() });
  agent = new Agent(); channel = new WebChannel(mockConfig.owner, undefined, { compact: (key, settled) => agent.requestOwnerCompact(key, settled),
    outgoingMedia: new OutgoingMediaStore(outgoingImagesDir(mockConfig.workspaceDir), { isPrivate: (path) => path.includes("/memory/private/") }),
    uploads: { dir: uploadsDir(mockConfig.tomoHome), workspaceDir: mockConfig.workspaceDir }, taskModel: async () => taskModel }); provider = new MockChannel("telegram");
  supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0 });
  channel.attach(supervisor); agent.addChannel(channel); agent.addChannel(provider);
  await channel.start();
  expect(supervisor.status().port).toBeTypeOf("number");
  url = `http://127.0.0.1:${supervisor.status().port}`;
  browser = await chromium.launch(); page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(`${url}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}`);
  await browserExpect(page.getByText("Connected", { exact: true })).toBeVisible();
  expect(new URL(page.url()).searchParams.has("t")).toBe(false);
});
afterEach(async () => { await browser?.close(); await agent.stop(); });

const task = (taskId: string, taskType: string, description: string, extra: Record<string, unknown> = {}) =>
  ({ taskId, taskType, description, ambient: false, background: true, startedAt: Date.now() - 10_000, ...extra });
const rail = () => page.getByRole("complementary", { name: "Tasks" });
const row = (name: RegExp) => rail().locator("li").filter({ has: page.getByRole("button", { name }) });

it("names each task's kind in words under its title, shell tasks by their label; children hang off CSS tree lines", async () => {
  watchBus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [
    task("p1", "local_agent", "Review the release", { subagentType: "Explore" }),
    task("c1", "local_bash", "Rerun the codex review of #539 via stdin", { parentTaskId: "p1" }),
    task("c2", "local_bash", "cd /Users/alex/repo && npm test", { parentTaskId: "p1" }),
    task("m1", "monitor", "Watch the CI run"),
  ] });
  await page.getByRole("button", { name: /^Tasks/ }).click();
  // The kind is text in the row's small line, the same for every kind of row: no icon or pill to tell one from another.
  await browserExpect(row(/Review the release/).locator("[data-task-kind]")).toHaveText("Explore");
  await browserExpect(row(/npm test/).locator("[data-task-kind]")).toHaveText("shell");
  await browserExpect(row(/Watch the CI run/).locator("[data-task-kind]")).toHaveText("monitor");
  await browserExpect(rail().locator("[data-task-icon]")).toHaveCount(0);
  // One row style: every row's title starts at the same distance from its own left edge, after its mark.
  const inset = (name: RegExp) => row(name).evaluate((li) => li.querySelector("[data-row-title]")!.getBoundingClientRect().left - li.getBoundingClientRect().left);
  expect(new Set(await Promise.all([/Review the release/, /Rerun the codex/, /npm test/, /Watch the CI run/].map(inset))).size).toBe(1);
  // A description in words is the label, whole; a command line keeps its short name.
  await browserExpect(row(/Rerun the codex/).locator("[data-shell-label]")).toHaveText("Rerun the codex review of #539 via stdin");
  await browserExpect(row(/npm test/).locator("[data-shell-label]")).toHaveText("npm test");
  // Tree lines: the first child's line goes on to its sibling, the last one's stops at its elbow; top-level rows have none.
  const lines = (name: RegExp) => row(name).locator("[data-tree-lines] [data-tree-line]").evaluateAll((els) => els.map((el) => el.getAttribute("data-tree-line")));
  expect(await lines(/Rerun the codex/)).toEqual(["stem", "elbow"]);
  expect(await lines(/npm test/)).toEqual(["elbow"]);
  await browserExpect(row(/Review the release/).locator("[data-tree-lines]")).toHaveCount(0);
  await browserExpect(row(/Watch the CI run/).locator("[data-tree-lines]")).toHaveCount(0);
  await browserExpect(row(/Rerun the codex/).locator("[data-tree-lines]")).toHaveAttribute("aria-hidden", "true");
  // Drawn, not typed: no box-drawing characters in the list.
  expect(await rail().textContent()).not.toMatch(/[└├│]/);
  await page.screenshot({ path: "test-results/tasks-tree.png" });
});

it("a subagent that ended while a command it started still runs reads as working, not Done", async () => {
  const parentTask = task("p1", "local_agent", "UI demo subagent", { background: false, startedAt: Date.now() - 240_000 });
  const child = task("c1", "local_bash", "Sleep 60 seconds in background", { parentTaskId: "p1", startedAt: Date.now() - 60_000 });
  watchBus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [parentTask, child] });
  // The subagent's own turn ends; the command it started runs on.
  watchBus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [child], ended: [{ taskId: "p1", status: "completed" }] });
  await page.getByRole("button", { name: /^Tasks/ }).click();
  const parent = row(/UI demo subagent/);
  await browserExpect(parent.getByTestId("task-children-running")).toBeVisible();
  await browserExpect(parent).toContainText("Working");
  await browserExpect(parent).not.toContainText("Done");
  await browserExpect(parent).toContainText("4m");
  await parent.screenshot({ path: "test-results/tasks-children-running.png" });
});

it("rows that left do not linger as invisible gaps when the rail re-renders mid-exit", async () => {
  const kids = (status?: string) => ["k1", "k2"].map((id) => task(id, "local_bash", `git status ${id}`, { parentTaskId: "p1", ...(status ? { status, endedAt: Date.now() } : {}) }));
  watchBus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [task("p1", "local_agent", "Ship the attachments"), ...kids()] });
  await page.getByRole("button", { name: /^Tasks/ }).click();
  await browserExpect(rail().getByRole("button", { name: /git status/ })).toHaveCount(2);
  // Both finish: their cards leave, folded into one "2 shell commands done" row. Any other update
  // re-renders the rail before their exit is over (the clock does every second).
  watchBus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [task("p1", "local_agent", "Ship the attachments"), ...kids("completed")] });
  await page.waitForTimeout(80);
  watchBus.publish({ type: "tasks", sessionKey: "telegram:-1", tasks: [task("g1", "local_agent", "Group work")] });
  await browserExpect(rail()).toContainText("2 shell commands done");
  await page.waitForTimeout(600);
  await browserExpect(rail().locator("li.motion-exit")).toHaveCount(0);
});

it("a title has a line of its own, two at most; the time and the background tag sit under it, never beside it", async () => {
  const long = "Audit the rename paths and find every place a live transcript could be clobbered by a second writer during a restart";
  watchBus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [task("p1", "local_agent", long, { subagentType: "Explore", summary: "Reading src/sessions/store.ts" })] });
  await page.getByRole("button", { name: /^Tasks/ }).click();
  const button = row(/Audit the rename/).getByRole("button");
  const box = await button.evaluate((el) => {
    const title = el.querySelector<HTMLElement>("[data-row-title]")!, meta = el.querySelector<HTMLElement>("[data-row-meta]")!;
    const t = title.getBoundingClientRect(), m = meta.getBoundingClientRect(), b = el.getBoundingClientRect();
    return { lines: Math.round(t.height / parseFloat(getComputedStyle(title).lineHeight)), cut: title.scrollHeight > title.clientHeight, titleRight: t.right, buttonRight: b.right,
      metaTop: m.top, titleBottom: t.bottom, metaSize: parseFloat(getComputedStyle(meta).fontSize), titleSize: parseFloat(getComputedStyle(title).fontSize) };
  });
  expect(box.lines).toBe(2);
  expect(box.cut).toBe(true);
  // Nothing shares the title's line: it runs to the row's right padding.
  expect(box.buttonRight - box.titleRight).toBeLessThanOrEqual(12);
  expect(box.metaTop).toBeGreaterThanOrEqual(box.titleBottom);
  expect(box.metaSize).toBeLessThan(box.titleSize);
  // The small line is one line: what the task is, its state and time. The step it is on has the next.
  await browserExpect(button.locator("[data-row-meta]")).toHaveText(/^Explore · Working · \d+s · background$/);
  await browserExpect(button.locator("[data-row-detail]")).toHaveText("Reading src/sessions/store.ts");
  expect(await button.evaluate((el) => { const meta = el.querySelector("[data-row-meta]")!.getBoundingClientRect(), detail = el.querySelector("[data-row-detail]")!.getBoundingClientRect();
    return meta.height < 20 && detail.top >= meta.bottom; })).toBe(true);
  // The cut title is whole in the tooltip.
  await browserExpect(button).toHaveAttribute("title", `${long}\n\nExplore`);
  // A conversation's label is one line however long its name: the name is cut, its "group" tag never.
  watchBus.publish({ type: "tasks", sessionKey: "telegram:-1", tasks: [task("g1", "local_agent", "A group's task")] });
  const label = rail().locator("[data-rail-group]").filter({ hasText: "Test group" });
  await browserExpect(label).toHaveText("Test group · group");
  expect(await label.evaluate((el) => { const name = el.firstElementChild as HTMLElement; const style = getComputedStyle(name);
    return [style.whiteSpace, style.textOverflow, getComputedStyle(el.lastElementChild!).flexShrink, getComputedStyle(el).textTransform]; })).toEqual(["nowrap", "ellipsis", "0", "uppercase"]);
});

it("every state has a mark of its own shape and says its state in words; the mark is hidden from screen readers", async () => {
  watchBus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [
    task("r1", "local_agent", "Still going"),
    task("d1", "local_agent", "Went well", { status: "completed" }),
    task("f1", "local_agent", "Went wrong", { status: "failed" }),
    task("s1", "local_agent", "Was stopped", { status: "stopped" }),
  ] });
  await page.getByRole("button", { name: /^Tasks/ }).click();
  const shapes = new Set<string>();
  for (const [name, status, word] of [[/Still going/, "running", "Working"], [/Went well/, "done", "Done"], [/Went wrong/, "failed", "Failed"], [/Was stopped/, "stopped", "Stopped"]] as const) {
    const mark = row(name).locator("[data-status-mark]");
    await browserExpect(mark).toHaveAttribute("data-status-mark", status);
    await browserExpect(mark).toHaveAttribute("aria-hidden", "true");
    // The accessible name is the row's own text: its title and its state, in words.
    await browserExpect(rail().getByRole("button", { name: new RegExp(`${name.source}.*${word}`) })).toHaveCount(1);
    await browserExpect(row(name).locator("[data-row-state]")).toHaveText(word);
    // Not colour alone: what is drawn differs from mark to mark.
    shapes.add(await mark.evaluate((el) => { const child = el.firstElementChild!; return `${child.tagName}:${child.getAttribute("class")?.replace(/text-[\w-]+/g, "")}:${child.innerHTML.replace(/(?:fill|stroke)="[^"]*"/g, "")}`; }));
  }
  expect(shapes.size).toBe(4);
});

it("a running mark breathes, and holds still under reduced motion with its halo kept", async () => {
  watchBus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [task("r1", "local_agent", "Still going")] });
  await page.getByRole("button", { name: /^Tasks/ }).click();
  const halo = () => row(/Still going/).locator("[data-status-mark] > *").evaluate((el) => {
    const style = getComputedStyle(el, "::after");
    return { name: style.animationName, count: style.animationIterationCount, content: style.content, opacity: Number(style.opacity), running: el.getAnimations({ subtree: true }).length };
  });
  await browserExpect(row(/Still going/).locator("[data-status-mark]")).toBeVisible();
  expect(await halo()).toMatchObject({ name: "status-breathe", count: "infinite", running: 1 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  const still = await halo();
  expect(still).toMatchObject({ name: "none", running: 0, content: '""' });
  expect(still.opacity).toBeGreaterThan(0);
  expect(still.opacity).toBeLessThan(1);
});

it("a long kind and a long model, nested as deep as rows go in the narrowest rail, are cut; the state, the time, the background tag and the step are whole", async () => {
  const kind = "a-subagent-type-with-a-name-of-forty-chr";
  taskModel = "a-custom-model-with-a-very-long-identifier";
  watchBus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: ["t0", "t1", "t2", "t3", "t4"].map((id, i) =>
    task(id, "local_agent", `Level ${i}`, { subagentType: kind, startedAt: Date.now() - 3_900_000, ...(i ? { parentTaskId: `t${i - 1}` } : {}), summary: "Reading a file" })) });
  await page.getByRole("button", { name: /^Tasks/ }).click();
  const deepest = row(/Level 4/);
  await browserExpect(deepest.locator("[data-task-kind]")).toHaveText(kind);
  await browserExpect(deepest.locator("[data-row-model]")).toHaveText(taskModel);
  // The narrowest the rail can be dragged to (RAIL_MIN).
  await page.locator("#tasks-rail").evaluate((el) => { (el as HTMLElement).style.width = "280px"; });
  expect(await page.locator("#tasks-rail").evaluate((el) => el.getBoundingClientRect().width)).toBe(280);
  const seen = await deepest.evaluate((li) => {
    const box = li.querySelector("[data-row-meta]")!.getBoundingClientRect();
    // Whole: drawn, inside the small line's box, and none of its own text cut.
    const whole = (selector: string) => { const el = li.querySelector<HTMLElement>(selector)!; const r = el.getBoundingClientRect();
      return r.width > 0 && r.left >= box.left - 1 && r.right <= box.right + 1 && r.top >= box.top - 1 && r.bottom <= box.bottom + 1 && el.scrollWidth <= el.clientWidth; };
    const cut = (selector: string) => { const el = li.querySelector<HTMLElement>(selector)!; return el.scrollWidth > el.clientWidth; };
    return { state: whole("[data-row-state]"), time: whole("[data-row-time]"), timeText: li.querySelector("[data-row-time]")!.textContent, background: whole("[data-testid=task-background]"),
      kindCut: cut("[data-task-kind]"), modelCut: cut("[data-row-model]"), step: li.querySelector("[data-row-detail]")!.getBoundingClientRect().height > 0,
      inRow: box.right <= li.getBoundingClientRect().right };
  });
  expect(seen).toEqual({ state: true, time: true, timeText: "1h 05m", background: true, kindCut: true, modelCut: true, step: true, inRow: true });
});
