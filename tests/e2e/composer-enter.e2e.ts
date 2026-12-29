import { afterAll, afterEach, beforeAll, beforeEach, it, vi } from "vitest";
import { chromium, expect as browserExpect, type Browser, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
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

/** Enter always answers: the message goes, or the composer says what it waits for and sends it by itself. */
installAgentTestHooks();
let agent: Agent;
let supervisor: WebSupervisor;
let browser: Browser;
let page: Page;
/** Ends the turn left running. */
let finish: (text: string) => void;
beforeAll(async () => { browser = await chromium.launch(); });
afterAll(async () => { await browser?.close(); });
beforeEach(async () => {
  watchBus.reset();
  mockConfig.identities = [{ name: "owner", channels: { telegram: "test-owner" }, replyPolicy: "last-active" }];
  agent = new Agent();
  const channel = new WebChannel(mockConfig.owner, undefined, { uploads: { dir: uploadsDir(mockConfig.tomoHome), workspaceDir: mockConfig.workspaceDir, fileDir: mockConfig.workspaceDir } });
  supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0, fileUploadsEnabled: true });
  channel.attach(supervisor); agent.addChannel(channel); agent.addChannel(new MockChannel("telegram"));
  await channel.start();
  page = await browser.newPage({ viewport: { width: 1000, height: 760 } });
  await page.goto(`http://127.0.0.1:${(await webPort(supervisor))}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}`);
  await browserExpect(page.getByText("Connected", { exact: true })).toBeAttached();
  // Everything here happens while a turn runs.
  mockSdk.steerEcho = true;
  mockSdk.responseFn = () => new Promise<string>((done) => { finish = done; });
  await field().fill("Plan the walk");
  await field().press("Enter");
  await browserExpect(page.locator("[data-slot=thinking-dots]")).toBeVisible();
  await browserExpect(field()).toHaveValue("");
});
afterEach(async () => {
  mockSdk.responseFn = () => []; finish("Done.");
  await Promise.all(browser?.contexts().map((context) => context.close()) ?? []); await agent.stop();
});

const field = () => page.getByRole("textbox", { name: "Message Tomo" });
const status = () => page.locator(".feedback");
const tray = () => page.getByRole("list", { name: "Attachments" });
const bubble = (text: string) => page.locator(".message.user").filter({ hasText: text });
const shot = async (name: string) => {
  if (!process.env.COMPOSER_ENTER_SHOTS) return;
  await animationsDone(page);
  await page.screenshot({ path: resolve(process.env.COMPOSER_ENTER_SHOTS, `${name}.png`) });
};

