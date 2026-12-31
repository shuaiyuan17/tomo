/** Sub-sessions in the Tasks rail: its groups by state, and a chat with one inside the rail, beside the DM. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chromium, expect as browserExpect, type Browser, type Locator, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, agentInternals, installAgentTestHooks, mockConfig, mockSdk, resetConfig } from "../helpers/agent-harness.js";
import { webPort } from "../helpers/e2e-web.js";
import { WebChannel } from "../../src/channels/web.js";
import { WebSupervisor } from "../../src/web/supervisor.js";
import { PullRequestClient } from "../../src/agent/subsessions/pull-request-client.js";
import { watchBus } from "../../src/watch/bus.js";
import { settledBox } from "../helpers/e2e-box.js";

/** A sub-session API path as the page asks for it (`?groups=1&projects=1`, see `SUBSESSION_GROUPS`), for `page.route`. */
const subsessionsRoute = (path: string) => new RegExp(`/api/v1/subsessions${path.replaceAll("/", "\\/")}(\\?groups=1&projects=1)?$`);

installAgentTestHooks();
let agent: Agent;
let channel: WebChannel;
let supervisor: WebSupervisor;
let browser: Browser;
let page: Page;
beforeEach(async () => {
  watchBus.reset();
  resetConfig({ identities: [{ name: "owner", channels: { telegram: "test-owner" }, replyPolicy: "last-active" }],
    subsessions: { ...mockConfig.subsessions, enabled: true }, tomoHome: mockConfig.tomoHome });
  agent = new Agent();
  channel = new WebChannel(mockConfig.owner, undefined, { subsessions: agent.webSubsessions() });
  supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0, subsessionsViewed: () => agent.subsessionsViewed() });
  channel.attach(supervisor); agent.addChannel(channel); agent.addChannel(new MockChannel("telegram"));
  agent.onSubsessionsChanged(() => channel.publishSubsessionsChanged());
  await agent.start();
  // A task's turn never ends here: it stays active, "Working".
  mockSdk.responseFn = () => new Promise(() => {});
  await channel.start();
  // Scrollbars as the owner's browser draws them (Playwright hides them by default): one that takes room must not
  // push the rail's content off centre.
  browser = await chromium.launch({ ignoreDefaultArgs: ["--hide-scrollbars"] }); page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  // The page reads the list once it connects. Wait for that read to be answered: still in flight, the
  // daemon can answer it after a test's spawn (the `subsessions` event that follows is debounced 250 ms,
  // so this stale answer lands first), and a page.route the test installs meanwhile never sees it.
  const firstList = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/v1/subsessions", { timeout: 10_000 });
  await Promise.all([firstList, (async () => {
    await page.goto(`http://127.0.0.1:${(await webPort(supervisor))}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}`);
    await browserExpect(page.getByText("Connected", { exact: true })).toBeVisible();
  })()]);
});
afterEach(async () => { await browser?.close(); await agent.stop(); });

const rail = () => page.getByRole("complementary", { name: "Tasks" });
/** The title bar's button that shows an opened task's conversation, and goes back to what the task is now. */
const toggle = () => rail().getByTestId("subsession-talk-toggle");
const part = (name: "Now" | "Conversation") => rail().getByRole("group", { name, exact: true });
/** Which part is in sight, as the button says it too. */
const selected = async (name: "Now" | "Conversation") => {
  await browserExpect(toggle()).toHaveAttribute("aria-pressed", String(name === "Conversation"));
  await browserExpect(part(name)).toBeVisible();
  await browserExpect(part(name === "Now" ? "Conversation" : "Now")).toHaveCount(0);
};

it("lists the owner's sub-sessions under their state and opens one as a chat in the rail, beside the DM", async () => {
  expect(agent.subsessions!.spawn("dm:owner", { title: "Draft the release notes", brief: "Draft the 1.9 notes.", quote: ["start the 1.9 notes"] }).ok).toBe(true);
  // A group's task is listed with the owner's (see the next test), and counted with it.
  expect(agent.subsessions!.spawn("telegram:-1", { title: "A group's task", brief: "x" }).ok).toBe(true);
  // The Tasks button counts what the list has at work: the owner's and the group's.
  await browserExpect(page.getByRole("button", { name: /^Tasks/ })).toContainText("2");
  await page.getByRole("button", { name: /^Tasks/ }).click();
  const group = rail().getByTestId("subsessions-working");
  await browserExpect(group.locator("[data-rail-group]")).toHaveText("Working");
  const row = group.locator('[data-subsession-row="s1"]');
  // Its id is nowhere on the page.
  await browserExpect(row).not.toContainText("s1");
  await browserExpect(row).toContainText("Draft the release notes");
  await browserExpect(row).toContainText("Working");
  // The model its turns run on is not in the list: it is in the row's card (here the configured default), under the title.
  await browserExpect(row).not.toContainText("Sonnet 5");
  await row.getByRole("button").hover();
  await browserExpect(page.getByTestId("row-card")).toContainText(/^Draft the release notes.*Working · Sonnet 5 · /);
  await page.mouse.move(5, 5);
  await browserExpect(page.getByTestId("row-card")).toHaveCount(0);
  // The group's is in the same list, after the owner's older one, named by its group (one with no name known: by what it is).
  await browserExpect(group.locator("[data-subsession-row]")).toHaveCount(2);
  await browserExpect(group.locator('[data-subsession-row="s2"] [data-row-group]')).toHaveText("Group conversation");

  await row.getByRole("button").click();
  const chat = rail().locator('[data-subsession="s1"]');
  await browserExpect(chat.getByRole("heading")).toHaveText("Draft the release notes");
  // Nothing said yet: the page opens on what the task is now, its brief a press away at the foot; the header says the model.
  await browserExpect(chat.getByTestId("subsession-model")).toHaveText("Sonnet 5");
  await chat.getByRole("button", { name: "Brief" }).click();
  await browserExpect(chat.getByLabel("Brief")).toContainText("start the 1.9 notes");
  // The DM stays on screen and usable beside it.
  await browserExpect(page.locator("#message")).toBeVisible();
  // Both input bars, empty, are the same height and share a bottom edge (composer-frame.ts).
  const bar = (field: string) => page.locator(field).evaluate((el) => { const r = el.closest("form")!.getBoundingClientRect(); return [Math.round(r.height), Math.round(r.bottom)]; });
  expect(await bar("[data-testid=subsession-input]")).toEqual(await bar("#message"));

  const input = chat.getByTestId("subsession-input");
  await input.fill("Lead with the web panel");
  await input.press("Enter");
  await browserExpect(chat.locator('[data-from="owner"]').filter({ hasText: "Lead with the web panel" })).toBeVisible();
  await browserExpect.poll(() => agent.subsessions!.get("s1")!.conversation.map((e) => `${e.from}:${e.text}`)).toEqual(["owner:Lead with the web panel"]);
  // It went to the task, not to the DM.
  await browserExpect(page.locator("main article").filter({ hasText: "Lead with the web panel" })).toHaveCount(0);

  // What the task says back shows up live.
  await agent.subsessions!.reply("task:s1", "Will do: it leads the notes.");
  await browserExpect(chat.locator('[data-from="task"]').filter({ hasText: "Will do: it leads the notes." })).toBeVisible();

  await chat.getByRole("button", { name: "Back to tasks" }).click();
  await browserExpect(rail().getByTestId("subsessions-working")).toBeVisible();
});

it("lists the groups' sub-sessions with the owner's, each ending with its group's name; a group's question is its chat's to answer, yet the owner can answer it from the rail", async () => {
  const service = agent.subsessions!;
  mockConfig.subsessions = { ...mockConfig.subsessions, maxRunning: 5 };
  const sessions = agentInternals(agent).sessions;
  sessions.ensureEntry("telegram:-1");
  sessions.setChatTitle("telegram:-1", "Book club");
  expect(service.spawn("dm:owner", { title: "My own work", brief: "b" }).ok).toBe(true);
  expect(service.spawn("telegram:-1", { title: "Pick the next book", brief: "b" }).ok).toBe(true);
  expect(service.spawn("telegram:-1", { title: "Find a venue", brief: "b" }).ok).toBe(true);
  // Neither the owner's nor a group's: never shown.
  expect(service.spawn("telegram:777", { title: "Someone else's", brief: "b" }).ok).toBe(true);
  await browserExpect.poll(() => service.get("s3")!.status).toBe("active");
  expect(await service.ask("task:s3", "Library or café?")).toMatchObject({ ok: true });

  // The group's question goes to the group's chat, not to the owner: nothing under Needs you.
  await browserExpect(page.getByTestId("tasks-badge")).toHaveAttribute("data-badge", "running");
  await page.getByRole("button", { name: /^Tasks/ }).click();
  await browserExpect(rail().getByTestId("subsessions-asking")).toHaveCount(0);
  await browserExpect(rail().getByTestId("subsessions-working").locator('[data-subsession-row="s1"]')).toBeVisible();
  // The groups' work is in the same list, in sight, nothing folded.
  const groups = rail().getByTestId("subsessions-working");
  await browserExpect(groups.locator("[data-rail-fold]")).toHaveCount(0);
  await browserExpect(groups.locator("[data-subsession-row]")).toHaveCount(3);
  await browserExpect(rail().locator('[data-subsession-row="s1"] [data-row-group]')).toHaveCount(0);
  const other = groups.locator('[data-subsession-row="s2"]');
  await browserExpect(other).toContainText("Pick the next book");
  await browserExpect(other.locator("[data-row-group]")).toHaveText("Book club");
  const question = groups.locator('[data-subsession-row="s3"]');
  await browserExpect(question).toContainText("Find a venue");
  await browserExpect(question).not.toContainText("Library or café?");
  await browserExpect(question.locator("[data-row-group]")).toHaveText("Book club");
  await browserExpect(rail()).not.toContainText("Someone else's");

  // Answered from the rail: the owner's word reaches the group's task, which stays the group's.
  await question.getByRole("button").click();
  const chat = rail().locator('[data-subsession="s3"]');
  await browserExpect(chat.getByTestId("subsession-group")).toHaveText("In Book club");
  // Writing there is writing where the group can see it: the box says so, and a screen reader hears it with the field.
  await browserExpect(chat.getByTestId("subsession-group-note")).toHaveText("Book club will see what you write here.");
  await browserExpect(chat.getByTestId("subsession-input")).toHaveAccessibleDescription("Book club will see what you write here.");
  const input = chat.getByTestId("subsession-input");
  await input.fill("The library");
  await input.press("Enter");
  await browserExpect.poll(() => service.get("s3")!.conversation.filter((e) => e.from === "owner").map((e) => e.text)).toEqual(["The library"]);
  expect(service.get("s3")).toMatchObject({ parentKey: "telegram:-1" });
  expect(service.get("s3")!.askViaMain).toBeUndefined();
  await browserExpect(page.getByTestId("tasks-badge")).toHaveAttribute("data-badge", "running");
});

it("is three groups by state, a conversation's own subagents under them after the tasks; an ended task from an earlier day is folded away under Done until asked for", async () => {
  const service = agent.subsessions!;
  const store = (service as unknown as { store: { now: () => number } }).store;
  const clock = store.now;
  // A turn never ends here, so each task holds a running slot for good: room for all five (resetConfig puts it back).
  mockConfig.subsessions = { ...mockConfig.subsessions, maxRunning: 5 };
  const start = async (id: string, title: string) => {
    expect(service.spawn("dm:owner", { title, brief: "b" }).ok).toBe(true);
    await browserExpect.poll(() => service.get(id)!.status).toBe("active");
  };
  /** Ended yesterday on any clock: 26 hours ago (inside the 72 hours the daemon lists an ended task for). */
  const yesterday = async (end: () => unknown) => { store.now = () => Date.now() - 26 * 60 * 60 * 1000; try { await end(); } finally { store.now = clock; } };
  await start("s1", "Old cancelled work");
  await start("s2", "Old finished work");
  await yesterday(async () => {
    expect((await service.cancel("s1", "test")).ok).toBe(true);
    expect(service.finish("task:s2", "Done.").ok).toBe(true);
  });
  await start("s3", "Old review to merge");
  await yesterday(() => expect(service.finish("task:s3", "PR is up.", "Review and merge the PR").ok).toBe(true));
  await start("s4", "Work still going");
  await start("s5", "Finished this morning");
  expect(service.finish("task:s5", "Done.").ok).toBe(true);
  const running = (taskId: string, description: string) => ({ taskId, taskType: "local_agent", description, ambient: false, background: true, startedAt: Date.now() - 10_000 });
  watchBus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [running("d1", "Review the release")] });
  watchBus.publish({ type: "tasks", sessionKey: "telegram:-1", tasks: [running("g1", "Group work")] });

  await page.getByRole("button", { name: /^Tasks/ }).click();
  await browserExpect(rail().locator('[data-subsession-row="s4"]')).toBeVisible();
  // The last change to the table has reached the page (the `subsessions` event is debounced).
  await browserExpect(rail().locator('[data-subsession-row="s5"]')).toContainText("Done");
  await browserExpect(rail().getByRole("button", { name: /Group work/ })).toBeVisible();
  // Three groups and no other: no conversation has a label of its own.
  await browserExpect(rail().locator("[data-rail-group]")).toHaveText(["Needs you", "Working", "Done"]);
  // Under "Working", top to bottom: the task, then the subagents, the owner conversation's and the group's, which says it is another conversation's (by name where the page knows it: tasks-panel.e2e.ts).
  const working = rail().getByTestId("subsessions-working");
  const tops = await Promise.all([working.locator("[data-rail-group]"), working.locator('[data-subsession-row="s4"]'), working.getByRole("button", { name: /Review the release/ }), working.getByRole("button", { name: /Group work/ }), rail().getByTestId("subsessions-done")]
    .map(async (part) => (await settledBox(part)).y));
  const [label, taskRow, mine, theirs, doneGroup] = tops as [number, number, number, number, number];
  expect(label).toBeLessThan(taskRow);
  expect(taskRow).toBeLessThan(Math.min(mine, theirs));
  expect(Math.max(mine, theirs)).toBeLessThan(doneGroup);
  expect(mine).not.toBe(theirs);
  await browserExpect(working.getByRole("button", { name: /Review the release/ }).locator("[data-row-group]")).toHaveCount(0);
  await browserExpect(working.getByRole("button", { name: /Group work/ }).locator("[data-row-group]")).toHaveText("Conversation");
  // The tasks and the subagents under them are one column: a row's mark and its gap to the next are the same.
  const gaps = await working.locator("li").evaluateAll((rows) => rows.map((row, i) => i ? Math.round(row.getBoundingClientRect().top - rows[i - 1]!.getBoundingClientRect().bottom) : 0).slice(1));
  expect(gaps).toEqual([2, 2]);
  // Yesterday's: the one still going and the one that needs the owner stay; the cancelled and the finished one are folded away.
  const rows = () => rail().locator("[data-subsession-row]").evaluateAll((els) => els.map((el) => el.getAttribute("data-subsession-row")));
  await browserExpect.poll(rows).toEqual(["s3", "s4", "s5"]);
  const earlier = rail().getByTestId("subsessions-earlier");
  await browserExpect(earlier).toHaveText("2 earlier");
  // The fold is the last thing under "Done".
  expect(await rail().getByTestId("subsessions-done").evaluate((group) => group.lastElementChild!.contains(group.querySelector('[data-testid="subsessions-earlier"]')))).toBe(true);
  await browserExpect(earlier).toHaveAttribute("aria-expanded", "false");
  await earlier.click();
  await browserExpect(earlier).toHaveAttribute("aria-expanded", "true");
  // They open under the row that offered them, newest first.
  await browserExpect.poll(rows).toEqual(["s3", "s4", "s5", "s2", "s1"]);
  expect((await earlier.boundingBox())!.y).toBeLessThan((await rail().locator('[data-subsession-row="s2"]').boundingBox())!.y);
  await earlier.click();
  await browserExpect.poll(rows).toEqual(["s3", "s4", "s5"]);
});

