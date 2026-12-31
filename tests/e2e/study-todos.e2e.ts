import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chromium, expect as browserExpect, type Browser, type BrowserContextOptions, type Locator, type Page } from "@playwright/test";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, installAgentTestHooks, mockConfig, mockSdk } from "../helpers/agent-harness.js";
import { animationsDone } from "../helpers/e2e-box.js";
import { webPort } from "../helpers/e2e-web.js";
import { WebChannel } from "../../src/channels/web.js";
import { WebSupervisor } from "../../src/web/supervisor.js";
import { watchBus } from "../../src/watch/bus.js";
import { TodoStore } from "../../src/todos/store.js";
import { DEFAULT_TODOS } from "../../src/todos/limits.js";

installAgentTestHooks();
let agent: Agent;
let browser: Browser;
beforeEach(() => {
  watchBus.reset();
  mockConfig.identities = [{ name: "owner", channels: { telegram: "test-owner" }, replyPolicy: "last-active" }];
});
afterEach(async () => { await browser?.close(); await agent?.stop(); });

it("the Study's Todos page shows the todo store: sections by who moves next, due first, the cap, links, and the done log", async () => {
  const dir = resolve(mockConfig.tomoHome, "data", "todos");
  const store = new TodoStore(dir, DEFAULT_TODOS);
  const day = 86_400_000; const now = Date.now();
  const add = (daysAgo: number, input: Record<string, unknown>) => store.add({ session: "dm:owner", source: "self", ...input } as Parameters<TodoStore["add"]>[0], now - daysAgo * day);
  const seeds = add(20, { title: "Order seeds", next: "Place the order", waiting_on: "me", review_in: "3d" });
  store.resolve(seeds.id, { action: "done", by: "self", evidence: "https://example.com/orders/1042" }, now - 9 * day);
  add(1, { title: "Build the trellis", next: "Pick a wall", waiting_on: "owner", review_in: "7d", ref: "memory/topics/garden.md" });
  add(9, { title: "Review the release PR", next: "Read the diff", waiting_on: "owner", review_in: "7d", ref: "https://github.com/example/garden/pull/41" });
  const tap = add(12, { title: "Call the plumber", next: "Phone before noon", waiting_on: "me", review_in: "2d" });
  for (const daysAgo of [10, 7, 4]) store.resolve(tap.id, { action: "snooze", by: "self", until: "3d", reason: "Line was busy." }, now - daysAgo * day);
  add(2, { title: "Upstream fix", next: "Watch the issue", waiting_on: "external", review_in: "14d" });
  const files = () => readdirSync(dir).sort().map((name) => [name, readFileSync(resolve(dir, name), "utf8")]);
  const before = files();

  agent = new Agent();
  const channel = new WebChannel(mockConfig.owner, undefined, { stop: (key) => agent.stopTurn(key) });
  const supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0, todoLimits: { maxOpen: 5, maxSnoozes: 3 } });
  channel.attach(supervisor); agent.addChannel(channel); agent.addChannel(new MockChannel("telegram"));
  await channel.start();
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
  await page.goto(`http://127.0.0.1:${(await webPort(supervisor))}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}#study/todos`);
  const study = page.locator("#study");
  await browserExpect(study.getByRole("heading", { level: 1, name: "Todos" })).toBeVisible();

  // The cap: 4 open of the configured 5 is close to it.
  await browserExpect(study.getByTestId("todo-open")).toHaveText("4 of 5 open");
  await browserExpect(study.getByText("1 left before", { exact: false })).toBeVisible();
  // The page opens with what waits on the owner and what is due, in one line of words; what is due is in the warning colour.
  await browserExpect(study.getByTestId("todo-waiting")).toHaveText("2 waiting on you");
  await browserExpect(study.getByTestId("todo-due")).toHaveText("2 due for review");
  await browserExpect(study.getByTestId("todo-due")).toHaveClass(/text-warn/);

  // Sections in order, and inside one the due item above the one added later.
  await browserExpect(study.getByRole("heading", { level: 2 })).toHaveText(["Waiting on you", /^Waiting on /, "Waiting on others"]);
  const yours = study.getByRole("region", { name: "Waiting on you" }).getByRole("listitem");
  await browserExpect(yours).toHaveCount(2);
  await browserExpect(yours.nth(0)).toContainText("Review the release PR");
  await browserExpect(yours.nth(0)).toContainText("Due 2 days ago");
  await browserExpect(yours.nth(0)).toHaveAttribute("data-due", "true");
  await browserExpect(yours.nth(1)).toContainText("Build the trellis");
  await browserExpect(yours.nth(1)).not.toHaveAttribute("data-due", "true");

  // A PR ref is a link that opens elsewhere; a file path is not a link.
  const link = yours.nth(0).getByRole("link", { name: "example/garden#41" });
  await browserExpect(link).toHaveAttribute("href", "https://github.com/example/garden/pull/41");
  await browserExpect(link).toHaveAttribute("rel", "noopener noreferrer");
  await browserExpect(yours.nth(1).getByRole("link")).toHaveCount(0);
  await browserExpect(yours.nth(1)).toContainText("memory/topics/garden.md");

  // Snoozes against the limit, and the next step.
  const plumber = study.locator('[data-todo="t-4"]');
  await browserExpect(plumber).toContainText("Snoozed 3 of 3, none left: Line was busy.");
  await browserExpect(plumber).toContainText("Phone before noon");

  // The done log is folded until asked for.
  const recent = study.getByRole("region", { name: "Recently closed" });
  await browserExpect(recent.getByText("Order seeds")).toBeHidden();
  await recent.getByRole("button", { name: /Recently closed/ }).click();
  await browserExpect(recent.getByText("Order seeds")).toBeVisible();
  await browserExpect(recent.getByRole("link", { name: "example.com/orders/1042" })).toHaveAttribute("href", "https://example.com/orders/1042");

  // Looking at it leaves the store as it was.
  await page.setViewportSize({ width: 390, height: 844 });
  await browserExpect(study.getByTestId("todo-open")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(files()).toEqual(before);
});

