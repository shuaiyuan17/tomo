import { expect, it, vi } from "vitest";
import { expect as browserExpect, type Page } from "@playwright/test";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { SessionStore, drainQueue, makeMsg, mockConfig, mockSdk } from "../helpers/agent-harness.js";
import { agent, browser, channel, page, provider, supervisor, url, useChatPage } from "./chat-harness.js";
import { webSessionId } from "../../src/web/owner.js";
import { watchBus } from "../../src/watch/bus.js";
import { transcriptFileStem } from "../../src/sessions/transcript-names.js";
import { holdNext } from "../helpers/motion-frames.js";
import { settledBox } from "../helpers/e2e-box.js";

/** The chat's shell and composer: access, the Tasks rail, lazy chunks, drafts, tasks, the top bar and how the page comes in. Shared setup: chat-harness.ts. */
useChatPage();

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

it("an interrupted message is a problem in the composer status until the owner writes again, and not once more after a reload", async () => {
  const internals = channel as unknown as { now: () => number; state(id: string, state: string): void };
  const status = page.locator(".feedback");
  const interrupted = /Interrupted by a restart/;
  mockSdk.responseFn = () => "Done.";
  let requestId = "";
  page.on("request", (request) => { if (request.method() === "POST" && request.url().endsWith("/api/v1/messages")) requestId = JSON.parse(request.postData() ?? "{}").requestId; });
  const send = async (text: string, replies: number) => {
    await page.getByRole("textbox", { name: "Message Tomo" }).fill(text);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await browserExpect(page.locator("article.message.assistant").filter({ hasText: "Done." })).toHaveCount(replies);
    await browserExpect.poll(() => channel.request(requestId).state).toBe("completed");
  };
  await send("first", 1);
  // As a restart leaves a message the transcript has: interrupted, its text let go.
  internals.state(requestId, "interrupted");
  await browserExpect(status).toContainText(interrupted);
  await page.reload();
  await browserExpect(status).toContainText(interrupted);

  await send("second", 2);
  await browserExpect(status).not.toContainText(interrupted);
  // An hour on, a fresh snapshot has the interrupted request but no longer the one after it.
  internals.now = () => Date.now() + 60 * 60_000;
  expect(channel.snapshot().requests.map((request) => request.state)).toEqual(["interrupted"]);
  await page.reload();
  await browserExpect(page.locator("article.message.assistant").filter({ hasText: "Done." })).toHaveCount(2);
  // The interrupted one is known to the page (its bubble says so) and yet not the composer's news.
  await browserExpect(page.locator("article.message.user").filter({ hasText: "first" })).toContainText("Interrupted");
  await browserExpect(status).not.toContainText(interrupted);

  // Enough replies since that neither message is on the page of history a reload reads.
  const store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
  for (let i = 1; i <= 120; i++) store.append("dm:owner", { role: "assistant", content: `Report ${i}.`, channel: "telegram", timestamp: Date.now() });
  await page.reload();
  await browserExpect(page.getByText("Report 120.", { exact: true })).toBeVisible();
  await browserExpect(page.locator("article.message.user")).toHaveCount(0);
  await browserExpect(status).not.toContainText(interrupted);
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

it("a Tasks rail drag whose release never reaches the page still ends: no guide line or drag cursor stays, and the width is kept", async () => {
  await page.getByRole("button", { name: /^Tasks/ }).click();
  const rail = page.locator("#tasks-rail");
  await browserExpect(rail).toHaveAttribute("data-state", "open");
  await browserExpect.poll(() => rail.evaluate((el) => getComputedStyle(el).marginRight)).toBe("0px");
  const handle = page.getByRole("separator", { name: "Resize the Tasks panel" });
  const guide = page.getByTestId("rail-guide");
  const dragTo = async (width: number) => {
    const box = (await handle.boundingBox())!;
    await page.mouse.move(box.x + 2, box.y + 200);
    await page.mouse.down();
    await page.mouse.move(1440 - width, box.y + 200, { steps: 5 });
    await browserExpect(guide).toBeVisible();
    await browserExpect(page.locator("body")).toHaveClass(/rail-resizing/);
  };
  const ended = async (width: number) => {
    await browserExpect(guide).toBeHidden();
    await browserExpect(page.locator("body")).not.toHaveClass(/rail-resizing/);
    await browserExpect(handle).toHaveAttribute("aria-valuenow", String(width));
  };

  // The handle loses the pointer, and the button comes up over the chat.
  await dragTo(500);
  await handle.evaluate((el) => el.releasePointerCapture([...Array(100).keys()].find((id) => el.hasPointerCapture(id))!));
  await page.mouse.move(400, 400);
  await ended(500);
  await page.mouse.up();

  // The pointer is still the handle's, but the button came up unseen: the next move says no button is down.
  await dragTo(600);
  await handle.evaluate((el) => el.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 300, buttons: 0 })));
  await ended(600);
  await page.mouse.up();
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
  // Wait for automatic preloading before signalling interest in the Study.
  await browserExpect.poll(() => page.evaluate(() => performance.getEntriesByType("resource").some((entry) => /\/assets\/tasks-panel-/.test(entry.name)))).toBe(true);
  expect(chunks).toHaveLength(0);
  await page.getByRole("button", { name: "The Study" }).focus();
  await browserExpect.poll(() => chunks.length).toBe(1);
  expect(await page.evaluate(() => {
    const study = performance.getEntriesByType("resource").find((entry) => /\/assets\/study-[\w-]+\.js$/.test(entry.name))!;
    return study.startTime - performance.getEntriesByName("first-contentful-paint")[0].startTime;
  })).toBeGreaterThan(500);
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
  await page.reload();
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

it("a view fetched ahead is there with the change that opens it, never after an empty placeholder", async () => {
  const urls = () => page.evaluate(() => performance.getEntriesByType("resource").map((entry) => entry.name).filter((name) => /\/(tasks-panel|scheduled-section|home-page|shelf-page|study)-[\w-]+\.js$/.test(name)));
  for (const name of ["Home", "Shelf", "The Study"]) await page.getByRole("button", { name, exact: true }).first().hover();
  await browserExpect.poll(async () => (await urls()).length).toBe(5);
  // The page's own modules: each import settles once that one has arrived and run. (A string: Vitest rewrites `import()` in a function.)
  await page.evaluate(`Promise.all(${JSON.stringify(await urls())}.map((url) => import(url))).then(() => {})`);
  // The first change to the page that shows `opened`: is `content` already in it?
  const first = async (opened: string, title: string | null, content: string, open: () => Promise<unknown>) => {
    await page.evaluate(([opened, title, content]) => {
      const w = window as typeof window & { __first: Promise<boolean> };
      w.__first = new Promise((done) => {
        const watch = new MutationObserver(() => {
          const at = document.querySelector(opened!);
          if (!at || (title !== null && at.textContent !== title)) return;
          watch.disconnect(); done(!!document.querySelector(content!));
        });
        watch.observe(document.body, { childList: true, subtree: true, characterData: true });
      });
    }, [opened, title, content]);
    await open();
    return page.evaluate(() => (window as typeof window & { __first: Promise<boolean> }).__first);
  };
  const go = (hash: string) => () => page.evaluate((to) => { window.location.hash = to; }, hash);
  const title = '[data-testid="header-title"]';
  expect(await first(title, "The Study", "#study", go("study/todos"))).toBe(true);
  expect(await first(title, "Shelf", "#shelf", go("shelf"))).toBe(true);
  expect(await first(title, "Home", "#home", go("home"))).toBe(true);
  await go("")();
  expect(await first("#tasks-rail", null, "#tasks-rail [data-tasks-close]", () => page.getByRole("button", { name: /^Tasks/ }).click())).toBe(true);
});

it("the Tasks and quick-jump chunks: fetched soon after load without being opened; one that comes late still gets focus, one that fails says so", async () => {
  const loaded = () => page.evaluate(() => performance.getEntriesByType("resource").flatMap((entry) =>
    /\/(tasks-panel|command-palette|home-page|shelf-page|study)-[\w-]+\.js$/.exec(entry.name)?.[1] ?? []).sort());
  await browserExpect.poll(loaded).toEqual(["command-palette", "tasks-panel"]);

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
  await page.getByRole("button", { name: "Context window, 3% used" }).click();
  const context = page.getByRole("dialog", { name: "Context window" });
  await browserExpect(context.locator("[data-meter-row]")).toHaveAttribute("title", /^5,000 \/ 200,000/);
  const meter = page.getByRole("progressbar", { name: "Context tokens used" });
  await browserExpect(meter).toHaveAttribute("aria-valuenow", "2.5");
  await browserExpect(meter).toHaveAttribute("aria-valuemax", "100");
  await page.keyboard.press("Escape");
  await browserExpect(context).toHaveCount(0);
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
  await page.waitForTimeout(500); // wait-ok: a window in which no second prompt may go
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
  // What the conversation started is on its message box: the rail has none of it, nor its number.
  const toggle = page.getByRole("button", { name: "Tasks", exact: true });
  await browserExpect(toggle).toHaveAttribute("aria-pressed", "false");
  // Desktop: pinned rail, not modal, persisted across reloads.
  await toggle.click();
  await browserExpect(page.getByRole("complementary", { name: "Tasks" })).toContainText("No tasks right now.");
  await page.getByTestId("conversation-work").getByRole("button").click();
  await browserExpect(page.getByRole("dialog", { name: "Running in the background" })).toContainText("Reading src/web");
  // Only the task that outlives the reply is tagged; the one the turn is waiting on is not.
  await browserExpect(page.getByTestId("task-background")).toHaveCount(1);
  await browserExpect(page.getByRole("button", { name: /Map the repo/ }).getByTestId("task-background")).toHaveText("background");
  await browserExpect(page.getByRole("button", { name: /Check the tests/ })).not.toContainText("background");
  await page.keyboard.press("Escape");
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
  await page.getByTestId("conversation-work").getByRole("button").click();
  const work = page.getByRole("dialog", { name: "Running in the background" });
  await work.getByRole("button", { name: /Review the release/ }).click();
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
  await work.getByRole("button", { name: "Back", exact: true }).click();
  await browserExpect(work.getByRole("button", { name: /Review the release/ })).toBeVisible();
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
  await page.getByTestId("conversation-work").getByRole("button").click();
  const work = page.getByRole("dialog", { name: "Running in the background" });
  await work.getByRole("button", { name: /Check the tests/ }).click();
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
  await browserExpect(work).toContainText("Working · background");
  await stop.click();
  await browserExpect.poll(() => calls.at(-1)).toBe("stop dm:owner f1");
  // Ended: nothing left to act on.
  watchBus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [{ ...task(true), status: "stopped" }] });
  await browserExpect(stop).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: /^Session/ }).click();
  await page.getByRole("menuitemradio", { name: /Test group/ }).click();
  await browserExpect(page.getByRole("menu")).toHaveCount(0);
  await browserExpect(page.getByRole("button", { name: /^Session/ })).toBeFocused();
  await page.getByTestId("conversation-work").getByRole("button").click();
  await work.getByRole("button", { name: /Group work/ }).click();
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
  await page.getByRole("button", { name: /1 running in the background/ }).click();
  await page.getByRole("dialog", { name: "Running in the background" }).getByRole("button", { name: /Bring the watcher back up/ }).click();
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
  await page.waitForTimeout(300); // wait-ok: a window in which nothing may be sent
  expect(mockSdk.promptsBySession).toHaveLength(0);
  await browserExpect(input).toHaveValue("ni hao");
  // A later, ordinary Enter sends.
  mockSdk.responseFn = () => "Got it.";
  await input.press("Enter");
  await browserExpect(page.getByText("Got it.", { exact: true })).toBeVisible();
});

