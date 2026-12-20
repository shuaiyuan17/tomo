import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { chromium, expect as browserExpect, type Browser, type Page } from "@playwright/test";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, SessionStore, drainQueue, installAgentTestHooks, makeMsg, mockConfig, mockSdk } from "../helpers/agent-harness.js";
import { WebChannel } from "../../src/channels/web.js";
import { WebSupervisor } from "../../src/web/supervisor.js";
import { webSessionId } from "../../src/web/owner.js";
import { watchBus } from "../../src/watch/bus.js";
import { transcriptFileStem } from "../../src/sessions/store.js";
import { OutgoingMediaStore, outgoingImagesDir } from "../../src/web/outgoing-media.js";
import { uploadsDir } from "../../src/web/uploads.js";
import { solidPng } from "../helpers/png.js";
import { expectSlide, frames, slideFrames } from "../helpers/motion-frames.js";
import { settledBox } from "../helpers/e2e-box.js";

installAgentTestHooks();
let agent: Agent;
let channel: WebChannel;
let provider: MockChannel;
let supervisor: WebSupervisor;
let browser: Browser;
let page: Page;
let url: string;
beforeAll(async () => { browser = await chromium.launch(); });
afterAll(async () => { await browser?.close(); });
beforeEach(async () => {
  watchBus.reset();
  mockConfig.identities = [{ name: "owner", channels: { telegram: "test-owner" }, replyPolicy: "last-active" }];
  const store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
  store.setChatTitle("telegram:-1", "Test group");
  store.append("telegram:-1", { role: "user", content: "A shared group note.", channel: "telegram", timestamp: Date.now() });
  agent = new Agent(); channel = new WebChannel(mockConfig.owner, undefined, { compact: (key, settled) => agent.requestOwnerCompact(key, settled),
    outgoingMedia: new OutgoingMediaStore(outgoingImagesDir(mockConfig.workspaceDir), { isPrivate: (path) => path.includes("/memory/private/") }),
    uploads: { dir: uploadsDir(mockConfig.tomoHome), workspaceDir: mockConfig.workspaceDir, fileDir: mockConfig.workspaceDir } }); provider = new MockChannel("telegram");
  supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0, fileUploadsEnabled: true });
  channel.attach(supervisor); agent.addChannel(channel); agent.addChannel(provider);
  await channel.start();
  expect(supervisor.status().port).toBeTypeOf("number");
  url = `http://127.0.0.1:${supervisor.status().port}`;
  page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(`${url}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}`);
  await browserExpect(page.getByText("Connected", { exact: true })).toBeVisible();
  expect(new URL(page.url()).searchParams.has("t")).toBe(false);
});
// Every context a test opened (its page, and any other page it opened), so none outlives it.
afterEach(async () => { await Promise.all(browser?.contexts().map((context) => context.close()) ?? []); await agent.stop(); });

it("keeps private history locked without the access link", async () => {
  const anonymous = await browser.newPage();
  await anonymous.goto(url);
  await browserExpect(anonymous.locator("header [role=status]")).toContainText("Access link required");
  // A page of its own, centred like the empty chat: what is missing and how to get it. No composer to type into.
  const state = anonymous.getByTestId("locked-state");
  await browserExpect(state.getByRole("heading", { name: "Access link required" })).toBeVisible();
  await browserExpect(state).toContainText("tomo web");
  const box = (await state.boundingBox())!;
  const middle = box.y + box.height / 2, height = anonymous.viewportSize()!.height;
  expect(middle).toBeGreaterThan(height * 0.3);
  expect(middle).toBeLessThan(height * 0.7);
  await browserExpect(anonymous.getByRole("textbox", { name: "Message Tomo" })).toBeHidden();
  await browserExpect(anonymous.getByRole("button", { name: "Send", exact: true })).toBeHidden();
  await anonymous.close();
});

it("round-trips 16,000 three-byte characters through the chat and transcript", async () => {
  const text = "€".repeat(16_000);
  mockSdk.responseFn = () => text;
  await page.getByRole("textbox", { name: "Message Tomo" }).fill(text);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await browserExpect(page.locator(".message.assistant .markdown")).toHaveText(text);
  await page.reload();
  await browserExpect(page.locator(".message.user .markdown")).toHaveText(text);
  await browserExpect(page.locator(".message.assistant .markdown")).toHaveText(text);
  expect(mockSdk.promptsBySession).toHaveLength(1);
});

it("one composer status follows a request, and a plain finish leaves it quiet", async () => {
  mockSdk.responseFn = () => "Done.";
  await page.getByRole("textbox", { name: "Message Tomo" }).fill("status check");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await browserExpect(page.locator("article.message.assistant").filter({ hasText: "Done." }).first()).toBeVisible();
  const status = page.locator(".feedback");
  await browserExpect(status).toHaveCount(1);
  // A turn that simply finished leaves the line quiet: no "Completed" shown, only said to a screen reader, then that clears too.
  const shown = () => status.evaluate((el) => { const copy = el.cloneNode(true) as Element; copy.querySelectorAll(".sr-only").forEach((n) => n.remove()); return copy.textContent?.trim() ?? ""; });
  await browserExpect(status.locator(".sr-only")).toHaveText(/Completed/);
  expect(await shown()).toBe("");
  await browserExpect(page.getByText("Tomo is working…")).toHaveCount(0);
  await browserExpect(status).toHaveText("", { timeout: 5_000 });
});

it("the Tasks rail resizes from its edge: keyboard, drag (one resize on release), persisted, double-click resets", async () => {
  await page.getByRole("button", { name: /^Tasks/ }).click();
  const rail = page.locator("#tasks-rail");
  await browserExpect(rail).toHaveAttribute("data-state", "open");
  // In place (it slides in): the drag below aims at the handle's box.
  await browserExpect.poll(() => rail.evaluate((el) => getComputedStyle(el).marginRight)).toBe("0px");
  const handle = page.getByRole("separator", { name: "Resize the Tasks panel" });
  await browserExpect(handle).toHaveAttribute("aria-valuenow", "300");
  await browserExpect(handle).toHaveAttribute("aria-valuemin", "280");
  await browserExpect(handle).toHaveAttribute("aria-valuemax", String(1440 - 272 - 480));
  const width = () => rail.evaluate((el) => Math.round(el.getBoundingClientRect().width));

  await handle.focus();
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowLeft");
  await browserExpect(handle).toHaveAttribute("aria-valuenow", "332");
  expect(await width()).toBe(332);

  // Drag: the rail keeps its width while the pointer moves, and takes the new one on release.
  const box = (await handle.boundingBox())!;
  await page.mouse.move(box.x + 2, box.y + 200);
  await page.mouse.down();
  await page.mouse.move(1440 - 500, box.y + 200, { steps: 5 });
  expect(await width()).toBe(332);
  await page.mouse.up();
  await browserExpect(handle).toHaveAttribute("aria-valuenow", "500");
  expect(await width()).toBe(500);

  // Grabbed while it slides (slowed here to a crawl), the handle is not where the width puts it: the grab is
  // ignored rather than read as a jump in width.
  await page.getByRole("button", { name: "Close tasks" }).click();
  await browserExpect(rail).toHaveCount(0);
  await page.evaluate(() => document.documentElement.style.setProperty("--motion-move", "60s"));
  await page.getByRole("button", { name: /^Tasks/ }).click();
  await browserExpect.poll(async () => (await handle.boundingBox())?.x ?? 1440, { timeout: 10_000 }).toBeLessThan(1440 - 60);
  const moving = (await handle.boundingBox())!;
  expect(moving.x).toBeGreaterThan(1440 - 500 + 40);
  await page.mouse.move(moving.x + 3, moving.y + 200);
  await page.mouse.down();
  await page.mouse.move(moving.x - 20, moving.y + 200, { steps: 3 });
  await page.mouse.up();
  await rail.evaluate((el) => { el.style.transition = "none"; document.documentElement.style.removeProperty("--motion-move"); });
  await browserExpect(handle).toHaveAttribute("aria-valuenow", "500");
  expect(await width()).toBe(500);
  await rail.evaluate((el) => { el.style.transition = ""; });

  // The rail's open state is remembered too: after a reload it is already open (a click here would close it),
  // and just there: it does not slide in with the page.
  await page.reload();
  await browserExpect(rail).toHaveAttribute("data-state", "open");
  await browserExpect(rail).not.toHaveAttribute("data-slide");
  await browserExpect(page.getByRole("separator", { name: "Resize the Tasks panel" })).toHaveAttribute("aria-valuenow", "500");
  expect(await width()).toBe(500);

  await page.getByRole("separator", { name: "Resize the Tasks panel" }).dblclick();
  await browserExpect(page.getByRole("separator", { name: "Resize the Tasks panel" })).toHaveAttribute("aria-valuenow", "300");
  expect(await width()).toBe(300);
  expect(await page.evaluate(() => localStorage.getItem("tomo.tasksRailWidth"))).toBeNull();
});

it("renders with blocked storage (reading localStorage throws), and the rail still resizes in memory", async () => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "localStorage", { configurable: true, get() { throw new DOMException("blocked", "SecurityError"); } });
    Object.defineProperty(window, "sessionStorage", { configurable: true, get() { throw new DOMException("blocked", "SecurityError"); } });
  });
  await page.reload();
  await browserExpect(page.getByText("Connected", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: /^Tasks/ }).click();
  const handle = page.getByRole("separator", { name: "Resize the Tasks panel" });
  await handle.focus();
  await page.keyboard.press("ArrowLeft");
  await browserExpect(handle).toHaveAttribute("aria-valuenow", "316");
});

it("silently reloads the first history page after rotation invalidates a cursor", async () => {
  const store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
  const timestamp = Date.now();
  for (let i = 0; i < 110; i++) store.append("dm:owner", { role: "user", channel: "web", content: `Earlier message ${i}`, timestamp: timestamp + i });
  let firstPages = 0;
  page.on("response", (response) => {
    const value = new URL(response.url());
    if (value.pathname.endsWith("/messages") && !value.search) firstPages++;
  });
  await page.reload();
  // Wait for the first page before introducing a rotation. The initial snapshot
  // reads it only once, so only the 409 handler can reload it.
  await browserExpect.poll(() => firstPages).toBeGreaterThanOrEqual(1);
  await browserExpect(page.getByRole("button", { name: "Load earlier messages" })).toBeVisible();
  let staleStatus = 0;
  await page.route("**/messages?cursor=*", async (route) => {
    writeFileSync(resolve(mockConfig.sessionsDir, `${transcriptFileStem("dm:owner")}.legacy-20260916-000000.jsonl`), JSON.stringify({ role: "user", channel: "web", content: "History changed safely", timestamp: timestamp + 200 }) + "\n");
    const response = await route.fetch({ headers: { ...await route.request().allHeaders(), "sec-fetch-site": "same-origin" } });
    staleStatus = response.status(); await route.fulfill({ response });
  });
  await page.getByRole("button", { name: "Load earlier messages" }).click();
  await browserExpect(page.getByText("History changed safely", { exact: true })).toBeVisible();
  await browserExpect(page.getByRole("button", { name: "Try again" })).toHaveCount(0);
  expect(staleStatus).toBe(409);
});

it("loads the Study as a lazy chunk under the CSP, cached immutable and compressed", async () => {
  const chunks: Record<string, string | undefined>[] = [];
  page.on("response", (response) => {
    if (/^\/assets\/study-[\w-]+\.js$/.test(new URL(response.url()).pathname)) chunks.push(response.headers());
  });
  await page.evaluate(() => {
    const w = window as typeof window & { __csp: string[] }; w.__csp = [];
    document.addEventListener("securitypolicyviolation", (event) => w.__csp.push(event.violatedDirective));
  });
  // Not on the chat's critical path: nothing of the Study is fetched until it is opened.
  expect(chunks).toHaveLength(0);
  await page.getByRole("button", { name: "The Study" }).click();
  await browserExpect(page.locator("#study")).toBeVisible();
  expect(chunks).toHaveLength(1);
  expect(chunks[0]["cache-control"]).toBe("public, max-age=31536000, immutable");
  expect(chunks[0]["content-encoding"]).toBe("br");
  expect(await page.evaluate(() => (window as typeof window & { __csp: string[] }).__csp)).toEqual([]);
});