/** Requests of `method` to `path` are kept from the daemon until the returned function lets them go. */
async function hold(method: string, path: string) {
  let release!: (how: "go" | "fail") => void;
  const gate = new Promise<"go" | "fail">((done) => { release = done; });
  await page.route((url) => url.pathname === path, async (route) => {
    if (route.request().method() !== method) return route.fallback();
    if (await gate === "go") await route.continue(); else await route.fulfill({ status: 500, json: { error: "internal" } });
  });
  return release;
}
async function paste(name: string) {
  await field().focus();
  await field().evaluate((el, [name, bytes]) => {
    const data = new DataTransfer();
    data.items.add(new File([Uint8Array.from(atob(bytes!), (c) => c.charCodeAt(0))], name!, { type: "image/png" }));
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, [name, solidPng(300, 200, [0xc9, 0x8b, 0x5a]).toString("base64")]);
}

it("Enter while a pasted picture uploads says so, and sends once, by itself, when it is up", async () => {
  const release = await hold("POST", "/api/v1/uploads");
  await paste("map.png");
  await field().pressSequentially("走这条路吗");
  await shot("1-uploading");
  await field().press("Enter");
  await shot("2-held");
  await browserExpect(status()).toHaveText("Sends once the attachments are uploaded");
  await field().press("Enter");
  await browserExpect(field()).toHaveValue("走这条路吗");
  release("go");
  await browserExpect(bubble("走这条路吗")).toHaveCount(1);
  await browserExpect(field()).toHaveValue("");
  await browserExpect(tray()).toHaveCount(0);
  await page.waitForTimeout(500); // wait-ok: a window in which no second bubble may come
  await browserExpect(bubble("走这条路吗")).toHaveCount(1);
});

it("changing the message takes the held send back; Send is there to press, not Stop", async () => {
  const release = await hold("POST", "/api/v1/uploads");
  await paste("map.png");
  await field().fill("First idea");
  await browserExpect(page.getByRole("button", { name: "Stop Tomo" })).toHaveCount(0);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await browserExpect(status()).toHaveText("Sends once the attachments are uploaded");
  await field().press("End");
  await field().pressSequentially(", or");
  await browserExpect(status()).toContainText("Not sent: the message changed while it waited.");
  release("go");
  await browserExpect(tray().getByRole("listitem", { name: "map.png, attached" })).toBeVisible();
  await page.waitForTimeout(300); // wait-ok: a window in which nothing may be sent
  await browserExpect(field()).toHaveValue("First idea, or");
  await browserExpect(bubble("First idea")).toHaveCount(0);
  // Sent again as it is now.
  await field().press("Enter");
  await browserExpect(bubble("First idea, or")).toHaveCount(1);
  await browserExpect(status()).not.toContainText("Not sent");
});

it("a picture that does not upload keeps the message, and says it was not sent", async () => {
  const release = await hold("POST", "/api/v1/uploads");
  await paste("map.png");
  await field().fill("This way?");
  await field().press("Enter");
  release("fail");
  await browserExpect(status()).toContainText("Not sent: an attachment did not upload.");
  await browserExpect(field()).toHaveValue("This way?");
  // The failure was the attachment's: without it, the same Enter sends.
  await tray().getByRole("button", { name: "Remove map.png" }).click();
  await browserExpect(field()).toBeFocused();
  await field().press("Enter");
  await browserExpect(bubble("This way?")).toHaveCount(1);
});

it("a send the daemon is slow to take is shown while a turn runs, and the next message follows it", async () => {
  const release = await hold("POST", "/api/v1/messages");
  await field().fill("Turn left");
  await field().press("Enter");
  await shot("3-sending");
  await browserExpect(status()).toHaveText("Sending…");
  await field().press("Enter");
  await browserExpect(status()).toHaveText("Sending…");
  await field().press("End");
  await field().pressSequentially(" Then right");
  await field().press("Enter");
  await browserExpect(status()).toHaveText("Sends once the last message has gone");
  release("go");
  await browserExpect(bubble("Then right")).toHaveCount(1);
  await browserExpect(bubble("Turn left")).toHaveCount(1);
  await browserExpect(bubble("Then right")).not.toContainText("Turn left");
  await browserExpect(field()).toHaveValue("");
});

/** The daemon cannot be reached, until the returned function is called. */
async function disconnect() {
  await page.addInitScript(() => {
    const w = window as typeof window & { cutStream: () => void; down: boolean };
    const real = window.fetch.bind(window);
    window.fetch = async (request, init) => {
      const url = String(request instanceof Request ? request.url : request);
      if (w.down) throw new TypeError("Failed to fetch");
      if (!url.includes("/api/v1/events")) return real(request, init);
      const cut = new AbortController();
      w.cutStream = () => { w.down = true; cut.abort(); };
      return real(request, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, cut.signal]) : cut.signal });
    };
  });
  await page.reload();
  await browserExpect(page.getByText("Connected", { exact: true })).toBeAttached();
  await page.evaluate(() => (window as unknown as { cutStream: () => void }).cutStream());
  await browserExpect(page.getByText("Connected", { exact: true })).toHaveCount(0);
  return () => page.evaluate(() => { (window as unknown as { down: boolean }).down = false; });
}
const CHANGED = "Not sent: the message changed while it waited.";

it("a message written while the connection is down goes once it is back", async () => {
  const reconnect = await disconnect();
  await field().fill("Back by six");
  await field().press("Enter");
  await browserExpect(status()).toHaveText("Sends once reconnected");
  await reconnect();
  await browserExpect(bubble("Back by six")).toHaveCount(1, { timeout: 30_000 });
  await browserExpect(field()).toHaveValue("");
});

