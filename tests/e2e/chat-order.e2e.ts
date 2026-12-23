import { expect, it, vi } from "vitest";
import { expect as browserExpect } from "@playwright/test";
import { appendFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { makeMsg, mockConfig, mockSdk } from "../helpers/agent-harness.js";
import { page, provider, useChatPage } from "./chat-harness.js";
import { watchBus } from "../../src/watch/bus.js";

/** A turn that talks and works by turns: its words and steps stand in the order they came, while it runs and once it is recorded. Shared setup: chat-harness.ts. */
useChatPage();

const SDK_SESSION = "mock-sdk-session-123";
const pause = (ms = 30) => new Promise((done) => setTimeout(done, ms));
/** One line of the SDK's own transcript, which the chat reads the turn's calls from. */
async function wrote(type: "assistant" | "user", content: unknown): Promise<void> {
  await pause();
  mkdirSync(mockConfig.sdkSessionsDir, { recursive: true });
  appendFileSync(resolve(mockConfig.sdkSessionsDir, `${SDK_SESSION}.jsonl`),
    JSON.stringify({ type, isSidechain: false, timestamp: new Date().toISOString(), message: { role: type, content: [content] } }) + "\n");
  watchBus.publish({ type: "tool.start", ts: Date.now(), sessionKey: "dm:owner", tool: "Bash" } as never);
}
const starts = (id: string, description: string) => wrote("assistant", { type: "tool_use", id, name: "Bash", input: { command: "true", description } });
const ends = (id: string) => wrote("user", { type: "tool_result", tool_use_id: id, content: "ok" });
async function says(text: string): Promise<void> {
  await pause();
  mockSdk.queryControllers.at(-1)!.pushEvent({ type: "assistant", parent_tool_use_id: null, timestamp: new Date().toISOString(), message: { content: [{ type: "text", text }] } });
}
const history = () => page.getByLabel("Conversation history");
const input = () => page.getByRole("textbox", { name: "Message Tomo" });
/** The steps shown as running. */
const running = () => history().locator("[data-slot=trace-line]").filter({ has: page.locator("[data-slot=running-mark]") });
/** What shows, top to bottom, of `texts`: each with where it stands in the view. */
const shown = (texts: string[]) => history().evaluate((el, texts) => {
  const found: Array<{ text: string; top: number }> = [];
  const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let node = walk.nextNode(); node; node = walk.nextNode()) {
    const text = texts.find((t) => node.textContent?.trim().startsWith(t));
    if (!text) continue;
    const range = document.createRange(); range.selectNode(node);
    found.push({ text, top: range.getBoundingClientRect().top });
  }
  return found.sort((a, b) => a.top - b.top);
}, texts);
const order = async (texts: string[]) => (await shown(texts)).map(({ text }) => text);
const shot = async (name: string) => { if (!process.env.CHAT_ORDER_SHOTS) return; await page.waitForTimeout(500); await page.screenshot({ path: resolve(process.env.CHAT_ORDER_SHOTS, `${name}.png`) }); };

/** A turn first, so the conversation has its SDK session; the next one's end is in the test's hands. */
async function begin(): Promise<(text: string) => void> {
  mockSdk.responseFn = () => "Good morning.";
  await input().fill("Morning"); await input().press("Enter");
  await browserExpect(page.locator(".feedback .sr-only")).toHaveText(/Completed/);
  let answer!: (text: string) => void;
  mockSdk.responseFn = () => new Promise<string>((done) => { answer = done; });
  return (text) => answer(text);
}

