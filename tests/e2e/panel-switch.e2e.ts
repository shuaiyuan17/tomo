import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { chromium, expect as browserExpect, type Browser, type Page, type Route } from "@playwright/test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, SessionStore, installAgentTestHooks, mockConfig, mockSdk } from "../helpers/agent-harness.js";
import { webPort } from "../helpers/e2e-web.js";
import { solidPng } from "../helpers/png.js";
import { WebChannel } from "../../src/channels/web.js";
import { uploadsDir } from "../../src/web/uploads.js";
import type { WebCatalog } from "../../src/web/protocol.js";
import { webSessionId } from "../../src/web/owner.js";
import { WebSupervisor } from "../../src/web/supervisor.js";
import { watchBus } from "../../src/watch/bus.js";

/** The conversation beside the Shelf or Home, changed from the name over it: the page stays, and each conversation keeps what is its own. */
installAgentTestHooks();
let agent: Agent;
let channel: WebChannel;
let supervisor: WebSupervisor;
let browser: Browser;
let page: Page;
let shelf: string;
beforeAll(async () => { browser = await chromium.launch(); });
afterAll(async () => { await browser?.close(); });
beforeEach(async () => {
  watchBus.reset();
  mockConfig.identities = [{ name: "owner", channels: { telegram: "test-owner" }, replyPolicy: "last-active" }];
  shelf = join(mockConfig.workspaceDir, "shelf");
  rmSync(shelf, { recursive: true, force: true });
  mkdirSync(shelf, { recursive: true });
  writeFileSync(join(shelf, "plan.md"), "# Kyoto plan\n");
  agent = new Agent();
  channel = new WebChannel(mockConfig.owner, undefined, { spaces: agent.webSpaces(), ownerKey: () => "dm:owner", shelfWorkspace: mockConfig.workspaceDir,
    uploads: { dir: uploadsDir(mockConfig.tomoHome), workspaceDir: mockConfig.workspaceDir, fileDir: mockConfig.workspaceDir } });
  supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0, uploadsEnabled: true, fileUploadsEnabled: true });
  channel.attach(supervisor); agent.addChannel(channel); agent.addChannel(new MockChannel("telegram"));
  await channel.start();
});
afterEach(async () => { await Promise.all(browser?.contexts().map((context) => context.close()) ?? []); await agent.stop(); rmSync(shelf, { recursive: true, force: true }); });

const GARDEN = webSessionId("space:c1");
const seedSpaces = () => { const spaces = agent.webSpaces(); spaces.create("Garden", "🌿"); spaces.create("Launch", undefined, true); };
async function open(hash: string, { width = 1600, height = 900, phone = false } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, hasTouch: phone, isMobile: phone, reducedMotion: "reduce" });
  page = await context.newPage();
  await page.goto(`http://127.0.0.1:${(await webPort(supervisor))}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}`);
  await browserExpect(page.getByText("Connected", { exact: true })).toBeAttached();
  await page.evaluate((h) => { window.location.hash = h; }, hash);
  await page.getByRole("button", { name: /^Conversation beside/ }).click();
  await browserExpect(field()).toBeVisible();
}
const panel = () => page.locator("#conversation");
const field = () => panel().getByRole("textbox", { name: "Message Tomo" });
const name = () => panel().locator("[data-chat-switch]");
const choice = (label: string | RegExp) => page.getByRole("menuitemradio", { name: label });
async function switchTo(label: string, placeholder = `Write in ${label}`) {
  await name().click();
  await choice(new RegExp(`^${label}`)).click();
  await browserExpect(field()).toHaveAttribute("placeholder", placeholder);
  await browserExpect(page.getByRole("menu")).toHaveCount(0);
}
const toOwner = () => switchTo("Conversation", "What's on your mind?");
async function say(text: string) { await field().fill(text); await field().press("Enter"); }

