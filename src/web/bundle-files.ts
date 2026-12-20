import type { IncomingMessage, ServerResponse } from "node:http";
import { constants } from "node:fs";
import { open, realpath, type FileHandle } from "node:fs/promises";
import { resolve, sep } from "node:path";
import type { HttpDependencies } from "./http.js";
import { ASSET_NAME } from "./kept-assets.js";
import { CompressedAssets, IMMUTABLE_CACHE, localizeIndexHtml, pickEncoding, THEME_INIT_CACHE } from "./static-assets.js";
import { MAX_BUFFER_BYTES, WebError } from "./protocol.js";

/**
 * App icons and the web manifest, served like the bundle: public, no cookie.
 * Browsers fetch them without our headers or credentials (a favicon or
 * manifest request never carries the CSRF header), and they reveal nothing.
 */
const ICON_FILES = new Set(["/favicon.svg", "/favicon.ico", "/apple-touch-icon.png", "/icon-192.png", "/icon-512.png", "/manifest.webmanifest", "/theme-init.js"]);

/** Bundle files read at once; the rest wait (see `serve`). */
const MAX_ASSET_READS = 8;
const MAX_ASSET_WAITING = 256;

/** The page and its bundle: every path outside `/api/`, GET only, no login. */
export class BundleFiles {
  /** The build index.html was last served from. */
  private bundle = "";
  /**
   * Bundle files being read, apart from the API's `active`. A page asks for dozens at once, so past the limit they
   * wait their turn instead of a 429: a refused script is not asked for again, and the page would go
   * without it until a reload. Only a line longer than any page makes (MAX_ASSET_WAITING) is refused.
   */
  private serving = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(private readonly deps: Pick<HttpDependencies, "assetsDir" | "keptAssetsDir" | "onNewBundle" | "data">,
    private readonly compressed: CompressedAssets) {}

  async serve(path: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    // A slot given up is handed straight to the next in line, so `serving` stays as it is.
    if (this.serving >= MAX_ASSET_READS && this.waiting.length >= MAX_ASSET_WAITING) throw new WebError(429, "request_limit");
    if (this.serving >= MAX_ASSET_READS) await new Promise<void>((resolve) => { this.waiting.push(resolve); });
    else this.serving++;
    try {
      // Nothing is read for a page that left while it waited.
      if (!res.destroyed) await this.send(path, req, res);
    } finally {
      const next = this.waiting.shift();
      if (next) next(); else this.serving--;
    }
  }

  private async send(path: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const relative = path === "/" ? "index.html" : isBundleFile(path) || ICON_FILES.has(path) ? path.slice(1) : null;
    if (!relative) throw new WebError(404, "not_found");
    // A page opened before an upgrade asks for chunks this package no longer has.
    const file = await openWithin(this.deps.assetsDir, relative)
      ?? (this.deps.keptAssetsDir && isBundleFile(path) ? await openWithin(this.deps.keptAssetsDir, path.slice("/assets/".length)) : undefined);
    if (!file) throw new WebError(404, "not_found");
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > MAX_BUFFER_BYTES) throw new WebError(404, "not_found");
      const ext = relative.split(".").pop()!;
      // Hashed bundle files never change under their name; /theme-init.js uses short ETag caching; everything else keeps no-store.
      const hashed = relative.startsWith("assets/");
      const themeInit = relative === "theme-init.js";
      const etag = themeInit ? `"${stat.size.toString(36)}-${Math.trunc(stat.mtimeMs).toString(36)}"` : undefined;
      if (etag && req.headers["if-none-match"] === etag) {
        res.writeHead(304, { etag, "cache-control": THEME_INIT_CACHE });
        res.end();
        return;
      }
      if (relative === "index.html" && this.bundle !== (this.bundle = `${stat.size}:${stat.mtimeMs}`)) this.deps.onNewBundle?.();
      const locale = relative === "index.html" ? this.deps.data.locale() : undefined;
      const version = locale ? `${stat.size}:${stat.mtimeMs}:${locale}` : `${stat.size}:${stat.mtimeMs}`;
      const requestedEncoding = pickEncoding(req.headers["accept-encoding"]);
      // Check the compressed cache before reading the file off disk (matches startup `warm()` keys).
      const cached = requestedEncoding && CompressedAssets.compressible(ext, stat.size)
        ? this.compressed.peek(relative, version, requestedEncoding) : undefined;
      let compressible: boolean;
      let encoding: ReturnType<typeof pickEncoding>;
      let body: Buffer;
      if (cached) {
        compressible = true;
        encoding = requestedEncoding;
        body = await cached;
      } else {
        const raw = await file.readFile();
        const bytes = relative === "index.html" ? localizeIndexHtml(raw, locale) : raw;
        compressible = CompressedAssets.compressible(ext, bytes.length);
        encoding = compressible ? requestedEncoding : undefined;
        body = encoding ? await this.compressed.get(relative, version, encoding, bytes) : bytes;
      }
      res.writeHead(200, { "content-type": ({ html: "text/html; charset=utf-8", js: "text/javascript; charset=utf-8",
        css: "text/css; charset=utf-8", woff2: "font/woff2", svg: "image/svg+xml", ico: "image/x-icon", png: "image/png",
        webmanifest: "application/manifest+json" } as Record<string, string>)[ext], "content-length": body.length,
        ...(hashed ? { "cache-control": IMMUTABLE_CACHE } : themeInit ? { "cache-control": THEME_INIT_CACHE, etag } : {}),
        ...(compressible ? { vary: "accept-encoding" } : {}), ...(encoding ? { "content-encoding": encoding } : {}) });
      res.end(body);
    } finally { await file.close(); }
  }
}

const isBundleFile = (path: string): boolean => path.startsWith("/assets/") && ASSET_NAME.test(path.slice("/assets/".length));

/** `relative` under `dir`, never through a link; undefined when there is no such file. */
async function openWithin(dir: string, relative: string): Promise<FileHandle | undefined> {
  try {
    const root = await realpath(dir);
    const candidate = resolve(root, relative);
    const canonical = await realpath(candidate);
    if (canonical !== candidate || !canonical.startsWith(root + sep)) return undefined;
    return await open(candidate, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
