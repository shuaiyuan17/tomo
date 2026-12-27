import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { chromium, expect as browserExpect, type Browser, type Page } from "@playwright/test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { installAgentTestHooks, mockConfig, SessionStore } from "../helpers/agent-harness.js";
import { webPort } from "../helpers/e2e-web.js";
import { WebChannel } from "../../src/channels/web.js";
import { WebSupervisor } from "../../src/web/supervisor.js";
import { watchBus } from "../../src/watch/bus.js";
import { TakeoverService } from "../../src/browser-takeover/service.js";
import { TakeoverLog, takeoverLogPath } from "../../src/browser-takeover/log.js";

/**
 * The browser takeover as the owner meets it: the card in the chat, Take over,
 * the live tab in the viewer, a click and typing reaching the tab, and Give
 * back telling the asking session. The bridge is the real script, run by a
 * fake `ego-browser nodejs` (tests/fixtures/fake-ego-browser.mjs).
 */
const FAKE = fileURLToPath(new URL("../fixtures/fake-ego-browser.mjs", import.meta.url));
installAgentTestHooks();
let channel: WebChannel;
let supervisor: WebSupervisor;
let service: TakeoverService;
let browser: Browser;
let page: Page;
let delivered: Array<{ result: string; body: string }>;
let egoLog: string;
/** What the lookup says p1 is; another id plays a tab replaced after the request. */
let targetId = "T1";
/** The tab's address when the agent asked (another origin plays a tab that moved on since). */
let askedUrl = "http://example.test/login";
/** ego-browser commands running when Take over is pressed. */
let running = 0;
beforeAll(async () => { browser = await chromium.launch(); });
afterAll(async () => { await browser?.close(); });
beforeEach(async () => {
  watchBus.reset();
  mockConfig.identities = [{ name: "owner", channels: { telegram: "test-owner" }, replyPolicy: "last-active" }];
  new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath })
    .append("dm:owner", { role: "assistant", channel: "telegram", content: "Signing in for you.", timestamp: Date.now() - 60_000 });
  egoLog = join(mockConfig.tomoHome, "ego.log");
  delivered = [];
  targetId = "T1";
  askedUrl = "http://example.test/login";
  running = 0;
  channel = new WebChannel(mockConfig.owner, undefined, {
    takeovers: { current: () => service.views(), accept: (id, force) => service.accept(id, force), finish: (id, result, url, label) => service.finish(id, result, url, label) },
  });
  service = new TakeoverService({
    lookup: async () => ({ ok: true, url: askedUrl, targetId, spaceId: "7" }),
    commandsRunning: async () => running,
    surfaceReady: () => channel.takeoverSurfaceReady(),
    publish: (views) => channel.publishTakeovers(views),
    ring: () => {},
    deliver: (_key, result, body) => { delivered.push({ result, body }); },
    log: new TakeoverLog(takeoverLogPath(mockConfig.tomoHome)),
  });
  supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0 }, { takeoverBridge: [process.execPath, FAKE, egoLog] });
  channel.attach(supervisor);
  await channel.start();
  page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
  await page.goto(`http://127.0.0.1:${(await webPort(supervisor))}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}`);
  await browserExpect(page.getByText("Connected", { exact: true })).toBeVisible();
});
afterEach(async () => {
  await Promise.all(browser?.contexts().map((context) => context.close()) ?? []);
  await supervisor?.stop();
  await channel?.stop();
});

const calls = () => (existsSync(egoLog) ? readFileSync(egoLog, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { method?: string; params?: Record<string, unknown> }) : []);

