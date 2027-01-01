import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { request, type IncomingMessage as HttpIncoming } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claimUploads, discardUpload, clearPartialUploads, GONE_TTL_MS, MAX_UPLOAD_BYTES, MAX_UPLOAD_FILE_BYTES, peekUpload, receiveUpload, stageUpload, sweepUploads, UPLOAD_TTL_MS } from "../src/web/uploads.js";
import { WebChannel } from "../src/channels/web.js";
import { WatchBus } from "../src/watch/bus.js";
import { messageInputSchema, type WebBootstrap } from "../src/web/protocol.js";
import { buildFilePath, formatFileMarker } from "../src/channels/fileStore.js";
import { MAX_STORED_FILE_BYTES } from "../src/channels/inbound-storage.js";
import { WebRequestJournal } from "../src/web/request-journal.js";
import { startWebHttp } from "../src/web/http.js";
import { UPLOAD_MIN_BYTES_PER_MS } from "../src/web/api/files.js";
import { WebData } from "../src/web/data.js";
import { webSessionId } from "../src/web/owner.js";
import type { IncomingMessage } from "../src/channels/types.js";
import { splitAttachments } from "../web/src/attachments.js";
import { addFiles, captureSend, filedAttachment, formatSize, pastedFiles, replaceItems, uploadLimits, type Attachment , noteText } from "../web/src/uploads.js";
import { applyRestored, dismissAfterAcceptedSend, missingAttachments, resendAfterDraftChange, resendAfterSend } from "../web/src/pending.js";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const MD = Buffer.from("# Notes\n\n- one\n- two\n");
let root: string;
let dir: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "tomo-file-uploads-")); dir = join(root, "uploads"); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

const setup = (journal?: WebRequestJournal) => {
  const workspace = join(root, "workspace");
  const channel = new WebChannel({ name: "owner", telegram: ["test-owner"], imessage: [] }, new WatchBus(),
    { uploads: { dir, workspaceDir: workspace, fileDir: workspace }, journal });
  const handled: IncomingMessage[] = [];
  channel.onMessage(vi.fn(async (message: IncomingMessage) => { handled.push(message); return true; }));
  return { channel, handled, workspace };
};

describe("staging a non-image file", () => {
  it("is refused unless file uploads are on; then staged as a plain .bin, never executable", () => {
    expect(() => stageUpload(dir, MD)).toThrow(expect.objectContaining({ code: "not_image" }));
    const staged = stageUpload(dir, MD, Date.now(), true);
    expect(staged).toMatchObject({ kind: "file", size: MD.length });
    expect(readdirSync(dir)).toEqual([`${staged.uploadId}.bin`]);
    expect(statSync(join(dir, `${staged.uploadId}.bin`)).mode & 0o111).toBe(0);
    // An image is still an image.
    expect(stageUpload(dir, PNG, Date.now(), true)).toMatchObject({ kind: "image", type: "image/png" });
    // Images off, files on: a picture goes as a plain file.
    expect(stageUpload(dir, PNG, Date.now(), true, false)).toMatchObject({ kind: "file" });
  });
  it("the cap is what the inbound file store keeps from the owner", () => {
    expect(MAX_UPLOAD_FILE_BYTES).toBe(MAX_STORED_FILE_BYTES);
  });
});

describe("receiving an upload (web process)", () => {
  const body = async function* (...parts: Buffer[]) { yield* parts; };
  const kinds = { images: true, files: true };
  const bigPng = () => Buffer.concat([PNG, Buffer.alloc(MAX_UPLOAD_BYTES)]);
  it("tells an image by its first bytes however they are cut up; one too large to show the model is a plain file, whole", async () => {
    expect(await receiveUpload(dir, body(PNG.subarray(0, 3), PNG.subarray(3, 9), PNG.subarray(9)), kinds)).toMatchObject({ kind: "image", type: "image/png", size: PNG.length });
    const big = await receiveUpload(dir, body(bigPng().subarray(0, 5), bigPng().subarray(5)), kinds);
    expect(big).toMatchObject({ kind: "file", size: PNG.length + MAX_UPLOAD_BYTES });
    expect(readFileSync(join(dir, `${big.uploadId}.bin`)).equals(bigPng())).toBe(true);
    await expect(receiveUpload(dir, body(bigPng()), { images: true, files: false })).rejects.toMatchObject({ code: "too_large" });
    await expect(receiveUpload(dir, body(MD), { images: true, files: false })).rejects.toMatchObject({ code: "not_image" });
    expect(await receiveUpload(dir, body(), kinds)).toMatchObject({ kind: "file", size: 0 });
  });
  it("what a killed process left half-received goes at the next start; finished uploads stay", async () => {
    const { uploadId } = await receiveUpload(dir, body(MD), kinds);
    writeFileSync(join(`${dir}.partial`, "half"), "x");
    clearPartialUploads(dir);
    expect(existsSync(`${dir}.partial`)).toBe(false);
    expect(readdirSync(dir)).toEqual([`${uploadId}.bin`]);
  });
});

