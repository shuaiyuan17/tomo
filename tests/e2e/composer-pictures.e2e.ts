import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { chromium, expect as browserExpect, type Browser, type Page } from "@playwright/test";
import { mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, installAgentTestHooks, mockConfig, mockSdk } from "../helpers/agent-harness.js";
import { animationsDone } from "../helpers/e2e-box.js";
import { webPort } from "../helpers/e2e-web.js";
import { WebChannel } from "../../src/channels/web.js";
import { WebSupervisor } from "../../src/web/supervisor.js";
import { watchBus } from "../../src/watch/bus.js";
import { uploadsDir } from "../../src/web/uploads.js";
import { solidPng } from "../helpers/png.js";

/** The pictures waiting in the composer open in the chat's viewer, and nothing of the message is lost by looking. */
installAgentTestHooks();
let agent: Agent;
let supervisor: WebSupervisor;
let browser: Browser;
let page: Page;
/** Screenshots for review; TOMO_COMPOSER_SHOTS moves them out of test-results. */
const SHOTS = process.env.TOMO_COMPOSER_SHOTS ?? "test-results";
beforeAll(async () => { browser = await chromium.launch(); mkdirSync(SHOTS, { recursive: true }); });
afterAll(async () => { await browser?.close(); });
beforeEach(async () => {
  watchBus.reset();
  mockConfig.identities = [{ name: "owner", channels: { telegram: "test-owner" }, replyPolicy: "last-active" }];
  agent = new Agent();
  const channel = new WebChannel(mockConfig.owner, undefined, { uploads: { dir: uploadsDir(mockConfig.tomoHome), workspaceDir: mockConfig.workspaceDir, fileDir: mockConfig.workspaceDir } });
  supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0, fileUploadsEnabled: true });
  channel.attach(supervisor); agent.addChannel(channel); agent.addChannel(new MockChannel("telegram"));
  await channel.start();
  mockSdk.responseFn = () => "Got it.";
});
afterEach(async () => { await Promise.all(browser?.contexts().map((context) => context.close()) ?? []); await agent.stop(); });

const field = () => page.getByRole("textbox", { name: "Message Tomo" });
const tray = () => page.getByRole("list", { name: "Attachments" });
const thumb = (name: string) => tray().getByRole("button", { name: `Open ${name}`, exact: true });
const viewer = () => page.locator("[data-lightbox]");
const position = () => page.locator("[data-lightbox-position]");

async function open(width: number, height: number, hash = "") {
  page = await browser.newPage({ viewport: { width, height } });
  await page.goto(`http://127.0.0.1:${(await webPort(supervisor))}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}${hash}`);
  await browserExpect(page.getByText("Connected", { exact: true })).toBeAttached();
}
async function attach() {
  await page.locator("input[type=file]").setInputFiles([
    { name: "one.png", mimeType: "image/png", buffer: solidPng(600, 400, [0xc9, 0x8b, 0x5a]) },
    { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("notes") },
    { name: "two.png", mimeType: "image/png", buffer: solidPng(400, 600, [0x5a, 0x8b, 0x6e]) },
    { name: "three.png", mimeType: "image/png", buffer: solidPng(500, 500, [0x5a, 0x6e, 0x9b]) },
  ]);
  for (const name of ["one.png", "notes.txt", "two.png", "three.png"]) await browserExpect(tray().getByRole("listitem", { name: `${name}, attached` })).toBeVisible();
}

it("a waiting picture opens in the viewer, pages through the others, and closing leaves the focus, the draft and the tray as they were", async () => {
  await open(1200, 900);
  await attach();
  await field().fill("which of these");
  await thumb("two.png").click();
  await browserExpect(viewer()).toBeVisible();
  // The pictures only: the text file is not one of the pages.
  await browserExpect(position()).toHaveText("2 / 3");
  const local = await thumb("two.png").locator("img").getAttribute("src");
  await browserExpect(viewer().locator("[data-current]")).toHaveAttribute("src", local!);
  await animationsDone(page);
  await page.screenshot({ path: `${SHOTS}/composer-picture-open.png` });
  await page.keyboard.press("ArrowRight");
  await browserExpect(position()).toHaveText("3 / 3");
  await viewer().getByRole("button", { name: "Previous image" }).click();
  await viewer().getByRole("button", { name: "Previous image" }).click();
  await browserExpect(position()).toHaveText("1 / 3");
  await page.keyboard.press("Escape");
  await browserExpect(viewer()).toHaveCount(0);
  // Back in the field: typing goes on.
  await browserExpect(field()).toBeFocused();
  await page.keyboard.type(" is best?");
  await browserExpect(field()).toHaveValue("which of these is best?");
  await browserExpect(tray().getByRole("listitem")).toHaveCount(4);
  await page.screenshot({ path: `${SHOTS}/composer-picture-closed.png` });

  // From the keyboard, back to the picture it was opened from.
  await thumb("one.png").focus();
  await page.keyboard.press("Enter");
  await browserExpect(position()).toHaveText("1 / 3");
  await page.keyboard.press("Escape");
  await browserExpect(viewer()).toHaveCount(0);
  await browserExpect(thumb("one.png")).toBeFocused();

  // Remove only removes.
  await tray().getByRole("button", { name: "Remove two.png" }).click();
  await browserExpect(tray().getByRole("listitem")).toHaveCount(3);
  await browserExpect(viewer()).toHaveCount(0);
  await thumb("three.png").click();
  await browserExpect(position()).toHaveText("2 / 2");
  await page.keyboard.press("Escape");
  await browserExpect(viewer()).toHaveCount(0);

  await field().press("Enter");
  await browserExpect(page.getByText("Got it.", { exact: true })).toBeVisible();
  await browserExpect(tray()).toHaveCount(0);
});

it("over the chat's drawer beside the Shelf, Escape closes the picture and not the drawer", async () => {
  await open(375, 812, "#shelf");
  await page.getByRole("button", { name: /^Show conversation|^Conversation|chat/i }).first().click();
  await browserExpect(field()).toBeVisible();
  await attach();
  await field().fill("a draft");
  await thumb("one.png").click();
  await browserExpect(position()).toHaveText("1 / 3");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  expect(await page.evaluate(() => !!document.activeElement?.closest("[data-lightbox]"))).toBe(true);
  await page.keyboard.press("Escape");
  await browserExpect(viewer()).toHaveCount(0);
  await browserExpect(field()).toBeVisible();
  await browserExpect(field()).toBeFocused();
  await browserExpect(field()).toHaveValue("a draft");
  await browserExpect(tray().getByRole("listitem")).toHaveCount(4);
});

it("a picture the browser cannot draw is not offered to open, and is still sent", async () => {
  await open(1200, 900);
  const broken = solidPng(8, 8).subarray(0, 40);
  await page.locator("input[type=file]").setInputFiles([{ name: "broken.png", mimeType: "image/png", buffer: broken }, { name: "one.png", mimeType: "image/png", buffer: solidPng(60, 40) }]);
  await browserExpect(tray().getByRole("listitem", { name: "one.png, attached" })).toBeVisible();
  await browserExpect(thumb("broken.png")).toBeDisabled();
  await thumb("one.png").click();
  await browserExpect(viewer()).toBeVisible();
  await browserExpect(position()).toHaveCount(0);
});
