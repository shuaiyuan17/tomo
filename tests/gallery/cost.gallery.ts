/**
 * The Study's Cost page in the UI gallery (scripts/ui-gallery.mjs, same names and filter), on a home of its own:
 * its spaces would otherwise be in the sidebar of every other shot. "Today" is the server's own clock.
 */
import { afterEach, it, vi } from "vitest";
import { chromium, expect as browserExpect, type Browser } from "@playwright/test";
import { mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, SessionStore, installAgentTestHooks, mockConfig } from "../helpers/agent-harness.js";
import { seedCostLedger, seedCostSpaces } from "../helpers/cost-fixture.js";
import { webPort } from "../helpers/e2e-web.js";
import { SubsessionStore } from "../../src/agent/subsessions/store.js";
import { WebChannel } from "../../src/channels/web.js";
import { WebSupervisor } from "../../src/web/supervisor.js";

const OUT = resolve(process.env.GALLERY_DIR || "test-results/gallery");
const ONLY = (process.env.GALLERY_ONLY ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const LOCALE = process.env.GALLERY_LOCALE || "en-US";
const VIEWPORTS = { desktop: { width: 1440, height: 900 }, tablet: { width: 820, height: 1180 }, phone: { width: 390, height: 844 } } as const;
const ERRANDS = ["Sort last year's photos", "Check the tax papers", "Find a used camera lens", "Move the backup to the new disk", "Compare three routes for Saturday", "Reading list for the winter", "Clean up the mail rules", "Draft the release notes", "Renew the library cards"];

installAgentTestHooks();
let agent: Agent | undefined;
let browser: Browser | undefined;
afterEach(async () => { await browser?.close(); await agent?.stop(); browser = undefined; agent = undefined; });

async function boot(): Promise<string> {
  mockConfig.identities = [{ name: "owner", channels: { telegram: "test-owner" }, replyPolicy: "last-active" }];
  seedCostLedger(mockConfig.tomoHome);
  const sessions = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
  sessions.append("telegram:-100111", { role: "user", channel: "telegram", senderName: "Sam", content: "Who's bringing the second rope?", timestamp: Date.now() - 3_600_000 });
  sessions.setChatTitle("telegram:-100111", "Weekend climbing crew — Yosemite trip planning 2027 (carpool, gear, permits)");
  const tasks = new SubsessionStore(join(mockConfig.tomoHome, "data", "subsessions.json"), { dbPath: mockConfig.dbPath });
  for (const title of ERRANDS) tasks.create({ parentKey: "dm:owner", title, brief: "x" });
  seedCostSpaces(mockConfig.tomoHome, { tasks });
  agent = new Agent();
  const channel = new WebChannel(mockConfig.owner, undefined, { spaces: agent.webSpaces(), ownerKey: () => "dm:owner" });
  const supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0, cronDbPath: mockConfig.dbPath });
  channel.attach(supervisor); agent.addChannel(channel); agent.addChannel(new MockChannel("telegram"));
  await channel.start();
  return `http://127.0.0.1:${await webPort(supervisor)}`;
}

it("shoots the Cost page: opened, a week, a place open, a past day, and what is under More", async () => {
  mkdirSync(OUT, { recursive: true });
  const url = await boot();
  const token = readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim();
  browser = await chromium.launch();
  for (const [vp, viewport] of Object.entries(VIEWPORTS)) for (const theme of ["light", "dark"] as const) {
    const wanted = (state: string) => !ONLY.length || ONLY.some((part) => `study-${state}-${vp}-${theme}`.includes(part));
    const states = ["cost", "cost-week", "cost-place", "cost-day", "cost-more"].filter(wanted);
    if (!states.length) continue;
    const context = await browser.newContext({ viewport, colorScheme: theme, locale: LOCALE, hasTouch: vp !== "desktop", reducedMotion: "reduce" });
    const page = await context.newPage();
    await page.goto(`${url}/?t=${token}#study/cost`);
    const ready = () => browserExpect(page.locator("#study [data-place]").first()).toBeVisible();
    const range = async (days: "7" | "30") => {
      await page.evaluate((to) => { window.location.hash = `study/cost/${to}`; }, days);
      await browserExpect(page.locator("#study [role=radio]").nth(days === "7" ? 1 : 2)).toBeChecked();
      await browserExpect(page.locator("#study [data-place]").nth(4)).toBeVisible();
    };
    const act: Record<string, () => Promise<void>> = {
      cost: ready,
      "cost-week": () => range("7"),
      "cost-place": async () => {
        await range("7");
        await page.locator('#study [data-place="project"]').first().click();
        await browserExpect(page.locator("#study li li").first()).toBeVisible();
      },
      "cost-day": async () => { await page.evaluate(() => { window.location.hash = "study/cost"; }); await page.locator("#study [data-day]").nth(-9).click(); await ready(); },
      "cost-more": async () => {
        await range("30");
        // The trend, then the models under it.
        const folds = page.locator("#study section").last().locator("button[aria-expanded]");
        await folds.nth(0).click();
        await folds.nth(1).click();
        await page.locator("#study [data-col]").first().evaluate((el) => el.scrollIntoView({ block: "center" }));
      },
    };
    for (const state of states) {
      await act[state]!();
      await page.mouse.move(0, 0);
      await page.waitForTimeout(350);
      await page.screenshot({ path: join(OUT, `study-${state}-${vp}-${theme}.png`), animations: "disabled" });
    }
    await context.close();
  }
}, 280_000);