describe("a message with a file (web channel)", () => {
  it("files an upload as one plain file once the message is recorded; a refused message gives it back", async () => {
    const { channel, handled } = setup();
    const { uploadId } = stageUpload(dir, MD, Date.now(), true);
    const missing = "0".repeat(32);
    await expect(channel.receive({ requestId: randomUUID(), text: "", files: [{ id: uploadId, name: "a.mov", type: "video/quicktime" }, { id: missing, name: "b", type: "" }] })).rejects.toMatchObject({ code: "upload_missing" });
    expect(readdirSync(dir)).toEqual([`${uploadId}.bin`]);
    await channel.receive({ requestId: randomUUID(), text: "", files: [{ id: uploadId, name: "a.mov", type: "video/quicktime" }] });
    const filed = statSync(/saved to (\S+)\. /.exec(handled[0].text)![1]);
    expect(filed.size).toBe(MD.length);
    expect(filed.nlink).toBe(1);
    expect(filed.mode & 0o777).toBe(0o644);
    await channel.stop();
  });
  it("files a .md exactly as iMessage does: incoming-files/<date>/HHMMSS_web_owner_<name>, and the same [Sent a file …] marker", async () => {
    const { channel, handled, workspace } = setup();
    const { uploadId } = stageUpload(dir, MD, Date.now(), true);
    const requestId = randomUUID();
    await channel.receive({ requestId, text: "read this", files: [{ id: uploadId, name: "notes.md", type: "text/markdown" }] });
    const text = handled[0].text;
    const path = /saved to (\S+)\. /.exec(text)![1];
    // Where: the shared inbound file store's own layout.
    const expected = buildFilePath(workspace, "text/markdown", { sessionKey: "web_owner", filename: "notes.md", timestamp: new Date() });
    expect(path.startsWith(`${expected.dir}/`)).toBe(true);
    expect(path).toMatch(new RegExp(`/memory/incoming-files/\\d{4}-\\d{2}-\\d{2}/\\d{6}_web_owner_notes\\.md$`));
    expect(readFileSync(path).equals(MD)).toBe(true);
    expect(statSync(path).mode & 0o111).toBe(0);
    // What the agent reads: the shared formatter's output, verbatim, then the typed text.
    const marker = formatFileMarker([{ filename: "notes.md", mimeType: "text/markdown", byteSize: MD.length, savedPath: path, status: "saved" }]);
    expect(text).toBe(`${marker} read this`);
    expect(marker).toBe(`[Sent a file: notes.md (text/markdown, ${MD.length} B) saved to ${path}. Contents not attached to this message — open the path if you need them.]`);
    // No bytes go to the model; the staged copy is gone; the request records where it was filed.
    expect(handled[0].images).toBeUndefined();
    expect(readdirSync(dir)).toEqual([]);
    expect(channel.request(requestId).files).toEqual([{ path, name: "notes.md", type: "text/markdown", size: MD.length }]);
    await channel.stop();
  });
  it("sanitises the name: ../, absolute paths and NULs never leave incoming-files", async () => {
    const { channel, handled, workspace } = setup();
    const base = join(workspace, "memory", "incoming-files");
    for (const name of ["../../../etc/passwd", "/etc/hosts", "..\\..\\evil.sh", "safe.txt\0.sh", "..", ""]) {
      const { uploadId } = stageUpload(dir, MD, Date.now(), true);
      await channel.receive({ requestId: randomUUID(), text: "", files: [{ id: uploadId, name, type: "" }] });
    }
    const paths = handled.map((message) => /saved to (\S+)\. /.exec(message.text)![1]);
    for (const path of paths) {
      expect(path.startsWith(`${base}/`)).toBe(true);
      expect(path.slice(base.length + 1).split("/")).toHaveLength(2);
      expect(existsSync(path)).toBe(true);
      expect(path).not.toContain("\0");
    }
    expect(paths[0]).toMatch(/_web_owner_passwd$/);
    expect(paths[1]).toMatch(/_web_owner_hosts$/);
    expect(paths[2]).toMatch(/_web_owner_evil\.sh$/);
    expect(paths[3]).toMatch(/_web_owner_safe\.txt\.sh$/);
    // No type from the browser: reported like iMessage's MIME-less files.
    expect(handled[0].text).toContain("(type unknown, treated as application/octet-stream,");
    await channel.stop();
  });
  it("images and files together: images to the model and incoming-images, files by path — one marker each", async () => {
    const { channel, handled } = setup();
    const image = stageUpload(dir, PNG, Date.now(), true).uploadId;
    const file = stageUpload(dir, MD, Date.now(), true).uploadId;
    await channel.receive({ requestId: randomUUID(), text: "", images: [image], files: [{ id: file, name: "a.md", type: "text/markdown" }] });
    expect(handled[0].images).toHaveLength(1);
    expect(handled[0].text).toMatch(/^\[Sent an image, saved to: [^\]]+\] \[Sent a file: a\.md \(text\/markdown, [^)]+\) saved to [^\]]+\]$/);
    await channel.stop();
  });
  it("a picture staged as a file for its size is filed as one when a client names it as an image", async () => {
    const { channel, handled } = setup();
    const big = stageUpload(dir, PNG, Date.now(), true, false);
    expect(big.kind).toBe("file");
    await channel.receive({ requestId: randomUUID(), text: "", images: [big.uploadId] });
    expect(handled[0].images).toBeUndefined();
    expect(handled[0].text).toMatch(/^\[Sent a file: image\S* \(image\/png, /);
    expect(readdirSync(dir)).toEqual([]);
    await channel.stop();
  });
  it("what is being filed outlives the sweep, whatever its age; what was never sent does not", () => {
    const now = Date.now();
    const old = new Date(now - UPLOAD_TTL_MS + 1_000);
    const a = stageUpload(dir, MD, now, true).uploadId;
    const b = stageUpload(dir, MD, now, true).uploadId;
    for (const id of [a, b]) utimesSync(join(dir, `${id}.bin`), old, old);
    const claim = claimUploads(dir, [a], "t")!;
    sweepUploads(dir, now + 60_000);
    expect(readdirSync(dir)).toEqual([`${a}.bin.claim-t`]);
    claim.release();
  });
  it("an upload waits to be sent for longer than the slowest one beside it may take", () => {
    expect(UPLOAD_TTL_MS).toBeGreaterThan(10 * 60_000 + MAX_UPLOAD_FILE_BYTES / UPLOAD_MIN_BYTES_PER_MS);
  });
  it("an id sent as the wrong kind, or files with saveInboundFiles off, refuses the message and moves nothing", async () => {
    const { channel, handled } = setup();
    const image = stageUpload(dir, PNG, Date.now(), true).uploadId;
    const file = stageUpload(dir, MD, Date.now(), true).uploadId;
    await expect(channel.receive({ requestId: randomUUID(), text: "x", files: [{ id: image, name: "a.png", type: "image/png" }] })).rejects.toMatchObject({ code: "upload_missing" });
    await expect(channel.receive({ requestId: randomUUID(), text: "x", images: [file] })).rejects.toMatchObject({ code: "upload_missing" });
    expect(readdirSync(dir).sort()).toEqual([`${image}.png`, `${file}.bin`].sort());
    const off = new WebChannel({ name: "owner", telegram: ["test-owner"], imessage: [] }, new WatchBus(), { uploads: { dir, workspaceDir: join(root, "w") } });
    off.onMessage(vi.fn(async () => true));
    await expect(off.receive({ requestId: randomUUID(), text: "x", files: [{ id: file, name: "a.md", type: "text/markdown" }] })).rejects.toMatchObject({ code: "uploads_disabled" });
    expect(claimUploads(dir, [file], "t")).toBeDefined();
    expect(handled).toHaveLength(0);
    await channel.stop(); await off.stop();
  });
  it("after a restart an interrupted file-only request keeps where its file was filed", async () => {
    const path = join(root, "requests.jsonl");
    const first = setup(new WebRequestJournal(path));
    const requestId = randomUUID();
    await first.channel.receive({ requestId, text: "", files: [{ id: stageUpload(dir, MD, Date.now(), true).uploadId, name: "n.md", type: "text/markdown" }] });
    const filed = first.channel.request(requestId).files!;
    await first.channel.stop();
    const again = new WebChannel({ name: "owner", telegram: ["test-owner"], imessage: [] }, new WatchBus(), { journal: new WebRequestJournal(path) });
    expect(again.request(requestId)).toMatchObject({ state: "interrupted", files: filed });
    await again.stop();
  });
  /** A request filed with `files`, then interrupted by a restart: what the owner resends from. */
  const interrupted = async (text: string, name: string) => {
    const journalPath = join(root, "requests.jsonl");
    const first = setup(new WebRequestJournal(journalPath));
    const requestId = randomUUID();
    await first.channel.receive({ requestId, text, files: [{ id: stageUpload(dir, MD, Date.now(), true).uploadId, name, type: "text/markdown" }] });
    const firstText = first.handled[0].text;
    await first.channel.stop();
    const again = setup(new WebRequestJournal(journalPath));
    const request = again.channel.request(requestId);
    expect(request.state).toBe("interrupted");
    return { ...again, request, firstText };
  };
  it("resending an interrupted text + file message re-attaches its filed file: the agent gets the same file marker, nothing re-uploaded", async () => {
    const { channel, handled, request, firstText } = await interrupted("see notes", "notes.md");
    // The page: the file comes back into the tray as it is, and is sent by path.
    const item = filedAttachment("k1", "owner", request.files![0]);
    const sent = captureSend([item]);
    expect(sent).toMatchObject({ keys: ["k1"], ids: [], files: [], refiled: [request.files![0].path] });
    const resend = { requestId: request.requestId, original: "see notes", fileKeys: ["k1"] };
    await channel.receive({ requestId: randomUUID(), text: "see notes", refiled: sent.refiled });
    expect(handled[0].text).toBe(firstText);
    expect(dismissAfterAcceptedSend(resend, "see notes", sent.keys)).toBe(request.requestId);
    // Still one copy on disk: the resend named the filed one.
    expect(readdirSync(join(root, "workspace", "memory", "incoming-files"), { recursive: true }).map(String).filter((n) => n.endsWith(".md"))).toHaveLength(1);
    await channel.stop();
  });
  it("resending an interrupted file-only message: re-attached by its file, the resend is recognised and the original dismissed", async () => {
    const { channel, handled, request, firstText } = await interrupted("", "only.md");
    const item = filedAttachment("k7", "owner", request.files![0]);
    const resend = { requestId: request.requestId, original: "", fileKeys: ["k7"] };
    // An empty draft does not cancel it; the send names the file; once accepted the original goes.
    expect(resendAfterDraftChange(resend, "")).toBe(resend);
    const sent = captureSend([item]);
    await channel.receive({ requestId: randomUUID(), text: "", refiled: sent.refiled });
    expect(handled[0].text).toBe(firstText);
    expect(dismissAfterAcceptedSend(resend, "", sent.keys)).toBe(request.requestId);
    expect(channel.resolveInterrupted(request.requestId, "dismissed").files).toBeUndefined();
    // Dismissed: its file can no longer be named.
    await expect(channel.receive({ requestId: randomUUID(), text: "", refiled: sent.refiled })).rejects.toMatchObject({ code: "upload_missing" });
    await channel.stop();
  });
  it("while a resend's images are still being restored, a send never counts as the resend: the original stays queued", () => {
    // Its file is back at once, its image is still being read back.
    const restoring = { requestId: "orig", original: "see both", fileKeys: ["f1"], restoring: true };
    expect(dismissAfterAcceptedSend(restoring, "see both", ["f1"])).toBeNull();
    expect(dismissAfterAcceptedSend({ ...restoring, original: "" }, "", ["f1"])).toBeNull();
    // An empty draft does not cancel a resend still restoring.
    expect(resendAfterDraftChange({ ...restoring, original: "", fileKeys: [] }, "")).not.toBeNull();
    // Restored: it counts only if the send took every re-attached item.
    const restored = { ...restoring, imageKeys: ["i1"], restoring: false };
    expect(dismissAfterAcceptedSend(restored, "see both", ["f1"])).toBeNull();
    expect(dismissAfterAcceptedSend(restored, "see both", ["f1", "i1"])).toBe("orig");
  });
  it("judged against the ORIGINAL's attachments: an image that failed to read back keeps the original queued", () => {
    // Original: one image + one file. The file came back; the image read failed (no key for it).
    const resend = { requestId: "orig", original: "both", fileKeys: ["f1"], imageKeys: [], restoring: false, expected: 2 };
    expect(missingAttachments(resend)).toBe(1);
    expect(dismissAfterAcceptedSend(resend, "both", ["f1"])).toBeNull();
    expect(dismissAfterAcceptedSend({ ...resend, original: "" }, "", ["f1"])).toBeNull();
  });
  it("a full tray that took only some of the original's images keeps the original queued", () => {
    let n = 0;
    const make = (f: File): Attachment => ({ key: `k${n++}`, home: "owner", file: f, preview: "", status: "uploading", progress: 0 });
    const full: Attachment[] = Array.from({ length: 5 }, (_, i) => make({ name: `x${i}.png`, type: "image/png", size: 1 } as File));
    const back = [1, 2, 3].map((i) => ({ name: `p${i}.png`, type: "image/png", size: 1 }) as File);
    const { added } = addFiles(full, back, make);
    expect(added).toHaveLength(1);
    const resend = { requestId: "orig", original: "three pictures", imageKeys: added.map((item) => item.key), restoring: false, expected: 3 };
    expect(missingAttachments(resend)).toBe(2);
    expect(dismissAfterAcceptedSend(resend, "three pictures", [...full.map((item) => item.key), ...resend.imageKeys])).toBeNull();
    // All back and all sent: then, and only then, it counts.
    expect(dismissAfterAcceptedSend({ ...resend, imageKeys: ["a", "b", "c"] }, "three pictures", ["a", "b", "c"])).toBe("orig");
  });
  it("A's restore finishing after the owner switched to B's resend never touches B: B stays locked, A's images are not B's", () => {
    const a = { requestId: "A", original: "a", restoring: true, expected: 1, token: 1 };
    const b = { requestId: "B", original: "b", restoring: true, expected: 1, token: 2 };
    // Current is B; A's late result arrives.
    expect(applyRestored(b, 1, ["imgA"])).toBe(b);
    expect(dismissAfterAcceptedSend(applyRestored(b, 1, ["imgA"]), "b", ["imgA"])).toBeNull();
    // B's own result applies.
    expect(applyRestored(b, 2, ["imgB"])).toMatchObject({ requestId: "B", imageKeys: ["imgB"], restoring: false });
    // Cancelled (no resend): a late result changes nothing.
    expect(applyRestored(null, 1, ["imgA"])).toBeNull();
    expect(applyRestored(a, 1, ["imgA"])).toMatchObject({ requestId: "A", restoring: false });
    // A send accepted as A ends A — but not B, started while it was in flight.
    expect(resendAfterSend(a, a)).toBeNull();
    expect(resendAfterSend(b, a)).toBe(b);
    expect(resendAfterSend(b, null)).toBe(b);
  });
  it("switching resend is one atomic tray change: A's items (files and images) out, B's in — a send then carries only B's", () => {
    const file = (path: string, name: string) => ({ path, name, type: "text/markdown", size: 1 });
    const image = (key: string, uploadId: string): Attachment => ({ key, home: "owner", file: { name: `${key}.png`, type: "image/png", size: 1 } as File, preview: "", kind: "image", status: "done", progress: 1, uploadId });
    const typed = image("mine", "u0");
    const tray = [typed, filedAttachment("fa", "owner", file("/f/a.md", "a.md")), image("ia", "uA")];
    const { next, dropped } = replaceItems(tray, ["fa", "ia"], [filedAttachment("fb", "owner", file("/f/b.md", "b.md"))]);
    expect(dropped.map((item) => item.key)).toEqual(["fa", "ia"]);
    const withB = [...next, image("ib", "uB")];
    const sent = captureSend(withB);
    expect(sent.refiled).toEqual(["/f/b.md"]);
    expect(sent.ids).toEqual(["u0", "uB"]);
  });
  it("refiled never names an arbitrary path: only files an interrupted request filed, still present", async () => {
    const { channel, handled, request } = await interrupted("x", "n.md");
    const secret = join(root, "secret.txt");
    writeFileSync(secret, "s");
    for (const refiled of [[secret], ["/etc/passwd"], [`${request.files![0].path}/../../x`], [request.files![0].path, request.files![0].path]]) {
      await expect(channel.receive({ requestId: randomUUID(), text: "x", refiled })).rejects.toMatchObject({ code: "upload_missing" });
    }
    rmSync(request.files![0].path);
    await expect(channel.receive({ requestId: randomUUID(), text: "x", refiled: [request.files![0].path] })).rejects.toMatchObject({ code: "upload_missing" });
    expect(handled).toHaveLength(0);
    await channel.stop();
  });
  it("the schema: at most 6 files, ids only, a bounded name and type", () => {
    const base = { requestId: randomUUID(), text: "" };
    const ref = { id: "a".repeat(32), name: "n.md", type: "text/markdown" };
    expect(messageInputSchema.safeParse({ ...base, files: [ref] }).success).toBe(true);
    expect(messageInputSchema.safeParse({ ...base, files: Array(7).fill(ref) }).success).toBe(false);
    expect(messageInputSchema.safeParse({ ...base, files: [{ ...ref, id: "../x" }] }).success).toBe(false);
    expect(messageInputSchema.safeParse({ ...base, files: [{ ...ref, name: "x".repeat(1025) }] }).success).toBe(false);
    expect(messageInputSchema.safeParse({ ...base, files: [{ ...ref, extra: 1 }] }).success).toBe(false);
  });
});

