import { createHash } from "node:crypto";
import { constants as fs } from "node:fs";
import { open, lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { brotliDecompress, brotliCompress, brotliCompressSync, constants, gzip, gzipSync } from "node:zlib";

/**
 * `/assets/*` names carry a content hash, so cached a year; index.html, icons
 * and the manifest stay `no-store`. Text is compressed once per version and
 * kept in memory; fonts and images go as they are.
 */
export const IMMUTABLE_CACHE = "public, max-age=31536000, immutable";
export const THEME_INIT_CACHE = "public, max-age=3600";
const COMPRESSIBLE = new Set(["html", "js", "css", "svg", "webmanifest"]);
/** Below this, compression saves less than the header it adds. */
export const MIN_COMPRESS_BYTES = 1024;
/** Warming skips anything bigger (the server refuses files over its buffer limit anyway). */
const WARM_MAX_BYTES = 16 * 1024 * 1024;
export type Encoding = "br" | "gzip";

/** On `<html>`, so the first paint is localized; an attribute, so the CSP stays `script-src 'self'`. */
export function localizeIndexHtml(html: Buffer, locale: string | undefined): Buffer {
  if (!locale || !/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(locale)) return html;
  const text = html.toString("utf8");
  const tagged = text.replace(/<html\b[^>]*>/i, `<html lang="${locale}" data-tomo-locale="${locale}">`);
  return tagged === text ? html : Buffer.from(tagged, "utf8");
}

/** The best encoding the request accepts: brotli, then gzip, else none (`q=0` refuses one). */
export function pickEncoding(header: string | string[] | undefined): Encoding | undefined {
  const accepted = new Map<string, number>();
  for (const part of (Array.isArray(header) ? header.join(",") : header ?? "").split(",")) {
    const [coding = "", ...params] = part.toLowerCase().split(";");
    const name = coding.trim();
    if (!name) continue;
    const q = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
    const value = q ? Number(q.slice(2)) : 1;
    accepted.set(name, Number.isFinite(value) ? value : 0);
  }
  const allows = (name: Encoding) => (accepted.get(name) ?? accepted.get("*") ?? 0) > 0;
  return allows("br") ? "br" : allows("gzip") ? "gzip" : undefined;
}

const compressors: Record<Encoding, (bytes: Buffer) => Promise<Buffer>> = {
  br: (bytes) => promisify(brotliCompress)(bytes, { params: {
    [constants.BROTLI_PARAM_QUALITY]: 6, [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT, [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length } }),
  gzip: (bytes) => promisify(gzip)(bytes, { level: 9 }),
};

/** Fast compression for dynamic API JSON responses (sub-millisecond on typical payloads). */
export function compressDynamic(encoding: Encoding, bytes: Buffer): Buffer {
  return encoding === "br"
    ? brotliCompressSync(bytes, { params: {
      [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
      [constants.BROTLI_PARAM_QUALITY]: 4,
      [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length,
    } })
    : gzipSync(bytes, { level: 4 });
}

/** Compressed copies by path, valid while the file's size and mtime are unchanged. */
export class CompressedAssets {
  private entries = new Map<string, { version: string; encoded: Map<Encoding, Promise<Buffer>> }>();

  constructor(private readonly root?: string) {}

  /** A concurrent rebuild, a localized page or a kept chunk can lack a matching build copy. */
  private async brotli(bytes: Buffer): Promise<Buffer> {
    if (this.root) {
      const hash = createHash("sha256").update(bytes).digest("hex");
      try {
        const file = await open(join(this.root, hash + ".br"), fs.O_RDONLY | fs.O_NOFOLLOW | fs.O_NONBLOCK);
        try {
          const stat = await file.stat();
          if (stat.isFile() && stat.size <= WARM_MAX_BYTES) {
            const packed = await file.readFile();
            const raw = await promisify(brotliDecompress)(packed, { maxOutputLength: bytes.length });
            if (raw.equals(bytes)) return packed;
          }
        } finally { await file.close(); }
      } catch { /* Optional build artifact. */ }
    }
    return compressors.br(bytes);
  }

  static compressible(ext: string, size: number): boolean {
    return COMPRESSIBLE.has(ext) && size >= MIN_COMPRESS_BYTES;
  }

  /** So the first load after a start does not wait. Errors ignored (a request compresses on demand). */
  async warm(root: string): Promise<void> {
    const files = ["index.html", "home-page.html", ...(await readdir(join(root, "assets")).catch(() => [])).map((name) => `assets/${name}`)];
    for (const relative of files) {
      try {
        const stat = await lstat(join(root, relative));
        const ext = relative.split(".").pop()!;
        if (!stat.isFile() || stat.size > WARM_MAX_BYTES || !CompressedAssets.compressible(ext, stat.size)) continue;
        await this.get(relative, `${stat.size}:${stat.mtimeMs}`, "br", await readFile(join(root, relative)));
      } catch { /* compressed on first request instead */ }
    }
  }

  /** Check for an already-compressed copy before reading the file from disk. */
  peek(path: string, version: string, encoding: Encoding): Promise<Buffer> | undefined {
    const entry = this.entries.get(path);
    return entry && entry.version === version ? entry.encoded.get(encoding) : undefined;
  }

  get(path: string, version: string, encoding: Encoding, bytes: Buffer): Promise<Buffer> {
    let entry = this.entries.get(path);
    if (!entry || entry.version !== version) { entry = { version, encoded: new Map() }; this.entries.set(path, entry); }
    let encoded = entry.encoded.get(encoding);
    if (!encoded) {
      const target = entry;
      encoded = encoding === "br" ? this.brotli(bytes) : compressors.gzip(bytes);
      target.encoded.set(encoding, encoded);
      // A failure is not cached: the next request compresses again.
      encoded.catch(() => { if (target.encoded.get(encoding) === encoded) target.encoded.delete(encoding); });
    }
    return encoded;
  }
}
