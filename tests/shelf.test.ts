import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isPdfBytes, MAX_SHELF_FILE_BYTES, parseShelfPath, readShelf, shelfKind, shelfPath, ShelfUnreadableError, titleOf } from "../src/shelf/files.js";
import { contentDisposition } from "../src/web/api/route.js";
import { withSelectionScript } from "../src/shelf/selection-script.js";
import { shelfPdfCsp } from "../src/web/api/shelf.js";
import { securityHeaders } from "../src/web/security.js";
import { WebData } from "../src/web/data.js";
import { WebChannel } from "../src/channels/web.js";
import { channelRpc, startWebService, type WebService } from "./helpers/web-http.js";
import type { WebShelf } from "../src/web/protocol.js";

let root: string;
let workspace: string;
let shelf: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tomo-shelf-"));
  workspace = join(root, "workspace");
  shelf = join(workspace, "shelf");
  mkdirSync(join(workspace, "memory", "private"), { recursive: true });
  writeFileSync(join(workspace, "memory", "private", "secret.md"), "PRIVATE-SECRET");
});
afterEach(() => { try { chmodSync(shelf, 0o755); } catch { /* not there */ } rmSync(root, { recursive: true, force: true }); });

/** Writes `shelf/<name>` with an mtime `ageS` seconds ago. */
function put(name: string, body: string | Buffer, ageS = 0) {
  mkdirSync(shelf, { recursive: true });
  const path = join(shelf, name);
  writeFileSync(path, body);
  const at = Date.now() / 1000 - ageS;
  utimesSync(path, at, at);
  return path;
}

describe("listShelf", () => {
  it("is empty when nothing was made yet (no shelf folder)", async () => {
    expect((await readShelf(workspace)).items).toEqual([]);
  });

  it("lists files newest first with kind, title, size and time", async () => {
    put("notes.md", "---\ntitle: x\n---\n\nIntro\n# Weekly report\n\ntext", 30);
    put("tool.html", "<!doctype html><html><head><title> Tip &amp; split\n calculator </title></head></html>", 10);
    put("plain.txt", "hello", 20);
    put("deck.pptx", "PK", 40);
    put("data.bin", "x", 50);
    const items = (await readShelf(workspace)).items;
    expect(items.map((i) => i.name)).toEqual(["tool.html", "plain.txt", "notes.md", "deck.pptx", "data.bin"]);
    expect(items[0]).toMatchObject({ kind: "page", title: "Tip & split calculator", size: expect.any(Number) });
    expect(items[2]).toMatchObject({ kind: "markdown", title: "Weekly report" });
    expect(items[1]).toMatchObject({ kind: "text", title: "plain.txt", size: 5 });
    expect(items[3]).toMatchObject({ kind: "slides", title: "deck.pptx" });
    expect(items[4]).toMatchObject({ kind: "file" });
    // The file's own time, in ms: read back from it, not from the clock the test runs on.
    expect(items[0].updatedAt).toBe(Math.round(statSync(join(shelf, "tool.html")).mtimeMs));
  });

  it("falls back to the file name without a title", async () => {
    put("a.html", "<p>no title</p>");
    put("b.md", "no heading\n## only h2");
    expect((await readShelf(workspace)).items.map((i) => i.title).sort()).toEqual(["a.html", "b.md"]);
  });

  it("leaves out of the top dot files, folders, links, hard links and names outside the pattern", async () => {
    put("kept.md", "# Kept");
    put(".hidden.md", "# Hidden");
    mkdirSync(join(shelf, "folder"));
    writeFileSync(join(shelf, "folder", "inner.md"), "# Inner");
    symlinkSync(join(workspace, "memory", "private", "secret.md"), join(shelf, "link.md"));
    linkSync(join(workspace, "memory", "private", "secret.md"), join(shelf, "hard.md"));
    put(" leading-space.md", "# Space");
    put("evil\u202egpj.md", "# Bidi");
    expect((await readShelf(workspace)).items.map((i) => i.name)).toEqual(["kept.md"]);
  });

  it("leaves out a file too large to serve", async () => {
    put("small.md", "# Small");
    truncateSync(put("huge.pdf", ""), MAX_SHELF_FILE_BYTES + 1);
    expect((await readShelf(workspace)).items.map((i) => i.name)).toEqual(["small.md"]);
  });

  it("takes the names people write: other scripts, dashes, quotes, emoji", async () => {
    put("周报 12月.md", "# 十二月周报", 30);
    put("Quarterly report — December.pdf", "%PDF", 20);
    put("Mom's \"plan\" 🎉.html", "<title>Plan</title>", 10);
    expect((await readShelf(workspace)).items.map((i) => i.name)).toEqual(["Mom's \"plan\" 🎉.html", "Quarterly report — December.pdf", "周报 12月.md"]);
    expect((await readShelf(workspace)).items[2]).toMatchObject({ title: "十二月周报" });
  });

  it("refuses (never shows empty) a shelf that is there but cannot be read", async () => {
    mkdirSync(join(root, "elsewhere"));
    symlinkSync(join(root, "elsewhere"), shelf);
    await expect(readShelf(workspace)).rejects.toThrow(ShelfUnreadableError);
    rmSync(shelf);
    writeFileSync(shelf, "a file");
    await expect(readShelf(workspace)).rejects.toThrow(ShelfUnreadableError);
    rmSync(shelf);
    if (process.getuid?.() !== 0) {
      put("x.md", "# x");
      chmodSync(shelf, 0o000);
      await expect(readShelf(workspace)).rejects.toThrow(ShelfUnreadableError);
    }
  });

  it("knows kinds by extension, case-insensitively", () => {
    expect(["a.HTML", "a.htm", "a.md", "a.pdf", "a.PNG", "a.key", "a.docx", "a.csv", "a.MOV", "a.webm", "a.zip", "README"].map(shelfKind))
      .toEqual(["page", "page", "markdown", "pdf", "image", "slides", "document", "spreadsheet", "video", "video", "file", "file"]);
  });

  it("decodes entities in titles and ignores headings deeper than #", () => {
    expect(titleOf("<title>&lt;b&gt; &#x4e2d;&#25991;</title>", "page")).toBe("<b> 中文");
    expect(titleOf("## Two\n# One ##", "markdown")).toBe("One");
    expect(titleOf("<title>   </title>", "page")).toBeUndefined();
  });
});