it("a Study chunk that fails to load shows Reload in its place; the rest of the app stays", async () => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route(/\/assets\/study-[\w-]+\.js$/, (route) => route.abort());
  const input = page.getByRole("textbox", { name: "Message Tomo" });
  await input.fill("a draft that must survive");
  await page.getByRole("button", { name: "The Study" }).first().click();
  // Only after trying again and reloading once, the draft carried over (web/src/chunk.ts, safe-reload.ts).
  await browserExpect(page.getByText("The Study didn't load. Reload the page to try again.")).toBeVisible({ timeout: 20_000 });
  await browserExpect(page.getByRole("button", { name: "Reload", exact: true })).toBeVisible();
  // Header, sidebar and the (hidden) chat are still mounted, the stream still live.
  await browserExpect(page.locator("header")).toBeVisible();
  await browserExpect(page.locator("#sidebar")).toHaveCount(1);
  await browserExpect(page.locator("#conversation")).toHaveCount(1);
  await browserExpect(page.getByText("Connected", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Conversation" }).first().click();
  await browserExpect(page.locator("#conversation")).toBeVisible();
  await browserExpect(input).toHaveValue("a draft that must survive");
  expect(errors).toEqual([]);
});

it("the Tasks and quick-jump chunks: fetched soon after load without being opened; one that comes late still gets focus, one that fails says so", async () => {
  const loaded = () => page.evaluate(() => performance.getEntriesByType("resource").map((entry) => entry.name).filter((name) => /\/(tasks-panel|command-palette|home-page)-[\w-]+\.js$/.test(name)).length);
  await browserExpect.poll(loaded).toBe(3);

  // Narrow, where the rail is a modal layer: its content comes after it opened, and focus moves in then.
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  await page.route(/\/assets\/tasks-panel-[\w-]+\.js$/, async (route) => { await held; await route.continue(); });
  await page.route(/\/assets\/command-palette-[\w-]+\.js$/, (route) => route.abort());
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await page.getByRole("button", { name: /^Tasks/ }).click();
  await browserExpect(page.getByRole("dialog", { name: "Tasks" })).toBeVisible();
  await browserExpect(page.getByRole("button", { name: "Close tasks" })).toHaveCount(0);
  await browserExpect(page.locator("#tasks-rail")).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await browserExpect(page.locator("#tasks-rail")).toBeFocused();
  release();
  await browserExpect(page.getByRole("button", { name: "Close tasks" })).toBeFocused();
  await page.keyboard.press("Escape");
  await browserExpect(page.locator("#tasks-rail")).toHaveCount(0);

  // The note floats (the chat keeps its height), and the shortcut puts it away again.
  const height = () => page.locator("#conversation").evaluate((el) => el.getBoundingClientRect().height);
  const before = await height();
  // This tab has had its one automatic reload (web/src/safe-reload.ts): what is left is the note.
  await page.evaluate(() => sessionStorage.setItem("tomo-chunk-reload", String(Date.now())));
  await page.keyboard.press("ControlOrMeta+k");
  const note = page.getByRole("note").filter({ hasText: "Reload the page to try again." });
  await browserExpect(note).toBeVisible({ timeout: 15_000 });
  expect(await height()).toBe(before);
  await page.keyboard.press("ControlOrMeta+k");
  await browserExpect(note).toBeHidden();

  // The rail's own chunk gone: focus is in the rail, and Tab reaches Reload.
  await page.unroute(/\/assets\/tasks-panel-[\w-]+\.js$/);
  await page.route(/\/assets\/tasks-panel-[\w-]+\.js$/, (route) => route.abort());
  await page.reload();
  await page.getByRole("button", { name: /^Tasks/ }).click();
  const rail = page.locator("#tasks-rail");
  await browserExpect(rail.getByRole("note")).toBeVisible({ timeout: 15_000 });
  await browserExpect(rail).toBeFocused();
  await page.keyboard.press("Tab");
  await browserExpect(rail.getByRole("button", { name: "Reload", exact: true })).toBeFocused();
});

it("chats over real HTTP/CSRF/IPC/SSE and preserves history, themes, accessibility and group read-only state", async () => {
  const errors: string[] = []; const requests: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => requests.push(request.url()));
  mockSdk.responseFn = () => ["Here is a **clear starting point**.", "- [x] Read the brief\n- [ ] Write the first draft\n\n![remote](https://example.invalid/image.png)\n\n<script>window.pwned=true</script>\n\n[unsafe](javascript:alert(1))"];
  const input = page.getByRole("textbox", { name: "Message Tomo" });
  await input.fill("Help me organize an idea."); await input.press("Enter");
  await browserExpect(page.getByText("clear starting point", { exact: true })).toBeVisible();
  await browserExpect(page.getByText("Reply in progress")).toHaveCount(0);
  await browserExpect(page.getByRole("checkbox", { name: "Completed task" })).toBeChecked();
  await browserExpect(page.getByRole("checkbox", { name: "Completed task" })).toBeDisabled();
  await browserExpect(page.getByText("5,000", { exact: false })).toBeVisible();
  const meter = page.getByRole("progressbar", { name: "Context tokens used" });
  await browserExpect(meter).toHaveAttribute("aria-valuenow", "5000");
  await browserExpect(meter).toHaveAttribute("aria-valuemax", "200000");
  expect(provider.delivered).toHaveLength(0);
  expect(mockSdk.promptsBySession.map((p) => p.sessionKey)).toEqual(["dm:owner"]);
  expect(requests.some((request) => new URL(request).hostname === "example.invalid")).toBe(false);
  expect(await page.evaluate(() => "pwned" in window)).toBe(false);
  await browserExpect(page.locator('a[href^="javascript:"]')).toHaveCount(0);
  await page.reload();
  await browserExpect(page.getByText("clear starting point", { exact: true })).toBeVisible();
  await browserExpect(page.getByText("Help me organize an idea.", { exact: true })).toHaveCount(1);
  await page.getByRole("radio", { name: "Dark theme" }).click();
  await browserExpect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.setViewportSize({ width: 768, height: 1024 });
  await page.getByRole("radio", { name: "Light theme" }).click();
  await browserExpect(input).toBeVisible(); await browserExpect(page.getByRole("button", { name: "Send", exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.getByRole("button", { name: /^Session/ }).click();
  await page.getByRole("menuitemradio", { name: /Test group/ }).click();
  await browserExpect(page.getByText("A shared group note.", { exact: true })).toBeVisible();
  await browserExpect(input).toBeDisabled();
  await browserExpect(page.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
  // Same-origin script still cannot send a group target through the real API.
  const status = await page.evaluate(async (targetId) => {
    const headers = { "x-tomo-request": "1" };
    const bootstrap = await (await fetch("/api/v1/bootstrap", { headers })).json();
    return (await fetch("/api/v1/messages", { method: "POST", headers: { ...headers, "content-type": "application/json", "x-tomo-csrf": bootstrap.csrfToken, "x-tomo-epoch": bootstrap.epoch },
      body: JSON.stringify({ requestId: crypto.randomUUID(), targetId, text: "forged group write" }) })).status;
  }, webSessionId("telegram:-1"));
  expect(status).toBe(403);
  expect(mockSdk.promptsBySession).toHaveLength(1);
  expect(errors).toEqual([]);
});

it("preserves a draft after an oversized or an uncertain response and does not automatically resubmit", async () => {
  mockSdk.responseFn = () => "The accepted reply.";
  let oversized = true;
  let interceptedStatus = 0;
  await page.route("**/api/v1/messages", async (route) => {
    if (oversized) { await route.fulfill({ status: 413, contentType: "application/json", body: '{"error":"body_too_large"}' }); return; }
    // Playwright's proxy fetch does not preserve browser-generated fetch
    // metadata; forward the original same-origin request explicitly.
    const response = await route.fetch({ headers: { ...await route.request().allHeaders(), "sec-fetch-site": "same-origin", origin: url } });
    interceptedStatus = response.status();
    await route.abort("connectionfailed");
  });
  // Too large: the composer says why, and the draft stays.
  await page.getByRole("textbox", { name: "Message Tomo" }).fill("Keep this draft");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await browserExpect(page.locator(".feedback")).toContainText("Shorten it and send again");
  await browserExpect(page.getByRole("textbox", { name: "Message Tomo" })).toHaveValue("Keep this draft");
  expect(mockSdk.promptsBySession).toHaveLength(0);
  // Accepted, but the answer is lost on the way back: once the stream shows the message arrived,
  // its text leaves the composer and there is nothing left to check.
  oversized = false;
  await page.getByRole("textbox", { name: "Message Tomo" }).fill("A single submission");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await browserExpect(page.getByText("The accepted reply.", { exact: true })).toBeVisible();
  expect(interceptedStatus).toBe(202);
  await browserExpect(page.getByRole("textbox", { name: "Message Tomo" })).toHaveValue("");
  await browserExpect(page.getByRole("button", { name: "Check message status" })).toHaveCount(0);
  await page.waitForTimeout(500);
  expect(mockSdk.promptsBySession).toHaveLength(1);
});

it("keeps messaging operational when the optional web process dies", async () => {
  await supervisor.stop();
  await browserExpect(page.getByText("Reconnecting…", { exact: true })).toBeVisible();
  mockSdk.responseFn = () => "Provider remains available.";
  await provider.simulateMessage(makeMsg({ chatId: "test-owner", senderName: "Owner", text: "Provider request" }));
  await drainQueue(agent);
  expect(provider.delivered.map((message) => message.text)).toEqual(["Provider remains available."]);
  // All fixture files and browser captures stay under disposable test roots.
  expect(resolve(mockConfig.sessionsDir)).not.toContain("/.tomo/");
});

it("shows tasks in a pinnable rail; on narrow screens it is a keyboard-safe overlay", async () => {
  watchBus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [
    { taskId: "a1", taskType: "local_agent", subagentType: "Explore", description: "Map the repo", ambient: false, background: true, startedAt: Date.now(), summary: "Reading src/web" },
    { taskId: "f1", taskType: "local_agent", description: "Check the tests", ambient: false, background: false, startedAt: Date.now() },
  ] });
  const toggle = page.getByRole("button", { name: /^Tasks, 2 running$/ });
  await browserExpect(toggle).toHaveAttribute("aria-pressed", "false");
  // Desktop: pinned rail, not modal, persisted across reloads.
  await toggle.click();
  await browserExpect(page.getByRole("complementary", { name: "Tasks" })).toContainText("Reading src/web");
  // Only the task that outlives the reply is tagged; the one the turn is waiting on is not.
  await browserExpect(page.getByTestId("task-background")).toHaveCount(1);
  await browserExpect(page.getByRole("button", { name: /Map the repo/ }).getByTestId("task-background")).toHaveText("background");
  await browserExpect(page.getByRole("button", { name: /Check the tests/ })).not.toContainText("background");
  await browserExpect(page.locator("main#conversation")).not.toHaveAttribute("inert", "");
  await page.reload();
  await browserExpect(page.getByRole("complementary", { name: "Tasks" })).toBeVisible();
  await page.getByRole("button", { name: /^Tasks/ }).click();
  await browserExpect(page.locator("#tasks-rail")).toHaveCount(0);
  // Narrow: overlay takes focus, traps it, Escape closes from anywhere and returns focus.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: /^Tasks/ }).click();
  const dialog = page.getByRole("dialog", { name: "Tasks" });
  await browserExpect(dialog).toBeVisible();
  await browserExpect(page.getByRole("button", { name: "Close tasks" })).toBeFocused();
  await browserExpect(page.locator("main#conversation")).toHaveAttribute("inert", "");
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press(i % 2 ? "Shift+Tab" : "Tab");
    expect(await page.evaluate(() => !!document.activeElement?.closest("#tasks-rail"))).toBe(true);
  }
  await page.getByRole("group", { name: "Task list" }).or(page.getByLabel("Task list")).first().focus();
  await browserExpect(page.getByLabel("Task list")).toBeFocused();
  await page.keyboard.press("Escape");
  await browserExpect(dialog).toHaveCount(0);
  await browserExpect(page.getByRole("button", { name: /^Tasks/ })).toBeFocused();
  await browserExpect(page.locator("main#conversation")).not.toHaveAttribute("inert", "");
});

it("the composer re-fits its height when only its width changes", async () => {
  const input = page.getByRole("textbox", { name: "Message Tomo" });
  await input.fill("word ".repeat(45).trim());
  const wide = await input.evaluate((el) => el.getBoundingClientRect().height);
  await page.setViewportSize({ width: 390, height: 844 });
  await browserExpect.poll(() => input.evaluate((el) => el.getBoundingClientRect().height)).toBeGreaterThan(wide);
  const narrow = await input.evaluate((el) => el.getBoundingClientRect().height);
  // Fits its content: no inner scrolling below the cap.
  expect(await input.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
  await page.setViewportSize({ width: 1440, height: 900 });
  await browserExpect.poll(() => input.evaluate((el) => el.getBoundingClientRect().height)).toBeLessThan(narrow);
});

it("opens a task to read its subagent transcript, expands a tool call, and goes back", async () => {
  const { mkdirSync: mkdir, writeFileSync: write } = await import("node:fs");
  new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath }).setSdkSessionId("dm:owner", "sdk-e2e");
  const dir = resolve(mockConfig.sdkSessionsDir, "sdk-e2e", "subagents");
  mkdir(dir, { recursive: true });
  const line = (type: string, content: unknown[]) => JSON.stringify({ type, message: { content } }) + "\n";
  write(resolve(dir, "agent-a1.jsonl"),
    line("user", [{ type: "text", text: "the hidden prompt" }]) +
    line("assistant", [{ type: "text", text: "Checking the release notes." }]) +
    line("assistant", [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "/repo/CHANGELOG.md" } }]) +
    line("user", [{ type: "tool_result", tool_use_id: "t1", content: "## 0.12.0 entries" }]) +
    line("assistant", [{ type: "tool_use", id: "t2", name: "Grep", input: { pattern: "owner" } }]) +
    line("user", [{ type: "tool_result", tool_use_id: "t2", content: "src/web/data.ts:24" }]) +
    JSON.stringify({ type: "attachment", attachment: { type: "queued_command", prompt: "Also check the README.", origin: { kind: "coordinator" }, isMeta: true } }) + "\n" +
    JSON.stringify({ type: "api-request-blob", message: { role: "user", content: [{ type: "text", text: "Also check the README." }] } }) + "\n" +
    line("assistant", [{ type: "text", text: "Both look fine." }]));
  watchBus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [
    { taskId: "a1", taskType: "local_agent", subagentType: "Explore", description: "Review the release", ambient: false, background: true, startedAt: Date.now() },
  ] });
  await page.getByRole("button", { name: /^Tasks/ }).click();
  await page.getByRole("button", { name: /Review the release/ }).click();
  const transcript = page.getByLabel("Subagent transcript");
  await browserExpect(transcript).toContainText("Checking the release notes.");
  // The prompt is the Brief, fixed above the transcript, and not repeated in it.
  await browserExpect(page.getByRole("region", { name: "Brief" })).toContainText("the hidden prompt");
  await browserExpect(transcript).not.toContainText("the hidden prompt");
  // Consecutive calls fold into one group; the narration around them stays visible.
  await browserExpect(transcript).toContainText("Both look fine.");
  // A message sent while it was busy (queued_command) shows once, as a message.
  await browserExpect(transcript.getByText("Also check the README.")).toHaveCount(1);
  await browserExpect(transcript).toContainText("Message from Tomo");
  // Its card lines up with the Brief card above, left and right.
  await browserExpect.poll(() => offset(transcript.getByText("Message from Tomo").locator(".."), page.getByRole("region", { name: "Brief" }))).toEqual([0, 0]);
  await browserExpect(transcript.getByRole("button", { name: /Read \/repo\/CHANGELOG\.md/ })).toHaveCount(0);
  await transcript.getByRole("button", { name: /Read a file, ran a search/ }).click();
  await transcript.getByRole("button", { name: /Read \/repo\/CHANGELOG\.md/ }).click();
  await browserExpect(transcript).toContainText("## 0.12.0 entries");
  await page.getByRole("button", { name: "Back to tasks" }).click();
  await browserExpect(page.getByRole("button", { name: /Review the release/ })).toBeVisible();
});

/** A box's left and right edges, in whole pixels. */
const edges = (box: ReturnType<Page["locator"]>) => box.evaluate((el) => { const r = el.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.right)]; });
/** How far `box`'s left and right edges sit from `ref`'s, once the rail has finished sliding in. */
const offset = async (box: ReturnType<Page["locator"]>, ref: ReturnType<Page["locator"]>) => {
  const [a, b] = [await edges(box), await edges(ref)];
  return [a[0] - b[0], a[1] - b[1]];
};

it("an opened owner task can be moved to the background and stopped; a group's task offers neither", async () => {
  const calls: string[] = [];
  let answer = true;
  (channel as unknown as { taskControl: unknown }).taskControl = {
    stop: async (key: string, taskId: string) => { calls.push(`stop ${key} ${taskId}`); return answer; },
    background: async (key: string, toolUseId: string) => { calls.push(`background ${key} ${toolUseId}`); return answer; } };
  const task = (background: boolean) => ({ taskId: "f1", taskType: "local_agent", description: "Check the tests", ambient: false, background, toolUseId: "toolu_f1", startedAt: Date.now() });
  watchBus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [task(false)] });
  watchBus.publish({ type: "tasks", sessionKey: "telegram:-1", tasks: [{ ...task(false), taskId: "g1", description: "Group work" }] });
  await page.getByRole("button", { name: /^Tasks/ }).click();
  await page.getByRole("button", { name: /Check the tests/ }).click();
  const move = page.getByRole("button", { name: "Move to background" });
  const stop = page.getByRole("button", { name: "Stop task" });
  // Refused by the SDK (it had just finished): said quietly, nothing else changes.
  answer = false;
  await move.click();
  await browserExpect(page.getByRole("status").filter({ hasText: "Couldn't move it" })).toBeVisible();
  answer = true;
  await move.click();
  await browserExpect.poll(() => calls).toEqual(["background dm:owner toolu_f1", "background dm:owner toolu_f1"]);
  // The daemon reports it in the background: the offer goes, the tag shows, Stop stays.
  watchBus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [task(true)] });
  await browserExpect(move).toHaveCount(0);
  await browserExpect(page.getByRole("complementary", { name: "Tasks" })).toContainText("Working · background");
  await stop.click();
  await browserExpect.poll(() => calls.at(-1)).toBe("stop dm:owner f1");
  // Ended: nothing left to act on.
  watchBus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [{ ...task(true), status: "stopped" }] });
  await browserExpect(stop).toHaveCount(0);
  await page.getByRole("button", { name: "Back to tasks" }).click();
  await page.getByRole("button", { name: /Group work/ }).click();
  await browserExpect(page.getByRole("heading", { name: "Group work" })).toBeVisible();
  await browserExpect(stop).toHaveCount(0);
  await browserExpect(move).toHaveCount(0);
});

it("a shell task: its Output card lines up with the Command card above it", async () => {
  await page.route("**/tasks/b1/command", (route) => route.fulfill({ contentType: "application/json", body: JSON.stringify({ text: "/tmp/merge-seq.sh 2>&1", truncated: false }) }));
  await page.route("**/tasks/b1/output", (route) => route.fulfill({ contentType: "application/json", body: JSON.stringify({ output: "351 already merged\n352 already merged\n", size: 38 }) }));
  watchBus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [
    { taskId: "b1", taskType: "local_bash", description: "Bring the watcher back up after restart", ambient: false, background: true, startedAt: Date.now() },
  ] });
  await page.getByRole("button", { name: /^Tasks/ }).click();
  await page.getByRole("button", { name: /Bring the watcher back up/ }).click();
  const command = page.getByRole("region", { name: "Command" });
  await browserExpect(command).toContainText("/tmp/merge-seq.sh");
  const output = page.getByText("352 already merged").locator("xpath=ancestor::div[contains(@class,'border')][1]");
  await browserExpect(output).toBeVisible();
  await browserExpect.poll(() => offset(output, command)).toEqual([0, 0]);
});

it("a message Tomo sent on its own carries no label, and no [proactive] marker in its text", async () => {
  const store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
  store.append("dm:owner", { role: "assistant", channel: "imessage", content: "[proactive] Restarted, you can carry on.", timestamp: Date.now() - 1_000 });
  await page.reload();
  const sent = page.locator("article.message.assistant").filter({ hasText: "Restarted" });
  await browserExpect(sent).toBeVisible();
  await browserExpect(sent.locator(".markdown")).toHaveText("Restarted, you can carry on.");
  await browserExpect(sent).not.toContainText("Sent proactively");
  await browserExpect(page.locator("main")).not.toContainText("[proactive]");
});

it("an Enter that confirms an IME candidate (Safari order) does not send", async () => {
  const input = page.getByRole("textbox", { name: "Message Tomo" });
  await input.fill("ni hao");
  // Safari fires compositionend before the confirming Enter's keydown, which then has isComposing=false.
  await input.evaluate((el) => {
    el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "hello" }));
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  });
  await page.waitForTimeout(300);
  expect(mockSdk.promptsBySession).toHaveLength(0);
  await browserExpect(input).toHaveValue("ni hao");
  // A later, ordinary Enter sends.
  mockSdk.responseFn = () => "Got it.";
  await input.press("Enter");
  await browserExpect(page.getByText("Got it.", { exact: true })).toBeVisible();
});

it("sends what the field holds, even text committed after the last change React saw (#1066)", async () => {
  mockSdk.responseFn = () => "Got it.";
  const input = page.getByRole("textbox", { name: "Message Tomo" });
  await input.fill("hello");
  // A late input-method commit with no input event: the field is ahead of the draft.
  await input.evaluate((el: HTMLTextAreaElement) => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, "hello 世界"); });
  await input.press("Enter");
  await browserExpect(page.getByText("Got it.", { exact: true })).toBeVisible();
  await browserExpect(page.locator(".message.user .markdown")).toHaveText(["hello 世界"]);
  await browserExpect(input).toHaveValue("");
});

it("renders channel images as thumbnails (never the path), keeps line breaks, and shows reply quotes", async () => {
  const { mkdirSync: mkdir, writeFileSync: write } = await import("node:fs");
  const dir = resolve(mockConfig.workspaceDir, "memory", "incoming-images", "2026-11-14");
  mkdir(dir, { recursive: true });
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  const file = resolve(dir, "123533_telegram_test-owner_abcd1234.png");
  write(file, png);
  const store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
  const t = Date.now();
  store.append("dm:owner", { role: "assistant", channel: "telegram", timestamp: t, content: "Picked up the stale #383 and split it into 3 PRs, the first is merged" });
  store.append("dm:owner", { role: "user", channel: "telegram", timestamp: t + 1, content: `[Sent an image, saved to: ${file}] like this\n• one\n• two` });
  store.append("dm:owner", { role: "user", channel: "imessage", timestamp: t + 2, content: '[replying to: "Picked up the stale #383 and split it into 3 PRs,…"] nice!!' });
  await page.reload();
  const image = page.getByRole("img", { name: "Image" });
  await image.evaluate((el) => el.scrollIntoView());
  // Served through the authenticated media endpoint and decoded (a 1×1 PNG).
  await browserExpect.poll(() => image.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth)).toBe(1);
  expect(await image.evaluate(async (el: HTMLImageElement) => (await fetch(el.src)).headers.get("cache-control"))).toBe("no-store");
  await browserExpect(page.locator("main")).not.toContainText("incoming-images");
  await browserExpect(page.locator(".message.user .markdown").first()).toContainText("• one");
  expect(await page.locator(".message.user .markdown br").count()).toBeGreaterThanOrEqual(2);
  const quote = page.getByRole("button", { name: /Replying to/ });
  await browserExpect(quote).toContainText("Picked up the stale #383");
  await browserExpect(page.getByText("nice!!", { exact: true })).toBeVisible();
  await browserExpect(page.locator("main")).not.toContainText("[replying to");
  await quote.click();
  await browserExpect(page.locator("article.message.assistant").filter({ hasText: "the first is merged" })).toHaveClass(/flash-message/);
  await image.click();
  await browserExpect(page.getByRole("dialog", { name: "Image" })).toBeVisible();
  // The overlay covers the window: no row or scroller contains it (paint/layout containment would).
  expect(await page.getByRole("dialog", { name: "Image" }).evaluate((el) => { const r = el.getBoundingClientRect(); return [r.width === innerWidth, r.height === innerHeight]; })).toEqual([true, true]);
  // No ancestor carries a transform either (the shell only does while the iOS keyboard is up, keyboard-viewport.ts).
  expect(await page.getByRole("dialog", { name: "Image" }).evaluate((el) => {
    for (let a = el.parentElement; a; a = a.parentElement) if (getComputedStyle(a).transform !== "none") return a.tagName;
    return null;
  })).toBeNull();
  // Nor is it clipped by an ancestor's mask or clip-path (a mask on the scroller hides its backdrop and Close button).
  expect(await page.getByRole("dialog", { name: "Image" }).evaluate((el) => {
    const clipped: string[] = [];
    for (let a = el.parentElement; a; a = a.parentElement) {
      const cs = getComputedStyle(a) as CSSStyleDeclaration & { webkitMaskImage?: string };
      if ((cs.maskImage && cs.maskImage !== "none") || (cs.webkitMaskImage && cs.webkitMaskImage !== "none") || cs.clipPath !== "none") clipped.push(a.tagName);
    }
    return clipped;
  })).toEqual([]);
  await browserExpect(page.getByRole("button", { name: "Close image" })).toBeInViewport();
  await page.keyboard.press("Escape");
  await browserExpect(page.getByRole("dialog", { name: "Image" })).toHaveCount(0);
});