describe("POST /uploads with files on: the same gate as images", () => {
  let service: Awaited<ReturnType<typeof startWebHttp>>;
  let cookie = "";
  let bootstrap: WebBootstrap;
  const accessToken = "tomo_web_" + "b".repeat(64);
  const EPOCH = "11111111-2222-3333-4444-555555555555";
  const call = (path: string, options: { method?: string; headers?: Record<string, string>; body?: Buffer | string } = {}) =>
    new Promise<{ status: number; text: string; headers: HttpIncoming["headers"] }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: service.port, path, method: options.method ?? "GET",
        headers: { "x-tomo-request": "1", "sec-fetch-site": "same-origin", ...(cookie ? { cookie } : {}), ...options.headers } }, (res) => {
        let text = ""; res.setEncoding("utf8"); res.on("data", (part) => { text += part; });
        res.on("end", () => resolve({ status: res.statusCode!, text, headers: res.headers }));
      });
      // An oversized body is answered (413) before it is all sent; the rest of the write then fails — expected.
      req.on("error", (error) => { if ((error as NodeJS.ErrnoException).code !== "ECONNRESET" && (error as NodeJS.ErrnoException).code !== "EPIPE") reject(error); });
      req.on("socket", (socket) => socket.on("error", () => {}));
      req.end(options.body);
    });
  const upload = (body: Buffer, override: Record<string, string> = {}, target = webSessionId("dm:owner")) => call(`/api/v1/uploads?targetId=${encodeURIComponent(target)}`, {
    method: "POST", body, headers: { origin: `http://127.0.0.1:${service.port}`, "content-type": "application/octet-stream",
      "x-tomo-csrf": bootstrap.csrfToken, "x-tomo-epoch": EPOCH, ...override } });
  /** The service's cap on a file here, and the disk space it sees. */
  const CAP = 100_000;
  let free: number;
  const partials = () => (existsSync(`${dir}.partial`) ? readdirSync(`${dir}.partial`) : []);
  /** An upload sent in pieces with no Content-Length; `hang`: not ended. */
  const chunked = (parts: Buffer[], { hang = false } = {}) => {
    let req!: ReturnType<typeof request>;
    const answer = new Promise<{ status: number; text: string }>((resolve, reject) => {
      req = request({ host: "127.0.0.1", port: service.port, path: `/api/v1/uploads?targetId=${encodeURIComponent(webSessionId("dm:owner"))}`, method: "POST", agent: false, headers: {
        "x-tomo-request": "1", "sec-fetch-site": "same-origin", cookie, origin: `http://127.0.0.1:${service.port}`, "content-type": "application/octet-stream",
        "x-tomo-csrf": bootstrap.csrfToken, "x-tomo-epoch": EPOCH } }, (res) => {
        let text = ""; res.on("data", (part) => { text += part; }); res.on("end", () => resolve({ status: res.statusCode!, text }));
      });
      req.on("error", reject);
      for (const part of parts) req.write(part);
      if (!hang) req.end();
    });
    answer.catch(() => undefined);
    return { req, answer };
  };
  beforeEach(async () => {
    cookie = "";
    free = 1e12;
    const sessionsDir = join(root, "sessions"), sdkSessionsDir = join(root, "sdk"), assetsDir = join(root, "assets");
    mkdirSync(assetsDir, { recursive: true }); writeFileSync(join(assetsDir, "index.html"), "<!doctype html>");
    service = await startWebHttp(0, { accessToken, assetsDir, data: new WebData({ sessionsDir, sdkSessionsDir, owner: { name: "owner", telegram: ["test-owner"], imessage: [] } }),
      limits: { bodyMs: 300, uploadMs: 1_500 }, uploadsDir: dir, uploadKinds: { images: true, files: true }, uploadLimits: { maxFileBytes: CAP, disk: async () => ({ freeBytes: free, totalBytes: 2e12 }) }, subscribe: () => () => {},
      rpc: async (input) => (input.method === "epoch" ? EPOCH : { snapshot: { requests: [], blocks: [] }, replay: null }) });
    const response = await call(`/api/v1/bootstrap?t=${accessToken}`);
    bootstrap = JSON.parse(response.text);
    cookie = response.headers["set-cookie"]![0].split(";")[0];
  });
  afterEach(async () => { await service?.close(); });
  // The write gate (CSRF, epoch) is tested for every route in web-http.test.ts.
  it("an upload on a slow connection gets its own time limit; anything else, a refused upload included, keeps the short one", async () => {
    const target = `/api/v1/uploads?targetId=${encodeURIComponent(webSessionId("dm:owner"))}`;
    /** Sends `parts` pieces 100 ms apart: the final status and whether the connection was dropped first. */
    const slow = (path: string, parts: number, override: Record<string, string> = {}) => new Promise<{ status?: number; dropped: boolean; ms: number }>((resolve) => {
      const started = Date.now();
      let status: number | undefined, sent = 0;
      const finish = (dropped: boolean) => { clearInterval(timer); resolve({ status, dropped, ms: Date.now() - started }); };
      const req = request({ host: "127.0.0.1", port: service.port, path, method: "POST", agent: false, headers: {
        "x-tomo-request": "1", "sec-fetch-site": "same-origin", cookie, origin: `http://127.0.0.1:${service.port}`, "content-type": "application/octet-stream",
        "x-tomo-csrf": bootstrap.csrfToken, "x-tomo-epoch": EPOCH, "content-length": String(parts * 4), ...override } }, (res) => {
        status = res.statusCode; res.resume(); res.on("error", () => {});
      });
      req.on("error", () => {});
      req.on("close", () => finish(sent < parts));
      const timer = setInterval(() => { if (req.destroyed) return; req.write("abc\n"); if (++sent === parts) { clearInterval(timer); req.end(); } }, 100);
    });
    const [ok, endless, loggedOut, badToken, json] = await Promise.all([
      slow(target, 8),
      slow(target, 60),
      slow(target, 60, { cookie: "" }),
      slow(target, 60, { "x-tomo-csrf": "wrong" }),
      slow("/api/v1/stop", 60, { "content-type": "application/json" }),
    ]);
    expect(ok).toMatchObject({ status: 201, dropped: false });
    expect(endless).toMatchObject({ status: undefined, dropped: true });
    expect(endless.ms).toBeGreaterThan(1_000);
    for (const cut of [loggedOut, badToken, json]) { expect(cut.dropped).toBe(true); expect(cut.ms).toBeLessThan(1_000); }
    // Slow uploads leave the page usable, and are themselves limited to eight.
    const eight = Array.from({ length: 8 }, () => slow(target, 8));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await call("/")).status).toBe(200);
    expect((await upload(MD)).status).toBe(429);
    expect((await Promise.all(eight)).map((r) => r.status)).toEqual(Array(8).fill(201));
  });

  it("offers files, stages a .md as a file, and refuses one for another conversation or over the cap", async () => {
    expect(bootstrap.capabilities).toMatchObject({ uploads: true, files: true });
    const ok = await upload(MD);
    expect(ok.status).toBe(201);
    expect(JSON.parse(ok.text)).toMatchObject({ kind: "file", size: MD.length });
    expect((await upload(MD, {}, "someone-else")).status).toBe(403);
    expect(bootstrap.capabilities).toMatchObject({ maxImageBytes: MAX_UPLOAD_BYTES, maxFileBytes: CAP });
    // Declared too large: refused unread. Found out on the way (chunked, no length): refused, and cut off.
    for (const declared of [true, false]) {
      const sent = declared ? undefined : chunked([Buffer.alloc(CAP, 0x61), Buffer.alloc(CAP, 0x61)], { hang: true });
      const big = await (sent?.answer ?? upload(Buffer.alloc(MAX_UPLOAD_BYTES + 1, 0x61)));
      if (sent) await new Promise((resolve) => (sent.req.destroyed ? resolve(undefined) : sent.req.once("close", resolve)));
      expect(big.status).toBe(413);
      expect(JSON.parse(big.text).error).toBe("too_large");
    }
    expect(readdirSync(dir)).toHaveLength(1);
    expect(partials()).toEqual([]);
  });
  it("a file is on disk as it arrives, apart from the finished ones, and nothing of it stays when the sender goes away", async () => {
    const parts = [Buffer.alloc(40_000, 0x61), Buffer.alloc(20_000, 0x62)];
    const one = chunked(parts, { hang: true }), two = chunked(parts, { hang: true });
    await vi.waitFor(() => expect(partials().map((name) => statSync(join(`${dir}.partial`, name)).size)).toEqual([60_000, 60_000]));
    expect(readdirSync(dir)).toEqual([]);
    one.req.destroy();
    await vi.waitFor(() => expect(partials()).toHaveLength(1));
    two.req.end();
    const done = JSON.parse((await two.answer).text);
    expect(done).toMatchObject({ kind: "file", size: 60_000 });
    expect(readFileSync(join(dir, `${done.uploadId}.bin`)).equals(Buffer.concat(parts))).toBe(true);
    expect(partials()).toEqual([]);
  });
  it("refuses a file the disk has no room for, with a reason of its own", async () => {
    free = 1024;
    const full = await upload(MD);
    expect(full.status).toBe(507);
    expect(JSON.parse(full.text).error).toBe("no_space");
    expect(readdirSync(dir)).toEqual([]);
  });
  it("GET /uploads/<id> gives a reloaded page back what it staged (an image's bytes, a file's size) — owner session only, never a claimed or unknown one", async () => {
    const image = JSON.parse((await upload(PNG)).text).uploadId as string;
    const file = JSON.parse((await upload(MD)).text).uploadId as string;
    const got = await call(`/api/v1/uploads/${image}`);
    expect(got.status).toBe(200);
    expect(got.headers["content-type"]).toBe("image/png");
    expect(got.headers["x-content-type-options"]).toBe("nosniff");
    const info = await call(`/api/v1/uploads/${file}`);
    expect(info.status).toBe(200);
    expect(JSON.parse(info.text)).toEqual({ kind: "file", size: MD.length });
    // Without the access cookie or the API header it is refused like any API read: web-http.test.ts.
    for (const bad of ["0".repeat(32), "../uploads", `${image}.png`, image.toUpperCase()]) expect((await call(`/api/v1/uploads/${encodeURIComponent(bad)}`)).status).toBe(404);
    // An id with no file and no record of going: not taken for gone (it may be mid-claim) — the page keeps it, with Retry.
    const unknown = await call(`/api/v1/uploads/${Date.now().toString(16).padStart(12, "0")}${"0".repeat(20)}`);
    expect(unknown.status).toBe(409);
    expect(JSON.parse(unknown.text).error).toBe("upload_unsettled");
    // Claimed by a message being filed: not gone yet (409), back if that send fails, gone (404) once it is recorded.
    const claim = claimUploads(dir, [image], "req-1")!;
    const busy = await call(`/api/v1/uploads/${image}`);
    expect(busy.status).toBe(409);
    expect(JSON.parse(busy.text).error).toBe("upload_claimed");
    claim.release();
    expect((await call(`/api/v1/uploads/${image}`)).status).toBe(200);
    claimUploads(dir, [image], "req-2")!.finalize();
    expect((await call(`/api/v1/uploads/${image}`)).status).toBe(404);
    // Discarded by the owner (× on the thumbnail): gone too. The staging directory itself holds only uploads.
    const other = JSON.parse((await upload(PNG)).text).uploadId as string;
    discardUpload(dir, other);
    expect((await call(`/api/v1/uploads/${other}`)).status).toBe(404);
    expect(readdirSync(dir).every((name) => /^[a-f0-9]{32}\.[a-z]+$/.test(name))).toBe(true);
  });
});