it("sends what the field holds, even text committed after the last change React saw", async () => {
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

it("a tooltip opens on keyboard focus and on hover, never on focus handed back after a click (closing the Tasks rail)", async () => {
  const tasks = page.getByRole("button", { name: /^Tasks/ });
  const tooltip = page.getByRole("tooltip", { name: "Tasks" });
  await tasks.click();
  await browserExpect(page.locator("#tasks-rail")).toHaveAttribute("data-state", "open");
  await page.getByRole("button", { name: "Close tasks" }).click();
  await browserExpect(page.locator("#tasks-rail")).toHaveCount(0);
  // Focus goes back to the button that opened the rail (for the keyboard), with no tooltip on it.
  await browserExpect(tasks).toBeFocused();
  await page.waitForTimeout(800); // wait-ok: a window in which no tooltip may show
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

it("asks Tomo to compact from the context ring; greyed out while tasks run", async () => {
  mockSdk.responseFn = () => "NO_REPLY";
  await page.getByRole("button", { name: /^Context window/ }).click();
  const button = page.getByRole("button", { name: "Compact context" });
  await browserExpect(button).toBeEnabled();
  watchBus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [{ taskId: "a1", taskType: "local_agent", description: "x", ambient: false, background: true, startedAt: Date.now() }] });
  await browserExpect(button).toBeDisabled();
  await browserExpect(page.getByText("1 task running. Wait for it to finish.")).toBeVisible();
  watchBus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [] });
  await browserExpect(button).toBeEnabled();
  await button.click();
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

it("the top bar is 45px on every screen and holds only the wordmark and where you are; nothing while connected, the words when not", async () => {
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
  // ...and no mark stands in for them: the bar ends with its last button.
  const tail = await page.locator("header > div:last-child").evaluate((el) => el.getBoundingClientRect().right - [...el.querySelectorAll("button")].at(-1)!.getBoundingClientRect().right);
  expect(Math.abs(tail)).toBeLessThanOrEqual(1);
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
  // Shown, not only to screen readers.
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

/**
 * What `read` says of `selector` with the first animation of `property` that `act` gives it held a quarter of the way
 * through. A busy machine draws no frame of a 180 ms fade; a held one is there to read.
 */
async function partway(selector: string, property: string, read: string, act: () => Promise<void>): Promise<number> {
  const hold = await holdNext<number>(page, selector, read, { at: [0.25], name: property });
  await act();
  const held = await hold.caught();
  expect(held, `no ${property} animation on ${selector}`).not.toBeNull();
  return held!.readings[0]!;
}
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
  const palette = await partway('[data-slot="command-dialog"]', "opacity", opacity, () => page.keyboard.press("ControlOrMeta+k"));
  expect(palette).toBeGreaterThan(0);
  expect(palette).toBeLessThan(0.95);
  await browserExpect(page.locator('[data-slot="command-dialog"]')).toHaveCSS("opacity", "1");
  await page.keyboard.press("Escape");
  // The screen window: its chunk arrives after the shell has already shown it (held back here, so it surely does).
  await page.route(/\/assets\/screen-[\w-]+\.js$/, async (route) => { await new Promise((r) => setTimeout(r, 300)); await route.continue(); });
  const screen = await partway("#screen-window", "opacity", opacity, () => page.getByRole("button", { name: /^Screen/ }).click());
  expect(screen).toBeGreaterThan(0);
  expect(screen).toBeLessThan(0.95);
  await browserExpect(page.locator("#screen-window")).toHaveCSS("opacity", "1");
  await page.keyboard.press("Escape");

  // A phone: the drawer slides in from the left (it is not in place on the first frame).
  await page.setViewportSize({ width: 390, height: 844 });
  await browserExpect(page.locator("#sidebar")).toHaveAttribute("aria-hidden", "true");
  const width = await page.locator("#sidebar").evaluate((el) => el.getBoundingClientRect().width);
  const x = "(el) => el.getBoundingClientRect().x";
  const drawer = await partway("#sidebar", "translate", x, () => page.getByRole("button", { name: /^Menu/ }).click());
  expect(drawer).toBeGreaterThan(-width + 4);
  expect(drawer).toBeLessThan(-4);
  await browserExpect.poll(() => page.locator("#sidebar").evaluate((el) => el.getBoundingClientRect().x)).toBe(0);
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
  // Every entrance animation the page runs, by layer, as it starts (its `animationstart`, which comes however few
  // frames the machine draws of it), with when it is set to end: from the moment its element was put on the page or
  // given its class, not the frame that started it (how long after that the machine draws a frame is the machine's).
  // `shownAt`: the page's first render going on (before it, nothing shows; how long it takes is the machine's).
  // `intro-slow` in sessionStorage slows the clock and the timers the page's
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
    const flags: { attrAt?: number; shownAt?: number; viewFade?: true } = {};
    (window as typeof window & { __intro: unknown }).__intro = { seen, flags };
    // When each element came, or was given an entrance class, as the change is made (before any frame shows it).
    const placed = new WeakMap<Element, number>();
    new MutationObserver((records) => {
      const at = real();
      for (const record of records) {
        if (record.type === "attributes") {
          if (record.target === document.documentElement && record.attributeName === "data-intro") flags.attrAt ??= document.documentElement.hasAttribute("data-intro") ? at : undefined;
          // Only the class that starts an entrance (another change to the element would move nothing).
          else if (record.attributeName === "class" && /\bintro-/.test((record.target as Element).className) && !/\bintro-/.test(record.oldValue ?? "")) placed.set(record.target as Element, at);
          continue;
        }
        for (const node of record.addedNodes) {
          if (!(node instanceof Element)) continue;
          if (node.parentElement?.closest("#root")) flags.shownAt ??= at;
          placed.set(node, at);
          for (const inner of node.querySelectorAll("*")) placed.set(inner, at);
        }
      }
    }).observe(document, { subtree: true, childList: true, attributes: true, attributeOldValue: true, attributeFilter: ["class", "data-intro"] });
    const layer = (el: Element) => el.matches('[data-testid="app-header"]') ? "shell" : el.matches('[data-testid="header-title"]') ? "title"
      : el.matches('[data-intro="shell"]') ? "frame" : el.matches('[data-slot="message-scroller"]') ? "content"
      : el.matches("#sidebar nav") ? "nav" : el.closest("#sidebar") ? "sidebar"
      : el.matches('[role="tabpanel"]') ? "page" : el.closest("#study") ? "tabs" : "other";
    document.addEventListener("animationstart", (event) => {
      const name = event.animationName, target = event.target as Element;
      // A view's fade-in (switching views) never plays on a cold start: the entrance owns that moment.
      if (name === "view-fade") flags.viewFade = true;
      const animation = target.getAnimations().find((a) => (a as CSSAnimation).animationName === name);
      if (!name.startsWith("intro-") || !animation) return;
      const timing = animation.effect!.getComputedTiming();
      seen[layer(target)] ??= { delay: Number(timing.delay ?? 0), end: Math.max(placed.get(target) ?? 0, flags.attrAt ?? 0) + Number(timing.endTime ?? 0) };
    }, true);
  });
  type Intro = { seen: Record<string, { delay: number; end: number }>; flags: { attrAt?: number; shownAt?: number; viewFade?: true } };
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
  // On before the page's first render shows: its first frame is the entrance's first.
  expect(flags.shownAt).toBeGreaterThanOrEqual(flags.attrAt!);
  expect(flags.viewFade).toBeUndefined();
  // The frame and the names always play; what was loaded plays when its data is there in the first moment
  // (a slow start lets it just appear: checked below with the page's clock slowed).
  expect(Object.keys(seen)).toEqual(expect.arrayContaining(["frame", "nav", "shell"]));
  expect(Object.keys(seen).filter((layer) => !["content", "frame", "nav", "shell", "sidebar"].includes(layer))).toEqual([]);
  // Frame first, names a moment later, what was loaded last; all of it over within 600ms of the page showing (a frame's slack).
  expect(seen.shell!.delay).toBe(0);
  expect(seen.frame!.delay).toBe(0);
  expect(seen.nav!.delay).toBeGreaterThan(0);
  for (const entry of Object.values(seen)) expect(entry.end - flags.shownAt!).toBeLessThanOrEqual(600 + 20);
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
  expect(slowed.seen.content!.delay).toBeGreaterThan(slowed.seen.nav!.delay);
  const study = await coldStart("#study/todos");
  expect(Object.keys(study.seen)).toEqual(expect.arrayContaining(["page", "tabs"]));
  expect(study.flags.viewFade).toBeUndefined();
  await page.evaluate(() => sessionStorage.removeItem("intro-slow"));

  // Reduced motion: the page is simply there.
  await page.emulateMedia({ reducedMotion: "reduce" });
  const reduced = await coldStart();
  await browserExpect(page.getByLabel("Conversation history")).toContainText("Intro reply");
  expect(reduced).toEqual({ flags: { shownAt: expect.any(Number) }, seen: {} });
});
