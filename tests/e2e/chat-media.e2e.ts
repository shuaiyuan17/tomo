import { expect, it, vi } from "vitest";
import { expect as browserExpect, type Locator } from "@playwright/test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { SessionStore, drainQueue, makeMsg, mockConfig, mockSdk } from "../helpers/agent-harness.js";
import { agent, channel, page, provider, useChatPage } from "./chat-harness.js";
import { webSessionId } from "../../src/web/owner.js";
import { uploadsDir } from "../../src/web/uploads.js";
import { solidPng } from "../helpers/png.js";

/** Pictures and files in the chat: thumbnails, the viewer, files the agent or the owner sent, the upload tray, Resend, PDFs. Shared setup: chat-harness.ts. */
useChatPage();

it("renders channel images as thumbnails (never the path), keeps line breaks, and shows reply quotes", async () => {
  const { mkdirSync: mkdir, writeFileSync: write } = await import("node:fs");
  const dir = resolve(mockConfig.workspaceDir, "memory", "incoming-images", "2026-11-14");
  mkdir(dir, { recursive: true });
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  const file = resolve(dir, "123533_telegram_test-owner_abcd1234.png");
  write(file, png);
  const store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
  const t = Date.now();
  store.append("dm:owner", { role: "assistant", channel: "telegram", timestamp: t, content: "Picked up the stale #383 and split it into 3 PRs, the first is merged" });
  store.append("dm:owner", { role: "user", channel: "telegram", timestamp: t + 1, content: `[Sent an image, saved to: ${file}] like this\n• one\n• two` });
  store.append("dm:owner", { role: "user", channel: "imessage", timestamp: t + 2, content: '[replying to: "Picked up the stale #383 and split it into 3 PRs,…"] nice!!' });
  await page.reload();
  const image = page.getByRole("img", { name: "Image" });
  await image.evaluate((el) => el.scrollIntoView());
  // Served through the authenticated media endpoint and decoded (a 1×1 PNG).
  await browserExpect.poll(() => image.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth)).toBe(1);
  expect(await image.evaluate(async (el: HTMLImageElement) => (await fetch(el.src)).headers.get("cache-control"))).toBe("no-store");
  await browserExpect(page.locator("main")).not.toContainText("incoming-images");
  await browserExpect(page.locator(".message.user .markdown").first()).toContainText("• one");
  expect(await page.locator(".message.user .markdown br").count()).toBeGreaterThanOrEqual(2);
  const quote = page.getByRole("button", { name: /Replying to/ });
  await browserExpect(quote).toContainText("Picked up the stale #383");
  await browserExpect(page.getByText("nice!!", { exact: true })).toBeVisible();
  await browserExpect(page.locator("main")).not.toContainText("[replying to");
  await quote.click();
  await browserExpect(page.locator("article.message.assistant").filter({ hasText: "the first is merged" })).toHaveClass(/flash-message/);
  await image.click();
  await browserExpect(page.getByRole("dialog", { name: "Image" })).toBeVisible();
  // The overlay covers the window: no row or scroller contains it (paint/layout containment would).
  expect(await page.getByRole("dialog", { name: "Image" }).evaluate((el) => { const r = el.getBoundingClientRect(); return [r.width === innerWidth, r.height === innerHeight]; })).toEqual([true, true]);
  // No ancestor carries a transform either (the shell only does while the iOS keyboard is up, keyboard-viewport.ts).
  expect(await page.getByRole("dialog", { name: "Image" }).evaluate((el) => {
    for (let a = el.parentElement; a; a = a.parentElement) if (getComputedStyle(a).transform !== "none") return a.tagName;
    return null;
  })).toBeNull();
  // Nor is it clipped by an ancestor's mask or clip-path (a mask on the scroller hides its backdrop and Close button).
  expect(await page.getByRole("dialog", { name: "Image" }).evaluate((el) => {
    const clipped: string[] = [];
    for (let a = el.parentElement; a; a = a.parentElement) {
      const cs = getComputedStyle(a) as CSSStyleDeclaration & { webkitMaskImage?: string };
      if ((cs.maskImage && cs.maskImage !== "none") || (cs.webkitMaskImage && cs.webkitMaskImage !== "none") || cs.clipPath !== "none") clipped.push(a.tagName);
    }
    return clipped;
  })).toEqual([]);
  await browserExpect(page.getByRole("button", { name: "Close image" })).toBeInViewport();
  await page.keyboard.press("Escape");
  await browserExpect(page.getByRole("dialog", { name: "Image" })).toHaveCount(0);
});

