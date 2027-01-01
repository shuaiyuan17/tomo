import { expect, it, vi } from "vitest";
import { expect as browserExpect, type Locator, type Page } from "@playwright/test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { SessionStore, mockConfig, mockSdk } from "../helpers/agent-harness.js";
import { browser, channel, page, url, useChatPage } from "./chat-harness.js";
import { watchBus } from "../../src/watch/bus.js";
import { solidPng } from "../helpers/png.js";
import { expectSlide, slideFrames } from "../helpers/motion-frames.js";
import { settledScroll } from "../helpers/e2e-box.js";

/** One flick: another still on its way when the test goes on would scroll what it looks at. */
async function toTheTop(history: Locator): Promise<void> {
  await page.mouse.wheel(0, -200_000);
  await browserExpect.poll(() => history.evaluate((el) => el.scrollTop)).toBe(0);
}

/** Reading the conversation: entrances, tool calls and traces, scrolling and Load earlier, the jump pill, bubbles, a phone's width. Shared setup: chat-harness.ts. */
useChatPage();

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
  await page.waitForTimeout(400); // wait-ok: a window in which no entrance may play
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
  await page.waitForTimeout(400); // wait-ok: a window in which no entrance may play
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
  await page.waitForTimeout(500); // wait-ok: a window in which no entrance may be cut short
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