it("viewing a message's pictures full size leaves its bubble as it was: the same height open, paged and closed, desktop and phone, light and dark; no ring after a click", async () => {
  const dir = resolve(mockConfig.workspaceDir, "memory", "incoming-images", "2026-12-09");
  mkdirSync(dir, { recursive: true });
  const one = resolve(dir, "205416_web_owner_aaaa1111.png");
  const two = resolve(dir, "205417_web_owner_bbbb2222.png");
  writeFileSync(one, solidPng(800, 500));
  writeFileSync(two, solidPng(400, 900));
  const store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
  const t = Date.now();
  store.append("dm:owner", { role: "user", channel: "web", timestamp: t, content: `[Sent an image, saved to: ${one}] one line of text` });
  store.append("dm:owner", { role: "user", channel: "web", timestamp: t + 1, content: `[Sent 2 images, saved to: ${one}, ${two}] two pictures` });
  const viewer = page.getByRole("dialog", { name: "Image" });
  for (const [width, height, scheme] of [[1440, 900, "dark"], [390, 844, "light"]] as const) {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme: scheme });
    await page.reload();
    for (const [at, paged] of [[0, false], [1, true]] as const) {
      const message = page.locator("article.message.user").nth(at);
      await message.scrollIntoViewIfNeeded();
      const thumbnail = message.getByRole("button", { name: "Open image" }).first();
      await browserExpect.poll(() => message.getByRole("img", { name: "Image" }).evaluateAll((imgs: HTMLImageElement[]) => imgs.every((img) => img.complete && img.naturalWidth > 0))).toBe(true);
      await browserExpect(thumbnail).toHaveAttribute("data-loaded", "true");
      const tall = () => message.evaluate((el) => el.getBoundingClientRect().height);
      const before = await tall();
      await thumbnail.click();
      await browserExpect(viewer).toBeVisible();
      expect(await tall()).toBe(before);
      // Not inside the message: as the last child of its `.markdown` it gave the text back a bottom margin.
      await browserExpect(message.locator("[data-lightbox]")).toHaveCount(0);
      if (paged) {
        await page.getByRole("button", { name: "Next image" }).click();
        await browserExpect(viewer.getByRole("img", { name: "Image 2 of 2" })).toBeVisible();
        expect(await tall()).toBe(before);
      }
      await page.getByRole("button", { name: "Close image" }).click();
      await browserExpect(viewer).toHaveCount(0);
      expect(await tall()).toBe(before);
      // Focus is back on the picture, without a ring: it came back after a click.
      await browserExpect(thumbnail).toBeFocused();
      expect(await thumbnail.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe("none");
    }
  }
  // A ring on keyboard focus, and it takes no room. Safari can match :focus-visible on focus a script
  // gives back after a click (Chromium does not), so a press is dispatched without moving focus, as
  // such a click leaves it: the ring goes, until the keyboard is used again.
  const message = page.locator("article.message.user").first();
  const thumbnail = message.getByRole("button", { name: "Open image" });
  const before = await message.evaluate((el) => el.getBoundingClientRect().height);
  await thumbnail.focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  await browserExpect(thumbnail).toBeFocused();
  const outline = () => thumbnail.evaluate((el) => getComputedStyle(el).outlineStyle);
  expect(await outline()).toBe("solid");
  expect(await message.evaluate((el) => el.getBoundingClientRect().height)).toBe(before);
  await page.evaluate(() => document.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
  expect(await thumbnail.evaluate((el) => el.matches(":focus-visible"))).toBe(true);
  expect(await outline()).toBe("none");
  await page.keyboard.press("Shift");
  expect(await outline()).toBe("none");
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  expect(await outline()).toBe("solid");
});

it("a tooltip opens on keyboard focus and on hover, never on focus handed back after a click (closing the Tasks rail)", async () => {
  const tasks = page.getByRole("button", { name: /^Tasks/ });
  const tooltip = page.getByRole("tooltip", { name: "Tasks" });
  await tasks.click();
  await browserExpect(page.locator("#tasks-rail")).toHaveAttribute("data-state", "open");
  await page.getByRole("button", { name: "Close tasks" }).click();
  await browserExpect(page.locator("#tasks-rail")).toHaveCount(0);
  // Focus goes back to the button that opened the rail (for the keyboard), with no tooltip on it.
  await browserExpect(tasks).toBeFocused();
  await page.waitForTimeout(800);
  await browserExpect(page.getByRole("tooltip")).toHaveCount(0);
  // Focus from the keyboard shows it.
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  await browserExpect(tasks).toBeFocused();
  await browserExpect(tooltip).toBeVisible();
  // A click elsewhere puts it away; hovering shows it again.
  await page.mouse.click(700, 450);
  await browserExpect(tooltip).toHaveCount(0);
  await tasks.hover();
  await browserExpect(tooltip).toBeVisible();
});

it("shows each monitored login and both windows in the phone drawer", async () => {
  const { SubscriptionProfileMonitor } = await import("../../src/agent/subscription-profiles.js");
  const { profileWebUsage } = await import("../../src/web/usage.js");
  const monitor = new SubscriptionProfileMonitor([
    { name: "Primary", configDir: "/test/primary" }, { name: "Backup", configDir: "/test/backup" },
  ], { read: async (p) => ({ fiveHour: { percent: p.name === "Primary" ? 100 : 12 }, weekly: { percent: 45 } }) });
  await monitor.refresh();
  const usage = await profileWebUsage(monitor)();
  await page.route("**/api/v1/usage*", (route) => route.fulfill({ json: usage }));
  await page.setViewportSize({ width: 375, height: 812 });
  await page.reload();
  await page.getByRole("button", { name: /^Menu/ }).click();
  const card = page.getByRole("region", { name: "Plan usage" });
  await browserExpect(card.getByText("Primary · limit reached")).toBeVisible();
  await browserExpect(card.getByText("Backup · next turn")).toBeVisible();
  await browserExpect(card.getByRole("progressbar")).toHaveCount(4);
  expect(await card.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
});

it("shows the Plan usage card with a named state and a refresh button", async () => {
  const card = page.getByRole("region", { name: /Plan usage/ });
  await browserExpect(card).toContainText("Usage isn't available here.");
  await card.getByRole("button", { name: "Refresh plan usage" }).click();
  await browserExpect(card.getByRole("button", { name: "Refresh plan usage" })).toHaveAttribute("title", /Not updated yet/);
});

it("asks Tomo to compact from the context card, after a confirm; greyed out while tasks run", async () => {
  mockSdk.responseFn = () => "NO_REPLY";
  const button = page.getByRole("button", { name: "Compact context" });
  await browserExpect(button).toBeEnabled();
  watchBus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [{ taskId: "a1", taskType: "local_agent", description: "x", ambient: false, background: true, startedAt: Date.now() }] });
  await browserExpect(page.getByRole("button", { name: "1 task running — wait for it to finish" })).toBeDisabled();
  watchBus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [] });
  await page.getByRole("button", { name: "Compact context" }).click();
  await page.getByRole("button", { name: "Compact", exact: true }).click();
  await browserExpect.poll(() => mockSdk.promptsBySession.length).toBe(1);
  // The turn finished but the mock's context did not drop: reported as unverified, never as "Compacted".
  await browserExpect(page.getByText(/may have skipped/)).toBeVisible();
  await browserExpect(page.getByText("Compacted")).toHaveCount(0);
  expect(mockSdk.promptsBySession[0].sessionKey).toBe("dm:owner");
  expect(JSON.stringify(mockSdk.promptsBySession[0])).toContain("The owner requested a compact from the web UI.");
  expect(provider.delivered).toHaveLength(0);
});

it("refuses a compact request from an earlier daemon epoch (real supervisor epoch check)", async () => {
  const result = await page.evaluate(async () => {
    const headers = { "x-tomo-request": "1" };
    const bootstrap = await (await fetch("/api/v1/bootstrap", { headers })).json();
    const res = await fetch("/api/v1/compact-request", { method: "POST", headers: { ...headers, "content-type": "application/json",
      "x-tomo-csrf": bootstrap.csrfToken, "x-tomo-epoch": crypto.randomUUID() }, body: "{}" });
    return [res.status, (await res.json()).error];
  });
  expect(result).toEqual([409, "epoch_changed"]);
  expect(mockSdk.promptsBySession).toHaveLength(0);
});

it("motion: only what is new rises in (never the history, on load or reload); dots wait for the reply, a skeleton for a slow history; the rail transitions; reduced motion turns it all off", async () => {
  // Every entrance animation the page starts on a message (its row's entrance element, or a streamed block), and every one cut short.
  await page.addInitScript(() => {
    type Seen = { el: Element; text: string };
    const w = window as typeof window & { entrances: Seen[]; cancelled: Seen[] }; w.entrances = []; w.cancelled = [];
    // Both the text at the event and the element are kept: an entrance can start before the bubble's text is in it,
    // so the text is also read again when the test asks (the entrance element is the same one from pending bubble to
    // recorded message). Each event reads as both, so a filter sees what was there then and what is there now.
    const record = (into: Seen[]) => (event: AnimationEvent) => {
      const el = event.target as Element;
      if (event.animationName === "motion-enter" && el.matches("[data-slot=message-entrance], article.message")) into.push({ el, text: el.textContent ?? "" });
    };
    document.addEventListener("animationstart", record(w.entrances), true);
    document.addEventListener("animationcancel", record(w.cancelled), true);
  });
  const entrances = () => page.evaluate(() => (window as typeof window & { entrances: { el: Element; text: string }[] }).entrances.map(({ el, text }) => `${text}\n${el.textContent ?? ""}`));
  const cancelled = () => page.evaluate(() => (window as typeof window & { cancelled: { el: Element; text: string }[] }).cancelled.map(({ el, text }) => `${text}\n${el.textContent ?? ""}`));
  const input = page.getByRole("textbox", { name: "Message Tomo" });
  const dots = page.locator("[data-slot=thinking-dots]");
  mockSdk.responseFn = () => "An old reply.";
  await input.fill("an old question"); await input.press("Enter");
  await browserExpect(page.locator("article.message.assistant").filter({ hasText: "An old reply." }).first()).toBeVisible();
  await browserExpect(page.locator(".feedback .sr-only")).toHaveText(/Completed/);

  // Reloaded: the same two messages are history now, and nothing animates in. A slow read shows the skeleton meanwhile.
  let release!: () => void; const held = new Promise<void>((done) => { release = done; });
  await page.route("**/api/v1/sessions/*/messages*", async (route) => { await held; await route.continue(); });
  await page.reload();
  const skeleton = page.locator("[data-slot=history-skeleton]");
  await browserExpect(skeleton).toBeVisible();
  await browserExpect(skeleton).toHaveCSS("opacity", "1");
  expect(await skeleton.evaluate((el) => getComputedStyle(el).animationName)).toBe("motion-fade");
  await browserExpect(dots).toHaveCount(0);
  release();
  await browserExpect(page.locator("article.message.assistant").filter({ hasText: "An old reply." })).toBeVisible();
  await browserExpect(skeleton).toHaveCount(0);
  await page.unroute("**/api/v1/sessions/*/messages*");
  await page.waitForTimeout(400);
  expect(await entrances()).toEqual([]);
  expect(await page.locator("#conversation .motion-enter").count()).toBe(0);
  // Another conversation and back: both open as history.
  await page.getByRole("button", { name: /^Session/ }).click();
  await page.getByRole("menuitemradio", { name: /Test group/ }).click();
  await browserExpect(page.getByText("A shared group note.", { exact: true })).toBeVisible();
  await browserExpect(page.getByRole("menuitemradio")).toHaveCount(0);
  await page.getByRole("button", { name: /^Session/ }).click();
  await page.getByRole("menuitemradio", { name: /^owner/ }).click();
  await browserExpect(page.locator("article.message.assistant").filter({ hasText: "An old reply." })).toBeVisible();
  await page.waitForTimeout(400);
  expect(await entrances()).toEqual([]);

  // A new message: its bubble rises in, dots hold the reply's place until its first word, then the reply rises in.
  let answer!: (text: string) => void;
  mockSdk.responseFn = () => new Promise<string>((done) => { answer = done; });
  await input.fill("a new question"); await input.press("Enter");
  await browserExpect(page.locator("[data-slot=message-entrance].motion-enter").filter({ hasText: "a new question" })).toBeVisible();
  await browserExpect(dots).toBeVisible();
  await browserExpect(dots).toHaveCSS("opacity", "1");
  expect(await dots.locator("i").first().evaluate((el) => getComputedStyle(el).animationName)).toBe("thinking-dot");
  // The dots sit in the gap under the bubble and take no room of their own: the transcript is as tall as without them, the view still at the end.
  const tall = () => page.getByRole("region", { name: "Conversation history" }).evaluate((el) => el.scrollHeight);
  const withDots = await tall();
  await dots.evaluate((el) => { el.style.display = "none"; });
  expect(await tall()).toBe(withDots);
  await dots.evaluate((el) => { el.style.display = ""; });
  expect(await page.getByRole("region", { name: "Conversation history" }).evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThanOrEqual(2);
  await browserExpect.poll(() => typeof answer).toBe("function");
  answer("A new reply.");
  await browserExpect(page.locator("article.message.assistant").filter({ hasText: "A new reply." }).first()).toBeVisible();
  await browserExpect(dots).toHaveCount(0);
  await browserExpect(page.locator(".feedback .sr-only")).toHaveText(/Completed/);
  // Each rose once and to the end: the bubble is recorded (pending → history) mid-rise, and that must not restart or cut it.
  // So with the reply: its streamed block has risen by the time the recorded message takes over.
  await browserExpect.poll(async () => (await entrances()).filter((text) => text.includes("A new reply.")).length).toBe(1);
  const seen = await entrances();
  expect(seen.filter((text) => text.includes("a new question"))).toHaveLength(1);
  expect(seen.filter((text) => text.includes("an old question") || text.includes("An old reply."))).toEqual([]);
  await page.waitForTimeout(500);
  expect(await cancelled()).toEqual([]);
  // The entrance class is gone once it has played, so showing the page again cannot replay it.
  await browserExpect(page.locator("#conversation .motion-enter")).toHaveCount(0);

  // Wide screens: the rail slides in and out at its full width beside the chat, and the chat gives up and takes
  // back exactly what is on screen: never an empty column, and no jump at the end.
  const tasks = page.getByRole("button", { name: /^Tasks/ });
  const opening = await slideFrames(page, "main#conversation", "#tasks-rail", () => tasks.click());
  await browserExpect(page.locator("#tasks-rail")).toHaveAttribute("data-state", "open");
  const full = (await page.locator("#tasks-rail").boundingBox())!.width;
  expectSlide(opening, full, "in");
  const closing = await slideFrames(page, "main#conversation", "#tasks-rail", () => page.getByRole("button", { name: "Close tasks" }).click());
  expectSlide(closing, full, "out");
  await browserExpect(page.locator("#tasks-rail")).toHaveCount(0);

  // Reduced motion: no animation or transition runs; a new bubble is simply there, and the dots are still.
  await page.emulateMedia({ reducedMotion: "reduce" });
  const style = await page.evaluate(() => {
    const el = document.createElement("div"); el.className = "motion-enter transition-colors"; document.body.append(el);
    const cs = getComputedStyle(el); const out = [cs.animationName, cs.transitionDuration]; el.remove(); return out;
  });
  expect(style).toEqual(["none", "0s"]);
  mockSdk.responseFn = () => new Promise<string>((done) => { answer = done; });
  await input.fill("a calm question"); await input.press("Enter");
  const calm = page.locator("article.message.user").filter({ hasText: "a calm question" });
  await browserExpect(calm).toBeVisible();
  // The bubble is swapped (pending → recorded) right about now, so the element a locator resolved can be detached
  // before evaluate runs (closest() then finds no wrapper). Retry only that case; the first reading of a connected
  // element is the one asserted. (A rise that ran and ended is caught by the entrance log below.)
  const firstConnected = async <T>(read: () => Promise<T | "detached">): Promise<T> => {
    let value: T | "detached" = "detached";
    await browserExpect.poll(async () => (value = await read()) !== "detached").toBe(true);
    return value as T;
  };
  expect(await firstConnected(() => calm.evaluate((el) => {
    if (!el.isConnected) return "detached" as const;
    const wrapper = el.closest("[data-slot=message-entrance]");
    return wrapper ? getComputedStyle(wrapper).animationName : "no entrance wrapper";
  }))).toBe("none");
  await browserExpect(dots).toBeVisible();
  expect(await firstConnected(() => dots.evaluate((el) => {
    if (!el.isConnected) return "detached" as const;
    const dot = el.querySelector("i");
    return dot ? [getComputedStyle(el).animationName, getComputedStyle(dot).animationName] : ["no dot"];
  }))).toEqual(["none", "none"]);
  answer("A calm reply.");
  await browserExpect(page.locator("article.message.assistant").filter({ hasText: "A calm reply." }).first()).toBeVisible();
  expect((await entrances()).filter((text) => text.includes("calm"))).toEqual([]);
});

it("a picture the agent sends (MEDIA:<path>) shows as a thumbnail by id, never as its path; an unfiled one is a placeholder", async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(resolve(tmpdir(), "tomo-e2e-out-"));
  const file = resolve(dir, "gap.png");
  writeFileSync(file, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
  new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath }).append("dm:owner",
    { role: "assistant", channel: "imessage", timestamp: Date.now() - 1_000, content: "From before:\nMEDIA:/tmp/long-gone.jpg" });
  mockSdk.responseFn = () => `Here is the gap.\nMEDIA:${file}`;
  await page.reload();
  await browserExpect(page.getByText("Image (no longer available)")).toBeVisible();
  await page.getByRole("textbox", { name: "Message Tomo" }).fill("Show me the gap");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const image = page.locator("article.message.assistant").filter({ hasText: "Here is the gap." }).getByRole("img", { name: "Image" });
  await browserExpect.poll(() => image.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth).catch(() => 0)).toBe(1);
  expect(await image.evaluate((el: HTMLImageElement) => new URL(el.src).pathname)).toMatch(/\/outgoing\/[a-f0-9]{32}$/);
  // Recorded and reloaded: the same picture, from the store (the source can go).
  const { rmSync } = await import("node:fs");
  rmSync(dir, { recursive: true, force: true });
  await page.reload();
  const recorded = page.locator("article.message.assistant").filter({ hasText: "Here is the gap." }).getByRole("img", { name: "Image" });
  await browserExpect.poll(() => recorded.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth).catch(() => 0)).toBe(1);
  await browserExpect(page.locator("main")).not.toContainText("MEDIA:");
  expect(await page.content()).not.toContain("gap.png");
  expect(await page.content()).not.toContain("long-gone");
});