it("viewing a message's pictures full size leaves its bubble as it was: the same height open, paged and closed, desktop and phone, light and dark; no ring after a click", async () => {
  const dir = resolve(mockConfig.workspaceDir, "memory", "incoming-images", "2026-12-09");
  mkdirSync(dir, { recursive: true });
  const one = resolve(dir, "205416_web_owner_aaaa1111.png");
  const two = resolve(dir, "205417_web_owner_bbbb2222.png");
  writeFileSync(one, solidPng(800, 500));
  writeFileSync(two, solidPng(400, 900));
  const store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
  const t = Date.now();
  store.append("dm:owner", { role: "user", channel: "web", timestamp: t, content: `[Sent an image, saved to: ${one}] one line of text` });
  store.append("dm:owner", { role: "user", channel: "web", timestamp: t + 1, content: `[Sent 2 images, saved to: ${one}, ${two}] two pictures` });
  const viewer = page.getByRole("dialog", { name: "Image" });
  for (const [width, height, scheme] of [[1440, 900, "dark"], [390, 844, "light"]] as const) {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme: scheme });
    await page.reload();
    for (const [at, paged] of [[0, false], [1, true]] as const) {
      const message = page.locator("article.message.user").nth(at);
      await message.scrollIntoViewIfNeeded();
      const thumbnail = message.getByRole("button", { name: "Open image" }).first();
      await browserExpect.poll(() => message.getByRole("img", { name: "Image" }).evaluateAll((imgs: HTMLImageElement[]) => imgs.every((img) => img.complete && img.naturalWidth > 0))).toBe(true);
      await browserExpect(thumbnail).toHaveAttribute("data-loaded", "true");
      // Compared to a tenth of a px: the box is a difference of scroll-dependent floats.
      const tall = () => message.evaluate((el) => el.getBoundingClientRect().height);
      const before = await tall();
      await thumbnail.click();
      await browserExpect(viewer).toBeVisible();
      expect(await tall()).toBeCloseTo(before, 1);
      // Not inside the message: as the last child of its `.markdown` it gave the text back a bottom margin.
      await browserExpect(message.locator("[data-lightbox]")).toHaveCount(0);
      if (paged) {
        await page.getByRole("button", { name: "Next image" }).click();
        await browserExpect(viewer.getByRole("img", { name: "Image 2 of 2" })).toBeVisible();
        expect(await tall()).toBeCloseTo(before, 1);
      }
      await page.getByRole("button", { name: "Close image" }).click();
      await browserExpect(viewer).toHaveCount(0);
      expect(await tall()).toBeCloseTo(before, 1);
      // Focus is back on the picture, without a ring: it came back after a click.
      await browserExpect(thumbnail).toBeFocused();
      expect(await thumbnail.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe("none");
    }
  }
  // A ring on keyboard focus, and it takes no room. Safari can match :focus-visible on focus a script
  // gives back after a click (Chromium does not), so a press is dispatched without moving focus, as
  // such a click leaves it: the ring goes, until the keyboard is used again.
  const message = page.locator("article.message.user").first();
  const thumbnail = message.getByRole("button", { name: "Open image" });
  const before = await message.evaluate((el) => el.getBoundingClientRect().height);
  await thumbnail.focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  await browserExpect(thumbnail).toBeFocused();
  const outline = () => thumbnail.evaluate((el) => getComputedStyle(el).outlineStyle);
  expect(await outline()).toBe("solid");
  expect(await message.evaluate((el) => el.getBoundingClientRect().height)).toBeCloseTo(before, 1);
  await page.evaluate(() => document.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
  expect(await thumbnail.evaluate((el) => el.matches(":focus-visible"))).toBe(true);
  expect(await outline()).toBe("none");
  await page.keyboard.press("Shift");
  expect(await outline()).toBe("none");
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  expect(await outline()).toBe("solid");
});

it("a picture the agent sends (MEDIA:<path>) shows as a thumbnail by id, never as its path; an unfiled one is a placeholder", async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(resolve(tmpdir(), "tomo-e2e-out-"));
  const file = resolve(dir, "gap.png");
  writeFileSync(file, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
  new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath }).append("dm:owner",
    { role: "assistant", channel: "imessage", timestamp: Date.now() - 1_000, content: "From before:\nMEDIA:/tmp/long-gone.jpg" });
  mockSdk.responseFn = () => `Here is the gap.\nMEDIA:${file}`;
  await page.reload();
  await browserExpect(page.getByText("Attachment (no longer available)")).toBeVisible();
  await page.getByRole("textbox", { name: "Message Tomo" }).fill("Show me the gap");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const image = page.locator("article.message.assistant").filter({ hasText: "Here is the gap." }).getByRole("img", { name: "Image" });
  await browserExpect.poll(() => image.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth).catch(() => 0)).toBe(1);
  expect(await image.evaluate((el: HTMLImageElement) => new URL(el.src).pathname)).toMatch(/\/outgoing\/[a-f0-9]{32}$/);
  // Recorded and reloaded: the same picture, from the store (the source can go).
  const { rmSync } = await import("node:fs");
  rmSync(dir, { recursive: true, force: true });
  await page.reload();
  const recorded = page.locator("article.message.assistant").filter({ hasText: "Here is the gap." }).getByRole("img", { name: "Image" });
  await browserExpect.poll(() => recorded.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth).catch(() => 0)).toBe(1);
  await browserExpect(page.locator("main")).not.toContainText("MEDIA:");
  expect(await page.content()).not.toContain("gap.png");
  expect(await page.content()).not.toContain("long-gone");
});

it("a picture whose unquoted name has spaces is shown, live and from the record; an old record that is plainly one path leaves no half of its name", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "tomo-e2e-out-"));
  const file = resolve(dir, "1 带空格的 名字.png");
  writeFileSync(file, solidPng(640, 400));
  new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath }).append("dm:owner",
    { role: "assistant", channel: "web", timestamp: Date.now() - 1_000, content: "From before:\nMEDIA:/tmp/2 旧的名字.png" });
  mockSdk.responseFn = () => `Here is the look.\nMEDIA:${file}`;
  await page.reload();
  await browserExpect(page.getByText("Attachment (no longer available)")).toHaveCount(1);
  await page.getByRole("textbox", { name: "Message Tomo" }).fill("Show me the look");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const image = page.locator("article.message.assistant").filter({ hasText: "Here is the look." }).getByRole("img", { name: "Image" });
  const width = () => image.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth).catch(() => 0);
  await browserExpect.poll(width).toBe(640);
  rmSync(dir, { recursive: true, force: true });
  await page.reload();
  await browserExpect.poll(width).toBe(640);
  await browserExpect(page.getByText("Attachment (no longer available)")).toHaveCount(1);
  await browserExpect(page.locator("main")).not.toContainText("名字");
});

