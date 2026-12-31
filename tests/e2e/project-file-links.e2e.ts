import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chromium, expect as browserExpect, type Browser, type BrowserContextOptions, type Page } from "@playwright/test";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, installAgentTestHooks, mockConfig, mockSdk, resetConfig } from "../helpers/agent-harness.js";
import { animationsDone } from "../helpers/e2e-box.js";
import { webPort } from "../helpers/e2e-web.js";
import { WebChannel } from "../../src/channels/web.js";
import { WebSupervisor } from "../../src/web/supervisor.js";
import { watchBus } from "../../src/watch/bus.js";

/** A project's own files linked from its conversation and its task's page, through the real web process, Agent and stores. */
installAgentTestHooks();
/** Set TOMO_PROJECT_SHOTS to a folder to keep screenshots for review by eye. */
const SHOTS = process.env.TOMO_PROJECT_SHOTS;
const REPLY = [
  "The first round is ready. Start with [the comparison](project://out/venues.html), then:",
  "",
  "- [Floor plan](project://out/floor plan (1).png)",
  "- [Notes](project://notes.md) and [the contract](project://contract.pdf)",
  "- [Walk-through](project://walk.webm)",
  "- [Last year's list](project://old.md)",
].join("\n");
let agent: Agent; let channel: WebChannel; let supervisor: WebSupervisor; let browser: Browser; let page: Page; let folder: string;
beforeEach(async () => {
  watchBus.reset();
  resetConfig({ identities: [{ name: "owner", channels: { telegram: "test-owner" }, replyPolicy: "last-active" }],
    subsessions: { ...mockConfig.subsessions, enabled: true }, web: { enabled: true }, tomoHome: mockConfig.tomoHome } as never);
  agent = new Agent();
  channel = new WebChannel(mockConfig.owner, undefined, { spaces: agent.webSpaces(), subsessions: agent.webSubsessions(), ownerKey: () => "dm:owner" });
  supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0, subsessionsViewed: () => agent.subsessionsViewed() });
  channel.attach(supervisor); agent.addChannel(channel); agent.addChannel(new MockChannel("telegram"));
  agent.onSubsessionsChanged(() => channel.publishSubsessionsChanged());
  await agent.start();
  await channel.start();
  browser = await chromium.launch();
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
  folder = join(mockConfig.workspaceDir, "project-files", "c1");
  mkdirSync(join(folder, "out"), { recursive: true });
  writeFileSync(join(folder, "notes.md"), "# Venue notes\n\nThe hall is the cheapest.");
  writeFileSync(join(folder, "out", "venues.html"), "<!doctype html><title>Venues</title><h1 id=title>Three venues</h1>");
  copyFileSync("tests/fixtures/shelf/winter-reading-list.pdf", join(folder, "contract.pdf"));
  copyFileSync("tests/fixtures/shelf-clip.webm", join(folder, "walk.webm"));
  const drawn = await browser.newPage({ viewport: { width: 640, height: 400 } });
  await drawn.setContent("<body style='margin:40px;font:24px sans-serif;background:#f4efe4'><div style='border:4px solid #555;height:300px'>Main hall</div>");
  await drawn.screenshot({ path: join(folder, "out", "floor plan (1).png") });
  await drawn.close();
});
afterEach(async () => { await browser?.close(); await agent.stop(); });

async function open(options: BrowserContextOptions) {
  const context = await browser.newContext({ locale: "en-US", deviceScaleFactor: 2, reducedMotion: "reduce", ...options });
  await context.addInitScript(() => { Object.defineProperty(Navigator.prototype, "pdfViewerEnabled", { get: () => true }); });
  page = await context.newPage();
  await page.goto(`http://127.0.0.1:${await webPort(supervisor)}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}`);
  await browserExpect(page.getByRole("textbox").first()).toBeVisible();
}
const shot = async (name: string) => { if (SHOTS) { await animationsDone(page); await page.screenshot({ path: `${SHOTS}/${name}.png` }); } };
const links = () => page.locator("#conversation [data-shelf-link]");