it("a non-image file the agent sends (MEDIA:<path>.md) is a card with name and size: Download hands over its bytes, Preview renders its Markdown; kept on reload", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(resolve(tmpdir(), "tomo-e2e-file-"));
  const file = resolve(dir, "pr636-review.md");
  const text = "# Review\n\n- P2: timestamps <b>unchecked</b>\n";
  writeFileSync(file, text);
  mockSdk.responseFn = () => `The review:\nMEDIA:${file}`;
  await page.getByRole("textbox", { name: "Message Tomo" }).fill("send me the review");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const reply = page.locator("article.message.assistant").filter({ hasText: "The review:" });
  const card = reply.getByRole("group", { name: `File pr636-review.md, ${Buffer.byteLength(text)} B` });
  await browserExpect(card).toBeVisible();
  const [download] = await Promise.all([page.waitForEvent("download"), card.getByRole("button", { name: "Download pr636-review.md" }).click()]);
  expect(download.suggestedFilename()).toBe("pr636-review.md");
  expect(readFileSync((await download.path())!, "utf8")).toBe(text);
  await card.getByRole("button", { name: "Preview pr636-review.md" }).click();
  const preview = page.getByRole("dialog", { name: "Preview pr636-review.md" });
  // Markdown rendered as a chat message is: no raw HTML.
  await browserExpect(preview.locator("h1")).toHaveText("Review");
  await browserExpect(preview.locator("li")).toContainText("P2: timestamps");
  await browserExpect(preview.locator("b")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await browserExpect(preview).toHaveCount(0);
  // Recorded and reloaded: the same card, from the store (the source can go); never the path.
  rmSync(dir, { recursive: true, force: true });
  await page.reload();
  await browserExpect(page.locator("article.message.assistant").filter({ hasText: "The review:" }).getByRole("group", { name: /^File pr636-review\.md/ })).toBeVisible();
  await browserExpect(page.locator("main")).not.toContainText("MEDIA:");
  expect(await page.content()).not.toContain(dir);
});

it("a file the owner sent from Telegram opens in place: Markdown rendered, a log as plain text; another path is refused", async () => {
  const { buildFilePath, formatFileMarker } = await import("../../src/channels/fileStore.js");
  const save = (filename: string, text: string) => {
    const path = buildFilePath(mockConfig.workspaceDir, "text/plain", { sessionKey: "telegram_test-owner", filename }).fullPath;
    mkdirSync(resolve(path, ".."), { recursive: true });
    writeFileSync(path, text);
    return { filename, mimeType: "text/plain", byteSize: Buffer.byteLength(text), status: "saved" as const, savedPath: path };
  };
  const md = save("trip-plan.md", "# Trip\n\n| Day | Where |\n|---|---|\n| 1 | Kyoto |\n");
  const log = save("build.log", "line 1 <i>x</i>\nline 2\n");
  new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath }).append("dm:owner",
    { role: "user", channel: "telegram", timestamp: Date.now() - 1_000, content: `${formatFileMarker([md, log])} two files` });
  await page.reload();
  const message = page.locator("article.message").filter({ hasText: "two files" });
  await message.getByRole("button", { name: "Preview trip-plan.md" }).click();
  const preview = page.getByRole("dialog", { name: "Preview trip-plan.md" });
  await browserExpect(preview.locator("h1")).toHaveText("Trip");
  await browserExpect(preview.locator("td").last()).toHaveText("Kyoto");
  await page.keyboard.press("Escape");
  await browserExpect(preview).toHaveCount(0);
  await message.getByRole("button", { name: "Preview build.log" }).click();
  const text = page.getByRole("dialog", { name: "Preview build.log" });
  await browserExpect(text.locator("pre")).toHaveText("line 1 <i>x</i>\nline 2");
  await browserExpect(text.locator("i")).toHaveCount(0);
  await page.keyboard.press("Escape");
  // The route serves only what a history page named, and never to a page without the API header.
  const answer = await page.evaluate(async ({ owner, path }) => {
    const url = (p: string) => `/api/v1/sessions/${owner}/file?path=${encodeURIComponent(p)}`;
    return [(await fetch(url(path), { headers: { "x-tomo-request": "1" } })).status, (await fetch(url("/etc/hosts"), { headers: { "x-tomo-request": "1" } })).status, (await fetch(url(path))).status];
  }, { owner: webSessionId("dm:owner"), path: md.savedPath });
  expect(answer).toEqual([200, 404, 403]);
  await browserExpect(page.locator("main")).not.toContainText("incoming-files");
});

it("a picture the owner's conversation sent on another channel (a Telegram reply) shows on the web too, not as \"no longer available\"", async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(resolve(tmpdir(), "tomo-e2e-mirror-"));
  const file = resolve(dir, "after.png");
  writeFileSync(file, solidPng(4, 4));
  mockSdk.responseFn = () => `Before and after:\nMEDIA:${file}`;
  await provider.simulateMessage(makeMsg({ chatId: "test-owner", senderName: "Owner", text: "Show me the UI change" }));
  await drainQueue(agent);
  expect(provider.delivered.some((message) => message.photo === file)).toBe(true);
  await page.reload();
  const image = page.locator("article.message.assistant").filter({ hasText: "Before and after:" }).getByRole("img", { name: "Image" });
  await browserExpect.poll(() => image.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth).catch(() => 0)).toBe(4);
  await browserExpect(page.getByText("Image (no longer available)")).toHaveCount(0);
  expect(await page.content()).not.toContain(dir);
});

it("the tray survives a reload: finished uploads come back (thumbnail and all) and ride the next message to the model", async () => {
  mockSdk.responseFn = () => "Got both screenshots.";
  await page.locator("input[type=file]").setInputFiles([
    { name: "normal.png", mimeType: "image/png", buffer: solidPng(3, 3) },
    { name: "typing.png", mimeType: "image/png", buffer: solidPng(3, 3) }]);
  const tray = page.getByRole("list", { name: "Attachments" });
  await browserExpect(tray.getByRole("listitem", { name: /attached$/ })).toHaveCount(2);
  // iPad Safari reloads a backgrounded tab: the tray must come back with the uploads still staged.
  await page.reload();
  await browserExpect(page.getByText("Connected", { exact: true })).toBeVisible();
  await browserExpect(tray.getByRole("listitem", { name: "normal.png, attached" })).toBeVisible();
  await browserExpect(tray.getByRole("listitem", { name: "typing.png, attached" })).toBeVisible();
  await browserExpect.poll(() => tray.locator("img").first().evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth).catch(() => 0)).toBe(3);
  await page.getByRole("textbox", { name: "Message Tomo" }).fill("截图有收到吗？");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await browserExpect(page.locator(".message.assistant .markdown").last()).toHaveText("Got both screenshots.");
  const blocks = mockSdk.userContents.at(-1) as Array<{ type: string }>;
  expect(blocks.filter((block) => block.type === "image")).toHaveLength(2);
  expect(readdirSync(uploadsDir(mockConfig.tomoHome))).toEqual([]);
  // Sent: nothing comes back on the next reload.
  await page.reload();
  await browserExpect(page.getByText("Connected", { exact: true })).toBeVisible();
  await browserExpect(tray).toHaveCount(0);
});

it("after a reload, Send waits for the tray to come back; a read that errs (or a send still filing it) shows as failed with Retry, never silently dropped", async () => {
  await page.locator("input[type=file]").setInputFiles([{ name: "slow.png", mimeType: "image/png", buffer: solidPng(2, 2) }]);
  const tray = page.getByRole("list", { name: "Attachments" });
  await browserExpect(tray.getByRole("listitem", { name: "slow.png, attached" })).toBeVisible();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let mode: "fail" | "hold" = "fail";
  await page.route(/\/api\/v1\/uploads\/[a-f0-9]{32}$/, async (route) => {
    if (mode === "fail") { await route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "upload_claimed" }) }); return; }
    await held; await route.continue();
  });
  const send = page.getByRole("button", { name: "Send", exact: true });
  // The read errs: the item stays, failed, and Send stays off with text typed.
  await page.reload();
  await browserExpect(page.getByText("Connected", { exact: true })).toBeVisible();
  await browserExpect(tray.getByRole("listitem", { name: "slow.png, upload failed" })).toBeVisible();
  await page.getByRole("textbox", { name: "Message Tomo" }).fill("with the picture");
  await browserExpect(send).toBeDisabled();
  // Kept across another reload too; this time the read is slow: shown as uploading, Send still off.
  mode = "hold";
  await page.reload();
  await browserExpect(page.getByText("Connected", { exact: true })).toBeVisible();
  await browserExpect(tray.getByRole("listitem", { name: /^slow\.png, uploading/ })).toBeVisible();
  await page.getByRole("textbox", { name: "Message Tomo" }).fill("with the picture");
  await browserExpect(send).toBeDisabled();
  release();
  await browserExpect(tray.getByRole("listitem", { name: "slow.png, attached" })).toBeVisible();
  await browserExpect(send).toBeEnabled();
});

it("a kept upload the server no longer has (sent elsewhere, expired) is dropped on reload, not offered", async () => {
  await page.locator("input[type=file]").setInputFiles([{ name: "gone.png", mimeType: "image/png", buffer: solidPng(2, 2) }]);
  const tray = page.getByRole("list", { name: "Attachments" });
  await browserExpect(tray.getByRole("listitem", { name: "gone.png, attached" })).toBeVisible();
  // Gone for good (as when it expires or another send took it): the server records it, and the page drops it.
  const { discardUpload } = await import("../../src/web/uploads.js");
  for (const name of readdirSync(uploadsDir(mockConfig.tomoHome))) discardUpload(uploadsDir(mockConfig.tomoHome), name.split(".")[0]);
  await page.reload();
  await browserExpect(page.getByText("Connected", { exact: true })).toBeVisible();
  await page.waitForTimeout(300);
  await browserExpect(tray).toHaveCount(0);
});

it("calls the agent by its IDENTITY.md name (re-read on edit); the product keeps its own name", async () => {
  mkdirSync(mockConfig.workspaceDir, { recursive: true });
  writeFileSync(resolve(mockConfig.workspaceDir, "IDENTITY.md"), "# IDENTITY.md - Who Am I?\n\n- **Name:** Claw\n- **Vibe:** direct\n");
  new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath }).append("dm:owner", { role: "assistant", channel: "web", content: "Hello there.", timestamp: Date.now() });
  await page.reload();
  await browserExpect(page.getByRole("textbox", { name: "Message Claw" })).toBeVisible();
  await browserExpect(page.locator("article.message.assistant").first()).toContainText("Claw");
  await browserExpect(page.locator("article.message.assistant").first()).not.toContainText("Tomo");
  await browserExpect(page.getByRole("link", { name: "Tomo home" })).toBeVisible();
  expect(await page.title()).toMatch(/Tomo/i);
  writeFileSync(resolve(mockConfig.workspaceDir, "IDENTITY.md"), "- **Name:** Pixel\n");
  const { utimesSync } = await import("node:fs");
  utimesSync(resolve(mockConfig.workspaceDir, "IDENTITY.md"), new Date(), new Date(Date.now() + 5_000));
  await page.reload();
  await browserExpect(page.getByRole("textbox", { name: "Message Pixel" })).toBeVisible();
  const { rmSync } = await import("node:fs");
  rmSync(resolve(mockConfig.workspaceDir, "IDENTITY.md"), { force: true });
});

it("Tomo's own tools read as cards with raw data; a long pane's copy button without a clipboard selects all of it", async () => {
  const store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
  store.setSdkSessionId("dm:owner", "sdk-activity");
  const t = Date.now() - 60_000;
  store.append("dm:owner", { role: "user", channel: "web", content: "Start the cards task.", timestamp: t });
  store.append("dm:owner", { role: "assistant", channel: "web", content: "Started.", timestamp: t + 5_000 });
  const line = (type: string, ms: number, content: unknown[]) => JSON.stringify({ type, isSidechain: false, timestamp: new Date(ms).toISOString(), message: { role: type, content } }) + "\n";
  const long = Array.from({ length: 60 }, (_, i) => `line ${i} of a long file`).join("\n");
  mkdirSync(mockConfig.sdkSessionsDir, { recursive: true });
  writeFileSync(resolve(mockConfig.sdkSessionsDir, "sdk-activity.jsonl"),
    line("user", t + 100, [{ type: "text", text: "Start the cards task." }]) +
    line("assistant", t + 1_000, [{ type: "tool_use", id: "a1", name: "mcp__tomo-internal__task_spawn", input: { title: "Cards", brief: "Build the cards" } }]) +
    line("user", t + 1_100, [{ type: "tool_result", tool_use_id: "a1", content: "Started s12 (active). Its messages show as [s12 · Cards]." }]) +
    line("assistant", t + 2_000, [{ type: "tool_use", id: "a2", name: "Read", input: { file_path: "/repo/long.txt" } }]) +
    line("user", t + 2_100, [{ type: "tool_result", tool_use_id: "a2", content: long }]));
  await page.reload();
  const history = page.getByLabel("Conversation history");
  // task_spawn is a card (it splits the run, so the Read is its own line); raw data behind its {} button.
  const card = history.getByRole("group", { name: /Started a task/ });
  await browserExpect(card).toContainText("Cards");
  await browserExpect(card).toContainText("Build the cards");
  expect(await history.textContent()).not.toContain("mcp__tomo-internal");
  // The {} button: out of sight until the card is hovered or the button has keyboard focus.
  const raw = card.getByRole("button", { name: "Raw data" });
  const opacity = () => raw.evaluate((el) => getComputedStyle(el).opacity);
  await page.mouse.move(0, 0);
  await browserExpect.poll(opacity).toBe("0");
  await card.hover();
  await browserExpect.poll(opacity).toBe("1");
  await page.mouse.move(0, 0);
  await browserExpect.poll(opacity).toBe("0");
  await raw.focus();
  await browserExpect.poll(opacity).toBe("1");
  await raw.blur();
  // A touch screen has no hover: there it is always shown.
  const touch = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  await touch.goto(`${url}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}`);
  const touchRaw = touch.getByLabel("Conversation history").getByRole("group", { name: /Started a task/ }).getByRole("button", { name: "Raw data" });
  await browserExpect.poll(() => touchRaw.evaluate((el) => getComputedStyle(el).opacity)).toBe("1");
  await touch.close();
  await raw.click();
  await browserExpect(card.locator("[data-slot=activity-raw]")).toContainText("mcp__tomo-internal__task_spawn");
  await browserExpect(card.locator("[data-slot=activity-raw]")).toContainText("Started s12 (active).");
  await history.getByRole("button", { name: /Read \/repo\/long\.txt/ }).click();
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true }));
  await history.getByRole("button", { name: "Copy Output" }).last().click();
  await browserExpect.poll(() => page.evaluate(() => window.getSelection()?.toString() ?? "")).toContain("line 59 of a long file");
});

it("a message's quiet time and channel show on a touch screen when the message is tapped", async () => {
  const store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
  const t = Date.now() - 60_000;
  store.append("dm:owner", { role: "user", channel: "web", content: "Is the gate code still 4321?", timestamp: t });
  store.append("dm:owner", { role: "assistant", channel: "web", content: "Yes, unchanged since spring.", timestamp: t + 5_000 });
  const touch = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  await touch.goto(`${url}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}`);
  const reply = touch.locator("article.message.assistant").filter({ hasText: "Yes, unchanged since spring." });
  const quietTime = reply.locator("time[data-quiet]");
  const opacity = () => quietTime.evaluate((el) => getComputedStyle(el).opacity);
  await browserExpect.poll(opacity).toBe("0");
  await reply.getByText("Yes, unchanged since spring.").tap();
  await browserExpect.poll(opacity).toBe("1");
  // Tapping elsewhere puts it away again.
  await touch.locator("article.message.user").filter({ hasText: "gate code" }).getByText("Is the gate code").tap();
  await browserExpect.poll(opacity).toBe("0");
  await touch.close();
});

it("shows a turn's tool calls inline, folded, between the messages; INPUT/OUTPUT open on demand", async () => {
  const store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
  store.setSdkSessionId("dm:owner", "sdk-inline");
  const t = Date.now() - 60_000;
  store.append("dm:owner", { role: "user", channel: "web", content: "Check the changelog please.", timestamp: t });
  store.append("dm:owner", { role: "assistant", channel: "web", content: "The changelog is fine.", timestamp: t + 5_000 });
  const line = (type: string, ms: number, content: unknown[]) => JSON.stringify({ type, isSidechain: false, timestamp: new Date(ms).toISOString(), message: { role: type, content } }) + "\n";
  mkdirSync(mockConfig.sdkSessionsDir, { recursive: true });
  writeFileSync(resolve(mockConfig.sdkSessionsDir, "sdk-inline.jsonl"),
    line("user", t + 100, [{ type: "text", text: "Check the changelog please." }]) +
    line("assistant", t + 1_000, [{ type: "tool_use", id: "c1", name: "Read", input: { file_path: "/repo/CHANGELOG.md" } }]) +
    line("user", t + 1_100, [{ type: "tool_result", tool_use_id: "c1", content: "## 0.12.0 entries" }]) +
    line("assistant", t + 2_000, [{ type: "tool_use", id: "c2", name: "Bash", input: { command: "GH_TOKEN=supersecret gh pr list" } }]) +
    line("user", t + 2_100, [{ type: "tool_result", tool_use_id: "c2", content: "#1 open" }]) +
    line("assistant", t + 3_000, [{ type: "tool_use", id: "c3", name: "Bash", input: { command: "git status", description: "Check the working tree" } }]) +
    line("user", t + 3_100, [{ type: "tool_result", tool_use_id: "c3", content: "clean" }]));
  await page.reload();
  const history = page.getByLabel("Conversation history");
  const summary = history.getByRole("button", { name: "Read a file, ran 2 commands" });
  await browserExpect(summary).toBeVisible();
  // Collapsed by default, between the request and the reply; the reply text is never folded.
  expect(await summary.evaluate((el) => {
    const all = [...document.querySelectorAll("#conversation article, #conversation [data-slot=trace-collapsible]")];
    const index = all.indexOf(el.closest("[data-slot=trace-collapsible]")!);
    return [all[index - 1]?.textContent?.includes("Check the changelog"), all[index + 1]?.textContent?.includes("The changelog is fine.")];
  })).toEqual([true, true]);
  await browserExpect(summary).toHaveAttribute("aria-expanded", "false");
  await browserExpect(history.getByText("## 0.12.0 entries")).toHaveCount(0);
  await summary.click();
  const read = history.getByRole("button", { name: /Read \/repo\/CHANGELOG\.md/ });
  await read.click();
  await browserExpect(history).toContainText("## 0.12.0 entries");
  // The redaction runs on the server: the secret never reaches the page.
  await history.getByRole("button", { name: /gh pr list/ }).click();
  await browserExpect(history).toContainText("GH_TOKEN=•••");
  expect(await page.content()).not.toContain("supersecret");
  // A command the model described is titled by that description; the command itself is inside.
  await browserExpect(history.getByText("git status")).toHaveCount(0);
  // Its title is the model's words, in the text face; a command (no description), a path, stay monospace.
  const titleFont = (name: string | RegExp) => history.getByRole("button", { name }).locator("[data-slot=trace-title]").evaluate((el) => getComputedStyle(el).fontFamily);
  expect(await titleFont("Check the working tree")).not.toMatch(/mono/i);
  expect(await titleFont(/gh pr list/)).toMatch(/mono/i);
  expect(await titleFont(/Read \/repo\/CHANGELOG\.md/)).toMatch(/mono/i);
  await history.getByRole("button", { name: "Check the working tree" }).click();
  await browserExpect(history).toContainText("git status");
  // No separate "Bash · completed" line above the composer.
  watchBus.publish({ type: "tool.end", ts: Date.now(), sessionKey: "dm:owner", tool: "Bash", ok: true } as never);
  await page.waitForTimeout(300);
  await browserExpect(page.getByText("Bash · completed")).toHaveCount(0);
});

