import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chromium, expect as browserExpect, type Browser } from "@playwright/test";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, installAgentTestHooks, mockConfig } from "../helpers/agent-harness.js";
import { webPort } from "../helpers/e2e-web.js";
import { agentEnv } from "../helpers/agent-mocks.js";
import { WebChannel } from "../../src/channels/web.js";
import { WebSupervisor } from "../../src/web/supervisor.js";
import { watchBus } from "../../src/watch/bus.js";
import { createWebSettings } from "../../src/settings/web-settings.js";
import type { TomoConfig } from "../../src/config.js";

installAgentTestHooks();
let agent: Agent;
let browser: Browser;
beforeEach(() => {
  watchBus.reset();
  mockConfig.identities = [{ name: "owner", channels: { telegram: "test-owner" }, replyPolicy: "last-active" }];
});
afterEach(async () => { await browser?.close(); await agent?.stop(); });

it("the Config page's Settings: a live key saved at once, a restart key confirmed and marked, a city by keyboard, an edit by hand in between", async () => {
  const file = () => JSON.parse(readFileSync(agentEnv.configFilePath, "utf8")) as Record<string, unknown>;
  writeFileSync(agentEnv.configFilePath, JSON.stringify({ keep: { me: 1 } }));
  const running = mockConfig as unknown as TomoConfig;
  Object.assign(running, { model: "claude-opus-5-6", proactiveDelivery: "chat", showThinking: false, steering: true, city: null, effort: null, locale: null, continuity: false, notifyOwnerOnSuppressedErrors: true });
  agent = new Agent();
  const channel = new WebChannel(mockConfig.owner, undefined, { stop: (key) => agent.stopTurn(key) });
  const supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0,
    settings: createWebSettings({ config: running, configPath: agentEnv.configFilePath, env: {} }) });
  channel.attach(supervisor); agent.addChannel(channel); agent.addChannel(new MockChannel("telegram"));
  await channel.start();
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
  const refused: string[] = [];
  page.on("console", (message) => { if (/Content Security Policy/i.test(message.text())) refused.push(message.text()); });
  await page.goto(`http://127.0.0.1:${(await webPort(supervisor))}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}#study/config`);
  const settings = page.getByRole("region", { name: "Settings" });
  await browserExpect(settings).toBeVisible();

  // A live key: no question, written, and the daemon uses it now.
  await settings.getByRole("button", { name: /Messages Tomo starts/ }).click();
  await page.getByRole("menuitemradio", { name: "The app only" }).click();
  await browserExpect(settings.getByRole("button", { name: /Messages Tomo starts/ })).toContainText("The app only");
  await expect.poll(() => file()).toEqual({ keep: { me: 1 }, proactiveDelivery: "app-only" });
  expect(running.proactiveDelivery).toBe("app-only");
  await browserExpect(page.getByText("Some settings take effect after a restart.")).toHaveCount(0);

  // A restart key: asked first; Cancel writes nothing; Save marks it and offers Restart.
  const thinking = settings.getByRole("switch", { name: "Show thinking" });
  // Its thumb rests the same 1px from the track's end, off here and on once saved.
  const gaps = async () => {
    await page.waitForTimeout(300); // the thumb's travel is a transition
    return thinking.evaluate((track) => {
      const o = track.getBoundingClientRect(), t = track.querySelector("[data-slot=switch-thumb]")!.getBoundingClientRect();
      return [t.left - o.left, o.right - t.right, t.top - o.top, o.bottom - t.bottom].map((n) => Math.round(n * 10) / 10);
    });
  };
  expect(await gaps()).toEqual([1, 15, 1, 1]);
  await thinking.click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Cancel" }).click();
  await browserExpect(thinking).not.toBeChecked();
  expect(file().showThinking).toBeUndefined();
  await thinking.focus();
  await page.keyboard.press("Space");
  await page.getByRole("alertdialog").getByRole("button", { name: "Save" }).click();
  await browserExpect(thinking).toBeChecked();
  expect(await gaps()).toEqual([15, 1, 1, 1]);
  await browserExpect(settings.locator("[data-setting=showThinking]")).toContainText("After restart");
  await browserExpect(page.getByText("Some settings take effect after a restart.")).toBeVisible();
  await browserExpect(page.getByRole("button", { name: "Restart Tomo" })).toBeVisible();
  expect(file().showThinking).toBe(true);
  expect(running.showThinking).toBe(false);

  // A city by keyboard: Enter saves (a restart key, so asked first).
  const city = settings.getByRole("textbox", { name: "City" });
  await city.fill("Lisbon");
  await city.press("Enter");
  await page.getByRole("alertdialog").getByRole("button", { name: "Save" }).click();
  await expect.poll(() => file().city).toBe("Lisbon");

  // Changed by hand meanwhile: refused, and the row shows what is saved now.
  writeFileSync(agentEnv.configFilePath, JSON.stringify({ ...file(), proactiveDelivery: "app" }));
  await settings.getByRole("button", { name: /Messages Tomo starts/ }).click();
  await page.getByRole("menuitemradio", { name: "Your chat" }).click();
  await browserExpect(settings.locator("[data-setting=proactiveDelivery] [role=alert]")).toHaveText("Changed elsewhere. This shows what is saved now.");
  await browserExpect(settings.getByRole("button", { name: /Messages Tomo starts/ })).toContainText("The app, with a ping");
  expect(file().proactiveDelivery).toBe("app");
  expect(refused).toEqual([]);
});
