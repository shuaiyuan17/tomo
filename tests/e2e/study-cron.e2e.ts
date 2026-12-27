import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chromium, expect as browserExpect, type Browser } from "@playwright/test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, installAgentTestHooks, mockConfig } from "../helpers/agent-harness.js";
import { webPort } from "../helpers/e2e-web.js";
import { WebChannel } from "../../src/channels/web.js";
import { WebSupervisor } from "../../src/web/supervisor.js";
import { watchBus } from "../../src/watch/bus.js";
import { CronStore } from "../../src/cron/store.js";

installAgentTestHooks();
let agent: Agent;
let browser: Browser;
beforeEach(() => {
  watchBus.reset();
  mockConfig.identities = [{ name: "owner", channels: { telegram: "test-owner" }, replyPolicy: "last-active" }];
});
afterEach(async () => { await browser?.close(); await agent?.stop(); });

it("the Study's Cron page edits a job under its row and adds one, by keyboard, through the cron store", async () => {
  const dbPath = resolve(mockConfig.tomoHome, "data", "tomo.db");
  const store = new CronStore(dbPath);
  const job = store.add({ name: "Morning briefing", schedule: { kind: "every", everyMs: 3_600_000 }, message: "Summarise the news", sessionKey: "dm:owner" });

  agent = new Agent();
  const channel = new WebChannel(mockConfig.owner, undefined, { stop: (key) => agent.stopTurn(key) });
  const supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0, cronDbPath: dbPath });
  channel.attach(supervisor); agent.addChannel(channel); agent.addChannel(new MockChannel("telegram"));
  await channel.start();
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
  const refused: string[] = [];
  page.on("console", (message) => { if (/Content Security Policy/i.test(message.text())) refused.push(message.text()); });
  await page.goto(`http://127.0.0.1:${(await webPort(supervisor))}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}#study/cron`);
  const study = page.locator("#study");
  const row = study.locator(`#cron-job-${job.id}`);
  await browserExpect(row.getByRole("heading", { name: "Morning briefing" })).toBeVisible();

  // On the row: the job's own control and its menu. Edit and Delete are in the menu, as on every Study list.
  await browserExpect(row.getByRole("button")).toHaveText(["", ""]);
  await browserExpect(row.getByRole("button", { name: "Pause Morning briefing" })).toBeVisible();
  const more = row.getByRole("button", { name: "More for Morning briefing" });
  await more.click();
  await browserExpect(page.getByRole("menuitem")).toHaveText(["Edit", "Delete"]);
  // Edit opens the form under the row, focus in its name; Esc closes it and gives the focus back to the menu's button.
  await page.getByRole("menuitem", { name: "Edit" }).click();
  const form = row.getByTestId("cron-editor");
  await browserExpect(form.getByLabel("Name")).toBeFocused();
  await page.keyboard.press("Escape");
  await browserExpect(form).toHaveCount(0);
  await browserExpect(more).toBeFocused();

  // From the keyboard: Enter opens the menu on Edit, Enter again opens the form. A new name, then every weekday at 7:30, saved with Enter: the row shows it at once.
  await page.keyboard.press("Enter");
  await browserExpect(page.getByRole("menuitem", { name: "Edit" })).toBeFocused();
  await page.keyboard.press("Enter");
  await browserExpect(form.getByLabel("Name")).toBeFocused();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.type("Weekday briefing");
  await form.getByRole("radio", { name: "On days" }).click();
  await form.getByLabel("Time").fill("07:30");
  for (const day of ["Saturday", "Sunday"]) await form.getByRole("button", { name: day }).click();
  await browserExpect(form.getByTestId("cron-preview")).toHaveText("Weekdays at 7:30 AM");
  await form.getByLabel("Name").press("Enter");
  await browserExpect(form).toHaveCount(0);
  await browserExpect(row.getByRole("heading", { name: "Weekday briefing" })).toBeVisible();
  await browserExpect(row.locator("[data-cron-schedule]")).toContainText("Weekdays at 7:30 AM");
  const edited = new CronStore(dbPath).get(job.id)!;
  expect(edited).toMatchObject({ name: "Weekday briefing", schedule: { kind: "cron", expr: "30 7 * * 1-5" }, message: "Summarise the news", sessionKey: "dm:owner" });
  const next = new Date(edited.nextRunAt!);
  expect([next.getHours(), next.getMinutes(), next.getDay() % 6 !== 0]).toEqual([7, 30, true]);

  // A schedule with no future run is refused by the server, and the form keeps what was typed.
  await row.getByRole("button", { name: "More for Weekday briefing" }).click();
  await page.getByRole("menuitem", { name: "Edit" }).click();
  await form.getByRole("radio", { name: "Cron" }).click();
  await form.getByLabel("Cron expression").fill("0 0 30 2 *");
  await form.getByRole("button", { name: "Save" }).click();
  await browserExpect(form.getByRole("alert")).toHaveText("This schedule has no future run.");
  await browserExpect(form.getByLabel("Cron expression")).toHaveValue("0 0 30 2 *");
  await form.getByRole("button", { name: "Cancel" }).click();
  expect(new CronStore(dbPath).get(job.id)!.schedule).toEqual({ kind: "cron", expr: "30 7 * * 1-5", tz: Intl.DateTimeFormat().resolvedOptions().timeZone });

  // A new job: refused until it has a name, then added for the owner's conversation and listed.
  const newJob = study.getByRole("button", { name: "New job" });
  await newJob.click();
  await browserExpect(newJob).toHaveAttribute("aria-expanded", "true");
  // Only the form's Cancel drops what is typed.
  await browserExpect(newJob).toBeDisabled();
  const add = study.getByRole("form", { name: "New job" });
  await add.getByRole("button", { name: "Add job" }).click();
  await browserExpect(add.getByRole("alert")).toHaveText("Give it a name.");
  await add.getByLabel("Name").fill("Stretch");
  await add.getByLabel("Message").fill("Time to stand up and stretch");
  await add.getByRole("radio", { name: "Repeat" }).click();
  await add.getByLabel("Every").fill("45");
  await add.getByRole("radio", { name: "minutes" }).click();
  await browserExpect(add.getByTestId("cron-preview")).toHaveText("Every 45 minutes");
  await add.getByLabel("Message").press("ControlOrMeta+Enter");
  await browserExpect(add).toHaveCount(0);
  // The form took the focus with it: it is back on the button that opened it.
  await browserExpect(newJob).toBeFocused();
  await browserExpect(study.getByRole("heading", { name: "Stretch" })).toBeVisible();
  const added = new CronStore(dbPath).list().find((j) => j.name === "Stretch")!;
  expect(added).toMatchObject({ sessionKey: "dm:owner", enabled: true, schedule: { kind: "every", everyMs: 45 * 60_000 }, message: "Time to stand up and stretch" });
  expect(added.nextRunAt! - Date.now()).toBeGreaterThan(44 * 60_000);

  // Deleting still asks first.
  const moreStretch = study.getByRole("button", { name: "More for Stretch" });
  await moreStretch.click();
  await page.getByRole("menuitem", { name: "Delete" }).click();
  // Cancelled, the question gives the focus back to the menu's button.
  await page.getByRole("alertdialog").getByRole("button", { name: "Cancel" }).click();
  await browserExpect(page.getByRole("alertdialog")).toHaveCount(0);
  await browserExpect(moreStretch).toBeFocused();
  await moreStretch.click();
  await page.getByRole("menuitem", { name: "Delete" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete job" }).click();
  await browserExpect(study.getByRole("heading", { name: "Stretch" })).toHaveCount(0);
  expect(new CronStore(dbPath).list().map((j) => j.name)).toEqual(["Weekday briefing"]);
  expect(refused).toEqual([]);
});
