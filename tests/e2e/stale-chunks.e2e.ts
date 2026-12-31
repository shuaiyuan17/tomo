/**
 * Opening a lazily loaded view (the Study, Home) when its chunk is not simply there: the page is older
 * than the server's bundle, or the server is away for a moment. The view opens all the same; the page
 * reloads itself only when the old chunk is gone for good, once, and never over something unsent.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { chromium, expect as browserExpect, type Browser, type Page } from "@playwright/test";
import { cpSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, SessionStore, installAgentTestHooks, mockConfig } from "../helpers/agent-harness.js";
import { webPort } from "../helpers/e2e-web.js";
import { solidPng } from "../helpers/png.js";
import { WebChannel } from "../../src/channels/web.js";
import { uploadsDir } from "../../src/web/uploads.js";
import { WebSupervisor } from "../../src/web/supervisor.js";
import { watchBus } from "../../src/watch/bus.js";

installAgentTestHooks();
const BUNDLE = resolve("dist/web-assets");
let agent: Agent;
let browser: Browser;
let page: Page;
/** The "installed package" this server serves: a copy of the bundle a test can upgrade. */
let assets: string;
let kept: string;
let loads = 0;

beforeAll(async () => { browser = await chromium.launch(); });
afterAll(async () => { await browser?.close(); });
beforeEach(async () => {
  watchBus.reset();
  assets = realpathSync(mkdtempSync(join(tmpdir(), "tomo-stale-")));
  cpSync(BUNDLE, assets, { recursive: true });
  mockConfig.identities = [{ name: "owner", channels: { telegram: "test-owner" }, replyPolicy: "last-active" }];
  kept = join(mockConfig.tomoHome, "data", "web", "assets");
  const store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
  store.setChatTitle("telegram:-1", "Test group");
  store.append("telegram:-1", { role: "user", content: "A shared note.", channel: "telegram", timestamp: Date.now() });
  agent = new Agent();
  const channel = new WebChannel(mockConfig.owner, undefined, { uploads: { dir: uploadsDir(mockConfig.tomoHome), workspaceDir: mockConfig.workspaceDir, fileDir: mockConfig.workspaceDir } });
  const supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0, cronDbPath: mockConfig.dbPath, assetsDir: assets });
  channel.attach(supervisor); agent.addChannel(channel); agent.addChannel(new MockChannel("telegram"));
  await channel.start();
  page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  // Neither preloaded nor cached: the chunk is first asked for when the view is opened.
  await page.route(/\/assets\/(home-page|tasks-panel|command-palette)-/, (route) => preloads ? route.continue() : route.abort());
  const opened = new Promise<void>((done) => { studyOpened = done; });
  await page.route(/\/assets\/study-/, async (route) => { await opened; await route.continue(); });
  preloads = false; loads = 0;
  page.on("domcontentloaded", () => { loads++; });
  await page.goto(`http://127.0.0.1:${(await webPort(supervisor))}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}`);
  await browserExpect(page.getByText("Connected", { exact: true })).toBeAttached();
  await browserExpect.poll(() => readdirSync(kept, { withFileTypes: true }).some((entry) => entry.name === "current.json")).toBe(true);
});
afterEach(async () => {
  await Promise.all(browser?.contexts().map((context) => context.close()) ?? []);
  await agent.stop();
  rmSync(assets, { recursive: true, force: true });
});
let preloads = false;
let studyOpened!: () => void;

/** A new build in the package: every script of it under another name, and index.html naming the new entry. */
function upgrade(without?: RegExp): void {
  const dir = join(assets, "assets");
  const scripts = readdirSync(dir).filter((name) => name.endsWith(".js"));
  const renamed = new Map(scripts.map((name) => [name, name.replace(/\.js$/, "B.js")]));
  const rewrite = (path: string) => {
    let text = readFileSync(path, "utf8");
    for (const [from, to] of renamed) text = text.replaceAll(from, to);
    writeFileSync(path, text);
  };
  for (const name of scripts) { rewrite(join(dir, name)); renameSync(join(dir, name), join(dir, renamed.get(name)!)); }
  rewrite(join(assets, "index.html"));
  if (without) for (const name of readdirSync(dir)) if (without.test(name)) rmSync(join(dir, name));
}
/**
 * Nor is there a copy of the old one (an upgrade from a version that kept none, or a page open for weeks).
 * Moved away in one step, not deleted file by file: the server copies the bundle a second time two seconds
 * after its first page (NEW_BUNDLE_SETTLE_MS, src/web/child.ts), and would write into a folder half gone.
 */