describe("the Shelf routes", () => {
  let web: WebService;
  let channel: WebChannel;
  beforeEach(async () => {
    const assetsDir = join(root, "web-assets");
    mkdirSync(assetsDir);
    writeFileSync(join(assetsDir, "index.html"), "<!doctype html>");
    const owner = { name: "owner", telegram: ["1"], imessage: [] as string[] };
    channel = new WebChannel(owner); channel.onMessage(async () => true);
    web = await startWebService({ assetsDir, data: new WebData({ sessionsDir: join(root, "sessions"), sdkSessionsDir: join(root, "sdk"), owner, workspaceDir: workspace }),
      subscribe: (fn) => channel.events.subscribe(fn), rpc: channelRpc(channel) });
  });
  afterEach(async () => { await web?.close(); await channel?.stop(); });

  const file = (name: string, headers: Record<string, string | undefined> = {}) => web.get(`/api/v1/shelf/file?name=${encodeURIComponent(name)}`, headers);
  /** What a browser sends for the page's own <iframe src>: a same-origin navigation, no API header. */
  const IFRAME = { "x-tomo-request": undefined, "sec-fetch-site": "same-origin", "sec-fetch-dest": "iframe", "sec-fetch-mode": "navigate" };

  it("lists the shelf, and needs the login and API headers", async () => {
    put("one.md", "# One");
    const ok = await web.get("/api/v1/shelf");
    expect(ok.status).toBe(200);
    expect(ok.json<WebShelf>().items).toMatchObject([{ name: "one.md", kind: "markdown", title: "One", size: 5 }]);
    expect((await web.get("/api/v1/shelf", { cookie: undefined })).status).toBe(401);
    expect((await web.get("/api/v1/shelf", { "x-tomo-request": undefined })).status).toBe(403);
  });

  it("answers an unreadable shelf with an error, not an empty list", async () => {
    writeFileSync(shelf, "not a folder");
    const response = await web.get("/api/v1/shelf");
    expect(response.status).toBe(503);
    expect(response.json()).toEqual({ error: "shelf_unreadable" });
  });

  it("serves a file to a fetch as a sandboxed download, Unicode name included", async () => {
    put("周报.md", "# 周报\nbody");
    const response = await file("周报.md");
    expect(response.status).toBe(200);
    expect(response.text).toBe("# 周报\nbody");
    expect(response.headers["content-type"]).toBe("application/octet-stream");
    expect(response.headers["content-security-policy"]).toBe("sandbox; default-src 'none'");
    expect(response.headers["content-disposition"]).toBe(contentDisposition("周报.md"));
    expect(contentDisposition("周报 (v2).md")).toBe("attachment; filename=\"__ (v2).md\"; filename*=UTF-8''%E5%91%A8%E6%8A%A5%20%28v2%29.md");
  });

  it("serves an .html file to the page's iframe as a sandboxed page with no network", async () => {
    put("tool.html", "<title>T</title><script>1</script>");
    const response = await file("tool.html", IFRAME);
    expect(response.status).toBe(200);
    expect(response.text).toContain("<script>1</script>");
    expect(response.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(response.headers["content-disposition"]).toBeUndefined();
    // Word for word: a change to it is a change to the page's sandbox, and should be seen.
    expect(response.headers["content-security-policy"]).toBe("sandbox allow-scripts allow-forms allow-modals; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; "
      + `img-src data: blob:; media-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors ${web.base}`);
    const csp = String(response.headers["content-security-policy"]);
    for (const absent of ["allow-same-origin", "allow-popups", "allow-top-navigation", "'self'", "unsafe-eval"]) expect(csp).not.toContain(absent);
  });

  it("gives the selection script to the Shelf's own frame alone: a download and any other frame get the file's bytes, and no header differs", async () => {
    const page = Buffer.from("<!doctype html><html><head><title>T</title></head><body>caf\u00e9 \u6837\u5b50</body></html>");
    put("tool.html", page);
    const get = (query: string, headers: Record<string, string | undefined> = {}) => web.get(`/api/v1/shelf/file?name=tool.html${query}`, headers);
    const framed = await get("&selection=1", IFRAME), plain = await get("", IFRAME);
    expect(framed.text).toBe(Buffer.concat(withSelectionScript(page)).toString());
    expect(framed.text).toContain("tomo-shelf-selection");
    for (const response of [plain, await get(""), await get("&selection=1")]) expect(response.text).toBe(page.toString());
    expect(framed.headers["content-security-policy"]).toBe(plain.headers["content-security-policy"]);
    expect(framed.headers["content-length"]).toBe(String(Buffer.byteLength(framed.text)));
  });

  it("serves the page's iframe only same-origin, as a navigation, and only for .html", async () => {
    put("tool.html", "<title>T</title>");
    put("notes.md", "# Notes");
    // A sandboxed page navigating itself (opaque origin) is cross-site; a hostile site is too.
    expect((await file("tool.html", { ...IFRAME, "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await file("tool.html", { ...IFRAME, "sec-fetch-site": undefined })).status).toBe(403);
    expect((await file("tool.html", { ...IFRAME, "sec-fetch-mode": "no-cors" })).status).toBe(403);
    expect((await file("tool.html", { ...IFRAME, cookie: undefined })).status).toBe(401);
    // Anything but .html is never rendered.
    expect((await file("notes.md", IFRAME)).status).toBe(404);
    // Without the iframe exemption the API header is required as everywhere.
    expect((await file("tool.html", { "x-tomo-request": undefined, "sec-fetch-dest": "document" })).status).toBe(403);
    expect((await file("tool.html", { "x-tomo-request": undefined })).status).toBe(403);
  });

  const pdf = (name: string, headers: Record<string, string | undefined> = IFRAME) => web.get(`/api/v1/shelf/pdf?name=${encodeURIComponent(name)}`, headers);
  const PDF = "%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n";

  it("serves a real PDF to the page's iframe for the browser's viewer: inline, application/pdf, nosniff, no sandbox", async () => {
    put("报告 (v2).pdf", PDF);
    const response = await pdf("报告 (v2).pdf");
    expect(response.status).toBe(200);
    expect(response.text).toBe(PDF);
    expect(response.headers["content-type"]).toBe("application/pdf");
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(response.headers["content-disposition"]).toBe(contentDisposition("报告 (v2).pdf", "inline"));
    expect(String(response.headers["content-disposition"])).toMatch(/^inline; /);
    expect(response.headers["cache-control"]).toBe("no-store");
    // Word for word: sandboxed (Chrome's and Firefox's viewers accept it), nothing allowed to load or run, framed only by the app.
    expect(response.headers["content-security-policy"]).toBe(`sandbox; default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors ${web.base}`);
    expect(response.headers["content-security-policy"]).toBe(shelfPdfCsp(web.base));
    // Safari's viewer shows nothing sandboxed: for it alone the same, without the sandbox.
    const webkit = await web.get(`/api/v1/shelf/pdf?name=${encodeURIComponent("报告 (v2).pdf")}&viewer=webkit`, IFRAME);
    expect(webkit.status).toBe(200);
    expect(webkit.headers["content-type"]).toBe("application/pdf");
    expect(webkit.headers["content-security-policy"]).toBe(`default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors ${web.base}`);
  });

  it("never serves anything but a real PDF in the app's origin: an HTML file named .pdf is refused", async () => {
    const html = "<!doctype html><script>fetch('/api/v1/bootstrap')</script>";
    put("evil.pdf", html);
    put("leading-space.pdf", ` ${PDF}`);
    put("bom.pdf", `\uFEFF${PDF}`);
    put("short.pdf", "%PDF");
    put("empty.pdf", "");
    put("page.html", html);
    put("real-but-named.txt", PDF);
    put("upper.PDF", PDF);
    for (const name of ["evil.pdf", "leading-space.pdf", "bom.pdf", "short.pdf", "empty.pdf", "page.html", "real-but-named.txt"]) {
      for (const query of ["", "&viewer=webkit"]) {
        const response = await web.get(`/api/v1/shelf/pdf?name=${encodeURIComponent(name)}${query}`, IFRAME);
        expect({ name, query, status: response.status, type: response.headers["content-type"], text: response.text })
          .toEqual({ name, query, status: 404, type: "application/json; charset=utf-8", text: JSON.stringify({ error: "shelf_file_not_found" }) });
      }
      // The page's own check before it frames one says the same.
      expect((await pdf(name, {})).status).toBe(404);
    }
    // The extension's case does not matter; the bytes do.
    expect((await pdf("upper.PDF")).status).toBe(200);
    // The renamed page is still there as a sandboxed download, as before.
    const download = await file("evil.pdf");
    expect(download.headers["content-type"]).toBe("application/octet-stream");
    expect(download.headers["content-security-policy"]).toBe("sandbox; default-src 'none'");
    expect(isPdfBytes(Buffer.from(PDF))).toBe(true);
    expect(isPdfBytes(Buffer.from(html))).toBe(false);
  });

  it("serves the PDF route only to a same-origin iframe of the logged-in app", async () => {
    put("doc.pdf", PDF);
    expect((await pdf("doc.pdf", { ...IFRAME, cookie: undefined })).status).toBe(401);
    expect((await pdf("doc.pdf", { ...IFRAME, "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await pdf("doc.pdf", { ...IFRAME, "sec-fetch-site": "same-site" })).status).toBe(403);
    expect((await pdf("doc.pdf", { ...IFRAME, "sec-fetch-site": undefined })).status).toBe(403);
    expect((await pdf("doc.pdf", { ...IFRAME, "sec-fetch-mode": "no-cors" })).status).toBe(403);
    // A top-level visit (a new tab, a link from elsewhere) is not an iframe: refused like any API read without the header.
    expect((await pdf("doc.pdf", { "x-tomo-request": undefined, "sec-fetch-dest": "document", "sec-fetch-mode": "navigate", "sec-fetch-site": "same-origin" })).status).toBe(403);
    // The page's own fetch only learns that there is a PDF to frame, never its bytes (those come from /shelf/file).
    const check = await pdf("doc.pdf", {});
    expect({ status: check.status, text: check.text }).toEqual({ status: 204, text: "" });
    expect((await pdf("doc.pdf")).status).toBe(200);
  });

  it("refuses traversal and links on the PDF route with the same 404", async () => {
    const secret = join(workspace, "memory", "private", "secret.pdf");
    mkdirSync(join(workspace, "memory", "private"), { recursive: true });
    writeFileSync(secret, PDF);
    put("ok.pdf", PDF);
    symlinkSync(secret, join(shelf, "link.pdf"));
    linkSync(secret, join(shelf, "hard.pdf"));
    mkdirSync(join(shelf, "folder", "deeper"), { recursive: true });
    writeFileSync(join(shelf, "folder", "deeper", "inner.pdf"), PDF);
    symlinkSync(secret, join(shelf, "folder", "link.pdf"));
    symlinkSync(join(workspace, "memory", "private"), join(shelf, "linked"));
    for (const name of ["../memory/private/secret.pdf", "link.pdf", "hard.pdf", "folder/deeper/inner.pdf", "folder/link.pdf", "linked/secret.pdf", "folder/../ok.pdf", ".hidden.pdf", "missing.pdf", "", "/etc/passwd", "ok.pdf\u0000"]) {
      const response = await pdf(name);
      expect({ name, status: response.status }).toEqual({ name, status: 404 });
    }
    expect((await pdf("ok.pdf")).status).toBe(200);
  });

  /** What a browser sends for the page's own <video src>: a same-origin media read, no API header. */
  const VIDEO = { "x-tomo-request": undefined, "sec-fetch-site": "same-origin", "sec-fetch-dest": "video", "sec-fetch-mode": "no-cors" };
  const video = (name: string, headers: Record<string, string | undefined> = VIDEO) => web.get(`/api/v1/shelf/video?name=${encodeURIComponent(name)}`, headers);
  const MP4 = "\u0000\u0000\u0000\u0018ftypmp42-0123456789abcdefghij";

  it("serves a shelf video to the page's <video> whole, with Accept-Ranges, as a video type that is never sniffed", async () => {
    put("演练 demo.mp4", MP4);
    const response = await video("演练 demo.mp4");
    expect(response.status).toBe(200);
    expect(response.text).toBe(MP4);
    expect(response.headers).toMatchObject({ "content-type": "video/mp4", "content-length": String(MP4.length), "accept-ranges": "bytes",
      "x-content-type-options": "nosniff", "cache-control": "no-store", "content-security-policy": "sandbox; default-src 'none'",
      "content-disposition": contentDisposition("演练 demo.mp4", "inline") });
    put("clip.mov", MP4); put("clip.m4v", MP4); put("clip.webm", MP4);
    expect((await video("clip.mov")).headers["content-type"]).toBe("video/quicktime");
    expect((await video("clip.m4v")).headers["content-type"]).toBe("video/mp4");
    expect((await video("clip.webm")).headers["content-type"]).toBe("video/webm");
  });

  it("serves the byte range a player asks for (206), and says when it cannot (416)", async () => {
    put("demo.mp4", MP4);
    const total = MP4.length;
    const middle = await video("demo.mp4", { ...VIDEO, range: "bytes=4-11" });
    expect(middle.status).toBe(206);
    expect(middle.text).toBe(MP4.slice(4, 12));
    expect(middle.headers).toMatchObject({ "content-range": `bytes 4-11/${total}`, "content-length": "8", "accept-ranges": "bytes", "content-type": "video/mp4" });
    const open = await video("demo.mp4", { ...VIDEO, range: "bytes=10-" });
    expect({ status: open.status, text: open.text, range: open.headers["content-range"] }).toEqual({ status: 206, text: MP4.slice(10), range: `bytes 10-${total - 1}/${total}` });
    const tail = await video("demo.mp4", { ...VIDEO, range: "bytes=-5" });
    expect({ status: tail.status, text: tail.text }).toEqual({ status: 206, text: MP4.slice(-5) });
    // An end past the file is cut to it.
    const past = await video("demo.mp4", { ...VIDEO, range: `bytes=0-${total + 100}` });
    expect({ status: past.status, text: past.text, range: past.headers["content-range"] }).toEqual({ status: 206, text: MP4, range: `bytes 0-${total - 1}/${total}` });
    for (const range of [`bytes=${total}-`, `bytes=${total + 5}-${total + 9}`, "bytes=-0", "bytes=9-3"]) {
      const response = await video("demo.mp4", { ...VIDEO, range });
      expect({ range, status: response.status, text: response.text, contentRange: response.headers["content-range"] })
        .toEqual({ range, status: 416, text: "", contentRange: `bytes */${total}` });
    }
    // What is not one byte range is read as none: the whole file.
    for (const range of ["bytes=0-1,4-5", "items=0-1", "bytes=a-b"]) {
      const response = await video("demo.mp4", { ...VIDEO, range });
      expect({ range, status: response.status, text: response.text }).toEqual({ range, status: 200, text: MP4 });
    }
  });

  it("serves the video route only to the logged-in app's own <video> or fetch", async () => {
    put("demo.mp4", MP4);
    expect((await video("demo.mp4", { ...VIDEO, cookie: undefined })).status).toBe(401);
    expect((await video("demo.mp4", { ...VIDEO, "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await video("demo.mp4", { ...VIDEO, "sec-fetch-site": "same-site" })).status).toBe(403);
    expect((await video("demo.mp4", { ...VIDEO, "sec-fetch-site": undefined })).status).toBe(403);
    // A top-level visit, a frame or an image is not the page's <video>: refused like any API read without the header.
    for (const dest of ["document", "iframe", "image", undefined]) {
      expect((await video("demo.mp4", { ...VIDEO, "sec-fetch-dest": dest, "sec-fetch-mode": dest === "document" || dest === "iframe" ? "navigate" : "no-cors" })).status).toBe(403);
    }
    // The page's own fetch (with the header) reads it too.
    expect((await video("demo.mp4", {})).status).toBe(200);
  });

  it("refuses on the video route anything not named a video, traversal and links with the same 404", async () => {
    const secret = join(workspace, "memory", "private", "secret.mp4");
    writeFileSync(secret, MP4);
    put("ok.mp4", MP4);
    put("page.html", "<script>alert(1)</script>");
    put("notes.md", "# notes");
    symlinkSync(secret, join(shelf, "link.mp4"));
    linkSync(secret, join(shelf, "hard.mp4"));
    mkdirSync(join(shelf, "folder", "deeper"), { recursive: true });
    writeFileSync(join(shelf, "folder", "deeper", "inner.mp4"), MP4);
    writeFileSync(join(shelf, "folder", "fine.mp4"), MP4);
    symlinkSync(secret, join(shelf, "folder", "link.mp4"));
    symlinkSync(join(workspace, "memory", "private"), join(shelf, "linked"));
    for (const name of ["page.html", "notes.md", "../memory/private/secret.mp4", "link.mp4", "hard.mp4", "folder/deeper/inner.mp4", "folder/link.mp4", "linked/secret.mp4",
      "folder/../ok.mp4", ".hidden.mp4", "missing.mp4", "", "/etc/passwd", "ok.mp4\u0000"]) {
      const response = await video(name, { ...VIDEO, range: "bytes=0-1" });
      expect({ name, status: response.status }).toEqual({ name, status: 404 });
    }
    expect((await video("ok.mp4")).status).toBe(200);
    expect((await video("folder/fine.mp4")).status).toBe(200);
  });

  it("the app's own CSP may frame same-origin pages and is never framed itself", () => {
    const csp = securityHeaders["content-security-policy"];
    expect(csp).toContain("frame-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
  });

  it("refuses traversal, links, hard links, folders, dot files and oversized files with one 404", async () => {
    put("ok.md", "# ok");
    const secret = join(workspace, "memory", "private", "secret.md");
    symlinkSync(secret, join(shelf, "link.md"));
    linkSync(secret, join(shelf, "hard.md"));
    mkdirSync(join(shelf, "folder", "deeper"), { recursive: true });
    writeFileSync(join(shelf, "folder", "deeper", "inner.md"), "INNER");
    put(".hidden.md", "HIDDEN");
    const big = put("big.bin", "");
    truncateSync(big, MAX_SHELF_FILE_BYTES + 1);
    const names = ["../memory/private/secret.md", "..", "folder/deeper/inner.md", "folder", "link.md", "hard.md", ".hidden.md", "big.bin", "missing.md", "", "ok.md\u0000", "/etc/passwd", "a\\b.md"];
    for (const name of names) {
      const response = await file(name);
      expect({ name, status: response.status, text: response.text }).toEqual({ name, status: 404, text: JSON.stringify({ error: "shelf_file_not_found" }) });
    }
    for (const name of ["link.md", "hard.md", "../memory/private/secret.md"]) {
      expect((await file(name, IFRAME)).status).toBe(404);
    }
    expect((await file("ok.md")).status).toBe(200);
  });

  it("refuses a shelf folder that is a link to somewhere else", async () => {
    mkdirSync(join(root, "elsewhere"));
    writeFileSync(join(root, "elsewhere", "x.md"), "ELSEWHERE");
    symlinkSync(join(root, "elsewhere"), shelf);
    expect((await file("x.md")).status).toBe(404);
    expect((await web.get("/api/v1/shelf")).status).toBe(503);
  });

  it("lists folders with their files, and serves a file in a folder by its path", async () => {
    put("top.md", "# Top");
    mkdirSync(join(shelf, "Reports"));
    writeFileSync(join(shelf, "Reports", "q3.html"), "<title>Q3</title>");
    mkdirSync(join(shelf, "Empty"));
    const listing = (await web.get("/api/v1/shelf")).json<WebShelf>();
    expect(listing.items.map((i) => i.name)).toEqual(["top.md"]);
    expect(listing.folders).toMatchObject([
      { name: "Reports", count: 1, updatedAt: expect.any(Number), items: [{ name: "q3.html", folder: "Reports", kind: "page", title: "Q3" }] },
      { name: "Empty", count: 0, items: [] },
    ]);
    expect(listing.folders[1]).not.toHaveProperty("updatedAt");
    const download = await file("Reports/q3.html");
    expect(download.status).toBe(200);
    expect(download.text).toBe("<title>Q3</title>");
    // The download is named for the file, not its path.
    expect(download.headers["content-disposition"]).toBe(contentDisposition("q3.html"));
    const page = await file("Reports/q3.html", IFRAME);
    expect(page.status).toBe(200);
    expect(page.headers["content-type"]).toBe("text/html; charset=utf-8");
    writeFileSync(join(shelf, "Reports", "r.pdf"), PDF);
    expect((await pdf("Reports/r.pdf")).status).toBe(200);
    expect((await pdf("Reports/r.pdf", {})).status).toBe(204);
  });

  it("refuses every path that is not `<name>` or `<folder>/<name>` inside the shelf, encoded or not, with one 404", async () => {
    const secret = join(workspace, "memory", "private", "secret.md");
    put("ok.md", "# ok");
    mkdirSync(join(shelf, "folder", "deeper"), { recursive: true });
    writeFileSync(join(shelf, "folder", "inner.md"), "INNER");
    writeFileSync(join(shelf, "folder", "deeper", "x.md"), "DEEP");
    mkdirSync(join(shelf, ".dot"));
    writeFileSync(join(shelf, ".dot", "x.md"), "DOT");
    writeFileSync(join(shelf, "folder", ".hidden.md"), "HIDDEN");
    const raw = (query: string) => web.get(`/api/v1/shelf/file?name=${query}`);
    const encoded = ["..%2Fmemory%2Fprivate%2Fsecret.md", "%2e%2e%2fmemory%2fprivate%2fsecret.md", "folder%2F%2E%2E%2Fok.md", "%2e%2e", "folder%2f..%2f..%2fmemory%2fprivate%2fsecret.md",
      "%252e%252e%252fmemory%252fprivate%252fsecret.md", "folder%5Cinner.md", "folder%2Finner.md%00", "%2Fetc%2Fpasswd", encodeURIComponent(join(shelf, "folder", "inner.md"))];
    for (const query of encoded) {
      const response = await raw(query);
      expect({ query, status: response.status, text: response.text }).toEqual({ query, status: 404, text: JSON.stringify({ error: "shelf_file_not_found" }) });
    }
    const paths = ["folder/../ok.md", "folder/..", "folder/.", "./ok.md", "folder/deeper/x.md", "folder/deeper", "folder/", "/folder/inner.md", "folder//inner.md",
      ".dot/x.md", "folder/.hidden.md", "folder\\inner.md", "folder/inner.md\u0000", "folder\u0000/inner.md", secret, join(shelf, "ok.md"), "C:\\x.md", "folder/inner.md/"];
    for (const name of paths) {
      const response = await file(name);
      expect({ name, status: response.status }).toEqual({ name, status: 404 });
    }
    expect((await file("folder/inner.md")).text).toBe("INNER");
    expect((await file("ok.md")).text).toBe("# ok");
  });

  it("serves a PDF in a folder inline under its own name, and refuses one that is not a PDF", async () => {
    mkdirSync(join(shelf, "旅行 #1"), { recursive: true });
    writeFileSync(join(shelf, "旅行 #1", "rail pass.pdf"), PDF);
    writeFileSync(join(shelf, "旅行 #1", "fake.pdf"), "<!doctype html><script>fetch('/api/v1/bootstrap')</script>");
    const real = await pdf("旅行 #1/rail pass.pdf");
    expect(real.status).toBe(200);
    expect(real.headers["content-type"]).toBe("application/pdf");
    expect(real.headers["content-disposition"]).toBe(contentDisposition("rail pass.pdf", "inline"));
    expect(real.headers["content-security-policy"]).toBe(shelfPdfCsp(web.base));
    const download = await file("旅行 #1/rail pass.pdf");
    expect(download.headers["content-disposition"]).toBe(contentDisposition("rail pass.pdf"));
    for (const query of ["", "&viewer=webkit"]) {
      const fake = await web.get(`/api/v1/shelf/pdf?name=${encodeURIComponent("旅行 #1/fake.pdf")}${query}`, IFRAME);
      expect({ query, status: fake.status, type: fake.headers["content-type"] }).toEqual({ query, status: 404, type: "application/json; charset=utf-8" });
    }
    expect((await pdf("旅行 #1/fake.pdf", {})).status).toBe(404);
    // Still a sandboxed download, as at the top.
    expect((await file("旅行 #1/fake.pdf")).headers["content-security-policy"]).toBe("sandbox; default-src 'none'");
  });

  it("says when a listing limit cut something", async () => {
    put("a.md", "# A");
    expect((await web.get("/api/v1/shelf")).json<WebShelf>()).not.toHaveProperty("truncated");
    for (let i = 0; i < 501; i++) writeFileSync(join(shelf, `n${i}.txt`), "x");
    const listing = (await web.get("/api/v1/shelf")).json<WebShelf>();
    expect(listing.items).toHaveLength(500);
    expect(listing.truncated).toBe(true);
  });

  it("refuses a folder that is a link, and a link in a folder, to outside or inside the shelf", async () => {
    const secret = join(workspace, "memory", "private", "secret.md");
    mkdirSync(join(shelf, "real"), { recursive: true });
    writeFileSync(join(shelf, "real", "a.md"), "# A");
    symlinkSync(join(workspace, "memory", "private"), join(shelf, "outside"));
    symlinkSync(join(shelf, "real"), join(shelf, "alias"));
    symlinkSync(secret, join(shelf, "real", "link.md"));
    symlinkSync(join(shelf, "real", "a.md"), join(shelf, "real", "inner-link.md"));
    linkSync(secret, join(shelf, "real", "hard.md"));
    for (const name of ["outside/secret.md", "alias/a.md", "real/link.md", "real/inner-link.md", "real/hard.md"]) {
      expect({ name, status: (await file(name)).status }).toEqual({ name, status: 404 });
      expect({ name, status: (await file(name, IFRAME)).status }).toEqual({ name, status: 404 });
    }
    const listing = (await web.get("/api/v1/shelf")).json<WebShelf>();
    expect(listing.folders.map((f) => [f.name, f.items.map((i) => i.name)])).toEqual([["real", ["a.md"]]]);
    expect((await file("real/a.md")).status).toBe(200);
  });
});

describe("shelf folders", () => {
  it("lists one level of folders: newest first, counts, the newest file's time; deeper, dot, linked and unreadable folders not shown", async () => {
    put("top.md", "# Top", 5);
    mkdirSync(join(shelf, "Old"));
    writeFileSync(join(shelf, "Old", "a.md"), "# A");
    utimesSync(join(shelf, "Old", "a.md"), Date.now() / 1000 - 100, Date.now() / 1000 - 100);
    mkdirSync(join(shelf, "New", "deeper"), { recursive: true });
    writeFileSync(join(shelf, "New", "deeper", "x.md"), "# Deep");
    writeFileSync(join(shelf, "New", "b.txt"), "b");
    writeFileSync(join(shelf, "New", "c.html"), "<title>C</title>");
    utimesSync(join(shelf, "New", "b.txt"), Date.now() / 1000 - 30, Date.now() / 1000 - 30);
    utimesSync(join(shelf, "New", "c.html"), Date.now() / 1000 - 10, Date.now() / 1000 - 10);
    writeFileSync(join(shelf, "New", ".hidden.md"), "# Hidden");
    mkdirSync(join(shelf, "Empty"));
    mkdirSync(join(shelf, ".dot"));
    writeFileSync(join(shelf, ".dot", "x.md"), "# Dot");
    mkdirSync(join(root, "elsewhere"));
    writeFileSync(join(root, "elsewhere", "x.md"), "# Elsewhere");
    symlinkSync(join(root, "elsewhere"), join(shelf, "Linked"));
    // Root reads a folder whatever its mode: there the unreadable case cannot be made.
    const asRoot = process.getuid?.() === 0;
    if (!asRoot) {
      mkdirSync(join(shelf, "Locked"));
      writeFileSync(join(shelf, "Locked", "x.md"), "# Locked");
      chmodSync(join(shelf, "Locked"), 0);
    }
    try {
      const { items, folders } = await readShelf(workspace);
      expect(items.map((i) => i.name)).toEqual(["top.md"]);
      expect(items[0]).not.toHaveProperty("folder");
      expect(folders.map((f) => f.name)).toEqual(["New", "Old", "Empty"]);
      expect(folders[0]).toMatchObject({ count: 2, items: [{ name: "c.html", folder: "New", title: "C" }, { name: "b.txt", folder: "New" }] });
      expect(folders[0].updatedAt).toBe(Math.round(statSync(join(shelf, "New", "c.html")).mtimeMs));
      expect(folders[2]).toEqual({ name: "Empty", count: 0, items: [] });
      expect((await readShelf(workspace)).items).toEqual(items);
    } finally { if (!asRoot) chmodSync(join(shelf, "Locked"), 0o755); }
  });

  it("takes a path only as `<name>` or `<folder>/<name>`", () => {
    expect(parseShelfPath("a.md")).toEqual({ name: "a.md" });
    expect(parseShelfPath("周报/a b.md")).toEqual({ folder: "周报", name: "a b.md" });
    for (const bad of ["", "/", "a/", "/a", "a//b", "a/b/c", "..", "../a", "a/..", ".a/b", "a/.b", "a\\b", "a\u0000/b", "a/b\u0000", "C:\\a"]) {
      expect({ bad, parsed: parseShelfPath(bad) }).toEqual({ bad, parsed: undefined });
    }
    expect(shelfPath({ name: "a.md" })).toBe("a.md");
    expect(shelfPath({ name: "a.md", folder: "F" })).toBe("F/a.md");
  });
});

describe("reading the shelf without holding the process", () => {
  it("does not block: other work runs while a listing is read", async () => {
    put("a.md", "# A");
    mkdirSync(join(shelf, "F"));
    writeFileSync(join(shelf, "F", "b.md"), "# B");
    let ran = false;
    setImmediate(() => { ran = true; });
    const reading = readShelf(workspace);
    expect(ran).toBe(false);
    await reading;
    expect(ran).toBe(true);
  });

  it("looks at no more directory entries than its budget, and says it cut", async () => {
    for (let i = 0; i < 4; i++) put(`top${i}.md`, "# t", i);
    mkdirSync(join(shelf, "F"));
    for (let i = 0; i < 6; i++) writeFileSync(join(shelf, "F", `f${i}.md`), "# f");
    // 5 top entries (4 files and the folder), then 3 of the folder's 6.
    const cut = await readShelf(workspace, { scanned: 8 });
    expect(cut.truncated).toBe(true);
    expect(cut.items.length + cut.folders.reduce((n, f) => n + f.count, 0)).toBe(7);
    expect(cut.folders[0]).toMatchObject({ name: "F", count: 3, truncated: true });
    // Spent on the top alone: the folder is not listed as an empty shell, it is left out.
    const spent = await readShelf(workspace, { scanned: 5 });
    expect(spent.items).toHaveLength(4);
    expect(spent.folders).toEqual([]);
    expect(spent.truncated).toBe(true);
    const whole = await readShelf(workspace, { scanned: 11 });
    expect(whole).not.toHaveProperty("truncated");
    expect(whole.folders[0].count).toBe(6);
  });

  it("lists no more items than its budget in all, top first, and says it cut", async () => {
    for (let i = 0; i < 3; i++) put(`top${i}.md`, "# t");
    mkdirSync(join(shelf, "F"));
    for (let i = 0; i < 3; i++) writeFileSync(join(shelf, "F", `f${i}.md`), "# f");
    const cut = await readShelf(workspace, { listed: 4 });
    expect(cut.items).toHaveLength(3);
    expect(cut.folders[0]).toMatchObject({ count: 3 });
    expect(cut.folders[0].items).toHaveLength(1);
    expect(cut.folders[0].truncated).toBe(true);
    expect(cut.truncated).toBe(true);
    // A folder listed whole says nothing.
    const whole = await readShelf(workspace, { listed: 6 });
    expect(whole.folders[0]).not.toHaveProperty("truncated");
  });

  it("leaves out a folder swapped for another directory while it was read", async () => {
    mkdirSync(join(shelf, "F"), { recursive: true });
    writeFileSync(join(shelf, "F", "mine.md"), "# Mine");
    mkdirSync(join(shelf, "Other"));
    writeFileSync(join(shelf, "Other", "theirs.md"), "# Theirs");
    let swapped = false;
    const listing = await readShelf(workspace, {
      afterFolderRead: (path) => {
        if (swapped || !path.endsWith(`${"/"}F`)) return;
        swapped = true;
        // Same name, same real path, another directory: only its inode tells.
        renameSync(join(shelf, "F"), join(root, "F-gone"));
        mkdirSync(join(shelf, "F"));
        writeFileSync(join(shelf, "F", "new.md"), "# New");
      },
    });
    expect(swapped).toBe(true);
    expect(listing.folders.map((f) => f.name)).toEqual(["Other"]);
  });
});