/** The Study open on three todos of the owner's, in a browser with these options. */
async function openTodos(options: BrowserContextOptions): Promise<{ page: Page; store: TodoStore; row: (id: string) => Locator }> {
  const store = new TodoStore(resolve(mockConfig.tomoHome, "data", "todos"), DEFAULT_TODOS);
  for (const [title, next] of [["Review the release PR", "Read the diff"], ["Build the trellis", "Pick a wall"], ["Order seeds", "Place the order"]] as const) {
    store.add({ title, next, waiting_on: "owner", session: "dm:owner", source: "self" });
  }
  agent = new Agent();
  const channel = new WebChannel(mockConfig.owner, undefined, { stop: (key) => agent.stopTurn(key), todoStore: () => store });
  const supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0 });
  channel.attach(supervisor); agent.addChannel(channel); agent.addChannel(new MockChannel("telegram"));
  await channel.start();
  browser = await chromium.launch();
  const page = await (await browser.newContext(options)).newPage();
  await page.goto(`http://127.0.0.1:${(await webPort(supervisor))}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}#study/todos`);
  await browserExpect(page.locator('[data-connection="live"]')).toBeAttached();
  await browserExpect(page.getByRole("region", { name: "Waiting on you" }).getByRole("listitem")).toHaveCount(3);
  return { page, store, row: (id) => page.locator(`#study [data-todo="${id}"]`) };
}