it("a task that ends goes from Working to Done as one row that drops in where it lands, with the keyboard that was on it; so does a subagent, and a group with nobody left loses its label", async () => {
  expect(agent.subsessions!.spawn("dm:owner", { title: "x", brief: "x" }).ok).toBe(true);
  const base = { status: "active", working: true, createdAt: 1, lastActivityAt: Date.now() - 60_000, activeMs: 0, revision: 1, writable: true };
  let tasks: Record<string, unknown>[] = [{ ...base, id: "s1", title: "Count the stems" }, { ...base, id: "s2", title: "Sort the seeds", createdAt: 2 }];
  await page.route(subsessionsRoute(""), (route) => route.fulfill({ json: { available: true, tasks } }));
  channel.publishSubsessionsChanged();
  const agentTask = (extra: Record<string, unknown> = {}) => ({ taskId: "d1", taskType: "local_agent", description: "Read the log", ambient: false, background: true, startedAt: Date.now() - 10_000, ...extra });
  watchBus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [agentTask()] });
  await page.getByRole("button", { name: /^Tasks/ }).click();
  const working = rail().getByTestId("subsessions-working"), done = rail().getByTestId("subsessions-done");
  const listed = (group: Locator) => group.locator("[data-rail-row]").evaluateAll((rows) => rows.map((row) => row.getAttribute("data-rail-row")!.split("/").at(-1)));
  await browserExpect.poll(() => listed(working)).toEqual(["s1", "s2", "d1"]);
  await browserExpect(done).toHaveCount(0);
  // Every row drawn from here on: the most there ever are of one, and whether it came with its entrance.
  await rail().evaluate((el) => {
    const w = window as typeof window & { seen: Record<string, { most: number; dropped: boolean }> }; w.seen = {};
    const look = () => { const count: Record<string, number> = {};
      for (const row of el.querySelectorAll<HTMLElement>("[data-rail-row]")) { const id = row.dataset.railRow!; count[id] = (count[id] ?? 0) + 1; const was = w.seen[id] ?? { most: 0, dropped: false };
        w.seen[id] = { most: Math.max(was.most, count[id]), dropped: was.dropped || !!row.closest("li")!.className.includes("motion-drop") }; } };
    new MutationObserver(look).observe(el, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
  });
  const seen = () => page.evaluate(() => (window as typeof window & { seen: Record<string, { most: number; dropped: boolean }> }).seen);

  await working.locator('[data-subsession-row="s1"]').getByRole("button").focus();
  tasks = [{ ...tasks[0], status: "finished", working: false, endedAt: Date.now(), result: "Forty-two stems." }, tasks[1]!];
  channel.publishSubsessionsChanged();
  await browserExpect.poll(() => listed(done)).toEqual(["s1"]);
  await browserExpect(done.locator("[data-rail-group]")).toHaveText("Done");
  await browserExpect(done.locator('[data-subsession-row="s1"]').getByRole("button")).toBeFocused();
  await browserExpect.poll(() => listed(working)).toEqual(["s2", "d1"]);
  expect((await seen())["task/s1"]).toEqual({ most: 1, dropped: true });

  // The subagent ends: under "Done" too, after the task, the keyboard still on it.
  await working.getByRole("button", { name: /Read the log/ }).focus();
  watchBus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [agentTask({ status: "completed", endedAt: Date.now() })] });
  await browserExpect.poll(() => listed(done)).toEqual(["s1", "d1"]);
  await browserExpect(done.getByRole("button", { name: /Read the log/ })).toBeFocused();
  const rows = await seen();
  expect(Object.entries(rows).filter(([id]) => id.endsWith("/d1")).map(([, row]) => row)).toEqual([{ most: 1, dropped: true }]);
  // Tab goes on down the rows as drawn; the last task ends, and "Working" goes with it.
  await browserExpect.poll(() => listed(working)).toEqual(["s2"]);
  tasks = [tasks[0]!, { ...tasks[1], status: "failed", working: false, endedAt: Date.now() }];
  channel.publishSubsessionsChanged();
  await browserExpect(rail().locator("[data-rail-group]")).toHaveText(["Done"]);
  await browserExpect.poll(() => listed(done)).toEqual(["s2", "s1", "d1"]);
  // Not a success: its word says so, in the colour of a failure, and its mark is not the tick.
  const failed = done.locator('[data-subsession-row="s2"]');
  await browserExpect(failed.locator("[data-row-state]")).toHaveText("Failed");
  const colours = await done.evaluate((group) => Object.fromEntries(["s1", "s2"].map((id) => [id, getComputedStyle(group.querySelector(`[data-subsession-row="${id}"] [data-row-state]`)!).color])));
  expect(colours.s2).not.toBe(colours.s1);
});

it("shows a task's own model, and a task waiting on a check-back with background work still running as working", async () => {
  expect(agent.subsessions!.spawn("dm:owner", { title: "Long build", brief: "b", model: "fable" }).ok).toBe(true);
  await page.getByRole("button", { name: /^Tasks/ }).click();
  const row = rail().locator('[data-subsession-row="s1"]');
  // Its own model, in the row's card (the list itself names no model).
  await row.getByRole("button").hover();
  await browserExpect(page.getByTestId("row-card")).toContainText(" · Fable 5.2 · ");
  await page.mouse.move(5, 5);
  await browserExpect(page.getByTestId("row-card")).toHaveCount(0);
  // As a turn that ends with a check-back scheduled and a background command still running leaves it.
  const moved = (agent.subsessions as unknown as { store: { transition: (id: string, e: string, o: object) => { ok: boolean } } })
    .store.transition("s1", "wait_external", { reason: "waiting for its scheduled check-back", expectFrom: ["active"] });
  expect(moved.ok).toBe(true);
  vi.spyOn(agentInternals(agent).liveSessionManager, "hasBackgroundWork").mockImplementation((key) => key === "task:s1");
  channel.publishSubsessionsChanged();
  await browserExpect(row).toContainText("Waiting on background work");
  await row.getByRole("button").click();
  await browserExpect(rail().getByTestId("subsession-state")).toContainText("Waiting on background work");
  await browserExpect(rail().locator('[data-subsession="s1"]').getByTestId("subsession-model")).toContainText("Fable 5.2");
});

it("an ended task reads, but cannot be written to", async () => {
  mockSdk.responseFn = () => "ok";
  agent.subsessions!.spawn("dm:owner", { title: "Old work", brief: "b" });
  await agent.subsessions!.cancel("s1", "test");
  await page.getByRole("button", { name: /^Tasks/ }).click();
  const row = rail().locator('[data-subsession-row="s1"]');
  await browserExpect(row).toContainText("Cancelled");
  await row.getByRole("button").click();
  await browserExpect(rail().getByTestId("subsession-input")).toBeDisabled();
  await browserExpect(rail()).toContainText("This task has ended");
});

it("a failed read of the list or of a chat is tried again, and a table that is briefly unreadable is not taken for a task that is gone", async () => {
  let listFails = 1, detailFails = 1;
  await page.route(subsessionsRoute(""), (route) => listFails-- > 0
    ? route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ available: false, tasks: [] }) }) : route.fallback());
  await page.route(subsessionsRoute("/s1"), (route) => detailFails-- > 0
    ? route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "subsessions_unavailable" }) }) : route.fallback());
  agent.subsessions!.spawn("dm:owner", { title: "Retry me", brief: "b" });
  await page.getByRole("button", { name: /^Tasks/ }).click();
  const row = rail().locator('[data-subsession-row="s1"]');
  await browserExpect(row).toBeVisible({ timeout: 10_000 });
  await row.getByRole("button").click();
  const input = rail().getByTestId("subsession-input");
  await browserExpect(rail()).not.toContainText("no longer available");
  await browserExpect(input).toBeEnabled({ timeout: 10_000 });
  // The retry is on a timer (SUBSESSIONS_RETRY_MS for the list, and the chat's
  // own); the input can be enabled before it fires, so wait for the second read
  // rather than asserting it already happened.
  await expect.poll(() => listFails, { timeout: 12_000 }).toBeLessThan(0);
  await expect.poll(() => detailFails, { timeout: 12_000 }).toBeLessThan(0);
});

it("opens on what the task is now, one being talked to as well; the title bar's button shows the conversation and goes back, by mouse and by keyboard, and nothing of the plan is over what was said", async () => {
  expect(agent.subsessions!.spawn("dm:owner", { title: "Fix the flaky test", brief: "Find why signals.e2e flakes and fix it." }).ok).toBe(true);
  expect(agent.subsessions!.setPlan("task:s1", [{ step: "Run it in a loop", status: "in_progress" }, { step: "Fix the wait" }, { step: "Open a PR" }],
    [{ step: "Read the test", result: "it races the first paint" }]).ok).toBe(true);
  agent.subsessions!.postUpdate("task:s1", "Chose to wait on the response, not a timer");
  await agent.subsessions!.reply("task:s1", "It races the first paint. Fixing the wait next.");
  await page.getByRole("button", { name: /^Tasks/ }).click();
  await rail().locator('[data-subsession-row="s1"]').getByRole("button").click();
  const chat = rail().locator('[data-subsession="s1"]');
  await selected("Now");
  await browserExpect(rail().locator("[role=tab], [role=tablist], [role=tabpanel]")).toHaveCount(0);
  // Beside the button that closes the rail: its size, level with it, and clear of it.
  await browserExpect(toggle()).toHaveAccessibleName("Conversation");
  await slidIn();
  const [button, close] = [await settledBox(toggle()), await settledBox(rail().locator("[data-tasks-close]"))];
  expect({ y: button.y, width: button.width, height: button.height }).toEqual({ y: close.y, width: close.width, height: close.height });
  expect(close.x - button.x - button.width).toBeGreaterThanOrEqual(0);
  expect(close.x - button.x - button.width).toBeLessThanOrEqual(4);
  await chat.getByTestId("subsession-input").fill("A draft");

  await toggle().click();
  await selected("Conversation");
  // The conversation is what was said and nothing else: no plan, no brief, no step over it.
  const said = chat.getByTestId("subsession-scroll");
  await browserExpect(said.locator('[data-from="task"]')).toContainText("It races the first paint.");
  await browserExpect(chat.getByTestId("subsession-plan")).toBeHidden();
  await browserExpect(chat.getByTestId("subsession-need")).toHaveCount(0);
  await browserExpect(chat.getByText("Run it in a loop")).toBeHidden();
  // The draft is the page's, not a part's.
  await browserExpect(chat.getByTestId("subsession-input")).toHaveValue("A draft");
  await toggle().click();
  await selected("Now");
  // By keyboard, which stays on the button.
  await toggle().focus();
  await page.keyboard.press("Enter");
  await selected("Conversation");
  await browserExpect(toggle()).toBeFocused();
  await page.keyboard.press("Space");
  await selected("Now");
  await browserExpect(toggle()).toBeFocused();
  await browserExpect(chat.getByTestId("subsession-input")).toHaveValue("A draft");

  // What the task is now: its plan first, then what it decided, then its foot.
  const status = part("Now");
  const plan = status.getByTestId("subsession-plan");
  await browserExpect(plan).toContainText("1/4");
  await browserExpect(plan.locator("[data-look]")).toHaveText([/Run it in a loop/, /Fix the wait/, /Open a PR/]);
  expect(await status.getByTestId("subsession-status-scroll").evaluate((el) => el.querySelector("[data-status-parts]")!.firstElementChild!.getAttribute("data-testid"))).toBe("subsession-plan");
  // The steps done open in place, by keyboard too.
  await plan.getByRole("button", { name: "1 step done" }).focus();
  await page.keyboard.press("Enter");
  const did = plan.locator("[data-look=done]");
  await browserExpect(did).toContainText("Read the test");
  await browserExpect(did).not.toContainText("it races the first paint");
  // What came of it: a press more, on the step.
  await page.keyboard.press("Tab");
  await browserExpect(did.getByRole("button")).toBeFocused();
  await page.keyboard.press("Enter");
  await browserExpect(did).toContainText("it races the first paint");
  // In line with the steps ahead, not set in under the line that opens them.
  expect((await settledBox(plan.locator("[data-look=done] svg").first())).x).toBe((await settledBox(plan.locator("[data-look=running] svg"))).x);
  await browserExpect(status.getByTestId("subsession-updates")).toContainText("Chose to wait on the response");
  await status.getByRole("button", { name: "Brief" }).click();
  await browserExpect(status.getByLabel("Brief")).toContainText("Find why signals.e2e flakes");
  // Opened again it is on what the task is now, whichever part was left.
  await toggle().click();
  await rail().getByRole("button", { name: "Back to tasks" }).click();
  await rail().locator('[data-subsession-row="s1"]').getByRole("button").click();
  await selected("Now");
});

it("once the task finishes its plan gives way to its report, the steps in one line under it; a reopened task's new plan counts only its own steps and keeps the earlier ones in its fold", async () => {
  const service = agent.subsessions!;
  expect(service.spawn("dm:owner", { title: "Fix the flaky test", brief: "Find why signals.e2e flakes and fix it." }).ok).toBe(true);
  service.setPlan("task:s1", [{ step: "Fix the wait", status: "in_progress" }, { step: "Open a PR" }], [{ step: "Read the test" }]);
  await page.getByRole("button", { name: /^Tasks/ }).click();
  const row = rail().locator('[data-subsession-row="s1"]');
  await browserExpect(row.locator("[data-progress]")).toHaveAttribute("data-progress", "1/3");
  await row.getByRole("button").click();
  const chat = rail().locator('[data-subsession="s1"]');
  await selected("Now");
  const status = chat.getByTestId("subsession-status");
  const plans = status.getByTestId("subsession-plan");
  const looks = (within = plans) => within.locator("[data-look]").evaluateAll((els) => els.map((el) => `${el.getAttribute("data-look")}: ${(el.querySelector("[data-words]") ?? el.lastElementChild!).textContent}`));
  const parts = () => status.getByTestId("subsession-status-scroll").evaluate((el) => [...el.querySelector("[data-status-parts]")!.children].map((part) => part.getAttribute("data-testid")));
  await expect.poll(() => looks()).toEqual(["running: Fix the wait", "pending: Open a PR"]);
  expect((await parts())[0]).toBe("subsession-plan");

  service.finish("task:s1", "Fixed.");
  await browserExpect(status.getByTestId("subsession-report")).toContainText("Fixed.");
  // The report stands where the plan did; the plan is one line under it, which opens: the steps done, and those not ticked as left.
  expect(await parts()).toEqual(["subsession-report", "subsession-plan", "subsession-updates", "subsession-foot"]);
  await browserExpect(plans).toHaveText("1 of 3 steps done");
  await plans.getByRole("button").click();
  const old = ["done: Read the test", "left: Fix the wait", "left: Open a PR"];
  await expect.poll(() => looks()).toEqual(old);
  service.reopen("task:s1");
  await browserExpect(chat.getByTestId("subsession-state")).toContainText("Working");
  await browserExpect(plans.getByRole("button", { name: "Earlier rounds" })).toHaveAttribute("aria-expanded", "true");
  expect(await looks()).toEqual(old);

  service.setPlan("task:s1", [{ step: "Answer the review", status: "in_progress" }, { step: "Push" }]);
  // The report is before its reader: it stays, and the new plan is offered over it.
  await chat.getByRole("button", { name: "New plan" }).click();
  // One plan. A step was done before the reopen: the count and the row leave it out, and it is in the plan's fold, which stays open.
  await browserExpect(plans).toHaveCount(1);
  await browserExpect(plans).toContainText("0/2");
  // The steps the old plan left undone went with it; the one done stays behind.
  expect(await looks()).toEqual(["done: Read the test", "running: Answer the review", "pending: Push"]);
  expect(await parts()).toEqual(["subsession-plan", "subsession-updates", "subsession-foot"]);
  // The report is at the foot now.
  await browserExpect(status).not.toContainText("Fixed.");
  await status.getByRole("button", { name: "1 earlier report" }).click();
  await status.getByTestId("subsession-reports").getByRole("button").click();
  await browserExpect(status.getByTestId("subsession-reports")).toContainText("Fixed.");
  await rail().getByRole("button", { name: "Back to tasks" }).click();
  await browserExpect(row.locator("[data-progress]")).toHaveAttribute("data-progress", "0/2");
});

