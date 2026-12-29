import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { chromium, expect as browserExpect, type Browser, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, SessionStore, installAgentTestHooks, mockConfig, mockSdk } from "../helpers/agent-harness.js";
import { webPort } from "../helpers/e2e-web.js";
import { WebChannel } from "../../src/channels/web.js";
import { WebSupervisor } from "../../src/web/supervisor.js";
import { watchBus } from "../../src/watch/bus.js";
import { uploadsDir } from "../../src/web/uploads.js";
import { solidPng } from "../helpers/png.js";

/**
 * When a message sent from the composer counts as accepted, and what leaves
 * the composer then: the POST's answer, the request stream, or
 * "Check message status", each the same way.
 */
installAgentTestHooks();
let agent: Agent;
let channel: WebChannel;
let supervisor: WebSupervisor;
let browser: Browser;
let page: Page;
beforeAll(async () => { browser = await chromium.launch(); });
afterAll(async () => { await browser?.close(); });
beforeEach(async () => {
  watchBus.reset();
  mockConfig.identities = [{ name: "owner", channels: { telegram: "test-owner" }, replyPolicy: "last-active" }];
  const store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
  store.append("dm:owner", { role: "assistant", channel: "telegram", content: "An earlier note to reply to.", timestamp: Date.now() - 60_000 });
  agent = new Agent();
  channel = new WebChannel(mockConfig.owner, undefined, { uploads: { dir: uploadsDir(mockConfig.tomoHome), workspaceDir: mockConfig.workspaceDir, fileDir: mockConfig.workspaceDir } });
  supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0, fileUploadsEnabled: true });
  channel.attach(supervisor); agent.addChannel(channel); agent.addChannel(new MockChannel("telegram"));
  await channel.start();
  page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
  await page.goto(`http://127.0.0.1:${(await webPort(supervisor))}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}`);
  await connected();
  mockSdk.responseFn = () => "Got it.";
});
afterEach(async () => { await Promise.all(browser?.contexts().map((context) => context.close()) ?? []); await agent.stop(); });

const connected = () => browserExpect(page.getByText("Connected", { exact: true })).toBeVisible();
const field = () => page.getByRole("textbox", { name: "Message Tomo" });
const sentTexts = () => page.locator(".message.user .markdown");
const checkButton = () => page.getByRole("button", { name: "Check message status" });
const HOOK = "e2e-send-hook";

/**
 * From the next load on: the page's POST /messages reaches the daemon, then its answer is
 * held until `releaseSend()` ("hold") or lost to a network error ("lose"). `hide`: the request
 * stream drops every frame that names a sent request, as a stream that missed it would.
 */
async function hookSends(post: "hold" | "lose", hide = false) {
  await page.evaluate(([key, value]) => sessionStorage.setItem(key, value), [HOOK, JSON.stringify({ post, hide })]);
  await page.addInitScript((key) => {
    const raw = sessionStorage.getItem(key);
    if (!raw) return;
    const { post, hide } = JSON.parse(raw) as { post: string; hide: boolean };
    const w = window as typeof window & { sentIds: string[]; releaseSend?: () => void };
    w.sentIds = [];
    const real = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const path = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (init?.method === "POST" && path.endsWith("/api/v1/messages")) {
        w.sentIds.push((JSON.parse(String(init.body)) as { requestId: string }).requestId);
        const response = await real(input, init);
        if (post === "lose") throw new TypeError("Failed to fetch");
        await new Promise<void>((done) => { w.releaseSend = done; });
        return response;
      }
      const response = await real(input, init);
      if (!hide || !path.includes("/api/v1/events") || !response.body) return response;
      let buffer = "";
      const body = response.body.pipeThrough(new TextDecoderStream()).pipeThrough(new TransformStream<string, string>({ transform(chunk, out) {
        buffer += chunk;
        for (let end = buffer.indexOf("\n\n"); end !== -1; end = buffer.indexOf("\n\n")) {
          const frame = buffer.slice(0, end + 2); buffer = buffer.slice(end + 2);
          if (!w.sentIds.some((id) => frame.includes(id))) out.enqueue(frame);
        }
      } })).pipeThrough(new TextEncoderStream());
      return new Response(body, { status: response.status, headers: response.headers });
    };
  }, HOOK);
  await page.reload();
  await connected();
}
const releaseSend = () => page.evaluate(() => (window as typeof window & { releaseSend: () => void }).releaseSend());
/** The daemon's own word on the last sent request, read past the hooked stream. */
const lastSentState = () => page.evaluate(async () => {
  const id = (window as typeof window & { sentIds: string[] }).sentIds.at(-1);
  const response = await fetch(`/api/v1/messages/${id}`, { credentials: "same-origin", headers: { "x-tomo-request": "1" } });
  return ((await response.json()) as { state: string }).state;
});
async function startReply() {
  const message = page.locator("#conversation article").filter({ hasText: "An earlier note to reply to." });
  await message.hover();
  await message.getByRole("button", { name: "Reply" }).click();
  await browserExpect(page.getByTestId("reply-strip")).toBeVisible();
}

