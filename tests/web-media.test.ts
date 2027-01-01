import { text } from "node:stream/consumers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../src/sessions/store.js";
import { attachmentPaths, imagePaths, imageSessionKeys, isAttachmentFiledFor, MAX_ATTACHMENT_BYTES, MAX_MESSAGE_IMAGES, sniffImageType, WebData } from "../src/web/data.js";
import { buildFilePath, formatFileMarker } from "../src/channels/fileStore.js";
import { buildDocumentPath, formatDocumentMarker } from "../src/channels/documentStore.js";
import { buildImagePath } from "../src/channels/imageStore.js";
import { webSessionId } from "../src/web/owner.js";
import { MAX_UPLOAD_BYTES } from "../src/web/uploads.js";
import { ONE_PIXEL_PNG, solidPng } from "./helpers/png.js";
import { imageSize } from "../src/web/image-type.js";

let root: string, workspaceDir: string, images: string, data: WebData, store: SessionStore, ownerId: string;
const owner = { name: "owner", telegram: ["test-owner"], imessage: ["+15550001111"] };
const PNG = ONE_PIXEL_PNG;
/** A filename exactly as the image store names it for a channel's meta.sessionKey. */
const name = (sessionKey: string, guid = "abcd-1234-ef") =>
  buildImagePath("/unused", "image/png", { sessionKey, guid, timestamp: new Date(2026, 10, 14, 12, 35, 33) } as never).filename;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tomo-media-"));
  workspaceDir = join(root, "workspace");
  images = join(workspaceDir, "memory", "incoming-images", "2026-11-14");
  mkdirSync(images, { recursive: true });
  mkdirSync(join(workspaceDir, "memory", "private"), { recursive: true });
  const sessionsDir = join(root, "sessions"), sdkSessionsDir = join(root, "sdk");
  store = new SessionStore(sessionsDir, 20, sdkSessionsDir);
  data = new WebData({ sessionsDir, sdkSessionsDir, owner, workspaceDir });
  ownerId = webSessionId("dm:owner");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
const inbound = (paths: string[], extra: Partial<{ role: "user" | "assistant"; channel: string; text: string }> = {}) =>
  store.append("dm:owner", { role: extra.role ?? "user", channel: extra.channel ?? "telegram", timestamp: Date.now(),
    content: extra.text ?? `[Sent ${paths.length} images, saved to: ${paths.join(", ")}] look` });