it("keeps the rail's content centred, gap for gap, and both input bars' placeholders on the bar's middle: desktop and phone", async () => {
  expect(agent.subsessions!.spawn("dm:owner", { title: "Fix the flaky test", brief: "Find why signals.e2e flakes and fix it." }).ok).toBe(true);
  expect(agent.subsessions!.setPlan("task:s1", [{ step: "Run it in a loop", status: "in_progress" }, { step: "Fix the wait" }], [{ step: "Read the test" }]).ok).toBe(true);
  // Enough said that the page scrolls: a scrollbar that takes room must not push the content off centre.
  await agent.subsessions!.reply("task:s1", Array.from({ length: 24 }, (_, i) => `Line ${i}: it races the first paint, and the wait is on a timer, not the response.`).join("\n\n"));

  // A phone shows the rail as a dialog, not a complementary landmark.
  const panel = () => page.locator("#tasks-rail");
  /** How far `selector`'s box is from the edges of the panel it is on, left and right, and from the rail's (`edge`). */
  const gaps = (selector: string) => page.evaluate((sel) => {
    const inner = document.querySelector("#tasks-rail [data-slot=tasks-panel]")!.getBoundingClientRect();
    const box = document.querySelector(sel)!.getBoundingClientRect();
    return { left: box.left - inner.left, right: inner.right - box.right, edge: box.left - document.getElementById("tasks-rail")!.getBoundingClientRect().left };
  }, selector);
  /** A field's placeholder line, centre to centre with its bar: the line box sits at the top of the content box. */
  const offCentre = (selector: string) => page.evaluate((sel) => {
    const field = document.querySelector<HTMLTextAreaElement>(sel)!;
    const style = getComputedStyle(field);
    const top = field.getBoundingClientRect().top + field.clientTop + parseFloat(style.paddingTop);
    const line = top + parseFloat(style.lineHeight) / 2;
    const bar = field.closest("form")!.getBoundingClientRect();
    return { empty: field.value === "", lineHeight: style.lineHeight, off: Math.abs(line - (bar.top + bar.height / 2)), bar: bar.height };
  }, selector);
  // Polled: the view slides in, and only once it has settled is a gap what it stays.
  const centred = async (selector: string) => {
    let last = { left: 0, right: 0, edge: 0 };
    await browserExpect.poll(async () => { last = await gaps(selector); return Math.abs(last.left - last.right); }, { message: `${selector} centred`, timeout: 3000 }).toBeLessThanOrEqual(1);
    expect(last.edge).toBeGreaterThan(8);
  };
  const placeholderCentred = async (selector: string) => {
    const m = await offCentre(selector);
    expect(m.empty).toBe(true);
    expect(m.lineHeight).toMatch(/px$/);
    expect(m.off, `${selector}: ${JSON.stringify(m)}`).toBeLessThanOrEqual(1);
    return m.bar;
  };

  // (Light only: none of this depends on the theme.)
  for (const { name, viewport } of [{ name: "desktop", viewport: { width: 1440, height: 900 } }, { name: "phone", viewport: { width: 390, height: 844 } }]) {
    await page.setViewportSize(viewport);
    // On a phone the rail covers the DM: close it to see the DM's bar.
    if (name === "phone" && await panel().isVisible()) { await panel().locator("[data-tasks-close]").click(); await browserExpect(panel()).toBeHidden(); }
    // The DM's bar, empty, then focused: the placeholder on its middle, the bar shorter than it was (62px).
    await browserExpect(page.locator("#message")).toBeVisible();
    expect(await placeholderCentred("#message")).toBeLessThanOrEqual(52);
    await page.locator("#message").focus();
    await placeholderCentred("#message");

    if (!(await panel().isVisible())) await page.getByRole("button", { name: /^Tasks/ }).click();
    const chat = panel().locator('[data-subsession="s1"]');
    await browserExpect(panel().locator('[data-subsession="s1"], [data-subsession-row="s1"]').first()).toBeVisible();
    if (!(await chat.isVisible())) await panel().locator('[data-subsession-row="s1"]').getByRole("button").click();
    // (A phone shows the rail as a dialog: not `toggle`.)
    const talks = chat.getByTestId("subsession-talk-toggle");
    if (await talks.getAttribute("aria-pressed") === "false") await talks.click();
    await browserExpect(chat.getByTestId("subsession-talk")).toBeVisible();
    await chat.getByTestId("subsession-scroll").evaluate((el) => { el.scrollTop = 0; });
    await browserExpect.poll(() => chat.getByTestId("subsession-scroll").evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
    // A scrollbar that takes room (Linux, Windows) sits in the rail's padding, not in the content.
    const bar = await chat.getByTestId("subsession-scroll").evaluate((el: HTMLElement) => ({ width: el.offsetWidth - el.clientWidth, margin: getComputedStyle(el).marginRight }));
    if (bar.width > 0) expect(bar.margin).toBe(`-${bar.width}px`);
    for (const sel of ['[data-subsession="s1"] [data-from="task"]', '[data-subsession="s1"] form'])
      await centred(sel);
    // What the task is now: the same column.
    await talks.click();
    const plan = chat.getByTestId("subsession-status").getByTestId("subsession-plan");
    await browserExpect(plan).toBeVisible();
    for (const sel of ["[data-testid=subsession-status] [data-testid=subsession-plan]", "[data-testid=subsession-foot]", '[data-subsession="s1"] form'])
      await centred(sel);
    // Opened, the steps done keep it centred.
    const trigger = plan.getByRole("button").first();
    await trigger.click();
    await browserExpect(plan.locator("[data-look=done]")).toBeVisible();
    await centred("[data-testid=subsession-status] [data-testid=subsession-plan]");
    await trigger.click();
    await browserExpect(plan.locator("[data-look=done]")).toHaveCount(0);
    // The rail's own bar, empty then focused.
    const input = chat.getByTestId("subsession-input");
    await input.blur();
    await placeholderCentred("[data-testid=subsession-input]");
    await input.focus();
    await placeholderCentred("[data-testid=subsession-input]");
    // Back to the list: it is centred as well.
    await chat.getByRole("button", { name: "Back to tasks" }).click();
    await centred('[data-subsession-row="s1"]');
    await panel().locator('[data-subsession-row="s1"]').getByRole("button").click();
    await browserExpect(chat).toBeVisible();
  }
}, 120_000);

it("a task whose report asks the owner something leads the rail with what it asks, and the Tasks button counts it first", async () => {
  expect(agent.subsessions!.spawn("dm:owner", { title: "Ship 1.9", brief: "b" }).ok).toBe(true);
  expect(agent.subsessions!.spawn("dm:owner", { title: "Photo grid: dropped frames", brief: "b" }).ok).toBe(true);
  const store = (agent.subsessions as unknown as { store: {
    transition: (id: string, e: string, o: object) => { ok: boolean };
    update: (id: string, fn: (r: Record<string, unknown>) => void) => unknown;
  } }).store;
  await browserExpect.poll(() => [agent.subsessions!.get("s1")?.status, agent.subsessions!.get("s2")?.status]).toEqual(["active", "active"]);
  const button = page.getByRole("button", { name: /^Tasks/ });
  const badge = page.getByTestId("tasks-badge");
  // Nothing asks yet: the button counts what is running.
  await browserExpect(badge).toHaveAttribute("data-badge", "running");
  await browserExpect(badge).toHaveText("2");
  // How many numbers the badge holds at once, from here on: two while one rolls out and the next in.
  await badge.evaluate((el) => { const w = window as typeof window & { digits: number[] }; w.digits = []; new MutationObserver(() => w.digits.push(el.querySelectorAll("[data-slot=rolling-count] > span").length)).observe(el, { childList: true, subtree: true }); });
  await button.click();
  await browserExpect(rail().getByTestId("subsessions-asking")).toHaveCount(0);
  await browserExpect(rail().getByTestId("subsessions-working").locator("[data-subsession-row]")).toHaveCount(2);
  // The keyboard is on s2's row when it moves to the group above.
  await rail().locator('[data-subsession-row="s2"]').getByRole("button").focus();

  // s1's report asks the owner to merge: 2 running become 1 that asks. Another count, not that count going down:
  // the number is put there, not rolled (the badge never holds two numbers at once).
  expect(store.transition("s1", "finish", { expectFrom: ["active"] }).ok).toBe(true);
  store.update("s1", (r) => { r.ownerAction = "Merge PR #3 once you have looked at the screenshots"; r.reportSeq = 1; });
  channel.publishSubsessionsChanged();
  await browserExpect(badge).toHaveAttribute("data-badge", "asking");
  await browserExpect(badge).toHaveText("1");
  await page.waitForTimeout(400); // wait-ok: a window in which the badge must not show a digit above 1
  expect(Math.max(...await page.evaluate(() => (window as typeof window & { digits: number[] }).digits))).toBe(1);
  // s2's report asks the owner to choose.
  const question = "Decode thumbnails in the background (2 dropped frames, first paint 80 ms later), or prefetch only?";
  expect(store.transition("s2", "finish", { expectFrom: ["active"] }).ok).toBe(true);
  store.update("s2", (r) => { r.ownerAction = question; r.reportSeq = 1; });
  channel.publishSubsessionsChanged();
  const asking = rail().getByTestId("subsessions-asking");
  await browserExpect(asking).toContainText("Needs you");
  await browserExpect(asking.locator('[data-subsession-row="s1"] [data-row-detail]')).toContainText("Merge PR #3 once you have looked at the screenshots");
  await browserExpect(asking.locator('[data-subsession-row="s2"] [data-row-detail] [aria-hidden=true]')).toHaveText(question);
  await browserExpect(asking.locator('[data-subsession-row="s2"] [data-row-state]')).toHaveText(`Needs you: ${question}`);
  // Its row was drawn anew in this group: the keyboard is still on it, not dropped to the page.
  await browserExpect(asking.locator('[data-subsession-row="s2"]').getByRole("button")).toBeFocused();
  // Each is listed once (its old row closes up and goes), and "Working" has nobody left to show.
  await browserExpect(rail().locator('[data-subsession-row="s1"]')).toHaveCount(1);
  await browserExpect(rail().getByTestId("subsessions-working")).toHaveCount(0);
  // Its title is first, at the size of every row's; what it asks is under it, at the size of every small line: one line, and what does not fit fades out.
  const sizes = await asking.locator('[data-subsession-row="s2"]').evaluate((li) => {
    const title = li.querySelector<HTMLElement>("[data-row-title]")!, meta = li.querySelector<HTMLElement>("[data-row-meta]")!, ask = li.querySelector<HTMLElement>("[data-row-detail]")!;
    return { title: getComputedStyle(title).fontSize, ask: getComputedStyle(ask).fontSize, height: li.getBoundingClientRect().height,
      above: title.getBoundingClientRect().bottom <= meta.getBoundingClientRect().top + 1, cut: meta.scrollWidth > meta.clientWidth, faded: /rgba\(0, 0, 0, 0\)\)$/.test(getComputedStyle(meta).maskImage) };
  });
  expect(sizes).toEqual({ title: "13px", ask: "11px", height: 53, above: true, cut: true, faded: true });
  // Under "Needs you" the row does not say so again.
  expect(await asking.locator('[data-subsession-row="s2"] button').evaluate((el) => { const copy = el.cloneNode(true) as HTMLElement; for (const heard of copy.querySelectorAll(".sr-only")) heard.remove(); return copy.textContent; })).not.toContain("Needs you");
  // The button now counts those that ask, in the warn colour, and says so to a screen reader.
  await browserExpect(badge).toHaveAttribute("data-badge", "asking");
  await browserExpect(badge).toHaveText("2");
  await browserExpect(button).toHaveAccessibleName("Tasks, 2 need you");
  // (Once its colour has settled: it fades from the running count's.)
  await browserExpect.poll(() => badge.evaluate((el) => { const probe = document.createElement("i"); probe.className = "bg-warn"; document.body.append(probe); const warn = getComputedStyle(probe).backgroundColor; probe.remove(); return getComputedStyle(el).backgroundColor === warn; })).toBe(true);
  // Keyboard: the rows are still buttons, in the order drawn, and Enter opens one.
  await asking.locator('[data-subsession-row="s1"]').getByRole("button").focus();
  await page.keyboard.press("Tab");
  expect(await page.evaluate(() => document.activeElement?.closest("[data-subsession-row]")?.getAttribute("data-subsession-row"))).toBe("s2");
  await page.keyboard.press("Enter");
  await browserExpect(rail().locator('[data-subsession="s2"]')).toBeVisible();
  await rail().locator('[data-subsession="s2"]').getByRole("button", { name: "Back to tasks" }).click();

  // Answered, a finished task goes under "Done", and the button counts one fewer.
  await rail().locator('[data-subsession-row="s1"]').getByRole("button").click();
  await rail().getByRole("button", { name: "Done", exact: true }).click();
  await browserExpect.poll(() => agent.subsessions!.get("s1")!.ownerAction).toBeUndefined();
  await rail().locator('[data-subsession="s1"]').getByRole("button", { name: "Back to tasks" }).click();
  await browserExpect(rail().getByTestId("subsessions-asking").locator("[data-subsession-row]")).toHaveCount(1);
  await browserExpect(rail().getByTestId("subsessions-done").locator('[data-subsession-row="s1"]')).toHaveCount(1);
  await browserExpect(badge).toHaveText("1");

  // The keyboard was on a row and has left the rail since (focus is on the page): when that row then asks again, it does not call the keyboard back.
  await rail().locator('[data-subsession-row="s1"]').getByRole("button").focus();
  await page.evaluate(() => (document.activeElement as HTMLElement).blur());
  expect(agent.subsessions!.putBackAsk("dm:owner", "s1", "Merge PR #3 today").ok).toBe(true);
  await browserExpect(rail().getByTestId("subsessions-asking").locator('[data-subsession-row="s1"]')).toHaveCount(1);
  expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
});

it("Done on a task that needs the owner clears what its report asked, as `/s <id> done <report>` does", async () => {
  expect(agent.subsessions!.spawn("dm:owner", { title: "Ship 1.9", brief: "b" }).ok).toBe(true);
  // As task_finish leaves a second report that asks the owner to merge.
  const store = (agent.subsessions as unknown as { store: {
    transition: (id: string, e: string, o: object) => { ok: boolean };
    update: (id: string, fn: (r: Record<string, unknown>) => void) => unknown;
  } }).store;
  await browserExpect.poll(() => agent.subsessions!.get("s1")?.status).toBe("active");
  expect(store.transition("s1", "finish", { expectFrom: ["active"] }).ok).toBe(true);
  store.update("s1", (r) => { r.ownerAction = "Merge PR #3"; r.reportSeq = 2; });
  channel.publishSubsessionsChanged();
  await page.getByRole("button", { name: /^Tasks/ }).click();
  const row = rail().locator('[data-subsession-row="s1"]');
  await browserExpect(row).toContainText("Needs you");
  await row.getByRole("button").click();
  // What it asks is at the size of the text, the state line's smaller words above it, with Done at its end.
  const asks = rail().getByTestId("subsession-ask");
  await browserExpect(asks.locator("p")).toHaveText("Merge PR #3");
  await browserExpect(rail().getByTestId("subsession-state")).toContainText("Needs you");
  const doneButton = asks.getByRole("button", { name: "Done", exact: true });
  expect(await asks.locator("p").evaluate((el) => getComputedStyle(el).fontSize)).toBe("13px");
  expect(await rail().getByTestId("subsession-state").evaluate((el) => getComputedStyle(el).fontSize)).toBe("12px");
  const [askBox, doneBox] = [await settledBox(asks), await settledBox(doneButton)];
  expect(Math.round(askBox.x + askBox.width - doneBox.x - doneBox.width)).toBe(12);
  expect(Math.abs(askBox.y + askBox.height / 2 - doneBox.y - doneBox.height / 2)).toBeLessThanOrEqual(1);
  await doneButton.click();
  await browserExpect.poll(() => agent.subsessions!.get("s1")!.ownerAction).toBeUndefined();
  await browserExpect(rail().getByRole("button", { name: "Done", exact: true })).toHaveCount(0);
  await browserExpect(rail().getByTestId("subsession-state")).not.toContainText("Needs you");
  // It stays, greyed.
  await browserExpect(asks.locator("p")).toHaveText("Merge PR #3");
  // Put back by the main conversation under the same report, while the task is still open in the rail: shown again.
  expect(agent.subsessions!.putBackAsk("dm:owner", "s1", "Merge PR #3 today").ok).toBe(true);
  await browserExpect(asks.locator("p")).toHaveText("Merge PR #3 today");
  await browserExpect(rail().getByRole("button", { name: "Done", exact: true })).toBeVisible();
  // Writing to it is an answer too. Finished long ago, it also leaves the list with that: the open view keeps no stale ask.
  const old = Date.now() - 80 * 3_600_000;
  store.update("s1", (r) => { r.endedAt = old; });
  await rail().getByRole("textbox").fill("merged it");
  await rail().getByRole("textbox").press("Enter");
  await browserExpect.poll(() => agent.subsessions!.get("s1")!.ownerAction).toBeUndefined();
  await browserExpect(rail().getByRole("button", { name: "Done", exact: true })).toHaveCount(0);
  await browserExpect(rail().getByTestId("subsession-state")).not.toContainText("Needs you");
});