it("a non-image file the agent sends (MEDIA:<path>.md) is a card with name and size: Download hands over its bytes, Preview renders its Markdown; kept on reload", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(resolve(tmpdir(), "tomo-e2e-file-"));
  const file = resolve(dir, "pr636-review.md");
  const text = "# Review\n\n- P2: timestamps <b>unchecked</b>\n";
  writeFileSync(file, text);
  mockSdk.responseFn = () => `The review:\nMEDIA:${file}`;
  await page.getByRole("textbox", { name: "Message Tomo" }).fill("send me the review");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const reply = page.locator("article.message.assistant").filter({ hasText: "The review:" });
  const card = reply.getByRole("group", { name: `File pr636-review.md, ${Buffer.byteLength(text)} B` });
  await browserExpect(card).toBeVisible();
  const [download] = await Promise.all([page.waitForEvent("download"), card.getByRole("button", { name: "Download pr636-review.md" }).click()]);
  expect(download.suggestedFilename()).toBe("pr636-review.md");
  expect(readFileSync((await download.path())!, "utf8")).toBe(text);
  await card.getByRole("button", { name: "Preview pr636-review.md" }).click();
  const preview = page.getByRole("dialog", { name: "Preview pr636-review.md" });
  // Markdown rendered as a chat message is: no raw HTML.
  await browserExpect(preview.locator("h1")).toHaveText("Review");
  await browserExpect(preview.locator("li")).toContainText("P2: timestamps");
  await browserExpect(preview.locator("b")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await browserExpect(preview).toHaveCount(0);
  // Recorded and reloaded: the same card, from the store (the source can go); never the path.
  rmSync(dir, { recursive: true, force: true });
  await page.reload();
  await browserExpect(page.locator("article.message.assistant").filter({ hasText: "The review:" }).getByRole("group", { name: /^File pr636-review\.md/ })).toBeVisible();
  await browserExpect(page.locator("main")).not.toContainText("MEDIA:");
  expect(await page.content()).not.toContain(dir);
});

it("a file the owner sent from Telegram opens in place: Markdown rendered, a log as plain text; another path is refused", async () => {
  const { buildFilePath, formatFileMarker } = await import("../../src/channels/fileStore.js");
  const save = (filename: string, text: string) => {
    const path = buildFilePath(mockConfig.workspaceDir, "text/plain", { sessionKey: "telegram_test-owner", filename }).fullPath;
    mkdirSync(resolve(path, ".."), { recursive: true });
    writeFileSync(path, text);
    return { filename, mimeType: "text/plain", byteSize: Buffer.byteLength(text), status: "saved" as const, savedPath: path };
  };
  const md = save("trip-plan.md", "# Trip\n\n| Day | Where |\n|---|---|\n| 1 | Kyoto |\n");
  const log = save("build.log", "line 1 <i>x</i>\nline 2\n");
  new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath }).append("dm:owner",
    { role: "user", channel: "telegram", timestamp: Date.now() - 1_000, content: `${formatFileMarker([md, log])} two files` });
  await page.reload();
  const message = page.locator("article.message").filter({ hasText: "two files" });
  await message.getByRole("button", { name: "Preview trip-plan.md" }).click();
  const preview = page.getByRole("dialog", { name: "Preview trip-plan.md" });
  await browserExpect(preview.locator("h1")).toHaveText("Trip");
  await browserExpect(preview.locator("td").last()).toHaveText("Kyoto");
  await page.keyboard.press("Escape");
  await browserExpect(preview).toHaveCount(0);
  await message.getByRole("button", { name: "Preview build.log" }).click();
  const text = page.getByRole("dialog", { name: "Preview build.log" });
  await browserExpect(text.locator("pre")).toHaveText("line 1 <i>x</i>\nline 2");
  await browserExpect(text.locator("i")).toHaveCount(0);
  await page.keyboard.press("Escape");
  // The route serves only what a history page named, and never to a page without the API header.
  const answer = await page.evaluate(async ({ owner, path }) => {
    const url = (p: string) => `/api/v1/sessions/${owner}/file?path=${encodeURIComponent(p)}`;
    return [(await fetch(url(path), { headers: { "x-tomo-request": "1" } })).status, (await fetch(url("/etc/hosts"), { headers: { "x-tomo-request": "1" } })).status, (await fetch(url(path))).status];
  }, { owner: webSessionId("dm:owner"), path: md.savedPath });
  expect(answer).toEqual([200, 404, 403]);
  await browserExpect(page.locator("main")).not.toContainText("incoming-files");
});

it("a picture the owner's conversation sent on another channel (a Telegram reply) shows on the web too, not as \"no longer available\"", async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(resolve(tmpdir(), "tomo-e2e-mirror-"));
  const file = resolve(dir, "after.png");
  writeFileSync(file, solidPng(4, 4));
  mockSdk.responseFn = () => `Before and after:\nMEDIA:${file}`;
  await provider.simulateMessage(makeMsg({ chatId: "test-owner", senderName: "Owner", text: "Show me the UI change" }));
  await drainQueue(agent);
  expect(provider.delivered.some((message) => message.photo === file)).toBe(true);
  await page.reload();
  const image = page.locator("article.message.assistant").filter({ hasText: "Before and after:" }).getByRole("img", { name: "Image" });
  await browserExpect.poll(() => image.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth).catch(() => 0)).toBe(4);
  await browserExpect(page.getByText("Attachment (no longer available)")).toHaveCount(0);
  expect(await page.content()).not.toContain(dir);
});

it("the tray survives a reload: finished uploads come back (thumbnail and all) and ride the next message to the model", async () => {
  mockSdk.responseFn = () => "Got both screenshots.";
  await page.locator("input[type=file]").setInputFiles([
    { name: "normal.png", mimeType: "image/png", buffer: solidPng(3, 3) },
    { name: "typing.png", mimeType: "image/png", buffer: solidPng(3, 3) }]);
  const tray = page.getByRole("list", { name: "Attachments" });
  await browserExpect(tray.getByRole("listitem", { name: /attached$/ })).toHaveCount(2);
  // iPad Safari reloads a backgrounded tab: the tray must come back with the uploads still staged.
  await page.reload();
  await browserExpect(page.getByText("Connected", { exact: true })).toBeVisible();
  await browserExpect(tray.getByRole("listitem", { name: "normal.png, attached" })).toBeVisible();
  await browserExpect(tray.getByRole("listitem", { name: "typing.png, attached" })).toBeVisible();
  await browserExpect.poll(() => tray.locator("img").first().evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth).catch(() => 0)).toBe(3);
  await page.getByRole("textbox", { name: "Message Tomo" }).fill("截图有收到吗？");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await browserExpect(page.locator(".message.assistant .markdown").last()).toHaveText("Got both screenshots.");
  const blocks = mockSdk.userContents.at(-1) as Array<{ type: string }>;
  expect(blocks.filter((block) => block.type === "image")).toHaveLength(2);
  expect(readdirSync(uploadsDir(mockConfig.tomoHome))).toEqual([]);
  // Sent: nothing comes back on the next reload.
  await page.reload();
  await browserExpect(page.getByText("Connected", { exact: true })).toBeVisible();
  await browserExpect(tray).toHaveCount(0);
});

