import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { chromium, expect as browserExpect, type Browser, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, SessionStore, installAgentTestHooks, mockConfig, mockSdk, mockWorkspace } from "../helpers/agent-harness.js";
import { WebChannel } from "../../src/channels/web.js";
import { WebSupervisor } from "../../src/web/supervisor.js";
import { watchBus } from "../../src/watch/bus.js";

/** A space made, instructed, written to and pinned in the browser, through the real web process, Agent and session store. */
installAgentTestHooks();
let agent: Agent;
let channel: WebChannel;
let supervisor: WebSupervisor;
let browser: Browser;
let page: Page;
beforeAll(async () => { browser = await chromium.launch(); });
afterAll(async () => { await browser?.close(); });
beforeEach(async () => {
  watchBus.reset();
  mockConfig.identities = [{ name: "owner", channels: { telegram: "test-owner" }, replyPolicy: "last-active" }];
  agent = new Agent();
  channel = new WebChannel(mockConfig.owner, undefined, { spaces: agent.webSpaces() });
  supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0 });
  channel.attach(supervisor); agent.addChannel(channel); agent.addChannel(new MockChannel("telegram"));
  await channel.start();
});
afterEach(async () => { await Promise.all(browser?.contexts().map((context) => context.close()) ?? []); await agent.stop(); });

async function open(width: number, height: number) {
  page = await browser.newPage({ viewport: { width, height } });
  await page.goto(`http://127.0.0.1:${supervisor.status().port}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}`);
  await browserExpect(page.getByText("Connected", { exact: true })).toBeVisible();
}

it("is made, given instructions, written to and pinned from the sidebar; its reply stays in it", async () => {
  await open(1280, 800);
  await page.getByRole("button", { name: "New space" }).click();
  await page.getByLabel("Name").fill("Rewrite");
  await page.getByRole("button", { name: "Create" }).click();
  const field = page.getByRole("textbox", { name: "Message Tomo" });
  await browserExpect(field).toHaveAttribute("placeholder", "Write in Rewrite");
  // Nothing to attach a file with: a space has no tools to read one.
  await browserExpect(page.getByRole("button", { name: /^Attach/ })).toBeDisabled();

  await page.getByRole("button", { name: "Instructions" }).click();
  await page.getByLabel("Instructions for Rewrite").fill("Rewrite each draft in my voice.");
  await page.getByRole("button", { name: "Save" }).click();
  await browserExpect(page.getByText("Saved. The next message starts a new conversation.")).toBeVisible();
  await page.getByRole("button", { name: "Close" }).click();

  mockSdk.responseFn = () => "A better draft.";
  await field.fill("make this nicer");
  await field.press("Enter");
  await browserExpect(page.locator(".message.assistant").getByText("A better draft.")).toBeVisible();
  const prompt = mockSdk.promptsBySession.find((p) => p.sessionKey === "space:c1");
  expect(prompt?.systemPrompt).toContain("Rewrite each draft in my voice.");
  expect(prompt?.systemPrompt).not.toContain(mockWorkspace.systemPrompt);
  const store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
  expect(store.get("dm:owner").messages).toEqual([]);

  await page.getByRole("button", { name: "Pin" }).click();
  const pinned = page.getByRole("region", { name: "Spaces" }).getByRole("button", { name: "Rewrite" });
  await browserExpect(pinned).toBeVisible();
  await page.screenshot({ path: "test-results/spaces-desktop.png" });

  // The owner's DM is still the owner's: picking it shows none of the space's messages, nor a draft left in the space.
  await field.fill("a draft for the space only");
  await page.getByRole("button", { name: /Conversations|Session/ }).first().click();
  await page.getByRole("menuitemradio").first().click();
  await browserExpect(field).toHaveAttribute("placeholder", "What's on your mind?");
  await browserExpect(field).toHaveValue("");
  await browserExpect(page.locator(".message.assistant").getByText("A better draft.")).toHaveCount(0);
  await pinned.click();
  await browserExpect(page.locator(".message.assistant").getByText("A better draft.")).toBeVisible();
  await browserExpect(field).toHaveValue("a draft for the space only");
});

it("fits a phone: the drawer shows the spaces, and nothing runs off the side", async () => {
  await open(375, 812);
  await page.getByRole("button", { name: /menu/i }).first().click();
  await page.waitForTimeout(400);
  await page.screenshot({ path: "test-results/spaces-phone-drawer.png" });
  await page.getByRole("button", { name: "New space" }).click();
  await page.getByLabel("Name").fill("改写");
  await page.getByRole("button", { name: "Create" }).click();
  await browserExpect(page.getByRole("textbox", { name: "Message Tomo" })).toHaveAttribute("placeholder", "Write in 改写");
  await page.waitForTimeout(400);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.screenshot({ path: "test-results/spaces-phone.png" });
  await page.getByRole("button", { name: /menu/i }).first().click();
  await page.getByRole("button", { name: "Instructions" }).click();
  await page.waitForTimeout(400);
  await page.screenshot({ path: "test-results/spaces-phone-instructions.png" });
});