it("a jump-to-latest pill: shown a screen up, counts new messages without pulling the reader down, jumps on click", async () => {
  const store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
  const t = Date.now() - 600_000;
  for (let i = 0; i < 40; i++) store.append("dm:owner", { role: i % 2 ? "assistant" : "user", channel: "web", content: `Line ${i}\n\nmore text to make it tall`, timestamp: t + i * 1_000 });
  await page.reload();
  const history = page.getByLabel("Conversation history");
  await browserExpect(history).toContainText("Line 39");
  await browserExpect(page.getByRole("button", { name: /jump to latest/i })).toHaveCount(0);
  // The reader scrolls up (a wheel: the scroller stops following on the reader's own scroll).
  await history.hover();
  await page.mouse.wheel(0, -100_000);
  const pill = page.getByRole("button", { name: "Jump to latest" });
  await browserExpect(pill).toBeVisible();
  const top = await history.evaluate((el) => el.scrollTop);
  store.append("dm:owner", { role: "assistant", channel: "telegram", content: "A new reply arrived.", timestamp: Date.now() });
  watchBus.publish({ type: "transcript", ts: Date.now(), sessionKey: "dm:owner", role: "assistant", channel: "telegram", text: "x" });
  await browserExpect(page.getByRole("button", { name: "1 new message, jump to latest" })).toBeVisible();
  expect(await history.evaluate((el) => el.scrollTop)).toBe(top);
  // A new turn from another channel (a user message: a scroll anchor) does not pull the reader to it either.
  store.append("dm:owner", { role: "user", channel: "telegram", content: "Asked from the phone.", timestamp: Date.now() + 1 });
  watchBus.publish({ type: "transcript", ts: Date.now(), sessionKey: "dm:owner", role: "user", channel: "telegram", text: "x" });
  await browserExpect(page.getByRole("button", { name: "2 new messages, jump to latest" })).toBeVisible();
  await page.waitForTimeout(300);
  expect(await history.evaluate((el) => el.scrollTop)).toBe(top);
  await page.getByRole("button", { name: "2 new messages, jump to latest" }).focus();
  // Its words stay until it is gone (the count clears as soon as the view heads for the end): it never shrinks to its arrow.
  const wide = await page.locator("[data-slot=jump-to-latest]").evaluate((el) => Math.round(el.getBoundingClientRect().width));
  const widths = await frames(page, "[data-slot=jump-to-latest]", "(el) => Math.round(el.getBoundingClientRect().width)", () => page.keyboard.press("Enter"), null);
  const shown = widths.filter((w): w is number => w !== null);
  expect(shown.length).toBeGreaterThan(1);
  expect(Math.min(...shown)).toBe(wide);
  await browserExpect.poll(() => history.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(80);
  await browserExpect(page.getByRole("button", { name: /jump to latest/i })).toHaveCount(0);
  expect(await page.evaluate(() => document.activeElement?.getAttribute("aria-label"))).toBe("Conversation history");
  // A press on the chat's own background, let go elsewhere (outside the chat, as when the pointer leaves the
  // window): no pointerup reaches the chat. That press must not make the next scroll the view makes itself
  // (following the reply) count as the reader's own.
  // (The chat reads a scroll right after a press on its background as a scrollbar drag, and tells the
  // scroller with a wheel event: here a scroll the view makes must send none.)
  const wheels = await history.evaluate(async (el) => {
    el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 7 }));
    document.body.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, pointerId: 7 }));
    let count = 0;
    el.addEventListener("wheel", () => { count++; });
    el.scrollTop -= 40;
    await new Promise((r) => setTimeout(r, 100));
    el.scrollTop += 40;
    await new Promise((r) => setTimeout(r, 100));
    return count;
  });
  expect(wheels).toBe(0);
  // Back at the end, the view follows what arrives.
  store.append("dm:owner", { role: "assistant", channel: "telegram", content: `Followed.\n\n${"A tall reply line.\n\n".repeat(30)}`, timestamp: Date.now() + 2 });
  watchBus.publish({ type: "transcript", ts: Date.now(), sessionKey: "dm:owner", role: "assistant", channel: "telegram", text: "x" });
  await browserExpect(history).toContainText("Followed.");
  await browserExpect.poll(() => history.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(2);
  await browserExpect(page.getByRole("button", { name: /jump to latest/i })).toHaveCount(0);
});

/** A row's top, relative to the conversation's viewport (Infinity for one just replaced, so a poll retries). */
const topOf = (row: ReturnType<Page["locator"]>) => row.evaluate((el) => {
  const view = el.closest("[aria-label='Conversation history']");
  return view ? Math.round(el.getBoundingClientRect().top - view.getBoundingClientRect().top) : Infinity;
});
const tall = (i: number) => `Reply ${i}.\n\n${"A paragraph of the reply, long enough to give the conversation some height on any screen.\n\n".repeat(16)}`;

it("opens at the last turn; a sent message (a tall picture too) is just fully shown, no screen of blank under it, and the reply is followed while the reader stays at the end", async () => {
  const store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
  const t = Date.now() - 600_000;
  for (let i = 0; i < 30; i++) store.append("dm:owner", { role: i % 2 ? "assistant" : "user", channel: "web", content: i % 2 ? tall(i) : `Question ${i}?`, timestamp: t + i * 1_000 });
  await page.addInitScript(() => {
    const w = window as typeof window & { cspViolations: string[] };
    w.cspViolations = [];
    document.addEventListener("securitypolicyviolation", (event) => w.cspViolations.push(event.violatedDirective));
  });
  await page.reload();
  const history = page.getByLabel("Conversation history");
  const last = page.locator("article.message.user").filter({ hasText: "Question 28?" });
  await browserExpect(last).toBeVisible();
  // Not the absolute end: the last question, with its (taller than the screen) answer below it.
  await browserExpect.poll(() => topOf(last)).toBeGreaterThan(40);
  expect(await topOf(last)).toBeLessThan(100);
  expect(await history.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeGreaterThan(100);
  // The previous row peeks in above it.
  expect(await page.locator("article.message.assistant").filter({ hasText: "Reply 27." }).evaluate((el) =>
    el.getBoundingClientRect().bottom > el.closest("[aria-label='Conversation history']")!.getBoundingClientRect().top)).toBe(true);
  // Dragging the scrollbar (a pointer on the viewport itself, then a scroll) lets go of the turn too:
  // a row growing afterwards does not snap the reader back to it.
  await history.evaluate((el) => { el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })); el.scrollTop -= 300; });
  await page.waitForTimeout(200);
  const dragged = await history.evaluate((el) => el.scrollTop);
  await history.evaluate((el) => {
    el.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    const block = document.createElement("div"); block.style.height = "100px"; [...el.querySelectorAll("article.message")].at(-1)!.append(block);
  });
  await page.waitForTimeout(300);
  expect(await history.evaluate((el) => el.scrollTop)).toBe(dragged);

  const gap = () => history.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
  /** How far a row's bottom sits above the viewport's (negative: cut off), and whether its top is in view. */
  const fit = (row: ReturnType<Page["locator"]>) => row.evaluate((el) => {
    // A bubble is replaced when its pending copy becomes the recorded one; a detached one reads as "not fitted yet".
    const scroller = el.closest("[aria-label='Conversation history']");
    if (!scroller) return { below: -1, topIn: false };
    const view = scroller.getBoundingClientRect(), box = el.getBoundingClientRect();
    return { below: Math.round(view.bottom - box.bottom), topIn: box.top >= view.top - 1 };
  });
  const spacer = () => history.evaluate((el) => { const s = el.querySelector<HTMLElement>("[data-message-scroller-spacer]"); return s && !s.hidden ? s.offsetHeight : 0; });

  // Sent from a screen up, with a tall picture and no reply yet: the view goes
  // to the end, just far enough to show the whole message; nothing reserved under it.
  let release!: (text: string) => void;
  mockSdk.responseFn = () => new Promise<string>((r) => { release = r; });
  await page.locator("input[type=file]").setInputFiles([{ name: "tall.png", mimeType: "image/png", buffer: solidPng(200, 900) }]);
  await browserExpect(page.getByRole("listitem", { name: "tall.png, attached" })).toBeVisible();
  await page.getByRole("textbox", { name: "Message Tomo" }).fill("The next question");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const sent = page.locator("article.message.user").filter({ hasText: "The next question" });
  await browserExpect(sent.getByRole("img")).toBeVisible();
  await browserExpect.poll(gap).toBeLessThan(2);
  await browserExpect.poll(async () => { const { below } = await fit(sent); return below >= 0 && below < 60; }).toBe(true);
  expect((await fit(sent)).topIn).toBe(true);
  expect(await spacer()).toBe(0);
  // A picture that loads late (0px, then its height) in the last row: the end stays in view, not cut off.
  await page.route("**/late-picture.png", async (route) => { await new Promise((r) => setTimeout(r, 400)); await route.fulfill({ contentType: "image/png", body: solidPng(200, 600) }); });
  await sent.evaluate((el) => { const img = document.createElement("img"); img.src = "/late-picture.png"; img.style.display = "block"; img.style.maxHeight = "200px"; el.append(img); });
  await browserExpect.poll(() => sent.evaluate((el) => el.querySelector<HTMLImageElement>("img[src='/late-picture.png']")!.offsetHeight)).toBe(200);
  await browserExpect.poll(gap).toBeLessThan(2);
  await browserExpect.poll(async () => (await fit(sent)).below).toBeGreaterThanOrEqual(0);
  // A short answer: right under the question, and the view ends at it.
  release("A short answer.\n\nIn two paragraphs.");
  const reply = page.locator("article.message.assistant").filter({ hasText: "In two paragraphs." });
  await browserExpect(reply).toBeVisible();
  await browserExpect.poll(gap).toBeLessThan(2);
  await browserExpect.poll(async () => { const { below } = await fit(reply); return below >= 0 && below < 60; }).toBe(true); // Once it has glided there.
  expect(await spacer()).toBe(0);

  // A reply that streams past the screen: the view follows its end, block by block.
  mockSdk.responseFn = () => new Promise<string>((r) => { release = r; });
  await page.getByRole("textbox", { name: "Message Tomo" }).fill("Now a long one");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await browserExpect(page.locator("article.message.user").filter({ hasText: "Now a long one" })).toBeVisible();
  await browserExpect.poll(gap).toBeLessThan(2);
  const sdk = mockSdk.queryControllers.at(-1)!;
  for (const i of [100, 101, 102]) {
    sdk.pushEvent({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: tall(i) }] } });
    await browserExpect(history).toContainText(`Reply ${i}.`);
    await browserExpect.poll(gap).toBeLessThan(2);
  }
  // The reader scrolls up (past the start of the reply): what streams in next leaves them there, and the pill offers the way back.
  await history.hover();
  await page.mouse.wheel(0, -8_000);
  await page.waitForTimeout(300);
  const reading = await history.evaluate((el) => el.scrollTop);
  sdk.pushEvent({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: tall(103) }] } });
  await browserExpect(history).toContainText("Reply 103.");
  await page.waitForTimeout(300);
  expect(await history.evaluate((el) => el.scrollTop)).toBe(reading);
  expect(await gap()).toBeGreaterThan(400);
  await browserExpect(page.getByRole("button", { name: /jump to latest/i })).toBeVisible();
  release("The end of it.");
  await browserExpect(page.locator("article.message.assistant").filter({ hasText: "The end of it." })).toBeVisible();
  await page.waitForTimeout(300);
  expect(await history.evaluate((el) => el.scrollTop)).toBe(reading);
  await page.getByRole("button", { name: /jump to latest/i }).click();
  await browserExpect.poll(gap).toBeLessThan(2);
  // The scroller sets its spacer through the DOM: no <style> element, nothing the CSP refused.
  expect(await page.evaluate(() => [document.querySelectorAll("style").length, (window as typeof window & { cspViolations: string[] }).cspViolations])).toEqual([0, []]);
});

// (The same-day case is the first half of the next test.)
it("Load earlier does not move the first shown message when the earlier page ends on an earlier day (day dividers never sit at a row's top)", async () => {
  // The earlier page's messages are a day older than the first page's.
  const olderDay = 86_400_000;
  const store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
  const t = Date.now() - 600_000;
  // The first page shows messages 30..129; "Load earlier" brings 0..29.
  for (let i = 0; i < 130; i++) store.append("dm:owner", { role: i % 2 ? "assistant" : "user", channel: "web", content: `Message ${i}\n\nwith a second paragraph`, timestamp: t + i * 1_000 - (i < 30 ? olderDay : 0) });
  await page.reload();
  const history = page.getByLabel("Conversation history");
  const earlier = page.getByRole("button", { name: "Load earlier messages" });
  await browserExpect(earlier).toBeVisible();
  await history.hover();
  await browserExpect.poll(async () => { await page.mouse.wheel(0, -20_000); return history.evaluate((el) => el.scrollTop); }).toBe(0);
  const article = history.locator("article.message").filter({ hasText: /^.*Message 30\b/ }).first();
  const top = () => article.evaluate((el) => Math.round(el.getBoundingClientRect().top));
  const before = await top();
  await earlier.click();
  await browserExpect(history).toContainText("Message 0");
  await page.waitForTimeout(300);
  expect(Math.abs(await top() - before)).toBeLessThanOrEqual(1);
});

it("Tomo's silence first on the page, from an earlier day, announces no day: one divider, the shown message's", async () => {
  const store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
  const now = Date.now();
  store.append("dm:owner", { role: "assistant", channel: "imessage", content: "NO_REPLY", timestamp: now - 3 * 86_400_000 });
  store.append("dm:owner", { role: "user", channel: "imessage", content: "Morning", timestamp: now - 60_000 });
  await page.reload();
  const history = page.getByLabel("Conversation history");
  await browserExpect(history).toContainText("Morning");
  await browserExpect(history.getByRole("separator")).toHaveCount(1);
  await browserExpect(history.getByRole("separator")).toHaveAttribute("aria-label", "Today");
});

it("Load earlier keeps the reader's place, and a row growing above the view does not move it", async () => {
  const store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
  const t = Date.now() - 600_000;
  for (let i = 0; i < 130; i++) store.append("dm:owner", { role: i % 2 ? "assistant" : "user", channel: "web", content: `Message ${i}\n\nwith a second paragraph`, timestamp: t + i * 1_000 });
  await page.reload();
  const history = page.getByLabel("Conversation history");
  const earlier = page.getByRole("button", { name: "Load earlier messages" });
  await browserExpect(earlier).toBeVisible();
  await history.hover();
  await browserExpect.poll(async () => { await page.mouse.wheel(0, -20_000); return history.evaluate((el) => el.scrollTop); }).toBe(0);
  const firstRow = () => history.evaluate((el) => {
    const view = el.getBoundingClientRect();
    const row = [...el.querySelectorAll<HTMLElement>("[data-message-id]")].find((r) => r.getBoundingClientRect().bottom > view.top)!;
    return { id: row.dataset.messageId!, top: Math.round(row.getBoundingClientRect().top - view.top) };
  });
  const before = await firstRow();
  await earlier.click();
  await browserExpect(history).toContainText("Message 0");
  await page.waitForTimeout(300);
  const row = history.locator(`[data-message-id="${before.id}"]`);
  expect(Math.abs(await topOf(row) - before.top)).toBeLessThanOrEqual(1);
  // A picture loading (here: a row growing by 400px) above the view leaves the reader where they are.
  const reading = await firstRow();
  await history.evaluate((el) => {
    const view = el.getBoundingClientRect();
    const above = [...el.querySelectorAll("article.message")].filter((a) => a.getBoundingClientRect().bottom < view.top).at(-1)!;
    const block = document.createElement("div"); block.style.height = "400px"; above.append(block);
  });
  await page.waitForTimeout(300);
  expect(Math.abs(await topOf(history.locator(`[data-message-id="${reading.id}"]`)) - reading.top)).toBeLessThanOrEqual(1);
});

it("a reply's quote jumps to the quoted message far up and flashes it; focus stays in the conversation", async () => {
  const store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
  const t = Date.now() - 600_000;
  store.append("dm:owner", { role: "assistant", channel: "imessage", content: "The original note, far up.", timestamp: t });
  for (let i = 1; i < 40; i++) store.append("dm:owner", { role: i % 2 ? "user" : "assistant", channel: "web", content: `Line ${i}\n\nmore text to make it tall`, timestamp: t + i * 1_000 });
  store.append("dm:owner", { role: "user", channel: "imessage", content: '[replying to: "The original note, far up."] this one', timestamp: t + 50_000 });
  await page.reload();
  const original = page.locator("article.message.assistant").filter({ hasText: "The original note, far up." });
  await browserExpect(page.getByText("this one", { exact: true })).toBeVisible();
  await browserExpect(original).not.toBeInViewport();
  await page.getByRole("button", { name: /Replying to/ }).click();
  await browserExpect(original).toBeInViewport();
  await browserExpect(original).toHaveClass(/flash-message/);
  expect(await page.evaluate(() => !!document.activeElement?.closest("[aria-label='Conversation history']"))).toBe(true);
});