it("after a reload, Send waits for the tray to come back; a read that errs (or a send still filing it) shows as failed with Retry, never silently dropped", async () => {
  await page.locator("input[type=file]").setInputFiles([{ name: "slow.png", mimeType: "image/png", buffer: solidPng(2, 2) }]);
  const tray = page.getByRole("list", { name: "Attachments" });
  await browserExpect(tray.getByRole("listitem", { name: "slow.png, attached" })).toBeVisible();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let mode: "fail" | "hold" = "fail";
  await page.route(/\/api\/v1\/uploads\/[a-f0-9]{32}$/, async (route) => {
    if (mode === "fail") { await route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "upload_claimed" }) }); return; }
    await held; await route.continue();
  });
  const send = page.getByRole("button", { name: "Send", exact: true });
  // The read errs: the item stays, failed, and Send stays off with text typed.
  await page.reload();
  await browserExpect(page.getByText("Connected", { exact: true })).toBeVisible();
  await browserExpect(tray.getByRole("listitem", { name: "slow.png, upload failed" })).toBeVisible();
  await page.getByRole("textbox", { name: "Message Tomo" }).fill("with the picture");
  await browserExpect(send).toBeDisabled();
  // Kept across another reload too; this time the read is slow: shown as uploading, and Send waits for it.
  mode = "hold";
  await page.reload();
  await browserExpect(page.getByText("Connected", { exact: true })).toBeVisible();
  await browserExpect(tray.getByRole("listitem", { name: /^slow\.png, uploading/ })).toBeVisible();
  await page.getByRole("textbox", { name: "Message Tomo" }).fill("with the picture");
  const bodies: Array<{ images?: string[] }> = [];
  page.on("request", (request) => { if (request.method() === "POST" && request.url().endsWith("/api/v1/messages")) bodies.push(JSON.parse(request.postData() ?? "{}")); });
  await send.click();
  await browserExpect(page.getByText("Sends once the attachments are uploaded", { exact: true })).toBeVisible();
  expect(bodies).toHaveLength(0);
  release();
  await browserExpect.poll(() => bodies.length).toBe(1);
  expect(bodies[0]!.images).toHaveLength(1);
});

it("a kept upload the server no longer has (sent elsewhere, expired) is dropped on reload, not offered", async () => {
  await page.locator("input[type=file]").setInputFiles([{ name: "gone.png", mimeType: "image/png", buffer: solidPng(2, 2) }]);
  const tray = page.getByRole("list", { name: "Attachments" });
  await browserExpect(tray.getByRole("listitem", { name: "gone.png, attached" })).toBeVisible();
  // Gone for good (as when it expires or another send took it): the server records it, and the page drops it.
  const { discardUpload } = await import("../../src/web/uploads.js");
  for (const name of readdirSync(uploadsDir(mockConfig.tomoHome))) discardUpload(uploadsDir(mockConfig.tomoHome), name.split(".")[0]);
  await page.reload();
  await browserExpect(page.getByText("Connected", { exact: true })).toBeVisible();
  await page.waitForTimeout(300); // wait-ok: a window in which the discarded attachments must not come back
  await browserExpect(tray).toHaveCount(0);
});