describe("peekUpload: gone only on the record of it", () => {
  it("claim, release and claim again — at any point the status is staged, claimed or unsettled, never gone; gone after the send is recorded", () => {
    const { uploadId } = stageUpload(dir, PNG);
    const seen = new Set<string>();
    const look = () => seen.add(peekUpload(dir, uploadId)?.kind ?? "gone");
    look();
    for (let round = 0; round < 3; round++) {
      const claim = claimUploads(dir, [uploadId], `req-${round}`)!;
      look();
      // Mid-rename as a lookup sees it: neither staged nor claimed (the file moved away and back).
      const [claimed] = readdirSync(dir).filter((name) => name.includes(".claim-"));
      renameSync(join(dir, claimed), join(root, "aside"));
      look();
      renameSync(join(root, "aside"), join(dir, claimed));
      claim.release();
      look();
    }
    expect([...seen].sort()).toEqual(["claimed", "image", "unsettled"]);
    claimUploads(dir, [uploadId], "req-final")!.finalize();
    expect(peekUpload(dir, uploadId)).toBeUndefined();
    // Expired but not yet swept (sweeping runs on the next upload): gone, not unsettled.
    const stale = stageUpload(dir, PNG).uploadId;
    expect(peekUpload(dir, stale, Date.now() + 2 * UPLOAD_TTL_MS)).toBeUndefined();
    // Expired: swept, and recorded gone.
    const old = stageUpload(dir, PNG).uploadId;
    sweepUploads(dir, Date.now() + 2 * UPLOAD_TTL_MS);
    expect(peekUpload(dir, old, Date.now())).toBeUndefined();
    // A day on, the record swept: still definite, by the id's own date.
    sweepUploads(dir, Date.now() + 24 * 60 * 60 * 1000);
    expect(peekUpload(dir, old, Date.now() + 24 * 60 * 60 * 1000)).toBeUndefined();
    // Any age, record swept or not: the id dates itself, so the answer stays definite.
    sweepUploads(dir, Date.now() + GONE_TTL_MS + 60 * 60 * 1000);
    expect(peekUpload(dir, old, Date.now() + 30 * 24 * 60 * 60 * 1000)).toBeUndefined();
    // A server clock moved back after staging: the id looks future-dated, but the file is there — it is found, not gone.
    const ahead = stageUpload(dir, PNG, Date.now() + 3 * 60 * 60 * 1000).uploadId;
    expect(peekUpload(dir, ahead)?.kind).toBe("image");
    // Dated ahead of this clock with no file: no answer (the clock may have moved back mid-claim) — unsettled, not gone.
    expect(peekUpload(dir, "f".repeat(32))).toEqual({ kind: "unsettled" });
    // An id staged within the TTL with no file and no record: unsettled (mid-claim), kept by the page.
    const fresh = `${Date.now().toString(16).padStart(12, "0")}${"0".repeat(20)}`;
    expect(peekUpload(dir, fresh)).toEqual({ kind: "unsettled" });
  });
});

