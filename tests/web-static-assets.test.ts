import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { request, type IncomingMessage } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { WebData } from "../src/web/data.js";
import { CompressedAssets, localizeIndexHtml, pickEncoding } from "../src/web/static-assets.js";
import { API_HEADERS, startWebService, type WebService } from "./helpers/web-http.js";

/** The packaged page and bundle as the web process serves them (src/web/static-assets.ts). */
let root: string;
let web: WebService;
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "tomo-web-assets-"));
  mkdirSync(join(root, "assets", "assets"), { recursive: true });
  writeFileSync(join(root, "assets", "index.html"), "<!doctype html><title>Tomo</title>");
  for (const icon of ["favicon.svg", "manifest.webmanifest", "theme-init.js"]) writeFileSync(join(root, "assets", icon), icon);
  writeFileSync(join(root, "assets", "assets", "app-test.js"), "export {};");
  web = await startWebService({ assetsDir: join(root, "assets"), data: new WebData({ sessionsDir: join(root, "sessions"), sdkSessionsDir: join(root, "sdk") }),
    rpc: async () => ({ snapshot: {}, replay: null }) });
});
afterEach(async () => { await web?.close(); rmSync(root, { recursive: true, force: true }); });

describe("static assets", () => {
  it("answers 404, not 503, for a chunk that is gone", async () => {
    expect((await web.get("/assets/study-gone.js")).status).toBe(404);
  });
  it("falls back to the kept copy of an earlier bundle, for hashed names only and never through a link", async () => {
    const kept = join(root, "kept"); mkdirSync(kept);
    await web.close();
    web = await startWebService({ assetsDir: join(root, "assets"), keptAssetsDir: kept, data: new WebData({ sessionsDir: join(root, "sessions"), sdkSessionsDir: join(root, "sdk") }),
      rpc: async () => ({ snapshot: {}, replay: null }) });
    writeFileSync(join(kept, "study-old.js"), "export const old = 1;");
    writeFileSync(join(kept, "current.json"), "[]");
    writeFileSync(join(root, "secret.js"), "secret"); symlinkSync(join(root, "secret.js"), join(kept, "link-1.js"));
    const old = await web.get("/assets/study-old.js");
    expect([old.status, old.text, old.headers["cache-control"]]).toEqual([200, "export const old = 1;", "public, max-age=31536000, immutable"]);
    // What the package has wins.
    writeFileSync(join(kept, "app-test.js"), "not this");
    expect((await web.get("/assets/app-test.js")).text).toBe("export {};");
    for (const path of ["/assets/link-1.js", "/assets/current.json", "/study-old.js", "/current.json"]) expect((await web.get(path)).status).toBe(404);
  });
  it("caches hashed assets for a year and compresses text once per version; index.html and icons stay no-store", async () => {
    const raw = (path: string, encoding?: string) => new Promise<{ headers: IncomingMessage["headers"]; body: Buffer }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: web.port, path, headers: { ...(encoding ? { "accept-encoding": encoding } : {}) } }, (res) => {
        const parts: Buffer[] = []; res.on("data", (part: Buffer) => parts.push(part));
        res.on("end", () => resolve({ headers: res.headers, body: Buffer.concat(parts) }));
      });
      req.on("error", reject); req.end();
    });
    const source = `export const text = ${JSON.stringify("tomo ".repeat(2_000))};`;
    writeFileSync(join(root, "assets", "assets", "big-abc123.js"), source);
    const br = await raw("/assets/big-abc123.js", "gzip, deflate, br");
    expect(br.headers["content-encoding"]).toBe("br");
    expect(br.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect(br.headers.vary).toBe("accept-encoding");
    expect(Number(br.headers["content-length"])).toBe(br.body.length);
    expect(br.body.length).toBeLessThan(source.length / 10);
    expect(brotliDecompressSync(br.body).toString()).toBe(source);
    const gz = await raw("/assets/big-abc123.js", "gzip");
    expect(gz.headers["content-encoding"]).toBe("gzip");
    expect(gunzipSync(gz.body).toString()).toBe(source);
    const plain = await raw("/assets/big-abc123.js");
    expect(plain.headers["content-encoding"]).toBeUndefined();
    expect(plain.body.toString()).toBe(source);
    // The security headers still go out with a cached asset.
    expect(plain.headers["content-security-policy"]).toContain("script-src 'self'");
    // A rebuilt file under the same name is not served from the stale compressed copy.
    writeFileSync(join(root, "assets", "assets", "big-abc123.js"), source + "\n// rebuilt");
    expect(brotliDecompressSync((await raw("/assets/big-abc123.js", "br")).body).toString()).toBe(source + "\n// rebuilt");
    // Tiny files and already-compressed formats go out as they are.
    expect((await raw("/assets/app-test.js", "br")).headers["content-encoding"]).toBeUndefined();
    for (const path of ["/", "/favicon.svg", "/manifest.webmanifest"]) {
      expect((await raw(path, "br")).headers["cache-control"]).toBe("no-store");
    }
  });
  it("warms the bundle's brotli copies at startup, regular files only", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tomo-web-warm-")); mkdirSync(join(dir, "assets"));
    const source = "x".repeat(4_000);
    writeFileSync(join(dir, "assets", "app-1.js"), source); writeFileSync(join(dir, "index.html"), source);
    writeFileSync(join(dir, "elsewhere.js"), source); symlinkSync(join(dir, "elsewhere.js"), join(dir, "assets", "link-1.js"));
    const cache = new CompressedAssets();
    await cache.warm(dir);
    const version = (path: string) => { const stat = statSync(join(dir, path)); return `${stat.size}:${stat.mtimeMs}`; };
    // Already compressed: peek hits before disk read, and get returns the warmed copy.
    for (const path of ["assets/app-1.js", "index.html"]) {
      const peeked = cache.peek(path, version(path), "br");
      expect(peeked).toBeDefined();
      expect(brotliDecompressSync(await peeked!).toString()).toBe(source);
      expect(cache.peek(path, "stale-version", "br")).toBeUndefined();
      expect(brotliDecompressSync(await cache.get(path, version(path), "br", Buffer.from("other"))).toString()).toBe(source);
    }
    expect(brotliDecompressSync(await cache.get("assets/link-1.js", version("assets/link-1.js"), "br", Buffer.from("other"))).toString()).toBe("other");
    await cache.warm(join(dir, "missing"));
    rmSync(dir, { recursive: true, force: true });
  });
  it("negotiates brotli, then gzip, honouring q=0", () => {
    expect(pickEncoding("gzip, deflate, br, zstd")).toBe("br");
    expect(pickEncoding("gzip;q=1.0, br;q=0")).toBe("gzip");
    expect(pickEncoding("GZIP")).toBe("gzip");
    expect(pickEncoding("br ;q=1")).toBe("br");
    expect(pickEncoding("gzip, br ;q=0")).toBe("gzip");
    expect(pickEncoding("*")).toBe("br");
    expect(pickEncoding("*;q=0, gzip")).toBe("gzip");
    expect(pickEncoding("identity")).toBeUndefined();
    expect(pickEncoding("br;q=0, gzip;q=0")).toBeUndefined();
    expect(pickEncoding(undefined)).toBeUndefined();
    expect(pickEncoding("")).toBeUndefined();
  });
  it("caches /theme-init.js with ETag revalidation and compresses large JSON API responses", async () => {
    const raw = (path: string, headers?: Record<string, string>) => new Promise<{ status: number; headers: IncomingMessage["headers"]; body: Buffer }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: web.port, path, headers }, (res) => {
        const parts: Buffer[] = []; res.on("data", (part: Buffer) => parts.push(part));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(parts) }));
      });
      req.on("error", reject); req.end();
    });
    const first = await raw("/theme-init.js");
    expect(first.status).toBe(200);
    expect(first.headers["cache-control"]).toBe("public, max-age=3600");
    expect(first.headers.etag).toBeTruthy();
    const notModified = await raw("/theme-init.js", { "if-none-match": String(first.headers.etag) });
    expect(notModified.status).toBe(304);
    expect(notModified.body.length).toBe(0);

    // Small JSON stays uncompressed; large JSON compresses with br/gzip when requested.
    const small = await raw("/api/v1/sessions", { ...API_HEADERS, cookie: web.cookie, "accept-encoding": "br, gzip" });
    expect(small.status).toBe(200);
    expect(small.headers["content-encoding"]).toBeUndefined();

    const bigWeb = await startWebService({
      assetsDir: join(root, "assets"),
      data: new WebData({ sessionsDir: join(root, "sessions"), sdkSessionsDir: join(root, "sdk") }),
      rpc: async () => ({ snapshot: { blocks: [], requests: Array.from({ length: 40 }, (_, i) => ({ requestId: `r-${i}`, state: "completed", text: "tomo ".repeat(30) })) }, replay: null }),
    });
    try {
      const rawBig = (path: string, headers?: Record<string, string>) => new Promise<{ status: number; headers: IncomingMessage["headers"]; body: Buffer }>((resolve, reject) => {
        const req = request({ host: "127.0.0.1", port: bigWeb.port, path, headers }, (res) => {
          const parts: Buffer[] = []; res.on("data", (part: Buffer) => parts.push(part));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(parts) }));
        });
        req.on("error", reject); req.end();
      });
      const br = await rawBig("/api/v1/bootstrap", {
        ...API_HEADERS,
        cookie: bigWeb.cookie,
        "accept-encoding": "gzip, br",
      });
      expect(br.status).toBe(200);
      expect(br.headers["content-encoding"]).toBe("br");
      expect(br.headers.vary).toBe("accept-encoding");
      const decoded = JSON.parse(brotliDecompressSync(br.body).toString("utf8")) as { requests: unknown[] };
      expect(decoded.requests).toHaveLength(40);
      const gz = await rawBig("/api/v1/bootstrap", {
        ...API_HEADERS,
        cookie: bigWeb.cookie,
        "accept-encoding": "gzip",
      });
      expect(gz.status).toBe(200);
      expect(gz.headers["content-encoding"]).toBe("gzip");
      expect((JSON.parse(gunzipSync(gz.body).toString("utf8")) as { requests: unknown[] }).requests).toHaveLength(40);
    } finally {
      await bigWeb.close();
    }
  });
  it("serves the page in the configured locale, from the compressed copy once made, and says when a new build is served; refuses a folder or an oversized file", async () => {
    await web.close();
    const page = `<html lang="en"><body>${"tomo ".repeat(400)}</body></html>`;
    writeFileSync(join(root, "assets", "index.html"), page);
    let builds = 0;
    web = await startWebService({ assetsDir: join(root, "assets"), onNewBundle: () => { builds++; },
      data: new WebData({ sessionsDir: join(root, "sessions"), sdkSessionsDir: join(root, "sdk"), locale: "zh-Hans" }), rpc: async () => ({ snapshot: {}, replay: null }) });
    interface Reply { status: number; headers: IncomingMessage["headers"]; body: Buffer }
    const raw = (path: string, encoding?: string) => new Promise<Reply>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: web.port, path, headers: { ...(encoding ? { "accept-encoding": encoding } : {}) } }, (res) => {
        const parts: Buffer[] = []; res.on("data", (part: Buffer) => parts.push(part));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(parts) }));
      });
      req.on("error", reject); req.end();
    });
    const localized = page.replace('<html lang="en">', '<html lang="zh-Hans" data-tomo-locale="zh-Hans">');
    const seen = (r: Reply) => [r.status, r.headers["content-type"], r.headers["content-encoding"], r.headers.vary, r.headers["cache-control"]];
    const first = await raw("/", "br");
    expect(seen(first)).toEqual([200, "text/html; charset=utf-8", "br", "accept-encoding", "no-store"]);
    expect(brotliDecompressSync(first.body).toString()).toBe(localized);
    const again = await raw("/", "br");
    expect([seen(again), brotliDecompressSync(again.body).toString()]).toEqual([seen(first), localized]);
    const plain = await raw("/");
    expect([seen(plain), plain.body.toString()]).toEqual([[200, "text/html; charset=utf-8", undefined, "accept-encoding", "no-store"], localized]);
    expect(builds).toBe(1);
    writeFileSync(join(root, "assets", "index.html"), page + " ");
    await raw("/");
    expect(builds).toBe(2);
    mkdirSync(join(root, "assets", "assets", "folder-abc.js"));
    writeFileSync(join(root, "assets", "assets", "huge-abc.js"), Buffer.alloc(2 * 1024 * 1024 + 1));
    for (const path of ["/assets/folder-abc.js", "/assets/huge-abc.js"]) expect((await raw(path)).status).toBe(404);
  });
  it("leaves the page as built for an unset or malformed locale", () => {
    const html = Buffer.from('<html lang="en"><body></body></html>');
    expect(localizeIndexHtml(html, undefined)).toBe(html);
    expect(localizeIndexHtml(html, '"><script>')).toBe(html);
  });
});

it("uses a matching build copy and falls back when its contents are wrong", async () => {
  const { brotliCompressSync, constants } = await import("node:zlib");
  const { createHash } = await import("node:crypto");
  const source = Buffer.from("hello world ".repeat(500));
  const file = join(root, createHash("sha256").update(source).digest("hex") + ".br");
  const packed = brotliCompressSync(source, { params: { [constants.BROTLI_PARAM_QUALITY]: 1 } });
  writeFileSync(file, packed);
  const get = () => new CompressedAssets(root).get("assets/app.js", "1", "br", source);
  expect((await get()).equals(packed)).toBe(true);
  writeFileSync(file, brotliCompressSync(Buffer.from("other")));
  expect(brotliDecompressSync(await get()).equals(source)).toBe(true);
});