it("shows the pull requests a task opened: a count in its row's small line, and the opened task has them all, unfolded, in one row of links", async () => {
  const asked: number[] = [];
  const status = vi.spyOn(PullRequestClient.prototype, "status").mockImplementation(async (ref) => {
    asked.push(ref.number);
    return { ok: true, status: { state: ref.number === 3 ? "merged" : "open", ...(ref.number === 2 ? { ci: "running" as const } : {}), title: `Change number ${ref.number}`, additions: 12, deletions: 3, createdAt: Date.now() } };
  });
  const blocked: string[] = [];
  page.on("console", (message) => { if (/Content Security Policy/i.test(message.text())) blocked.push(message.text()); });
  await page.context().route("https://github.com/**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: "<title>request</title>" }));
  expect(agent.subsessions!.spawn("dm:owner", { title: "Open some pull requests", brief: "x" }).ok).toBe(true);
  for (const n of [1, 2, 3, 4]) {
    agentInternals(agent).handleToolResult("task:s1", "Bash", `https://github.com/acme/app/pull/${n}\n`, false, undefined, { command: "gh pr create --fill", startedAt: Date.now() });
  }
  await page.getByRole("button", { name: /^Tasks/ }).click();
  const row = rail().locator('[data-subsession-row="s1"]');
  // The page's own reads of the list are what had the daemon ask.
  const summary = row.getByTestId("pull-request-summary");
  await browserExpect(summary).toHaveText("44 pull requests, CI running");
  // At the small line's end: the row is the two lines of any other, and nothing in it is a link.
  expect(await row.evaluate((li) => { const s = li.querySelector("[data-testid=pull-request-summary]")!.getBoundingClientRect(), end = li.querySelector("button")!.getBoundingClientRect().right - 10, meta = li.querySelector("[data-row-meta]")!.getBoundingClientRect();
    return { height: li.getBoundingClientRect().height, order: meta.right <= s.left && Math.abs(s.right - end) <= 0.5, line: Math.abs((s.top + s.bottom) / 2 - (meta.top + meta.bottom) / 2) <= 1.5 }; })).toEqual({ height: 53, order: true, line: true });
  await browserExpect(row.getByRole("link")).toHaveCount(0);

  await row.getByRole("button").click();
  const card = rail().locator('[data-subsession="s1"]').getByTestId("subsession-pull-requests");
  // Two of the four and a button for the rest.
  await browserExpect(card.getByRole("link")).toHaveCount(2);
  await card.getByRole("button", { name: "Show all (4)" }).click();
  // One row of chips, every one of them: what each is called and changes is its name, not a line of its own.
  await browserExpect(card.getByRole("link")).toHaveText(["#1", "#2", "#3", "#4"], { useInnerText: true });
  await browserExpect(card.getByRole("link").nth(1)).toHaveAccessibleName(/^Pull request #2, open, CI running: Change number 2/);
  await browserExpect(card.getByRole("link").nth(2)).toHaveAccessibleName(/, \+12 −3$/);
  const chipBoxes = await Promise.all([0, 1, 2, 3].map((n) => settledBox(card.getByRole("link").nth(n))));
  expect(new Set(chipBoxes.map((box) => Math.round(box.y))).size).toBe(1);
  expect(chipBoxes.map((box) => box.height)).toEqual([20, 20, 20, 20]);
  expect(new Set(asked)).toEqual(new Set([1, 2, 3, 4]));
  expect(blocked).toEqual([]);
  status.mockRestore();
});

/** What was just changed has been laid out, and the page has answered it. */
const frames = () => page.evaluate(() => new Promise((done) => { requestAnimationFrame(() => requestAnimationFrame(done)); }));
/** Scrolls the part of the task's page `line` is in, alone (`scrollIntoView` scrolls what holds it too), until `line` is `down` from its top. */
const toView = async (line: Locator, down: number) => {
  await line.evaluate((el, d) => { const scroller = el.closest("[data-testid=subsession-scroll], [data-testid=subsession-status-scroll]")!; scroller.scrollTop += el.getBoundingClientRect().top - scroller.getBoundingClientRect().top - d; }, down);
  await frames();
};
/** The task's page over answers of the test's own: `show` has the page read `next`. */
/** The rail has slid all the way in: on a busy machine two equal reads can come before its last frames. */
const slidIn = async () => {
  await browserExpect.poll(() => page.locator("#tasks-rail").evaluate((el) => Math.abs(el.getBoundingClientRect().right - innerWidth))).toBeLessThan(0.01);
  await frames();
};
async function openTask(first: object) {
  expect(agent.subsessions!.spawn("dm:owner", { title: "Write it up", brief: "x" }).ok).toBe(true);
  let revision = 0, detail: Record<string, unknown> = {};
  const set = (next: object) => { detail = { id: "s1", title: "Write it up", status: "active", working: false, createdAt: 1, lastActivityAt: Date.now(), activeMs: 0, writable: true, brief: "Write up what changed.", conversation: [], ...next, revision: ++revision }; };
  set(first);
  await page.route(subsessionsRoute(""), (route) => route.fulfill({ json: { available: true, tasks: [detail] } }));
  await page.route(subsessionsRoute("/s1"), (route) => route.fulfill({ json: detail }));
  await page.route(subsessionsRoute("/s1/messages"), (route) => { set({ ...detail, ...onSend }); return route.fulfill({ json: { status: "delivered", task: detail } }); });
  let onSend: object = {};
  channel.publishSubsessionsChanged();
  await page.getByRole("button", { name: /^Tasks/ }).click();
  const row = rail().locator('[data-subsession-row="s1"]').getByRole("button");
  await row.click();
  // The page's two parts: what was said (`scroll`), and what the task is now (`status`). `turnTo` shows one.
  const scroll = rail().getByTestId("subsession-scroll"), status = rail().getByTestId("subsession-status-scroll");
  const drawn = async () => { await browserExpect(toggle()).toBeVisible(); await slidIn(); await settledBox(rail().getByTestId("subsession-split")); };
  await drawn();
  return {
    scroll, status,
    turnTo: async (name: "Now" | "Conversation") => { if (await toggle().getAttribute("aria-pressed") !== String(name === "Conversation")) await toggle().click(); await selected(name); await frames(); },
    /** Returns once the page has drawn it. */
    show: async (next: object) => {
      set(next);
      const read = page.waitForResponse(async (response) => /\/subsessions\/s1/.test(response.url()) && (await response.json() as { revision: number }).revision === revision);
      channel.publishSubsessionsChanged();
      await read;
      await frames();
    },
    answerSend: (next: object) => { onSend = next; },
    reopen: async () => { await rail().getByRole("button", { name: "Back to tasks" }).click(); await row.click(); await drawn(); },
    /** Every row's text, from the top. */
    rows: () => scroll.locator(":scope > ol > li").allInnerTexts(),
    fromEnd: () => scroll.evaluate((el) => Math.round(el.scrollHeight - el.scrollTop - el.clientHeight)),
  };
}
const entry = (seq: number, from: "owner" | "task", text: string) => ({ seq, at: seq * 60_000, from, kind: from === "owner" ? "message" : "reply", text });
const paragraphs = (what: string, n = 14) => Array.from({ length: n }, (_, i) => `${what} paragraph ${i + 1}, long enough that all of them together are taller than the rail is.`).join("\n\n");
const updates = (n: number) => Array.from({ length: n }, (_, i) => ({ at: (n - i) * 1000, kind: "update", text: `Decision ${n - i}: chose one way over the other, for a reason that takes the line onto a second one.` }));

it("keeps what is read in its place when anything above it changes: a decision, a done step, the header, a plan", async () => {
  const said = [entry(1, "owner", "Go on")];
  const base = { conversation: said, updates: updates(3), brief: paragraphs("Brief", 20), plan: [{ text: "Write", status: "in_progress" }, ...Array.from({ length: 30 }, (_, i) => ({ text: `Step ${i + 1}`, status: "pending" }))], doneSteps: [{ at: 1, text: "Read" }] };
  const view = await openTask(base);
  // What is read here is what the task is now: its plan, its decisions, its checkpoint.
  const scroll = view.status;
  const still = async (line: ReturnType<typeof scroll.getByText>, change: () => Promise<void>, changed: () => Promise<void>) => {
    const box = await settledBox(line);
    expect(box.y).toBeGreaterThan((await scroll.boundingBox())!.y);
    await change();
    await changed();
    // Under a pixel is a scroll position's own rounding.
    expect(Math.abs((await settledBox(line)).y - box.y)).toBeLessThan(1);
  };
  // In the brief, opened whole, below the decisions: a new one comes in above.
  await scroll.getByRole("button", { name: "Brief" }).click();
  const brief = scroll.getByText("Brief paragraph 3,");
  // Opened to its whole height: it opens over a moment, and scrolled meanwhile the page would follow its end.
  await browserExpect.poll(() => scroll.getByTestId("subsession-foot").evaluate((foot) => foot.getBoundingClientRect().height > 500 && !foot.querySelector("[data-moving]"))).toBe(true);
  await toView(brief, 20);
  expect(Math.round((await settledBox(brief)).y - (await scroll.boundingBox())!.y)).toBe(20);
  await still(brief, () => view.show({ ...base, updates: updates(5) }), () => browserExpect(scroll.getByText("Decision 5")).toBeAttached());
  // Inside the plan: the header above grows by a pull request, and by the reason it waits.
  const step = scroll.getByText("Step 20", { exact: true });
  await toView(step, 300);
  const waits = { ...base, updates: updates(5), status: "waiting", waitingOn: "external", waitingReason: "the nightly run, which starts at two and takes the better part of an hour to go through every one of its shards",
    pullRequests: [{ url: "https://github.com/acme/app/pull/1", provider: "github", number: 1, state: "open" }] };
  await still(step, () => view.show(waits), () => browserExpect(rail().getByTestId("subsession-state")).toContainText("the nightly run"));
  // Inside the plan: a step above it is done, and joins the line of those that are.
  await still(step, () => view.show({ ...waits, doneSteps: [...base.doneSteps, { at: 2, text: "Write" }, { at: 3, text: "Step 1" }], plan: base.plan.slice(2) }), () => browserExpect(scroll.getByRole("button", { name: "3 steps done" })).toBeAttached());
  // The task answers, in the other part: nothing at all moves here.
  const top = await scroll.evaluate((el) => el.scrollTop);
  await view.show({ ...waits, doneSteps: [...base.doneSteps, { at: 2, text: "Write" }, { at: 3, text: "Step 1" }], plan: base.plan.slice(2), conversation: [...said, entry(2, "task", "On it.")] });
  await browserExpect(view.scroll.getByText("On it.")).toBeAttached();
  expect(await scroll.evaluate((el) => el.scrollTop)).toBe(top);
  expect(top).not.toBe(0);
});

it("keeps what is read in its place when only sizes change: the rail made narrower, something above that loads late, the box grown; at the end it stays at the end", async () => {
  // Long enough to break differently at the two widths in any font.
  const long = Array.from({ length: 40 }, (_, i) => `Answer paragraph ${i + 1}, ${"with a good many words in it, one after the other, ".repeat(6)}and an end.`).join("\n\n");
  const view = await openTask({ conversation: [entry(1, "owner", "Go on"), entry(2, "task", long)] });
  const { scroll } = view;
  await view.turnTo("Conversation");
  const width = async (to: string) => { await page.locator("#tasks-rail").evaluate((el, w) => { (el as HTMLElement).style.width = w; }, to); await frames(); };
  const line = scroll.getByText("Answer paragraph 20,");
  const read = async () => { await toView(line, 10); return (await settledBox(line)).y; };
  const still = async (y: number) => { await frames(); expect(Math.abs((await settledBox(line)).y - y)).toBeLessThanOrEqual(1); };
  const height = () => scroll.evaluate((el) => el.scrollHeight);

  await width("600px");
  let y = await read();
  const wide = await height();
  await width("300px");
  await browserExpect.poll(height).toBeGreaterThan(wide + 200);
  await still(y);
  await width("600px");
  await browserExpect.poll(height).toBe(wide);
  await still(y);
  // Dragged, a little at a time: what rounding leaves out does not add up.
  for (let w = 599; w > 560; w--) await width(`${w}.5px`);
  await still(y);
  await width("600px");
  // As a picture that has just loaded does.
  const above = scroll.locator('[data-from="owner"]').first();
  await above.evaluate((el: HTMLElement) => { el.style.height = "340px"; });
  await still(y);
  // And while it is being scrolled: the frame after.
  y = (await settledBox(line)).y - 200;
  await above.evaluate(async (el: HTMLElement) => {
    el.closest("[data-testid=subsession-scroll]")!.scrollTop += 200;
    await new Promise((next) => { requestAnimationFrame(next); });
    el.style.height = "80px";
  });
  await still(y);

  await scroll.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await frames();
  await width("300px");
  await browserExpect.poll(height).toBeGreaterThan(wide);
  await frames();
  expect(await view.fromEnd()).toBe(0);
  await rail().getByRole("textbox").fill("one\ntwo\nthree\nfour");
  await settledBox(scroll);
  await frames();
  expect(await view.fromEnd()).toBe(0);
});

it("writes no scroll position when nothing moved, and none while the page bounces at its end: what changed then is answered once it is back", async () => {
  const base = { conversation: [entry(1, "owner", "Go on"), entry(2, "task", paragraphs("Answer", 40))], updates: updates(3) };
  const view = await openTask(base);
  const { scroll } = view;
  const line = scroll.getByText("Answer paragraph 20,");
  await view.turnTo("Conversation");
  // `past`: how far past its end the page says it is, as Safari does while it bounces.
  await scroll.evaluate((el) => {
    const { get, set } = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop")!;
    const spy = Object.assign(window, { spy: { writes: 0, past: 0 } }).spy;
    Object.defineProperty(el, "scrollTop", { configurable: true, get: () => (get!.call(el) as number) + spy.past, set: (value: number) => { spy.writes++; set!.call(el, value); } });
  });
  const spy = (set: { writes?: number; past?: number } = {}) => page.evaluate((next) => Object.assign((window as typeof window & { spy: { writes: number; past: number } }).spy, next).writes, set);
  await toView(line, 200);
  await spy({ writes: 0 });
  // Read again, and an answer below what is read.
  await view.show(base);
  const more = { ...base, conversation: [...base.conversation, entry(3, "task", paragraphs("Below", 20))] };
  await view.show(more);
  expect(await spy()).toBe(0);

  await scroll.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await frames();
  const last = scroll.getByText("Below paragraph 18,");
  const y = (await settledBox(last)).y;
  await spy({ writes: 0, past: 4000 });
  await scroll.evaluate((el) => { el.dispatchEvent(new Event("scroll")); });
  // A marker comes in above what is read (the plan changed between the two things said), and then grows.
  const changed = [...updates(3), { at: 90_000, kind: "update", text: "Decision 5", plan: true }];
  await view.show({ ...more, updates: changed });
  await browserExpect(scroll.getByText("Decision 5")).toBeAttached();
  // Its date is a long one, and the conversation a narrow one: the line folds, and nothing scrolls sideways.
  expect(await scroll.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  await scroll.getByText("Decision 5").evaluate((el) => { el.style.display = "block"; el.style.height = "90px"; });
  await frames();
  expect(await spy()).toBe(0);
  await spy({ past: 0 });
  await scroll.evaluate((el) => { el.dispatchEvent(new Event("scroll")); });
  await frames();
  expect(Math.abs((await settledBox(last)).y - y)).toBeLessThanOrEqual(1);
  expect(await spy()).toBe(1);
  // Said while it bounces: followed once it is back.
  await spy({ past: 4000 });
  await view.show({ ...more, updates: changed, conversation: [...more.conversation, entry(4, "task", "The last word.")] });
  expect(await spy()).toBe(1);
  await spy({ past: 0 });
  await scroll.evaluate((el) => { el.dispatchEvent(new Event("scroll")); });
  await browserExpect(scroll.getByText("The last word.")).toBeInViewport();
  expect(await view.fromEnd()).toBe(0);
});

it("measures nothing while it is scrolled, and what is opened by hand opens where it is, at the end too", async () => {
  const view = await openTask({ conversation: [entry(1, "owner", "Go on")], brief: paragraphs("Brief"),
    plan: [{ text: "Write", status: "in_progress" }, ...Array.from({ length: 40 }, (_, i) => ({ text: `Step ${i + 1}`, status: "pending" }))] });
  const scroll = view.status;
  const measured = await scroll.evaluate(async (el) => {
    const own = Element.prototype.getBoundingClientRect;
    let count = 0;
    Element.prototype.getBoundingClientRect = function () { if (el.contains(this)) count++; return own.call(this); };
    for (let i = 0; i < 20; i++) { el.scrollTop += 15; await new Promise((next) => { requestAnimationFrame(next); }); }
    Element.prototype.getBoundingClientRect = own;
    return count;
  });
  expect(measured).toBe(0);
  await scroll.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await frames();
  // The brief, on the last line of the page.
  const toggle = scroll.getByRole("button", { name: "Brief" });
  const y = (await settledBox(toggle)).y;
  await toggle.click();
  await browserExpect(scroll.getByText("Brief paragraph 1,")).toBeVisible();
  await settledBox(scroll.getByTestId("subsession-foot"));
  expect(Math.abs((await settledBox(toggle)).y - y)).toBeLessThanOrEqual(1);
});

it("what a report asks greys as soon as it is answered, by Done or by a message, and is back as it was when that fails", async () => {
  const asks = { status: "finished", conversation: [entry(1, "owner", "Go on")], report: paragraphs("First", 3), reportRound: 1, reportAfter: 1, reportSeq: 1, ownerAction: "Look at the two screenshots, then merge the pull request if they are what you had in mind" };
  const view = await openTask(asks);
  // What it asks leads what the task is now, the part a task that asks opens on.
  const scroll = view.status;
  let answer: (route: { status: number; json: object }) => void = () => {};
  let calls = 0;
  const held = async (route: { fulfill: (with_: object) => Promise<void> }) => { calls++; await route.fulfill(await new Promise<{ status: number; json: object }>((resolve) => { answer = resolve; })); };
  await page.route(subsessionsRoute("/s1/done"), held);
  await page.unroute(subsessionsRoute("/s1/messages"));
  await page.route(subsessionsRoute("/s1/messages"), held);
  const refused = { status: 503, json: { error: "subsessions_unavailable" } };
  const ask = scroll.getByTestId("subsession-ask"), done = ask.getByRole("button", { name: "Done", exact: true });
  const { height } = await settledBox(ask);
  const sameHeight = async () => { expect((await settledBox(ask)).height).toBe(height); };

  await done.click();
  // (By role: a button that can be neither seen nor pressed has none.)
  await browserExpect(done).toHaveCount(0);
  await browserExpect(rail().getByTestId("subsession-state")).not.toContainText("Needs you");
  await sameHeight();
  // A click takes no focus anywhere.
  await browserExpect(scroll.getByLabel("Report 1", { exact: true })).not.toBeFocused();
  answer(refused);
  await browserExpect(done).toBeEnabled();
  await browserExpect(rail().getByTestId("subsession-state")).toContainText("Needs you");
  const error = rail().getByTestId("subsession-done-error");
  await browserExpect(error).toHaveText("Sub-sessions can't be reached right now.");
  await sameHeight();

  await rail().getByRole("textbox").fill("Merged");
  await rail().getByRole("textbox").press("Enter");
  // The message is shown where it goes, in the conversation; back here, what was asked has greyed.
  await selected("Conversation");
  await view.turnTo("Now");
  await browserExpect(done).toHaveCount(0);
  await browserExpect(error).toHaveCount(0);
  await sameHeight();
  answer(refused);
  await browserExpect(done).toBeEnabled();
  await browserExpect(view.scroll.getByText("Not sent: sub-sessions can't be reached right now.")).toBeAttached();
  await sameHeight();
  expect(calls).toBe(2);
});

it("the same report asking again is shown at once, while an answer to what it asked before is still on its way", async () => {
  const asks = { status: "finished", conversation: [entry(1, "owner", "Go on")], report: "All done.", reportRound: 1, reportAfter: 1, reportSeq: 1, ownerAction: "Merge it" };
  const view = await openTask(asks);
  const waiting: (() => void)[] = [];
  const held = async (route: { abort: () => Promise<void> }) => { await new Promise<void>((resolve) => { waiting.push(resolve); }); await route.abort(); };
  await page.route(subsessionsRoute("/s1/done"), held);
  await page.unroute(subsessionsRoute("/s1/messages"));
  await page.route(subsessionsRoute("/s1/messages"), held);
  const ask = view.status.getByTestId("subsession-ask"), done = ask.getByRole("button", { name: "Done", exact: true });
  await done.click();
  await browserExpect(done).toHaveCount(0);
  // Read again with the same ask: still on its way.
  await view.show(asks);
  await browserExpect(done).toHaveCount(0);
  await view.show({ ...asks, ownerAction: "Merge it today" });
  await browserExpect(ask).toContainText("Merge it today");
  await browserExpect(done).toBeEnabled();
  await rail().getByRole("textbox").fill("On it");
  await rail().getByRole("textbox").press("Enter");
  await view.turnTo("Now");
  await browserExpect(done).toHaveCount(0);
  await view.show({ ...asks, ownerAction: "Merge it tonight" });
  await browserExpect(done).toBeEnabled();
  await browserExpect.poll(() => waiting.length).toBe(2);
  for (const go of waiting) go();
});

it("Done by keyboard leaves the focus on the report, back on the button if it fails", async () => {
  const asks = { status: "finished", conversation: [entry(1, "owner", "Go on")], report: "All done.", reportRound: 1, reportAfter: 1, reportSeq: 1, ownerAction: "Merge it" };
  const { status: scroll } = await openTask(asks);
  let fails = true;
  await page.route(subsessionsRoute("/s1/done"), async (route) => {
    await new Promise((next) => { setTimeout(next, 200); });
    await route.fulfill(fails ? { status: 503, json: { error: "subsessions_unavailable" } } : { json: { task: { id: "s1", title: "Write it up", status: "finished", working: false, createdAt: 1, lastActivityAt: Date.now() + 1000, activeMs: 0, writable: true, revision: 9 } } });
  });
  const done = scroll.getByRole("button", { name: "Done", exact: true }), report = scroll.getByLabel("Report 1", { exact: true });
  await done.focus();
  await page.keyboard.press("Enter");
  await browserExpect(report).toBeFocused();
  await browserExpect(report).toBeInViewport();
  await browserExpect(done).toBeFocused();
  fails = false;
  await page.keyboard.press("Enter");
  await browserExpect(report).toBeFocused();
  await page.waitForTimeout(400); // wait-ok: a window in which focus must stay on the report
  await browserExpect(report).toBeFocused();
  await browserExpect(done).toHaveCount(0);
});

it("a new report waits in what the task is now, said by a dot on the button, and the conversation does not move; a report being read is not taken away: the new one is offered over it", async () => {
  // Twice the rail's height in any font: reading its start is nowhere near its end.
  const said = [entry(1, "owner", "Go on"), entry(2, "task", paragraphs("Answer", 40))];
  const view = await openTask({ conversation: said });
  const { scroll, status } = view;
  const unseen = rail().getByTestId("subsession-waiting"), offer = rail().getByTestId("subsession-offer");
  await view.turnTo("Conversation");
  await scroll.evaluate((el) => { el.scrollTop = 200; });
  const line = scroll.getByText("Answer paragraph 6");
  const before = (await settledBox(line)).y;
  const done = { status: "finished", conversation: said, report: paragraphs("First"), reportRound: 1, reportAfter: 2 };
  await view.show(done);
  // The conversation has one line for it, after what was said, and stays where it is read.
  await browserExpect(unseen).toBeVisible();
  await browserExpect(scroll.locator('[data-marker="report"]')).toHaveText(/Report 1/);
  // Under a pixel is a scroll position's own rounding.
  expect(Math.abs((await settledBox(line)).y - before)).toBeLessThan(1);
  await browserExpect(toggle()).toHaveAccessibleName("Conversation, New report");
  // The button, by keyboard: the report from its start, and the button says nothing more.
  await toggle().focus();
  await page.keyboard.press("Enter");
  await selected("Now");
  await browserExpect(unseen).toHaveCount(0);
  await browserExpect(status.getByText("First paragraph 1,")).toBeInViewport();
  expect(await status.evaluate((el) => el.scrollTop)).toBe(0);

  // Read further down as the task reports again: the one being read stays, where it is, and the new one is offered.
  const reading = status.getByText("First paragraph 9,");
  await toView(reading, 40);
  const at = (await settledBox(reading)).y;
  const second = { ...done, report: paragraphs("Second"), reportRound: 2, pastReports: [{ round: 1, after: 2, text: done.report }] };
  await view.show(second);
  await browserExpect(offer).toBeVisible();
  expect(Math.abs((await settledBox(reading)).y - at)).toBeLessThan(1);
  await browserExpect(status.getByText("Second paragraph 1,")).toHaveCount(0);
  // Taken, by keyboard: the new report from its start, the keyboard on the page, the offer gone.
  await offer.focus();
  await page.keyboard.press("Enter");
  await browserExpect(offer).toHaveCount(0);
  await browserExpect(status.getByText("Second paragraph 1,")).toBeInViewport();
  await browserExpect(status.getByText("First paragraph 1,")).toHaveCount(0);
  expect(await status.evaluate((el) => el.scrollTop)).toBe(0);
  await browserExpect(status).toBeFocused();
  // The earlier one is a press away, and the conversation is where it was left.
  await status.getByRole("button", { name: "1 earlier report" }).click();
  await status.getByRole("button", { name: /^Report 1/ }).click();
  await browserExpect(status.getByText("First paragraph 1,")).toBeVisible();
  await view.turnTo("Conversation");
  expect(Math.abs((await settledBox(line)).y - before)).toBeLessThan(1);
  await view.show({ ...second, report: paragraphs("Third"), reportRound: 3, pastReports: [...second.pastReports, { round: 2, after: 2, text: second.report }] });
  await browserExpect(unseen).toBeVisible();
  // Seen beside the conversation in a wider rail, it is not said again once the rail is narrow.
  const width = (px: string) => page.locator("#tasks-rail").evaluate((el, w) => { (el as HTMLElement).style.width = w; }, px);
  await width("760px");
  await browserExpect(status.getByText("Third paragraph 1,")).toBeInViewport();
  await width("");
  await selected("Conversation");
  await browserExpect(unseen).toHaveCount(0);
  await browserExpect(toggle()).toHaveAccessibleName("Conversation");
});

it("a message sent is shown at the end of the conversation and the answer follows it; what the task is now keeps its place, and so does the box's draft", async () => {
  const said = [entry(1, "owner", "Go on")];
  const answered = { status: "finished", conversation: said, report: paragraphs("First"), reportRound: 1, reportAfter: 1, reportSeq: 1 };
  const view = await openTask({ ...answered, ownerAction: "Merge it" });
  const { scroll, status } = view;
  const ask = status.getByTestId("subsession-ask"), box = rail().getByRole("textbox");
  const height = (await settledBox(ask)).height;
  // Reading the report, some way down, with a draft begun; a look at the conversation and back changes neither.
  const reading = status.getByText("First paragraph 6,");
  await toView(reading, 40);
  const at = (await settledBox(reading)).y;
  await box.fill("One more");
  await view.turnTo("Conversation");
  await browserExpect(box).toHaveValue("One more");
  await view.turnTo("Now");
  await browserExpect(box).toHaveValue("One more");
  expect(Math.abs((await settledBox(reading)).y - at)).toBeLessThan(1);

  const asked = [...said, entry(2, "owner", "One more thing")];
  view.answerSend({ ...answered, ownerAction: undefined, conversation: asked });
  await box.fill("One more thing");
  await box.press("Enter");
  // Sent: the conversation is shown, at its end, where the message is.
  await selected("Conversation");
  await browserExpect(scroll.locator("[data-from=owner]", { hasText: "One more thing" })).toBeInViewport();
  await browserExpect.poll(view.fromEnd).toBe(0);
  const again = { ...answered, status: "active", conversation: [...asked, entry(3, "task", "On it: a second pass, with the numbers checked again.")], plan: [{ text: "Check the numbers", status: "in_progress" }] };
  await view.show(again);
  await browserExpect(scroll.getByText("On it: a second pass")).toBeInViewport();
  await browserExpect.poll(view.fromEnd).toBe(0);
  // The conversation is what was said, with one line where the report came; the plan and the report are not in it.
  expect((await view.rows()).map((text) => /Go on|Report 1|One more thing|On it/.exec(text)?.[0])).toEqual(["Go on", "Report 1", "One more thing", "On it"]);
  await browserExpect(scroll.getByText("First paragraph 1,")).toHaveCount(0);
  await browserExpect(scroll.getByText("Check the numbers")).toHaveCount(0);
  // Nor in a line over it: the task asks nothing any more.
  await browserExpect(rail().getByTestId("subsession-need")).toHaveCount(0);
  // What the task is now: its plan first, the earlier report a line to open; what it asked is gone with the answer.
  await view.turnTo("Now");
  await browserExpect(status.getByText("Check the numbers")).toBeVisible();
  await browserExpect(ask).toHaveCount(0);
  await browserExpect(status.getByText("First paragraph 1,")).toHaveCount(0);
  await status.getByRole("button", { name: "1 earlier report" }).click();
  await status.getByTestId("subsession-earlier-report").getByRole("button").click();
  await browserExpect(status.getByText("First paragraph 1,")).toBeVisible();
  expect(height).toBeGreaterThan(0);
  // The report's line in the conversation leads here too.
  await view.turnTo("Conversation");
  await scroll.locator('[data-marker="report"]').click();
  await selected("Now");
  await browserExpect(status.getByRole("button", { name: /^Report 1/ })).toBeInViewport();
});

it("the two parts are shown one at a time in a rail and stand side by side, with no button, where there is room, each where it was left; a decision's long date never squeezes its words", async () => {
  const decision = "Chose the second way over the first, for a reason that takes this line well onto a second one in a rail";
  const view = await openTask({ conversation: [entry(1, "owner", "Go on"), entry(2, "task", paragraphs("Answer", 30))], plan: [{ text: "Write", status: "in_progress" }],
    updates: [{ at: Date.UTC(2021, 2, 9, 9, 30), kind: "update", text: decision }] });
  const { scroll, status } = view;
  const split = rail().getByTestId("subsession-split");
  const width = (px: string) => page.locator("#tasks-rail").evaluate((el, w) => { (el as HTMLElement).style.width = w; }, px);
  // The narrowest rail: the decision's date is another year's, and long; its words keep a readable width.
  await width("280px");
  await view.turnTo("Now");
  const words = status.getByText(decision);
  expect((await settledBox(words)).width).toBeGreaterThan(120);
  await browserExpect(toggle()).toBeVisible();
  await browserExpect(scroll).toBeHidden();

  // Room for both: no button, no line over the conversation; what the task is now on the left, the conversation at its end.
  await width("760px");
  await browserExpect(split).toHaveAttribute("data-wide", "true");
  await browserExpect(toggle()).toHaveCount(0);
  await browserExpect(rail().getByTestId("subsession-need")).toHaveCount(0);
  await browserExpect(status).toBeVisible();
  await browserExpect(scroll).toBeVisible();
  expect((await settledBox(status)).x).toBeLessThan((await settledBox(scroll)).x);
  await browserExpect.poll(view.fromEnd).toBeLessThanOrEqual(1);
  await browserExpect(rail().getByRole("group", { name: "Now" })).toBeVisible();
  await browserExpect(rail().getByRole("group", { name: "Conversation" })).toBeVisible();

  // A rail again: the part that was shown still is.
  await width("300px");
  await browserExpect(split).not.toHaveAttribute("data-wide", "true");
  await selected("Now");
  await browserExpect(scroll).toBeHidden();
  await width("");
});

const long = [entry(1, "owner", "Go on"), entry(2, "task", paragraphs("Answer", 30))];
const steps = [{ text: "Write", status: "in_progress" }, { text: "Check", status: "pending" }];
/** What a keyboard is on: a part of the page by its test id, else a button by its words. */
const focused = () => page.evaluate(() => document.activeElement?.getAttribute("data-testid") ?? document.activeElement?.textContent?.slice(0, 8) ?? "");

it("a question the task waits on its owner for is said over either part and by a dot on the button; pressed, it shows the conversation at its end, where the question is", async () => {
  const working = { conversation: long, plan: steps };
  const view = await openTask(working);
  const { scroll } = view;
  // Reading what the task is now, the conversation left some way up.
  await view.turnTo("Conversation");
  await toView(scroll.getByText("Answer paragraph 5,"), 40);
  await view.turnTo("Now");
  const line = rail().getByTestId("subsession-need");
  await browserExpect(line).toHaveCount(0);
  const text = "Ship the first way, or wait for the second?";
  await view.show({ ...working, status: "waiting", waitingOn: "owner", waitingReason: text, conversation: [...long, { seq: 3, at: 180_000, from: "task", kind: "ask", text }] });
  // No part was changed under its reader: the line says the question, and the button has a dot.
  await selected("Now");
  await browserExpect(line).toHaveAttribute("data-need", "question");
  await browserExpect(line).toContainText(text);
  await browserExpect(rail().getByTestId("subsession-waiting")).toBeVisible();
  // The line stands in the middle of the page, gap for gap, as wide as the message box.
  const across = await line.getByRole("button").evaluate((el) => { const at = (each: Element) => { const { left, right } = each.getBoundingClientRect(); return [left, right].map(Math.round); };
    const page = el.closest("[data-subsession]")!; return { line: at(el), box: at(page.querySelector("form")!), page: at(page) }; });
  expect(across.line).toEqual(across.box);
  expect(Math.abs((across.line[0]! - across.page[0]!) - (across.page[1]! - across.line[1]!))).toBeLessThanOrEqual(1);
  await line.getByRole("button").focus();
  await page.keyboard.press("Enter");
  await selected("Conversation");
  await browserExpect(scroll.getByText(text)).toBeInViewport();
  await browserExpect.poll(view.fromEnd).toBe(0);
  expect(await focused()).toBe("subsession-scroll");
  await browserExpect(rail().getByTestId("subsession-waiting")).toHaveCount(0);
  await browserExpect(line).toHaveAttribute("data-need", "question");
});

it("a message sent from what the task is now is seen where it went, however far up the conversation was left", async () => {
  const working = { conversation: long, plan: steps };
  const view = await openTask(working);
  const { scroll } = view;
  await view.turnTo("Conversation");
  await toView(scroll.getByText("Answer paragraph 5,"), 40);
  await view.turnTo("Now");
  view.answerSend({ ...working, conversation: [...long, entry(3, "owner", "And the numbers?")] });
  const box = rail().getByRole("textbox");
  await box.fill("And the numbers?");
  await box.press("Enter");
  await selected("Conversation");
  await browserExpect(scroll.locator("[data-from=owner]", { hasText: "And the numbers?" })).toBeInViewport();
  await browserExpect.poll(view.fromEnd).toBe(0);
  await browserExpect(box).toBeFocused();
});

it("a report being read stays when the task goes back to work: the new plan is offered over it, and is first, from the top, once taken", async () => {
  const done = { status: "finished", conversation: [entry(1, "owner", "Go on")], report: paragraphs("First", 30), reportRound: 1, reportAfter: 1, reportSeq: 1 };
  const view = await openTask(done);
  const { status } = view;
  const reading = status.getByText("First paragraph 12,");
  await toView(reading, 40);
  const at = (await settledBox(reading)).y;
  await view.show({ ...done, status: "active", plan: steps, updates: [{ at: Date.now(), kind: "milestone", milestone: "reopened" }] });
  const offer = rail().getByTestId("subsession-offer"), plan = status.getByTestId("subsession-plan");
  await browserExpect(offer).toHaveText("New plan");
  // Under the report until then, out of sight.
  await browserExpect(plan).not.toBeInViewport();
  expect(Math.abs((await settledBox(reading)).y - at)).toBeLessThanOrEqual(1);
  await offer.click();
  await browserExpect(plan).toBeInViewport();
  await browserExpect.poll(() => status.evaluate((el) => el.scrollTop)).toBe(0);
  await browserExpect(offer).toHaveCount(0);
  // The report is at the foot now, as for someone who was not reading it.
  await browserExpect(status.getByRole("button", { name: "1 earlier report" })).toHaveAttribute("aria-expanded", "false");
  expect(await focused()).toBe("subsession-status-scroll");
});

it("a report's line in the conversation opens that report under a running plan too, with the keyboard that pressed it", async () => {
  const view = await openTask({ conversation: [entry(1, "owner", "Go on"), entry(2, "owner", "Once more"), entry(3, "task", paragraphs("Answer", 20))], report: paragraphs("First", 4), reportRound: 1, reportAfter: 1, reportSeq: 1,
    plan: [{ text: "Write", status: "in_progress" }, ...Array.from({ length: 30 }, (_, i) => ({ text: `Step ${i + 1}`, status: "pending" }))], updates: updates(3) });
  const { scroll, status } = view;
  const marker = scroll.locator("[data-marker=report]");
  await view.turnTo("Conversation");
  await toView(marker, 40);
  await marker.focus();
  await page.keyboard.press("Enter");
  await selected("Now");
  const row = status.getByTestId("subsession-reports").getByRole("button", { name: /Report 1/ });
  await browserExpect(row).toHaveAttribute("aria-expanded", "true");
  await browserExpect(row).toBeInViewport();
  await browserExpect(status.getByText("First paragraph 1,")).toBeInViewport();
  await browserExpect(row).toBeFocused();
});

it("the line that says what the report asks shows it: what the task is now from its top, wherever that was left, with the keyboard that pressed it", async () => {
  const view = await openTask({ status: "finished", conversation: [entry(1, "owner", "Go on")], report: paragraphs("First", 30), reportRound: 1, reportAfter: 1, reportSeq: 1, ownerAction: "Merge it" });
  const { status } = view;
  await toView(status.getByText("First paragraph 20,"), 40);
  await view.turnTo("Conversation");
  const line = rail().getByTestId("subsession-need");
  await browserExpect(line).toHaveAttribute("data-need", "ask");
  await line.getByRole("button").focus();
  await page.keyboard.press("Enter");
  await selected("Now");
  await browserExpect(status.getByTestId("subsession-ask")).toBeInViewport();
  await browserExpect.poll(() => status.evaluate((el) => el.scrollTop)).toBe(0);
  expect(await focused()).toBe("subsession-status-scroll");
  // Left by the button and come back to, a part is where it was left.
  await toView(status.getByText("First paragraph 20,"), 40);
  await view.turnTo("Conversation");
  await view.turnTo("Now");
  expect(Math.abs((await settledBox(status.getByText("First paragraph 20,"))).y - (await settledBox(status)).y - 40)).toBeLessThanOrEqual(1);
});

it("dragged wide and narrow again, the conversation stays on what was being read; a marker is one line whatever its reason and date, and the title is one in a window a keyboard left short", async () => {
  const reason = "Chose the second way over the first, for a reason that would take this line well onto a second one";
  const view = await openTask({ title: "Write up everything that changed in the last three releases, with the numbers", conversation: long, plan: steps, updates: [{ at: Date.UTC(2021, 2, 9, 9, 30), kind: "update", text: reason, plan: true }] });
  const { scroll } = view;
  const width = (px: string) => page.locator("#tasks-rail").evaluate((el, w) => { (el as HTMLElement).style.width = w; }, px);
  const split = rail().getByTestId("subsession-split");
  await width("300px");
  await view.turnTo("Conversation");
  await toView(scroll.getByText("Answer paragraph 5,"), 40);
  const marker = scroll.locator("[data-marker=plan]");
  expect((await settledBox(marker)).height).toBeLessThan(30);
  expect(await scroll.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  await width("760px");
  await browserExpect(split).toHaveAttribute("data-wide", "true");
  const reading = scroll.getByText("Answer paragraph 12,");
  await toView(reading, 40);
  expect(await view.fromEnd()).toBeGreaterThan(200);
  await width("300px");
  await browserExpect(split).not.toHaveAttribute("data-wide", "true");
  await selected("Conversation");
  await frames();
  await frames();
  await frames();
  await browserExpect(reading).toBeInViewport();

  const size = page.viewportSize()!, heading = rail().getByRole("heading", { name: /Write up everything/ });
  expect((await settledBox(heading)).height).toBeGreaterThan(30);
  await page.setViewportSize({ width: size.width, height: 400 });
  expect((await settledBox(heading)).height).toBeLessThan(30);
  await page.setViewportSize(size);
  await width("");
});

it("a report's line pressed by keyboard puts the keyboard on that report, not on another: an earlier one opens at the foot, at its start however long", async () => {
  const said = [entry(1, "owner", "Go on"), entry(2, "owner", "Again"), entry(3, "owner", "Once more")];
  const view = await openTask({ status: "finished", conversation: said, report: paragraphs("Third", 4), reportRound: 3, reportAfter: 3, reportSeq: 3,
    pastReports: [{ round: 1, after: 1, text: paragraphs("First", 30) }, { round: 2, after: 2, text: paragraphs("Second", 4) }] });
  await view.turnTo("Conversation");
  const marker = view.scroll.locator("[data-marker=report][data-round='1']");
  await marker.focus();
  await page.keyboard.press("Enter");
  await selected("Now");
  await browserExpect(view.status.getByText("First paragraph 1,")).toBeInViewport();
  await browserExpect(view.status.getByRole("button", { name: /^Report 1/ })).toBeFocused();
  await browserExpect(view.status.getByRole("button", { name: /^Report 1/ })).toBeInViewport();
  // The latest is on top, and takes the keyboard there.
  await view.turnTo("Conversation");
  await view.scroll.locator("[data-marker=report][data-round='3']").focus();
  await page.keyboard.press("Enter");
  await browserExpect(view.status.getByRole("region", { name: "Report 3" })).toBeFocused();
  await browserExpect.poll(() => view.status.evaluate((el) => el.scrollTop)).toBe(0);
});

it("a part left by the button, and come back to after the rail's width changed, is on the line it was left on", async () => {
  const view = await openTask({ status: "finished", conversation: long, report: paragraphs("First", 30), reportRound: 1, reportAfter: 2, reportSeq: 1 });
  const { scroll, status } = view;
  const width = (px: string) => page.locator("#tasks-rail").evaluate((el, w) => { (el as HTMLElement).style.width = w; }, px);
  const under = async (line: Locator, part: Locator) => Math.round((await settledBox(line)).y - (await settledBox(part)).y);
  await width("300px");
  const report = status.getByText("First paragraph 12,"), answer = scroll.getByText("Answer paragraph 12,");
  await toView(report, 40);
  await view.turnTo("Conversation");
  await toView(answer, 40);
  await width("460px");
  await view.turnTo("Now");
  expect(Math.abs(await under(report, status) - 40)).toBeLessThanOrEqual(2);
  await width("300px");
  await view.turnTo("Conversation");
  expect(Math.abs(await under(answer, scroll) - 40)).toBeLessThanOrEqual(2);
  await width("");
});

it("what the task is now, left read partway, is back from its top when another report or a plan took its top meanwhile, and where it was left when only a decision came", async () => {
  const first = { status: "finished", conversation: long, report: paragraphs("First", 30), reportRound: 1, reportAfter: 2, reportSeq: 1 };
  const many = [{ text: "Write", status: "in_progress" }, ...Array.from({ length: 40 }, (_, i) => ({ text: `Step ${i + 1}`, status: "pending" }))];
  const view = await openTask({ conversation: long, plan: many });
  const { status } = view;
  const unseen = rail().getByTestId("subsession-waiting");
  const top = () => status.evaluate((el) => el.scrollTop);
  const under = async (line: string) => (await settledBox(status.getByText(line))).y - (await settledBox(status)).y;
  const leftAt = async (line: string) => { await view.turnTo("Now"); await toView(status.getByText(line, { exact: true }), 40); expect(await top()).toBeGreaterThan(300); await view.turnTo("Conversation"); };

  // Its first report, to someone who left the plan scrolled: read from its start, and the button's dot goes only then.
  await leftAt("Step 30");
  await view.show(first);
  await browserExpect(unseen).toBeVisible();
  await view.turnTo("Now");
  await browserExpect(unseen).toHaveCount(0);
  await browserExpect(status.getByText("First paragraph 1,")).toBeInViewport();
  expect(await top()).toBe(0);

  // Only a decision came: the report is the one that was read, on the line it was left on.
  await leftAt("First paragraph 12, long enough that all of them together are taller than the rail is.");
  await view.show({ ...first, updates: updates(1) });
  await view.turnTo("Now");
  expect(Math.abs(await under("First paragraph 12,") - 40)).toBeLessThanOrEqual(1);

  // Another report came.
  await view.turnTo("Conversation");
  const second = { ...first, updates: updates(1), report: paragraphs("Second", 30), reportRound: 2, pastReports: [{ round: 1, after: 2, text: first.report }] };
  await view.show(second);
  await view.turnTo("Now");
  await browserExpect(status.getByText("Second paragraph 1,")).toBeInViewport();
  expect(await top()).toBe(0);

  // The task went back to work: its plan has the top, and is seen.
  await leftAt("Second paragraph 12, long enough that all of them together are taller than the rail is.");
  await view.show({ ...second, status: "active", plan: steps });
  await view.turnTo("Now");
  await browserExpect(status.getByTestId("subsession-plan")).toBeInViewport();
  expect(await top()).toBe(0);

  // A plan that waited over the report being read has the top once the part is left: from its top too.
  await view.show(second);
  await toView(status.getByText("Second paragraph 12, long enough that all of them together are taller than the rail is."), 40);
  await view.show({ ...second, status: "active", plan: many });
  await browserExpect(rail().getByTestId("subsession-offer")).toHaveText("New plan");
  await view.turnTo("Conversation");
  await view.turnTo("Now");
  await browserExpect(status.getByTestId("subsession-plan")).toBeInViewport();
  expect(await top()).toBe(0);
});

it("ten pull requests take the header one line, in the narrowest rail too; opened they are all there, in a third of the window at most", async () => {
  await page.evaluate(() => localStorage.setItem("tomo.tasksRailWidth", "280"));
  await page.reload();
  await openTask({ title: "Ship it", conversation: long, plan: steps,
    pullRequests: Array.from({ length: 10 }, (_, i) => ({ url: `https://github.com/acme/app/pull/${13500 + i}`, provider: "github", number: 13500 + i, state: "open", ci: "passed" })) });
  const requests = rail().getByTestId("subsession-pull-requests");
  const folded = await settledBox(requests);
  expect(folded.height).toBeLessThan(24);
  expect(await requests.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await requests.getByRole("button", { name: "Show all (10)" }).click();
  await browserExpect(requests.getByRole("link")).toHaveCount(10);
  expect((await settledBox(requests)).height).toBeLessThanOrEqual(page.viewportSize()!.height / 3 + 1);
  await requests.getByRole("button", { name: "Show fewer" }).click();
  expect((await settledBox(requests)).height).toBe(folded.height);
});

it("in a window a keyboard left short the header is two lines: the title on one, the state and the pull requests on the other", async () => {
  const view = await openTask({ title: "Write up everything that changed in the last three releases, with the numbers", conversation: long, plan: steps,
    pullRequests: [{ url: "https://github.com/acme/app/pull/1", provider: "github", number: 1, state: "open" }] });
  const state = rail().getByTestId("subsession-state"), requests = rail().getByTestId("subsession-pull-requests");
  const size = page.viewportSize()!;
  expect((await settledBox(requests)).y).toBeGreaterThan((await settledBox(state)).y + 15);
  const tall = (await settledBox(view.status)).y;
  await page.setViewportSize({ width: size.width, height: 400 });
  const [line, chips] = [await settledBox(state), await settledBox(requests)];
  expect(Math.abs(line.y + line.height / 2 - (chips.y + chips.height / 2))).toBeLessThan(6);
  expect(chips.x).toBeGreaterThanOrEqual(line.x + line.width);
  expect(tall - (await settledBox(view.status)).y).toBeGreaterThan(40);
  await page.setViewportSize(size);
});

it("a row says how long ago the task was active, whole at the end of its title's line, and its words under it reach the row's end, in the narrowest rail too", async () => {
  const title = "Audit every place a live transcript could be clobbered by a second writer during a restart, and again after it";
  expect(agent.subsessions!.spawn("dm:owner", { title, brief: "x" }).ok).toBe(true);
  const task = { id: "s1", title, status: "waiting", waitingOn: "external", step: "Check back when the nightly run ends and read every failure it left behind", working: false, createdAt: 1, lastActivityAt: Date.now() - 26 * 3_600_000, activeMs: 0, revision: 1, writable: true };
  const short = { ...task, id: "s2", title: "Short", step: undefined, status: "queued", waitingOn: undefined, lastActivityAt: Date.now() - 5 * 60_000 };
  await page.route(subsessionsRoute(""), (route) => route.fulfill({ json: { available: true, tasks: [task, short] } }));
  watchBus.publish({ type: "subsessions" } as never);
  await page.getByRole("button", { name: /^Tasks/ }).click();
  const row = rail().locator('[data-subsession-row="s1"]');
  await browserExpect(row.locator("[data-row-last-active]")).toHaveText("1d");
  await browserExpect(rail().locator('[data-subsession-row="s2"] [data-row-last-active]')).toHaveText("5m");
  const measure = (button: HTMLElement) => {
    const time = button.querySelector<HTMLElement>("[data-row-last-active]")!, name = button.querySelector<HTMLElement>("[data-row-title]")!, meta = button.querySelector<HTMLElement>("[data-row-meta]")!;
    const t = time.getBoundingClientRect(), n = name.getBoundingClientRect(), m = meta.getBoundingClientRect(), b = button.getBoundingClientRect();
    const faded = (line: HTMLElement) => /rgba\(0, 0, 0, 0\)\)$/.test(getComputedStyle(line).maskImage);
    return { height: b.height, timeEnd: b.right - t.right, metaEnd: Math.round(b.right - m.right), timeTop: t.top - b.top, apart: Math.round(t.left - n.right), offLine: Math.abs((t.top + t.bottom) / 2 - (n.top + n.bottom) / 2), whole: time.scrollWidth <= Math.ceil(t.width),
      titleLines: Math.round(n.height / 20), metaLines: Math.round(m.height / 16), titleCut: name.scrollWidth > name.clientWidth, metaCut: meta.scrollWidth > meta.clientWidth, titleFaded: faded(name), metaFaded: faded(meta), under: m.top >= n.bottom };
  };
  for (const width of ["", "280px"]) {
    await page.locator("#tasks-rail").evaluate((el, w) => { if (w) (el as HTMLElement).style.width = w; }, width);
    const seen = await row.getByRole("button").evaluate(measure);
    // Each of its two lines is one line, cut by a fade (its title and its step are longer than the rail).
    expect(seen).toEqual({ height: 53, timeEnd: 10, metaEnd: 10, timeTop: 10, apart: 8, offLine: expect.any(Number), whole: true, titleLines: 1, metaLines: 1, titleCut: true, metaCut: true, titleFaded: true, metaFaded: true, under: true });
    expect(seen.offLine).toBeLessThanOrEqual(1.5);
    // A row with little to say is the same height, its time in the same column, and nothing of it fades. The main conversation's task has no name after its words: they have the line to its end.
    expect(await rail().locator('[data-subsession-row="s2"]').getByRole("button").evaluate(measure)).toEqual({ ...seen, apart: expect.any(Number), offLine: expect.any(Number), titleCut: false, metaCut: false, titleFaded: false, metaFaded: false });
  }
});

it("rows stay one height when the browser's text is set larger, and a group's long name leaves room for what its task asks", async () => {
  expect(agent.subsessions!.spawn("dm:owner", { title: "Plain", brief: "x" }).ok).toBe(true);
  const base = { status: "active", working: true, createdAt: 1, lastActivityAt: Date.now() - 60_000, activeMs: 0, revision: 1, writable: true, step: "Read the logs" };
  const tasks = [{ ...base, id: "s1", title: "Plain" }, { ...base, id: "s2", title: "In the cloud", backend: "managed" }, { ...base, id: "s3", title: "Another CLI", backend: "acp", agent: "codex" },
    { ...base, id: "s1002", title: "Asked in a group", status: "finished", working: false, step: undefined, ownerAction: "Look at the pull request, then say whether it goes in", reportSeq: 1,
      group: { sessionId: "g1", title: "The neighbourhood garden planning committee" }, pullRequests: [{ url: "https://github.com/acme/app/pull/123456", provider: "github", number: 123456, state: "open", ci: "passing" }] }];
  await page.route(subsessionsRoute(""), (route) => route.fulfill({ json: { available: true, tasks } }));
  watchBus.publish({ type: "subsessions" } as never);
  await page.getByRole("button", { name: /^Tasks/ }).click();
  await page.locator("#tasks-rail").evaluate((el) => { (el as HTMLElement).style.width = "300px"; });
  const asked = rail().locator('[data-subsession-row="s1002"]');
  await browserExpect(asked.locator("[data-row-group]")).toBeVisible();
  const room = await asked.evaluate((row) => {
    const meta = row.querySelector("[data-row-meta]")!.getBoundingClientRect(), ask = row.querySelector("[data-row-detail]")!.getBoundingClientRect();
    return meta.right - ask.left;
  });
  // Four of its characters or more, at 11px.
  expect(room).toBeGreaterThanOrEqual(44);
  await page.evaluate(() => { document.documentElement.style.fontSize = "24px"; });
  const heights = await rail().locator("[data-subsession-row] > button").evaluateAll((rows) => rows.map((row) => row.getBoundingClientRect().height));
  expect(heights).toHaveLength(4);
  expect(new Set(heights).size).toBe(1);
  expect(heights[0]).toBeGreaterThan(53);
  await page.evaluate(() => { document.documentElement.style.fontSize = ""; });
});

/** Two rows for the card: one that asks at length and has a pull request, one at work with a plan to read. */
async function cardRows() {
  const ask = "Look at the merged table and check the six points in the notes: the duplicate charge in March, the two foreign fees that need receipts, and whether last year's numbers are worth another pass. Then say which of the three cards to close";
  const base = { status: "finished", working: false, createdAt: 1, lastActivityAt: Date.now() - 3_600_000, activeMs: 0, revision: 1, writable: true };
  const request = { url: "https://github.com/acme/app/pull/1356", provider: "github", number: 1356, state: "open", ci: "passing", title: "One clock for the slow suites" };
  const tasks = [{ ...base, id: "s1", title: "Reconcile the statements of all three cards into one table, with every fee explained", ownerAction: ask, reportSeq: 1, pullRequests: [request] },
    { ...base, id: "s2", title: "Tidy the tests", status: "active", working: true, step: "Run the suite", progress: { done: 1, total: 4 } }];
  expect(agent.subsessions!.spawn("dm:owner", { title: "Reconcile", brief: "x" }).ok).toBe(true);
  await page.route(subsessionsRoute(""), (route) => route.fulfill({ json: { available: true, tasks } }));
  await page.route(subsessionsRoute("/s2"), (route) => route.fulfill({ json: { ...tasks[1], brief: "x", conversation: [], plan: [{ text: "Run the suite", status: "in_progress" }, { text: "Read the failures", status: "pending" }] } }));
  watchBus.publish({ type: "subsessions" } as never);
  await page.getByRole("button", { name: /^Tasks/ }).click();
  const asking = rail().locator('[data-subsession-row="s1"] > button'), working = rail().locator('[data-subsession-row="s2"] > button');
  const card = page.getByTestId("row-card");
  const away = async () => { await page.mouse.move(5, 5); await browserExpect(card).toHaveCount(0); };
  await browserExpect(asking).toBeVisible();
  await browserExpect(card).toHaveCount(0);
  return { asking, working, card, away, tasks, ask, request };
}

it("a row's card comes up beside it under the pointer and under the keyboard, with what the row cuts short, one card at a time; not after a click", async () => {
  const { asking, working, card, away, ask, request } = await cardRows();

  // The row cuts what it asks; the card has all of it, and the title whole, beside the row and level with its top.
  expect(await asking.locator("[data-row-meta]").evaluate((meta) => meta.scrollWidth > meta.clientWidth)).toBe(true);
  await asking.hover();
  await browserExpect(card).toBeVisible();
  await browserExpect(card.locator("[data-card-ask]")).toContainText(ask);
  await browserExpect(card.locator("[data-card-title]")).toHaveText((await asking.locator("[data-row-title]").textContent())!);
  expect(await card.evaluate((el) => [...el.querySelectorAll("[data-card-ask] p, [data-card-title]")].every((p) => p.scrollHeight <= p.clientHeight + 1 && p.scrollWidth <= p.clientWidth + 1))).toBe(true);
  await browserExpect.poll(async () => {
    const surface = (await card.locator("xpath=..").boundingBox())!, row = (await asking.boundingBox())!;
    return surface.x + surface.width <= row.x && Math.abs(surface.y - row.y) <= 1;
  }).toBe(true);
  // It stays while the pointer is on it: its pull request is a link to press there.
  const link = card.getByRole("link", { name: /Pull request #1356/ });
  await link.hover();
  await page.waitForTimeout(400); // wait-ok: longer than the card waits before it closes
  await browserExpect(link).toHaveAttribute("href", request.url);
  await browserExpect(link).toContainText("One clock for the slow suites");
  await away();

  // A task at work: its plan, read when the card opens.
  await working.hover();
  await browserExpect(card.locator("[data-card-plan]")).toContainText("1 step done");
  await browserExpect(card.locator("[data-card-plan] li")).toHaveText([/Run the suite$/, /Read the failures$/]);
  await away();

  // The keyboard brings it too, and Escape puts it away without closing the rail.
  await page.keyboard.press("Tab");
  for (let i = 0; i < 40 && !(await asking.evaluate((button) => button === document.activeElement)); i++) await page.keyboard.press("Tab");
  await browserExpect(asking).toBeFocused();
  await browserExpect(card).toHaveAttribute("data-row-card", "s1");
  await page.keyboard.press("Escape");
  await browserExpect(card).toHaveCount(0);
  await browserExpect(asking).toBeVisible();

  // One card at a time: the keyboard on one row, the pointer on another, whose card takes over.
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  await browserExpect(card).toHaveAttribute("data-row-card", "s1");
  await working.hover();
  await browserExpect(page.locator('[data-row-card="s2"]')).toBeVisible();
  await browserExpect(page.locator("[data-row-card]")).toHaveCount(1);
  await away();

  // Focus handed back to the row after a click is not the keyboard's: no card.
  await rail().getByRole("heading", { name: "Tasks", exact: true }).click();
  await asking.evaluate((button: HTMLElement) => button.focus());
  await browserExpect(asking).toBeFocused();
  await page.waitForTimeout(600); // wait-ok: longer than the card waits before it opens
  await browserExpect(card).toHaveCount(0);
});

it("a row's card stays inside the window: it scrolls in one too short for it, stands under its row in one too narrow, and is never shown where nothing hovers", async () => {
  const { asking, card, away, tasks } = await cardRows();
  // A window with no room beside the row: the card is under it, inside the window, and lets the pointer through to the row it covers, whose card comes next.
  const size = page.viewportSize()!;
  // A window too short for the card: it ends inside the window, and what is past that is scrolled to.
  await page.setViewportSize({ width: size.width, height: 260 });
  await asking.hover();
  await browserExpect.poll(() => card.locator("xpath=..").evaluate((surface) => ({ inside: surface.getBoundingClientRect().bottom <= window.innerHeight && surface.getBoundingClientRect().top >= 0, scrolls: surface.scrollHeight > surface.clientHeight + 1 && getComputedStyle(surface).overflowY === "auto" }))).toEqual({ inside: true, scrolls: true });
  await away();
  await page.setViewportSize({ width: 620, height: size.height });
  // The rail is over the page at this width, no longer a part of it beside the chat.
  const narrow = (id: string) => page.locator(`[data-subsession-row="${id}"] > button`);
  await narrow("s1").hover();
  await browserExpect(card).toHaveAttribute("data-row-card", "s1");
  await browserExpect(card.locator("xpath=..")).toHaveAttribute("data-beside", "false");
  await browserExpect.poll(async () => {
    const surface = (await card.locator("xpath=..").boundingBox())!, row = (await narrow("s1").boundingBox())!;
    return surface.y >= row.y + row.height && surface.x >= 0 && surface.x + surface.width <= 620;
  }).toBe(true);
  await narrow("s2").hover();
  await browserExpect(page.locator('[data-row-card="s2"]')).toBeVisible();
  await browserExpect(page.locator('[data-row-card="s1"]')).toHaveCount(0);
  await away();
  await page.setViewportSize(size);

  // A touch screen has no hover: the card is never shown there (the ask has two lines instead).
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const touch = await phone.newPage();
  await touch.route(subsessionsRoute(""), (route) => route.fulfill({ json: { available: true, tasks } }));
  await touch.goto(`http://127.0.0.1:${(await webPort(supervisor))}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}`);
  await touch.getByRole("button", { name: /^Tasks/ }).click();
  await touch.locator('[data-subsession-row="s1"] > button').hover();
  await touch.waitForTimeout(600); // wait-ok: longer than the card waits before it opens
  await browserExpect(touch.getByTestId("row-card")).toBeHidden();
  await phone.close();
});

it("on a phone with its keyboard up, a task's pull requests share the state's line without their titles: the state's word stays whole, and they never reach past the page", async () => {
  const request = (number: number) => ({ url: `https://github.com/acme/app/pull/${number}`, provider: "github", number, state: "open", ci: "passing", title: "Resume an offline map download where it stopped" });
  const base = { status: "finished", working: false, createdAt: 1, lastActivityAt: Date.now() - 3_600_000, activeMs: 0, revision: 1, writable: true, ownerAction: "Merge it", reportSeq: 1, report: "Done.", reportRound: 1, brief: "b", conversation: [] };
  const tasks = [{ ...base, id: "s1", title: "Resume a download", pullRequests: [request(1350)] }, { ...base, id: "s2", title: "Resume it in three parts", pullRequests: [request(135001), request(135002), request(135003)] }];
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const touch = await phone.newPage();
  await touch.route(subsessionsRoute(""), (route) => route.fulfill({ json: { available: true, tasks } }));
  for (const task of tasks) await touch.route(subsessionsRoute(`/${task.id}`), (route) => route.fulfill({ json: task }));
  await touch.goto(`http://127.0.0.1:${(await webPort(supervisor))}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}`);
  await touch.getByRole("button", { name: /^Tasks/ }).click();
  for (const task of tasks) {
    await touch.setViewportSize({ width: 390, height: 844 });
    await touch.locator(`[data-subsession-row="${task.id}"] > button`).click();
    const open = touch.locator(`[data-subsession="${task.id}"]`), requests = open.getByTestId("subsession-pull-requests");
    // With room, each chip says what it is called.
    await browserExpect(requests.locator("[data-pull-request-title]").first()).toBeVisible();
    await touch.setViewportSize({ width: 390, height: 400 });
    await browserExpect(requests.locator("[data-pull-request-title]").first()).toBeHidden();
    const header = await open.evaluate((page) => {
      const box = (name: string) => page.querySelector(name)!.getBoundingClientRect();
      const state = box("[data-testid=subsession-state]"), word = box("[data-testid=subsession-state] > span"), list = box("[data-testid=subsession-pull-requests]"), heading = box("h2");
      return { word: word.width > 20 && word.right <= state.right + 0.5, level: Math.abs((state.top + state.bottom) / 2 - (list.top + list.bottom) / 2) < 6, after: list.left >= state.right, inside: list.right <= heading.right + 0.5 && list.right <= innerWidth };
    });
    expect(header).toEqual({ word: true, level: true, after: true, inside: true });
    await browserExpect(open.getByTestId("subsession-state")).toContainText("Needs you");
    await open.getByRole("button", { name: "Back to tasks" }).click();
  }
  await phone.close();
});

it("where nothing can hover (a touch screen), what a task asks has two lines, and every other row its one", async () => {
  const ask = "Look at the merged table and check the six points in the notes: the duplicate charge in March, the two foreign fees that need receipts, and whether last year's numbers are worth another pass";
  // Now, not an hour ago: in the first hour of a day that is yesterday, and an ended task of yesterday is folded away.
  const base = { status: "finished", working: false, createdAt: 1, lastActivityAt: Date.now(), activeMs: 0, revision: 1, writable: true };
  const tasks = [{ ...base, id: "s1", title: "Reconcile the statements", ownerAction: ask, reportSeq: 1, pullRequests: [{ url: "https://github.com/acme/app/pull/1356", provider: "github", number: 1356, state: "open", ci: "passing" }] }, { ...base, id: "s2", title: "Renew the pass", ownerAction: "Pay it", reportSeq: 1 },
    { ...base, id: "s3", title: "Compare three desks", result: "The middle one: it is the only one of the three that goes low enough, and it is the quietest of them by some way" }];
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const touch = await phone.newPage();
  await touch.route(subsessionsRoute(""), (route) => route.fulfill({ json: { available: true, tasks } }));
  await touch.goto(`http://127.0.0.1:${(await webPort(supervisor))}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}`);
  await touch.getByRole("button", { name: /^Tasks/ }).click();
  const lines = (id: string) => touch.locator(`[data-subsession-row="${id}"] [data-row-meta]`).evaluate((meta) => {
    const style = getComputedStyle(meta);
    return { lines: Math.round(meta.getBoundingClientRect().height / parseFloat(style.lineHeight)), cut: meta.scrollHeight > meta.clientHeight + 1 || meta.scrollWidth > meta.clientWidth + 1, faded: /rgba\(0, 0, 0, 0\)\)$/.test(style.maskImage) };
  });
  expect(await touch.evaluate(() => matchMedia("(hover: none)").matches)).toBe(true);
  expect(await lines("s1")).toEqual({ lines: 2, cut: true, faded: true });
  // Its pull request stays on the first of the two lines.
  const ends = await touch.locator('[data-subsession-row="s1"]').evaluate((row) => {
    const box = (name: string) => row.querySelector(name)!.getBoundingClientRect(), middle = (r: DOMRect) => (r.top + r.bottom) / 2;
    const meta = box("[data-row-meta]"), request = box('[data-testid="pull-request-summary"]');
    return { fromFirstLine: Math.abs(middle(request) - (meta.top + meta.height / 4)) };
  });
  expect(ends.fromFirstLine).toBeLessThanOrEqual(2);
  // A short ask keeps its one line, and so does a row that asks nothing, however much it has to say.
  expect(await lines("s2")).toEqual({ lines: 1, cut: false, faded: false });
  expect(await lines("s3")).toEqual({ lines: 1, cut: true, faded: true });
  await phone.close();
});

it("a Shelf file in an opened task is a chip in its line: no taller than the lines around it, and never wider than the rail", async () => {
  const long = "a-very-long-file-name-for-the-measurements-of-the-album-thumbnails-on-every-device-we-have-final.md";
  const file = (name: string) => ({ name, kind: "markdown", title: name, size: 1, updatedAt: 1 });
  await page.route("**/api/v1/shelf", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ items: [file("plan.md"), file(long)], folders: [] }) }));
  await page.route("**/api/v1/shelf/file?*", (route) => route.fulfill({ status: 200, contentType: "application/octet-stream", body: "# The plan" }));
  expect(agent.subsessions!.spawn("dm:owner", { title: "Album", brief: "x" }).ok).toBe(true);
  await agent.subsessions!.reply("task:s1", `- No file here\n- See [plan.md](shelf://plan.md), ok\n- [${long}](shelf://${long})`);
  await page.getByRole("button", { name: /^Tasks/ }).click();
  await rail().locator('[data-subsession-row="s1"]').getByRole("button").first().click();
  await toggle().click();
  const chips = rail().locator('[data-shelf-link="found"]');
  await browserExpect(chips).toHaveCount(2);
  const heights = await rail().locator('[data-from="task"] li').evaluateAll((items) => items.map((li) => li.getBoundingClientRect().height));
  expect(heights[1]).toBeCloseTo(heights[0]!, 0);
  expect(heights[2]).toBeCloseTo(heights[0]!, 0);
  const cut = await chips.nth(1).evaluate((chip) => ({ right: chip.getBoundingClientRect().right, room: chip.closest("li")!.getBoundingClientRect().right }));
  expect(cut.right).toBeLessThanOrEqual(cut.room + 0.5);
  // The ellipsis touches the kept ending, and goes once the name fits.
  const ending = chips.nth(1).locator("[data-cut]");
  await browserExpect(ending).toHaveText(/^a-very-long.*…$/);
  expect(await ending.evaluate((el) => el.parentElement!.nextElementSibling!.getBoundingClientRect().left - el.getBoundingClientRect().right)).toBeCloseTo(0, 0);
  await browserExpect(chips.first().locator("[data-cut]")).toHaveCount(0);
  await chips.first().click();
  await browserExpect(page.locator("[data-preview-markdown] h1")).toHaveText("The plan");
});

it("steps done are one line each, however long: a cut one opens to its words, one that fits has nothing to press; in a wider rail the same words fit", async () => {
  const words = "Run the whole pack once over the slow line";
  const view = await openTask({ plan: steps, progress: { done: 2, total: 4 }, doneSteps: [{ at: 1, text: "Read it", earlier: true }, { at: 2, text: words }, { at: 3, text: "Tidy" }] });
  const width = (px: string) => page.locator("#tasks-rail").evaluate((el, w) => { (el as HTMLElement).style.width = w; }, px);
  await width("280px");
  const plan = view.status.getByTestId("subsession-plan");
  await plan.getByRole("button", { name: "2 steps done · earlier rounds" }).click();
  const long = plan.locator("[data-look=done]", { hasText: words }), short = plan.locator("[data-look=done]", { hasText: "Tidy" });
  const line = (await settledBox(short)).height;
  expect((await settledBox(long)).height).toBe(line);
  await browserExpect(short.getByRole("button")).toHaveCount(0);
  await long.getByRole("button").click();
  expect((await settledBox(long)).height).toBeGreaterThan(line * 1.5);
  await long.getByRole("button").click();
  expect((await settledBox(long)).height).toBe(line);
  await width("600px");
  await browserExpect(long.getByRole("button")).toHaveCount(0);
  await width("");
});

it("an earlier report read at the foot stays under its reader when a new one comes on top, which is offered; at the top the offer is gone", async () => {
  const first = { conversation: long, report: paragraphs("First", 30), reportRound: 1, reportAfter: 2, reportSeq: 1 };
  const view = await openTask({ ...first, status: "active", plan: steps });
  const { status } = view;
  await view.turnTo("Now");
  await status.getByRole("button", { name: "1 earlier report" }).click();
  await status.getByRole("button", { name: /^Report 1/ }).click();
  await settledBox(status.getByTestId("subsession-foot"));
  const reading = status.getByText("First paragraph 12,");
  await toView(reading, 40);
  const at = (await settledBox(reading)).y;
  await view.show({ ...first, status: "finished", report: paragraphs("Second", 30), reportRound: 2, pastReports: [{ round: 1, after: 2, text: first.report }] });
  const offer = rail().getByTestId("subsession-offer");
  await browserExpect(offer).toHaveText("New report");
  expect(Math.abs((await settledBox(reading)).y - at)).toBeLessThanOrEqual(1);
  await status.evaluate((el) => { el.scrollTop = 0; });
  await browserExpect(status.getByText("Second paragraph 1,")).toBeInViewport();
  await browserExpect(offer).toHaveCount(0);
});

it("a long model name gives way to the task's state: cut in the header, never squeezing the state, in a rail and on a phone's width", async () => {
  const quiet = { status: "finished", conversation: [entry(1, "owner", "Go on")], report: "All done." };
  const full = { ...quiet, status: "waiting", waitingOn: "external", waitingReason: "the nightly run to end so that its failures can be read", context: { used: 900_000, max: 1_000_000 } };
  const names = [{ model: "openrouter/deepseek/deepseek-v4-pro" }, { backend: "acp", agent: "Gemini CLI", model: "gemini-3-pro-preview" }, { backend: "acp", agent: "Codex", model: "gpt-5.5-codex" }];
  const view = await openTask({ ...quiet, model: "claude-opus-5-6" });
  const state = rail().getByTestId("subsession-state"), model = rail().getByTestId("subsession-model"), name = model.locator(".truncate");
  const width = (px: string) => page.locator("#tasks-rail").evaluate((el, w) => { (el as HTMLElement).style.width = w; }, px);
  const cut = () => name.evaluate((el) => el.scrollWidth > el.clientWidth);
  for (const px of ["", "280px", "340px"]) {
    await width(px);
    await view.show({ ...quiet, model: "claude-opus-5-6" });
    const line = (await settledBox(state)).height;
    expect(line).toBeLessThan(25);
    expect(await cut()).toBe(false);
    for (const each of names) {
      // A short state is whole, on its one line.
      await view.show({ ...quiet, ...each });
      expect((await settledBox(state)).height).toBe(line);
      // A long one folds between its words, and the name keeps a readable start.
      await view.show({ ...full, ...each });
      const [words, badge, title] = [await settledBox(state), await settledBox(model), await settledBox(rail().locator("#subsession-heading"))];
      expect(words.width).toBeGreaterThan(120);
      expect(words.height).toBeLessThan(line * 7);
      expect(badge.width).toBeGreaterThan(60);
      expect(badge.x).toBeGreaterThanOrEqual(words.x + words.width);
      expect(badge.x + badge.width).toBeLessThanOrEqual(title.x + title.width + 1);
      expect(await cut()).toBe(true);
    }
  }
  await width("");
});

const two = { conversation: [entry(1, "owner", "Go on"), entry(2, "owner", "Again")], report: paragraphs("Second", 30), reportRound: 2, reportAfter: 2, reportSeq: 2, pastReports: [{ round: 1, after: 1, text: paragraphs("First", 30) }] };

it("an earlier report led to on a page still at its top stays where it is read when a new one comes, which is offered", async () => {
  const one = { ...two, report: paragraphs("First", 30), reportRound: 1, reportAfter: 1, reportSeq: 1, pastReports: undefined };
  const view = await openTask({ ...one, status: "active", plan: steps.slice(0, 1) });
  const { status } = view;
  await view.turnTo("Conversation");
  await view.scroll.locator("[data-marker=report]").click();
  await selected("Now");
  const reading = status.getByText("First paragraph 2,");
  const at = (await settledBox(reading)).y;
  // Short enough above it that nothing had to be scrolled.
  expect(await status.evaluate((el) => el.scrollTop)).toBe(0);
  await view.show({ ...two, status: "finished" });
  await browserExpect(rail().getByTestId("subsession-offer")).toHaveText("New report");
  expect(Math.abs((await settledBox(reading)).y - at)).toBeLessThanOrEqual(1);
});

it("a report's line leads to that report while another, a long one, is open at the foot: its start is at the top of the view", async () => {
  const view = await openTask({ ...two, status: "active", plan: steps, updates: updates(3) });
  const { status } = view;
  await view.turnTo("Conversation");
  for (const round of [2, 1, 2]) {
    await view.scroll.locator(`[data-marker=report][data-round='${round}']`).click();
    await selected("Now");
    const row = status.getByRole("button", { name: new RegExp(`^Report ${round}`) });
    await settledBox(status.getByTestId("subsession-foot"));
    const down = (await settledBox(row)).y - (await settledBox(status)).y;
    expect(down).toBeGreaterThanOrEqual(0);
    expect(down).toBeLessThan(10);
    await view.turnTo("Conversation");
  }
});

it("a group's heading opens and closes it, by keyboard too: closed, it says how many are in it, stays so after a reload, and takes the keyboard of a row that goes into it", async () => {
  const store = (agent.subsessions as unknown as { store: { transition: (id: string, e: string, o: object) => { ok: boolean } } }).store;
  for (const title of ["Sort the seed list", "Label the trays", "Draft the planting notes"]) expect(agent.subsessions!.spawn("dm:owner", { title, brief: "b" }).ok).toBe(true);
  expect(store.transition("s1", "finish", { expectFrom: ["queued", "active"] }).ok).toBe(true);
  channel.publishSubsessionsChanged();
  await page.getByRole("button", { name: /^Tasks/ }).click();
  // By id: over the page, on a phone, the rail is a dialog.
  const list = page.locator("#tasks-rail");
  const heading = (name: RegExp) => list.getByRole("heading", { name }).getByRole("button");
  const row = (id: string) => list.locator(`[data-subsession-row="${id}"]`);
  const done = heading(/^Done/), working = heading(/^Working/);
  await browserExpect(done).toHaveAccessibleName("Done 1 item");
  await browserExpect(done).toHaveAttribute("aria-expanded", "true");
  await browserExpect(row("s1")).toBeVisible();
  await slidIn();
  const open = await settledBox(done);
  await done.focus();
  await page.keyboard.press("Enter");
  await browserExpect(done).toHaveAttribute("aria-expanded", "false");
  await browserExpect(row("s1")).toHaveCount(0);
  await browserExpect(done.locator("[data-rail-count]")).toHaveText("1");
  await browserExpect(done).toBeFocused();
  // The heading does not move under the pointer, and is as tall as it was.
  expect(await settledBox(done)).toEqual(open);

  // The row the keyboard is on ends, and goes under the closed heading: the keyboard goes there, and nothing opens.
  await browserExpect.poll(() => agent.subsessions!.get("s2")?.status).toBe("active");
  await row("s2").getByRole("button").focus();
  expect(store.transition("s2", "finish", { expectFrom: ["active"] }).ok).toBe(true);
  channel.publishSubsessionsChanged();
  await browserExpect(done.locator("[data-rail-count]")).toHaveText("2");
  await browserExpect(done).toBeFocused();
  await browserExpect(row("s2")).toHaveCount(0);
  await browserExpect(row("s3")).toBeVisible();

  await page.reload();
  await browserExpect(done).toHaveAttribute("aria-expanded", "false");
  await browserExpect(working).toHaveAttribute("aria-expanded", "true");
  await browserExpect(row("s3")).toBeVisible();
  await browserExpect(row("s1")).toHaveCount(0);
  // On a phone it is as easy to press as the header's buttons.
  await page.setViewportSize({ width: 390, height: 844 });
  await browserExpect(list).toHaveAttribute("role", "dialog");
  expect((await settledBox(done)).height).toBeGreaterThanOrEqual(40);
  await done.click();
  await browserExpect(row("s1")).toBeVisible();
  await browserExpect(row("s2")).toBeVisible();
});
