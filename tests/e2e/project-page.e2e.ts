import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chromium, expect as browserExpect, type Browser, type Locator, type Page } from "@playwright/test";
import { mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, installAgentTestHooks, makeMsg, mockConfig, mockSdk, resetConfig } from "../helpers/agent-harness.js";
import { webPort } from "../helpers/e2e-web.js";
import { WebChannel } from "../../src/channels/web.js";
import { createTomoInternalMcpServer } from "../../src/mcp/internal-server.js";
import { OWN_THREAD_CALL } from "../../src/runtime/types.js";
import { WebSupervisor } from "../../src/web/supervisor.js";
import { watchBus } from "../../src/watch/bus.js";

/**
 * A project's page while the owner's main conversation leaves it a message, through the real web
 * process, Agent and stores (the model's turns are scripted): the page is open and is not reloaded;
 * what the main conversation left appears as a quiet line that names where it came from, cut to
 * three lines until asked for whole; and what the coordinator answers appears under it.
 */
installAgentTestHooks();
/** Set TOMO_PROJECT_SHOTS to a folder to keep screenshots (light and dark, wide and narrow, cut and whole), for review by eye. */
const SHOTS = process.env.TOMO_PROJECT_SHOTS;
const DM = "dm:owner";
const PROJECT = "space:c1";
const ASK = "ask the launch party project to compare the venues";
const MESSAGE = [
  "Compare three kinds of venue for 40 people: a rented hall, a rooftop bar and a public garden.",
  "For each one give the deposit, the cleaning fee, parking, what happens if it rains, and how early it must be booked.",
  "Use rough typical numbers; say which one is cheapest overall and which one you would pick.",
  "List what you could not find out, and do not spend anything yet.",
].join("\n");
const REPLY = "On it. A first pass:\n\n- **Rented hall**: the cheapest overall, rain is no problem, book six weeks ahead.\n- **Rooftop bar**: no cleaning fee, but a minimum spend; rain moves everyone inside.\n- **Public garden**: a small permit fee, no parking, and nothing to do about rain.\n\nI would pick the hall. I could not find out the garden's permit lead time.";

type SdkTool = { name: string; handler: (args: Record<string, unknown>, extra: unknown) => Promise<{ content: Array<{ text: string }>; isError?: boolean }> };
let agent: Agent; let channel: WebChannel; let supervisor: WebSupervisor; let telegram: MockChannel; let browser: Browser; let page: Page;
beforeEach(async () => {
  watchBus.reset();
  resetConfig({ identities: [{ name: "owner", channels: { telegram: "test-owner" }, replyPolicy: "last-active" }],
    subsessions: { ...mockConfig.subsessions, enabled: true }, web: { enabled: true }, tomoHome: mockConfig.tomoHome } as never);
  agent = new Agent();
  channel = new WebChannel(mockConfig.owner, undefined, { spaces: agent.webSpaces(), subsessions: agent.webSubsessions(), ownerKey: () => DM });
  supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0, subsessionsViewed: () => agent.subsessionsViewed() });
  telegram = new MockChannel("telegram");
  channel.attach(supervisor); agent.addChannel(channel); agent.addChannel(telegram);
  await agent.start();
  await channel.start();
  browser = await chromium.launch();
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
});
afterEach(async () => { await browser?.close(); await agent.stop(); });

