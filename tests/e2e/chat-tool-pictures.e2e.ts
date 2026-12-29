import { expect, it, vi } from "vitest";
import { expect as browserExpect } from "@playwright/test";
import { appendFileSync, mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { SessionStore, mockConfig, mockSdk } from "../helpers/agent-harness.js";
import { pruneTools } from "../../src/lcm/prune-tools.js";
import { page, useChatPage } from "./chat-harness.js";
import { solidPng } from "../helpers/png.js";
import { watchBus } from "../../src/watch/bus.js";
import { toolImagesDir, ToolImages } from "../../src/web/tool-images.js";

/** The pictures tools returned, under their steps in the chat. Shared setup: chat-harness.ts. */
useChatPage();

type Shot = { id: string; bytes?: Buffer };
/** The transcript of one answered question whose steps are `calls`, and what the CLI hands the daemon for each. */
function transcript(calls: readonly Shot[], from: number): { text: string; results: unknown[][] } {
  let at = from;
  const line = (type: string, content: unknown[]) => JSON.stringify({ type, isSidechain: false, timestamp: new Date(at += 50).toISOString(), message: { role: type, content } }) + "\n";
  const results = calls.map(({ id, bytes }) => [{ type: "tool_result", tool_use_id: id,
    content: bytes ? [{ type: "image", source: { type: "base64", media_type: "image/png", data: bytes.toString("base64") } }] : "ok" }]);
  const text = calls.map(({ id, bytes }, i) => line("assistant", [{ type: "tool_use", id, name: bytes ? "Read" : "Bash", input: bytes ? { file_path: `/tmp/${id}.png` } : { command: "ls", description: id } }])
    + line("user", results[i]!)).join("");
  return { text, results };
}

/** `keep`: files their pictures (at once, unless told to wait). */
async function record(calls: readonly Shot[], wait = false): Promise<{ keep: () => Promise<void> }> {
  const store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
  store.setSdkSessionId("dm:owner", "sdk-shots");
  const t = Date.now() - 60_000;
  store.append("dm:owner", { role: "user", channel: "web", content: "Look at the page", timestamp: t });
  const { text, results } = transcript(calls, t);
  mkdirSync(mockConfig.sdkSessionsDir, { recursive: true });
  appendFileSync(resolve(mockConfig.sdkSessionsDir, "sdk-shots.jsonl"), text);
  const images = new ToolImages(toolImagesDir(mockConfig.tomoHome), { freeBytes: async () => Infinity });
  const keep = async () => { calls.forEach(({ id }, i) => images.file("dm:owner", id, (results[i]![0] as { content: unknown }).content)); await images.settled(); };
  if (!wait) await keep();
  store.append("dm:owner", { role: "assistant", channel: "web", content: "It looks right.", timestamp: t + 10_000 });
  return { keep };
}

it("a folded group asks for no picture; open, each stands under its line, its room kept before it comes, and opens in the viewer", async () => {
  const asked: string[] = [];
  let release!: () => void; const held = new Promise<void>((done) => { release = done; });
  await page.route("**/tool-images/*", async (route) => { asked.push(route.request().url()); await held; await route.continue(); });
  await record([{ id: "shot", bytes: solidPng(800, 400) }, { id: "tests" }, { id: "wide", bytes: solidPng(2000, 100) }]);
  await page.reload();
  const group = page.locator("[data-kind=group]"), steps = group.locator("[data-kind=tool]");
  await browserExpect(group).toBeVisible();
  await page.waitForTimeout(500); // wait-ok: a window in which no picture may be asked for
  expect(asked).toEqual([]);
  await browserExpect(page.locator("[data-slot=tool-pictures]")).toHaveCount(0);

  await group.getByRole("button").first().click();
  const shot = steps.nth(0).getByRole("button", { name: "Open image" });
  await browserExpect(shot).toBeVisible();
  await browserExpect(steps.nth(1).getByRole("button", { name: "Open image" })).toHaveCount(0);
  await browserExpect.poll(() => asked.length).toBe(2);
  await page.waitForTimeout(400);
  const boxes = () => Promise.all([group, shot, steps.nth(2).getByRole("button", { name: "Open image" })].map((el) => el.boundingBox()));
  const before = await boxes();
  expect(before[1]!.height).toBeGreaterThan(70);
  expect(before[1]!.width).toBeGreaterThan(140);
  expect(before[2]!.width).toBeLessThan(210);
  release();
  await browserExpect(group.locator("[data-loaded]")).toHaveCount(2);
  expect(await boxes()).toEqual(before);

  // The step's detail: the picture is its output.
  await steps.nth(0).getByRole("button", { name: /shot\.png/ }).click();
  await browserExpect(steps.nth(0)).toContainText("Output");
  await browserExpect(steps.nth(0)).not.toContainText("not shown");
  await browserExpect(steps.nth(0).getByRole("button", { name: "Open image" })).toHaveCount(1);

  await shot.click();
  const viewer = page.getByRole("dialog");
  await browserExpect(viewer).toContainText("1 / 2");
  await page.keyboard.press("ArrowRight");
  await browserExpect(viewer).toContainText("2 / 2");
  await page.keyboard.press("Escape");
  await browserExpect(viewer).toHaveCount(0);
  await browserExpect(shot).toBeFocused();
});

it("several in a row stand side by side under the last, each also in its own detail", async () => {
  await record([1, 2, 3, 4].map((n) => ({ id: `shot${n}`, bytes: solidPng(300 + n, 200) })));
  await page.reload();
  const group = page.locator("[data-kind=group]"), steps = group.locator("[data-kind=tool]");
  await group.getByRole("button").first().click();
  await browserExpect(group.locator("[data-slot=tool-pictures]")).toHaveCount(1);
  const shots = group.getByRole("button", { name: "Open image" });
  await browserExpect(shots).toHaveCount(4);
  const tops = await shots.evaluateAll((all) => all.map((el) => Math.round(el.getBoundingClientRect().top)));
  expect(new Set(tops).size).toBe(1);
  expect(tops[0]).toBeGreaterThan((await steps.nth(3).boundingBox())!.y);
  await steps.nth(1).getByRole("button", { name: /shot2\.png/ }).click();
  await browserExpect(steps.nth(1).getByRole("button", { name: "Open image" })).toHaveCount(1);
  await browserExpect(group.locator("[data-slot=tool-pictures]")).toHaveCount(2);
});

it("a picture kept long after the page read its result takes the place of the note that it is not shown; a pruned one never kept says so", async () => {
  const { keep } = await record([{ id: "shot", bytes: solidPng(800, 400) }, { id: "tests" }], true);
  await page.reload();
  const group = page.locator("[data-kind=group]"), step = group.locator("[data-kind=tool]").first();
  await group.getByRole("button").first().click();
  await step.getByRole("button", { name: /shot\.png/ }).click();
  await browserExpect(step).toContainText("Image output, not shown");
  await page.waitForTimeout(1_000);
  await keep();
  watchBus.publish({ type: "tool.pictures", sessionKey: "dm:owner", toolUseId: "shot" });
  await browserExpect(step.getByRole("button", { name: "Open image" })).toHaveAttribute("data-loaded", "true");
  await browserExpect(step).not.toContainText("not shown");

  rmSync(toolImagesDir(mockConfig.tomoHome), { recursive: true });
  expect(pruneTools({ sdkSessionId: "sdk-shots", sdkSessionsDir: mockConfig.sdkSessionsDir, minSize: 10 }).pruned).toHaveLength(1);
  await page.reload();
  await group.getByRole("button").first().click();
  await step.getByRole("button", { name: /shot\.png/ }).click();
  await browserExpect(step).toContainText("[pruned — ");
  await browserExpect(step.getByRole("button", { name: "Open image" })).toHaveCount(0);
});

it("a picture read in a running turn shows under its step; a subagent's is not kept", async () => {
  (mockConfig as { web?: object }).web = { enabled: true };
  mkdirSync(mockConfig.sdkSessionsDir, { recursive: true });
  const { text, results } = transcript([{ id: "live", bytes: solidPng(600, 400) }], Date.now());
  let finish!: (reply: string) => void;
  mockSdk.responseFn = () => new Promise<string>((done) => {
    finish = done;
    appendFileSync(resolve(mockConfig.sdkSessionsDir, "mock-sdk-session-123.jsonl"), text);
    new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath }).setSdkSessionId("dm:owner", "mock-sdk-session-123");
    const sdk = mockSdk.queryControllers.at(-1)!;
    sdk.pushEvent({ type: "user", parent_tool_use_id: null, message: { content: results[0] } });
    sdk.pushEvent({ type: "user", parent_tool_use_id: "agent-1", message: { content: [{ ...(results[0]![0] as object), tool_use_id: "theirs" }] } });
  });
  const input = page.getByRole("textbox", { name: "Message Tomo" });
  await input.fill("Look at it"); await input.press("Enter");
  const shot = page.locator("[data-kind=tool]").getByRole("button", { name: "Open image" });
  await browserExpect(shot).toHaveAttribute("data-loaded", "true");
  const images = new ToolImages(toolImagesDir(mockConfig.tomoHome));
  expect(images.of("dm:owner", "live")).toHaveLength(1);
  expect(images.of("dm:owner", "theirs")).toEqual([]);
  finish("It looks right.");
  await browserExpect(page.locator("article.message.assistant").filter({ hasText: "It looks right." })).toBeVisible();
});