describe("GET /sessions/<id>/outgoing/<id>: a file the agent sent is only ever a download", () => {
  let service: Awaited<ReturnType<typeof startWebHttp>>;
  let cookie = "";
  const accessToken = "tomo_web_" + "c".repeat(64);
  const call = (path: string, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; body: Buffer; headers: HttpIncoming["headers"] }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: service.port, path, method: "GET",
        headers: { "sec-fetch-site": "same-origin", "sec-fetch-dest": "empty", ...(cookie ? { cookie } : {}), ...headers } }, (res) => {
        const parts: Buffer[] = []; res.on("data", (part: Buffer) => parts.push(part));
        res.on("end", () => resolve({ status: res.statusCode!, body: Buffer.concat(parts), headers: res.headers }));
      });
      req.on("error", reject);
      req.end();
    });
  it("served as application/octet-stream with Content-Disposition: attachment and a sandbox CSP; a picture is still an image; same gate as the rest", async () => {
    const sessionsDir = join(root, "sessions"), sdkSessionsDir = join(root, "sdk"), assetsDir = join(root, "assets"), workspace = join(root, "workspace");
    mkdirSync(assetsDir, { recursive: true }); writeFileSync(join(assetsDir, "index.html"), "<!doctype html>");
    const { SessionStore } = await import("../src/sessions/store.js");
    new SessionStore(sessionsDir, 20, sdkSessionsDir).setSdkSessionId("dm:owner", "sdk-1");
    const { OutgoingMediaStore, outgoingImagesDir } = await import("../src/web/outgoing-media.js");
    const store = new OutgoingMediaStore(outgoingImagesDir(workspace));
    writeFileSync(join(root, "page.html"), "<script>alert(1)</script>");
    const html = store.file("dm:owner", ["r"], join(root, "page.html"));
    writeFileSync(join(root, "pic.png"), PNG);
    const pic = store.file("dm:owner", ["r"], join(root, "pic.png"));
    const { ToolImages, toolImagesDir } = await import("../src/web/tool-images.js");
    const kept = new ToolImages(toolImagesDir(root), { freeBytes: async () => Infinity });
    kept.file("dm:owner", "read-1", [{ type: "image", source: { type: "base64", media_type: "image/png", data: PNG.toString("base64") } }]);
    await kept.settled();
    const shot = kept.of("dm:owner", "read-1")[0]!;
    service = await startWebHttp(0, { accessToken, assetsDir, data: new WebData({ sessionsDir, sdkSessionsDir, workspaceDir: workspace, tomoHome: root, owner: { name: "owner", telegram: ["test-owner"], imessage: [] } }),
      subscribe: () => () => {}, rpc: async () => ({ snapshot: { requests: [], blocks: [] }, replay: null }) });
    const boot = await new Promise<HttpIncoming>((resolve) => request({ host: "127.0.0.1", port: service.port, path: `/api/v1/bootstrap?t=${accessToken}`, headers: { "x-tomo-request": "1", "sec-fetch-site": "same-origin" } }, resolve).end());
    boot.resume();
    cookie = boot.headers["set-cookie"]![0].split(";")[0];
    const sid = webSessionId("dm:owner");
    const got = await call(`/api/v1/sessions/${sid}/outgoing/${html.id}`);
    expect(got.status).toBe(200);
    expect(got.headers["content-type"]).toBe("application/octet-stream");
    expect(got.headers["content-disposition"]).toBe('attachment; filename="page.html"');
    expect(got.headers["content-security-policy"]).toContain("sandbox");
    expect(got.headers["x-content-type-options"]).toBe("nosniff");
    expect(got.body.toString()).toBe("<script>alert(1)</script>");
    const image = await call(`/api/v1/sessions/${sid}/outgoing/${pic.id}`, { "sec-fetch-dest": "image" });
    expect(image.headers["content-type"]).toBe("image/png");
    expect(image.headers["content-disposition"]).toBeUndefined();
    // A navigation (another site, or a top-level open) is refused; so is no cookie, another session, a bent id.
    expect((await call(`/api/v1/sessions/${sid}/outgoing/${html.id}`, { "sec-fetch-dest": "document" })).status).toBe(403);
    expect((await call(`/api/v1/sessions/${sid}/outgoing/${html.id}`, { "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await call(`/api/v1/sessions/${webSessionId("telegram:-1")}/outgoing/${html.id}`)).status).toBe(404);
    expect((await call(`/api/v1/sessions/${sid}/outgoing/..%2Findex`)).status).toBeGreaterThanOrEqual(400);
    // A picture a tool returned, behind the same gate.
    const toolImage = `/api/v1/sessions/${sid}/tool-images/${shot.id}`;
    const seen = await call(toolImage, { "sec-fetch-dest": "image" });
    expect([seen.status, seen.headers["content-type"], seen.headers["cache-control"], seen.headers["x-content-type-options"]]).toEqual([200, "image/png", "no-store", "nosniff"]);
    expect(seen.body.equals(PNG)).toBe(true);
    expect((await call(toolImage, { "sec-fetch-dest": "document" })).status).toBe(403);
    expect((await call(toolImage, { "sec-fetch-site": "cross-site", "sec-fetch-dest": "image" })).status).toBe(403);
    expect((await call(`/api/v1/sessions/${webSessionId("telegram:-1")}/tool-images/${shot.id}`)).status).toBe(404);
    cookie = "";
    expect((await call(`/api/v1/sessions/${sid}/outgoing/${html.id}`)).status).toBe(401);
    expect((await call(toolImage, { "sec-fetch-dest": "image" })).status).toBe(401);
    await service.close();
  });
});

describe("GET /sessions/<id>/file: a file the owner sent, by its marker's path, only ever a download", () => {
  it("an API read (cookie and x-tomo-request), served as a sandboxed attachment; a path no page named is 404", async () => {
    const sessionsDir = join(root, "sessions"), sdkSessionsDir = join(root, "sdk"), assetsDir = join(root, "assets"), workspace = join(root, "workspace");
    mkdirSync(assetsDir, { recursive: true }); writeFileSync(join(assetsDir, "index.html"), "<!doctype html>");
    const { SessionStore } = await import("../src/sessions/store.js");
    const sessions = new SessionStore(sessionsDir, 20, sdkSessionsDir);
    const saved = buildFilePath(workspace, "text/html", { sessionKey: "telegram_test-owner", filename: "page.html" }).fullPath;
    mkdirSync(join(saved, ".."), { recursive: true }); writeFileSync(saved, "<script>alert(1)</script>");
    sessions.append("dm:owner", { role: "user", channel: "telegram", timestamp: Date.now(),
      content: formatFileMarker([{ filename: "page.html", mimeType: "text/html", byteSize: 25, status: "saved", savedPath: saved }]) });
    const accessToken = "tomo_web_" + "d".repeat(64);
    const service = await startWebHttp(0, { accessToken, assetsDir, data: new WebData({ sessionsDir, sdkSessionsDir, workspaceDir: workspace, owner: { name: "owner", telegram: ["test-owner"], imessage: [] } }),
      subscribe: () => () => {}, rpc: async () => ({ snapshot: { requests: [], blocks: [] }, replay: null }) });
    const call = (path: string, headers: Record<string, string> = {}) => new Promise<{ status: number; body: Buffer; headers: HttpIncoming["headers"] }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: service.port, path, headers: { "sec-fetch-site": "same-origin", "sec-fetch-dest": "empty", "x-tomo-request": "1", ...headers } }, (res) => {
        const parts: Buffer[] = []; res.on("data", (part: Buffer) => parts.push(part));
        res.on("end", () => resolve({ status: res.statusCode!, body: Buffer.concat(parts), headers: res.headers }));
      });
      req.on("error", reject); req.end();
    });
    try {
      const boot = await call(`/api/v1/bootstrap?t=${accessToken}`);
      const cookie = String(boot.headers["set-cookie"]![0]).split(";")[0];
      const sid = webSessionId("dm:owner");
      const url = `/api/v1/sessions/${sid}/file?path=${encodeURIComponent(saved)}`;
      expect((await call(url, { cookie })).status).toBe(404);
      expect((await call(`/api/v1/sessions/${sid}/messages`, { cookie })).status).toBe(200);
      const got = await call(url, { cookie });
      expect(got.status).toBe(200);
      expect(got.headers["content-type"]).toBe("application/octet-stream");
      // Named as the sender named it, not as it is stored.
      expect(got.headers["content-disposition"]).toBe(`attachment; filename="page.html"; filename*=UTF-8''page.html`);
      expect(got.headers["content-security-policy"]).toContain("sandbox");
      expect(got.headers["x-content-type-options"]).toBe("nosniff");
      expect(got.headers["cache-control"]).toBe("no-store");
      expect(got.body.toString()).toBe("<script>alert(1)</script>");
      // Not an <img>-style read: without the API header, as a navigation, cross-site or without the cookie it is refused.
      expect((await call(url, { cookie, "x-tomo-request": "" })).status).toBe(403);
      expect((await call(url, { cookie, "sec-fetch-site": "cross-site" })).status).toBe(403);
      expect((await call(url)).status).toBe(401);
      expect((await call(`/api/v1/sessions/${sid}/file?path=${encodeURIComponent(join(workspace, "memory", "private", "x.md"))}`, { cookie })).status).toBe(404);
      expect((await call(`/api/v1/sessions/${sid}/file`, { cookie })).status).toBe(400);
    } finally { await service.close(); }
  });
});