it("attaches images by button, drop and paste; shows the tray with ×; sends an image alone; it reaches the model and incoming-images", async () => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  mockSdk.responseFn = () => "Got the picture.";
  await page.locator("input[type=file]").setInputFiles([{ name: "one.png", mimeType: "image/png", buffer: png }]);
  const tray = page.getByRole("list", { name: "Attachments" });
  await browserExpect(tray.getByRole("listitem", { name: "one.png, attached" })).toBeVisible();
  // Drag files over the chat: "Drop to attach"; dropping adds them.
  const drop = async (type: "dragenter" | "drop") => page.locator("#conversation").evaluate((el, [kind, b64]) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const data = new DataTransfer();
    data.items.add(new File([bytes], "two.png", { type: "image/png" }));
    el.dispatchEvent(new DragEvent(kind, { dataTransfer: data, bubbles: true, cancelable: true }));
  }, [type, png.toString("base64")] as const);
  await drop("dragenter");
  await browserExpect(page.getByText("Drop to attach")).toBeVisible();
  await drop("drop");
  await browserExpect(page.getByText("Drop to attach")).toHaveCount(0);
  await browserExpect(tray.getByRole("listitem", { name: "two.png, attached" })).toBeVisible();
  // Paste an image into the composer.
  await page.getByRole("textbox", { name: "Message Tomo" }).evaluate((el, b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const data = new DataTransfer();
    data.items.add(new File([bytes], "three.png", { type: "image/png" }));
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, png.toString("base64"));
  await browserExpect(tray.getByRole("listitem")).toHaveCount(3);
  await tray.getByRole("button", { name: "Remove three.png" }).click();
  await browserExpect(tray.getByRole("listitem")).toHaveCount(2);
  // A fake image (an SVG named .png) is never shown as one: the server decides by its bytes, so it becomes a plain file chip.
  await page.locator("input[type=file]").setInputFiles([{ name: "evil.png", mimeType: "image/png", buffer: Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>") }]);
  const evil = tray.getByRole("listitem", { name: "evil.png, attached" });
  await browserExpect(evil).toHaveAttribute("data-kind", "file");
  await browserExpect(evil.locator("img")).toHaveCount(0);
  await tray.getByRole("button", { name: "Remove evil.png" }).click();
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await browserExpect(page.locator(".message.assistant .markdown").last()).toHaveText("Got the picture.");
  await browserExpect(tray).toHaveCount(0);
  const blocks = mockSdk.userContents.at(-1) as Array<{ type: string }>;
  expect(blocks.filter((block) => block.type === "image")).toHaveLength(2);
  const { readdirSync } = await import("node:fs");
  const filed = readdirSync(resolve(mockConfig.workspaceDir, "memory", "incoming-images"), { recursive: true }).map(String).filter((name) => name.endsWith(".png"));
  expect(filed.filter((name) => /_web_owner_/.test(name))).toHaveLength(2);
  expect(readdirSync(uploadsDir(mockConfig.tomoHome))).toEqual([]);
  // Recorded: the bubble shows thumbnails, not the path.
  await page.reload();
  await browserExpect(page.locator(".message.user").last().getByRole("img", { name: "Image" })).toHaveCount(2);
  await browserExpect(page.locator("main")).not.toContainText("incoming-images");
});

it("attaches any file with \"+\": a .md shows as a chip, is sent, and the bubble shows a file card — filed like iMessage's, card kept on reload", async () => {
  mockSdk.responseFn = () => "Read your notes.";
  const md = Buffer.from("# Notes\n\nhello\n");
  const plus = page.getByRole("button", { name: "Attach files" });
  await browserExpect(plus).toBeEnabled();
  // The picker takes any file (no accept filter).
  expect(await page.locator("input[type=file]").getAttribute("accept")).toBeNull();
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), plus.click()]);
  await chooser.setFiles([{ name: "notes.md", mimeType: "text/markdown", buffer: md }]);
  const tray = page.getByRole("list", { name: "Attachments" });
  const chip = tray.getByRole("listitem", { name: "notes.md, attached" });
  await browserExpect(chip).toHaveAttribute("data-kind", "file");
  await browserExpect(chip).toContainText("notes.md");
  await browserExpect(chip).toContainText(`${md.length} B`);
  await browserExpect(chip.getByRole("button", { name: "Remove notes.md" })).toBeVisible();
  await page.getByRole("textbox", { name: "Message Tomo" }).fill("see attached");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await browserExpect(page.locator(".message.assistant .markdown").last()).toHaveText("Read your notes.");
  await browserExpect(tray).toHaveCount(0);
  const card = page.locator(".message.user").last().getByRole("group", { name: `File notes.md, ${md.length} B` });
  await browserExpect(card).toBeVisible();
  // What the agent got: the shared inbound-file marker, the path under incoming-files, no bytes.
  const sent = JSON.stringify(mockSdk.userContents.at(-1));
  const { readdirSync, readFileSync: read } = await import("node:fs");
  const filed = readdirSync(resolve(mockConfig.workspaceDir, "memory", "incoming-files"), { recursive: true }).map(String).filter((name) => name.endsWith("_web_owner_notes.md"));
  expect(filed).toHaveLength(1);
  expect(filed[0]).toMatch(/^\d{4}-\d{2}-\d{2}\/\d{6}_web_owner_notes\.md$/);
  const path = resolve(mockConfig.workspaceDir, "memory", "incoming-files", filed[0]);
  expect(read(path).equals(md)).toBe(true);
  expect(sent).toContain(`[Sent a file: notes.md (text/markdown, ${md.length} B) saved to ${path}. Contents not attached to this message — open the path if you need them.] see attached`);
  expect(readdirSync(uploadsDir(mockConfig.tomoHome))).toEqual([]);
  // Recorded: after a reload the card comes back from the transcript; the path is never shown.
  await page.reload();
  await browserExpect(page.locator(".message.user").last().getByRole("group", { name: `File notes.md, ${md.length} B` })).toBeVisible();
  await browserExpect(page.locator("main")).not.toContainText("incoming-files");
});

it("an image pasted while a message is sending stays in the tray for the next one", async () => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  mockSdk.responseFn = () => "Seen.";
  const tray = page.getByRole("list", { name: "Attachments" });
  await page.locator("input[type=file]").setInputFiles([{ name: "first.png", mimeType: "image/png", buffer: png }]);
  await browserExpect(tray.getByRole("listitem", { name: "first.png, attached" })).toBeVisible();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let sentBody = "";
  await page.route("**/api/v1/messages", async (route) => {
    sentBody = route.request().postData() ?? "";
    await held;
    await route.continue();
  });
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await browserExpect.poll(() => sentBody).toContain("images");
  await page.getByRole("textbox", { name: "Message Tomo" }).evaluate((el, b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const data = new DataTransfer();
    data.items.add(new File([bytes], "later.png", { type: "image/png" }));
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, png.toString("base64"));
  await browserExpect(tray.getByRole("listitem", { name: "later.png, attached" })).toBeVisible();
  release();
  await browserExpect(page.locator(".message.assistant .markdown").last()).toHaveText("Seen.");
  await browserExpect(tray.getByRole("listitem")).toHaveCount(1);
  await browserExpect(tray.getByRole("listitem", { name: "later.png, attached" })).toBeVisible();
  expect(JSON.parse(sentBody).images).toHaveLength(1);
});

it("Resend on an interrupted message brings its images back into the tray", async () => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  let finish!: (value: string) => void;
  mockSdk.responseFn = () => new Promise<string>((resolve) => { finish = resolve; });
  let requestId = "";
  page.on("request", (request) => { if (request.method() === "POST" && request.url().endsWith("/api/v1/messages")) requestId = JSON.parse(request.postData() ?? "{}").requestId; });
  const tray = page.getByRole("list", { name: "Attachments" });
  await page.locator("input[type=file]").setInputFiles([{ name: "pic.png", mimeType: "image/png", buffer: png }]);
  await browserExpect(tray.getByRole("listitem", { name: "pic.png, attached" })).toBeVisible();
  await page.getByRole("textbox", { name: "Message Tomo" }).fill("with a picture");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await browserExpect(tray).toHaveCount(0);
  await browserExpect.poll(() => channel.request(requestId).state).toBe("running");
  // As a restart would leave it: interrupted, with its filed image in the receipt.
  expect(channel.request(requestId).images).toHaveLength(1);
  (channel as unknown as { state(id: string, state: string): void }).state(requestId, "interrupted");
  await page.getByRole("button", { name: "Resend…" }).click();
  await browserExpect(tray.getByRole("listitem")).toHaveCount(1);
  await browserExpect(tray.getByRole("listitem").first()).toHaveAccessibleName(/attached$/);
  await browserExpect(page.getByRole("textbox", { name: "Message Tomo" })).toHaveValue("with a picture");
  finish("done");
});