it("changes the conversation beside the Shelf, the Shelf left as it is; drafts and attachments wait where they were written", async () => {
  seedSpaces();
  await open("#shelf/plan.md");
  const shown = page.getByTestId("shelf-pane").locator("[data-preview-markdown] h1");
  await browserExpect(shown).toHaveText("Kyoto plan");
  await shown.evaluate((el) => { (el as HTMLElement).dataset.same = "yes"; });
  await field().fill("a word for the owner's own");
  await page.locator("input[type=file]").setInputFiles({ name: "beds.png", mimeType: "image/png", buffer: solidPng(60, 40, [60, 120, 60]) });
  const attached = panel().getByRole("listitem", { name: "beds.png, attached" });
  await browserExpect(attached).toBeVisible();

  // The whole name, not cut while there is room.
  expect(await name().locator("span").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await name().click();
  await browserExpect(page.getByRole("menuitemradio")).toHaveText(["Conversation", /Garden/, "Launch"]);
  await browserExpect(choice("Conversation")).toBeChecked();
  await choice(/^Launch/).click();
  await browserExpect(name()).toHaveText("Launch");
  await browserExpect(field()).toHaveValue("");
  await browserExpect(attached).toHaveCount(0);
  await browserExpect(page).toHaveURL(/#shelf\/plan\.md$/);
  await browserExpect(shown).toHaveAttribute("data-same", "yes");
  await field().fill("a word for the launch");

  await toOwner();
  await browserExpect(field()).toHaveValue("a word for the owner's own");
  await browserExpect(attached).toBeVisible();
  await switchTo("Launch");
  await browserExpect(field()).toHaveValue("a word for the launch");
});

it("is the sidebar's one selection: kept from the Shelf to Home, the owner's from Conversation and after a reload", async () => {
  seedSpaces();
  await open("#shelf");
  await switchTo("Launch");
  await page.evaluate(() => { window.location.hash = "#home"; });
  await page.getByRole("button", { name: /^Conversation beside/ }).click();
  await browserExpect(name()).toHaveText("Launch");
  await page.evaluate(() => { window.location.hash = "#shelf"; });
  await browserExpect(name()).toHaveText("Launch");

  const sidebar = page.locator("#sidebar");
  await sidebar.getByRole("button", { name: "Launch, project", exact: true }).click();
  await browserExpect(field()).toHaveAttribute("placeholder", "Write in Launch");
  await browserExpect(sidebar.locator('[aria-current="page"]')).toHaveText(["Launch"]);
  await page.goBack();
  await browserExpect(name()).toHaveText("Launch");
  await sidebar.getByRole("button", { name: "Conversation", exact: true }).click();
  await browserExpect(field()).toHaveAttribute("placeholder", "What's on your mind?");
  await page.goBack();
  await browserExpect(name()).toHaveText("Conversation");

  await switchTo("Garden");
  await page.reload();
  await browserExpect(name()).toHaveText("Conversation");
  await browserExpect(field()).toHaveAttribute("placeholder", "What's on your mind?");
});

it("a reply under way stays with its conversation, there on return", async () => {
  seedSpaces();
  let answer!: (text: string) => void;
  mockSdk.responseFn = () => new Promise<string>((done) => { answer = done; });
  await open("#shelf");
  await switchTo("Launch");
  await say("who is coming?");
  await browserExpect(panel().getByText("who is coming?")).toBeVisible();
  await browserExpect.poll(() => !!answer).toBe(true);
  await toOwner();
  await browserExpect(panel().getByText("who is coming?")).toHaveCount(0);
  answer("Forty people so far.");
  // The turn is over: its words went out while the owner's conversation showed.
  const recorded = () => new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath }).get("space:c2").messages;
  await browserExpect.poll(() => JSON.stringify(recorded())).toContain("Forty people so far.");
  await browserExpect(panel().getByText("Forty people so far.")).toHaveCount(0);
  await switchTo("Launch");
  await browserExpect(panel().getByText("Forty people so far.")).toBeVisible();
});

it("switched again before a history arrives, the late one is not shown", async () => {
  seedSpaces();
  mockSdk.responseFn = (prompt: string) => prompt.includes("beds") ? "Garden words." : "Launch words.";
  await open("#shelf");
  await switchTo("Garden");
  await say("the beds");
  await browserExpect(panel().getByText("Garden words.")).toBeVisible();
  await switchTo("Launch");
  await say("the date");
  await browserExpect(panel().getByText("Launch words.")).toBeVisible();
  await toOwner();

  const late: Route[] = [];
  await page.route(`**/api/v1/sessions/${GARDEN}/messages*`, (route) => { late.push(route); });
  await switchTo("Garden");
  await browserExpect.poll(() => late.length).toBeGreaterThan(0);
  await switchTo("Launch");
  await browserExpect(panel().getByText("Launch words.")).toBeVisible();
  // Its reader has gone: a request already given up has nobody to answer.
  for (const route of late) await route.continue().catch(() => undefined);
  await browserExpect(panel().getByText("Launch words.")).toBeVisible();
  await browserExpect(panel().getByText("Garden words.")).toHaveCount(0);
});