it("shows what the main conversation left a project as a quiet line on the open page, and the coordinator's answer under it, with no reload", async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: "en-US", deviceScaleFactor: 2, reducedMotion: "reduce", colorScheme: "light" });
  page = await context.newPage();
  const url = `http://127.0.0.1:${(await webPort(supervisor))}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}`;
  await page.goto(url);
  await browserExpect(page.getByText("Connected", { exact: true })).toBeVisible();

  // The owner makes a project in the page and stays on it.
  await page.getByRole("button", { name: "New space" }).click();
  await page.getByLabel("Name").fill("Launch party");
  await page.getByRole("switch").click();
  await page.getByRole("button", { name: "Create" }).click();
  await browserExpect(page.getByRole("dialog")).toHaveCount(0);
  await browserExpect(page.getByRole("textbox", { name: "Message Tomo" })).toHaveAttribute("placeholder", "Write in Launch party");

  // In their main conversation (another channel) they ask Tomo to pass something on: its turn calls
  // send_message for the project, and the project's coordinator, woken by that note, answers.
  let sent: Promise<unknown> | undefined;
  mockSdk.responseFn = (prompt: string) => {
    const key = [...mockSdk.promptsBySession].reverse().find((p) => p.text === prompt)?.sessionKey;
    if (key === DM && prompt.includes(ASK)) {
      const tool = (createTomoInternalMcpServer(agent.toolPorts, DM) as unknown as { tools: SdkTool[] }).tools.find((t) => t.name === "send_message")!;
      sent = tool.handler({ target: PROJECT, message: MESSAGE, quote: [ASK] }, OWN_THREAD_CALL);
      return sent.then(() => "Passed on to Launch party.");
    }
    if (key === PROJECT && prompt.includes('type="project-message"')) return REPLY;
    return "ok";
  };
  await telegram.simulateMessage(makeMsg({ chatId: "test-owner", senderId: "test-owner", text: ASK, rawText: ASK }));
  await expect.poll(() => sent !== undefined).toBe(true);
  expect(await sent).toMatchObject({ content: [{ text: expect.stringContaining('Left for the coordinator of "Launch party"') }] });

  // The line is there without a reload: named, lighter than a message, cut to three lines.
  const line = page.locator('[data-slot="main-line"]');
  await browserExpect(line).toHaveCount(1);
  await browserExpect(line.locator('[data-slot="main-line-source"]')).toHaveText("From the main conversation");
  const text = line.locator('[data-slot="main-line-text"]');
  await browserExpect(text).toHaveText(MESSAGE);
  const cutHeight = (await text.boundingBox())!.height;
  // Nothing of the old header sentence, and it is no bubble of the owner's.
  await browserExpect(page.getByText("written by Tomo there for this project's coordinator")).toHaveCount(0);
  await browserExpect(page.locator(".message.user")).toHaveCount(0);

  // The coordinator's answer follows it, as its own message.
  const reply = page.locator(".message.assistant").filter({ hasText: "I would pick the hall." });
  await browserExpect(reply).toBeVisible();
  expect((await reply.boundingBox())!.y).toBeGreaterThan((await line.boundingBox())!.y);
  // Lighter than the reply: smaller and in the muted colour.
  const style = (el: Locator) => el.first().evaluate((node) => { const s = getComputedStyle(node); return { size: Number.parseFloat(s.fontSize), color: s.color }; });
  const [quiet, loud] = [await style(page.locator('[data-slot="main-line-text"]')), await style(reply.locator(".markdown"))];
  expect(quiet.size).toBeLessThan(loud.size);
  expect(quiet.color).not.toBe(loud.color);

  // The whole text on demand, and back.
  const more = line.getByRole("button", { name: "Show all" });
  await browserExpect(more).toHaveAttribute("aria-expanded", "false");
  await more.click();
  await browserExpect(line.getByRole("button", { name: "Show less" })).toHaveAttribute("aria-expanded", "true");
  expect((await text.boundingBox())!.height).toBeGreaterThan(cutHeight);
  await line.getByRole("button", { name: "Show less" }).click();
  await expect.poll(async () => (await text.boundingBox())!.height).toBe(cutHeight);

  // After a reload the page reads the same from the record.
  await page.reload();
  await page.getByRole("region", { name: "Spaces" }).getByRole("button", { name: /Launch party/ }).first().click();
  await browserExpect(line.locator('[data-slot="main-line-source"]')).toHaveText("From the main conversation");
  await browserExpect(reply).toBeVisible();

  if (SHOTS) {
    for (const [size, viewport] of [["wide", { width: 1280, height: 800 }], ["narrow", { width: 390, height: 844 }]] as const) {
      await page.setViewportSize(viewport);
      for (const theme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
        await browserExpect(line.getByRole("button", { name: "Show all" })).toBeVisible();
        await page.screenshot({ path: `${SHOTS}/project-page-${size}-${theme}-collapsed.png` });
        await line.getByRole("button", { name: "Show all" }).click();
        await browserExpect(line.getByRole("button", { name: "Show less" })).toBeVisible();
        await page.screenshot({ path: `${SHOTS}/project-page-${size}-${theme}-expanded.png` });
        await line.getByRole("button", { name: "Show less" }).click();
      }
    }
  }

  // In Chinese the line says where it came from in Chinese.
  const zh = await (await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: "zh-CN", deviceScaleFactor: 2, reducedMotion: "reduce" })).newPage();
  await zh.goto(url);
  await zh.getByRole("button", { name: /Launch party/ }).first().click();
  await browserExpect(zh.locator('[data-slot="main-line-source"]')).toHaveText("来自主会话");
  await browserExpect(zh.locator('[data-slot="main-line"]').getByRole("button", { name: "展开全文" })).toBeVisible();
  if (SHOTS) await zh.screenshot({ path: `${SHOTS}/project-page-wide-light-collapsed-zh.png` });
}, 120_000);