it("a lost answer the stream confirms clears the tray and the reply strip too, so the next send works", async () => {
  await hookSends("lose");
  await startReply();
  await page.locator("input[type=file]").setInputFiles([{ name: "shot.png", mimeType: "image/png", buffer: solidPng(3, 3) }]);
  const tray = page.getByRole("list", { name: "Attachments" });
  await browserExpect(tray.getByRole("listitem", { name: "shot.png, attached" })).toBeVisible();
  await field().fill("看这张 screenshot");
  await field().press("Enter");
  await browserExpect(page.getByText("Got it.", { exact: true })).toBeVisible();
  await browserExpect(field()).toHaveValue("");
  await browserExpect(tray).toHaveCount(0);
  await browserExpect(page.getByTestId("reply-strip")).toBeHidden();
  await browserExpect(checkButton()).toHaveCount(0);
  // The next message goes on its own: no image already used (409 upload_missing), no quote it did not reply to.
  await field().fill("next one");
  await field().press("Enter");
  await browserExpect.poll(() => mockSdk.userContents.length).toBe(2);
  const next = mockSdk.userContents[1]!;
  expect(next.filter((block) => block.type === "image")).toHaveLength(0);
  expect(next.map((block) => block.text ?? "").join("")).not.toContain("An earlier note to reply to.");
});

it("Check message status clears only what was sent: text typed since and the next reply stay theirs", async () => {
  await hookSends("lose", true);
  await startReply();
  await field().fill("hello 世界");
  await field().press("Enter");
  await browserExpect(checkButton()).toBeVisible();
  await browserExpect.poll(lastSentState).toBe("completed");
  await field().press("End");
  await page.keyboard.type(" 下一句");
  await checkButton().click();
  await browserExpect(field()).toHaveValue("下一句");
  await browserExpect(page.getByTestId("reply-strip")).toBeHidden();
  await browserExpect(checkButton()).toHaveCount(0);
});

it("Keep draft lets the next send go", async () => {
  await hookSends("lose", true);
  await field().fill("try again");
  await field().press("Enter");
  await page.getByRole("button", { name: "Keep draft" }).click();
  await browserExpect(field()).toHaveValue("try again");
  await field().press("Enter");
  await browserExpect.poll(() => mockSdk.promptsBySession.length).toBe(2);
});

it("after a reload, a confirmed send still leaves the handed-over draft (its text is kept with its id)", async () => {
  await hookSends("lose", true);
  await field().fill("keep me out");
  await field().press("Enter");
  await browserExpect(checkButton()).toBeVisible();
  // Settled: the daemon has dropped the request's text.
  await browserExpect.poll(lastSentState).toBe("completed");
  // The page reloads itself with the draft handed over (safe-reload.ts), and its stream now sees the request.
  await page.evaluate((key) => { sessionStorage.removeItem(key); sessionStorage.setItem("tomo-draft-handoff", "keep me out"); }, HOOK);
  await page.reload();
  await connected();
  await browserExpect(checkButton()).toHaveCount(0);
  await browserExpect(field()).toHaveValue("");
});

it("text typed while a send is out stays; what was sent leaves", async () => {
  await hookSends("hold", true);
  await field().fill("first 第一");
  await field().press("Enter");
  await browserExpect.poll(() => mockSdk.promptsBySession.length).toBe(1);
  // The next message, through an input method, before the send's answer comes.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.imeSetComposition", { text: "di er", selectionStart: 5, selectionEnd: 5 });
  await cdp.send("Input.insertText", { text: " 第二" });
  await browserExpect(field()).toHaveValue("first 第一 第二");
  await releaseSend();
  await browserExpect(field()).toHaveValue("第二");
});

it("an answer that comes mid-composition waits for the input method to finish before the sent text leaves", async () => {
  // Only the POST's answer says it arrived, and it comes while the next words are being composed.
  await hookSends("hold", true);
  await field().fill("first 第一");
  await field().press("Enter");
  await browserExpect.poll(() => mockSdk.promptsBySession.length).toBe(1);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.imeSetComposition", { text: "di", selectionStart: 2, selectionEnd: 2 });
  await releaseSend();
  await page.waitForTimeout(300); // wait-ok: a window in which the late answer must not touch the field
  // Still composing: the field is left alone.
  await browserExpect(field()).toHaveValue("first 第一di");
  await cdp.send("Input.imeSetComposition", { text: "dier", selectionStart: 4, selectionEnd: 4 });
  await cdp.send("Input.insertText", { text: " 第二" });
  await browserExpect(field()).toHaveValue("第二");
  await browserExpect(sentTexts()).toHaveText(["first 第一"]);
});

it("a POST that never answers does not hold the composer once the stream shows the message arrived", async () => {
  await hookSends("hold");
  await field().fill("stuck?");
  await field().press("Enter");
  await browserExpect(page.getByText("Got it.", { exact: true })).toBeVisible();
  await browserExpect(field()).toHaveValue("");
  await browserExpect(sentTexts()).toHaveText(["stuck?"]);
  await field().fill("stuck? no");
  await browserExpect(page.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
  // The late answer changes nothing: what was sent already left once.
  await releaseSend();
  await page.waitForTimeout(300); // wait-ok: a window in which the late answer must not touch the field
  await browserExpect(field()).toHaveValue("stuck? no");
});

it("two submits in one task send once", async () => {
  await field().fill("only once");
  await page.locator("form.composer").evaluate((form: HTMLFormElement) => { form.requestSubmit(); form.requestSubmit(); });
  await browserExpect(page.getByText("Got it.", { exact: true })).toBeVisible();
  await page.waitForTimeout(500); // wait-ok: a window in which no second send may go
  expect(mockSdk.promptsBySession).toHaveLength(1);
  await browserExpect(sentTexts()).toHaveText(["only once"]);
});

it("an empty draft whose field already holds a late commit still sends it", async () => {
  await field().focus();
  await field().evaluate((el: HTMLTextAreaElement) => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, "晚到的字"); });
  await field().press("Enter");
  await browserExpect(sentTexts()).toHaveText(["晚到的字"]);
  await browserExpect(field()).toHaveValue("");
});
