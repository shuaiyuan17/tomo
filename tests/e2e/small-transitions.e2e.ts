/**
 * The small state changes, frame by frame in a real browser: a disclosure
 * (the Todos page's done log) opens and closes through
 * intermediate heights and, toggled mid-way, turns back from where it is; an
 * icon swap cross-fades in place; the top bar's Tasks count rolls; the reply
 * strip leaves with the composer's height following; a deleted cron job
 * collapses out of its list. With reduced motion, each is instant.
 *
 * Every page here runs on a held clock (tests/helpers/held-clock.ts), its CSS
 * animations too, moved a frame at a time: the frames seen are the same
 * however slow the machine.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { chromium, expect as browserExpect, type Browser, type BrowserContextOptions, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, SessionStore, installAgentTestHooks, mockConfig } from "../helpers/agent-harness.js";
import { webPort } from "../helpers/e2e-web.js";
import { WebChannel } from "../../src/channels/web.js";
import { WebSupervisor } from "../../src/web/supervisor.js";
import { watchBus } from "../../src/watch/bus.js";
import { CronStore } from "../../src/cron/store.js";
import { TodoStore } from "../../src/todos/store.js";
import { DEFAULT_TODOS } from "../../src/todos/limits.js";
import { framesUntil, holdClock, installHeldClock, trackChunks, FRAME, frame } from "../helpers/held-clock.js";

installAgentTestHooks();
let agent: Agent;
let channel: WebChannel;
let browser: Browser;
let url: string;
let token: string;
const LONG = "Plan a trip end to end: flights, a place to stay, a day-by-day outline, and what to book first. Checks the calendar for clashes, keeps a packing list in memory, sets reminders for check-in and departure, and writes the plan to the Shelf so it can be read on the way.";
beforeAll(async () => { browser = await chromium.launch(); });
afterAll(async () => { await browser?.close(); });
beforeEach(async () => {
  watchBus.reset();
  mockConfig.identities = [{ name: "owner", channels: { telegram: "test-owner" }, replyPolicy: "last-active" }];
  const store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
  const t = Date.now() - 60_000;
  store.append("dm:owner", { role: "user", channel: "telegram", timestamp: t, content: "Where are we with the trip?" });
  store.append("dm:owner", { role: "assistant", channel: "telegram", timestamp: t + 1_000, content: "Flights are booked; the hotel is next." });
  const cron = new CronStore(mockConfig.dbPath);
  cron.add({ name: "Morning brief", schedule: { kind: "cron", expr: "30 8 * * *" }, message: "Send the morning brief", sessionKey: "dm:owner" });
  cron.add({ name: "Evening wrap", schedule: { kind: "cron", expr: "0 21 * * *" }, message: "Wrap up the day", sessionKey: "dm:owner" });
  const todos = new TodoStore(resolve(mockConfig.tomoHome, "data", "todos"), DEFAULT_TODOS);
  for (const title of ["Order seeds", "Book the plumber", "Renew the pass", "File the receipts"]) {
    const item = todos.add({ title, next: "Do it", waiting_on: "me", session: "dm:owner", source: "self" });
    todos.resolve(item.id, { action: "done", by: "self", evidence: "Done and checked." });
  }
  agent = new Agent();
  channel = new WebChannel(mockConfig.owner, undefined, {});
  const supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0, cronDbPath: mockConfig.dbPath,
    skills: async () => ({ truncated: false, skills: [{ name: "trip-planner", description: LONG, plugin: null }] }) });
  channel.attach(supervisor); agent.addChannel(channel); agent.addChannel(new MockChannel("telegram"));
  await channel.start();
  url = `http://127.0.0.1:${(await webPort(supervisor))}`;
  token = readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim();
});
afterEach(async () => { await Promise.all(browser?.contexts().map((context) => context.close()) ?? []); await agent.stop(); });

/** The page, up, on a held clock. */
async function open(hash = "", options: BrowserContextOptions = {}): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, ...options });
  trackChunks(page);
  await installHeldClock(page, { css: true });
  await page.goto(`${url}/?t=${token}${hash ? `#${hash}` : ""}`);
  await browserExpect(page.getByText("Connected", { exact: true })).toBeVisible();
  await holdClock(page);
  return page;
}