const picture = { name: "late.png", mimeType: "image/png", buffer: solidPng(30, 20, [0x5a, 0x8b, 0x6e]) };
it.each([
  ["chosen", () => page.locator("input[type=file]").setInputFiles([picture])],
  ["pasted", () => paste("late.png")],
  ["dropped", () => page.locator("#conversation").evaluate((el, bytes) => {
    const data = new DataTransfer();
    data.items.add(new File([Uint8Array.from(atob(bytes), (c) => c.charCodeAt(0))], "late.png", { type: "image/png" }));
    for (const kind of ["dragenter", "drop"]) el.dispatchEvent(new DragEvent(kind, { dataTransfer: data, bubbles: true, cancelable: true }));
  }, picture.buffer.toString("base64"))],
] as const)("a picture %s after Enter takes the held send back", async (_how, add) => {
  const release = await hold("POST", "/api/v1/uploads");
  await paste("map.png");
  await field().fill("Just the map");
  await field().press("Enter");
  await browserExpect(status()).toHaveText("Sends once the attachments are uploaded");
  await add();
  await browserExpect(status()).toContainText(CHANGED);
  release("go");
  await browserExpect(tray().getByRole("listitem", { name: /attached$/ })).toHaveCount(2);
  await page.waitForTimeout(500); // wait-ok: a window in which nothing may be sent
  await browserExpect(bubble("Just the map")).toHaveCount(0);
  await browserExpect(field()).toHaveValue("Just the map");
});

it("a picture removed after Enter takes the held send back", async () => {
  await paste("map.png");
  await browserExpect(tray().getByRole("listitem", { name: "map.png, attached" })).toBeVisible();
  const release = await hold("POST", "/api/v1/uploads");
  await paste("second.png");
  await field().fill("Both of these");
  await field().press("Enter");
  await browserExpect(status()).toHaveText("Sends once the attachments are uploaded");
  await tray().getByRole("button", { name: "Remove second.png" }).click();
  await browserExpect(status()).toContainText(CHANGED);
  release("go");
  await page.waitForTimeout(500); // wait-ok: a window in which nothing may be sent
  await browserExpect(bubble("Both of these")).toHaveCount(0);
});

it("Esc takes the held send back, and says so", async () => {
  const release = await hold("POST", "/api/v1/uploads");
  await paste("map.png");
  await field().fill("Wait");
  await field().press("Enter");
  await field().press("Escape");
  await browserExpect(status()).toHaveText("Not sent. Your message is still here.");
  release("go");
  await browserExpect(tray().getByRole("listitem", { name: "map.png, attached" })).toBeVisible();
  await page.waitForTimeout(500); // wait-ok: a window in which nothing may be sent
  await browserExpect(bubble("Wait")).toHaveCount(0);
  await browserExpect(field()).toHaveValue("Wait");
});

it("a send held for two minutes is given up: it does not go when it could, and the message stays", async () => {
  const release = await hold("POST", "/api/v1/uploads");
  await paste("map.png");
  await page.clock.install();
  await field().fill("Is it still open?");
  await field().press("Enter");
  await page.clock.fastForward(100_000);
  await browserExpect(status()).toHaveText("Sends once the attachments are uploaded");
  await page.clock.fastForward(21_000);
  await browserExpect(status()).toContainText("Not sent: it waited 2 minutes.");
  release("go");
  await browserExpect(tray().getByRole("listitem", { name: "map.png, attached" })).toBeVisible();
  await page.waitForTimeout(500); // wait-ok: a window in which nothing may be sent
  await browserExpect(bubble("Is it still open?")).toHaveCount(0);
  await browserExpect(field()).toHaveValue("Is it still open?");
});

it("the Send button queues the next message behind one on its way, as Enter does", async () => {
  const release = await hold("POST", "/api/v1/messages");
  await field().fill("Turn left");
  await field().press("Enter");
  await browserExpect(status()).toHaveText("Sending…");
  await field().press("End");
  await field().pressSequentially(" Then right");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await browserExpect(status()).toHaveText("Sends once the last message has gone");
  release("go");
  await browserExpect(bubble("Then right")).toHaveCount(1);
  await browserExpect(bubble("Then right")).not.toContainText("Turn left");
  await browserExpect(field()).toHaveValue("");
});

it("what was changed behind a message on its way is not sent, and says so once that one has gone", async () => {
  const release = await hold("POST", "/api/v1/messages");
  await field().fill("Turn left");
  await field().press("Enter");
  await field().press("End");
  await field().pressSequentially(" Then right");
  await field().press("Enter");
  await browserExpect(status()).toHaveText("Sends once the last message has gone");
  await field().pressSequentially(", no");
  await browserExpect(status()).toContainText(CHANGED);
  release("go");
  await browserExpect(bubble("Turn left")).toHaveCount(1);
  await browserExpect(field()).toHaveValue("Then right, no");
  await browserExpect(status()).toContainText(CHANGED);
  await browserExpect(bubble("Then right")).toHaveCount(0);
});