const forgetKept = () => renameSync(kept, `${kept}-forgotten`);
const draft = () => page.getByRole("textbox", { name: "Message Tomo" });
const nav = (name: string) => page.getByRole("button", { name, exact: true }).first();
const notice = () => page.getByText("didn't load. Reload the page");
const study = () => page.locator("#study");
const openStudy = async () => { studyOpened(); await nav("The Study").click(); };

it("an upgrade while the page is open: the Study still opens, from the kept copy, with no reload", async () => {
  await draft().fill("half a thought");
  upgrade();
  await openStudy();
  await browserExpect(study()).toBeVisible();
  expect(loads).toBe(1);
  await nav("Conversation").click();
  await browserExpect(draft()).toHaveValue("half a thought");
});

it("the old chunk is gone for good: one reload, into the view asked for, the draft and the attachment kept", async () => {
  await draft().fill("half a thought\nand more");
  await page.locator("input[type=file]").setInputFiles([{ name: "shot.png", mimeType: "image/png", buffer: solidPng(3, 3) }]);
  const tray = page.getByRole("list", { name: "Attached images" });
  await browserExpect(tray.getByRole("listitem", { name: "shot.png, attached" })).toBeVisible();
  upgrade(); forgetKept();
  await openStudy();
  await browserExpect(study()).toBeVisible();
  expect(loads).toBe(2);
  expect(new URL(page.url()).hash).toMatch(/^#study/);
  await nav("Conversation").click();
  await browserExpect(draft()).toHaveValue("half a thought\nand more");
  await browserExpect(tray.getByRole("listitem", { name: "shot.png, attached" })).toBeVisible();
  // Handed over once: what is written since is the page's own, and an ordinary reload starts as before.
  await page.reload();
  await browserExpect(draft()).toHaveValue("");
});

it("Home: the same for its page", async () => {
  preloads = true;
  upgrade(); forgetKept();
  await nav("Home").click();
  await browserExpect(page.locator("#home")).toBeVisible();
  await browserExpect(page.getByText("didn't load")).toHaveCount(0);
  expect(loads).toBe(2);
  expect(new URL(page.url()).hash).toBe("#home");
});

it("Home: the same for the room's own chunk, when the page's was already loaded", async () => {
  preloads = true;
  await page.reload();
  const homePage = page.waitForResponse(/\/assets\/home-page-/);
  await nav("Home").hover();
  await homePage;
  await page.waitForTimeout(300);
  upgrade(); forgetKept();
  await nav("Home").click();
  await browserExpect(page.locator("[data-testid=home-room]")).toBeVisible();
  await browserExpect.poll(() => loads).toBe(3);
  await browserExpect(page.getByText("didn't load")).toHaveCount(0);
  expect(new URL(page.url()).hash).toBe("#home");
});

it("a rebuild served without a restart is kept too", async () => {
  upgrade();
  await page.reload();
  const study = readdirSync(join(assets, "assets")).find((name) => /^study-/.test(name))!;
  // The list is written last: with the chunk named there, the ones it imports are copied too.
  await browserExpect.poll(() => readFileSync(join(kept, "current.json"), "utf8")).toContain(study);
  upgrade();
  await openStudy();
  await browserExpect(page.locator("#study")).toBeVisible();
  expect(loads).toBe(2);
});

it("an upload that finishes while a read-only group is on screen still comes back", async () => {
  let release!: () => void;
  const held = new Promise<void>((done) => { release = done; });
  await page.route("**/api/v1/uploads?*", async (route) => { await held; await route.continue(); });
  await page.locator("input[type=file]").setInputFiles([{ name: "shot.png", mimeType: "image/png", buffer: solidPng(3, 3) }]);
  await page.locator("[aria-labelledby='session-label session-value']").click();
  await page.getByText("Test group").last().click();
  await browserExpect(page).toHaveTitle(/Test group/);
  const uploaded = page.waitForResponse(/\/api\/v1\/uploads/);
  release(); await uploaded;
  upgrade(); forgetKept();
  await openStudy();
  await browserExpect(study()).toBeVisible();
  expect(loads).toBe(2);
  await nav("Conversation").click();
  await browserExpect(page.getByRole("list", { name: "Attached images" }).getByRole("listitem", { name: "shot.png, attached" })).toBeVisible();
});

it("a chunk the new build cannot serve either: reloaded once, then the note with its button, never a loop", async () => {
  upgrade(/^study-/); forgetKept();
  await openStudy();
  await browserExpect(notice()).toBeVisible({ timeout: 15_000 });
  expect(loads).toBe(2);
  await page.waitForTimeout(2_500); // wait-ok: a window in which no further load may start
  expect(loads).toBe(2);
});

it("an upload still going holds the reload back until it is done", async () => {
  let release!: () => void;
  const held = new Promise<void>((done) => { release = done; });
  await page.route("**/api/v1/uploads?*", async (route) => { await held; await route.continue(); });
  await draft().fill("with a picture");
  await page.locator("input[type=file]").setInputFiles([{ name: "slow.png", mimeType: "image/png", buffer: solidPng(3, 3) }]);
  upgrade(); forgetKept();
  await openStudy();
  await browserExpect(notice()).toBeVisible();
  await page.waitForTimeout(1_200); // wait-ok: a window in which no second load may start
  expect(loads).toBe(1);
  release();
  await browserExpect(study()).toBeVisible();
  expect(loads).toBe(2);
  await nav("Conversation").click();
  await browserExpect(draft()).toHaveValue("with a picture");
  await browserExpect(page.getByRole("list", { name: "Attached images" }).getByRole("listitem", { name: "slow.png, attached" })).toBeVisible();
});

it("the server away for a few seconds: the Study opens by itself once it is back, with no reload", async () => {
  await draft().fill("half a thought");
  await page.context().setOffline(true);
  await openStudy();
  await page.waitForTimeout(3_000); // wait-ok: a window in which no notice may show
  await browserExpect(notice()).toHaveCount(0);
  await page.context().setOffline(false);
  await browserExpect(study()).toBeVisible({ timeout: 10_000 });
  expect(loads).toBe(1);
  await nav("Conversation").click();
  await browserExpect(draft()).toHaveValue("half a thought");
});

it("text written anywhere else is never reloaded away; the note's own button still takes the chat draft along", async () => {
  await draft().fill("half a thought");
  // A field of another part of the page (a task's composer, a form): nothing hands its text over.
  await page.evaluate(() => { const field = document.createElement("textarea"); field.value = "unsent"; document.body.append(field); });
  upgrade(); forgetKept();
  await openStudy();
  await browserExpect(notice()).toBeVisible();
  await page.waitForTimeout(1_200); // wait-ok: a window in which no second load may start
  expect(loads).toBe(1);
  await page.getByRole("button", { name: "Reload", exact: true }).click();
  await browserExpect(study()).toBeVisible();
  await nav("Conversation").click();
  await browserExpect(draft()).toHaveValue("half a thought");
});

it("the server away when views would be fetched ahead: asked once, nothing fetched; opened later, the view is there with no reload", async () => {
  preloads = true; studyOpened();
  let asked = 0; const fetched: string[] = [];
  const probe = (url: URL) => url.pathname === "/";
  await page.route(probe, (route) => { if (route.request().resourceType() === "document") return route.continue(); asked++; return route.abort(); });
  page.on("request", (request) => { if (/\/assets\/(study|shelf-page|home-page|tasks-panel|command-palette)-/.test(request.url())) fetched.push(request.url()); });
  await page.reload();
  await browserExpect.poll(() => asked).toBe(1);
  await page.waitForTimeout(1_500); // wait-ok: a window in which nothing more may be asked for
  expect(asked).toBe(1);
  expect(fetched).toEqual([]);
  await page.unroute(probe);
  await nav("The Study").click();
  await browserExpect(study()).toBeVisible();
  expect(loads).toBe(2);
});