it("attaches images by button, drop and paste; shows the tray with ×; sends an image alone; it reaches the model and incoming-images", async () => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  mockSdk.responseFn = () => "Got the picture.";
  await page.locator("input[type=file]").setInputFiles([{ name: "one.png", mimeType: "image/png", buffer: png }]);
  const tray = page.getByRole("list", { name: "Attachments" });
  await browserExpect(tray.getByRole("listitem", { name: "one.png, attached" })).toBeVisible();
  // Drag files over the chat: "Drop to attach"; dropping adds them.
  const drop = async (type: "dragenter" | "drop") => page.locator("#conversation").evaluate((el, [kind, b64]) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const data = new DataTransfer();
    data.items.add(new File([bytes], "two.png", { type: "image/png" }));
    el.dispatchEvent(new DragEvent(kind, { dataTransfer: data, bubbles: true, cancelable: true }));
  }, [type, png.toString("base64")] as const);
  await drop("dragenter");
  await browserExpect(page.getByText("Drop to attach")).toBeVisible();
  await drop("drop");
  await browserExpect(page.getByText("Drop to attach")).toHaveCount(0);
  await browserExpect(tray.getByRole("listitem", { name: "two.png, attached" })).toBeVisible();
  // Paste an image into the composer.
  await page.getByRole("textbox", { name: "Message Tomo" }).evaluate((el, b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const data = new DataTransfer();
    data.items.add(new File([bytes], "three.png", { type: "image/png" }));
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, png.toString("base64"));
  await browserExpect(tray.getByRole("listitem")).toHaveCount(3);
  await tray.getByRole("button", { name: "Remove three.png" }).click();
  await browserExpect(tray.getByRole("listitem")).toHaveCount(2);
  // A fake image (an SVG named .png) is never shown as one: the server decides by its bytes, so it becomes a plain file chip.
  await page.locator("input[type=file]").setInputFiles([{ name: "evil.png", mimeType: "image/png", buffer: Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>") }]);
  const evil = tray.getByRole("listitem", { name: "evil.png, attached" });
  await browserExpect(evil).toHaveAttribute("data-kind", "file");
  await browserExpect(evil.locator("img")).toHaveCount(0);
  await tray.getByRole("button", { name: "Remove evil.png" }).click();
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await browserExpect(page.locator(".message.assistant .markdown").last()).toHaveText("Got the picture.");
  await browserExpect(tray).toHaveCount(0);
  const blocks = mockSdk.userContents.at(-1) as Array<{ type: string }>;
  expect(blocks.filter((block) => block.type === "image")).toHaveLength(2);
  const { readdirSync } = await import("node:fs");
  const filed = readdirSync(resolve(mockConfig.workspaceDir, "memory", "incoming-images"), { recursive: true }).map(String).filter((name) => name.endsWith(".png"));
  expect(filed.filter((name) => /_web_owner_/.test(name))).toHaveLength(2);
  expect(readdirSync(uploadsDir(mockConfig.tomoHome))).toEqual([]);
  // Recorded: the bubble shows thumbnails, not the path.
  await page.reload();
  await browserExpect(page.locator(".message.user").last().getByRole("img", { name: "Image" })).toHaveCount(2);
  await browserExpect(page.locator("main")).not.toContainText("incoming-images");
});

it("attaches any file with \"+\": a .md shows as a chip, is sent, and the bubble shows a file card — filed like iMessage's, card kept on reload", async () => {
  mockSdk.responseFn = () => "Read your notes.";
  const md = Buffer.from("# Notes\n\nhello\n");
  const plus = page.getByRole("button", { name: "Attach files" });
  await browserExpect(plus).toBeEnabled();
  // The picker takes any file (no accept filter).
  expect(await page.locator("input[type=file]").getAttribute("accept")).toBeNull();
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), plus.click()]);
  await chooser.setFiles([{ name: "notes.md", mimeType: "text/markdown", buffer: md }]);
  const tray = page.getByRole("list", { name: "Attachments" });
  const chip = tray.getByRole("listitem", { name: "notes.md, attached" });
  await browserExpect(chip).toHaveAttribute("data-kind", "file");
  await browserExpect(chip).toContainText("notes.md");
  await browserExpect(chip).toContainText(`${md.length} B`);
  await browserExpect(chip.getByRole("button", { name: "Remove notes.md" })).toBeVisible();
  await page.getByRole("textbox", { name: "Message Tomo" }).fill("see attached");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await browserExpect(page.locator(".message.assistant .markdown").last()).toHaveText("Read your notes.");
  await browserExpect(tray).toHaveCount(0);
  const card = page.locator(".message.user").last().getByRole("group", { name: `File notes.md, ${md.length} B` });
  await browserExpect(card).toBeVisible();
  // What the agent got: the shared inbound-file marker, the path under incoming-files, no bytes.
  const sent = JSON.stringify(mockSdk.userContents.at(-1));
  const { readdirSync, readFileSync: read } = await import("node:fs");
  const filed = readdirSync(resolve(mockConfig.workspaceDir, "memory", "incoming-files"), { recursive: true }).map(String).filter((name) => name.endsWith("_web_owner_notes.md"));
  expect(filed).toHaveLength(1);
  expect(filed[0]).toMatch(/^\d{4}-\d{2}-\d{2}\/\d{6}_web_owner_notes\.md$/);
  const path = resolve(mockConfig.workspaceDir, "memory", "incoming-files", filed[0]);
  expect(read(path).equals(md)).toBe(true);
  expect(sent).toContain(`[Sent a file: notes.md (text/markdown, ${md.length} B) saved to ${path}. Contents not attached to this message — open the path if you need them.] see attached`);
  expect(readdirSync(uploadsDir(mockConfig.tomoHome))).toEqual([]);
  // Recorded: after a reload the card comes back from the transcript; the path is never shown.
  await page.reload();
  await browserExpect(page.locator(".message.user").last().getByRole("group", { name: `File notes.md, ${md.length} B` })).toBeVisible();
  await browserExpect(page.locator("main")).not.toContainText("incoming-files");
});

it("an image pasted while a message is sending stays in the tray for the next one", async () => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  mockSdk.responseFn = () => "Seen.";
  const tray = page.getByRole("list", { name: "Attachments" });
  await page.locator("input[type=file]").setInputFiles([{ name: "first.png", mimeType: "image/png", buffer: png }]);
  await browserExpect(tray.getByRole("listitem", { name: "first.png, attached" })).toBeVisible();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let sentBody = "";
  await page.route("**/api/v1/messages", async (route) => {
    sentBody = route.request().postData() ?? "";
    await held;
    await route.continue();
  });
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await browserExpect.poll(() => sentBody).toContain("images");
  await page.getByRole("textbox", { name: "Message Tomo" }).evaluate((el, b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const data = new DataTransfer();
    data.items.add(new File([bytes], "later.png", { type: "image/png" }));
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, png.toString("base64"));
  await browserExpect(tray.getByRole("listitem", { name: "later.png, attached" })).toBeVisible();
  release();
  await browserExpect(page.locator(".message.assistant .markdown").last()).toHaveText("Seen.");
  await browserExpect(tray.getByRole("listitem")).toHaveCount(1);
  await browserExpect(tray.getByRole("listitem", { name: "later.png, attached" })).toBeVisible();
  expect(JSON.parse(sentBody).images).toHaveLength(1);
});

it("Resend on an interrupted message brings its images back into the tray", async () => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  let finish!: (value: string) => void;
  mockSdk.responseFn = () => new Promise<string>((resolve) => { finish = resolve; });
  let requestId = "";
  page.on("request", (request) => { if (request.method() === "POST" && request.url().endsWith("/api/v1/messages")) requestId = JSON.parse(request.postData() ?? "{}").requestId; });
  const tray = page.getByRole("list", { name: "Attachments" });
  await page.locator("input[type=file]").setInputFiles([{ name: "pic.png", mimeType: "image/png", buffer: png }]);
  await browserExpect(tray.getByRole("listitem", { name: "pic.png, attached" })).toBeVisible();
  await page.getByRole("textbox", { name: "Message Tomo" }).fill("with a picture");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await browserExpect(tray).toHaveCount(0);
  await browserExpect.poll(() => channel.request(requestId).state).toBe("running");
  // As a restart would leave it: interrupted, with its filed image in the receipt.
  expect(channel.request(requestId).images).toHaveLength(1);
  (channel as unknown as { state(id: string, state: string): void }).state(requestId, "interrupted");
  await page.getByRole("button", { name: "Resend…" }).click();
  await browserExpect(tray.getByRole("listitem")).toHaveCount(1);
  await browserExpect(tray.getByRole("listitem").first()).toHaveAccessibleName(/attached$/);
  await browserExpect(page.getByRole("textbox", { name: "Message Tomo" })).toHaveValue("with a picture");
  finish("done");
});

