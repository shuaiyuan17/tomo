import type { IncomingMessage, ServerResponse } from "node:http";
import { constants } from "node:fs";
import { open, realpath, type FileHandle } from "node:fs/promises";
import { resolve, sep } from "node:path";
import type { HttpDependencies } from "./http.js";
import { ASSET_NAME } from "./kept-assets.js";
import { CompressedAssets, IMMUTABLE_CACHE, localizeIndexHtml, pickEncoding, THEME_INIT_CACHE, type Encoding } from "./static-assets.js";
import type { Locale } from "../i18n/locales.js";
import { MAX_BUFFER_BYTES, WebError } from "./protocol.js";

/** Public: browsers fetch them without our headers, and they reveal nothing. */
const ICON_FILES = new Set(["/favicon.svg", "/favicon.ico", "/apple-touch-icon.png", "/icon-192.png", "/icon-512.png", "/manifest.webmanifest", "/theme-init.js"]);

/** Bundle files read at once; the rest wait (see `serve`). */
const MAX_ASSET_READS = 8;
const MAX_ASSET_WAITING = 256;

/** The page and its bundle: every path outside `/api/`, GET only, no login. */
export class BundleFiles {
  /** The build index.html was last served from. */
  private bundle = "";
  /** Past the limit files wait instead of a 429: a refused script is not asked for again until a reload. */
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
      const served: ServedFile = { handle: file, relative, ext, size: stat.size, version, locale };
      const { body, compressible, encoding } = await this.encodedBody(served, pickEncoding(req.headers["accept-encoding"]));
      res.writeHead(200, { "content-type": CONTENT_TYPES[ext], "content-length": body.length,
        ...(hashed ? { "cache-control": IMMUTABLE_CACHE } : themeInit ? { "cache-control": THEME_INIT_CACHE, etag } : {}),
        ...(compressible ? { vary: "accept-encoding" } : {}), ...(encoding ? { "content-encoding": encoding } : {}) });
      res.end(body);
    } finally { await file.close(); }
  }

  /** The body in the encoding asked for when the file is worth compressing; the compressed cache is checked before the file is read (as startup `warm()` keys it). */
  private async encodedBody({ handle, relative, ext, size, version, locale }: ServedFile, requestedEncoding: Encoding | undefined): Promise<EncodedBody> {
    const cached = requestedEncoding && CompressedAssets.compressible(ext, size)
      ? this.compressed.peek(relative, version, requestedEncoding) : undefined;
    if (cached) return { compressible: true, encoding: requestedEncoding, body: await cached };
    const raw = await handle.readFile();
    const bytes = relative === "index.html" ? localizeIndexHtml(raw, locale) : raw;
    const compressible = CompressedAssets.compressible(ext, bytes.length);
    const encoding = compressible ? requestedEncoding : undefined;
    return { compressible, encoding, body: encoding ? await this.compressed.get(relative, version, encoding, bytes) : bytes };
  }
}

/**
 * A bundle file opened for one request. The compressed cache keys it by
 * `relative` and `version` (size and mtime, and for the page the `locale` it
 * is localized to).
 */
interface ServedFile { handle: FileHandle; relative: string; ext: string; size: number; version: string; locale: Locale | undefined }

interface EncodedBody { body: Buffer; compressible: boolean; encoding: Encoding | undefined }

const CONTENT_TYPES: Record<string, string> = { html: "text/html; charset=utf-8", js: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8", woff2: "font/woff2", svg: "image/svg+xml", ico: "image/x-icon", png: "image/png",
  webmanifest: "application/manifest+json" };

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