const height = (selector: string) => `() => { const el = document.querySelector(${JSON.stringify(selector)}); return el ? Math.round(el.getBoundingClientRect().height * 10) / 10 : null; }`;
const strictlyBetween = (values: Array<number | null>, low: number, high: number) => values.filter((v): v is number => v !== null && v > low + 1 && v < high - 1);
/** The largest change from one frame to the next. */
const biggestStep = (values: Array<number | null>) => Math.max(...values.slice(1).map((v, i) => Math.abs((v ?? 0) - (values[i] ?? 0))));
/** It has moved, and has been where it is now for the last three frames. */
const stillAfterMoving = <T>(seen: readonly T[]) => seen.some((v) => v !== seen[0]) && seen.length > 3 && seen.slice(-3).every((v) => v === seen.at(-1));

const doneLog = "#study section:has(> [data-slot=collapsible-trigger])";

it("the done log's fold: it opens and closes through the heights between, and toggled mid-way turns back from where it is", async () => {
  const page = await open("study/todos");
  const fold = page.locator(`${doneLog} > [data-slot=collapsible-trigger]`);
  await browserExpect(fold).toBeVisible();
  const closed = (await page.locator(doneLog).boundingBox())!.height;

  const opening = await framesUntil<number | null>(page, height(doneLog), () => fold.click(), stillAfterMoving);
  const full = opening.at(-1)!;
  expect(full, opening.join(",")).toBeGreaterThan(closed + 20);
  expect(strictlyBetween(opening, closed, full).length, opening.join(",")).toBeGreaterThanOrEqual(3);
  await browserExpect(fold).toHaveAttribute("aria-expanded", "true");

  const closing = await framesUntil<number | null>(page, height(doneLog), () => fold.click(), stillAfterMoving);
  expect(strictlyBetween(closing, closed, full).length, closing.join(",")).toBeGreaterThanOrEqual(2);
  expect(closing.at(-1)).toBeCloseTo(closed, 0);

  // Opened and closed again 70 ms in (on the page's clock): it rises part way, then comes back down from there, never jumping.
  const turned = await framesUntil<number | null>(page, height(doneLog), () => page.evaluate((selector) => {
    const button = document.querySelector<HTMLButtonElement>(`${selector} > [data-slot=collapsible-trigger]`)!;
    button.click(); setTimeout(() => button.click(), 70);
  }, doneLog), stillAfterMoving);
  const values = turned.filter((v): v is number => v !== null);
  const peak = Math.max(...values), top = values.indexOf(peak);
  expect(peak, turned.join(",")).toBeGreaterThan(closed + 2);
  expect(peak, turned.join(",")).toBeLessThan(full - 2);
  for (let i = 1; i < values.length; i++) {
    if (i <= top) expect(values[i]!, turned.join(",")).toBeGreaterThanOrEqual(values[i - 1]! - 0.5);
    else expect(values[i]!, turned.join(",")).toBeLessThanOrEqual(values[i - 1]! + 0.5);
  }
  expect(biggestStep(values), turned.join(",")).toBeLessThan((full - closed) * 0.6);
  expect(values.at(-1)).toBeCloseTo(closed, 0);
});