it("Resend of an image + file message: Send waits until its image is back, then both go and the original is dismissed", async () => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  const finishes: Array<(value: string) => void> = [];
  mockSdk.responseFn = () => new Promise<string>((resolve) => { finishes.push(resolve); });
  const bodies: Array<{ requestId: string; images?: string[]; refiled?: string[] }> = [];
  page.on("request", (request) => { if (request.method() === "POST" && request.url().endsWith("/api/v1/messages")) bodies.push(JSON.parse(request.postData() ?? "{}")); });
  const tray = page.getByRole("list", { name: "Attachments" });
  await page.locator("input[type=file]").setInputFiles([{ name: "pic.png", mimeType: "image/png", buffer: png }, { name: "notes.md", mimeType: "text/markdown", buffer: Buffer.from("# n\n") }]);
  await browserExpect(tray.getByRole("listitem", { name: /attached$/ })).toHaveCount(2);
  await page.getByRole("textbox", { name: "Message Tomo" }).fill("both of these");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await browserExpect.poll(() => bodies.length && channel.request(bodies[0].requestId).state).toBe("running");
  (channel as unknown as { state(id: string, state: string): void }).state(bodies[0].requestId, "interrupted");
  // Reading the image back is held: the file is in the tray already, but Send waits.
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/api/v1/sessions/*/media**", async (route) => { await held; await route.continue(); });
  await page.getByRole("button", { name: "Resend…" }).click();
  await browserExpect(tray.getByRole("listitem", { name: "notes.md, attached" })).toBeVisible();
  await browserExpect(page.getByText("Restoring attachments…")).toBeVisible();
  const send = page.getByRole("button", { name: "Send", exact: true });
  await send.click();
  await browserExpect(page.getByText("Sends once the attachments are uploaded", { exact: true })).toBeVisible();
  expect(bodies).toHaveLength(1);
  release();
  await browserExpect.poll(() => bodies.length).toBe(2);
  expect(bodies[1].images).toHaveLength(1);
  expect(bodies[1].refiled).toEqual([channel.request(bodies[0].requestId).files?.[0]?.path ?? expect.any(String)]);
  await browserExpect.poll(() => channel.request(bodies[0].requestId).files).toBeUndefined();
  for (const finish of finishes) finish("done");
});

it.each(["its image cannot be read back", "Not a resend is pressed"])("a resend sent while its image comes back is not sent without it: %s", async (what) => {
  const bodies: Array<{ requestId: string }> = [];
  page.on("request", (request) => { if (request.method() === "POST" && request.url().endsWith("/api/v1/messages")) bodies.push(JSON.parse(request.postData() ?? "{}")); });
  const finishes: Array<(value: string) => void> = [];
  mockSdk.responseFn = () => new Promise<string>((resolve) => { finishes.push(resolve); });
  const box = page.getByRole("textbox", { name: "Message Tomo" });
  await page.locator("input[type=file]").setInputFiles([{ name: "pic.png", mimeType: "image/png", buffer: solidPng(2, 2) }]);
  await browserExpect(page.getByRole("list", { name: "Attachments" }).getByRole("listitem", { name: /attached$/ })).toHaveCount(1);
  await box.fill("look at this");
  await box.press("Enter");
  await browserExpect.poll(() => bodies.length && channel.request(bodies[0].requestId).state).toBe("running");
  (channel as unknown as { state(id: string, state: string): void }).state(bodies[0].requestId, "interrupted");
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/api/v1/sessions/*/media**", async (route) => { await held; await route.fulfill({ status: 500 }); });
  await page.getByRole("button", { name: "Resend…" }).click();
  await browserExpect(page.getByText("Restoring attachments…")).toBeVisible();
  await box.press("Enter");
  await browserExpect(page.getByText("Sends once the attachments are uploaded", { exact: true })).toBeVisible();
  if (what.startsWith("Not")) await page.getByRole("button", { name: "Not a resend" }).click(); else release();
  await browserExpect(page.locator(".feedback")).toContainText("Not sent: the message changed while it waited.");
  release();
  await page.waitForTimeout(500); // wait-ok: a window in which no second send may go
  expect(bodies).toHaveLength(1);
  await browserExpect(box).toHaveValue("look at this");
  for (const finish of finishes) finish("done");
});

