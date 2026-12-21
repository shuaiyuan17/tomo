import { closeSync, createReadStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { WebError } from "../protocol.js";
import { byteRange, rangeHeaders } from "./byte-range.js";
import { body, contentDisposition, json, type RequestContext } from "./route.js";
import { SHELF_TRASH_ID } from "../../shelf/trash.js";

/**
 * Sandboxed without allow-same-origin (an opaque origin: no cookie, nothing of
 * the app's), no network and no pop-ups (a window could carry data out in its
 * URL). Framed only by the app's exact origin.
 */
function shelfPageCsp(origin: string): string {
  return "sandbox allow-scripts allow-forms allow-modals; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; "
    + `img-src data: blob:; media-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors ${origin}`;
}
/**
 * Sandboxed, except for `viewer=webkit`: Safari's viewer shows nothing in a
 * sandboxed document. Safe even then because it is never a page: `%PDF-`
 * bytes only, `application/pdf` with `nosniff`, and `default-src 'none'` if
 * anything still parses it as HTML. Framed only by the app's origin.
 */
export function shelfPdfCsp(origin: string, sandboxed = true): string {
  return `${sandboxed ? "sandbox; " : ""}default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors ${origin}`;
}
const shelfDeleteSchema = z.strictObject({ name: z.string().min(1).max(512), updatedAt: z.number().int().nonnegative(), confirm: z.literal(true) });
const shelfRestoreSchema = z.strictObject({ id: z.string().regex(SHELF_TRASH_ID) });
const shelfFolderDeleteSchema = z.strictObject({ name: z.string().min(1).max(255), confirm: z.literal(true) });
const shelfFolderMakeSchema = z.strictObject({ name: z.string().min(1).max(255) });
const shelfPinSchema = z.strictObject({ path: z.string().min(1).max(512), pinned: z.boolean() });
/** A shelf file fetched as bytes is only ever a download. */
const DOWNLOAD_CSP = "sandbox; default-src 'none'";

export async function shelf({ deps, res }: RequestContext): Promise<void> {
  json(res, 200, await deps.data.shelf());
}

/** A shelf file's bytes: a download to a fetch, an .html page (shelfPageCsp) to the page's own iframe. */
export function shelfFile({ deps, res, url, origin, frame }: RequestContext): void {
  const name = url.searchParams.get("name") ?? "";
  if (frame && !/\.html?$/i.test(name)) throw new WebError(404, "shelf_file_not_found");
  const file = deps.data.shelfFile(name);
  if (frame) {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-length": file.bytes.length, "cache-control": "no-store", "x-content-type-options": "nosniff",
      "content-security-policy": shelfPageCsp(origin) });
  } else {
    res.writeHead(200, { "content-type": "application/octet-stream", "content-length": file.bytes.length, "cache-control": "no-store", "x-content-type-options": "nosniff",
      "content-disposition": contentDisposition(file.name), "content-security-policy": DOWNLOAD_CSP });
  }
  res.end(file.bytes);
}

export function shelfPdf({ deps, res, url, origin, frame }: RequestContext): void {
  const file = deps.data.shelfPdf(url.searchParams.get("name") ?? "");
  // A fetch (the page's own, with the API header) only asks whether there is a PDF to frame:
  // 204 or the 404 above, never the bytes (those come from /shelf/file).
  if (!frame) { res.writeHead(204); res.end(); return; }
  res.writeHead(200, { "content-type": "application/pdf", "content-length": file.bytes.length, "cache-control": "no-store", "x-content-type-options": "nosniff",
    "content-disposition": contentDisposition(file.name, "inline"), "content-security-policy": shelfPdfCsp(origin, url.searchParams.get("viewer") !== "webkit") });
  res.end(file.bytes);
}

/**
 * A shelf video for the page's `<video>` (a same-origin media read the front
 * door lets through without the API header, or an ordinary API read), in the
 * range asked for: Safari plays nothing and nobody can seek without ranges.
 * Always the video type its extension names, `nosniff`, sandboxed, inline:
 * never a page. Read from the file as it goes out, never whole.
 */
export async function shelfVideo({ server: { load }, deps, req, res, url }: RequestContext): Promise<void> {
  if (load.downloading >= 8) throw new WebError(429, "request_limit");
  const { file, type } = deps.data.shelfVideo(url.searchParams.get("name") ?? "");
  const range = byteRange(req.headers.range, file.size);
  const { status, headers } = rangeHeaders(range, file.size);
  res.writeHead(status, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff",
    "content-disposition": contentDisposition(file.name, "inline"), "content-security-policy": DOWNLOAD_CSP, ...headers });
  const span = range.kind === "partial" ? range : range.kind === "full" && file.size > 0 ? { start: 0, end: file.size - 1 } : undefined;
  if (!span) { closeSync(file.fd); res.end(); return; }
  // Counted as a download, like a chat file: a player holds its request open while it buffers.
  load.downloading++; load.active--;
  try { await pipeline(createReadStream("", { fd: file.fd, start: span.start, end: span.end }), res).catch(() => { res.destroy(); }); }
  finally { load.downloading--; load.active++; }
}

/** Moves a shelf file to the shelf's trash (owner gate): `{ trashed }`, 404 for any refusal, 409 `shelf_file_changed` for a newer version. */
export async function shelfDelete({ deps, req, res }: RequestContext): Promise<void> {
  const parsed = shelfDeleteSchema.safeParse(await body(req));
  if (!parsed.success) throw new WebError(400, "invalid_shelf_delete");
  json(res, 200, { trashed: deps.data.shelfDelete(parsed.data.name, parsed.data.updatedAt) });
}

/** Removes an empty shelf folder (owner gate): `{ removed: true }`; 409 `shelf_folder_not_empty`, 404 for anything not a shelf folder. */
export async function shelfFolderDelete({ deps, req, res }: RequestContext): Promise<void> {
  const parsed = shelfFolderDeleteSchema.safeParse(await body(req));
  if (!parsed.success) throw new WebError(400, "invalid_shelf_folder_delete");
  deps.data.shelfDeleteFolder(parsed.data.name);
  json(res, 200, { removed: true });
}

/** Makes an empty shelf folder again (owner gate), the Undo of deleting one: `{ made: true }`; 409 `shelf_folder_exists`. */
export async function shelfFolderMake({ deps, req, res }: RequestContext): Promise<void> {
  const parsed = shelfFolderMakeSchema.safeParse(await body(req));
  if (!parsed.success) throw new WebError(400, "invalid_shelf_folder");
  deps.data.shelfMakeFolder(parsed.data.name);
  json(res, 200, { made: true });
}

/** Puts a trashed shelf file back (owner gate): `{ item }`, 404 when gone or expired, 409 `shelf_name_taken`. */
export async function shelfRestore({ deps, req, res }: RequestContext): Promise<void> {
  const parsed = shelfRestoreSchema.safeParse(await body(req));
  if (!parsed.success) throw new WebError(400, "invalid_shelf_restore");
  json(res, 200, { item: await deps.data.shelfRestore(parsed.data.id) });
}

/** Pins a shelf file (`<name>`, `<folder>/<name>`) or folder (`<folder>/`) to the top, or unpins it (owner gate): `{ pins }`, newest first. */
export async function shelfPin({ deps, req, res }: RequestContext): Promise<void> {
  const parsed = shelfPinSchema.safeParse(await body(req));
  if (!parsed.success) throw new WebError(400, "invalid_shelf_pin");
  json(res, 200, { pins: deps.data.shelfPin(parsed.data.path, parsed.data.pinned) });
}
