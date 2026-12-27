import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chromium, expect as browserExpect, type Browser } from "@playwright/test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, SessionStore, installAgentTestHooks, mockConfig } from "../helpers/agent-harness.js";
import { webPort } from "../helpers/e2e-web.js";
import { agentEnv } from "../helpers/agent-mocks.js";
import { WebChannel } from "../../src/channels/web.js";
import { WebSupervisor } from "../../src/web/supervisor.js";
import { webSessionId } from "../../src/web/owner.js";
import { watchBus } from "../../src/watch/bus.js";

installAgentTestHooks();
const GARDEN = "telegram:-100111", BOOKS = "telegram:-100222";
let agent: Agent;
let browser: Browser;
beforeEach(() => {
  watchBus.reset();
  mockConfig.identities = [{ name: "owner", channels: { telegram: "test-owner" }, replyPolicy: "last-active" }];
});
afterEach(async () => { await browser?.close(); await agent?.stop(); });

it("a group's permissions, from its chat to config.json: a folder, a conflict, a wider level confirmed, a move, and an edit by hand in between", async () => {
  // Not under the test's home: that is inside the checkout, which no group may write (Tomo's own program).
  const garden = join(realpathSync(mkdtempSync(join(tmpdir(), "tomo-groups-"))), "garden");
  for (const dir of [garden, join(homedir(), "books")]) mkdirSync(dir, { recursive: true });
  const file = () => JSON.parse(readFileSync(agentEnv.configFilePath, "utf8")) as Record<string, unknown>;
  writeFileSync(agentEnv.configFilePath, JSON.stringify({ keep: { me: 1 }, mcpServers: { weather: { command: "x" } }, groupSandbox: { groups: { [BOOKS]: { extraRead: ["~/books"] } } } }));
  const store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
  for (const [key, title] of [[GARDEN, "Garden"], [BOOKS, "Book club"]] as const) {
    store.setChatTitle(key, title);
    store.append(key, { role: "user", content: `hello ${title}`, channel: "telegram", timestamp: Date.now() });
  }
  agent = new Agent();
  const channel = new WebChannel(mockConfig.owner, undefined, { stop: (key) => agent.stopTurn(key) });
  const supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0, groupPolicyPage: agent.groupPolicyPage });
  channel.attach(supervisor); agent.addChannel(channel); agent.addChannel(new MockChannel("telegram"));
  await channel.start();
  browser = await chromium.launch();
  // Wide enough for the list of groups beside the settings (below that it is the menu the phone part uses).
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const refusedStyles: string[] = [];
  page.on("console", (message) => { if (/Content Security Policy/i.test(message.text())) refusedStyles.push(message.text()); });
  await page.goto(`http://127.0.0.1:${(await webPort(supervisor))}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}`);

  // From the group's chat: the shield opens this group's page.
  await page.locator('button[aria-labelledby="session-label session-value"]').click();
  await page.getByRole("menuitemradio", { name: /Garden/ }).click();
  await page.getByRole("link", { name: "This group's permissions" }).click();
  await browserExpect(page).toHaveURL(new RegExp(`#study/groups/${webSessionId(GARDEN)}$`));
  const editor = page.getByTestId("group-editor");
  const save = page.getByRole("button", { name: "Save", exact: true });
  // The whole bar: while a save runs its button says "Saving…".
  const bar = page.getByTestId("save-bar");

  // The list says which chat a group is in; the first level is not said, a wider one is.
  const rows = page.getByRole("navigation", { name: "Groups" }).getByRole("listitem");
  await browserExpect(rows.filter({ hasText: "Garden" })).toContainText("Telegram");
  await browserExpect(rows.filter({ hasText: "Garden" })).not.toContainText("Basic");
  // The daily budget is a plain field: none of the browser's steppers (beside "No limit" they read as a list to pick from), and its unit only once there is an amount.
  const budget = editor.getByRole("spinbutton", { name: "Daily budget" });
  const unit = budget.locator("xpath=following-sibling::span");
  expect(await budget.evaluate((input) => getComputedStyle(input).appearance)).toBe("textfield");
  await browserExpect(unit).toBeHidden();
  await budget.fill("3");
  await browserExpect(unit).toBeVisible();
  expect(await unit.evaluate((el) => { const sign = el.getBoundingClientRect(), field = el.previousElementSibling!.getBoundingClientRect(); return sign.left > field.left && sign.right < field.right; })).toBe(true);
  await budget.fill("");
  await browserExpect(unit).toBeHidden();
  await browserExpect(bar).toHaveCount(0);
  // The fold says what it holds while it is closed.
  const fold = editor.getByRole("button", { name: "More" });
  await browserExpect(fold.getByText("Commands, files, memory, tools")).toBeVisible();

  // A folder needs no question, and the rest of the file is as it was.
  await editor.getByRole("button", { name: "Add folder" }).click();
  await page.keyboard.type(garden);
  await page.keyboard.press("Enter");
  await save.click();
  await browserExpect(bar).toHaveCount(0);
  expect(file()).toEqual({ keep: { me: 1 }, mcpServers: { weather: { command: "x" } }, groupSandbox: { groups: { [BOOKS]: { extraRead: ["~/books"] } } }, groupPolicies: { [GARDEN]: { files: { write: [garden] } } } });

  // A folder only the disk shows to be closed: the daemon's answer is at its row.
  await editor.getByRole("button", { name: "Add folder" }).click();
  await page.keyboard.type(resolve(mockConfig.tomoHome, "data"));
  await page.keyboard.press("Enter");
  await save.click();
  await browserExpect(editor.locator("[data-note]")).toHaveText(/Tomo's own files stay closed|Closed to every group/);
  await page.getByRole("button", { name: "Cancel" }).click();

  // Two settings that conflict, then one of the ways out, by keyboard.
  await fold.click();
  await browserExpect(fold.getByText("Commands, files, memory, tools")).toBeHidden();
  await editor.getByRole("switch", { name: "Services on this Mac" }).focus();
  await page.keyboard.press("Space");
  await browserExpect(editor.locator("[data-note]")).toHaveCount(2);
  await browserExpect(save).toBeDisabled();
  await editor.getByRole("button", { name: "Turn off" }).click();
  await browserExpect(bar).toHaveCount(0);

  // An edit by hand while a draft is open: it is not written over.
  await editor.getByRole("switch", { name: "Ask me for more" }).click();
  writeFileSync(agentEnv.configFilePath, JSON.stringify({ ...file(), groupPolicies: { [GARDEN]: { shell: "off" } } }));
  await save.click();
  await browserExpect(page.getByTestId("save-bar")).toContainText("Changed somewhere else");
  expect(file().groupPolicies).toEqual({ [GARDEN]: { shell: "off" } });
  await page.getByRole("button", { name: "Show the new settings" }).click();
  await browserExpect(editor.getByRole("switch", { name: "Run commands" })).not.toBeChecked();

  // A wider level: what it means at once, the question, and only then the file.
  await editor.getByRole("radio", { name: "This Mac" }).click();
  await browserExpect(page.getByTestId("level-about")).toContainText("it can be read");
  await save.click();
  const question = page.getByRole("alertdialog");
  await browserExpect(question).toContainText("it can be read");
  expect(file().groupPolicies).toEqual({ [GARDEN]: { shell: "off" } });
  await question.getByRole("button", { name: "Give access" }).click();
  await browserExpect(question).toBeHidden();
  await browserExpect(page.getByRole("navigation", { name: "Groups" }).getByRole("button", { name: /Garden/ })).toContainText("This Mac");
  expect(file().groupPolicies).toEqual({ [GARDEN]: { preset: "unsandboxed" } });

  // Where the column has no room for both, the list gives way to the menu, and the menu names the group.
  await page.setViewportSize({ width: 1280, height: 1000 });
  await browserExpect(page.getByRole("navigation", { name: "Groups" })).toBeHidden();
  await browserExpect(page.getByRole("button", { name: /^Group: Garden/ })).toBeVisible();

  // A group on the older settings moves in one write, from a phone's menu.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: /^Group: Garden/ }).click();
  await page.getByRole("menuitemradio", { name: /Book club.*Old settings/ }).click();
  await page.getByRole("button", { name: "Move…" }).click();
  await browserExpect(question).toContainText("These change");
  await question.getByRole("button", { name: "Move", exact: true }).click();
  await browserExpect(page.getByRole("button", { name: "Move…" })).toBeHidden();
  expect(file()).toMatchObject({ keep: { me: 1 }, groupSandbox: { groups: {} }, groupPolicies: { [BOOKS]: { files: { read: ["~/books"] } } } });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(refusedStyles).toEqual([]);
}, 60_000);
