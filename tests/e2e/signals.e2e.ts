import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { chromium, expect as browserExpect, type Browser, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, SessionStore, installAgentTestHooks, makeMsg, mockConfig, mockSdk } from "../helpers/agent-harness.js";
import { webPort } from "../helpers/e2e-web.js";
import { IPHONE_14 } from "../helpers/e2e-devices.js";
import { WebChannel } from "../../src/channels/web.js";
import { WebSupervisor } from "../../src/web/supervisor.js";
import { watchBus } from "../../src/watch/bus.js";
import { boxValue, settledBox } from "../helpers/e2e-box.js";

installAgentTestHooks();
let agent: Agent;
let channel: WebChannel;
let telegram: MockChannel;
let supervisor: WebSupervisor;
let browser: Browser;
let url: string;
beforeAll(async () => { browser = await chromium.launch(); });
afterAll(async () => { await browser?.close(); });
beforeEach(async () => {
  watchBus.reset();
  mockConfig.identities = [{ name: "owner", channels: { telegram: "test-owner" }, replyPolicy: "last-active" }];
  agent = new Agent();
  channel = new WebChannel(mockConfig.owner, undefined, { stop: (key) => agent.stopTurn(key),
    models: { view: (key) => agent.webModelView(key), switch: (key, model, from) => agent.switchModelFromWeb(key, model, from) } });
  supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0 });
  telegram = new MockChannel("telegram");
  channel.attach(supervisor); agent.addChannel(channel); agent.addChannel(telegram);
  await channel.start();
  url = `http://127.0.0.1:${(await webPort(supervisor))}`;
});
afterEach(async () => { await Promise.all(browser?.contexts().map((context) => context.close()) ?? []); await agent.stop(); });

async function open(options: Parameters<Browser["newPage"]>[0]): Promise<Page> {
  const page = await browser.newPage(options);
  await page.goto(`${url}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}`);
  await browserExpect(page.getByRole("textbox", { name: "Message Tomo" })).toBeEnabled();
  return page;
}
/** A turn that stays running until `release` is called. */
function heldTurn() {
  let release!: (text: string) => void;
  const done = new Promise<string>((r) => { release = r; });
  mockSdk.responseFn = () => done;
  return release;
}

it("shows what the SDK reports about a running turn, stops it, and offers the next prompt", async () => {
  const page = await open({ viewport: { width: 1440, height: 900 } });
  const status = page.locator(".feedback");
  const release = heldTurn();
  // No model badge by the composer: the model lives on the Study's Model page.
  await browserExpect(page.getByRole("link", { name: /^Model: / })).toHaveCount(0);
  await page.getByRole("textbox", { name: "Message Tomo" }).fill("Do the long thing.");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const stop = page.getByRole("button", { name: "Stop Tomo" });
  await browserExpect(stop).toBeVisible();
  await browserExpect(page.getByRole("button", { name: "Send", exact: true })).toHaveCount(0);
  const sdk = mockSdk.queryControllers.at(-1)!;

  // Running with nothing to add: the line shows no words (the thinking dots say it), a screen reader
  // still hears it, and the composer does not move when words come and go.
  const spoken = status.locator(".sr-only");
  const shown = () => status.evaluate((el) => [...el.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE).map((node) => node.textContent).join(""));
  const composerTop = async () => (await page.getByRole("textbox", { name: "Message Tomo" }).boundingBox())!.y;
  await browserExpect(status).toHaveText("Tomo is working…");
  await browserExpect(spoken).toHaveText("Tomo is working…");
  expect(await shown()).toBe("");
  await browserExpect(page.locator("[data-slot=thinking-dots]")).toHaveCSS("opacity", "1");
  const top = await composerTop();

  sdk.pushEvent({ type: "system", subtype: "api_retry", attempt: 2, max_retries: 10, retry_delay_ms: 4000, error_status: 529, error: "overloaded" });
  await browserExpect(status).toHaveText("Tomo is working… Retrying 2/10 · claude is overloaded");
  expect(await shown()).toBe("Retrying 2/10 · claude is overloaded");
  expect(await composerTop()).toBe(top);
  sdk.pushEvent({ type: "tool_progress", tool_use_id: "t1", tool_name: "Bash", parent_tool_use_id: null, elapsed_time_seconds: 42 });
  await browserExpect(status).toHaveText(/^Tomo is working… Bash · 4\ds$/);
  expect(await shown()).toMatch(/^Bash · 4\ds$/);
  sdk.pushEvent({ type: "rate_limit_event", rate_limit_info: { status: "allowed_warning", rateLimitType: "five_hour", utilization: 0.91, resetsAt: Math.floor(Date.now() / 1000) + 7200 } });
  await browserExpect(page.getByText(/^5-hour limit almost reached · 91% · resets in/)).toBeVisible();

  // Typing a follow-up brings Send back (it joins or queues); clearing it brings Stop back.
  await page.getByRole("textbox", { name: "Message Tomo" }).fill("also");
  await browserExpect(page.getByRole("button", { name: "Send", exact: true })).toBeVisible();
  await page.getByRole("textbox", { name: "Message Tomo" }).fill("");
  await stop.click();
  await browserExpect(status).toHaveText("Stopped");
  expect(mockSdk.interrupts).toBe(1);
  await browserExpect(page.getByRole("button", { name: "Send", exact: true })).toBeVisible();
  release("never delivered");

  sdk.pushEvent({ type: "prompt_suggestion", suggestion: "[web · Wed 09/02 20:50 PDT] Try it again, smaller." });
  const chip = page.getByRole("button", { name: "Try it again, smaller." });
  // The words alone: no mark beside them.
  await browserExpect(chip).toBeVisible();
  await browserExpect(chip.locator("svg")).toHaveCount(0);
  await chip.click();
  await browserExpect(page.getByRole("textbox", { name: "Message Tomo" })).toHaveValue("Try it again, smaller.");
  await browserExpect(chip).toHaveCount(0);
  await browserExpect(page.getByText("never delivered")).toHaveCount(0);
  // The stopped turn said nothing: no row for it (never "NO_REPLY" in the agent's voice), and the dots are gone.
  await browserExpect(page.locator("[data-slot=thinking-dots]")).toHaveCount(0);
  await browserExpect(page.locator(".message.assistant")).toHaveCount(0);
  await browserExpect(page.getByText("NO_REPLY")).toHaveCount(0);

  await page.evaluate(() => { window.location.hash = "study/model"; });
  await browserExpect(page.getByRole("tab", { name: "Model" })).toHaveAttribute("aria-selected", "true");
  await browserExpect(page.getByText("claude-sonnet-5[1m]").first()).toBeVisible();
});