it("closed before the conversation switched to has loaded, the header's button claims no new message", async () => {
  seedSpaces();
  mockSdk.responseFn = () => "Garden words.";
  await open("#shelf");
  await switchTo("Garden");
  await say("the beds");
  await browserExpect(panel().getByText("Garden words.")).toBeVisible();
  await toOwner();
  let asked = false, letGo!: () => void;
  const gate = new Promise<void>((done) => { letGo = done; });
  await page.route(`**/api/v1/sessions/${GARDEN}/messages*`, async (route) => { asked = true; await gate; await route.continue().catch(() => undefined); });
  await switchTo("Garden");
  await browserExpect.poll(() => asked).toBe(true);
  await panel().locator("[data-chat-close]").click();
  await browserExpect(panel()).toBeHidden();
  letGo();
  // As the history has it: its words can be there before, from the live reply.
  await browserExpect(panel().locator('article.assistant[id^="msg-"]').getByText("Garden words.")).toBeAttached();
  await browserExpect(page.getByTestId("chat-unread")).toHaveCount(0);
});

it("a Shelf file asked about waits in the owner's conversation; Chat about this leads back there", async () => {
  seedSpaces();
  await open("#shelf");
  const strip = panel().getByRole("group", { name: "Chatting about a Shelf file" });
  const ask = async () => {
    await page.locator('[data-shelf-item="plan.md"]').click({ button: "right" });
    await page.getByRole("menuitem", { name: "Chat about this" }).click();
  };
  await switchTo("Launch");
  await ask();
  await browserExpect(name()).toHaveText("Conversation");
  await browserExpect(strip).toContainText("Kyoto plan");
  await browserExpect(field()).toBeFocused();
  await switchTo("Launch");
  await browserExpect(strip).toHaveCount(0);
  await toOwner();
  await browserExpect(strip).toContainText("Kyoto plan");
  await browserExpect(name()).toBeFocused();
});

