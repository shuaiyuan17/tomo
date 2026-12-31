import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { chromium, expect as browserExpect, type Browser, type Locator, type Page } from "@playwright/test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, SessionStore, agentInternals, installAgentTestHooks, mockConfig, mockSdk, mockWorkspace } from "../helpers/agent-harness.js";
import { raw } from "../../src/i18n/index.js";
import { animationsDone } from "../helpers/e2e-box.js";
import { webPort } from "../helpers/e2e-web.js";
import { WebChannel } from "../../src/channels/web.js";
import { WebSupervisor } from "../../src/web/supervisor.js";
import { watchBus } from "../../src/watch/bus.js";

/** Spaces in the browser, through the real web process, Agent and session store: each in the sidebar with its icon, set up from its context menu. */
installAgentTestHooks();
let agent: Agent;
let channel: WebChannel;
let supervisor: WebSupervisor;
let browser: Browser;
let page: Page;
/** Screenshots for review; TOMO_SPACES_SHOTS moves them out of test-results. */
const SHOTS = process.env.TOMO_SPACES_SHOTS ?? "test-results";
beforeAll(async () => { browser = await chromium.launch(); mkdirSync(SHOTS, { recursive: true }); });
afterAll(async () => { await browser?.close(); });
beforeEach(async () => {
  watchBus.reset();
  mockConfig.identities = [{ name: "owner", channels: { telegram: "test-owner" }, replyPolicy: "last-active" }];
  agent = new Agent();
  channel = new WebChannel(mockConfig.owner, undefined, { spaces: agent.webSpaces(), ownerKey: () => "dm:owner",
    models: { view: (key) => agent.webModelView(key), switch: (key, model, from) => agent.switchModelFromWeb(key, model, from) } });
  supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0 });
  channel.attach(supervisor); agent.addChannel(channel); agent.addChannel(new MockChannel("telegram"));
  await channel.start();
});
afterEach(async () => { await Promise.all(browser?.contexts().map((context) => context.close()) ?? []); await agent.stop(); });

async function open(width: number, height: number, colorScheme: "light" | "dark" = "light", touch = false) {
  const context = await browser.newContext({ viewport: { width, height }, colorScheme, hasTouch: touch, isMobile: touch });
  page = await context.newPage();
  await page.goto(`http://127.0.0.1:${(await webPort(supervisor))}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}`);
  await browserExpect(page.getByText("Connected", { exact: true })).toBeVisible();
}

const spaces = () => page.getByRole("region", { name: "Spaces" });

async function newSpace(name: string, icon?: string) {
  await page.getByRole("button", { name: "New space" }).click();
  await page.getByLabel("Name").fill(name);
  if (icon) await page.getByRole("radio", { name: icon, exact: true }).click();
  await page.getByRole("button", { name: "Create" }).click();
  await browserExpect(page.getByRole("textbox", { name: "Message Tomo" })).toHaveAttribute("placeholder", `Write in ${name}`);
}

/** A touch held past Radix's 700 ms, as a finger would. */
async function longPress(target: Locator) {
  const box = (await target.boundingBox())!;
  const at = { pointerType: "touch", isPrimary: true, pointerId: 7, button: 0, buttons: 1, clientX: box.x + 20, clientY: box.y + box.height / 2 };
  await target.dispatchEvent("pointerdown", at);
  await page.waitForTimeout(900); // wait-ok: the gesture itself: a press held long enough to be a long press
  await target.dispatchEvent("pointerup", { ...at, buttons: 0 });
}

