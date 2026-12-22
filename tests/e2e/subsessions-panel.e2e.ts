/** Sub-sessions in the Tasks rail: their own group, and a chat with one inside the rail, beside the DM. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chromium, expect as browserExpect, type Browser, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, agentInternals, installAgentTestHooks, mockConfig, mockSdk, resetConfig } from "../helpers/agent-harness.js";
import { WebChannel } from "../../src/channels/web.js";
import { WebSupervisor } from "../../src/web/supervisor.js";
import { PullRequestClient } from "../../src/agent/subsessions/pull-request-client.js";
import { watchBus } from "../../src/watch/bus.js";
import { settledBox } from "../helpers/e2e-box.js";

/** A sub-session API path as the page asks for it (`?groups=1`, see `SUBSESSION_GROUPS`), for `page.route`. */
const subsessionsRoute = (path: string) => new RegExp(`/api/v1/subsessions${path.replaceAll("/", "\\/")}(\\?groups=1)?$`);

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
    await page.goto(`http://127.0.0.1:${supervisor.status().port}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}`);
    await browserExpect(page.getByText("Connected", { exact: true })).toBeVisible();
  })()]);
});
afterEach(async () => { await browser?.close(); await agent.stop(); });

const rail = () => page.getByRole("complementary", { name: "Tasks" });

it("lists the owner's sub-sessions in their own group and opens one as a chat in the rail, beside the DM", async () => {
  expect(agent.subsessions!.spawn("dm:owner", { title: "Draft the release notes", brief: "Draft the 1.9 notes.", quote: ["start the 1.9 notes"] }).ok).toBe(true);
  // A group's task is the group's work: folded away below (see the next test), not counted here.
  expect(agent.subsessions!.spawn("telegram:-1", { title: "A group's task", brief: "x" }).ok).toBe(true);
  // The Tasks button counts the owner's running task.
  await browserExpect(page.getByRole("button", { name: /^Tasks/ })).toContainText("1");
  await page.getByRole("button", { name: /^Tasks/ }).click();
  const group = rail().getByTestId("subsessions");
  await browserExpect(group).toContainText("Sub-sessions");
  const row = group.locator('[data-subsession-row="s1"]');
  await browserExpect(row).toContainText("s1");
  await browserExpect(row).toContainText("Draft the release notes");
  await browserExpect(row).toContainText("Working");
  // The model its turns run on is not in the list: it is in the row's hover text (here the configured default),
  // under the title (whole there, when cut to two lines) and above what a click does.
  await browserExpect(row).not.toContainText("Sonnet 5");
  await browserExpect(row.getByRole("button")).toHaveAttribute("title", "Draft the release notes\n\nSonnet 5\n\nOpen s1 to talk to it");
  await browserExpect(rail()).not.toContainText("A group's task");

  await row.getByRole("button").click();
  const chat = rail().locator('[data-subsession="s1"]');
  await browserExpect(chat.getByRole("heading")).toContainText("Draft the release notes");
  await browserExpect(chat.getByRole("heading")).toContainText("Sonnet 5");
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
  await browserExpect(rail().getByTestId("subsessions")).toBeVisible();
});