it("Resend A, then Resend B before A's image is back: A's late result never lands on B, and A's items leave the tray", async () => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  const finishes: Array<(value: string) => void> = [];
  mockSdk.responseFn = () => new Promise<string>((resolve) => { finishes.push(resolve); });
  const bodies: Array<{ requestId: string; images?: string[]; refiled?: string[] }> = [];
  page.on("request", (request) => { if (request.method() === "POST" && request.url().endsWith("/api/v1/messages")) bodies.push(JSON.parse(request.postData() ?? "{}")); });
  const tray = page.getByRole("list", { name: "Attachments" });
  const box = page.getByRole("textbox", { name: "Message Tomo" });
  const interrupt = (id: string) => (channel as unknown as { state(id: string, state: string): void }).state(id, "interrupted");
  // A: an image and a file.
  await page.locator("input[type=file]").setInputFiles([{ name: "a.png", mimeType: "image/png", buffer: png }, { name: "a.md", mimeType: "text/markdown", buffer: Buffer.from("a") }]);
  await browserExpect(tray.getByRole("listitem", { name: /attached$/ })).toHaveCount(2);
  await box.fill("message A");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await browserExpect.poll(() => bodies.length && channel.request(bodies[0].requestId).state).toBe("running");
  interrupt(bodies[0].requestId);
  const pathA = channel.request(bodies[0].requestId).images![0];
  // B: one image.
  await page.locator("input[type=file]").setInputFiles([{ name: "b.png", mimeType: "image/png", buffer: png }]);
  await browserExpect(tray.getByRole("listitem", { name: "b.png, attached" })).toBeVisible();
  await box.fill("message B");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await browserExpect.poll(() => bodies.length === 2 && channel.request(bodies[1].requestId).images?.length).toBe(1);
  interrupt(bodies[1].requestId);
  const pathB = channel.request(bodies[1].requestId).images![0];
  // Every image read is held, then released one by one.
  const held = new Map<string, () => void>();
  await page.route("**/api/v1/sessions/*/media**", async (route) => {
    const path = new URL(route.request().url()).searchParams.get("path")!;
    await new Promise<void>((resolve) => held.set(path, resolve));
    await route.continue();
  });
  const resendOf = (text: string) => page.locator("article.message.user").filter({ hasText: text }).getByRole("button", { name: "Resend…" });
  await resendOf("message A").click();
  await browserExpect(tray.getByRole("listitem", { name: "a.md, attached" })).toBeVisible();
  await browserExpect.poll(() => held.has(pathA)).toBe(true);
  await resendOf("message B").click();
  await browserExpect(box).toHaveValue("message B");
  // A's file left with A's draft.
  await browserExpect(tray.getByRole("listitem")).toHaveCount(0);
  await browserExpect.poll(() => held.has(pathB)).toBe(true);
  // A's image comes back late: B, already sent for, still waits for its own and gets nothing.
  await box.press("Enter");
  held.get(pathA)!();
  await page.waitForTimeout(500); // wait-ok: a window in which B must not send
  await browserExpect(page.getByText("Restoring attachments…")).toBeVisible();
  expect(bodies).toHaveLength(2);
  await browserExpect(tray.getByRole("listitem")).toHaveCount(0);
  held.get(pathB)!();
  await browserExpect.poll(() => bodies.length).toBe(3);
  expect(bodies[2].images).toHaveLength(1);
  expect(bodies[2].refiled).toBeUndefined();
  // B was resent and dismissed; A still awaits the owner.
  await browserExpect.poll(() => channel.request(bodies[1].requestId).text).toBeUndefined();
  expect(channel.request(bodies[0].requestId)).toMatchObject({ state: "interrupted", text: "message A" });
  for (const finish of finishes) finish("done");
});

it("a PDF in the chat opens in the page, in the browser's own viewer, with Download beside it: no new tab, nothing a closed tab could lose", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(resolve(tmpdir(), "tomo-e2e-pdf-"));
  const pdf = "%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n";
  writeFileSync(resolve(dir, "quarterly-report.pdf"), pdf);
  // This headless browser has no PDF viewer; every desktop browser has one by default.
  await page.addInitScript(() => { Object.defineProperty(Navigator.prototype, "pdfViewerEnabled", { get: () => true }); });
  await page.reload();
  mockSdk.responseFn = () => `The report:\nMEDIA:${resolve(dir, "quarterly-report.pdf")}`;
  await page.getByRole("textbox", { name: "Message Tomo" }).fill("send me the report");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const card = page.locator("article.message.assistant").filter({ hasText: "The report:" }).getByRole("group", { name: /^File quarterly-report\.pdf/ });
  await browserExpect(card).toBeVisible();
  rmSync(dir, { recursive: true, force: true });
  const popups: unknown[] = [];
  page.on("popup", (popup) => popups.push(popup));
  const served = page.waitForResponse((r) => /\/pdf\?sent=[a-f0-9]{32}$/.test(r.url()) && r.request().resourceType() === "document");
  await card.getByRole("button", { name: "Preview quarterly-report.pdf" }).click();
  const preview = page.locator("[data-file-preview]");
  const frame = preview.locator("iframe[data-preview-pdf]");
  await browserExpect(frame).toBeVisible();
  await browserExpect(frame).toHaveAttribute("src", new RegExp(`^/api/v1/sessions/${webSessionId("dm:owner")}/pdf\\?sent=[a-f0-9]{32}$`));
  await browserExpect(frame).not.toHaveAttribute("sandbox");
  // Served to the page's own frame as the Shelf's PDF route serves one; the app's CSP admits it unchanged.
  const response = await served;
  expect(response.status()).toBe(200);
  const headers = await response.allHeaders();
  expect(headers["content-type"]).toBe("application/pdf");
  expect(headers["content-disposition"]).toMatch(/^inline; /);
  expect(headers["content-security-policy"]).toMatch(/^sandbox; /);
  expect((await frame.boundingBox())!.height).toBeGreaterThan(600);
  expect(popups).toHaveLength(0);
  // Download is in the preview: the file, under its own name.
  // (The page's own save, a blob: of the bytes read with fetch; this headless browser, having no viewer, may download the frame's too.)
  const download = page.waitForEvent("download", (d) => d.url().startsWith("blob:"));
  await preview.getByRole("button", { name: "Download quarterly-report.pdf" }).click();
  const saved = await download;
  expect(saved.suggestedFilename()).toBe("quarterly-report.pdf");
  expect(readFileSync((await saved.path())!, "utf8")).toBe(pdf);
  await preview.getByRole("button", { name: "Close preview" }).click();
  await browserExpect(preview).toHaveCount(0);
  expect(popups).toHaveLength(0);
});