it("a disclosure (a cron job's form, under its row) toggled mid-way turns back from where it is, not from the start", async () => {
  const page = await open("study/cron");
  const row = page.locator("li[id^=cron-job-]").first();
  await browserExpect(row).toBeVisible();
  const before = (await row.boundingBox())!.height;
  const rowHeight = height("li[id^=cron-job-]");
  // Its full height, open, once it has stopped growing: Edit is in the row's menu, and the form's own Cancel closes it.
  const more = row.locator("button[data-cron-more]");
  const edit = page.getByRole("menuitem", { name: "Edit" });
  await more.click();
  const opened = await framesUntil<number | null>(page, rowHeight, () => edit.click(), stillAfterMoving);
  const full = opened.at(-1)!;
  expect(full, opened.join(",")).toBeGreaterThan(before + 10);
  const shut = await framesUntil<number | null>(page, rowHeight, () => row.getByTestId("cron-editor").getByRole("button", { name: "Cancel" }).click(), stillAfterMoving);
  expect(shut.at(-1)).toBeCloseTo(before, 0);
  await more.click();
  await browserExpect(edit).toBeVisible();
  const turned = await framesUntil<number | null>(page, rowHeight, () => page.evaluate(() => {
    document.querySelector<HTMLElement>("[role=menuitem][data-cron-edit]")!.click();
    setTimeout(() => [...document.querySelectorAll<HTMLButtonElement>("li[id^=cron-job-] [data-testid=cron-editor] button")].find((b) => b.textContent === "Cancel")!.click(), 80);
  }), stillAfterMoving);
  const values = turned.filter((v): v is number => v !== null);
  const peak = Math.max(...values), top = values.indexOf(peak);
  expect(peak, turned.join(",")).toBeGreaterThan(before + 2);
  // It turned back part way: closing did not first snap it open to its full height.
  expect(peak, turned.join(",")).toBeLessThan(full - 2);
  expect(biggestStep(values), turned.join(",")).toBeLessThan((full - before) * 0.6);
  // Down from the peak frame by frame: no restart from nothing, no snap back up.
  for (let i = top + 1; i < values.length; i++) expect(values[i]!, turned.join(",")).toBeLessThanOrEqual(values[i - 1]! + 0.5);
  expect(values.slice(top).some((v) => v > before + 1 && v < peak - 1), turned.join(",")).toBe(true);
  expect(values.at(-1)).toBeCloseTo(before, 0);
});

interface SwapFrame { n: number; opacities: number[]; scales: number[]; w: number; h: number }
const swapFrame = `() => {
  const button = document.querySelector("li[id^=cron-job-] button[aria-label$='Morning brief']:not([aria-label^=Delete]):not([aria-label^=Edit])");
  const items = button ? [...button.querySelectorAll("[data-slot=icon-swap-item]")] : [];
  const r = button?.getBoundingClientRect();
  return { n: items.length, opacities: items.map((el) => Number(getComputedStyle(el).opacity)),
    scales: items.map((el) => { const t = getComputedStyle(el).transform; return t === "none" ? 1 : new DOMMatrix(t).a; }), w: r?.width ?? 0, h: r?.height ?? 0 };
}`;

it("an icon swap cross-fades in place: pause → play, both icons there at once, partly faded, and the button keeps its size", async () => {
  const page = await open("study/cron");
  const pause = page.getByRole("button", { name: "Pause Morning brief" });
  await pause.click();
  const dialog = page.getByRole("alertdialog");
  await browserExpect(dialog).toBeVisible();
  const box = (await pause.boundingBox())!;
  // The swap waits for the server to say the job is paused; then both icons are there until the old one has gone.
  const frames = await framesUntil<SwapFrame>(page, swapFrame,
    () => page.evaluate(() => { [...document.querySelectorAll<HTMLButtonElement>("[role=alertdialog] button")].at(-1)!.click(); }),
    (seen) => seen.some((f) => f.n === 2) && seen.at(-1)!.n === 1);
  const fmt = frames.map((f) => `${f.n}:${f.opacities.map((o) => o.toFixed(2)).join("/")}`).join(" ");
  const crossing = frames.filter((f) => f.n === 2 && f.opacities.every((o) => o > 0.05 && o < 0.95));
  expect(crossing.length, fmt).toBeGreaterThanOrEqual(1);
  expect(frames.some((f) => f.scales.some((s) => s > 0.81 && s < 0.99)), fmt).toBe(true);
  for (const f of frames.filter((f) => f.w > 0)) { expect(f.w).toBeCloseTo(box.width, 0); expect(f.h).toBeCloseTo(box.height, 0); }
  await browserExpect(page.getByRole("button", { name: "Resume Morning brief" })).toBeVisible();
  expect(await page.locator("li[id^=cron-job-] [data-slot=icon-swap-item]").count()).toBe(2);
});

const task = (id: string) => ({ id, title: `Task ${id}`, status: "active", working: true, createdAt: 1, lastActivityAt: Date.now() - 10_000, activeMs: 0, revision: 1, writable: true });

