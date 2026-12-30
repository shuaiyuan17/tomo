import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chromium, expect as browserExpect, type Browser, type Page } from "@playwright/test";
import { mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, installAgentTestHooks, mockConfig, mockSdk, resetConfig } from "../helpers/agent-harness.js";
import { webPort } from "../helpers/e2e-web.js";
import { WebChannel } from "../../src/channels/web.js";
import { WebSupervisor } from "../../src/web/supervisor.js";
import { watchBus } from "../../src/watch/bus.js";
import { common as en } from "../../web/src/i18n/catalogs/en/common.js";
import { common as zh } from "../../web/src/i18n/catalogs/zh-Hans/common.js";

/**
 * A project's tasks in the browser, through the real web process, Agent and stores, in English and in Chinese:
 * the switch that makes a space a project, its page's own task list, its name on its tasks in the owner's
 * list, and the delete that is refused while it has tasks.
 */
installAgentTestHooks();
/** Set TOMO_PROJECT_SHOTS to a folder to keep a screenshot of each step, for review by eye. */
const SHOTS = process.env.TOMO_PROJECT_SHOTS;
let agent: Agent; let channel: WebChannel; let supervisor: WebSupervisor; let browser: Browser; let page: Page;
beforeEach(async () => {
  watchBus.reset();
  resetConfig({ identities: [{ name: "owner", channels: { telegram: "test-owner" }, replyPolicy: "last-active" }],
    subsessions: { ...mockConfig.subsessions, enabled: true }, tomoHome: mockConfig.tomoHome });
  agent = new Agent();
  channel = new WebChannel(mockConfig.owner, undefined, { spaces: agent.webSpaces(), subsessions: agent.webSubsessions(), ownerKey: () => "dm:owner" });
  supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0, subsessionsViewed: () => agent.subsessionsViewed() });
  channel.attach(supervisor); agent.addChannel(channel); agent.addChannel(new MockChannel("telegram"));
  agent.onSubsessionsChanged(() => channel.publishSubsessionsChanged());
  await agent.start();
  mockSdk.responseFn = () => new Promise(() => {});
  await channel.start();
  browser = await chromium.launch();
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
});
afterEach(async () => { await browser?.close(); await agent.stop(); });

const CASES = [
  { tag: "en", locale: "en-US", c: en, name: "Autumn launch", tasks: ["Compare three venues", "Draft the invitation"], own: "Renew the passport" },
  { tag: "zh", locale: "zh-CN", c: zh, name: "秋季发布", tasks: ["比较三个场地", "起草邀请函"], own: "续签护照" },
] as const;

it.each(CASES)("makes a project, lists its tasks on its page and under its name in the owner's list, and refuses to delete it while it has them ($tag)", async ({ tag, locale, c, name, tasks, own }) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale, deviceScaleFactor: 2, reducedMotion: "reduce" });
  page = await context.newPage();
  const url = `http://127.0.0.1:${(await webPort(supervisor))}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}`;
  await page.goto(url);
  await browserExpect(page.getByText(c.connection.live, { exact: true })).toBeVisible();
  const shot = async (n: string) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${n}-${tag}.png` }); };

  // 1. The switch when a space is made.
  await page.getByRole("button", { name: c.spaces.new }).click();
  await page.getByLabel(c.spaces.nameLabel).fill(name);
  await page.getByRole("switch").click();
  await browserExpect(page.getByText(c.spaces.projectNote)).toBeVisible();
  await shot("1-new-project");
  await page.getByRole("button", { name: c.spaces.create }).click();
  await browserExpect(page.getByRole("dialog")).toHaveCount(0);

  for (const title of tasks) expect(agent.subsessions!.spawn("space:c1", { title, brief: "b" }).ok).toBe(true);
  expect(agent.subsessions!.spawn("dm:owner", { title: own, brief: "b" }).ok).toBe(true);

  // 2. The project's page lists its own tasks.
  const tasksButton = page.getByRole("button", { name: new RegExp(`^${c.header.tasks}`) });
  await tasksButton.click();
  const rail = page.getByRole("complementary", { name: c.header.tasks });
  for (const title of tasks) await browserExpect(rail.getByText(title)).toBeVisible();
  // The owner's own task is folded away on a project's page.
  await browserExpect(rail.getByText(own)).toHaveCount(0);
  // The heading names the project; its rows do not say it again.
  await browserExpect(rail.getByRole("button", { name: new RegExp(tasks[0]) }).first()).not.toContainText(name);
  await shot("2-project-page-tasks");

  // 3. The main conversation's task list names the project on each.
  await page.goto(url);
  await browserExpect(page.getByText(c.connection.live, { exact: true })).toBeVisible();
  const list = page.getByRole("complementary", { name: c.header.tasks });
  // The panel stays open across a reload once the page has settled; open it when it did not.
  if (!(await list.waitFor({ state: "visible", timeout: 3_000 }).then(() => true, () => false))) await page.getByRole("button", { name: new RegExp(`^${c.header.tasks}`) }).click();
  await browserExpect(list.getByText(own)).toBeVisible();
  for (const title of tasks) await browserExpect(list.getByRole("button", { name: new RegExp(title) }).first()).toContainText(name);
  await shot("3-task-list-project-label");

  // 4. Delete is refused while it has tasks.
  await page.getByRole("region", { name: c.spaces.heading }).getByRole("button", { name: c.spaces.projectNamed.replace("{{title}}", name), exact: true }).click({ button: "right" });
  await page.getByRole("menuitem", { name: c.spaces.delete }).click();
  await page.getByRole("button", { name: c.spaces.deleteConfirm, exact: true }).click();
  await browserExpect(page.getByRole("alertdialog")).toContainText(tag === "en" ? "It still has 2 sub-sessions" : "2 个子会话");
  // Asking again would only be refused again.
  await browserExpect(page.getByRole("button", { name: c.spaces.deleteConfirm, exact: true })).toBeDisabled();
  await shot("4-delete-refused");
  // Still there, with its tasks.
  expect(agent.subsessions!.heldBy("space:c1")).toEqual({ open: 2, needsOwner: 0 });
  await browserExpect(page.getByRole("region", { name: c.spaces.heading }).getByRole("button", { name: c.spaces.projectNamed.replace("{{title}}", name), exact: true })).toBeVisible();
}, 120_000);