it("a group's turn can be stopped from its read-only conversation; the group hears nothing", async () => {
  const group = "telegram:-1";
  const store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
  store.setChatTitle(group, "Test group");
  store.append(group, { role: "user", content: "A shared group note.", channel: "telegram", timestamp: Date.now() });
  (channel as unknown as { sessionKeys: () => string[] }).sessionKeys = () => ["dm:owner", group];
  const page = await open({ viewport: { width: 1440, height: 900 } });
  await page.getByRole("button", { name: /^Session/ }).click();
  await page.getByRole("menuitemradio", { name: /Test group/ }).click();
  await browserExpect(page.getByText("A shared group note.", { exact: true })).toBeVisible();
  await browserExpect(page.getByRole("textbox", { name: "Message Tomo" })).toBeDisabled();
  const stop = page.getByRole("button", { name: "Stop Tomo" });
  await browserExpect(stop).toHaveCount(0);

  const release = heldTurn();
  await telegram.simulateMessage(makeMsg({ chatId: "-1", isGroup: true, isMentioned: true, senderId: "555", senderName: "Robin", text: "@tomo the long thing" }));
  await stop.click();
  await browserExpect.poll(() => mockSdk.interrupts).toBe(1);
  release("never delivered");
  // The turn is over: Stop goes, the line says how it ended, and nothing was said in the group.
  await browserExpect(stop).toHaveCount(0);
  await browserExpect(page.locator(".feedback")).toHaveText("Stopped");
  expect(telegram.delivered).toEqual([]);
  expect(mockSdk.promptsBySession.map((p) => p.sessionKey)).toEqual([group]);
});

it("names a typed API error instead of a bare failure, until the next message", async () => {
  const page = await open({ viewport: { width: 1280, height: 800 } });
  const release = heldTurn();
  await page.getByRole("textbox", { name: "Message Tomo" }).fill("Hello?");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await browserExpect(page.getByRole("button", { name: "Stop Tomo" })).toBeVisible();
  mockSdk.queryControllers.at(-1)!.pushEvent({ type: "assistant", error: "authentication_failed", parent_tool_use_id: null, message: { content: [] } });
  mockSdk.nextResult = { is_error: true, result: "API Error: 401 authentication_error" };
  release("");
  await browserExpect(page.locator(".feedback")).toHaveText("Claude didn't accept Tomo's sign-in. Run tomo login, then tomo restart, in a terminal on the Mac running Tomo, or check the API key in tomo config — not answered");
});