it("a video sent with send_message plays where it stands in the chat: its place kept while it loads, read in ranges, full screen; one the browser cannot show is a file card", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "tomo-e2e-video-"));
  const clip = resolve(dir, "flyby.webm"), broken = resolve(dir, "broken.mov");
  writeFileSync(clip, readFileSync(resolve(import.meta.dirname, "../fixtures/shelf-clip.webm")));
  writeFileSync(broken, "not a video");
  const ranges: Array<{ range?: string; status: number }> = [];
  page.on("response", (r) => { if (r.url().includes("/video?sent=")) ranges.push({ range: r.request().headers().range, status: r.status() }); });
  // Held until its place has been measured.
  let release = () => {};
  const held = new Promise<void>((done) => { release = done; });
  await page.route("**/video?sent=*", async (route) => { await held; await route.continue(); });

  const send = (text: string) => agent.toolPorts.send.sendToSession("owner", text);
  expect(await send(`MEDIA:${clip}`)).toMatchObject({ ok: true });
  expect(await send("The flyby, as recorded.")).toMatchObject({ ok: true });
  expect(provider.sent.map((m) => m.photo)).toContain(clip);
  rmSync(clip);
  await page.reload();
  const shown = page.getByRole("group", { name: /^File flyby\.webm/ });
  const video = shown.locator("video");
  await browserExpect(video).toBeVisible();
  await browserExpect(page.locator("main")).not.toContainText("MEDIA:");
  const after = page.locator("article.message.assistant").filter({ hasText: "The flyby, as recorded." });
  // To a tenth of a px, once the chat has come in.
  const place = async (piece: Locator) => { const box = (await piece.boundingBox())!; return [box.x, box.y, box.width, box.height].map((n) => Math.round(n * 10) / 10); };
  const places = async () => [await place(shown), await place(video), await place(after)];
  await browserExpect.poll(() => page.evaluate(() => document.getAnimations().filter((a) => a.playState === "running").length)).toBe(0);
  const before = await places();
  const [, , width = 0, height = 0] = before[1]!;
  expect(height).toBeGreaterThan(200);
  release();
  await browserExpect.poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState)).toBeGreaterThanOrEqual(1);
  expect(await places()).toEqual(before);

  // A click on the picture plays it, there.
  await video.evaluate((v: HTMLVideoElement) => { v.muted = true; });
  await video.click({ position: { x: width / 2, y: height / 2 } });
  await browserExpect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(0.3);
  expect(await places()).toEqual(before);
  await browserExpect(page.getByRole("dialog")).toHaveCount(0);
  expect(await video.evaluate((v: HTMLVideoElement) => new Promise<number>((done) => { v.pause(); v.addEventListener("seeked", () => done(v.currentTime), { once: true }); v.currentTime = 3; }))).toBe(3);
  expect(ranges.filter((r) => r.range).length).toBeGreaterThan(0);
  expect(ranges.filter((r) => r.range).every((r) => r.status === 206)).toBe(true);
  expect(await video.evaluate(async (v: HTMLVideoElement) => { await v.requestFullscreen(); const full = document.fullscreenElement === v; await document.exitFullscreen(); return full; })).toBe(true);
  const download = page.waitForEvent("download");
  await shown.getByRole("button", { name: "Download flyby.webm" }).click();
  expect((await download).suggestedFilename()).toBe("flyby.webm");

  // On a phone it takes no more than the column.
  await page.setViewportSize({ width: 320, height: 700 });
  await browserExpect.poll(() => page.getByLabel("Conversation history").evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);

  expect(await send(`MEDIA:${broken}`)).toMatchObject({ ok: true });
  await page.reload();
  const card = page.locator("[data-file-card]").filter({ hasText: "broken.mov" });
  await browserExpect(card.getByRole("button", { name: "Download broken.mov" }).first()).toBeVisible();
  await browserExpect(page.locator("video")).toHaveCount(1);
  rmSync(dir, { recursive: true, force: true });
});

it("a video in a reply still being written plays on once the turn is recorded", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "tomo-e2e-video-"));
  const clip = resolve(dir, "flyby.webm");
  writeFileSync(clip, readFileSync(resolve(import.meta.dirname, "../fixtures/shelf-clip.webm")));
  let finish = () => {};
  const watched = new Promise<void>((done) => { finish = done; });
  mockSdk.responseFn = async () => {
    mockSdk.queryControllers.at(-1)!.pushEvent({ type: "assistant", message: { content: [{ type: "text", text: `The flyby:\nMEDIA:${clip}` }] } });
    await watched;
    return "That was all of it.";
  };
  await page.getByRole("textbox", { name: "Message Tomo" }).fill("show me");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const video = page.locator("article.message.assistant video");
  await browserExpect.poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState).catch(() => 0)).toBeGreaterThanOrEqual(1);
  await video.evaluate(async (v: HTMLVideoElement & { live?: boolean }) => { v.live = true; v.muted = true; v.currentTime = 1; await v.play(); });
  finish();
  await browserExpect(page.getByText("That was all of it.")).toBeVisible();
  // Another element by now, as the recorded message is.
  await browserExpect.poll(() => video.evaluate((v: HTMLVideoElement & { live?: boolean }) => !v.live && !v.paused && v.muted && v.currentTime > 1)).toBe(true);
  rmSync(dir, { recursive: true, force: true });
});

it("a video playing in the chat stops when the Study, the Shelf or Home takes its place, and waits there on the way back", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "tomo-e2e-video-"));
  const clip = resolve(dir, "flyby.webm");
  writeFileSync(clip, readFileSync(resolve(import.meta.dirname, "../fixtures/shelf-clip.webm")));
  expect(await agent.toolPorts.send.sendToSession("owner", `MEDIA:${clip}`)).toMatchObject({ ok: true });
  rmSync(dir, { recursive: true, force: true });
  await page.reload();
  const video = page.locator("#conversation video");
  const state = () => video.evaluate((v: HTMLVideoElement & { mine?: boolean }) => ({ mine: v.mine, paused: v.paused, at: v.currentTime }));
  await browserExpect(video).toBeVisible();
  await video.evaluate((v: HTMLVideoElement & { mine?: boolean }) => { v.mine = true; v.muted = true; v.loop = true; });
  const places = page.locator("#sidebar nav");
  for (const name of ["The Study", "Shelf", "Home"]) {
    await video.evaluate((v: HTMLVideoElement) => v.play());
    await browserExpect.poll(async () => (await state()).at).toBeGreaterThan(0.2);
    await places.getByRole("button", { name, exact: true }).click();
    await browserExpect(video).toBeHidden();
    const left = await state();
    expect(left, name).toMatchObject({ mine: true, paused: true });
    await places.getByRole("button", { name: "Conversation", exact: true }).click();
    await browserExpect(video).toBeVisible();
    // As long as it takes to play on a little, had it started again.
    await page.waitForTimeout(300); // wait-ok: a window in which the video must not play again
    expect(await state(), name).toEqual(left);
  }
});