it("follows a rename, goes to the owner's when the space shown is deleted, and with none left is a name alone", async () => {
  const spaces = agent.webSpaces();
  spaces.create("Garden", "🌿");
  await open("#shelf");
  await switchTo("Garden");
  const row = (title: string) => page.getByRole("region", { name: "Spaces" }).getByRole("button", { name: title, exact: true });
  await row("Garden").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Rename…" }).click();
  await page.getByLabel("Name").fill("Allotment");
  await page.getByRole("button", { name: "Save" }).click();
  await browserExpect(name()).toHaveText("Allotment");
  await browserExpect(page.getByRole("dialog")).toHaveCount(0);
  await row("Allotment").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Delete…" }).click();
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await browserExpect(field()).toHaveAttribute("placeholder", "What's on your mind?");
  await browserExpect(panel().getByRole("heading", { name: "Conversation", exact: true })).toBeVisible();
  await browserExpect(name()).toHaveCount(0);
  await browserExpect(page).toHaveURL(/#shelf$/);
});

/** Has the page read the catalog again, as `edit` leaves it. */
async function catalogRead(edit: (catalog: WebCatalog) => WebCatalog) {
  await page.unroute("**/api/v1/sessions");
  await page.route("**/api/v1/sessions", async (route) => { const response = await route.fetch({ headers: { ...route.request().headers(), "sec-fetch-site": "same-origin" } }); await route.fulfill({ response, json: edit(await response.json() as WebCatalog) }); });
  channel.events.publish({ type: "invalidate" });
}
const spaceRow = (title: string) => page.getByRole("region", { name: "Spaces" }).getByRole("button", { name: title, exact: true });
const without = (catalog: WebCatalog, gone: (title: string) => boolean) => catalog.sessions.filter((s) => s.kind !== "space" || !gone(s.title));

it("spaces that cannot be read for a while are not deleted ones; one deleted after that still gives way to the owner's", async () => {
  seedSpaces();
  await open("#shelf");
  await switchTo("Garden");
  await catalogRead((catalog) => ({ ...catalog, sessions: without(catalog, () => true), spacesUnreadable: true }));
  await browserExpect(spaceRow("Garden")).toHaveCount(0);
  await browserExpect(name()).toHaveText("Choose a conversation");
  await catalogRead((catalog) => catalog);
  await browserExpect(spaceRow("Garden")).toBeVisible();
  await browserExpect(name()).toHaveText("Garden");
  await catalogRead((catalog) => ({ ...catalog, sessions: without(catalog, (title) => title === "Garden") }));
  await browserExpect(spaceRow("Garden")).toHaveCount(0);
  await browserExpect(name()).toHaveText("Conversation");
  await browserExpect(field()).toHaveAttribute("placeholder", "What's on your mind?");
});

it("a space just made, not in the catalog yet, is kept until it is", async () => {
  seedSpaces();
  await open("#shelf");
  await page.route("**/api/v1/bootstrap", (route) => route.abort());
  await catalogRead((catalog) => ({ ...catalog, sessions: without(catalog, (title) => title === "Fresh") }));
  await page.getByRole("button", { name: "New space" }).click();
  await page.getByLabel("Name").fill("Fresh");
  await page.getByRole("button", { name: "Create" }).click();
  await browserExpect(page.getByRole("dialog")).toHaveCount(0);
  await browserExpect(page).not.toHaveURL(/#shelf/);
  await browserExpect(spaceRow("Fresh")).toHaveCount(0);
  await catalogRead((catalog) => catalog);
  await browserExpect(spaceRow("Fresh")).toBeVisible();
  await browserExpect(field()).toHaveAttribute("placeholder", "Write in Fresh");
});

it("a list longer than the window opens at the current one", async () => {
  const spaces = agent.webSpaces();
  for (let i = 1; i <= 24; i++) spaces.create(`Space ${i}`);
  await open("#shelf", { height: 500 });
  await switchTo("Space 24");
  await name().click();
  await browserExpect(choice("Space 24")).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Escape");
  await browserExpect(page.getByRole("menu")).toHaveCount(0);
  await browserExpect(name()).toBeFocused();
  await page.keyboard.press("Enter");
  await browserExpect(choice("Space 24")).toBeFocused();
  await browserExpect(choice("Space 24")).toBeInViewport({ ratio: 1 });
});

it("from the keyboard: opens, moves, picks and gives focus back to the name; Escape closes the menu, then the panel", async () => {
  seedSpaces();
  await open("#shelf");
  await name().focus();
  await page.keyboard.press("Enter");
  await browserExpect(choice("Conversation")).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await browserExpect(choice(/Garden/)).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await browserExpect(choice("Launch, project")).toBeFocused();
  await page.keyboard.press("Enter");
  await browserExpect(field()).toHaveAttribute("placeholder", "Write in Launch");
  await browserExpect(name()).toBeFocused();
  await browserExpect(name()).toHaveAccessibleName("Launch, switch conversation");
  await page.keyboard.press("Enter");
  await browserExpect(choice("Launch, project")).toBeChecked();
  await browserExpect(choice("Launch, project")).toBeFocused();
  await page.keyboard.press("Escape");
  await browserExpect(page.getByRole("menu")).toHaveCount(0);
  await browserExpect(panel()).toBeVisible();
  await browserExpect(name()).toBeFocused();
  await page.keyboard.press("Escape");
  await browserExpect(panel()).toBeHidden();
});

it("in a phone's drawer: the menu is over it and inside the screen, a tap switches, the drawer stays", async () => {
  agent.webSpaces().create("A garden with a rather long name that cannot fit on one line", "🌿");
  await open("#shelf", { width: 375, height: 812, phone: true });
  const drawer = page.getByRole("dialog", { name: "Conversation" });
  await name().tap();
  const menu = (await page.getByRole("menu").boundingBox())!;
  expect(menu.x).toBeGreaterThanOrEqual(0);
  expect(menu.x + menu.width).toBeLessThanOrEqual(375);
  await choice(/^A garden/).tap();
  await browserExpect(field()).toHaveAttribute("placeholder", /^Write in A garden/);
  await browserExpect(drawer).toBeVisible();
  // A long name gives way to the panel's own button.
  const label = (await name().boundingBox())!, close = (await drawer.locator("[data-chat-close]").boundingBox())!;
  expect(label.x + label.width).toBeLessThanOrEqual(close.x);
  await browserExpect(field()).not.toBeFocused();
});
