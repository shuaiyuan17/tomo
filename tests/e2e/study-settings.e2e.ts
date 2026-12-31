import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chromium, expect as browserExpect, type Browser } from "@playwright/test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, agentInternals, installAgentTestHooks, mockConfig } from "../helpers/agent-harness.js";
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
  // As the file (which names none) has them: a limit the daemon ran with otherwise would be marked as waiting.
  Object.assign(running.subsessions, { maxRunning: 2, maxRunningPerProject: 2, maxOpen: 5, maxOpenPerProject: 5 });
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

it("an open Config page shows what Tomo's settings tool changed, without a reload", async () => {
  writeFileSync(agentEnv.configFilePath, JSON.stringify({ subsessions: { maxRunning: 2 } }));
  const running = mockConfig as unknown as TomoConfig;
  Object.assign(running, { model: "claude-opus-5-6", proactiveDelivery: "chat", showThinking: false, steering: true, city: null, effort: null, locale: null, continuity: false, notifyOwnerOnSuppressedErrors: true });
  Object.assign(running.subsessions, { maxRunning: 2, maxRunningPerProject: 2, maxOpen: 5, maxOpenPerProject: 5 });
  agent = new Agent();
  const channel = new WebChannel(mockConfig.owner, undefined, { stop: (key) => agent.stopTurn(key) });
  const supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0, settings: agent.webSettings });
  channel.attach(supervisor); agent.addChannel(channel); agent.addChannel(new MockChannel("telegram"));
  // What the owner wrote, as the tool reads it: the turn itself is tests/settings-tool.test.ts's.
  agentInternals(agent).sessions.append("dm:owner", { role: "user", content: "run four tasks at once", channel: "telegram", timestamp: Date.now() });
  await channel.start();
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
  await page.goto(`http://127.0.0.1:${(await webPort(supervisor))}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}#study/config`);
  const row = page.locator("[data-setting=tasksRunning]");
  await browserExpect(row.getByRole("textbox")).toHaveValue("2");
  expect(agent.toolPorts.settings.change({ in: "dm:owner", since: 0, quote: ["run four tasks at once"] }, "tasksRunning", 4)).toMatchObject({ ok: true, to: 4 });
  await browserExpect(row.getByRole("textbox")).toHaveValue("4");
});

/** Set TOMO_SETTINGS_SHOTS to a folder to keep screenshots of the task limits, for review by eye. */
const SHOTS = process.env.TOMO_SETTINGS_SHOTS;

it("the limits on background tasks: a number saved at once, and one that cannot stand beside another refused with the reason", async () => {
  const file = () => JSON.parse(readFileSync(agentEnv.configFilePath, "utf8")) as Record<string, unknown>;
  writeFileSync(agentEnv.configFilePath, JSON.stringify({ subsessions: { maxContextTokens: null } }));
  const running = mockConfig as unknown as TomoConfig;
  Object.assign(running, { model: "claude-opus-5-6", proactiveDelivery: "chat", showThinking: false, steering: true, city: null, effort: null, locale: null, continuity: false, notifyOwnerOnSuppressedErrors: true });
  Object.assign(running.subsessions, { maxRunning: 2, maxRunningPerProject: 2, maxOpen: 5, maxOpenPerProject: 5 });
  agent = new Agent();
  const applied: string[] = [];
  const channel = new WebChannel(mockConfig.owner, undefined, { stop: (key) => agent.stopTurn(key) });
  const supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0,
    settings: createWebSettings({ config: running, configPath: agentEnv.configFilePath, env: {}, applied: (key) => applied.push(key) }) });
  channel.attach(supervisor); agent.addChannel(channel); agent.addChannel(new MockChannel("telegram"));
  await channel.start();
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
  await page.goto(`http://127.0.0.1:${(await webPort(supervisor))}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}#study/config`);
  const settings = page.getByRole("region", { name: "Settings" });
  const open = settings.getByRole("textbox", { name: "Open tasks", exact: true });
  const perProject = settings.getByRole("textbox", { name: "Open tasks, per project" });
  await browserExpect(open).toHaveValue("5");

  // No question asked: written into its section, and the daemon uses it now.
  await open.fill("12");
  await open.press("Enter");
  await expect.poll(() => file()).toEqual({ subsessions: { maxContextTokens: null, maxOpen: 12 } });
  expect(running.subsessions.maxOpen).toBe(12);
  expect(applied).toEqual(["tasksOpen"]);
  await browserExpect(page.getByText("Some settings take effect after a restart.")).toHaveCount(0);

  // More for one project than for all: refused, the number typed left under the reason, nothing changed.
  await perProject.fill("20");
  await settings.locator("[data-setting=tasksOpenPerProject]").getByRole("button", { name: "Save" }).click();
  await browserExpect(settings.locator("[data-setting=tasksOpenPerProject] [role=alert]")).toHaveText("Can't be more than the limit for all tasks.");
  await browserExpect(perProject).toHaveValue("20");
  expect(running.subsessions.maxOpenPerProject).toBe(5);
  if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: `${SHOTS}/study-task-limits-refused-wide-light.png` }); }

  // Typed in again, the reason goes. Not a number of tasks: nothing to save.
  await perProject.fill("0");
  await browserExpect(settings.locator("[data-setting=tasksOpenPerProject] [role=alert]")).toHaveCount(0);
  await browserExpect(settings.locator("[data-setting=tasksOpenPerProject]").getByRole("button", { name: "Save" })).toBeDisabled();
  await perProject.press("Escape");
  await browserExpect(perProject).toHaveValue("5");

  if (SHOTS) {
    await settings.locator("[data-setting=tasksOpenPerProject]").scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${SHOTS}/study-task-limits-wide-light.png` });
    await page.setViewportSize({ width: 390, height: 844 });
    await settings.locator("[data-setting=city]").scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${SHOTS}/study-task-limits-phone-light.png` });
    await perProject.fill("20");
    await perProject.press("Enter");
    await browserExpect(settings.locator("[data-setting=tasksOpenPerProject] [role=alert]")).toBeVisible();
    await page.getByText("Saved config.json").scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${SHOTS}/study-task-limits-refused-phone-light.png` });
  }
});