it("the top bar's Tasks count: the badge pops in, and a new count rolls (old figure up and out, new one in from below) while the label says the number", async () => {
  let tasks: ReturnType<typeof task>[] = [];
  const page = await open();
  const route = /\/api\/v1\/subsessions(\?|$)/;
  await page.route(route, (request) => request.fulfill({ json: { available: true, tasks } }));
  // The list is read in real time, not on the page's clock: the frames start once it has come.
  const work = async (...now: typeof tasks) => { tasks = now; const read = page.waitForResponse(route); channel.publishSubsessionsChanged(); await read; };
  // Past the page's first moment (1.2 s on its clock), when what arrives is the page loading (it just shows).
  await frame(page, Math.ceil(1_300 / FRAME));
  const tasksButton = page.getByRole("button", { name: /^Tasks/ });
  const badgeScale = await framesUntil<number | null>(page, `() => { const el = document.querySelector("[data-testid=tasks-badge]"); return el ? new DOMMatrix(getComputedStyle(el).transform === "none" ? undefined : getComputedStyle(el).transform).a : null; }`,
    () => work(task("s1")),
    (seen) => seen.at(-1) === 1 && seen.some((v) => v !== null && v < 0.99));
  expect(strictlyBetween(badgeScale.map((v) => v === null ? null : v * 100), 50, 100).length, badgeScale.join(",")).toBeGreaterThanOrEqual(2);
  await browserExpect(tasksButton).toHaveAccessibleName("Tasks, 1 running");

  const frames = await framesUntil<Array<{ text: string; y: number; opacity: number }>>(page, `() => [...document.querySelectorAll("[data-slot=rolling-count] > span")].map((el) => {
      const t = getComputedStyle(el).transform;
      return { text: el.textContent ?? "", y: t === "none" ? 0 : new DOMMatrix(t).f, opacity: Number(getComputedStyle(el).opacity) };
    })`,
    () => work(task("s1"), task("s2")),
    (seen) => seen.some((f) => f.length === 2) && seen.at(-1)!.length === 1);
  const fmt = frames.map((f) => f.map((d) => `${d.text}@${d.y.toFixed(1)}/${d.opacity.toFixed(2)}`).join("+")).join(" ");
  const both = frames.filter((f) => f.length === 2);
  expect(both.length, fmt).toBeGreaterThanOrEqual(2);
  // The old figure goes up (negative y), the new one comes from below (positive y), a few px.
  expect(both.some((f) => f.find((d) => d.text === "1")!.y < -0.5 && f.find((d) => d.text === "2")!.y > 0.5), fmt).toBe(true);
  expect(Math.max(...both.flat().map((d) => Math.abs(d.y))), fmt).toBeLessThanOrEqual(6.5);
  await browserExpect(tasksButton).toHaveAccessibleName("Tasks, 2 running");
  expect(await page.locator("[data-slot=rolling-count]").getAttribute("aria-hidden")).toBe("true");
});

const composer = "div[data-intro=shell]:has(> form.composer)";

it("the reply strip leaves the way it came: its height closes and the composer's follows (no jump)", async () => {
  const page = await open();
  const message = page.locator("#conversation article").filter({ hasText: "Flights are booked" });
  await message.hover();
  const opened = await framesUntil<number | null>(page, height("[data-testid=reply-strip]"), () => message.getByRole("button", { name: "Reply" }).click(), stillAfterMoving);
  const full = opened.at(-1)!;
  expect(full, opened.join(",")).toBeGreaterThan(0);
  const composerBefore = (await page.locator(composer).boundingBox())!.height;
  const frames = await framesUntil<{ strip: number | null; composer: number }>(page, `() => {
      const s = document.querySelector("[data-testid=reply-strip]");
      return { strip: s ? Math.round(s.getBoundingClientRect().height * 10) / 10 : null, composer: Math.round(document.querySelector(${JSON.stringify(composer)}).getBoundingClientRect().height * 10) / 10 };
    }`,
    () => page.evaluate(() => { document.querySelector<HTMLButtonElement>("[data-testid=reply-strip] button[aria-label='Cancel reply']")!.click(); }),
    (seen) => seen.at(-1)!.strip === null && stillAfterMoving(seen.map((f) => f.composer)));
  const fmt = frames.map((f) => `${f.strip ?? "-"}/${f.composer}`).join(" ");
  expect(strictlyBetween(frames.map((f) => f.strip), 0, full).length, fmt).toBeGreaterThanOrEqual(2);
  const heights = frames.map((f) => f.composer);
  expect(strictlyBetween(heights, composerBefore - full, composerBefore).length, fmt).toBeGreaterThanOrEqual(2);
  expect(biggestStep(heights), fmt).toBeLessThan(full * 0.7);
  expect(heights.at(-1)).toBeCloseTo(composerBefore - full, 0);
  await browserExpect(page.getByTestId("reply-strip")).toHaveCount(0);
});