describe("which images the web may serve", () => {
  it("only an inbound channel message's leading marker, capped", () => {
    expect(imagePaths("[Sent 2 images, saved to: /a/1.png, /a/2.jpg; 1 still downloading]")).toEqual(["/a/1.png", "/a/2.jpg"]);
    expect(imagePaths("[via satellite] [Sent a sticker, saved to: /s.png; resend with STICKER:<saved path>]")).toEqual(["/s.png"]);
    expect(imagePaths("look at this [Sent an image, saved to: /typed.png]")).toEqual([]);
    const many = Array.from({ length: 30 }, (_, i) => `/p/${i}.png`);
    expect(imagePaths(`[Sent 30 images, saved to: ${many.join(", ")}]`)).toHaveLength(MAX_MESSAGE_IMAGES);
  });
  it("a session's images are those filed under its own channel chats", () => {
    expect(imageSessionKeys("telegram:-100200", undefined, false)).toEqual(["telegram_-100200"]);
    expect(imageSessionKeys("dm:owner", owner, true)).toContain("imessage_any;-;+15550001111");
  });
  it("a session id must match whole: chat 123 never claims chat 1234's images", async () => {
    const { isImageFiledFor } = await import("../src/channels/imageStore.js");
    const of1234 = name("telegram_-1001234");
    expect(isImageFiledFor(of1234, ["telegram_-100123"])).toBe(false);
    expect(isImageFiledFor(of1234, ["telegram_-1001234"])).toBe(true);
    expect(isImageFiledFor(of1234.replace(".png", "-2.png"), ["telegram_-1001234"])).toBe(true);
  });
  it("matches the owner's iMessage handle through the shared normaliser", async () => {
    const { isImageFiledFor } = await import("../src/channels/imageStore.js");
    const keys = imageSessionKeys("dm:owner", { name: "owner", telegram: [], imessage: ["+15551234567"] }, true);
    expect(isImageFiledFor(name("imessage_iMessage;-;15551234567"), keys)).toBe(true);
    expect(isImageFiledFor(name("imessage_any;-;+15551234567"), keys)).toBe(true);
    expect(isImageFiledFor(name("imessage_any;-;+15551234568"), keys)).toBe(false);
  });
  it("sniffs real image signatures (never SVG)", () => {
    expect(sniffImageType(PNG)).toBe("image/png");
    expect(sniffImageType(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(sniffImageType(Buffer.from("GIF89a"))).toBe("image/gif");
    expect(sniffImageType(Buffer.from("RIFF\0\0\0\0WEBPVP8 "))).toBe("image/webp");
    expect(sniffImageType(Buffer.from("\0\0\0\x18ftypheic"))).toBe("image/heic");
    expect(sniffImageType(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"))).toBeUndefined();
  });
});

describe("mediaFile", () => {
  it("serves an inbound image of this session's chat, once a served page named it", async () => {
    const good = join(images, name("telegram_test-owner"));
    // Real-world shapes: an iMessage chat GUID with ; and +, a path-like guid, a collision suffix.
    const viaImessage = join(images, name("imessage_any;-;+15550001111", "/Library/Messages/Attachments/x"));
    const collided = viaImessage.replace(/\.png$/, "-1.png");
    writeFileSync(good, PNG); writeFileSync(viaImessage, PNG); writeFileSync(collided, PNG);
    inbound([good, viaImessage, collided]);
    await expect(data.mediaFile(ownerId, good)).rejects.toMatchObject({ status: 404 });
    await data.history(ownerId);
    expect(await data.mediaFile(ownerId, good)).toMatchObject({ type: "image/png" });
    expect(await data.mediaFile(ownerId, viaImessage)).toMatchObject({ type: "image/png" });
    expect(await data.mediaFile(ownerId, collided)).toMatchObject({ type: "image/png" });
    await expect(data.mediaFile(webSessionId("telegram:-1"), good)).rejects.toMatchObject({ status: 404 });
  });
  it("serves a summoned group line's picture in the owner's conversation, from the group the record names only", async () => {
    const fromGroup = join(images, name("telegram_-100270"));
    const fromOther = join(images, name("telegram_-100999"));
    writeFileSync(fromGroup, PNG); writeFileSync(fromOther, PNG);
    const summoned = (path: string, groupOrigin?: { title: string; chat: string }) => store.append("dm:owner", {
      role: "user", channel: "telegram", senderName: "Alice", timestamp: Date.now(),
      content: `[group "Crew"] Alice: [Sent an image, saved to: ${path}] look`, ...(groupOrigin ? { groupOrigin } : {}) });
    summoned(fromGroup, { title: "Crew", chat: "telegram:-100270" });
    // Named by a line of another group, or a line without the record (typed): not served.
    summoned(fromOther, { title: "Crew", chat: "telegram:-100270" });
    summoned(fromOther);
    const page = await data.history(ownerId);
    expect(page.messages[0]!.group?.text).toBe(`[Sent an image, saved to: ${fromGroup}] look`);
    // The group's key is for this route alone.
    expect(page.messages.some((m) => "groupChat" in m)).toBe(false);
    expect(await data.mediaFile(ownerId, fromGroup)).toMatchObject({ type: "image/png" });
    await expect(data.mediaFile(ownerId, fromOther)).rejects.toMatchObject({ status: 404 });
  });
  it("serves an image as large as the web upload cap", async () => {
    // The page accepts images up to MAX_UPLOAD_BYTES and files them unchanged, so one that size must still display.
    const big = join(images, name("telegram_test-owner", "big-0001"));
    writeFileSync(big, Buffer.concat([PNG, Buffer.alloc(MAX_UPLOAD_BYTES - PNG.length)]));
    inbound([big]);
    await data.history(ownerId);
    expect(await data.mediaFile(ownerId, big)).toMatchObject({ type: "image/png" });
  });
  it("reads the session catalog once per history page or media request, however many messages it holds", async () => {
    // A page of web messages, each naming an upload: the catalog is a registry read, not one to repeat per message.
    for (let i = 0; i < 100; i++) inbound([join(images, name("web_owner", `guid-${i}`))], { channel: "web" });
    const catalog = vi.spyOn(data, "catalog");
    const page = await data.history(ownerId);
    expect(page.messages).toHaveLength(100);
    expect(catalog).toHaveBeenCalledTimes(1);
    catalog.mockClear();
    // An upload no page named yet (an interrupted request's bubble shows it): the owner check and the visibility check.
    await data.mediaFile(ownerId, join(images, name("web_owner", "not-yet-named"))).catch(() => undefined);
    expect(catalog).toHaveBeenCalledTimes(1);
  });
  it("ignores look-alike markers: typed by the owner on the web, written by Tomo, or not leading", async () => {
    const good = join(images, name("telegram_test-owner"));
    writeFileSync(good, PNG);
    inbound([good], { channel: "web" });
    inbound([good], { role: "assistant" });
    inbound([good], { text: `see [Sent an image, saved to: ${good}]` });
    await data.history(ownerId);
    await expect(data.mediaFile(ownerId, good)).rejects.toMatchObject({ status: 404 });
  });
  it("refuses another chat's file, traversal, symlinks, hard links, private memory and wrong signatures", async () => {
    const other = join(images, name("telegram_-999"));
    // Another iMessage chat whose GUID merely contains the owner's handle digits elsewhere.
    const otherChat = join(images, name("imessage_any;+;chat15550001111"));
    const link = join(images, name("telegram_test-owner", "link-0001"));
    const hard = join(images, name("telegram_test-owner", "hard-0001"));
    const fake = join(images, name("telegram_test-owner", "fake-0001"));
    const secret = join(workspaceDir, "memory", "private", name("telegram_test-owner", "priv-0001"));
    const traversal = join(images, "..", "..", "private", name("telegram_test-owner", "priv-0001"));
    writeFileSync(other, PNG); writeFileSync(otherChat, PNG); writeFileSync(secret, PNG); writeFileSync(join(root, "outside.png"), PNG);
    symlinkSync(join(root, "outside.png"), link);
    writeFileSync(join(root, "elsewhere.png"), PNG); linkSync(join(root, "elsewhere.png"), hard);
    writeFileSync(fake, "<svg/>");
    inbound([other, otherChat, link, hard, fake, secret, traversal]);
    await data.history(ownerId);
    for (const path of [other, otherChat, link, hard, fake, secret, traversal]) await expect(data.mediaFile(ownerId, path)).rejects.toMatchObject({ status: 404 });
  });
});

describe("attachmentFile: an inbound file or document, as a download", () => {
  const when = new Date(2026, 10, 14, 12, 35, 33);
  const filePath = (sessionKey: string, filename: string) => buildFilePath(workspaceDir, "text/markdown", { sessionKey, filename, timestamp: when } as never).fullPath;
  const docPath = (sessionKey: string) => buildDocumentPath(workspaceDir, "application/pdf", { sessionKey, guid: "abcd-1234", filename: "report", timestamp: when } as never).fullPath;
  const save = (path: string, bytes: string | Buffer = "# Notes\n") => { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, bytes); return path; };
  const marker = (paths: string[]) => formatFileMarker(paths.map((savedPath) => ({ filename: savedPath.split("/").pop()!.replace(/^\d{6}_[^_]+_[^_]+_/, ""), mimeType: "text/markdown", byteSize: 8, status: "saved" as const, savedPath })));

  it("reads paths only from the leading file and document markers, whatever their wording around them", () => {
    const a = "/w/memory/incoming-files/2026-11-14/123533_telegram_1_v1.2.md", b = "/w/memory/incoming-files/2026-11-14/123533_telegram_1_b.txt";
    const notices = [{ filename: "v1.2.md", mimeType: "text/markdown", byteSize: 3, status: "saved" as const, savedPath: a },
      { filename: "big.zip", mimeType: "application/zip", byteSize: 1, status: "too-large" as const },
      { filename: "b.txt", mimeType: "application/octet-stream", mimeUnknown: true, byteSize: 9, status: "saved" as const, savedPath: b }];
    expect(attachmentPaths(`${formatFileMarker(notices)} hi`)).toEqual([a, b]);
    expect(attachmentPaths(`[replying to: "x"] ${formatDocumentMarker(2, ["/d/1.pdf", "/d/2.pdf"])}`)).toEqual(["/d/1.pdf", "/d/2.pdf"]);
    expect(attachmentPaths(`look ${formatFileMarker(notices)}`)).toEqual([]);
  });
  it("serves a summoned group line's file in the owner's conversation, from the group the record names", async () => {
    const path = save(filePath("telegram_-100270", "notes.md"));
    store.append("dm:owner", { role: "user", channel: "telegram", senderName: "Alice", timestamp: Date.now(),
      content: `[group "Crew"] Alice: ${marker([path])} notes`, groupOrigin: { title: "Crew", chat: "telegram:-100270" } });
    await data.history(ownerId);
    const served = await data.attachmentFile(ownerId, path);
    expect(await text(served.stream)).toBe("# Notes\n");
  });
  it("a name is filed for a session only with its whole session part", () => {
    const name = filePath("telegram_-1001234", "notes.md").split("/").pop()!;
    expect(isAttachmentFiledFor(name, ["telegram_-1001234"])).toBe(true);
    expect(isAttachmentFiledFor(name, ["telegram_-100123"])).toBe(false);
    expect(isAttachmentFiledFor(docPath("telegram_-1001234").split("/").pop()!, ["telegram_-1001234"])).toBe(true);
  });
  it("serves a file or document of this session's chat once a served page named it, under its own name", async () => {
    const md = save(filePath("telegram_test-owner", "notes.md"));
    const pdf = save(docPath("telegram_test-owner"), "%PDF-1.4");
    const web = save(filePath("web_owner", "plan.md"));
    inbound([], { text: `${marker([md])} see` });
    inbound([], { text: formatDocumentMarker(1, [pdf]) });
    inbound([], { channel: "web", text: marker([web]) });
    await expect(data.attachmentFile(ownerId, md)).rejects.toMatchObject({ status: 404 });
    await data.history(ownerId);
    const read = async (path: string) => { const file = await data.attachmentFile(ownerId, path); const body = await text(file.stream); expect(file.size).toBe(body.length); return { name: file.name, body }; };
    // A file under the name its notice gives; a document, whose marker has none, under its stored one.
    expect(await read(md)).toEqual({ name: "notes.md", body: "# Notes\n" });
    expect(await read(pdf)).toEqual({ name: pdf.split("/").pop(), body: "%PDF-1.4" });
    expect((await read(web)).body).toBe("# Notes\n");
    save(web, "");
    expect((await read(web)).body).toBe("");
    await expect(data.attachmentFile(webSessionId("telegram:-1"), md)).rejects.toMatchObject({ status: 404 });
  });
  it("refuses look-alikes, another chat's file, images, traversal, links, private memory and files over the cap", async () => {
    const typed = save(filePath("telegram_test-owner", "typed.md"));
    const fromTomo = save(filePath("telegram_test-owner", "tomo.md"));
    const other = save(filePath("telegram_-999", "other.md"));
    const webOnTelegram = save(filePath("web_owner", "w.md"));
    const image = join(images, name("telegram_test-owner"));
    writeFileSync(image, PNG);
    const link = filePath("telegram_test-owner", "link.md");
    save(join(root, "outside.md")); mkdirSync(join(link, ".."), { recursive: true }); symlinkSync(join(root, "outside.md"), link);
    const hard = filePath("telegram_test-owner", "hard.md");
    save(join(root, "elsewhere.md")); linkSync(join(root, "elsewhere.md"), hard);
    const secret = save(join(workspaceDir, "memory", "private", filePath("telegram_test-owner", "secret.md").split("/").pop()!));
    // Written out, not join()ed: join would normalise the "..".
    const traversal = `${workspaceDir}/memory/incoming-files/../private/${secret.split("/").pop()!}`;
    expect(traversal).not.toBe(secret);
    const huge = save(filePath("telegram_test-owner", "huge.log"));
    truncateSync(huge, MAX_ATTACHMENT_BYTES + 1); // sparse
    inbound([], { text: `see ${marker([typed])}` });
    inbound([], { role: "assistant", text: marker([fromTomo]) });
    inbound([], { text: marker([other, webOnTelegram, image, link, hard, secret, traversal, huge]) });
    await data.history(ownerId);
    for (const path of [typed, fromTomo, other, webOnTelegram, image, link, hard, secret, traversal, huge]) await expect(data.attachmentFile(ownerId, path)).rejects.toMatchObject({ status: 404 });
  });
  it("refuses everything under a root that is a link elsewhere, even a file a page named", async () => {
    const elsewhere = join(root, "elsewhere-docs");
    const named = docPath("telegram_test-owner");
    mkdirSync(join(elsewhere, named.split("/").at(-2)!), { recursive: true });
    writeFileSync(join(elsewhere, named.split("/").at(-2)!, named.split("/").pop()!), "%PDF-1.4");
    symlinkSync(elsewhere, join(workspaceDir, "memory", "incoming-documents"));
    inbound([], { text: formatDocumentMarker(1, [named]) });
    await data.history(ownerId);
    await expect(data.attachmentFile(ownerId, named)).rejects.toMatchObject({ status: 404 });
  });
});

describe("a picture's size", () => {
  const jpeg = (orientation?: number) => {
    const segment = (marker: number, data: Buffer) => { const head = Buffer.from([0xff, marker, 0, 0]); head.writeUInt16BE(data.length + 2, 2); return Buffer.concat([head, data]); };
    const exif = Buffer.concat([Buffer.from("Exif\0\0MM\0*", "latin1"), Buffer.from([0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation ?? 1, 0, 0])]);
    return Buffer.concat([Buffer.from([0xff, 0xd8]), segment(0xe0, Buffer.from("JFIF\0")), ...(orientation ? [segment(0xe1, exif)] : []),
      segment(0xc4, Buffer.alloc(30)), segment(0xc0, Buffer.from([8, 0x01, 0x2c, 0x02, 0x58, 3]))]);
  };
  it("is read from its first bytes, a photo's turn applied; damaged, cut short or another kind: unknown", () => {
    expect(imageSize(solidPng(321, 45))).toEqual({ width: 321, height: 45 });
    expect(imageSize(Buffer.concat([Buffer.from("GIF89a"), Buffer.from([0x40, 1, 0x20, 0])]))).toEqual({ width: 320, height: 32 });
    expect(imageSize(jpeg())).toEqual({ width: 600, height: 300 });
    expect(imageSize(jpeg(3))).toEqual({ width: 600, height: 300 });
    expect(imageSize(jpeg(6))).toEqual({ width: 300, height: 600 });
    expect(imageSize(Buffer.concat([Buffer.from("RIFF\0\0\0\0WEBPVP8X", "latin1"), Buffer.alloc(8), Buffer.from([0x1f, 3, 0, 0xc7, 0, 0])]))).toEqual({ width: 800, height: 200 });
    expect(imageSize(jpeg(6).subarray(0, 40))).toBeUndefined();
    expect(imageSize(solidPng(9, 9).subarray(0, 18))).toBeUndefined();
    expect(imageSize(Buffer.from("<svg width='9' height='9'/>"))).toBeUndefined();
  });

  it("comes with the history for the pictures that history may show, and no other", async () => {
    const mine = join(images, name("telegram_test-owner")), other = join(images, name("telegram_someone")), gone = join(images, name("telegram_test-owner", "gone-0000"));
    writeFileSync(mine, solidPng(64, 32)); writeFileSync(other, solidPng(8, 8));
    inbound([mine, other, gone]);
    inbound([other]);
    const { messages } = await data.history(ownerId);
    expect(messages.map((message) => message.pictureSizes)).toEqual([{ [mine]: [64, 32] }, undefined]);
  });
});

describe("a history page's pictures", () => {
  const HEIC = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypheic"), Buffer.alloc(40)]);
  /** How often each file is opened for its size. */
  const reads = () => vi.spyOn(data as unknown as { readImage(path: string): Promise<unknown> }, "readImage");

  it("two pages read at once both leave their pictures and files servable", async () => {
    const paths = Array.from({ length: 2 }, (_, i) => join(images, name("telegram_test-owner", `aaaa-000${i}`)));
    for (const path of paths) writeFileSync(path, solidPng(20, 10));
    inbound([paths[0]!]);
    for (let i = 0; i < 100; i++) store.append("dm:owner", { role: "assistant", channel: "telegram", timestamp: Date.now(), content: `reply ${i}` });
    inbound([paths[1]!]);
    const { nextCursor } = await new WebData({ sessionsDir: join(root, "sessions"), sdkSessionsDir: join(root, "sdk"), owner, workspaceDir }).history(ownerId);
    expect(nextCursor).toBeTruthy();
    const pages = await Promise.all([data.history(ownerId), data.history(ownerId, nextCursor!)]);
    expect(pages.map((page) => page.messages.flatMap((message) => Object.keys(message.pictureSizes ?? {})))).toEqual([[paths[1]], [paths[0]]]);
    for (const path of paths) expect(await data.mediaFile(ownerId, path)).toMatchObject({ type: "image/png" });
  });

  it("are read side by side, each once, the ones that do not say included; a missing one is looked for again", async () => {
    const good = join(images, name("telegram_test-owner", "good-0000")), gone = join(images, name("telegram_test-owner", "gone-0000"));
    const heic = join(images, name("telegram_test-owner", "heic-0000").replace(/\.png$/, ".heic")), broken = join(images, name("telegram_test-owner", "brok-0000"));
    writeFileSync(good, solidPng(20, 10)); writeFileSync(heic, HEIC); writeFileSync(broken, "not a picture");
    inbound([good, heic, broken, gone]);
    const opened = reads();
    const sizes = async () => (await data.history(ownerId)).messages.at(-1)!.pictureSizes;
    let open = 0, together = 0;
    const real = opened.getMockImplementation() ?? (Object.getPrototypeOf(data) as { readImage(...args: unknown[]): Promise<unknown> }).readImage.bind(data);
    opened.mockImplementation(async (...args: unknown[]) => { together = Math.max(together, ++open); try { return await real(...args); } finally { open--; } });
    expect(await sizes()).toEqual({ [good]: [20, 10] });
    expect(together).toBe(4);
    opened.mockClear();
    writeFileSync(gone, solidPng(6, 4));
    expect(await sizes()).toEqual({ [good]: [20, 10], [gone]: [6, 4] });
    expect(opened.mock.calls.map(([path]) => path)).toEqual([gone]);
    opened.mockClear();
    await sizes();
    expect(opened).not.toHaveBeenCalled();
  });

  it("a photo whose size comes after a long preview is read further", async () => {
    const photo = join(images, name("telegram_test-owner", "phot-0000").replace(/\.png$/, ".jpg"));
    const preview = Buffer.concat([Buffer.from([0xff, 0xe2, 0xea, 0x60]), Buffer.alloc(0xea60 - 2)]);
    writeFileSync(photo, Buffer.concat([Buffer.from([0xff, 0xd8]), preview, Buffer.from([0xff, 0xc0, 0, 9, 8, 0, 50, 0, 80, 3, 0])]));
    inbound([photo]);
    expect((await data.history(ownerId)).messages.at(-1)!.pictureSizes).toEqual({ [photo]: [80, 50] });
  });
});