it("lists each space in its own section with its icon, one click away, and sets it up from its context menu", async () => {
  await open(1280, 800);
  await newSpace("Rewrite", "Pen");
  const row = spaces().getByRole("button", { name: "Rewrite", exact: true });
  await browserExpect(row).toHaveAttribute("aria-current", "page");
  await browserExpect(row.locator("svg.lucide-pen-line")).toBeVisible();
  // Pictures only: a space has no tools to read another file (space-pictures.e2e.ts).
  await browserExpect(page.getByRole("button", { name: "Attach images" })).toBeEnabled();
  // Not in the conversation picker: it has its own section.
  await page.getByRole("button", { name: /Session/ }).first().click();
  await browserExpect(page.getByRole("menuitemradio")).toHaveCount(1);
  await browserExpect(page.getByRole("menuitemradio", { name: /Rewrite/ })).toHaveCount(0);
  await page.keyboard.press("Escape");

  // Instructions from the context menu; the conversation goes on with them.
  mockSdk.responseFn = () => "A better draft.";
  const field = page.getByRole("textbox", { name: "Message Tomo" });
  await field.fill("make this nicer");
  await field.press("Enter");
  await browserExpect(page.locator(".message.assistant").getByText("A better draft.")).toBeVisible();
  await row.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Edit instructions…" }).click();
  await page.getByLabel("Instructions for Rewrite").fill("Rewrite each draft in my voice.");
  await animationsDone(page);
  await page.screenshot({ path: `${SHOTS}/spaces-desktop-instructions.png` });
  await page.getByRole("button", { name: "Save" }).click();
  await browserExpect(page.getByText("Saved. They apply from your next message.")).toBeVisible();
  await page.getByRole("button", { name: "Close" }).click();
  mockSdk.responseFn = () => "Another draft.";
  await field.fill("and this one");
  await field.press("Enter");
  await browserExpect(page.locator(".message.assistant").getByText("Another draft.")).toBeVisible();
  // Still the first conversation: both replies on screen, the second turn resumed it on a prompt with the new text.
  await browserExpect(page.locator(".message.assistant").getByText("A better draft.")).toBeVisible();
  const turns = mockSdk.promptsBySession.filter((p) => p.sessionKey === "space:c1");
  const built = mockSdk.optionsBySession.filter((o) => o.sessionKey === "space:c1").map((o) => (o.options as { resume?: string }).resume);
  expect(built).toHaveLength(2);
  expect(built[1]).toBeDefined();
  expect(turns[0]?.systemPrompt).not.toContain("Rewrite each draft in my voice.");
  expect(turns.at(-1)?.systemPrompt).toContain("Rewrite each draft in my voice.");
  expect(turns[0]?.systemPrompt).not.toContain(mockWorkspace.systemPrompt);
  const store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
  expect(store.get("dm:owner").messages).toEqual([]);

  // Rename and a new icon, from the row's ⋯ button too.
  await row.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Rename…" }).click();
  await page.getByLabel("Name").fill("Drafts");
  await page.getByRole("button", { name: "Save" }).click();
  const renamed = spaces().getByRole("button", { name: "Drafts", exact: true });
  await browserExpect(renamed).toBeVisible();
  await page.getByRole("button", { name: "Drafts: more" }).click();
  await page.getByRole("menuitem", { name: "Change icon…" }).click();
  // Text that is not one emoji keeps Save off, even with a choice made before it.
  await page.getByRole("radio", { name: "Rocket" }).click();
  await page.getByLabel("Or type an emoji").fill("star");
  await browserExpect(page.getByRole("button", { name: "Save" })).toBeDisabled();
  await page.getByRole("radio", { name: "Rocket" }).click();
  await browserExpect(page.getByRole("button", { name: "Save" })).toBeEnabled();
  await page.getByRole("button", { name: "Save" }).click();
  await browserExpect(renamed.locator("svg.lucide-rocket")).toBeVisible();
  await newSpace("Notes");
  await animationsDone(page);
  await page.screenshot({ path: `${SHOTS}/spaces-desktop-light.png` });

  // One click from the owner's conversation back to the space, its draft kept.
  await field.fill("a draft for Notes only");
  await page.getByRole("button", { name: /Session/ }).first().click();
  await page.getByRole("menuitemradio").first().click();
  await browserExpect(field).toHaveAttribute("placeholder", "What's on your mind?");
  await browserExpect(field).toHaveValue("");
  await renamed.click();
  await browserExpect(page.locator(".message.assistant").getByText("Another draft.")).toBeVisible();
  await spaces().getByRole("button", { name: "Notes", exact: true }).click();
  await browserExpect(field).toHaveValue("a draft for Notes only");

  // Delete asks first, then the row is gone at once.
  await renamed.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Delete…" }).click();
  await browserExpect(page.getByRole("alertdialog")).toContainText("Delete Drafts?");
  await animationsDone(page);
  await page.screenshot({ path: `${SHOTS}/spaces-desktop-delete.png` });
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await browserExpect(renamed).toHaveCount(0);
  await browserExpect(spaces().getByRole("button", { name: "Notes", exact: true })).toBeVisible();
});