it("Resend of an image + file message: Send stays off until its image is back, then both go and the original is dismissed", async () => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  const finishes: Array<(value: string) => void> = [];
  mockSdk.responseFn = () => new Promise<string>((resolve) => { finishes.push(resolve); });
  const bodies: Array<{ requestId: string; images?: string[]; refiled?: string[] }> = [];
  page.on("request", (request) => { if (request.method() === "POST" && request.url().endsWith("/api/v1/messages")) bodies.push(JSON.parse(request.postData() ?? "{}")); });
  const tray = page.getByRole("list", { name: "Attachments" });
  await page.locator("input[type=file]").setInputFiles([{ name: "pic.png", mimeType: "image/png", buffer: png }, { name: "notes.md", mimeType: "text/markdown", buffer: Buffer.from("# n\n") }]);
  await browserExpect(tray.getByRole("listitem", { name: /attached$/ })).toHaveCount(2);
  await page.getByRole("textbox", { name: "Message Tomo" }).fill("both of these");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await browserExpect.poll(() => bodies.length && channel.request(bodies[0].requestId).state).toBe("running");
  (channel as unknown as { state(id: string, state: string): void }).state(bodies[0].requestId, "interrupted");
  // Reading the image back is held: the file is in the tray already, but Send stays off.
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/api/v1/sessions/*/media**", async (route) => { await held; await route.continue(); });
  await page.getByRole("button", { name: "Resend…" }).click();
  await browserExpect(tray.getByRole("listitem", { name: "notes.md, attached" })).toBeVisible();
  await browserExpect(page.getByText("Restoring attachments…")).toBeVisible();
  const send = page.getByRole("button", { name: "Send", exact: true });
  await browserExpect(send).toBeDisabled();
  await page.getByRole("textbox", { name: "Message Tomo" }).press("Enter");
  expect(bodies).toHaveLength(1);
  release();
  await browserExpect(tray.getByRole("listitem", { name: /attached$/ })).toHaveCount(2);
  await browserExpect(send).toBeEnabled();
  await send.click();
  await browserExpect.poll(() => bodies.length).toBe(2);
  expect(bodies[1].images).toHaveLength(1);
  expect(bodies[1].refiled).toEqual([channel.request(bodies[0].requestId).files?.[0]?.path ?? expect.any(String)]);
  await browserExpect.poll(() => channel.request(bodies[0].requestId).files).toBeUndefined();
  for (const finish of finishes) finish("done");
});

it("Resend A, then Resend B before A's image is back: A's late result never lands on B, and A's items leave the tray", async () => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  const finishes: Array<(value: string) => void> = [];
  mockSdk.responseFn = () => new Promise<string>((resolve) => { finishes.push(resolve); });
  const bodies: Array<{ requestId: string; images?: string[]; refiled?: string[] }> = [];
  page.on("request", (request) => { if (request.method() === "POST" && request.url().endsWith("/api/v1/messages")) bodies.push(JSON.parse(request.postData() ?? "{}")); });
  const tray = page.getByRole("list", { name: "Attachments" });
  const box = page.getByRole("textbox", { name: "Message Tomo" });
  const interrupt = (id: string) => (channel as unknown as { state(id: string, state: string): void }).state(id, "interrupted");
  // A: an image and a file.
  await page.locator("input[type=file]").setInputFiles([{ name: "a.png", mimeType: "image/png", buffer: png }, { name: "a.md", mimeType: "text/markdown", buffer: Buffer.from("a") }]);
  await browserExpect(tray.getByRole("listitem", { name: /attached$/ })).toHaveCount(2);
  await box.fill("message A");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await browserExpect.poll(() => bodies.length && channel.request(bodies[0].requestId).state).toBe("running");
  interrupt(bodies[0].requestId);
  const pathA = channel.request(bodies[0].requestId).images![0];
  // B: one image.
  await page.locator("input[type=file]").setInputFiles([{ name: "b.png", mimeType: "image/png", buffer: png }]);
  await browserExpect(tray.getByRole("listitem", { name: "b.png, attached" })).toBeVisible();
  await box.fill("message B");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await browserExpect.poll(() => bodies.length === 2 && channel.request(bodies[1].requestId).images?.length).toBe(1);
  interrupt(bodies[1].requestId);
  const pathB = channel.request(bodies[1].requestId).images![0];
  // Every image read is held, then released one by one.
  const held = new Map<string, () => void>();
  await page.route("**/api/v1/sessions/*/media**", async (route) => {
    const path = new URL(route.request().url()).searchParams.get("path")!;
    await new Promise<void>((resolve) => held.set(path, resolve));
    await route.continue();
  });
  const resendOf = (text: string) => page.locator("article.message.user").filter({ hasText: text }).getByRole("button", { name: "Resend…" });
  await resendOf("message A").click();
  await browserExpect(tray.getByRole("listitem", { name: "a.md, attached" })).toBeVisible();
  await browserExpect.poll(() => held.has(pathA)).toBe(true);
  await resendOf("message B").click();
  await browserExpect(box).toHaveValue("message B");
  // A's file left with A's draft.
  await browserExpect(tray.getByRole("listitem")).toHaveCount(0);
  await browserExpect.poll(() => held.has(pathB)).toBe(true);
  // A's image comes back late: B stays locked and gets nothing.
  held.get(pathA)!();
  await page.waitForTimeout(500);
  await browserExpect(page.getByText("Restoring attachments…")).toBeVisible();
  await browserExpect(page.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
  await browserExpect(tray.getByRole("listitem")).toHaveCount(0);
  held.get(pathB)!();
  await browserExpect(tray.getByRole("listitem", { name: /attached$/ })).toHaveCount(1);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await browserExpect.poll(() => bodies.length).toBe(3);
  expect(bodies[2].images).toHaveLength(1);
  expect(bodies[2].refiled).toBeUndefined();
  // B was resent and dismissed; A still awaits the owner.
  await browserExpect.poll(() => channel.request(bodies[1].requestId).text).toBeUndefined();
  expect(channel.request(bodies[0].requestId)).toMatchObject({ state: "interrupted", text: "message A" });
  for (const finish of finishes) finish("done");
});

it("a thinking block in history reads as a folded, quiet Thinking row; the reply stays the reply", async () => {
  const store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
  const t = Date.now() - 60_000;
  store.append("dm:owner", { role: "user", channel: "web", content: "Which option is cheaper?", timestamp: t });
  // As renderResponseBlocks records a turn with showThinking on: blocks joined by "\n".
  store.append("dm:owner", { role: "assistant", channel: "web", content: "💭 Comparing the two plans by monthly cost.\n\nThe second has a setup fee.\nThe first one is cheaper over a year.", timestamp: t + 5_000 });
  await page.reload();
  const history = page.getByLabel("Conversation history");
  const reply = history.locator("article.message.assistant").last();
  const thinking = reply.getByRole("button", { name: "Thinking" });
  await browserExpect(thinking).toHaveAttribute("aria-expanded", "false");
  await browserExpect(reply).toContainText("The first one is cheaper over a year.");
  await browserExpect(reply).not.toContainText("💭");
  await browserExpect(reply.getByText("Comparing the two plans")).toHaveCount(0);
  // Sans and small, not the reply serif.
  expect(await thinking.evaluate((el) => { const s = getComputedStyle(el); return [s.fontFamily.includes("Source Serif"), s.fontSize]; })).toEqual([false, "12px"]);
  await thinking.click();
  await browserExpect(reply).toContainText("The second has a setup fee.");
});

it("a subagent's thinking folds, an image output is a chip, and unreadable lines are said", async () => {
  new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath }).setSdkSessionId("dm:owner", "sdk-think");
  const dir = resolve(mockConfig.sdkSessionsDir, "sdk-think", "subagents");
  mkdirSync(dir, { recursive: true });
  const line = (type: string, content: unknown[]) => JSON.stringify({ type, message: { content } }) + "\n";
  const png = { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgoAAAANSUhEUg==" } };
  writeFileSync(resolve(dir, "agent-b1.jsonl"),
    line("user", [{ type: "text", text: "Look at the screenshot." }]) +
    line("assistant", [{ type: "thinking", thinking: "The screenshot path is in the brief; read it first." }, { type: "redacted_thinking", data: "x" },
      { type: "text", text: "Reading the screenshot." }]) +
    line("assistant", [{ type: "tool_use", id: "i1", name: "Read", input: { file_path: "/repo/shot.png" } }]) +
    line("user", [{ type: "tool_result", tool_use_id: "i1", content: [png] }]) +
    line("assistant", [{ type: "hologram", data: 1 }]) +
    line("assistant", [{ type: "text", text: "It shows the login page." }]));
  watchBus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [
    { taskId: "b1", taskType: "local_agent", subagentType: "Explore", description: "Check the screenshot", ambient: false, background: true, startedAt: Date.now() },
  ] });
  await page.getByRole("button", { name: /^Tasks/ }).click();
  await page.getByRole("button", { name: /Check the screenshot/ }).click();
  const transcript = page.getByLabel("Subagent transcript");
  await browserExpect(transcript).toContainText("It shows the login page.");
  await browserExpect(transcript).toContainText("Some entries could not be read.");
  const thinking = transcript.getByRole("button", { name: "Thinking" });
  await browserExpect(thinking).toHaveCount(1);
  await browserExpect(transcript.getByText("read it first")).toHaveCount(0);
  await thinking.click();
  await browserExpect(transcript).toContainText("The screenshot path is in the brief; read it first.");
  await transcript.getByRole("button", { name: /Read \/repo\/shot\.png/ }).click();
  await browserExpect(transcript).toContainText("Image output, not shown");
  await browserExpect(transcript).not.toContainText("[image]");
  expect(await page.content()).not.toContain("iVBORw0KGgo");
});

it("a turn's trace: the todo list open while it runs and folded after, its Sources, and a copyable code block in the reply", async () => {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: url });
  const requests: string[] = [];
  page.on("request", (request) => requests.push(request.url()));
  const store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
  store.setSdkSessionId("dm:owner", "sdk-trace");
  const t = Date.now() - 60_000;
  store.append("dm:owner", { role: "user", channel: "web", content: "How do I start an Astro project with pnpm?", timestamp: t });
  const line = (type: string, ms: number, content: unknown[]) => JSON.stringify({ type, isSidechain: false, timestamp: new Date(ms).toISOString(), message: { role: type, content } }) + "\n";
  const todo = (id: string, ms: number, done: number) => line("assistant", ms, [{ type: "tool_use", id, name: "TodoWrite", input: { todos: [
    { content: "Search the docs", activeForm: "Searching the docs" }, { content: "Read the install page", activeForm: "Reading the install page" },
    { content: "Write the answer", activeForm: "Writing the answer" }].map((step, i) => ({ ...step, status: i < done ? "completed" : i === done ? "in_progress" : "pending" })) } }])
    + line("user", ms + 50, [{ type: "tool_result", tool_use_id: id, content: "Todos have been modified successfully." }]);
  const running = line("user", t + 100, [{ type: "text", text: "How do I start an Astro project with pnpm?" }]) + todo("p1", t + 1_000, 0) +
    line("assistant", t + 2_000, [{ type: "tool_use", id: "s1", name: "WebSearch", input: { query: "astro pnpm create" } }]) +
    line("user", t + 4_000, [{ type: "tool_result", tool_use_id: "s1", content: 'Web search results for query: "astro pnpm create"\n\nLinks: '
      + JSON.stringify([{ title: "Install Astro", url: "https://docs.astro.build/en/install-and-setup/" }, { title: "pnpm create", url: "https://pnpm.io/cli/create" }])
      + "\n\nUse pnpm create astro." }]) +
    line("assistant", t + 5_000, [{ type: "tool_use", id: "f1", name: "WebFetch", input: { url: "https://docs.astro.build/en/install-and-setup/", prompt: "Steps?" } }]) +
    line("user", t + 7_000, [{ type: "tool_result", tool_use_id: "f1", content: "Run pnpm create astro@latest." }]) +
    todo("p2", t + 8_000, 1) +
    line("assistant", t + 9_000, [{ type: "tool_use", id: "b1", name: "Bash", input: { command: "pnpm --version", description: "Check pnpm" } }]);
  mkdirSync(mockConfig.sdkSessionsDir, { recursive: true });
  const file = resolve(mockConfig.sdkSessionsDir, "sdk-trace.jsonl");
  writeFileSync(file, running);
  await page.reload();
  const history = page.getByLabel("Conversation history");
  const todos = history.getByRole("button", { name: /To-dos/ });
  await browserExpect(todos).toContainText("1 of 3 done");
  // The turn is running (typing is live state, not in the reload snapshot).
  const stopTyping = channel.startTyping("owner");
  // Open while the turn runs: the item in progress by its activeForm, shimmering; one list however many TodoWrite calls.
  await browserExpect(todos).toHaveAttribute("aria-expanded", "true");
  await browserExpect(history.getByRole("button", { name: /To-dos/ })).toHaveCount(1);
  await browserExpect(history.locator('[data-todo="active"] [data-status="running"]')).toHaveText(/Reading the install page/);
  await browserExpect(history.getByRole("button", { name: /Check pnpm…/ })).toBeVisible();
  await browserExpect(history.getByRole("button", { name: /^Sources/ })).toContainText("2");
  // Nothing runs off the side, on a desktop or a phone.
  const fitsWidth = async () => {
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
  };
  await fitsWidth();

  // The turn finishes: the list is complete and folds; the reply has a code block.
  writeFileSync(file, running + line("user", t + 10_000, [{ type: "tool_result", tool_use_id: "b1", content: "9.15.0" }]) + todo("p3", t + 11_000, 3));
  store.append("dm:owner", { role: "assistant", channel: "web", timestamp: t + 12_000,
    content: "Run this in an empty folder:\n\n```sh\npnpm create astro@latest\n```\n\nThen follow the prompts." });
  stopTyping();
  watchBus.publish({ type: "transcript", ts: Date.now(), sessionKey: "dm:owner", role: "assistant", channel: "web", text: "x" });
  await browserExpect(history).toContainText("Then follow the prompts.");
  await browserExpect(todos).toContainText("3 of 3 done");
  await browserExpect(todos).toHaveAttribute("aria-expanded", "false");
  const sources = history.getByRole("button", { name: /^Sources/ });
  await sources.click();
  const link = history.getByRole("link", { name: /Install Astro/ });
  await browserExpect(link).toHaveAttribute("href", "https://docs.astro.build/en/install-and-setup/");
  await browserExpect(link).toHaveAttribute("target", "_blank");
  await browserExpect(link).toHaveAttribute("rel", "noopener noreferrer");
  await browserExpect(link).toContainText("docs.astro.build");
  await browserExpect(history.getByRole("link", { name: /pnpm create/ })).toContainText("pnpm.io");
  // Deduplicated: the fetched page is the search's first link.
  await browserExpect(history.locator('[data-kind="sources"] a')).toHaveCount(2);
  // Nothing from those hosts was requested by the page.
  expect(requests.some((request) => /astro\.build|pnpm\.io/.test(new URL(request).hostname))).toBe(false);
  const reply = history.locator("article.message.assistant").last();
  await browserExpect(reply.locator('[data-slot="code-block-title"]')).toHaveText("sh");
  await reply.locator('[data-slot="code-block"]').hover();
  await reply.getByRole("button", { name: "Copy code" }).click();
  await browserExpect(reply.getByRole("button", { name: "Copied" })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("pnpm create astro@latest");
  // Tool panes keep their plain <pre>: no copy button there.
  await history.getByRole("button", { name: /Looked up 2 pages/ }).click();
  await history.getByRole("button", { name: /Check pnpm/ }).click();
  await browserExpect(history.locator('[data-kind="group"] [data-slot="code-block"]')).toHaveCount(0);
  await fitsWidth();
  await todos.click();
  await browserExpect(todos).toHaveAttribute("aria-expanded", "true");
});

it("own bubbles sit on the right, fit their content (70% cap, 85% on a phone), carry their time under them and show ✓ sent, then ✓✓ read by the agent", async () => {
  mockSdk.stampUserUuids = true;
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  mockSdk.responseFn = async () => { await gate; return "A tick is a receipt."; };
  await page.getByRole("textbox", { name: "Message Tomo" }).fill("What's the tick?");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const own = page.locator("article.message.user").filter({ hasText: "What's the tick?" }).last();
  const receipt = own.locator(".read-receipt");
  await browserExpect(receipt).toHaveAttribute("data-receipt", "sent");
  release();
  await browserExpect(receipt).toHaveAttribute("data-receipt", "read");
  await browserExpect(receipt).toHaveAttribute("title", "Read by Tomo");
  // Measured once the turn is over and the bubble is the settled history row.
  await browserExpect(page.locator("article.message.assistant").filter({ hasText: "A tick is a receipt." })).toBeVisible();
  // Hidden until the bubble is hovered.
  const opacity = () => receipt.evaluate((el) => Number(getComputedStyle(el).opacity));
  await page.mouse.move(0, 0);
  await browserExpect.poll(opacity).toBe(0);
  await own.locator(".own-bubble").hover();
  await browserExpect.poll(opacity).toBeGreaterThan(0.5);
  await receipt.click();
  await browserExpect(receipt).toContainText("Read by Tomo");
  // A row can be re-rendered (pending → history) between reads: measure in one evaluate, retried.
  const measure = (row: typeof own) => row.evaluate((el) => {
    const r = (sel: string) => el.querySelector(sel)!.getBoundingClientRect();
    const b = r(".own-bubble"); const t = r(".read-receipt"); const m = r('[data-slot="owner-meta"]'); const c = el.getBoundingClientRect();
    return { column: c.width, bubble: b.width,
      // On the right of the column, no header above it, its meta line under it and flush right with it.
      right: Math.abs(c.right - b.right) < 1 && b.left > c.left + 1 && Math.abs(b.top - c.top) < 1
        && m.top >= b.bottom - 1 && Math.abs(m.right - b.right) < 1
        && ![...el.querySelectorAll("span")].some((s) => s.textContent === "You" && !s.classList.contains("sr-only")),
      // The tick sits inside the bubble, in its bottom-right corner.
      inCorner: t.right <= b.right && t.right > b.right - 24 && t.bottom <= b.bottom && t.bottom > b.bottom - 16 };
  });
  await browserExpect.poll(async () => { const m = await measure(own); return m.bubble < m.column * 0.4 && m.inCorner && m.right; }).toBe(true);

  mockSdk.responseFn = () => "ok";
  const long = "long words ".repeat(120).trim();
  await page.getByRole("textbox", { name: "Message Tomo" }).fill(long);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const longOwn = page.locator("article.message.user").filter({ hasText: "long words long words" }).last();
  await browserExpect(longOwn.locator(".read-receipt")).toHaveAttribute("data-receipt", "read");
  await browserExpect.poll(async () => { const m = await measure(longOwn); return m.bubble <= m.column * 0.7 + 1 && m.bubble > m.column * 0.65 && m.right; }).toBe(true);
  // A phone gives the bubble more of its narrow column, still on the right.
  await page.setViewportSize({ width: 390, height: 844 });
  try {
    await browserExpect.poll(async () => { const m = await measure(longOwn); return m.bubble <= m.column * 0.85 + 1 && m.bubble > m.column * 0.8 && m.right; }).toBe(true);
  } finally { await page.setViewportSize({ width: 1440, height: 900 }); }
});

it("an owner bubble on a narrow phone holds its picture, keeps its pill on its own lower edge, and still says who sent it", async () => {
  const dir = resolve(mockConfig.workspaceDir, "memory", "incoming-images", "2026-12-09");
  mkdirSync(dir, { recursive: true });
  const wide = resolve(dir, "205418_web_owner_cccc3333.png");
  writeFileSync(wide, solidPng(800, 500));
  const store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
  const t = Date.now();
  store.append("dm:owner", { role: "user", channel: "telegram", timestamp: t, content: `[Sent an image, saved to: ${wide}] a wide one` });
  store.append("dm:owner", { role: "user", channel: "telegram", timestamp: t + 120_000, content: "ok" });
  store.append("dm:owner", { role: "user", channel: "telegram", timestamp: t + 180_000, content: '[reacting to: "ok"] [tapback: love]' });
  await page.setViewportSize({ width: 320, height: 700 });
  try {
    await page.reload();
    const picture = page.locator("article.message.user").filter({ hasText: "a wide one" });
    await browserExpect(picture.getByRole("button", { name: "Open image" })).toHaveAttribute("data-loaded", "true");
    // The picture stays inside its bubble (85% of a 320px screen leaves less than 280px inside it).
    await browserExpect.poll(() => picture.evaluate((el) => {
      const b = el.querySelector(".own-bubble")!.getBoundingClientRect(); const i = el.querySelector("img")!.getBoundingClientRect();
      return i.width > 100 && i.left >= b.left - 0.5 && i.right <= b.right + 0.5;
    })).toBe(true);
    // A short bubble under a wider meta line: its pill still sits on the bubble's own lower edge.
    const short = page.locator("article.message.user").filter({ has: page.locator(".own-bubble", { hasText: /^ok$/ }) });
    await browserExpect(short.locator('[data-slot="reactions"]')).toBeVisible();
    const placed = await short.evaluate((el) => {
      const b = el.querySelector(".own-bubble")!.getBoundingClientRect(); const p = el.querySelector('[data-slot="reactions"]')!.getBoundingClientRect();
      const m = el.querySelector('[data-slot="owner-meta"]')!.getBoundingClientRect();
      return { wider: m.width > b.width, onEdge: p.left >= b.left && p.left < b.right && p.top < b.bottom && p.bottom > b.bottom };
    });
    expect(placed).toEqual({ wider: true, onEdge: true });
    // No header, but a screen reader still hears who sent it.
    await browserExpect(short.getByText("You", { exact: true })).toHaveClass(/sr-only/);
  } finally { await page.setViewportSize({ width: 1440, height: 900 }); }
});

it("a phone's chat never scrolls sideways: a document in an owner bubble, a failed tool's long reason, an agent's long-named tapback, a long path, long words and emoji all stay inside the column", async () => {
  const docs = resolve(mockConfig.workspaceDir, "memory", "incoming-documents", "2026-12-10");
  mkdirSync(docs, { recursive: true });
  const doc = resolve(docs, "120116_imessage_any_-__15550100000___Library_a-design-review-with-a-long-name.pdf");
  writeFileSync(doc, "%PDF-1.4\n");
  const store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
  store.setSdkSessionId("dm:owner", "sdk-narrow");
  const t = Date.now() - 60_000;
  store.append("dm:owner", { role: "user", channel: "imessage", timestamp: t, content: `[Sent a document, saved to: ${doc}] Looks good 🥹 here is another design to compare` });
  store.append("dm:owner", { role: "assistant", channel: "web", timestamp: t + 5_000,
    content: "Checked 🥹 supercalifragilisticexpialidocioussupercalifragilisticexpialidocious and `projects/some/really/long/path/to/a/file/INDEX.md`" });
  const line = (type: string, ms: number, content: unknown[]) => JSON.stringify({ type, isSidechain: false, timestamp: new Date(ms).toISOString(), message: { role: type, content } }) + "\n";
  mkdirSync(mockConfig.sdkSessionsDir, { recursive: true });
  writeFileSync(resolve(mockConfig.sdkSessionsDir, "sdk-narrow.jsonl"),
    line("user", t + 100, [{ type: "text", text: "Looks good" }]) +
    line("assistant", t + 1_000, [{ type: "tool_use", id: "n1", name: "mcp__tomo-internal__task_done", input: { id: "s130", report: 1 } }]) +
    line("user", t + 1_100, [{ type: "tool_result", tool_use_id: "n1", is_error: true,
      content: "task_done failed: s130 is finished and asks nothing of the owner; there is nothing to mark done, so nothing changed." }]));
  const token = readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim();
  // An agent whose name is one 64-character word (the longest IDENTITY.md allows) reacts to a message the owner sends from the phone.
  const name = "Supercalifragilisticexpialidocious".repeat(2).slice(0, 64);
  writeFileSync(resolve(mockConfig.workspaceDir, "IDENTITY.md"), `- **Name:** ${name}\n`);
  try {
    const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    await phone.goto(`${url}/?t=${token}`);
    const history = phone.getByLabel("Conversation history");
    mockSdk.responseFn = () => "Noted.";
    await phone.getByRole("textbox", { name: `Message ${name}` }).fill("ok");
    await phone.getByRole("button", { name: "Send", exact: true }).click();
    await browserExpect(history.getByText("Noted.", { exact: true })).toBeVisible();
    const sent = [...(channel as unknown as { receipts: Map<string, unknown> }).receipts.keys()].at(-1)!;
    await channel.reactToMessage("owner", sent, "love");
    const pill = history.locator('[data-slot="reactions"] [role="img"]', { hasText: name });
    await browserExpect(pill).toBeVisible();
    await browserExpect(history.getByRole("group", { name: /a-design-review-with-a-long-name/ })).toBeVisible();
    await browserExpect(history.getByText(/nothing to mark done/)).toBeVisible();
    // On a 390px phone and on a 320px one: nothing in the history is wider than it, so the page and the history
    // both fit the screen and a sideways swipe does nothing.
    for (const width of [390, 320]) {
      await phone.setViewportSize({ width, height: 700 });
      await browserExpect.poll(() => history.evaluate((el) => ({ history: el.scrollWidth - el.clientWidth,
        page: document.documentElement.scrollWidth - document.documentElement.clientWidth })), { timeout: 2_000 }).toEqual({ history: 0, page: 0 });
      // The document's card fits its bubble; the agent's pill stays in the column, its name cut short.
      const card = history.locator("article.message.user [data-file-card]");
      expect(await card.evaluate((el) => { const c = el.getBoundingClientRect(), b = el.closest(".own-bubble")!.getBoundingClientRect(); return c.left >= b.left - 0.5 && c.right <= b.right + 0.5; })).toBe(true);
      expect(await pill.evaluate((el) => { const r = el.getBoundingClientRect(), h = el.closest('[aria-label="Conversation history"]')!.getBoundingClientRect(); return r.right <= h.right + 0.5 && r.left >= h.left - 0.5; })).toBe(true);
      // The failed tool's reason gives way first, cut short (all of it on hover); the line's title, which says what failed, is whole.
      const reason = history.locator('[data-slot="trace-description"]', { hasText: /nothing to mark done/ });
      await browserExpect(reason).toHaveAttribute("title", /nothing to mark done/);
      const cut = await reason.evaluate((el) => {
        const title = el.parentElement!.querySelector<HTMLElement>('[data-slot="trace-title"]')!;
        return { reason: el.scrollWidth > el.clientWidth, title: title.scrollWidth > title.clientWidth };
      });
      expect(cut).toEqual({ reason: true, title: false });
    }
    // Where there is room, the reason takes it (most of its 550-odd pixels on a 740px column).
    await phone.setViewportSize({ width: 1280, height: 800 });
    const reason = history.locator('[data-slot="trace-description"]', { hasText: /nothing to mark done/ });
    await browserExpect.poll(() => reason.evaluate((el) => el.clientWidth > 450)).toBe(true);
  } finally { rmSync(resolve(mockConfig.workspaceDir, "IDENTITY.md"), { force: true }); }
  // A group: a message sent while summoned names the owner's whole session key, which can be any length.
  const key = `dm:${"averylongownername".repeat(4)}`;
  store.append("telegram:-1", { role: "assistant", channel: "telegram", timestamp: Date.now(), content: `[via ${key} (summoned)] On it.` });
  await page.reload();
  await page.getByRole("button", { name: /^Session/ }).click();
  await page.getByRole("menuitemradio", { name: /Test group/ }).click();
  const group = page.getByLabel("Conversation history");
  await browserExpect(group.getByText("On it.", { exact: true })).toBeVisible();
  await page.setViewportSize({ width: 320, height: 700 });
  try {
    await browserExpect.poll(() => group.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
    await browserExpect(group.getByTitle(new RegExp(key))).toBeVisible();
  } finally { await page.setViewportSize({ width: 1440, height: 900 }); }
});

it("a PDF in the chat opens in the page, in the browser's own viewer, with Download beside it: no new tab, nothing a closed tab could lose", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(resolve(tmpdir(), "tomo-e2e-pdf-"));
  const pdf = "%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n";
  writeFileSync(resolve(dir, "quarterly-report.pdf"), pdf);
  // This headless browser has no PDF viewer; every desktop browser has one by default.
  await page.addInitScript(() => { Object.defineProperty(Navigator.prototype, "pdfViewerEnabled", { get: () => true }); });
  await page.reload();
  mockSdk.responseFn = () => `The report:\nMEDIA:${resolve(dir, "quarterly-report.pdf")}`;
  await page.getByRole("textbox", { name: "Message Tomo" }).fill("send me the report");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const card = page.locator("article.message.assistant").filter({ hasText: "The report:" }).getByRole("group", { name: /^File quarterly-report\.pdf/ });
  await browserExpect(card).toBeVisible();
  rmSync(dir, { recursive: true, force: true });
  const popups: unknown[] = [];
  page.on("popup", (popup) => popups.push(popup));
  const served = page.waitForResponse((r) => /\/pdf\?sent=[a-f0-9]{32}$/.test(r.url()) && r.request().resourceType() === "document");
  await card.getByRole("button", { name: "Preview quarterly-report.pdf" }).click();
  const preview = page.locator("[data-file-preview]");
  const frame = preview.locator("iframe[data-preview-pdf]");
  await browserExpect(frame).toBeVisible();
  await browserExpect(frame).toHaveAttribute("src", new RegExp(`^/api/v1/sessions/${webSessionId("dm:owner")}/pdf\\?sent=[a-f0-9]{32}$`));
  await browserExpect(frame).not.toHaveAttribute("sandbox");
  // Served to the page's own frame as the Shelf's PDF route serves one; the app's CSP admits it unchanged.
  const response = await served;
  expect(response.status()).toBe(200);
  const headers = await response.allHeaders();
  expect(headers["content-type"]).toBe("application/pdf");
  expect(headers["content-disposition"]).toMatch(/^inline; /);
  expect(headers["content-security-policy"]).toMatch(/^sandbox; /);
  expect((await frame.boundingBox())!.height).toBeGreaterThan(600);
  expect(popups).toHaveLength(0);
  // Download is in the preview: the file, under its own name.
  // (The page's own save, a blob: of the bytes read with fetch; this headless browser, having no viewer, may download the frame's too.)
  const download = page.waitForEvent("download", (d) => d.url().startsWith("blob:"));
  await preview.getByRole("button", { name: "Download quarterly-report.pdf" }).click();
  const saved = await download;
  expect(saved.suggestedFilename()).toBe("quarterly-report.pdf");
  expect(readFileSync((await saved.path())!, "utf8")).toBe(pdf);
  await preview.getByRole("button", { name: "Close preview" }).click();
  await browserExpect(preview).toHaveCount(0);
  expect(popups).toHaveLength(0);
});

it("the top bar is 45px on every screen and holds only the wordmark and where you are; the dot alone while connected, the words too when not", async () => {
  const token = readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim();
  /** The bar's height, and its text (spaces dropped) with the toggles' and the connection's taken out. */
  const bar = async (p: Page) => {
    const header = p.locator("header");
    const box = await settledBox(header);
    const text = await header.evaluate((el) => {
      const copy = el.cloneNode(true) as HTMLElement;
      copy.querySelectorAll("button, [role=status], .sr-only").forEach((n) => n.remove());
      return (copy.textContent ?? "").replace(/\s+/g, "");
    });
    return { box, text };
  };
  // Connected (the suite's 1440 x 900 page): the words are for screen readers only.
  const liveWords = page.getByTestId("connection-words");
  await browserExpect(page.locator("header [role=status]")).toHaveAttribute("data-connection", "live");
  await browserExpect(liveWords).toHaveText("Connected");
  expect((await liveWords.boundingBox())!.width).toBeLessThanOrEqual(1);
  // Desktop: the Conversation, Home and the Study.
  let { box, text } = await bar(page);
  expect(box.height).toBe(45);
  expect(text).toBe("tomo.Conversation");
  await page.evaluate(() => { window.location.hash = "home"; });
  await browserExpect(page.getByTestId("header-title")).toHaveText("Home");
  expect((await bar(page)).text).toBe("tomo.Home");
  await page.evaluate(() => { window.location.hash = "study/todos"; });
  await browserExpect(page.getByRole("tab", { name: "Todos" })).toBeVisible();
  ({ box, text } = await bar(page));
  expect(box.height).toBe(45);
  expect(text).toBe("tomo.TheStudy");
  // No title block or description over the Study's tabs: the tabs come first under the bar.
  const tabs = (await page.getByRole("tablist", { name: "Study sections" }).boundingBox())!;
  expect(tabs.y - (box.y + box.height)).toBeLessThan(24);
  await page.evaluate(() => { window.location.hash = ""; });

  // A phone, and a foldable held open (wide, touch, not tall): the same 45px bar.
  for (const viewport of [{ width: 390, height: 844 }, { width: 1000, height: 700 }]) {
    const other = await browser.newPage({ viewport, hasTouch: true, isMobile: true });
    await other.goto(`${url}/?t=${token}`);
    await browserExpect(other.getByRole("textbox", { name: "Message Tomo" })).toBeEnabled();
    const header = await bar(other);
    expect(header.box.height).toBe(45);
    expect(header.text).toBe("tomo.Conversation");
    await browserExpect(other.locator("header").getByRole("status")).toContainText("Connected");
    // Touch: each toggle's 44px target (the button and its ::after margin) meets the next one's without overlapping.
    // On Home, which always has two (the conversation beside the room, and Tasks).
    await other.evaluate(() => { window.location.hash = "home"; });
    await browserExpect(other.getByTestId("header-title")).toHaveText("Home");
    const targets = await other.locator("header button[aria-pressed]").evaluateAll((buttons) => buttons.map((b) => {
      const r = b.getBoundingClientRect(); const after = getComputedStyle(b, "::after");
      const grow = after.position === "absolute" ? -parseFloat(after.left) : 0;
      return { left: r.left - grow, right: r.right + grow, size: r.width + 2 * grow };
    }));
    expect(targets.length).toBeGreaterThan(1);
    for (const [i, t] of targets.entries()) {
      expect(t.size).toBeGreaterThanOrEqual(44);
      if (i > 0) expect(t.left).toBeGreaterThanOrEqual(targets[i - 1].right - 0.5);
    }
    await other.evaluate(() => { window.location.hash = ""; });
    await browserExpect(other.getByTestId("header-title")).toHaveText("Conversation");
    // The Tasks overlay and its backdrop start right under the bar.
    await other.getByRole("button", { name: /^Tasks/ }).click();
    await browserExpect(other.locator("#tasks-rail")).toBeVisible();
    await other.waitForTimeout(300);
    expect(Math.abs((await other.locator("#tasks-rail").boundingBox())!.y - (header.box.y + header.box.height))).toBeLessThanOrEqual(1);
    if (viewport.width > 600) {
      // The foldable keeps its sidebar.
      await browserExpect(other.locator("#sidebar")).toBeVisible();
      await browserExpect(other.getByRole("button", { name: /^Menu/ })).toBeHidden();
    }
    await other.close();
  }

  // A narrow phone on Home (three toggles) that cannot reach the event stream: nothing leaves the bar, and the
  // connection state is still there in words, whole and on screen (just under the bar).
  const narrow = await browser.newPage({ viewport: { width: 320, height: 640 }, hasTouch: true, isMobile: true });
  await narrow.route("**/api/v1/events?**", (route) => route.abort());
  await narrow.goto(`${url}/?t=${token}#home`);
  await browserExpect(narrow.getByTestId("header-title")).toHaveText("Home");
  await browserExpect(narrow.locator("header [role=status]")).toHaveAttribute("data-connection", /connecting|reconnecting/);
  const words = narrow.getByTestId("connection-words");
  await browserExpect(words).toHaveText(/^(Connecting|Reconnecting)…$/);
  const shown = await words.evaluate((el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, clipped: el.scrollWidth > el.clientWidth + 0.5 }; });
  // Shown beside the dot, not only to screen readers.
  expect(shown.right - shown.left).toBeGreaterThan(40);
  expect(shown.clipped).toBe(false);
  expect(shown.left).toBeGreaterThanOrEqual(0);
  expect(shown.right).toBeLessThanOrEqual(320);
  // It sits over the page (the Study's refresh button is right there): a tap goes through it.
  await narrow.evaluate(() => { window.location.hash = "study/todos"; });
  const refresh = narrow.getByRole("button", { name: "Refresh" });
  await browserExpect(refresh).toBeVisible();
  const hit = await refresh.evaluate((el) => { const r = el.getBoundingClientRect(); return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)); });
  expect(hit).toBe(true);
  await narrow.evaluate(() => { window.location.hash = "home"; });
  await browserExpect(narrow.getByTestId("header-title")).toHaveText("Home");
  const fits = await narrow.locator("header").evaluate((el) => ({
    overflow: el.scrollWidth - el.clientWidth,
    buttons: [...el.querySelectorAll("button")].filter((b) => b.getClientRects().length).map((b) => { const r = b.getBoundingClientRect(); return [r.left, r.right, r.width]; }),
  }));
  expect(fits.overflow).toBeLessThanOrEqual(0);
  expect(fits.buttons.length).toBeGreaterThanOrEqual(3);
  for (const [left, right, width] of fits.buttons) { expect(left).toBeGreaterThanOrEqual(0); expect(right).toBeLessThanOrEqual(320); expect(width).toBeGreaterThanOrEqual(36); }
  await narrow.close();
});

