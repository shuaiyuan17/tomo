import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chromium, expect as browserExpect, type Browser } from "@playwright/test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, installAgentTestHooks, mockConfig } from "../helpers/agent-harness.js";
import { WebChannel } from "../../src/channels/web.js";
import { WebSupervisor } from "../../src/web/supervisor.js";
import { watchBus } from "../../src/watch/bus.js";

installAgentTestHooks();
let agent: Agent;
let browser: Browser;
beforeEach(() => {
  watchBus.reset();
  mockConfig.identities = [{ name: "owner", channels: { telegram: "test-owner" }, replyPolicy: "last-active" }];
});
afterEach(async () => { await browser?.close(); await agent?.stop(); });

it("the Memory tree keeps a long name inside its card: the highlight stops at the edge and the name ends in an ellipsis", async () => {
  const long = "083000_telegram_test-owner_a-rather-long-attachment-name.pdf.md";
  const dir = resolve(mockConfig.workspaceDir, "memory", "incoming-files", "2026-11-13");
  mkdirSync(dir, { recursive: true });
  writeFileSync(resolve(mockConfig.workspaceDir, "memory", "MEMORY.md"), "# Memory\n");
  writeFileSync(resolve(dir, long), "# A file\n");

  agent = new Agent();
  const channel = new WebChannel(mockConfig.owner, undefined, { stop: (key) => agent.stopTurn(key) });
  const supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0 });
  channel.attach(supervisor); agent.addChannel(channel); agent.addChannel(new MockChannel("telegram"));
  await channel.start();
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await page.goto(`http://127.0.0.1:${supervisor.status().port}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}#study/memory`);
  const tree = page.locator("[data-memory-tree]");
  const row = tree.getByRole("button", { name: long });
  await row.click();
  await browserExpect(row).toHaveAttribute("aria-current", "true");
  const box = await row.evaluate((button) => {
    const card = button.closest("[data-memory-tree]")!.parentElement!.getBoundingClientRect();
    const name = button.lastElementChild as HTMLElement;
    return { inside: button.getBoundingClientRect().right <= card.right - 1, cut: name.scrollWidth > name.clientWidth,
      ellipsis: getComputedStyle(name).textOverflow, title: name.title };
  });
  expect(box).toEqual({ inside: true, cut: true, ellipsis: "ellipsis", title: long });
});