for (const scheme of ["light", "dark"] as const) it(`offers line icons, and an emoji typed instead (${scheme})`, async () => {
  await open(1280, 800, scheme);
  await newSpace("Rewrite", "Pen");
  await newSpace("Notes", "Notebook");
  await newSpace("Plain");
  await spaces().getByRole("button", { name: "Notes", exact: true }).click({ button: "right" });
  await animationsDone(page);
  await page.screenshot({ path: `${SHOTS}/spaces-desktop-menu-${scheme}.png` });
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "New space" }).click();
  await page.getByLabel("Name").fill("Travel");
  await page.getByLabel("Or type an emoji").fill("🧭🧭");
  await browserExpect(page.getByRole("button", { name: "Create" })).toBeDisabled();
  await page.getByLabel("Or type an emoji").fill("🧭");
  await browserExpect(page.getByRole("radiogroup", { name: "Icon" }).getByRole("radio", { checked: true })).toHaveCount(0);
  await animationsDone(page);
  await page.screenshot({ path: `${SHOTS}/spaces-desktop-new-${scheme}.png` });
  await page.getByRole("button", { name: "Create" }).click();
  await browserExpect(spaces().getByRole("button", { name: "Travel", exact: true })).toContainText("🧭");
  // The emoji is kept as it was, and shown in the field, until a line icon replaces it.
  const travel = spaces().getByRole("button", { name: "Travel", exact: true });
  await travel.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Change icon…" }).click();
  await browserExpect(page.getByLabel("Or type an emoji")).toHaveValue("🧭");
  await page.keyboard.press("Escape");
  // The first menu stays mounted while it fades out: its items would match too.
  await browserExpect(page.getByRole("menu")).toHaveCount(0);
  await spaces().getByRole("button", { name: "Notes", exact: true }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Change icon…" }).click();
  await browserExpect(page.getByRole("radio", { name: "Notebook" })).toBeChecked();
  await animationsDone(page);
  await page.screenshot({ path: `${SHOTS}/spaces-desktop-picker-${scheme}.png` });
  await page.keyboard.press("Escape");
  await travel.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Change icon…" }).click();
  await page.getByRole("radio", { name: "Plane" }).click();
  await page.getByRole("button", { name: "Save" }).click();
  await browserExpect(travel.locator("svg.lucide-plane")).toBeVisible();
  await browserExpect(travel).not.toContainText("🧭");
});