describe("GET /sessions/<id>/pdf: a chat's PDF for the browser's own viewer, only in the page's iframe, only when it is a PDF", () => {
  const PDF = "%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n";
  const IFRAME = { "sec-fetch-site": "same-origin", "sec-fetch-dest": "iframe", "sec-fetch-mode": "navigate" };
  it("serves a PDF the agent or the owner sent to the iframe (application/pdf, inline, nosniff, the Shelf's PDF CSP); a fetch learns only 204 or 404; never a page", async () => {
    const sessionsDir = join(root, "sessions"), sdkSessionsDir = join(root, "sdk"), assetsDir = join(root, "assets"), workspace = join(root, "workspace");
    mkdirSync(assetsDir, { recursive: true }); writeFileSync(join(assetsDir, "index.html"), "<!doctype html>");
    const { SessionStore } = await import("../src/sessions/store.js");
    const sessions = new SessionStore(sessionsDir, 20, sdkSessionsDir);
    sessions.setSdkSessionId("dm:owner", "sdk-1");
    const { OutgoingMediaStore, outgoingImagesDir } = await import("../src/web/outgoing-media.js");
    const { shelfPdfCsp } = await import("../src/web/api/shelf.js");
    const store = new OutgoingMediaStore(outgoingImagesDir(workspace));
    writeFileSync(join(root, "report.pdf"), PDF);
    const sentPdf = store.file("dm:owner", ["r"], join(root, "report.pdf"));
    writeFileSync(join(root, "evil.pdf"), "<!doctype html><script>fetch('/api/v1/bootstrap')</script>");
    const sentFake = store.file("dm:owner", ["r"], join(root, "evil.pdf"));
    writeFileSync(join(root, "notes.md"), PDF);
    const sentMd = store.file("dm:owner", ["r"], join(root, "notes.md"));
    const inbound = buildFilePath(workspace, "application/pdf", { sessionKey: "telegram_test-owner", filename: "scan.pdf" }).fullPath;
    const inboundFake = buildFilePath(workspace, "application/pdf", { sessionKey: "telegram_test-owner", filename: "fake.pdf" }).fullPath;
    mkdirSync(join(inbound, ".."), { recursive: true });
    writeFileSync(inbound, PDF); writeFileSync(inboundFake, "<!doctype html><p>no</p>");
    sessions.append("dm:owner", { role: "user", channel: "telegram", timestamp: Date.now(),
      content: formatFileMarker([{ filename: "scan.pdf", mimeType: "application/pdf", byteSize: PDF.length, status: "saved", savedPath: inbound },
        { filename: "fake.pdf", mimeType: "application/pdf", byteSize: 24, status: "saved", savedPath: inboundFake }]) });
    const accessToken = "tomo_web_" + "e".repeat(64);
    const service = await startWebHttp(0, { accessToken, assetsDir, data: new WebData({ sessionsDir, sdkSessionsDir, workspaceDir: workspace, owner: { name: "owner", telegram: ["test-owner"], imessage: [] } }),
      subscribe: () => () => {}, rpc: async () => ({ snapshot: { requests: [], blocks: [] }, replay: null }) });
    const call = (path: string, headers: Record<string, string | undefined> = {}) => new Promise<{ status: number; body: Buffer; headers: HttpIncoming["headers"] }>((resolve, reject) => {
      const all = Object.fromEntries(Object.entries({ "sec-fetch-site": "same-origin", "sec-fetch-dest": "empty", "x-tomo-request": "1", ...headers }).filter(([, v]) => v !== undefined)) as Record<string, string>;
      const req = request({ host: "127.0.0.1", port: service.port, path, headers: all }, (res) => {
        const parts: Buffer[] = []; res.on("data", (part: Buffer) => parts.push(part));
        res.on("end", () => resolve({ status: res.statusCode!, body: Buffer.concat(parts), headers: res.headers }));
      });
      req.on("error", reject); req.end();
    });
    try {
      const boot = await call(`/api/v1/bootstrap?t=${accessToken}`);
      const cookie = String(boot.headers["set-cookie"]![0]).split(";")[0];
      const sid = webSessionId("dm:owner");
      const frame = (query: string, headers: Record<string, string | undefined> = {}) => call(`/api/v1/sessions/${sid}/pdf?${query}`, { cookie, "x-tomo-request": undefined, ...IFRAME, ...headers });
      const ask = (query: string) => call(`/api/v1/sessions/${sid}/pdf?${query}`, { cookie });
      const base = `http://127.0.0.1:${service.port}`;
      // One the agent sent: framed as the Shelf's PDF route frames one.
      const got = await frame(`sent=${sentPdf.id}`);
      expect(got.status).toBe(200);
      expect(got.body.toString()).toBe(PDF);
      expect(got.headers["content-type"]).toBe("application/pdf");
      expect(got.headers["x-content-type-options"]).toBe("nosniff");
      expect(got.headers["cache-control"]).toBe("no-store");
      expect(String(got.headers["content-disposition"])).toMatch(/^inline; filename="report\.pdf"/);
      expect(got.headers["content-security-policy"]).toBe(shelfPdfCsp(base));
      expect(got.headers["content-security-policy"]).toMatch(/^sandbox; /);
      expect((await frame(`sent=${sentPdf.id}&viewer=webkit`)).headers["content-security-policy"]).toBe(shelfPdfCsp(base, false));
      // Asked by the page's fetch: whether there is one, never the bytes.
      const asked = await ask(`sent=${sentPdf.id}`);
      expect(asked.status).toBe(204);
      expect(asked.body.length).toBe(0);
      // Never anything but a PDF: an HTML file named .pdf, or a PDF's bytes under another name.
      for (const id of [sentFake.id, sentMd.id]) {
        expect((await frame(`sent=${id}`)).status).toBe(404);
        expect((await ask(`sent=${id}`)).status).toBe(404);
      }
      // One the owner sent: only once a served history page named it (the file route's gate).
      expect((await frame(`path=${encodeURIComponent(inbound)}`)).status).toBe(404);
      expect((await call(`/api/v1/sessions/${sid}/messages`, { cookie })).status).toBe(200);
      const owner = await frame(`path=${encodeURIComponent(inbound)}`);
      expect(owner.status).toBe(200);
      expect(owner.body.toString()).toBe(PDF);
      expect(owner.headers["content-type"]).toBe("application/pdf");
      expect(owner.headers["content-security-policy"]).toBe(shelfPdfCsp(base));
      expect((await ask(`path=${encodeURIComponent(inbound)}`)).status).toBe(204);
      expect((await frame(`path=${encodeURIComponent(inboundFake)}`)).status).toBe(404);
      expect((await ask(`path=${encodeURIComponent(inboundFake)}`)).status).toBe(404);
      expect((await frame(`path=${encodeURIComponent(join(workspace, "memory", "private", "x.pdf"))}`)).status).toBe(404);
      // Only the page's own iframe navigation is exempt from the API header: not a top-level visit,
      // another site's frame, a frame that is not a navigation, or no cookie; nor another session.
      expect((await frame(`sent=${sentPdf.id}`, { "sec-fetch-dest": "document" })).status).toBe(403);
      expect((await frame(`sent=${sentPdf.id}`, { "sec-fetch-site": "cross-site" })).status).toBe(403);
      expect((await frame(`sent=${sentPdf.id}`, { "sec-fetch-mode": "no-cors" })).status).toBe(403);
      expect((await frame(`sent=${sentPdf.id}`, { cookie: undefined })).status).toBe(401);
      expect((await call(`/api/v1/sessions/${webSessionId("telegram:-1")}/pdf?sent=${sentPdf.id}`, { cookie, "x-tomo-request": undefined, ...IFRAME })).status).toBe(404);
      // Bent requests.
      expect((await frame("")).status).toBe(400);
      expect((await frame(`sent=${sentPdf.id}&path=${encodeURIComponent(inbound)}`)).status).toBe(400);
      expect((await frame("sent=..%2Findex")).status).toBe(404);
    } finally { await service.close(); }
  });
});