it("on a phone: no zoom-triggering fields, a compact header, and the view follows a picture once it loads", async () => {
  const page = await open(IPHONE_14);
  const input = page.getByRole("textbox", { name: "Message Tomo" });
  // iOS Safari zooms the page for any focused field under 16px.
  await page.evaluate(() => { window.location.hash = "study/model"; });
  await browserExpect(page.locator("#study [data-study-pages]")).toHaveText("Model");
  const sizes = await page.evaluate(() => [...document.querySelectorAll("input, textarea, select")].map((element) => parseFloat(getComputedStyle(element).fontSize)));
  expect(sizes.length).toBeGreaterThan(1);
  expect(Math.min(...sizes)).toBeGreaterThanOrEqual(16);
  await browserExpect(page.getByRole("textbox", { name: /model/i })).toBeVisible();
  await page.evaluate(() => { window.location.hash = ""; });
  await browserExpect(input).toBeVisible();
  // The top bar is 45px on a phone too (no safe-area inset in the emulator).
  expect((await settledBox(page.locator("header"))).height).toBe(45);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

  let answers = 0;
  mockSdk.responseFn = () => `Answer ${++answers}.\n\n${"A line of the answer.\n\n".repeat(12)}`;
  for (const [index, text] of ["First question", "Second question"].entries()) {
    await input.fill(text);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await browserExpect(page.locator(".message.assistant").filter({ hasText: `Answer ${index + 1}.` })).toBeVisible();
  }
  const scroller = page.getByLabel("Conversation history");
  const gap = () => scroller.evaluate((element) => element.scrollHeight - element.scrollTop - element.clientHeight);
  // Each question anchored near the top, its answer below it; the reader goes on to the end.
  await scroller.focus();
  await page.keyboard.press("End");
  await browserExpect.poll(gap).toBeLessThan(2);
  // A picture has no height until it loads: the reader, at the end, must stay at the end.
  // The picture is put into the last message by hand, so a re-render of that message (the
  // turn settling after its text is already shown) can drop it: put it back while polling.
  const lateImageHeight = () => scroller.evaluate((element) => {
    let image = element.querySelector<HTMLImageElement>('img[alt="late"]');
    if (!image) {
      image = document.createElement("img");
      image.alt = "late";
      image.src = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="400"><rect width="200" height="400" fill="gray"/></svg>')}`;
      [...element.querySelectorAll("article.message")].at(-1)!.appendChild(image);
    }
    return image.naturalHeight;
  });
  await browserExpect.poll(lateImageHeight).toBe(400);
  await browserExpect.poll(gap).toBeLessThan(2);
});

it("on a phone the sidebar is a drawer behind the top-left button: navigation, conversation, usage and theme, and the chat gets the screen", async () => {
  const page = await open(IPHONE_14);
  const input = page.getByRole("textbox", { name: "Message Tomo" });
  const menu = page.getByRole("button", { name: /^Menu/ });
  const drawer = page.locator("#sidebar");
  // Closed: one bar of chrome, and nothing of the sidebar is reachable or on screen.
  await browserExpect(menu).toHaveAttribute("aria-expanded", "false");
  await browserExpect(page.getByRole("button", { name: /^Session/ })).toHaveCount(0);
  expect((await settledBox(page.getByLabel("Conversation history"))).y).toBeLessThan(70);
  expect((await settledBox(drawer)).x).toBeLessThan(0);

  await menu.click();
  await browserExpect(menu).toHaveAttribute("aria-expanded", "true");
  await browserExpect(drawer).toHaveAttribute("role", "dialog");
  for (const name of ["Conversation", "The Study"]) await browserExpect(drawer.getByRole("button", { name, exact: true })).toBeVisible();
  await browserExpect(drawer.getByRole("button", { name: /^Session/ })).toBeVisible();
  await browserExpect(drawer.getByText("Plan usage", { exact: true })).toBeVisible();
  await browserExpect(drawer.getByRole("button", { name: /^Context window/ })).toBeVisible();
  await browserExpect(drawer.getByRole("radio", { name: "Dark theme" })).toBeVisible();
  await browserExpect.poll(() => boxValue(drawer, "x")).toBe(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  // A modal layer: the chat under it is inert, and Escape closes it back to the button.
  await browserExpect(page.locator("#conversation")).toHaveAttribute("inert", "");
  await page.keyboard.press("Escape");
  await browserExpect(menu).toHaveAttribute("aria-expanded", "false");
  await browserExpect(menu).toBeFocused();
  await browserExpect(input).toBeEnabled();

  // The theme switches from inside it; choosing a destination closes it.
  await menu.click();
  await drawer.getByRole("radio", { name: "Dark theme" }).click();
  await browserExpect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await drawer.getByRole("button", { name: "The Study", exact: true }).click();
  await browserExpect(menu).toHaveAttribute("aria-expanded", "false");
  await browserExpect(page).toHaveURL(/#study\//);
  await menu.click();
  await drawer.getByRole("button", { name: "Conversation", exact: true }).click();
  await browserExpect(input).toBeVisible();
  // Tasks and the drawer are never open together.
  await menu.click();
  await page.getByRole("button", { name: /^Tasks/ }).click({ force: true });
  await browserExpect(menu).toHaveAttribute("aria-expanded", "false");
});