for (const phone of [false, true]) {
  it(`lights one place at a time, and Conversation leads from a space back to the owner's (${phone ? "phone" : "wide"})`, async () => {
    await open(phone ? 375 : 1280, 812, "light", phone);
    const field = page.getByRole("textbox", { name: "Message Tomo" });
    const sidebar = page.locator("#sidebar");
    const conversation = sidebar.getByRole("button", { name: "Conversation", exact: true });
    const row = (name: string) => spaces().getByRole("button", { name, exact: true });
    const menu = async () => { if (phone) { await page.getByRole("button", { name: /menu/i }).first().click(); await browserExpect(conversation).toBeVisible(); } };
    /** The one lit place, to the eye and to a screen reader. */
    const lit = async (name: string) => {
      await browserExpect(sidebar.locator('[aria-current="page"]')).toHaveText([name]);
      await browserExpect(sidebar.locator('nav [data-slot="selection-pill"], section [data-slot="selection-pill"]')).toHaveCount(1);
      await browserExpect(sidebar.locator('[aria-current="page"] [data-slot="selection-pill"]')).toHaveCount(1);
    };
    /** The palette's ticked places. */
    const ticked = async (names: RegExp[]) => {
      await page.keyboard.press("ControlOrMeta+k");
      await browserExpect(page.getByRole("option").filter({ has: page.locator("svg.lucide-check") }).filter({ hasNotText: /theme|system/i })).toHaveText(names);
      await page.keyboard.press("Escape");
      await browserExpect(page.locator('[data-slot="command-dialog"]')).toHaveCount(0);
    };

    await menu();
    await lit("Conversation");
    await newSpace("Rewrite", "Pen");
    await menu();
    await lit("Rewrite");
    await animationsDone(page);
    await page.screenshot({ path: `${SHOTS}/spaces-current-${phone ? "phone" : "desktop"}.png` });
    await conversation.click();
    await browserExpect(field).toHaveAttribute("placeholder", "What's on your mind?");
    await menu();
    await lit("Conversation");
    await row("Rewrite").click();
    await browserExpect(field).toHaveAttribute("placeholder", "Write in Rewrite");
    if (!phone) await ticked([/^Rewrite/]);

    // On another page the space last open is not lit; Conversation still leads to the owner's.
    await menu();
    await sidebar.getByRole("button", { name: "Shelf", exact: true }).click();
    await menu();
    await lit("Shelf");
    // Drawn as the places above it are: same place, size, stroke and color.
    const look = (target: Locator) => target.locator("svg").evaluate((svg) => {
      const { width, height, color, strokeWidth } = getComputedStyle(svg);
      return { x: svg.getBoundingClientRect().x, width, height, color, strokeWidth };
    });
    await page.mouse.move(0, 0);
    await expect.poll(async () => JSON.stringify(await look(row("Rewrite"))) === JSON.stringify(await look(sidebar.getByRole("button", { name: "Home", exact: true })))).toBe(true);
    await conversation.click();
    await browserExpect(field).toHaveAttribute("placeholder", "What's on your mind?");

    // From the palette too, both ways.
    if (!phone) {
      const pick = async (id: string) => { await page.keyboard.press("ControlOrMeta+k"); await page.getByRole("combobox").fill(id); await page.getByRole("option").first().click(); };
      await pick("Rewrite");
      await browserExpect(field).toHaveAttribute("placeholder", "Write in Rewrite");
      await lit("Rewrite");
      await pick("chat dm");
      await browserExpect(field).toHaveAttribute("placeholder", "What's on your mind?");
      await lit("Conversation");
      // Its space deleted while it is open: Conversation is the way out.
      await row("Rewrite").click();
      await row("Rewrite").click({ button: "right" });
      await page.getByRole("menuitem", { name: "Delete…" }).click();
      await page.getByRole("button", { name: "Delete", exact: true }).click();
      await browserExpect(row("Rewrite")).toHaveCount(0);
      await conversation.click();
      await browserExpect(field).toHaveAttribute("placeholder", "What's on your mind?");
    }
  });
}