const between = (values: Array<number | null>, low: number, high: number) => values.some((v) => v !== null && v > low && v < high);

it("overlays rise in on their very first open too: the phone drawer, ⌘K and the screen window", async () => {
  // The screen window is offered only where the daemon can capture; offer it here.
  await page.route("**/api/v1/bootstrap", async (route) => {
    const response = await route.fetch({ headers: { ...await route.request().allHeaders(), "sec-fetch-site": "same-origin" } });
    const json = await response.json() as { capabilities?: Record<string, unknown> };
    await route.fulfill({ response, body: JSON.stringify({ ...json, capabilities: { ...json.capabilities, screen: true } }) });
  });
  await page.reload();
  await browserExpect(page.getByText("Connected", { exact: true })).toBeVisible();
  const opacity = "(el) => Number(getComputedStyle(el).opacity)";
  // ⌘K: its chunk mounts already open, and it still fades in (it was simply there).
  const palette = await frames(page, '[data-slot="command-dialog"]', opacity, () => page.keyboard.press("ControlOrMeta+k"), 1);
  expect(between(palette, 0, 0.95)).toBe(true);
  await page.keyboard.press("Escape");
  // The screen window: its chunk arrives after the shell has already shown it (held back here, so it surely does).
  await page.route(/\/assets\/screen-[\w-]+\.js$/, async (route) => { await new Promise((r) => setTimeout(r, 300)); await route.continue(); });
  const screen = await frames(page, "#screen-window", opacity, () => page.getByRole("button", { name: /^Screen/ }).click(), 1);
  expect(between(screen, 0, 0.95)).toBe(true);
  await page.keyboard.press("Escape");

  // A phone: the drawer slides in from the left (it is not in place on the first frame).
  await page.setViewportSize({ width: 390, height: 844 });
  await browserExpect(page.locator("#sidebar")).toHaveAttribute("aria-hidden", "true");
  const width = await page.locator("#sidebar").evaluate((el) => el.getBoundingClientRect().width);
  const drawer = await frames(page, "#sidebar", "(el) => el.getBoundingClientRect().x", () => page.getByRole("button", { name: /^Menu/ }).click(), 0);
  expect(between(drawer, -width + 4, -4)).toBe(true);
});

it("the history softens at both edges: a fade under the header and a taller one into the composer, neither over the scrollbar", async () => {
  // A history long enough to scroll, so there is a scrollbar to keep clear of.
  const store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
  for (let i = 0; i < 40; i++) store.append("dm:owner", { role: i % 2 ? "assistant" : "user", channel: "web", content: `Edge ${i}\n\nwith a second paragraph`, timestamp: Date.now() - 60_000 + i * 1_000 });
  await page.reload();
  const history = page.getByLabel("Conversation history");
  await browserExpect(history).toContainText("Edge 39");
  expect(await history.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
  const read = () => page.evaluate(() => ["chat-fade-top", "chat-fade"].map((slot) => {
    const el = document.querySelector<HTMLElement>(`[data-slot="${slot}"]`);
    const view = document.querySelector<HTMLElement>('[aria-label="Conversation history"]')!.getBoundingClientRect();
    if (!el) return null;
    const box = el.getBoundingClientRect();
    const scroller = document.querySelector<HTMLElement>('[aria-label="Conversation history"]')!;
    // Clear of the scrollbar: it stops short of the viewport's right padding, the strip the (thin, often overlay)
    // scrollbar is drawn in, whether or not it takes a gutter; and never in a click's way.
    const gutter = scroller.offsetWidth - scroller.clientWidth;
    const clear = box.right <= view.right - Math.max(gutter, parseFloat(getComputedStyle(scroller).paddingRight)) + 0.5;
    return { height: Math.round(box.height), top: Math.round(box.top - view.top), bottom: Math.round(view.bottom - box.bottom),
      image: getComputedStyle(el).backgroundImage.startsWith("linear-gradient"), clear, inert: getComputedStyle(el).pointerEvents === "none" };
  }));
  expect(await read()).toEqual([{ height: 20, top: 0, bottom: expect.any(Number), image: true, clear: true, inert: true },
    { height: 32, top: expect.any(Number), bottom: 0, image: true, clear: true, inert: true }]);
  // On a phone too (the inset there is smaller).
  await page.setViewportSize({ width: 390, height: 844 });
  await browserExpect.poll(read).toEqual([{ height: 20, top: 0, bottom: expect.any(Number), image: true, clear: true, inert: true },
    { height: 32, top: expect.any(Number), bottom: 0, image: true, clear: true, inert: true }]);
  await page.setViewportSize({ width: 1440, height: 900 });
});

it("the page comes in on a cold start — frame, then names, then what was loaded, all within 600ms — and never on moving around in it, nor under reduced motion", async () => {
  const store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
  store.append("dm:owner", { role: "user", channel: "web", content: "Intro hello", timestamp: Date.now() - 2_000 });
  store.append("dm:owner", { role: "assistant", channel: "web", content: "Intro reply", timestamp: Date.now() - 1_000 });
  // Every entrance animation the page runs, by layer, as it starts (polled each frame from the first script on),
  // with when it ends on the page's clock. `intro-slow` in sessionStorage slows the clock and the timers the page's
  // code reads (not the animations'), so what was loaded is always "there in the first moment" and its wiring is checked.
  await page.addInitScript(() => {
    const real = performance.now.bind(performance);
    const slow = Number(sessionStorage.getItem("intro-slow") || 1);
    if (slow > 1) {
      const t0 = real(); performance.now = () => t0 + (real() - t0) / slow;
      const timeout = window.setTimeout.bind(window);
      window.setTimeout = ((fn: TimerHandler, ms?: number, ...rest: unknown[]) => timeout(fn, (ms ?? 0) * slow, ...rest)) as typeof window.setTimeout;
    }
    const seen: Record<string, { delay: number; end: number }> = {};
    const flags: { attrAt?: number; viewFade?: true } = {};
    (window as typeof window & { __intro: unknown }).__intro = { seen, flags };
    const layer = (el: Element) => el.matches('[data-testid="app-header"]') ? "shell" : el.matches('[data-testid="header-title"]') ? "title"
      : el.matches('[data-intro="shell"]') ? "frame" : el.matches('[data-slot="message-scroller"]') ? "content"
      : el.matches("#sidebar nav") ? "nav" : el.closest("#sidebar") ? "sidebar"
      : el.matches('[role="tabpanel"]') ? "page" : el.closest("#study") ? "tabs" : "other";
    const look = () => {
      if (flags.attrAt === undefined && document.documentElement.hasAttribute("data-intro")) flags.attrAt = real();
      for (const animation of document.getAnimations()) {
        const name = (animation as CSSAnimation).animationName ?? "";
        const target = (animation.effect as KeyframeEffect | null)?.target;
        // A view's fade-in (switching views) never plays on a cold start: the entrance owns that moment.
        if (name === "view-fade") flags.viewFade = true;
        if (!name.startsWith("intro-") || !target) continue;
        const timing = animation.effect!.getComputedTiming();
        seen[layer(target)] ??= { delay: Number(timing.delay ?? 0), end: real() + Number(timing.endTime ?? 0) - Number(timing.localTime ?? 0) };
      }
      if (real() < 8_000) requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  });
  type Intro = { seen: Record<string, { delay: number; end: number }>; flags: { attrAt?: number; viewFade?: true } };
  const intro = () => page.evaluate(() => (window as typeof window & { __intro: Intro }).__intro);
  // A fresh load, read once what it loads is on screen (and its rise has had time to start).
  const coldStart = async (hash = "") => {
    await page.goto(`${url}/${hash}`);
    await page.reload();
    await browserExpect(page.locator('[data-connection="live"]')).toBeAttached();
    await browserExpect(hash ? page.getByRole("tabpanel") : page.getByLabel("Conversation history")).toContainText(hash ? /\S/ : "Intro reply");
    await page.waitForTimeout(1_000);
    return intro();
  };

  const { seen, flags } = await coldStart();
  await browserExpect(page.getByLabel("Conversation history")).toContainText("Intro reply");
  expect(flags.attrAt).toBeTypeOf("number");
  expect(flags.viewFade).toBeUndefined();
  // The frame and the names always play; what was loaded plays when its data is there in the first moment
  // (a slow start lets it just appear: checked below with the page's clock slowed).
  expect(Object.keys(seen)).toEqual(expect.arrayContaining(["frame", "nav", "shell", "title"]));
  expect(Object.keys(seen).filter((layer) => !["content", "frame", "nav", "shell", "sidebar", "title"].includes(layer))).toEqual([]);
  // Frame first, names a moment later, what was loaded last; all of it over within 600ms (a frame's slack).
  expect(seen.shell!.delay).toBe(0);
  expect(seen.frame!.delay).toBe(0);
  expect(seen.title!.delay).toBeGreaterThan(0);
  expect(seen.nav!.delay).toBe(seen.title!.delay);
  for (const entry of Object.values(seen)) expect(entry.end - flags.attrAt!).toBeLessThanOrEqual(600 + 20);
  // Over, and gone: nothing left to replay.
  expect(await page.evaluate(() => ({ attr: document.documentElement.hasAttribute("data-intro"), classes: document.querySelectorAll(".intro-rise, .intro-title, .intro-wait").length })))
    .toEqual({ attr: false, classes: 0 });

  // Moving around: the Study, Home and back to the conversation come in with their own view fades, not the entrance.
  const running = () => page.evaluate(() => document.getAnimations().filter((a) => ((a as CSSAnimation).animationName ?? "").startsWith("intro-")).length);
  await page.locator("#sidebar nav").getByRole("button", { name: "The Study" }).click();
  await browserExpect(page.getByRole("tabpanel")).toBeVisible();
  expect(await running()).toBe(0);
  expect(await page.locator("#study").evaluate((el) => el.outerHTML.includes("intro-"))).toBe(false);
  await page.locator("#sidebar nav button").nth(0).click();
  await browserExpect(page.getByLabel("Conversation history")).toBeVisible();
  expect(await running()).toBe(0);

  // What was loaded rises after the names, wherever the page opens: the conversation and the sidebar's list,
  // and the Study's tabs (with the names) and page.
  await page.evaluate(() => sessionStorage.setItem("intro-slow", "30"));
  const slowed = await coldStart();
  expect(Object.keys(slowed.seen)).toEqual(expect.arrayContaining(["content", "sidebar"]));
  expect(slowed.seen.content!.delay).toBeGreaterThan(slowed.seen.title!.delay);
  const study = await coldStart("#study/todos");
  expect(Object.keys(study.seen)).toEqual(expect.arrayContaining(["page", "tabs"]));
  expect(study.flags.viewFade).toBeUndefined();
  await page.evaluate(() => sessionStorage.removeItem("intro-slow"));

  // Reduced motion: the page is simply there.
  await page.emulateMedia({ reducedMotion: "reduce" });
  const reduced = await coldStart();
  await browserExpect(page.getByLabel("Conversation history")).toContainText("Intro reply");
  expect(reduced).toEqual({ flags: {}, seen: {} });
});