describe("a chat's video, for the page's <video>", () => {
  const VIDEO = { "x-tomo-request": undefined, "sec-fetch-dest": "video", "sec-fetch-mode": "no-cors" };
  it("serves what Tomo or the owner sent in ranges, as a video type, to the logged-in page only; anything else is refused", async () => {
    const sessionsDir = join(root, "sessions"), sdkSessionsDir = join(root, "sdk"), assetsDir = join(root, "assets"), workspace = join(root, "workspace");
    mkdirSync(assetsDir, { recursive: true }); writeFileSync(join(assetsDir, "index.html"), "<!doctype html>");
    const { SessionStore } = await import("../src/sessions/store.js");
    const { OutgoingMediaStore, outgoingImagesDir } = await import("../src/web/outgoing-media.js");
    const sessions = new SessionStore(sessionsDir, 20, sdkSessionsDir);
    sessions.setSdkSessionId("dm:owner", "sdk-1");
    sessions.setChatTitle("telegram:-1", "Group");
    const store = new OutgoingMediaStore(outgoingImagesDir(workspace));
    const file = (name: string, text: string) => { writeFileSync(join(root, name), text); return store.file("dm:owner", ["r"], join(root, name)).id; };
    const clip = file("clip.mp4", "0123456789"), mov = file("clip.mov", "mov"), webm = file("clip.webm", "webm"), page = file("page.html", "<!doctype html>"), empty = file("empty.mp4", "");
    const save = (filename: string, mimeType: string, text: string) => {
      const path = buildFilePath(workspace, mimeType, { sessionKey: "telegram_test-owner", filename }).fullPath;
      mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, text);
      return { filename, mimeType, byteSize: text.length, status: "saved" as const, savedPath: path };
    };
    const own = save("trip.mov", "video/quicktime", "abcdefghij"), notes = save("notes.md", "text/markdown", "# Notes");
    sessions.append("dm:owner", { role: "user", channel: "telegram", timestamp: Date.now(), content: formatFileMarker([own, notes]) });
    const accessToken = "tomo_web_" + "e".repeat(64);
    const service = await startWebHttp(0, { accessToken, assetsDir, data: new WebData({ sessionsDir, sdkSessionsDir, workspaceDir: workspace, owner: { name: "owner", telegram: ["test-owner"], imessage: [] } }),
      subscribe: () => () => {}, rpc: async () => ({ snapshot: { requests: [], blocks: [] }, replay: null }) });
    const call = (path: string, headers: Record<string, string | undefined> = {}) => new Promise<{ status: number; body: string; headers: HttpIncoming["headers"] }>((resolve, reject) => {
      const all = Object.fromEntries(Object.entries({ "sec-fetch-site": "same-origin", "sec-fetch-dest": "empty", "x-tomo-request": "1", ...headers }).filter(([, v]) => v !== undefined)) as Record<string, string>;
      const req = request({ host: "127.0.0.1", port: service.port, path, headers: all }, (res) => {
        const parts: Buffer[] = []; res.on("data", (part: Buffer) => parts.push(part));
        res.on("end", () => resolve({ status: res.statusCode!, body: Buffer.concat(parts).toString(), headers: res.headers }));
      });
      req.on("error", reject); req.end();
    });
    try {
      const boot = await call(`/api/v1/bootstrap?t=${accessToken}`);
      const cookie = String(boot.headers["set-cookie"]![0]).split(";")[0];
      const video = (query: string, headers: Record<string, string | undefined> = {}, key = "dm:owner") => call(`/api/v1/sessions/${webSessionId(key)}/video?${query}`, { cookie, ...VIDEO, ...headers });
      // What Safari asks first, then a part, then the whole.
      const probe = await video(`sent=${clip}`, { range: "bytes=0-1" });
      expect([probe.status, probe.body]).toEqual([206, "01"]);
      expect(probe.headers).toMatchObject({ "content-type": "video/mp4", "content-range": "bytes 0-1/10", "content-length": "2", "accept-ranges": "bytes",
        "x-content-type-options": "nosniff", "cache-control": "no-store", "content-security-policy": "sandbox; default-src 'none'" });
      expect(String(probe.headers["content-disposition"])).toMatch(/^inline; filename="clip\.mp4"/);
      expect((await video(`sent=${clip}`, { range: "bytes=4-" })).body).toBe("456789");
      expect(await video(`sent=${clip}`)).toMatchObject({ status: 200, body: "0123456789", headers: { "accept-ranges": "bytes" } });
      expect((await video(`sent=${clip}`, { range: "bytes=10-" })).status).toBe(416);
      expect((await video(`sent=${mov}`)).headers["content-type"]).toBe("video/quicktime");
      expect((await video(`sent=${webm}`)).headers["content-type"]).toBe("video/webm");
      expect(await video(`sent=${empty}`)).toMatchObject({ status: 200, body: "" });
      // The owner's: only once a served history page named it.
      const trip = `path=${encodeURIComponent(own.savedPath)}`;
      expect((await video(trip)).status).toBe(404);
      expect((await call(`/api/v1/sessions/${webSessionId("dm:owner")}/messages`, { cookie })).status).toBe(200);
      expect(await video(trip, { range: "bytes=2-4" })).toMatchObject({ status: 206, body: "cde", headers: { "content-type": "video/quicktime" } });
      // Not a video by its name, not a file of this chat, a path on the disk, another session's.
      expect((await video(`sent=${page}`)).status).toBe(404);
      expect((await video(`path=${encodeURIComponent(notes.savedPath)}`)).status).toBe(404);
      for (const path of [join(root, "clip.mp4"), join(workspace, "memory", "private", "x.mp4"), join(outgoingImagesDir(workspace), `${clip}.bin`)]) expect((await video(`path=${encodeURIComponent(path)}`)).status).toBe(404);
      expect((await video(`sent=${clip}`, {}, "telegram:-1")).status).toBe(404);
      expect((await video(trip, {}, "telegram:-1")).status).toBe(404);
      expect((await video(`sent=${"0".repeat(32)}`)).status).toBe(404);
      expect((await video("sent=..%2Findex")).status).toBe(404);
      expect((await video("")).status).toBe(400);
      expect((await video(`sent=${clip}&${trip}`)).status).toBe(400);
      // Only the page's own <video> may leave the API header out.
      expect((await video(`sent=${clip}`, { cookie: undefined })).status).toBe(401);
      expect((await video(`sent=${clip}`, { "sec-fetch-site": "cross-site" })).status).toBe(403);
      expect((await video(`sent=${clip}`, { "sec-fetch-dest": "document", "sec-fetch-mode": "navigate" })).status).toBe(403);
      expect((await video(`sent=${clip}`, { "sec-fetch-dest": "iframe", "sec-fetch-mode": "navigate" })).status).toBe(403);
      // More reads than are let run at once, one after another: each gives its place back, refused ones too.
      for (let i = 0; i < 10; i++) { await video(`sent=${page}`); await video(`sent=${clip}`, { range: "bytes=99-" }); }
      expect((await video(`sent=${clip}`)).status).toBe(200);
    } finally { await service.close(); }
  });
});

