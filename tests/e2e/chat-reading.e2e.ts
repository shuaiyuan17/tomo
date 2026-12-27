import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { chromium, expect as browserExpect, type Browser, type BrowserContextOptions, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, SessionStore, installAgentTestHooks, mockConfig } from "../helpers/agent-harness.js";
import { webPort } from "../helpers/e2e-web.js";
import { IPHONE_14 } from "../helpers/e2e-devices.js";
import { WebChannel } from "../../src/channels/web.js";
import { WebSupervisor } from "../../src/web/supervisor.js";
import { watchBus } from "../../src/watch/bus.js";

/** Reading a reply: wide content says it scrolls, and the jump-to-latest pill stays off the reading line. */

installAgentTestHooks();
let agent: Agent;
let supervisor: WebSupervisor;
let browser: Browser;
let store: SessionStore;
beforeAll(async () => { browser = await chromium.launch(); });
afterAll(async () => { await browser?.close(); });
beforeEach(async () => {
  watchBus.reset();
  mockConfig.identities = [{ name: "owner", channels: { telegram: "test-owner" }, replyPolicy: "last-active" }];
  store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
  agent = new Agent();
  const channel = new WebChannel(mockConfig.owner, undefined, { stop: (key) => agent.stopTurn(key) });
  supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0 });
  channel.attach(supervisor); agent.addChannel(channel); agent.addChannel(new MockChannel("telegram"));
  await channel.start();
});
afterEach(async () => { await Promise.all(browser?.contexts().map((context) => context.close()) ?? []); await agent.stop(); });

async function open(options: BrowserContextOptions = { viewport: { width: 1440, height: 900 } }): Promise<Page> {
  const page = await browser.newPage(options);
  await page.goto(`http://127.0.0.1:${(await webPort(supervisor))}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}`);
  await browserExpect(page.locator('[data-connection="live"]')).toBeVisible();
  return page;
}

it("a wide table or a long code line fades at its right edge while there is more to the right, and not at the end", async () => {
  const wide = `| ${Array.from({ length: 14 }, (_, i) => `Column ${i}`).join(" | ")} |\n|${" --- |".repeat(14)}\n| ${Array.from({ length: 14 }, (_, i) => `value-${i}-long`).join(" | ")} |`;
  const code = `\`\`\`\n${"const x = 1; ".repeat(40)}\n\`\`\``;
  store.append("dm:owner", { role: "assistant", channel: "web", content: `${wide}\n\n${code}\n\n| A | B |\n| --- | --- |\n| 1 | 2 |`, timestamp: Date.now() - 1000 });
  const page = await open();
  const reply = page.locator(".message.assistant .markdown").last();
  await browserExpect(reply.locator("table")).toHaveCount(2);
  const edge = (selector: string) => reply.locator(selector).evaluate((el) => Number(getComputedStyle(el).getPropertyValue("--md-edge")));
  // At the start of the scroll: faded (alpha 0 at the very edge).
  expect(await edge("table >> nth=0")).toBeLessThan(0.05);
  expect(await edge("pre")).toBeLessThan(0.05);
  // A table that fits has nothing to the right: no fade.
  expect(await edge("table >> nth=1")).toBe(1);
  // Scrolled to the end: sharp again.
  for (const selector of ["table >> nth=0", "pre"]) {
    await reply.locator(selector).evaluate((el) => { el.scrollLeft = el.scrollWidth; });
    await browserExpect.poll(() => edge(selector)).toBeGreaterThan(0.95);
  }
});

it("the jump-to-latest pill sits at the right edge of the reading column, in line with the composer, not over the middle of a line; on a phone too", async () => {
  const t = Date.now() - 600_000;
  for (let i = 0; i < 40; i++) store.append("dm:owner", { role: i % 2 ? "assistant" : "user", channel: "web", content: `Line ${i}\n\nmore text to make it tall`, timestamp: t + i * 1_000 });
  for (const options of [{ viewport: { width: 1440, height: 900 } }, IPHONE_14]) {
    const page = await open(options);
    const history = page.getByLabel("Conversation history");
    await browserExpect(history).toContainText("Line 39");
    await history.hover();
    await page.mouse.wheel(0, -100_000);
    if ("isMobile" in options) await history.evaluate((el) => { el.scrollTop = 0; el.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -100 })); });
    const pill = page.locator("[data-slot=jump-to-latest]");
    await browserExpect(pill).toBeVisible();
    await page.waitForTimeout(250); // its entrance
    const box = (await pill.boundingBox())!;
    const composer = (await page.locator("form.composer").boundingBox())!;
    // Its right edge is the composer's (the send button's side), within a pixel or two…
    expect(Math.abs(box.x + box.width - (composer.x + composer.width))).toBeLessThanOrEqual(2);
    // …so it is nowhere near the middle of the column, where it covered the line being read.
    expect(box.x).toBeGreaterThan(composer.x + composer.width / 2);
  }
});

it("a reply in Chinese is set in one family, digits and names too; in English it keeps the serif", async () => {
  store.append("dm:owner", { role: "assistant", channel: "web", content: "## Plan 4.2\n\nLeave at 9:00.", timestamp: Date.now() - 1000 });
  const faces = async (locale: string) => {
    const page = await open({ viewport: { width: 1440, height: 900 }, locale });
    const reply = page.locator(".message.assistant .markdown").last();
    return Promise.all(["p", "h2"].map((tag) => reply.locator(tag).evaluate((el) => getComputedStyle(el).fontFamily)));
  };
  for (const face of await faces("en-US")) expect(face).toContain("Source Serif 4");
  for (const face of await faces("zh-CN")) expect(face).not.toContain("Source Serif 4");
});

it("Chinese next to Latin letters or digits gets a thin gap in a reply, none in code, and none in what is copied", async () => {
  store.append("dm:owner", { role: "assistant", channel: "web", content: "我用tomo写了3个app\n\n```\n我用tomo写了3个app\n```", timestamp: Date.now() - 1000 });
  const page = await open();
  const reply = page.locator(".message.assistant .markdown").last();
  // How much wider the text is than with no gaps at all.
  const gaps = (selector: string) => reply.locator(selector).first().evaluate((el) => {
    const width = () => { const range = document.createRange(); range.selectNodeContents(el); return range.getBoundingClientRect().width; };
    const shown = width();
    (el as HTMLElement).style.setProperty("text-autospace", "no-autospace");
    return shown - width();
  });
  expect(await gaps("p")).toBeGreaterThan(5);
  expect(await gaps("pre code")).toBe(0);
  await browserExpect(reply.locator("p").first()).toHaveText("我用tomo写了3个app");
});
