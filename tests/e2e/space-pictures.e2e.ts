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
import { solidPng } from "../helpers/png.js";
import { WebChannel } from "../../src/channels/web.js";
import { WebSupervisor } from "../../src/web/supervisor.js";
import { uploadsDir } from "../../src/web/uploads.js";
import { watchBus } from "../../src/watch/bus.js";

/** Pictures in a space that is no project, through the real web process: picked, pasted and dropped, and nothing else. */
installAgentTestHooks();
let agent: Agent;
let supervisor: WebSupervisor;
let browser: Browser;
let page: Page;
/** Screenshots for review; TOMO_SPACE_PICTURES_SHOTS moves them out of test-results. */
const SHOTS = process.env.TOMO_SPACE_PICTURES_SHOTS ?? "test-results";
beforeAll(async () => { browser = await chromium.launch(); mkdirSync(SHOTS, { recursive: true }); });
afterAll(async () => { await browser?.close(); });
beforeEach(async () => {
  watchBus.reset();
  mockConfig.identities = [{ name: "owner", channels: { telegram: "test-owner" }, replyPolicy: "last-active" }];
  agent = new Agent();
  const spaces = agent.webSpaces();
  spaces.create("Garden", "🌿"); spaces.create("Launch", undefined, true);
  const channel = new WebChannel(mockConfig.owner, undefined, { spaces, ownerKey: () => "dm:owner",
    uploads: { dir: uploadsDir(mockConfig.tomoHome), workspaceDir: mockConfig.workspaceDir, fileDir: mockConfig.workspaceDir } });
  supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0, uploadsEnabled: true, fileUploadsEnabled: true });
  channel.attach(supervisor); agent.addChannel(channel); agent.addChannel(new MockChannel("telegram"));
  await channel.start();
  mockSdk.responseFn = () => "Terracotta, and a shade of moss green beside it.";
});
afterEach(async () => { await Promise.all(browser?.contexts().map((context) => context.close()) ?? []); await agent.stop(); });

const field = () => page.getByRole("textbox", { name: "Message Tomo" });
const picker = () => page.locator("input[type=file]");
const attached = (name: string) => page.getByRole("listitem", { name: `${name}, attached` });
const png = (name: string, rgb: readonly [number, number, number]) => ({ name, mimeType: "image/png", buffer: solidPng(600, 400, rgb) });
const PDF = { name: "plan.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.7\n") };
const ONLY = "Only PNG, JPEG, GIF, WebP and HEIC images can be attached.";
const imagesShown = () => mockSdk.userContents.flat().filter((block) => block.type === "image").length;

async function open(colorScheme: "light" | "dark" = "light") {
  const context = await browser.newContext({ viewport: { width: 1200, height: 760 }, colorScheme, deviceScaleFactor: 2 });
  page = await context.newPage();
  await page.goto(`http://127.0.0.1:${(await webPort(supervisor))}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}`);
  await browserExpect(page.getByText("Connected", { exact: true })).toBeAttached();
}
async function goTo(name: string) {
  await page.getByRole("region", { name: "Spaces" }).getByRole("button", { name }).first().click();
  await browserExpect(field()).toHaveAttribute("placeholder", `Write in ${name}`);
}
/** Files let go over the conversation, or pasted into the field, as the browser hands them over. */
async function hand(how: "drop" | "paste", files: Array<{ name: string; mimeType: string; buffer: Buffer }>) {
  const data = await page.evaluateHandle((list) => {
    const transfer = new DataTransfer();
    for (const file of list) transfer.items.add(new File([Uint8Array.from(atob(file.base64), (c) => c.charCodeAt(0))], file.name, { type: file.mimeType }));
    return transfer;
  }, files.map(({ buffer, ...file }) => ({ ...file, base64: buffer.toString("base64") })));
  if (how === "drop") { await field().dispatchEvent("drop", { dataTransfer: data }); return; }
  await field().evaluate((el, clipboardData) => { el.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData })); }, data);
}

it("a space takes pictures picked, pasted and dropped, leaves any other file out aloud, and shows what was sent after a reload", async () => {
  await open();
  await goTo("Garden");
  await browserExpect(page.getByRole("button", { name: "Attach images" })).toBeEnabled();
  await browserExpect(picker()).toHaveAttribute("accept", /image\/png/);
  await picker().setInputFiles([png("wall.png", [0xc9, 0x8b, 0x5a])]);
  await browserExpect(attached("wall.png")).toBeVisible();
  await hand("paste", [png("moss.png", [0x5a, 0x8b, 0x6e])]);
  await browserExpect(attached("moss.png")).toBeVisible();
  await hand("paste", [PDF]);
  await browserExpect(page.getByText(ONLY)).toBeVisible();
  await hand("drop", [png("sky.png", [0x5a, 0x6e, 0x9b]), PDF]);
  await browserExpect(attached("sky.png")).toBeVisible();
  await browserExpect(page.getByText(ONLY)).toBeVisible();
  await browserExpect(page.getByRole("listitem", { name: /attached$/ })).toHaveCount(3);

  await field().fill("which goes with the pots?");
  await field().press("Enter");
  await browserExpect(page.getByText("Terracotta, and a shade")).toBeVisible();
  expect(imagesShown()).toBe(3);
  await page.reload();
  await browserExpect(field()).toBeVisible();
  await goTo("Garden");
  await browserExpect.poll(() => page.locator("main img").evaluateAll((all) => all.filter((img) => (img as HTMLImageElement).naturalWidth > 0).length)).toBe(3);
});

it("a project takes a picture and a file, and neither follows to the space beside it", async () => {
  await open();
  await goTo("Launch");
  await picker().setInputFiles([png("wall.png", [0xc9, 0x8b, 0x5a]), PDF]);
  await browserExpect(attached("wall.png")).toBeVisible();
  await browserExpect(attached("plan.pdf")).toBeVisible();
  await goTo("Garden");
  await browserExpect(page.getByRole("listitem", { name: /attached$/ })).toHaveCount(0);
  await goTo("Launch");
  await browserExpect(page.getByRole("listitem", { name: /attached$/ })).toHaveCount(2);
  await field().fill("look");
  await field().press("Enter");
  await browserExpect(page.getByText("Terracotta, and a shade")).toBeVisible();
  expect(imagesShown()).toBe(1);
});

it.each(["light", "dark"] as const)("for review, %s", async (colorScheme) => {
  await open(colorScheme);
  await goTo("Garden");
  await picker().setInputFiles([png("wall.png", [0xc9, 0x8b, 0x5a])]);
  await browserExpect(attached("wall.png")).toBeVisible();
  await field().fill("What colour is this wall?");
  await field().press("Enter");
  await browserExpect(page.getByText("Terracotta, and a shade")).toBeVisible();
  await picker().setInputFiles([png("moss.png", [0x5a, 0x8b, 0x6e])]);
  await browserExpect(attached("moss.png")).toBeVisible();
  await hand("drop", [PDF]);
  await browserExpect(page.getByText(ONLY)).toBeVisible();
  await field().fill("And next to this one?");
  await animationsDone(page);
  await page.screenshot({ path: `${SHOTS}/space-pictures-${colorScheme}.png` });
});