it("words and steps alternate in the order they came: while the turn runs, once it is recorded, after a reload", async () => {
  const finish = await begin();
  await input().fill("What changed in the schedule?"); await input().press("Enter");
  await browserExpect(page.locator("[data-slot=thinking-dots]")).toBeVisible();
  await says("Go ahead, I will look it up.");
  await browserExpect(history()).toContainText("Go ahead, I will look it up.");
  await starts("b1", "Fetch the schedule");
  const live = ["What changed", "Go ahead", "Fetch the schedule"];
  await browserExpect.poll(() => order(live)).toEqual(live);
  await browserExpect(running()).toHaveText(/Fetch the schedule/);
  await shot("1-first-step");

  await ends("b1");
  await says("Got it. Now the older one.");
  await starts("b2", "Compare the two");
  const all = ["What changed", "Go ahead", "Fetch the schedule", "Got it.", "Compare the two"];
  await browserExpect.poll(() => order(all)).toEqual(all);
  // Only the step at the bottom is running.
  await browserExpect(running()).toHaveCount(1);
  await browserExpect(running()).toHaveText(/Compare the two/);
  await browserExpect(history().getByText("Reply in progress")).toHaveCount(1);
  await shot("2-second-step");

  await ends("b2");
  await says("Two days moved.");
  const said = [...all, "Two days moved."];
  await browserExpect.poll(() => order(said)).toEqual(said);
  await page.waitForTimeout(600);
  const before = await shown(said);
  await shot("3-last-words");

  finish("NO_REPLY");
  await browserExpect(history().getByText("Reply in progress")).toHaveCount(0);
  await page.waitForTimeout(600);
  const recorded = await shown(said);
  expect(recorded.map(({ text }) => text)).toEqual(said);
  for (const [i, { top }] of recorded.entries()) expect(Math.abs(top - before[i]!.top), said[i]).toBeLessThanOrEqual(1);
  await shot("4-recorded");

  await page.reload();
  await browserExpect.poll(() => order(said)).toEqual(said);
  await page.waitForTimeout(600);
  const reloaded = await shown(said);
  for (const [i, { top }] of reloaded.entries()) expect(Math.abs(top - before[i]!.top), said[i]).toBeLessThanOrEqual(1);
  await shot("5-reloaded");
});

it("a message sent while the turn works stands between what came before it and what came after", async () => {
  const finish = await begin();
  await input().fill("Check the route"); await input().press("Enter");
  await browserExpect(page.locator("[data-slot=thinking-dots]")).toBeVisible();
  await says("Checking the route.");
  await starts("b1", "Open the map");
  await browserExpect(running()).toHaveText(/Open the map/);
  mockSdk.steerEcho = true;
  await input().fill("Avoid the bridge"); await input().press("Enter");
  // Its step still runs, above it.
  const mid = ["Check the route", "Checking the route.", "Open the map", "Avoid the bridge"];
  await browserExpect.poll(() => order(mid)).toEqual(mid);
  await browserExpect(running()).toHaveText(/Open the map/);
  await ends("b1");
  await starts("b2", "Look for another way");
  await ends("b2");
  await says("The tunnel is free.");
  const said = [...mid, "Look for another way", "The tunnel is free."];
  await browserExpect.poll(() => order(said)).toEqual(said);
  await shot("6-steered");
  // (The message it took in has no answer of its own.)
  mockSdk.responseFn = () => [];
  finish("Take that one.");
  await browserExpect(history().getByText("Reply in progress")).toHaveCount(0);
  await browserExpect.poll(() => order(said)).toEqual(said);
  await page.reload();
  await browserExpect.poll(() => order([...said, "Take that one."])).toEqual([...said, "Take that one."]);
  await shot("7-steered-reloaded");
});

it("a turn from another channel is recorded in the order it was said", async () => {
  const finish = await begin();
  void provider.simulateMessage(makeMsg({ chatId: "test-owner", senderName: "Owner", text: "Is the shop open?" }));
  await browserExpect(history()).toContainText("Is the shop open?");
  await says("Let me check.");
  await starts("b1", "Read the hours");
  await browserExpect(history()).toContainText("Read the hours");
  await ends("b1");
  finish("Open until nine.");
  const said = ["Is the shop open?", "Let me check.", "Read the hours", "Open until nine."];
  await browserExpect.poll(() => order(said)).toEqual(said);
  await page.reload();
  await browserExpect.poll(() => order(said)).toEqual(said);
});