it("a todo is marked done or deleted from its row, each with an Undo that puts it back; one Tomo touched meanwhile is left alone", async () => {
  const { page, store, row } = await openTodos({ viewport: { width: 1280, height: 1000 } });
  const before = store.list();
  const toast = page.locator("[data-toast]");
  await page.getByRole("button", { name: "Mark Review the release PR as done" }).click();
  await browserExpect(row("t-1")).toHaveCount(0);
  await browserExpect(toast).toContainText("Done: “Review the release PR”");
  await browserExpect(page.getByTestId("todo-open")).toHaveText(/^2 of /);
  await browserExpect(row("t-2").locator("[data-todo-more]")).toBeFocused();
  await toast.getByRole("button", { name: "Undo" }).click();
  await browserExpect(row("t-1")).toBeVisible();
  expect(store.list()).toEqual(before);

  // The menu from the keyboard; its Delete, undone by ⌘Z.
  await row("t-3").locator("[data-todo-more]").focus();
  await page.keyboard.press("Enter");
  const menu = page.getByRole("menu");
  await browserExpect(menu.getByRole("menuitem")).toHaveText(["Chat about this", "Mark as done", "Delete"]);
  await menu.getByRole("menuitem", { name: "Delete" }).focus();
  await page.keyboard.press("Enter");
  await browserExpect(toast).toContainText("Deleted “Order seeds”");
  await browserExpect(row("t-3")).toHaveCount(0);
  // The last row left: focus goes to the one before it, not to the page's start.
  await browserExpect(row("t-2").locator("[data-todo-more]")).toBeFocused();
  await page.keyboard.press("Control+z");
  await browserExpect(row("t-3")).toBeVisible();
  expect(store.list()).toEqual(before);

  // A right click opens the same menu.
  store.resolve("t-2", { action: "snooze", by: "self", until: "5d", reason: "The wood is late." });
  await row("t-2").click({ button: "right" });
  await menu.getByRole("menuitem", { name: "Delete" }).click();
  await browserExpect(toast).toContainText("changed meanwhile");
  await browserExpect(row("t-2")).toContainText("The wood is late.");
  expect(store.list()).toHaveLength(3);
});

it("on a touch screen the row's buttons are there to tap, and a long press opens its menu", async () => {
  const { page, store, row } = await openTodos({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const done = page.getByRole("button", { name: "Mark Review the release PR as done" });
  await browserExpect(done).toBeVisible();
  // A fractional translation during entrance can leave a 36px target measuring 35.99998px.
  await animationsDone(page);
  const box = (await done.boundingBox())!;
  expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(36);
  await done.tap();
  await browserExpect(page.locator("[data-toast]")).toContainText("Done");
  await browserExpect(row("t-1")).toHaveCount(0);
  expect(store.list().map((item) => item.id)).toEqual(["t-2", "t-3"]);
  const title = row("t-2").getByText("Build the trellis");
  await title.dispatchEvent("pointerdown", { pointerType: "touch", isPrimary: true, clientX: 100, clientY: 100 });
  await browserExpect(page.getByRole("menu").getByRole("menuitem", { name: "Chat about this" })).toBeVisible();
  await title.dispatchEvent("pointerup", { pointerType: "touch" });
});

it("Chat about this goes to the owner's conversation, the todo held over its composer until it is sent, and Tomo is told which one", async () => {
  const seen: string[] = [];
  mockSdk.responseFn = (text) => { seen.push(text); return "The south one."; };
  const { page, row } = await openTodos({ viewport: { width: 1280, height: 1000 } });
  await row("t-2").locator("[data-todo-more]").click();
  await page.getByRole("menuitem", { name: "Chat about this" }).click();
  await browserExpect(page.locator("#study")).toHaveCount(0);
  const strip = page.getByRole("group", { name: "Chatting about a todo" });
  await browserExpect(strip).toContainText("Build the trellis");
  const input = page.getByRole("textbox", { name: "Message Tomo" });
  await browserExpect(input).toBeFocused();
  expect(seen).toEqual([]);
  await input.fill("Which wall?");
  await input.press("Enter");
  await browserExpect(strip).toHaveCount(0);
  await browserExpect(page.locator("article.message.assistant").filter({ hasText: "The south one." })).toBeVisible();
  expect(seen.join("\n")).toContain('[Asking about a todo: "Build the trellis" (todo:t-2), waiting on the owner. Next step: "Pick a wall".] Which wall?');
  const bubble = page.locator("article.message.user").filter({ hasText: "Which wall?" }).last();
  await browserExpect(bubble).not.toContainText("Asking about");
  await bubble.getByRole("link", { name: "Open the todo Build the trellis" }).click();
  await browserExpect(page).toHaveURL(/#study\/todos$/);
});