it("lists the groups' sub-sessions folded under the owner's, named by group; a group's question is its chat's to answer, yet the owner can answer it from the rail", async () => {
  const service = agent.subsessions!;
  mockConfig.subsessions = { ...mockConfig.subsessions, maxRunning: 5 };
  const sessions = (agent as unknown as { sessions: { ensureEntry: (key: string) => unknown; setChatTitle: (key: string, title: string) => void } }).sessions;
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
  await browserExpect(rail().getByTestId("subsessions").locator('[data-subsession-row="s1"]')).toBeVisible();
  await browserExpect(rail().getByTestId("subsessions")).not.toContainText("Pick the next book");
  // The rest of the groups' work starts folded, below the owner's own.
  const groups = rail().getByTestId("subsessions-groups");
  const toggle = groups.getByTestId("subsessions-groups-toggle");
  await browserExpect(toggle).toHaveAttribute("aria-expanded", "false");
  await browserExpect(toggle).toContainText(/Sub-sessions in groups · 2/i);
  await browserExpect(groups.locator("[data-subsession-row]")).toHaveCount(0);
  expect((await settledBox(rail().getByTestId("subsessions"))).y).toBeLessThan((await settledBox(groups)).y);
  await toggle.click();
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

it("puts the owner conversation's tasks first, then sub-sessions; an ended one from an earlier day is folded away until asked for", async () => {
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
  // Top to bottom: the owner conversation's own tasks, the sub-sessions, then other conversations.
  const tops = async () => Promise.all([rail().getByRole("button", { name: /Review the release/ }), rail().getByTestId("subsessions"), rail().getByRole("button", { name: /Group work/ })]
    .map(async (part) => (await settledBox(part)).y));
  const [dm, subs, group] = await tops();
  expect(dm).toBeLessThan(subs);
  expect(subs).toBeLessThan(group);
  // Yesterday's: the one still going and the one that needs the owner stay; the cancelled and the finished one are folded away.
  const rows = () => rail().locator("[data-subsession-row]").evaluateAll((els) => els.map((el) => el.getAttribute("data-subsession-row")));
  await browserExpect.poll(rows).toEqual(["s3", "s4", "s5"]);
  const earlier = rail().getByTestId("subsessions-earlier");
  await browserExpect(earlier).toHaveText("2 earlier");
  await browserExpect(earlier).toHaveAttribute("aria-expanded", "false");
  await earlier.click();
  await browserExpect(earlier).toHaveAttribute("aria-expanded", "true");
  // They open under the row that offered them, newest first.
  await browserExpect.poll(rows).toEqual(["s3", "s4", "s5", "s2", "s1"]);
  expect((await earlier.boundingBox())!.y).toBeLessThan((await rail().locator('[data-subsession-row="s2"]').boundingBox())!.y);
  await earlier.click();
  await browserExpect.poll(rows).toEqual(["s3", "s4", "s5"]);
});

it("shows a task's own model, and a task waiting on a check-back with background work still running as working", async () => {
  expect(agent.subsessions!.spawn("dm:owner", { title: "Long build", brief: "b", model: "fable" }).ok).toBe(true);
  await page.getByRole("button", { name: /^Tasks/ }).click();
  const row = rail().locator('[data-subsession-row="s1"]');
  // Its own model, in the row's hover text (the list itself names no model).
  await browserExpect(row.getByRole("button")).toHaveAttribute("title", /\n\nFable 5\.2\n\n/);
  // As a turn that ends with a check-back scheduled and a background command still running leaves it.
  const moved = (agent.subsessions as unknown as { store: { transition: (id: string, e: string, o: object) => { ok: boolean } } })
    .store.transition("s1", "wait_external", { reason: "waiting for its scheduled check-back", expectFrom: ["active"] });
  expect(moved.ok).toBe(true);
  vi.spyOn(agent, "hasBackgroundWork").mockImplementation((key) => key === "task:s1");
  channel.publishSubsessionsChanged();
  await browserExpect(row).toContainText("Waiting on background work");
  await row.getByRole("button").click();
  await browserExpect(rail().getByTestId("subsession-state")).toContainText("Waiting on background work");
  await browserExpect(rail().locator('[data-subsession="s1"]').getByRole("heading")).toContainText("Fable 5.2");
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

it("leads with what the task is doing until something is said, then folds it into one line above the chat that opens again", async () => {
  expect(agent.subsessions!.spawn("dm:owner", { title: "Fix the flaky test", brief: "Find why signals.e2e flakes and fix it." }).ok).toBe(true);
  expect(agent.subsessions!.setPlan("task:s1", [{ step: "Run it in a loop", status: "in_progress" }, { step: "Fix the wait" }, { step: "Open a PR" }],
    [{ step: "Read the test", result: "it races the first paint" }]).ok).toBe(true);
  agent.subsessions!.postUpdate("task:s1", "Chose to wait on the response, not a timer");
  await page.getByRole("button", { name: /^Tasks/ }).click();
  await rail().locator('[data-subsession-row="s1"]').getByRole("button").click();
  const chat = rail().locator('[data-subsession="s1"]');

  // Nothing said yet: the plan and the updates have the view, under the brief, with no fold.
  const overview = chat.getByTestId("subsession-overview");
  await browserExpect(overview.getByTestId("subsession-doing")).toContainText("Run it in a loop");
  await browserExpect(overview.getByTestId("subsession-doing")).toContainText("Read the test");
  await browserExpect(overview.getByTestId("subsession-updates")).toContainText("Chose to wait on the response");
  await browserExpect(chat.getByTestId("subsession-progress")).toHaveCount(0);

  // The task says something: the chat leads, and what it is doing is one line, the step it is on and how far through.
  await agent.subsessions!.reply("task:s1", "It races the first paint. Fixing the wait next.");
  await browserExpect(chat.locator('[data-from="task"]').filter({ hasText: "It races the first paint." })).toBeVisible();
  const fold = chat.getByTestId("subsession-progress");
  await browserExpect(fold.getByTestId("subsession-progress-summary")).toHaveText("Run it in a loop");
  await browserExpect(fold).toContainText("1/4");
  await browserExpect(overview).toHaveCount(0);
  await browserExpect(chat.getByTestId("subsession-doing")).toHaveCount(0);
  const trigger = fold.getByRole("button");
  await browserExpect(trigger).toHaveAttribute("aria-expanded", "false");

  // Opened in place, it shows the whole checklist and the updates; closed again, the chat has the room back.
  await trigger.click();
  await browserExpect(trigger).toHaveAttribute("aria-expanded", "true");
  await browserExpect(fold.getByTestId("subsession-doing")).toContainText("Open a PR");
  await browserExpect(fold.getByTestId("subsession-updates")).toContainText("Chose to wait on the response");
  await trigger.click();
  await browserExpect(chat.getByTestId("subsession-doing")).toHaveCount(0);
  await browserExpect(chat.locator('[data-from="task"]').filter({ hasText: "It races the first paint." })).toBeVisible();
});

it("greys the steps not ticked once the task finishes, and after a reopen until it sets a new plan", async () => {
  const service = agent.subsessions!;
  expect(service.spawn("dm:owner", { title: "Fix the flaky test", brief: "Find why signals.e2e flakes and fix it." }).ok).toBe(true);
  service.setPlan("task:s1", [{ step: "Fix the wait", status: "in_progress" }, { step: "Open a PR" }], [{ step: "Read the test" }]);
  await service.reply("task:s1", "It races the first paint.");
  await page.getByRole("button", { name: /^Tasks/ }).click();
  const row = rail().locator('[data-subsession-row="s1"]');
  await browserExpect(row.locator("[data-progress]")).toHaveAttribute("data-progress", "1/3");
  await row.getByRole("button").click();
  const chat = rail().locator('[data-subsession="s1"]');
  const fold = chat.getByTestId("subsession-progress");
  const summary = fold.getByTestId("subsession-progress-summary");
  await browserExpect(summary).toHaveText("Fix the wait");
  await fold.getByRole("button").first().click();
  const looks = () => fold.locator("[data-look]").evaluateAll((els) => els.map((el) => `${el.getAttribute("data-look")}: ${el.textContent}`));

  const nothingUnderWay = async () => {
    await expect.poll(looks).toEqual(["left: Fix the wait", "left: Open a PR"]);
    await browserExpect(summary).not.toContainText("Fix the wait");
    await browserExpect(fold.getByRole("button").first()).not.toContainText("/3");
    await browserExpect(fold.locator(".shimmer")).toHaveCount(0);
  };
  service.finish("task:s1", "Fixed.");
  await nothingUnderWay();
  service.reopen("task:s1");
  await browserExpect(fold.getByTestId("subsession-updates")).toContainText("Reopened");
  await nothingUnderWay();

  service.setPlan("task:s1", [{ step: "Answer the review", status: "in_progress" }, { step: "Push" }]);
  await browserExpect(summary).toHaveText("Answer the review");
  // A step was done before the reopen: neither the fold nor the row counts it.
  await browserExpect(fold.getByRole("button").first()).toContainText("0/2");
  expect(await fold.locator("[data-look=left]").count()).toBe(0);
  await rail().getByRole("button", { name: "Back to tasks" }).click();
  await browserExpect(row.locator("[data-progress]")).toHaveAttribute("data-progress", "0/2");
});

it("keeps the rail's content centred, gap for gap, and both input bars' placeholders on the bar's middle: desktop and phone", async () => {
  expect(agent.subsessions!.spawn("dm:owner", { title: "Fix the flaky test", brief: "Find why signals.e2e flakes and fix it." }).ok).toBe(true);
  expect(agent.subsessions!.setPlan("task:s1", [{ step: "Run it in a loop", status: "in_progress" }, { step: "Fix the wait" }], [{ step: "Read the test" }]).ok).toBe(true);
  // Enough said that the chat scrolls: a scrollbar that takes room must not push the content off centre.
  for (let i = 0; i < 12; i++) await agent.subsessions!.reply("task:s1", `Line ${i}: it races the first paint, and the wait is on a timer, not the response.`);

  // A phone shows the rail as a dialog, not a complementary landmark.
  const panel = () => page.locator("#tasks-rail");
  /** How far `selector`'s box is from the rail's inner edges, left and right (the rail's border not counted). */
  const gaps = (selector: string) => page.evaluate((sel) => {
    const aside = document.getElementById("tasks-rail")!;
    const r = aside.getBoundingClientRect(); const inner = { left: r.left + aside.clientLeft, right: r.left + aside.clientLeft + aside.clientWidth };
    const box = document.querySelector(sel)!.getBoundingClientRect();
    return { left: box.left - inner.left, right: inner.right - box.right };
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
    let last = { left: 0, right: 0 };
    await browserExpect.poll(async () => { last = await gaps(selector); return Math.abs(last.left - last.right); }, { message: `${selector} centred`, timeout: 3000 }).toBeLessThanOrEqual(1);
    expect(last.left).toBeGreaterThan(8);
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
    const fold = chat.getByTestId("subsession-progress");
    await browserExpect(fold).toBeVisible();
    await chat.getByTestId("subsession-scroll").evaluate((el) => { el.scrollTop = 0; });
    await browserExpect.poll(() => chat.getByTestId("subsession-scroll").evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
    // A scrollbar that takes room (Linux, Windows) sits in the rail's padding, not in the content.
    const bar = await chat.getByTestId("subsession-scroll").evaluate((el: HTMLElement) => ({ width: el.offsetWidth - el.clientWidth, margin: getComputedStyle(el).marginRight }));
    if (bar.width > 0) expect(bar.margin).toBe(`-${bar.width}px`);
    for (const sel of ['[data-subsession="s1"] [aria-label="Brief"]', "[data-testid=subsession-progress]", '[data-subsession="s1"] [data-from="task"]', '[data-subsession="s1"] form'])
      await centred(sel);
    // Opened, the checklist is centred too.
    const trigger = fold.getByRole("button").first();
    await trigger.click();
    await browserExpect(fold.getByTestId("subsession-doing")).toBeVisible();
    await centred("[data-testid=subsession-progress] [data-testid=subsession-doing]");
    await trigger.click();
    await browserExpect(fold.getByTestId("subsession-doing")).toHaveCount(0);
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
  await browserExpect(rail().getByTestId("subsessions").locator("[data-subsession-row]")).toHaveCount(2);
  // The keyboard is on s2's row when it moves to the group above.
  await rail().locator('[data-subsession-row="s2"]').getByRole("button").focus();

  // s1's report asks the owner to merge: 2 running become 1 that asks. Another count, not that count going down:
  // the number is put there, not rolled (the badge never holds two numbers at once).
  expect(store.transition("s1", "finish", { expectFrom: ["active"] }).ok).toBe(true);
  store.update("s1", (r) => { r.ownerAction = "Merge PR #3 once you have looked at the screenshots"; r.reportSeq = 1; });
  channel.publishSubsessionsChanged();
  await browserExpect(badge).toHaveAttribute("data-badge", "asking");
  await browserExpect(badge).toHaveText("1");
  await page.waitForTimeout(400);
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
  // Each is listed once (its old row closes up and goes), and "Sub-sessions" has nobody left to show.
  await browserExpect(rail().locator('[data-subsession-row="s1"]')).toHaveCount(1);
  await browserExpect(rail().getByTestId("subsessions")).toHaveCount(0);
  // What it asks is the row's body, at the size of a title; its title is the small line above, on one line.
  const sizes = await asking.locator('[data-subsession-row="s2"]').evaluate((li) => {
    const body = li.querySelector<HTMLElement>("[data-row-detail]")!, small = li.querySelector<HTMLElement>("[data-row-title]")!;
    return { body: getComputedStyle(body).fontSize, small: getComputedStyle(small).fontSize, smallLines: Math.round(small.getBoundingClientRect().height / 16.5),
      above: small.getBoundingClientRect().bottom <= body.getBoundingClientRect().top + 1, bodyLines: Math.round(body.getBoundingClientRect().height / 19.5) };
  });
  expect(sizes).toEqual({ body: "13px", small: "11px", smallLines: 1, above: true, bodyLines: 3 });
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

  // Answered, a task goes back under "Sub-sessions", and the button counts one fewer.
  await rail().locator('[data-subsession-row="s1"]').getByRole("button").click();
  await rail().getByRole("button", { name: "Done", exact: true }).click();
  await browserExpect.poll(() => agent.subsessions!.get("s1")!.ownerAction).toBeUndefined();
  await rail().locator('[data-subsession="s1"]').getByRole("button", { name: "Back to tasks" }).click();
  await browserExpect(rail().getByTestId("subsessions-asking").locator("[data-subsession-row]")).toHaveCount(1);
  await browserExpect(rail().getByTestId("subsessions").locator('[data-subsession-row="s1"]')).toHaveCount(1);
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
  // What it asks is a paragraph of its own at the size of the text, the state line's small words above it, Done right under it.
  const asks = rail().getByTestId("subsession-ask");
  await browserExpect(asks).toHaveText("Merge PR #3");
  await browserExpect(rail().getByTestId("subsession-state")).toHaveText("Needs you");
  const doneButton = rail().getByRole("button", { name: "Done", exact: true });
  expect(await asks.evaluate((el) => getComputedStyle(el).fontSize)).toBe("13px");
  expect(await rail().getByTestId("subsession-state").evaluate((el) => getComputedStyle(el).fontSize)).toBe("11px");
  const [askBox, doneBox] = [await settledBox(asks), await settledBox(doneButton)];
  expect(Math.round(doneBox.y - (askBox.y + askBox.height))).toBe(8);
  expect(Math.round(doneBox.x - askBox.x)).toBe(0);
  await doneButton.click();
  await browserExpect.poll(() => agent.subsessions!.get("s1")!.ownerAction).toBeUndefined();
  await browserExpect(rail().getByRole("button", { name: "Done", exact: true })).toHaveCount(0);
  await browserExpect(rail().getByTestId("subsession-state")).not.toContainText("Needs you");
  await browserExpect(rail().getByTestId("subsession-ask")).toHaveCount(0);
  // Put back by the main conversation under the same report, while the task is still open in the rail: shown again.
  expect(agent.subsessions!.putBackAsk("dm:owner", "s1", "Merge PR #3 today").ok).toBe(true);
  await browserExpect(rail().getByTestId("subsession-ask")).toHaveText("Merge PR #3 today");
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

it("shows the pull requests a task opened: a chip opens the request only, and the opened task has them all in one row", async () => {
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
  const chip = row.getByRole("link", { name: "Pull request #2, open, CI running" });
  await browserExpect(chip).toBeVisible();
  await browserExpect(row.getByRole("link")).toHaveText(["#1", "#2", "#4"]);
  await browserExpect(row.getByTestId("pull-requests-more")).toContainText("+1");
  expect((await settledBox(chip)).height).toBe(20);

  const [opened] = await Promise.all([page.waitForEvent("popup"), chip.click()]);
  expect(opened.url()).toBe("https://github.com/acme/app/pull/2");
  await opened.close();
  await browserExpect(rail().locator('[data-subsession="s1"]')).toHaveCount(0);
  // By keyboard: the row, then each chip.
  await row.getByRole("button").focus();
  await page.keyboard.press("Tab");
  await browserExpect(row.getByRole("link").first()).toBeFocused();
  const [typed] = await Promise.all([page.waitForEvent("popup"), page.keyboard.press("Enter")]);
  expect(typed.url()).toBe("https://github.com/acme/app/pull/1");
  await typed.close();
  await browserExpect(rail().locator('[data-subsession="s1"]')).toHaveCount(0);

  await row.getByRole("button").click();
  const card = rail().locator('[data-subsession="s1"]').getByTestId("subsession-pull-requests");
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

it("a finished task opens at its report; a report that arrives while its view is open moves nothing, and writing to it follows the answer", async () => {
  expect(agent.subsessions!.spawn("dm:owner", { title: "Write it up", brief: "x" }).ok).toBe(true);
  const said = Array.from({ length: 30 }, (_, i) => ({ seq: i + 1, at: Date.now() - (40 - i) * 60_000, from: i % 2 ? "owner" : "task", kind: i % 2 ? "message" : "reply", text: `Line ${i + 1} of what was said, long enough to fill the rail.` }));
  const report = Array.from({ length: 12 }, (_, i) => `Paragraph ${i + 1} of the write-up, long enough that the whole report is taller than the rail.`).join("\n\n");
  let status = "active", revision = 1, more: object[] = [];
  const summary = () => ({ id: "s1", title: "Write it up", status, working: false, createdAt: 1, lastActivityAt: Date.now() - 60_000, activeMs: 0, revision, writable: true });
  await page.route(subsessionsRoute(""), (route) => route.fulfill({ json: { available: true, tasks: [summary()] } }));
  await page.route(subsessionsRoute("/s1"), (route) => route.fulfill({ json: { ...summary(), brief: "Write up what changed.", conversation: [...said, ...more], ...(status === "finished" || more.length ? { report } : {}) } }));
  await page.route(subsessionsRoute("/s1/messages"), (route) => { revision += 1; return route.fulfill({ json: { status: "delivered", task: summary() } }); });
  channel.publishSubsessionsChanged();
  await page.getByRole("button", { name: /^Tasks/ }).click();
  await rail().locator('[data-subsession-row="s1"]').getByRole("button").click();
  const scroll = rail().getByTestId("subsession-scroll");
  const seen = () => scroll.evaluate((el) => ({ top: Math.round(el.scrollTop), fromEnd: Math.round(el.scrollHeight - el.scrollTop - el.clientHeight),
    first: el.querySelector("ol > li > *")?.getAttribute("aria-label"), last: el.querySelector("ol > li:last-child > *")?.getAttribute("aria-label") ?? el.querySelector("ol > li:last-child > *")?.getAttribute("data-from") }));
  // Still open, nothing reported yet: the view is at the end of what was said.
  await browserExpect.poll(seen).toEqual({ top: expect.any(Number), fromEnd: 0, first: "Brief", last: "owner" });
  // The owner reads further up when it finishes: the report arrives at the end, and what they read has not moved.
  await scroll.evaluate((el) => { el.scrollTop = 600; });
  const line = scroll.getByText("Line 9 of what was said");
  const before = (await line.boundingBox())!.y;
  status = "finished"; revision = 2;
  channel.publishSubsessionsChanged();
  await browserExpect.poll(seen).toEqual({ top: 600, fromEnd: expect.any(Number), first: "Brief", last: "Report" });
  expect((await line.boundingBox())!.y).toBe(before);
  // Opened again from the list: the report leads, and the view is at its top.
  await rail().getByRole("button", { name: "Back to tasks" }).click();
  await rail().locator('[data-subsession-row="s1"]').getByRole("button").click();
  await browserExpect.poll(seen).toEqual({ top: 0, fromEnd: expect.any(Number), first: "Report", last: "owner" });
  // The owner asks one more thing: the view goes to the end and stays there, so the answer arrives in sight.
  await rail().getByRole("textbox").fill("One more thing");
  await rail().getByRole("textbox").press("Enter");
  more = [{ seq: 31, at: Date.now(), from: "owner", kind: "message", text: "One more thing" }];
  await browserExpect.poll(async () => (await seen()).fromEnd).toBe(0);
  await browserExpect(scroll.locator("[data-from=owner]").last()).toContainText("One more thing");
  more = [...more, { seq: 32, at: Date.now(), from: "task", kind: "reply", text: "On it: a second pass over the write-up, with the numbers checked again." }];
  status = "active"; revision += 1;
  channel.publishSubsessionsChanged();
  const answer = scroll.getByText("On it: a second pass");
  await browserExpect(answer).toBeInViewport();
  await browserExpect.poll(seen).toEqual({ top: expect.any(Number), fromEnd: 0, first: "Report", last: "task" });
});

it("a row says how long ago the task was active, whole at the end of its small line, and the title has the row's whole width, in the narrowest rail too", async () => {
  const title = "Audit every place a live transcript could be clobbered by a second writer during a restart, and again after it";
  expect(agent.subsessions!.spawn("dm:owner", { title, brief: "x" }).ok).toBe(true);
  const task = { id: "s1", title, status: "waiting", waitingOn: "external", step: "Check back when the nightly run ends and read every failure it left behind", working: false, createdAt: 1, lastActivityAt: Date.now() - 26 * 3_600_000, activeMs: 0, revision: 1, writable: true };
  await page.route(subsessionsRoute(""), (route) => route.fulfill({ json: { available: true, tasks: [task] } }));
  watchBus.publish({ type: "subsessions" } as never);
  await page.getByRole("button", { name: /^Tasks/ }).click();
  const row = rail().locator('[data-subsession-row="s1"]');
  await browserExpect(row.locator("[data-row-last-active]")).toHaveText("1d");
  for (const width of ["", "280px"]) {
    await page.locator("#tasks-rail").evaluate((el, w) => { if (w) (el as HTMLElement).style.width = w; }, width);
    const seen = await row.getByRole("button").evaluate((button) => {
      const time = button.querySelector<HTMLElement>("[data-row-last-active]")!, name = button.querySelector<HTMLElement>("[data-row-title]")!, meta = button.querySelector<HTMLElement>("[data-row-meta]")!;
      const t = time.getBoundingClientRect(), n = name.getBoundingClientRect(), m = meta.getBoundingClientRect(), b = button.getBoundingClientRect();
      return { apart: Math.round(t.left - m.right), end: b.right - t.right, titleEnd: b.right - n.right, offLine: Math.abs((t.top + t.bottom) / 2 - (m.top + m.bottom) / 2), whole: time.scrollWidth <= Math.ceil(t.width) && t.height < 21,
        // The small line is one line, cut (its step is longer than the rail); the title above it has two.
        titleLines: Math.round(n.height / 19.5), metaLines: Math.round(m.height / 16.5), metaCut: meta.scrollWidth > meta.clientWidth, under: m.top >= n.bottom };
    });
    expect(seen).toEqual({ apart: 8, end: 10, titleEnd: 10, offLine: expect.any(Number), whole: true, titleLines: 2, metaLines: 1, metaCut: true, under: true });
    expect(seen.offLine).toBeLessThanOrEqual(1);
  }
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