it("card, Take over, a live tab that takes clicks and typing, Give back", async () => {
  const asked = await service.request({ sessionKey: "dm:owner", requester: { kind: "owner" }, space: "shop", tab: "p1", reason: "solve the CAPTCHA" });
  expect(asked.status).toBe("pending");
  const card = page.getByTestId("takeover-card");
  await browserExpect(card).toBeVisible();
  await browserExpect(card.getByTestId("takeover-site")).toHaveText("example.test");
  await browserExpect(card).toContainText("solve the CAPTCHA");
  await browserExpect(card.getByTestId("takeover-space")).toHaveText("Space: shop");
  await browserExpect(card.getByTestId("takeover-requester")).toContainText("Asked in your chat with");
  // Nothing runs in the browser until Take over.
  expect(calls()).toEqual([]);

  await card.getByRole("button", { name: "Take over" }).click();
  const viewer = page.getByRole("dialog", { name: "Browser takeover" });
  await browserExpect(viewer).toBeVisible();
  await browserExpect(viewer.getByTestId("takeover-url")).toHaveText("http://example.test/login");
  const picture = viewer.getByTestId("takeover-picture");
  await browserExpect(picture).toBeVisible();
  await browserExpect(card).toContainText("Taken over");

  // A click at the picture's centre lands at the tab's centre (800×600 frames).
  const box = (await picture.boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await vi.waitFor(() => {
    const press = calls().find((c) => c.method === "Input.dispatchMouseEvent" && c.params?.type === "mousePressed");
    expect(press?.params).toMatchObject({ button: "left", clickCount: 1 });
    expect(Math.abs(Number(press!.params!.x) - 400)).toBeLessThanOrEqual(2);
    expect(Math.abs(Number(press!.params!.y) - 300)).toBeLessThanOrEqual(2);
  });
  await page.keyboard.type("hi");
  await vi.waitFor(() => expect(calls().filter((c) => c.method === "Input.dispatchKeyEvent" && c.params?.type === "keyDown").map((c) => c.params!.text)).toEqual(["h", "i"]));

  await viewer.getByRole("button", { name: /^Give back to / }).click();
  await browserExpect(viewer).toBeHidden();
  await browserExpect(card).toBeHidden();
  await vi.waitFor(() => expect(delivered).toEqual([{ result: "done", body: expect.stringContaining("The tab is now on http://example.test.") }]));
});

it("Can't do it on the card answers without opening the tab", async () => {
  await service.request({ sessionKey: "dm:owner", requester: { kind: "owner" }, space: "shop", tab: "p1", reason: "2FA code" });
  const card = page.getByTestId("takeover-card");
  await card.getByRole("button", { name: "Can't do it" }).click();
  await browserExpect(card).toBeHidden();
  expect(delivered).toEqual([{ result: "failed", body: expect.stringContaining("declined") }]);
  expect(calls()).toEqual([]);
});

it("the page going to another site holds input until the owner goes on", async () => {
  await service.request({ sessionKey: "dm:owner", requester: { kind: "owner" }, space: "shop", tab: "p1", reason: "sign in" });
  await page.getByTestId("takeover-card").getByRole("button", { name: "Take over" }).click();
  const viewer = page.getByRole("dialog", { name: "Browser takeover" });
  const picture = viewer.getByTestId("takeover-picture");
  await browserExpect(picture).toBeVisible();
  const box = (await picture.boundingBox())!;
  // The fake sends p1 to another origin on a press at (750, 250) in the page.
  await page.mouse.click(box.x + (750 / 800) * box.width, box.y + (250 / 600) * box.height);
  const hold = viewer.getByRole("alertdialog", { name: "The page went to another site" });
  await browserExpect(hold).toBeVisible();
  await browserExpect(hold).toContainText("http://other.test/next");
  await browserExpect(hold).not.toContainText("secret");
  await page.keyboard.type("x");
  await hold.getByRole("button", { name: "Go on here" }).click();
  await browserExpect(hold).toBeHidden();
  await page.keyboard.type("y");
  await vi.waitFor(() => expect(calls().filter((c) => c.method === "Input.dispatchKeyEvent" && c.params?.type === "keyDown").map((c) => c.params!.text)).toEqual(["y"]));
});

it("the page moving within its site shows the new address and keeps taking input, with nothing to confirm", async () => {
  askedUrl = "https://login.example.com/start";
  writeFileSync(`${egoLog}.sites`, JSON.stringify({ url: askedUrl, link: true, go: ["https://account.music.example.com/authorize?code=secret"] }));
  await service.request({ sessionKey: "dm:owner", requester: { kind: "owner" }, space: "shop", tab: "p1", reason: "sign in" });
  await page.getByTestId("takeover-card").getByRole("button", { name: "Take over" }).click();
  const viewer = page.getByRole("dialog", { name: "Browser takeover" });
  const picture = viewer.getByTestId("takeover-picture");
  await browserExpect(picture).toBeVisible();
  const box = (await picture.boundingBox())!;
  await page.mouse.click(box.x + (750 / 800) * box.width, box.y + (250 / 600) * box.height);
  await browserExpect(viewer.getByTestId("takeover-url")).toHaveText("https://account.music.example.com/authorize");
  await page.keyboard.type("y");
  await vi.waitFor(() => expect(calls().filter((c) => c.method === "Input.dispatchKeyEvent" && c.params?.type === "keyDown").map((c) => c.params!.text)).toEqual(["y"]));
  await browserExpect(viewer.getByRole("alertdialog")).toHaveCount(0);
});

it("a page that changed since the request: nothing opens, and the owner is told", async () => {
  targetId = "T-replaced";
  await service.request({ sessionKey: "dm:owner", requester: { kind: "owner" }, space: "shop", tab: "p1", reason: "sign in" });
  await page.getByTestId("takeover-card").getByRole("button", { name: "Take over" }).click();
  await browserExpect(page.getByTestId("takeover-notice")).toContainText("The page changed before you took over");
  await browserExpect(page.getByTestId("takeover-card")).toBeHidden();
  await browserExpect(page.getByRole("dialog", { name: "Browser takeover" })).toBeHidden();
  expect(delivered).toEqual([{ result: "failed", body: expect.stringContaining("no longer the tab you asked about") }]);
  await page.getByTestId("takeover-notice").getByRole("button", { name: "Dismiss" }).click();
  await browserExpect(page.getByTestId("takeover-notice")).toBeHidden();
});

it("other browser commands running: the card says so, and the owner can start anyway", async () => {
  running = 1;
  await service.request({ sessionKey: "dm:owner", requester: { kind: "owner" }, space: "shop", tab: "p1", reason: "sign in" });
  const card = page.getByTestId("takeover-card");
  await card.getByRole("button", { name: "Take over" }).click();
  await browserExpect(card.getByRole("status")).toContainText("still has browser commands running");
  await browserExpect(page.getByRole("dialog", { name: "Browser takeover" })).toBeHidden();
  expect(calls()).toEqual([]);
  await card.getByTestId("takeover-force").click();
  await browserExpect(page.getByRole("dialog", { name: "Browser takeover" }).getByTestId("takeover-picture")).toBeVisible();
});

it("a tab that moved to another site since the request opens held, showing from where to where", async () => {
  askedUrl = "http://old.test/start";
  await service.request({ sessionKey: "dm:owner", requester: { kind: "owner" }, space: "shop", tab: "p1", reason: "sign in" });
  await page.getByTestId("takeover-card").getByRole("button", { name: "Take over" }).click();
  const viewer = page.getByRole("dialog", { name: "Browser takeover" });
  const hold = viewer.getByRole("alertdialog", { name: "The page went from http://old.test to this address" });
  await browserExpect(hold).toBeVisible();
  await browserExpect(hold).toContainText("http://example.test/login");
  await page.keyboard.type("x");
  await hold.getByRole("button", { name: "Go on here" }).click();
  await browserExpect(hold).toBeHidden();
  await page.keyboard.type("y");
  await vi.waitFor(() => expect(calls().filter((c) => c.method === "Input.dispatchKeyEvent" && c.params?.type === "keyDown").map((c) => c.params!.text)).toEqual(["y"]));
});