it("a project's reply links files of its folder: each opens over the page by mouse and keyboard, one gone says so, and elsewhere the link is words", async () => {
  await open({ viewport: { width: 1280, height: 860 } });
  await page.getByRole("button", { name: "New space" }).click();
  await page.getByLabel("Name").fill("Launch party");
  await page.getByRole("switch").click();
  await page.getByRole("button", { name: "Create" }).click();
  const field = page.getByRole("textbox", { name: "Message Tomo" });
  await browserExpect(field).toHaveAttribute("placeholder", "Write in Launch party");
  mockSdk.responseFn = () => REPLY;
  await field.fill("show me the venues");
  await field.press("Enter");
  await browserExpect(links()).toHaveCount(6);
  // Recorded: the row of a reply still being written is drawn anew when it is.
  await browserExpect(page.getByText("Reply in progress")).toHaveCount(0);
  await browserExpect(links()).toHaveCount(6);
  await browserExpect(page.locator('#conversation [data-shelf-link="found"]')).toHaveCount(5);
  const gone = page.locator('#conversation [data-shelf-link="missing"]');
  await browserExpect(gone).toHaveAttribute("aria-label", "Last year's list, file not found");
  await browserExpect(gone).toContainText("File not found");
  await shot("chat-wide-light");

  const address = page.url();
  const preview = page.locator('[data-file-preview][data-state="open"]');
  // By keyboard: the focus comes back to the link it opened from.
  const notes = page.getByRole("button", { name: "Open Notes" });
  await notes.focus();
  await page.keyboard.press("Enter");
  await browserExpect(preview.locator("[data-preview-markdown] h1")).toHaveText("Venue notes");
  await shot("open-markdown");
  await page.keyboard.press("Escape");
  await browserExpect(preview).toHaveCount(0);
  await browserExpect(notes).toBeFocused();

  await page.getByRole("button", { name: "Open the comparison" }).click();
  const frame = page.locator("[data-file-preview] iframe");
  await browserExpect(frame).toHaveAttribute("sandbox", "allow-scripts allow-forms allow-modals");
  expect(await frame.getAttribute("src")).toMatch(/^\/api\/v1\/spaces\/[A-Za-z0-9_-]{43}\/files\/file\?name=out%2Fvenues\.html$/);
  await browserExpect(page.frameLocator("[data-file-preview] iframe").locator("#title")).toHaveText("Three venues");
  await shot("open-page");
  await page.keyboard.press("Escape");
  await browserExpect(preview).toHaveCount(0);

  await page.getByRole("button", { name: "Open Floor plan" }).click();
  const picture = page.locator('[data-lightbox][data-state="open"] img').first();
  await browserExpect(picture).toBeInViewport();
  await expect.poll(() => picture.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  await shot("open-picture");
  await page.keyboard.press("Escape");
  await browserExpect(page.locator('[data-lightbox][data-state="open"]')).toHaveCount(0);

  await page.getByRole("button", { name: "Open Walk-through" }).click();
  await browserExpect(preview.locator("video")).toHaveAttribute("src", /\/files\/video\?name=walk\.webm/);
  await shot("open-video");
  await page.keyboard.press("Escape");
  await browserExpect(preview).toHaveCount(0);
  await page.getByRole("button", { name: "Open the contract" }).click();
  await browserExpect(frame).toHaveAttribute("src", /\/files\/pdf\?name=contract\.pdf/);
  await page.keyboard.press("Escape");
  await browserExpect(preview).toHaveCount(0);
  expect(page.url()).toBe(address);

  // Gone since the card was drawn.
  rmSync(join(folder, "notes.md"));
  await notes.click();
  await browserExpect(page.locator('#conversation [data-shelf-link="missing"]')).toHaveCount(2);
  await browserExpect(preview).toHaveCount(0);
  writeFileSync(join(folder, "notes.md"), "# Venue notes\n\nThe hall is the cheapest.");

  // The project's task says one: a chip on the task's page, opened there, whichever conversation is beside it.
  mockSdk.responseFn = () => new Promise(() => {});
  expect(agent.subsessions!.spawn("space:c1", { title: "Compare three venues", brief: "b" }).ok).toBe(true);
  await agent.subsessions!.reply("task:s1", "The first pass is in [the notes](project://notes.md).");
  const main = page.locator("#sidebar").getByRole("button", { name: "Conversation", exact: true });
  await main.click();
  await browserExpect(field).toHaveAttribute("placeholder", "What's on your mind?");
  await page.getByRole("button", { name: /^Tasks/ }).click();
  const rail = page.getByRole("complementary", { name: "Tasks" });
  await rail.getByRole("button", { name: /Compare three venues/ }).first().click();
  // What it said is in its conversation, a button away.
  await rail.getByRole("button", { name: "Conversation", exact: true }).click();
  const chip = rail.getByRole("button", { name: "Open the notes" });
  await browserExpect(chip).toHaveAttribute("data-shelf-link", "found");
  await shot("task-chip");
  await chip.click();
  await browserExpect(preview.locator("[data-preview-markdown] h1")).toHaveText("Venue notes");
  await page.keyboard.press("Escape");
  await browserExpect(preview).toHaveCount(0);

  // In the owner's main conversation the same link is words.
  mockSdk.responseFn = () => "See [the notes](project://notes.md) there.";
  await field.fill("what did the project say?");
  await field.press("Enter");
  const said = page.locator("#conversation .message.assistant").filter({ hasText: "See the notes there." });
  await browserExpect(said).toBeVisible();
  await browserExpect(said.locator("a, [data-shelf-link]")).toHaveCount(0);

  for (const [name, options] of [["phone-light", { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }],
    ["phone-dark-zh", { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, colorScheme: "dark", locale: "zh-CN" }],
    ["wide-dark", { viewport: { width: 1280, height: 860 }, colorScheme: "dark" }]] as const) {
    await page.context().close();
    await open(options);
    if (name.startsWith("phone")) await page.locator("header button").first().click();
    await page.locator("#sidebar").getByRole("button", { name: /^Launch party/ }).first().click();
    await browserExpect(page.locator('#conversation [data-shelf-link="found"]')).toHaveCount(5);
    // Nothing runs past the edge of the window.
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
    for (const box of await links().evaluateAll((all) => all.map((el) => el.getBoundingClientRect().right))) expect(box).toBeLessThanOrEqual(options.viewport.width);
    await shot(`chat-${name}`);
  }
});

it("a file opened while its reply is still being written stays open once it is written, gives focus back to its link, and closes with its conversation", async () => {
  mkdirSync(join(mockConfig.workspaceDir, "shelf"), { recursive: true });
  writeFileSync(join(mockConfig.workspaceDir, "shelf", "plan.md"), "# The plan");
  await open({ viewport: { width: 1280, height: 860 } });
  await page.getByRole("button", { name: "New space" }).click();
  await page.getByLabel("Name").fill("Launch party");
  await page.getByRole("switch").click();
  await page.getByRole("button", { name: "Create" }).click();
  const field = page.getByRole("textbox", { name: "Message Tomo" });
  await browserExpect(field).toHaveAttribute("placeholder", "Write in Launch party");
  const writing = page.getByText("Reply in progress");
  const preview = page.locator('[data-file-preview][data-state="open"]');
  const lightbox = page.locator('[data-lightbox][data-state="open"]');
  for (const [name, href, shown] of [["Plan from the Shelf", "[Plan](shelf://plan.md)", preview], ["Notes", "[Notes](project://notes.md)", preview],
    ["Floor plan", "[Floor plan](project://out/floor plan (1).png)", lightbox]] as const) {
    let finish!: (text: string) => void;
    mockSdk.responseFn = () => new Promise<string>((done) => { finish = done; });
    await field.fill("show me");
    await field.press("Enter");
    await browserExpect(page.locator("[data-slot=thinking-dots]")).toBeVisible();
    mockSdk.queryControllers.at(-1)!.pushEvent({ type: "assistant", parent_tool_use_id: null, timestamp: new Date().toISOString(), message: { content: [{ type: "text", text: `Here: ${href}` }] } });
    const link = page.getByRole("button", { name: `Open ${name}`, exact: true });
    await browserExpect(writing).toHaveCount(1);
    // Looked up on the server: until then the button is there, and does nothing.
    await browserExpect(link).toHaveAttribute("data-opens", /./);
    await link.focus();
    await page.keyboard.press("Enter");
    await browserExpect(shown).toHaveCount(1);
    await link.evaluate((el) => el.setAttribute("data-first-drawn", ""));
    finish("NO_REPLY");
    await browserExpect(writing).toHaveCount(0);
    await browserExpect(page.locator("[data-first-drawn]")).toHaveCount(0);
    await browserExpect(shown).toHaveCount(1);
    await page.keyboard.press("Escape");
    await browserExpect(shown).toHaveCount(0);
    await browserExpect(link).toBeFocused();
  }
  await page.getByRole("button", { name: "Open Notes", exact: true }).click();
  await browserExpect(preview.locator("[data-preview-markdown] h1")).toHaveText("Venue notes");
  await page.locator("#sidebar").getByRole("button", { name: "Conversation", exact: true }).evaluate((el: HTMLElement) => el.click());
  await browserExpect(field).toHaveAttribute("placeholder", "What's on your mind?");
  await browserExpect(preview).toHaveCount(0);
  await browserExpect(page.locator("#conversation")).toBeFocused();
});

const inShelf = (name: string, text: string) => { mkdirSync(join(mockConfig.workspaceDir, "shelf"), { recursive: true }); writeFileSync(join(mockConfig.workspaceDir, "shelf", name), text); };
const opened = () => page.locator('[data-file-preview][data-state="open"]');
const heading = (text: string) => opened().filter({ has: page.locator("[data-preview-markdown] h1", { hasText: text }) });
const pictureOpen = () => page.locator('[data-lightbox][data-state="open"]');
/** Tomo says `text` in the owner's conversation, on the page now. */
async function reply(text: string) {
  mockSdk.responseFn = () => text;
  const field = page.getByRole("textbox", { name: "Message Tomo" });
  await field.fill("show me");
  await field.press("Enter");
  await browserExpect(page.locator("#conversation [data-opens]").first()).toBeVisible();
  await browserExpect(page.getByText("Reply in progress")).toHaveCount(0);
}

it("a file opened from a page closes when the browser goes back from it: from a Shelf file's own text, and from the conversation", async () => {
  inShelf("plan.md", "# The plan\n\nThen [the next one](shelf://next.md).");
  inShelf("next.md", "# The next one");
  await open({ viewport: { width: 1280, height: 860 } });
  await page.locator("#sidebar").getByRole("button", { name: "Shelf", exact: true }).click();
  await page.locator('[data-shelf-path="plan.md"] > button').first().click();
  await browserExpect(page).toHaveURL(/#shelf\/plan\.md$/);
  await page.getByRole("button", { name: "Open the next one from the Shelf" }).click();
  await browserExpect(heading("The next one")).toHaveCount(1);
  await page.goBack();
  await browserExpect(page).toHaveURL(/#shelf$/);
  await browserExpect(opened()).toHaveCount(0);

  await page.locator("#sidebar").getByRole("button", { name: "Conversation", exact: true }).click();
  await reply("[The plan](shelf://plan.md)");
  await page.getByRole("button", { name: "Open The plan from the Shelf" }).click();
  await browserExpect(heading("The plan")).toHaveCount(1);
  await page.goBack();
  await browserExpect(page).toHaveURL(/#shelf$/);
  await browserExpect(opened()).toHaveCount(0);
});

it.each([["wide", { viewport: { width: 1280, height: 860 } }, ""], ["in the conversation's drawer on a phone", { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }, "#shelf"]] as const)(
  "what a file links opens over it, and closing goes back one at a time to where it was read (%s)", async (_where, options, at) => {
  inShelf("plan.md", `# The plan\n\n${"A line of the plan.\n\n".repeat(80)}See [the next one](shelf://next.md) and [the drawing](shelf://drawing.png).\n\n${"More of it.\n\n".repeat(20)}`);
  inShelf("next.md", "# The next one");
  copyFileSync(join(folder, "out", "floor plan (1).png"), join(mockConfig.workspaceDir, "shelf", "drawing.png"));
  await open(options);
  const drawer = page.getByRole("dialog", { name: "Conversation", exact: true });
  if (at) {
    await page.evaluate((hash) => { location.hash = hash; }, at);
    await page.getByRole("button", { name: /^Conversation beside the shelf/ }).click();
    await browserExpect(drawer).toBeVisible();
  }
  await reply("[The plan](shelf://plan.md)");
  const first = page.getByRole("button", { name: "Open The plan from the Shelf" });
  await first.click();
  const plan = heading("The plan");
  await browserExpect(plan).toHaveCount(1);
  const place = () => plan.evaluate((el) => [...el.querySelectorAll("div")].find((box) => box.scrollTop > 0)?.scrollTop ?? 0);
  for (const [name, over] of [["the next one", heading("The next one")], ["the drawing", pictureOpen()]] as const) {
    for (const by of ["X", "Escape"]) {
      const link = plan.getByRole("button", { name: `Open ${name} from the Shelf` });
      await link.scrollIntoViewIfNeeded();
      const read = await place();
      expect(read).toBeGreaterThan(0);
      await link.focus();
      await page.keyboard.press("Enter");
      await browserExpect(over).toHaveCount(1);
      if (by === "X") await over.getByRole("button", { name: /^Close/ }).click(); else await page.keyboard.press("Escape");
      await browserExpect(over).toHaveCount(0);
      await browserExpect(plan).toHaveCount(1);
      expect(await place()).toBe(read);
      await browserExpect(link).toBeFocused();
    }
  }
  await page.keyboard.press("Escape");
  await browserExpect(plan).toHaveCount(0);
  await browserExpect(first).toBeFocused();
  if (at) await browserExpect(drawer).toBeVisible();
});