for (const scheme of ["light", "dark"] as const) {
  it(`fits a phone (${scheme}): the drawer lists the spaces, a long press opens the menu, nothing runs off the side`, async () => {
    await open(375, 812, scheme, true);
    await page.getByRole("button", { name: /menu/i }).first().click();
    await page.waitForTimeout(400);
    await newSpace("改写", "Pen");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await page.getByRole("button", { name: /menu/i }).first().click();
    await animationsDone(page);
    await page.screenshot({ path: `${SHOTS}/spaces-phone-${scheme}.png` });
    await longPress(spaces().getByRole("button", { name: "改写", exact: true }));
    await browserExpect(page.getByRole("menuitem", { name: "Edit instructions…" })).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/spaces-phone-menu-${scheme}.png` });
    await page.getByRole("menuitem", { name: "Edit instructions…" }).click();
    await browserExpect(page.getByLabel("Instructions for 改写")).toBeEnabled();
    await page.waitForTimeout(400);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await page.screenshot({ path: `${SHOTS}/spaces-phone-instructions-${scheme}.png` });
    await page.getByRole("button", { name: "Close", exact: true }).click();
    await longPress(spaces().getByRole("button", { name: "改写", exact: true }));
    await page.getByRole("menuitem", { name: "Change icon…" }).click();
    await browserExpect(page.getByRole("radio", { name: "Pen", exact: true })).toBeChecked();
    await animationsDone(page);
    await page.screenshot({ path: `${SHOTS}/spaces-phone-picker-${scheme}.png` });
  });
}

for (const phone of [false, true]) {
  it(`switches a space's model from its menu, and only that space's (${phone ? "phone" : "wide"})`, async () => {
    mockConfig.model = "claude-opus-5-6";
    await open(phone ? 390 : 1440, phone ? 844 : 900, "light", phone);
    const drawer = async () => { if (phone) { await page.getByRole("button", { name: /menu/i }).first().click(); await page.waitForTimeout(400); } };
    const row = () => spaces().getByRole("button", { name: "Rewrite", exact: true });
    const menu = async () => { if (phone) await longPress(row()); else await page.getByRole("button", { name: "Rewrite: more" }).click(); };
    const item = page.getByRole("menuitem", { name: /^Model…/ });
    const choice = (name: RegExp) => page.getByRole("listitem").getByRole("button", { name });
    await drawer();
    await newSpace("Rewrite", "Pen");
    await drawer();
    await menu();
    await browserExpect(item).toHaveText("Model…Opus 5.6");
    await item.click();
    await browserExpect(choice(/^Follow default/)).toHaveAttribute("aria-current", "true");
    await choice(/^Sonnet 5\.6/).click();
    await browserExpect(page.getByText("Switch to Sonnet 5.6 (fast)?")).toBeVisible();
    await browserExpect(page.getByRole("button", { name: "Switch model" })).toBeFocused();
    // Nothing is saved before the confirm.
    expect(agent.webModelView("space:c1").overridden).toBe(false);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await page.getByRole("button", { name: "Switch model" }).click();
    await browserExpect(page.getByText("Switch to Sonnet 5.6 (fast)?")).toHaveCount(0);
    expect(agent.webModelView("space:c1")).toMatchObject({ overridden: true, model: { id: "claude-sonnet-5-6" } });
    expect(agent.webModelView("dm:owner").overridden).toBe(false);

    await menu();
    await browserExpect(item).toHaveText("Model…Sonnet 5.6");
    await item.click();
    await browserExpect(choice(/^Sonnet 5\.6/)).toHaveAttribute("aria-current", "true");
    await choice(/^Follow default/).click();
    await page.getByRole("button", { name: "Switch model" }).click();
    await browserExpect(page.getByRole("button", { name: "Switch model" })).toHaveCount(0);
    expect(agent.webModelView("space:c1").overridden).toBe(false);
  });
}

it("switches the open space's model on the Study's Model page, where the owner's conversation has no default to follow", async () => {
  mockConfig.model = "claude-opus-5-6";
  await open(1440, 900);
  await newSpace("Rewrite", "Pen");
  await page.evaluate(() => { location.hash = "study/model"; });
  await browserExpect(page.getByRole("region", { name: "Model · Rewrite" })).toBeVisible();
  const follow = page.getByRole("button", { name: /^Follow default/ });
  await browserExpect(follow).toHaveAttribute("aria-current", "true");
  await page.getByRole("button", { name: /^Haiku 5\.5/ }).click();
  await page.getByRole("button", { name: "Switch model" }).click();
  await browserExpect(page.getByText(/^Switched from/)).toBeVisible();
  await browserExpect(follow).not.toHaveAttribute("aria-current", "true");
  expect(agent.webModelView("space:c1").model.id).toBe("claude-haiku-5-5");
  await follow.click();
  await page.getByRole("button", { name: "Switch model" }).click();
  await browserExpect(follow).toHaveAttribute("aria-current", "true");
  // The default's own row, kept as a choice: nothing changes under the conversation, so nothing to confirm.
  await page.getByRole("button", { name: /^Opus 5\.6/ }).click();
  await browserExpect(follow).not.toHaveAttribute("aria-current", "true");
  expect(agent.webModelView("space:c1")).toMatchObject({ overridden: true, model: { id: "claude-opus-5-6" } });

  await page.locator("#sidebar").getByRole("button", { name: "Conversation", exact: true }).click();
  await page.evaluate(() => { location.hash = "study/model"; });
  await browserExpect(page.getByText(/^Chosen for this|^The default from/)).toHaveText("The default from config.json.");
  await browserExpect(follow).toHaveCount(0);
});

it("shows a notice about a space in that space's conversation as it comes and after a reload, and not in the owner's", async () => {
  await open(1280, 800);
  await newSpace("Rewrite", "Pen");
  mockSdk.responseFn = () => "A better draft.";
  const field = page.getByRole("textbox", { name: "Message Tomo" });
  await field.fill("make this nicer");
  await field.press("Enter");
  await browserExpect(page.locator(".message.assistant").getByText("A better draft.")).toBeVisible();
  await agentInternals(agent).ownerNotices.noticeAbout("space:c1", raw("The context of this space was full, so Tomo compacted it itself."));
  const notice = page.locator("article.message.assistant").filter({ hasText: "compacted it itself" });
  await browserExpect(notice.locator(".markdown")).toHaveText("The context of this space was full, so Tomo compacted it itself.");
  // Read back from the space's history.
  await page.reload();
  await spaces().getByRole("button", { name: "Rewrite", exact: true }).click();
  await browserExpect(notice).toBeVisible();
  await browserExpect(page.locator("main")).not.toContainText("[proactive]");
  await page.locator("#sidebar").getByRole("button", { name: "Conversation", exact: true }).click();
  await browserExpect(field).toHaveAttribute("placeholder", "What's on your mind?");
  await browserExpect(page.locator("main")).not.toContainText("compacted it itself");
});

it("the small switch sits its thumb the same 1px in from either end, on and off", async () => {
  await open(1440, 900);
  await page.getByRole("button", { name: "New space" }).click();
  const toggle = page.getByRole("switch", { name: "Make it a project" });
  const gaps = () => toggle.evaluate((track) => {
    const o = track.getBoundingClientRect(), t = track.querySelector("[data-slot=switch-thumb]")!.getBoundingClientRect(), border = parseFloat(getComputedStyle(track).borderLeftWidth);
    return [t.left - o.left - border, o.right - border - t.right].map((n) => Math.round(n * 2) / 2);
  });
  // (Polled: the thumb's travel is a transition.)
  await browserExpect.poll(gaps).toEqual([1, 11]);
  await toggle.click();
  await browserExpect(toggle).toBeChecked();
  await browserExpect.poll(gaps).toEqual([11, 1]);
});

it("a project's files: a Study page once there is a project, each file opened over it; no entry in a space's menu; deleting says the files stay", async () => {
  const folder = join(mockConfig.workspaceDir, "project-files", "c1");
  mkdirSync(join(folder, "out"), { recursive: true });
  writeFileSync(join(folder, "plan.md"), "# The plan\n\nBook the mill.");
  writeFileSync(join(folder, "out", "chart.html"), "<!doctype html><title>Chart</title><p id=chart>Chart body</p>");
  await open(1440, 900);
  // No project yet: the Study does not name the page.
  await page.evaluate(() => { location.hash = "#study/memory"; });
  await browserExpect(page.getByRole("tab", { name: "Memory" })).toBeVisible();
  await browserExpect(page.getByRole("tab", { name: "Project files" })).toHaveCount(0);
  await page.evaluate(() => { location.hash = ""; });
  await page.getByRole("button", { name: "New space" }).click();
  await page.getByLabel("Name").fill("Launch");
  await page.getByRole("switch", { name: "Make it a project" }).click();
  await page.getByRole("button", { name: "Create" }).click();
  await browserExpect(page.getByRole("textbox", { name: "Message Tomo" })).toHaveAttribute("placeholder", "Write in Launch");
  const row = spaces().getByRole("button", { name: "Launch, project", exact: true });
  // A second project, with nothing in its folder: not listed.
  await page.getByRole("button", { name: "New space" }).click();
  await page.getByLabel("Name").fill("Garden");
  await page.getByRole("switch", { name: "Make it a project" }).click();
  await page.getByRole("button", { name: "Create" }).click();
  await browserExpect(page.getByRole("textbox", { name: "Message Tomo" })).toHaveAttribute("placeholder", "Write in Garden");

  await page.evaluate(() => { location.hash = "#study/memory"; });
  // Right after Memory in the index.
  await browserExpect(page.getByRole("tab", { name: "Memory" }).locator("xpath=following::*[@role='tab'][1]")).toHaveText("Project files");
  await page.getByRole("tab", { name: "Project files" }).click();
  const panel = page.getByTestId("project-files");
  await browserExpect(panel.getByRole("heading", { level: 2 })).toHaveText(["Launch"]);
  await browserExpect(panel.locator("[data-project-file]")).toHaveCount(2);
  await browserExpect(panel.getByText("project-files/c1/")).toBeVisible();
  await animationsDone(page);
  await page.screenshot({ path: `${SHOTS}/project-files-study-wide.png` });

  // A preview opens over the page; Escape closes it.
  await panel.getByRole("button", { name: "Preview plan.md" }).click();
  const preview = page.locator('[data-file-preview][data-state="open"]');
  await browserExpect(preview.getByText("Book the mill.")).toBeVisible();
  await page.keyboard.press("Escape");
  await browserExpect(preview).toHaveCount(0);
  await browserExpect(panel).toBeVisible();
  // A page in a folder runs in the Shelf's sandboxed frame, from the project's own route.
  await panel.getByRole("button", { name: "Preview chart.html" }).click();
  const frame = page.locator("[data-file-preview] iframe");
  await browserExpect(frame).toHaveAttribute("sandbox", "allow-scripts allow-forms allow-modals");
  expect(await frame.getAttribute("src")).toMatch(/^\/api\/v1\/spaces\/[A-Za-z0-9_-]{43}\/files\/file\?name=out%2Fchart\.html$/);
  await browserExpect(page.frameLocator("[data-file-preview] iframe").locator("#chart")).toHaveText("Chart body");
  await page.mouse.click(8, 8);
  await browserExpect(page.locator('[data-file-preview][data-state="open"]')).toHaveCount(0);

  // A project's menu has no entry for its files.
  await page.evaluate(() => { location.hash = ""; });
  await row.click({ button: "right" });
  await browserExpect(page.getByRole("menuitem", { name: "Edit instructions…" })).toBeVisible();
  await browserExpect(page.getByRole("menuitem", { name: /Files/ })).toHaveCount(0);
  await page.keyboard.press("Escape");

  // Deleting a project says where its files stay.
  await row.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Delete…" }).click();
  await browserExpect(page.getByRole("alertdialog")).toContainText("Its files stay too, in project-files/ in the workspace.");
  await page.getByRole("button", { name: "Cancel" }).click();

  // A space that is no project has no folder of files, and its delete does not speak of one.
  await newSpace("Rewrite");
  const plain = spaces().getByRole("button", { name: "Rewrite", exact: true });
  await plain.click({ button: "right" });
  await browserExpect(page.getByRole("menuitem", { name: "Edit instructions…" })).toBeVisible();
  await page.getByRole("menuitem", { name: "Delete…" }).click();
  await browserExpect(page.getByRole("alertdialog")).toContainText("nothing is erased.");
  await browserExpect(page.getByRole("alertdialog")).not.toContainText("project-files");

  // The same page on a phone, where the page menu names it, and in the dark.
  for (const [name, width, height, scheme, touch] of [["phone", 390, 844, "light", true], ["dark", 1440, 900, "dark", false]] as const) {
    await page.context().close();
    await open(width, height, scheme, touch);
    await page.evaluate(() => { location.hash = "#study/files"; });
    await browserExpect(page.getByTestId("project-files").locator("[data-project-file]")).toHaveCount(2);
    await animationsDone(page);
    await page.screenshot({ path: `${SHOTS}/project-files-study-${name}.png` });
  }
});
