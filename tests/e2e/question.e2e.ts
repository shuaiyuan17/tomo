/**
 * Questions with options in a real browser, through the real server: a click
 * picks on every open page at once, the first answer stands, a page that was
 * away finds how it ended, a pick that does not get through gives the options
 * back; by keyboard, by touch at phone width, and with reduced motion.
 */
import { expect, it, vi } from "vitest";
import { expect as browserExpect, type BrowserContextOptions, type Page } from "@playwright/test";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { mockSdk } from "../helpers/agent-harness.js";
import { agent, browser, channel, page, provider, url, useChatPage } from "./chat-harness.js";

useChatPage();

const OPTIONS = [{ label: "The barn", detail: "Seats sixty, but the kitchen is shared." }, { label: "The hall" }, { label: "Keep looking" }];
async function ask(question = "Which place should I book?"): Promise<void> {
  const { ownerQuestions } = (agent as unknown as { parts: { ownerQuestions: { ask(key: string, input: object): Promise<{ ok: boolean; error?: string }> } } }).parts;
  const asked = await ownerQuestions.ask("dm:owner", { question, choices: { options: OPTIONS, recommended: 0 } });
  expect(asked.ok, asked.error).toBe(true);
}
/** Another device of the owner's, on the same conversation. */
async function device(options: BrowserContextOptions = {}): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, ...options, storageState: await page.context().storageState() });
  const opened = await context.newPage();
  await opened.goto(url);
  await opened.locator('[data-connection="live"]').waitFor({ state: "attached" });
  return opened;
}
/** Its event stream can be cut from here on, and every request then fails. */
async function cuttable(on: Page): Promise<void> {
  await on.addInitScript(() => {
    const w = window as typeof window & { cutStream: () => void; down: boolean };
    const real = window.fetch.bind(window);
    window.fetch = async (request, init) => {
      if (w.down) throw new TypeError("Failed to fetch");
      if (!String(request instanceof Request ? request.url : request).includes("/api/v1/events")) return real(request, init);
      const stream = new AbortController();
      w.cutStream = () => { w.down = true; stream.abort(); };
      return real(request, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, stream.signal]) : stream.signal });
    };
  });
  await on.reload();
  await on.locator('[data-connection="live"]').waitFor({ state: "attached" });
}
async function cut(on: Page): Promise<() => Promise<void>> {
  await on.evaluate(() => (window as unknown as { cutStream: () => void }).cutStream());
  await browserExpect(on.locator('[data-connection="live"]')).toHaveCount(0);
  return () => on.evaluate(() => { (window as unknown as { down: boolean }).down = false; });
}
const optionsOn = (on: Page) => on.getByRole("group", { name: "Which place should I book?" });
const option = (on: Page, name: string) => optionsOn(on).getByRole("button", { name });
const stateOf = (on: Page) => optionsOn(on).getAttribute("data-state");
const picksRead = () => mockSdk.promptsBySession.map((p) => p.text).join("\n").match(/\[The owner picked option \d/g) ?? [];

it("a click settles the question on every open page, once, with no bubble of its own; a page that was away finds it settled", async () => {
  const other = await device(), away = await device();
  await cuttable(away);
  await ask();
  for (const on of [page, other, away]) await browserExpect(option(on, "The hall")).toBeVisible();
  // The numbered text is what a chat gets.
  await browserExpect(page.getByText("Reply with a number")).toHaveCount(0);
  const reconnect = await cut(away);

  await option(page, "The hall").click();
  for (const on of [page, other]) {
    await browserExpect(optionsOn(on)).toHaveAttribute("data-state", "picked");
    await browserExpect(optionsOn(on).getByRole("button")).toHaveCount(1);
    await browserExpect(option(on, "The hall")).toBeVisible();
  }
  await browserExpect.poll(() => picksRead()).toEqual(["[The owner picked option 2"]);
  expect(await stateOf(away)).toBe("open");
  await reconnect();
  await browserExpect(optionsOn(away)).toHaveAttribute("data-state", "picked");
  // Read again from the record, it is the same: settled, and no words of the owner's beside it.
  await page.reload();
  await browserExpect(optionsOn(page)).toHaveAttribute("data-state", "picked");
  await browserExpect(page.getByText("The owner picked")).toHaveCount(0);
  await browserExpect(page.locator('[data-slot="message-bubble"]')).toHaveCount(0);
});

it("two pages clicked at once: one pick, and both show it", async () => {
  const other = await device();
  await ask();
  await browserExpect(option(page, "The barn")).toBeVisible();
  await browserExpect(option(other, "The hall")).toBeVisible();
  // Neither page hears of the other's before both have clicked.
  let release!: () => void;
  const both = new Promise<void>((resolve) => { release = resolve; });
  for (const on of [page, other]) await on.route("**/api/v1/decisions/*/answer", async (route) => { await both; await route.continue(); });
  await option(page, "The barn").click();
  await option(other, "The hall").click();
  release();
  // Each shows its own click first; the one that came late then shows the other's, under its focus.
  const shown = async () => new Set(await Promise.all([page, other].map(async (on) => (await optionsOn(on).getByRole("button").allInnerTexts()).join())));
  await browserExpect.poll(async () => (await shown()).size).toBe(1);
  for (const on of [page, other]) await browserExpect(optionsOn(on).getByRole("button")).toBeFocused();
  await browserExpect.poll(() => picksRead().length).toBe(1);
});

it("words answer it as well, and a digit in another chat; the next question withdraws it", async () => {
  await ask();
  await browserExpect(option(page, "The barn")).toBeVisible();
  await page.getByRole("textbox").fill("Neither, somewhere smaller");
  await page.keyboard.press("Enter");
  await browserExpect(optionsOn(page)).toHaveAttribute("data-state", "typed");
  await browserExpect(page.getByText("Neither, somewhere smaller")).toBeVisible();
  await ask("Which day?");
  await ask("Which day, then?");
  const day = page.getByRole("group", { name: "Which day?" });
  await browserExpect(day).toHaveAttribute("data-state", "withdrawn");
  await browserExpect(day.getByRole("button", { name: "No answer needed" })).toBeVisible();
});

it("a pick that does not get through gives the options back, with a line that says so", async () => {
  await ask();
  await page.route("**/api/v1/decisions/*/answer", (route) => route.abort());
  await option(page, "The hall").click();
  await browserExpect(page.getByText("Not sent. Choose again.")).toBeVisible();
  expect(await stateOf(page)).toBe("open");
  await browserExpect(option(page, "The barn")).toBeEnabled();
  await page.unroute("**/api/v1/decisions/*/answer");
  await option(page, "The hall").click();
  await browserExpect(optionsOn(page)).toHaveAttribute("data-state", "picked");
  await browserExpect(page.getByText("Not sent. Choose again.")).toHaveCount(0);
});

it("by keyboard: arrows move, Enter picks, and the focus stays on the answer", async () => {
  await ask();
  await option(page, "The barn").focus();
  await page.keyboard.press("ArrowDown");
  await browserExpect(option(page, "The hall")).toBeFocused();
  await page.keyboard.press("Enter");
  await browserExpect(optionsOn(page)).toHaveAttribute("data-state", "picked");
  await browserExpect(option(page, "The hall")).toBeFocused();
  // Enter opens what the options were; none of them can be picked any more.
  await page.keyboard.press("Enter");
  await browserExpect(option(page, "The barn")).toBeVisible();
  await browserExpect(option(page, "The barn")).toBeDisabled();
});

it("on a phone: rows a finger can hit, as wide as the page allows, and a tap picks; reduced motion moves nothing", async () => {
  await ask();
  const phone = await device({ viewport: { width: 375, height: 780 }, hasTouch: true, isMobile: true, reducedMotion: "reduce" });
  await browserExpect(option(phone, "The barn")).toBeVisible();
  const boxes = await Promise.all(["The barn", "The hall", "Keep looking"].map(async (name) => (await option(phone, name).boundingBox())!));
  for (const box of boxes) { expect(box.height).toBeGreaterThanOrEqual(44); expect(box.x).toBeGreaterThanOrEqual(0); expect(box.x + box.width).toBeLessThanOrEqual(375); }
  expect(boxes[0]!.width).toBeGreaterThan(300);
  expect(await phone.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  await option(phone, "Keep looking").tap();
  await browserExpect(optionsOn(phone)).toHaveAttribute("data-state", "picked");
  const moving = await optionsOn(phone).evaluate((node) => node.getAnimations({ subtree: true }).flatMap((a) => (a.effect as KeyframeEffect).getKeyframes().flatMap((k) => Object.keys(k))).filter((key) => ["transform", "translate", "height", "scale"].includes(key)));
  expect(moving).toEqual([]);
  await browserExpect(optionsOn(page)).toHaveAttribute("data-state", "picked");
  expect(provider.sent.length).toBe(1);
});

it("a task's question on its page and in the conversation at once: a pick on the page goes into the task, and closes both", async () => {
  mockSdk.responseFn = () => "NO_REPLY";
  // Both channels are up already; tasks run only once the agent is.
  channel.start = async () => {};
  provider.start = async () => {};
  await agent.start();
  const service = agent.subsessions!;
  expect(service.spawn("dm:owner", { title: "Book the venue", brief: "Book it." }).ok).toBe(true);
  await vi.waitFor(() => expect(service.get("s1")?.lastTurnAt).toBeDefined(), 10_000);
  expect(await service.ask("task:s1", "Which place should I book?", { options: OPTIONS })).toMatchObject({ ok: true });
  const phone = await device({ viewport: { width: 375, height: 780 }, hasTouch: true, isMobile: true });
  const { ownerQuestions } = (agent as unknown as { parts: { ownerQuestions: { ask(key: string, input: object): Promise<{ ok: boolean }> } } }).parts;

  const row = page.locator('[data-subsession-row="s1"]');
  if (!await row.isVisible()) await page.getByRole("button", { name: /^Tasks/ }).click();
  // Tomo has it, the owner was not asked.
  await browserExpect(row).not.toHaveAttribute("data-asks", "true");
  expect((await ownerQuestions.ask("dm:owner", { task: "s1" })).ok).toBe(true);
  await browserExpect(row).toHaveAttribute("data-asks", "true");
  await row.getByRole("button").click();
  const onTask = page.getByTestId("subsession-question");
  await browserExpect(onTask.getByRole("button")).toHaveCount(3);
  await browserExpect(option(phone, "The hall")).toBeVisible();

  await onTask.getByRole("button", { name: "The hall" }).click();
  await browserExpect(optionsOn(phone)).toHaveAttribute("data-state", "picked");
  await browserExpect(page.getByTestId("subsession-status").getByRole("group", { name: "Which place should I book?" })).toHaveCount(0);
  await page.getByTestId("subsession-talk-toggle").click();
  await browserExpect(page.getByTestId("subsession-talk").locator('[data-from="owner"]')).toContainText("The hall");
  const readBy = (key: string) => mockSdk.promptsBySession.filter((p) => p.sessionKey === key).map((p) => p.text).join("\n");
  await browserExpect.poll(() => readBy("task:s1")).toContain("[The owner picked option 2");
  expect(readBy("dm:owner")).not.toContain("[The owner picked option");
});