it("what Tomo's own tools left behind opens under its row, the raw data behind a button at its end; a long pane's copy button without a clipboard selects all of it", async () => {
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
  // task_spawn is a row under the reply: its brief is what it opens to, and only there.
  const started = { name: /^Started a task: Cards/ };
  await browserExpect(history.getByRole("button", started)).toBeVisible();
  await browserExpect(history).not.toContainText("Build the cards");
  await history.getByRole("button", started).click();
  const card = history.getByRole("group", { name: /Started a task/ });
  await browserExpect(card).toHaveText(/^Build the cards/);
  expect(await history.textContent()).not.toContain("mcp__tomo-internal");
  const raw = history.getByRole("button", { name: "Raw data" });
  await raw.click();
  await browserExpect(card.locator("[data-slot=activity-raw]")).toContainText("mcp__tomo-internal__task_spawn");
  await browserExpect(card.locator("[data-slot=activity-raw]")).toContainText("Started s12 (active).");
  await history.getByRole("button", { name: /Read \/repo\/long\.txt/ }).click();
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true }));
  await history.getByRole("button", { name: "Copy Output" }).first().click();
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
  await page.waitForTimeout(300); // wait-ok: a window in which the line must not appear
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
  // A new turn from another channel does not pull the reader to it either.
  store.append("dm:owner", { role: "user", channel: "telegram", content: "Asked from the phone.", timestamp: Date.now() + 1 });
  watchBus.publish({ type: "transcript", ts: Date.now(), sessionKey: "dm:owner", role: "user", channel: "telegram", text: "x" });
  await browserExpect(page.getByRole("button", { name: "2 new messages, jump to latest" })).toBeVisible();
  await page.waitForTimeout(300); // wait-ok: a window in which the scroll position must not move
  expect(await history.evaluate((el) => el.scrollTop)).toBe(top);
  await page.getByRole("button", { name: "2 new messages, jump to latest" }).focus();
  // Its words stay until it is gone (the count clears as soon as the view heads for the end): it never shrinks to its arrow.
  const wide = await page.locator("[data-slot=jump-to-latest]").evaluate((el) => Math.round(el.getBoundingClientRect().width));
  // Read at every change to the page from the key press until it is gone, as the change is made (not on the frames a
  // machine has time to draw): it leaves by fading (there, closed), with its words all the while.
  await page.evaluate(() => {
    const w = window as typeof window & { pill$: Array<{ state: string; width: number }>; pillGone$: boolean }; w.pill$ = []; w.pillGone$ = false;
    const read = () => {
      const el = document.querySelector<HTMLElement>("[data-slot=jump-to-latest]");
      if (!el) { w.pillGone$ = true; watch.disconnect(); return; }
      w.pill$.push({ state: el.dataset.state ?? "", width: Math.round(el.getBoundingClientRect().width) });
    };
    const watch = new MutationObserver(read);
    watch.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
  });
  await page.keyboard.press("Enter");
  await browserExpect.poll(() => page.evaluate(() => (window as typeof window & { pillGone$: boolean }).pillGone$), { timeout: 10_000 }).toBe(true);
  const states = await page.evaluate(() => (window as typeof window & { pill$: Array<{ state: string; width: number }> }).pill$);
  const told = states.map((at) => `${at.state}:${at.width}`).join(" ");
  expect(states.some((at) => at.state === "closed"), told).toBe(true);
  expect(Math.min(...states.map((at) => at.width)), told).toBe(wide);
  // The jump has landed before the view is scrolled by hand below: a write to scrollTop ends a smooth
  // scroll where it is, short of the end, and from there the view follows nothing.
  await browserExpect.poll(() => history.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(2);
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

it("opens at the last message, however much came since the reader's own; a sent message (a tall picture too) is just fully shown, no screen of blank under it, and the reply is followed while the reader stays at the end", async () => {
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
  await browserExpect(history).toContainText("Reply 29.");
  // The absolute end, though the last answer is taller than the screen and the last question far above.
  await browserExpect.poll(() => history.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(2);
  // Dragging the scrollbar (a pointer on the viewport itself, then a scroll) lets go of the end:
  // a row growing afterwards does not snap the reader back to it.
  await history.evaluate((el) => { el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })); el.scrollTop -= 300; });
  const dragged = await settledScroll(history);
  await history.evaluate((el) => {
    el.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    const block = document.createElement("div"); block.style.height = "100px"; [...el.querySelectorAll("article.message")].at(-1)!.append(block);
  });
  await page.waitForTimeout(300); // wait-ok: a window in which the reader must not be snapped back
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
  const reading = await settledScroll(history);
  sdk.pushEvent({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: tall(103) }] } });
  await browserExpect(history).toContainText("Reply 103.");
  await page.waitForTimeout(300); // wait-ok: a window in which the reader must not be pulled down
  expect(await history.evaluate((el) => el.scrollTop)).toBe(reading);
  expect(await gap()).toBeGreaterThan(400);
  await browserExpect(page.getByRole("button", { name: /jump to latest/i })).toBeVisible();
  release("The end of it.");
  await browserExpect(page.locator("article.message.assistant").filter({ hasText: "The end of it." })).toBeVisible();
  await page.waitForTimeout(300); // wait-ok: a window in which the reader must not be pulled down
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
  // A single flick must reach the actual page boundary as soon as pagination is offered.
  await page.addInitScript(() => {
    const observer = new MutationObserver(() => {
      if (![...document.querySelectorAll("button")].some((button) => button.textContent === "Load earlier messages")) return;
      observer.disconnect();
      document.documentElement.dataset.rowsAtPagination = String(document.querySelectorAll("article.message").length);
    });
    observer.observe(document, { childList: true, subtree: true });
  });
  await page.reload();
  const history = page.getByLabel("Conversation history");
  const earlier = page.getByRole("button", { name: "Load earlier messages" });
  await browserExpect(earlier).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.dataset.rowsAtPagination)).toBe("100");
  await history.hover();
  await toTheTop(history);
  const article = history.locator("article.message").filter({ hasText: /^.*Message 30\b/ }).first();
  const top = () => article.evaluate((el) => Math.round(el.getBoundingClientRect().top));
  const before = await top();
  await earlier.click();
  await browserExpect(history).toContainText("Message 0");
  await browserExpect.poll(async () => Math.abs(await top() - before)).toBeLessThanOrEqual(1);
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
  await toTheTop(history);
  const firstRow = () => history.evaluate((el) => {
    const view = el.getBoundingClientRect();
    const row = [...el.querySelectorAll<HTMLElement>("[data-message-id]")].find((r) => r.getBoundingClientRect().bottom > view.top)!;
    return { id: row.dataset.messageId!, top: Math.round(row.getBoundingClientRect().top - view.top) };
  });
  const before = await firstRow();
  await earlier.click();
  await browserExpect(history).toContainText("Message 0");
  const row = history.locator(`[data-message-id="${before.id}"]`);
  await browserExpect.poll(async () => Math.abs(await topOf(row) - before.top)).toBeLessThanOrEqual(1);
  // A picture loading (here: a row growing by 400px) above the view leaves the reader where they are.
  const reading = await firstRow();
  await history.evaluate((el) => {
    const view = el.getBoundingClientRect();
    const above = [...el.querySelectorAll("article.message")].filter((a) => a.getBoundingClientRect().bottom < view.top).at(-1)!;
    const block = document.createElement("div"); block.style.height = "400px"; above.append(block);
  });
  await browserExpect.poll(async () => Math.abs(await topOf(history.locator(`[data-message-id="${reading.id}"]`)) - reading.top)).toBeLessThanOrEqual(1);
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
  await page.getByTestId("conversation-work").getByRole("button").click();
  await page.getByRole("dialog").getByRole("button", { name: /Check the screenshot/ }).click();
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
      // The tick is in the line under the bubble, so the bubble keeps no room for it.
      ticked: t.top >= b.bottom && t.left >= m.left && t.right <= m.right };
  });
  await browserExpect.poll(async () => { const m = await measure(own); return m.bubble < m.column * 0.4 && m.ticked && m.right; }).toBe(true);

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
    // The picture stays inside its column (85% of a 320px screen is less than its 280px) and ends where its words do.
    await browserExpect.poll(() => picture.evaluate((el) => {
      const c = el.querySelector('[data-slot="owner-column"]')!.getBoundingClientRect(); const i = el.querySelector("img")!.getBoundingClientRect();
      return i.width > 100 && i.left >= c.left - 0.5 && Math.abs(i.right - el.querySelector(".own-bubble")!.getBoundingClientRect().right) < 0.5;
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
      // The document's card fits its column; the agent's pill stays in the column, its name cut short.
      const card = history.locator("article.message.user [data-file-card]");
      expect(await card.evaluate((el) => { const c = el.getBoundingClientRect(), b = el.closest('[data-slot="owner-column"]')!.getBoundingClientRect(); return c.left >= b.left - 0.5 && c.right <= b.right + 0.5; })).toBe(true);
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