it("a deleted cron job fades and collapses, and the one under it moves up through the heights between", async () => {
  const page = await open("study/cron");
  const rows = page.locator("li[id^=cron-job-]");
  await browserExpect(rows).toHaveCount(2);
  const name = (await rows.first().locator("h2, h3").first().textContent())!.trim();
  await page.getByRole("button", { name: `More for ${name}` }).click();
  await page.getByRole("menuitem", { name: "Delete" }).click();
  await browserExpect(page.getByRole("alertdialog")).toBeVisible();
  const other = name === "Morning brief" ? "Evening wrap" : "Morning brief";
  const top = await page.locator(`li[id^=cron-job-]:has-text("${other}")`).boundingBox();
  const leaving = await page.locator(`li[id^=cron-job-]:has-text("${name}")`).boundingBox();
  // The collapse waits for the server to say the job is gone.
  const tops = await framesUntil<number | null>(page, `() => { const el = [...document.querySelectorAll("li[id^=cron-job-]")].find((li) => li.textContent.includes(${JSON.stringify(other)})); return el ? Math.round(el.getBoundingClientRect().top * 10) / 10 : null; }`,
    () => page.getByRole("alertdialog").getByRole("button", { name: "Delete job" }).click(), stillAfterMoving);
  expect(strictlyBetween(tops, leaving!.y, top!.y).length, tops.join(",")).toBeGreaterThanOrEqual(2);
  expect(tops.at(-1)).toBeCloseTo(leaving!.y, 0);
  await browserExpect(rows).toHaveCount(1);
});

it("with reduced motion each is instant: the done log opens at once, the reply strip and a deleted job go at once", async () => {
  const reduced = { reducedMotion: "reduce" } as const;
  let page = await open("study/todos", reduced);
  const fold = page.locator(`${doneLog} > [data-slot=collapsible-trigger]`);
  await browserExpect(fold).toBeVisible();
  const closed = (await page.locator(doneLog).boundingBox())!.height;
  const opening = await framesUntil<number | null>(page, height(doneLog), () => fold.click(), stillAfterMoving);
  const full = opening.at(-1)!;
  expect(full).toBeGreaterThan(closed + 20);
  expect(strictlyBetween(opening, closed, full), opening.join(",")).toEqual([]);
  await page.close();

  page = await open("study/cron", reduced);
  const rows = page.locator("li[id^=cron-job-]");
  await browserExpect(rows).toHaveCount(2);
  await page.getByRole("button", { name: "More for Morning brief" }).click();
  await page.getByRole("menuitem", { name: "Delete" }).click();
  // Until the server has said the job is gone and the list has one row, however long that takes.
  const count = await framesUntil<number>(page, `() => document.querySelectorAll("li[id^=cron-job-]").length`,
    () => page.getByRole("alertdialog").getByRole("button", { name: "Delete job" }).click(), (seen) => seen.at(-1) === 1);
  // From two rows to one in a single step: no frame of a row on its way out.
  const steps = count.filter((v, i) => i > 0 && v !== count[i - 1]);
  expect(steps, count.join(",")).toEqual([1]);
  await page.close();

  page = await open("", reduced);
  const message = page.locator("#conversation article").filter({ hasText: "Flights are booked" });
  await message.hover();
  await message.getByRole("button", { name: "Reply" }).click();
  const strip = page.getByTestId("reply-strip");
  await browserExpect(strip).toBeVisible();
  const leaving = await framesUntil<number | null>(page, height("[data-testid=reply-strip]"), () => page.getByRole("button", { name: "Cancel reply" }).click(), (seen) => seen.at(-1) === null);
  const shown = leaving.filter((v): v is number => v !== null);
  expect(new Set(shown).size, leaving.join(",")).toBe(1);
});
