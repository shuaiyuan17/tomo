import { afterAll, afterEach, beforeAll, beforeEach, it, vi } from "vitest";
import { chromium, expect as browserExpect, type Browser, type BrowserContextOptions, type Page } from "@playwright/test";
import { lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, installAgentTestHooks, mockConfig, mockSdk, resetConfig } from "../helpers/agent-harness.js";
import { webPort } from "../helpers/e2e-web.js";
import { WebChannel } from "../../src/channels/web.js";
import { webSessionId } from "../../src/web/owner.js";
import { WebSupervisor } from "../../src/web/supervisor.js";
import { watchBus } from "../../src/watch/bus.js";

/**
 * "Chat about this" on a Shelf file, and which conversation it opens.
 */
installAgentTestHooks();
let agent: Agent;
let channel: WebChannel;
let supervisor: WebSupervisor;
let browser: Browser;
let page: Page;
let shelf: string;
let project: string;
beforeAll(async () => { browser = await chromium.launch(); });
afterAll(async () => { await browser?.close(); });
beforeEach(async () => {
  watchBus.reset();
  resetConfig({ identities: [{ name: "owner", channels: { telegram: "test-owner" }, replyPolicy: "last-active" }], tomoHome: mockConfig.tomoHome } as never);
  shelf = join(mockConfig.workspaceDir, "shelf");
  rmSync(shelf, { recursive: true, force: true });
  agent = new Agent();
  channel = new WebChannel(mockConfig.owner, undefined, { spaces: agent.webSpaces(), shelfWorkspace: mockConfig.workspaceDir });
  supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0 });
  channel.attach(supervisor); agent.addChannel(channel); agent.addChannel(new MockChannel("telegram"));
  await agent.start(); await channel.start();
  project = channel.makeSpace("Garden", undefined, true).id;
  mockSdk.responseFn = () => ["ok"];
});
afterEach(async () => { await Promise.all(browser?.contexts().map((context) => context.close()) ?? []); await agent.stop(); rmSync(shelf, { recursive: true, force: true }); });

function put(name: string, body: string, madeIn?: string) {
  const path = join(shelf, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
  const { ino, birthtimeMs } = lstatSync(path);
  if (madeIn) writeFileSync(join(shelf, ".origins.json"), JSON.stringify({ v: 1, files: [{ path: name, ino, birth: Math.round(birthtimeMs), space: madeIn, at: 1 }] }));
}
const NOTE = "# Beds\n\nWater at dusk, never at noon.\n\nMulch in May.\n";
async function open(options: BrowserContextOptions = {}) {
  page = await (await browser.newContext({ viewport: { width: 1440, height: 900 }, ...options })).newPage();
  await page.goto(`http://127.0.0.1:${await webPort(supervisor)}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}`);
  await browserExpect(page.getByRole("textbox").first()).toBeAttached();
}
const go = async (path: string) => { await page.evaluate((h) => { window.location.hash = h; }, `#shelf/${path}`); };
const conversation = () => page.locator("[data-chat-switch]");

it("the whole file, from its menu, goes to its project too; a project since deleted leaves it the owner's conversation", async () => {
  put("beds.md", NOTE, project);
  await open(); await go("");
  const ask = async () => { await page.locator('[data-shelf-item="beds.md"]').click({ button: "right" }); await page.locator("[data-shelf-ask]").click(); };
  await ask();
  await browserExpect(conversation()).toHaveText("Garden");
  await browserExpect(page.locator("[data-testid=ask-strip]")).toContainText("Beds");
  await page.context().close();
  channel.deleteSpace(webSessionId(`space:${project}`));
  await open(); await go("");
  await ask();
  await browserExpect(page.locator("[data-testid=ask-strip]")).toContainText("Beds");
  // With no space left there is nothing to switch to: it is the owner's own.
  await browserExpect(conversation()).toHaveCount(0);
});