describe("the page's side", () => {
  const file = (name: string, type: string, size = 10) => ({ name, type, size }) as File;
  it("with files on, any file may be attached (images still as images); the caps are the server's", () => {
    let n = 0;
    const make = (f: File): Attachment => ({ key: `k${n++}`, home: "owner", file: f, preview: "", status: "uploading", progress: 0 });
    const out = addFiles([], [file("notes.md", "text/markdown"), file("a.png", "image/png"), file("huge.zip", "application/zip", 33 * 1024 * 1024)], make, { images: true, files: true });
    expect(out.next.map((item) => item.file.name)).toEqual(["notes.md", "a.png"]);
    expect(noteText(out.note)).toContain("Files can be at most 32 MB.");
    const limits = uploadLimits({ screen: false, maxImageBytes: 10, maxFileBytes: 2 * 1024 ** 3 });
    const raised = addFiles([], [file("long.mov", "video/quicktime", 2 * 1024 ** 3), file("pano.png", "image/png", 11), file("over.mov", "video/quicktime", 2 * 1024 ** 3 + 1)], (picked, image) => ({ ...make(picked), kind: image ? "image" : "file" }), { images: true, files: true }, limits);
    expect(raised.next.map((item) => [item.file.name, item.kind])).toEqual([["long.mov", "file"], ["pano.png", "file"]]);
    expect(noteText(raised.note)).toContain("Files can be at most 2 GB.");
    expect(addFiles([], [file("notes.md", "text/markdown")], make).next).toHaveLength(0);
    const md = file("notes.md", "text/markdown");
    expect(pastedFiles([{ kind: "string", type: "text/plain", getAsFile: () => null }, { kind: "file", type: "text/markdown", getAsFile: () => md }])).toEqual([md]);
  });
  it("a send names images by id and files by id, name and type", () => {
    const items: Attachment[] = [
      { key: "a", home: "owner", file: file("a.png", "image/png"), preview: "", status: "done", progress: 1, uploadId: "u1", kind: "image" },
      { key: "b", home: "owner", file: file("n.md", "text/markdown"), preview: "", status: "done", progress: 1, uploadId: "u2", kind: "file" },
    ];
    expect(captureSend(items)).toEqual({ keys: ["a", "b"], ids: ["u1"], files: [{ id: "u2", name: "n.md", type: "text/markdown" }], refiled: [] });
    expect(formatSize(820)).toBe("820 B");
    expect(formatSize(14_540)).toBe("14.2 KB");
    expect(formatSize(1.5 * 1024 ** 3)).toBe("1.5 GB");
  });
  it("the history reads the server's file marker back as a card per file (name, size, and where it was filed, to open it by)", () => {
    const marker = formatFileMarker([
      { filename: "notes.md", mimeType: "text/markdown", byteSize: 1234, savedPath: "/w/memory/incoming-files/2026-11-15/101010_web_owner_notes.md", status: "saved" },
      { filename: "blob", mimeType: "application/octet-stream", mimeUnknown: true, byteSize: 5, savedPath: "/w/memory/incoming-files/2026-11-15/101010_web_owner_blob", status: "saved" },
    ]);
    const parts = splitAttachments(`${marker} hi`);
    expect(parts[0]).toEqual({ kind: "attachment", label: "2 files", names: ["notes.md", "blob"], files: [
      { name: "notes.md", size: "1.2 KB", path: "/w/memory/incoming-files/2026-11-15/101010_web_owner_notes.md" },
      { name: "blob", size: "5 B", path: "/w/memory/incoming-files/2026-11-15/101010_web_owner_blob" }] });
    expect(parts[1]).toEqual({ kind: "text", text: "hi" });
  });
});

describe("an audio file from the web or iOS app", () => {
  it("is transcribed beside its file marker, and the message is marked as voice", async () => {
    const workspace = join(root, "workspace");
    const transcribeVoice = vi.fn(async (_path: string) => ({ text: "call mom", locale: "en-US" }));
    const channel = new WebChannel({ name: "owner", telegram: ["test-owner"], imessage: [] }, new WatchBus(),
      { uploads: { dir, workspaceDir: workspace, fileDir: workspace }, transcribeVoice });
    const handled: IncomingMessage[] = [];
    channel.onMessage(vi.fn(async (message: IncomingMessage) => { handled.push(message); return true; }));
    const { uploadId } = stageUpload(dir, Buffer.from("m4a audio"), Date.now(), true);
    await channel.receive({ requestId: randomUUID(), text: "", files: [{ id: uploadId, name: "memo.m4a", type: "audio/mp4" }] });
    const path = /saved to (\S+)\. /.exec(handled[0].text)![1];
    expect(transcribeVoice).toHaveBeenCalledWith(path, expect.anything());
    expect(handled[0].text).toMatch(/Contents not attached to this message — open the path if you need them\.\] \[Voice message, transcribed on-device \(en-US, may contain recognition errors\): "call mom"\]$/);
    expect(handled[0].voice).toBe(true);
    await channel.stop();
  });
});

describe("shutdown while an audio file is being transcribed", () => {
  it("cuts the transcription short and hands the message off before quiesce returns", async () => {
    const workspace = join(root, "workspace");
    const transcribeVoice = vi.fn((_path: string, options?: { signal?: AbortSignal }) => new Promise<null>((resolve) => {
      options?.signal?.addEventListener("abort", () => resolve(null));
    }));
    const channel = new WebChannel({ name: "owner", telegram: ["test-owner"], imessage: [] }, new WatchBus(),
      { uploads: { dir, workspaceDir: workspace, fileDir: workspace }, transcribeVoice });
    const handled: IncomingMessage[] = [];
    let release!: () => void;
    channel.onMessage(vi.fn(async (message: IncomingMessage) => {
      handled.push(message);
      await new Promise<void>((resolve) => { release = resolve; });
      return true;
    }));
    const { uploadId } = stageUpload(dir, Buffer.from("m4a audio"), Date.now(), true);
    const received = channel.receive({ requestId: randomUUID(), text: "", files: [{ id: uploadId, name: "memo.m4a", type: "audio/mp4" }] });
    await vi.waitFor(() => expect(transcribeVoice).toHaveBeenCalled());
    channel.closeIngestion();
    let quiesced = false;
    const quiesce = channel.quiesce().then(() => { quiesced = true; });
    // The message reaches its hand-off (file notice, no transcript), and quiesce waits for that.
    await vi.waitFor(() => expect(handled).toHaveLength(1));
    expect(handled[0].text).toContain("memo.m4a");
    expect(handled[0].text).not.toContain("Voice message");
    expect(handled[0].voice).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(quiesced).toBe(false);
    release();
    await received;
    await quiesce;
    await channel.teardown();
  });
});
