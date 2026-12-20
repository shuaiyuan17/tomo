import { WebError } from "../protocol.js";
import { contentDisposition, json, type RequestContext } from "./route.js";

/**
 * A Shelf page (an .html file from `<workspace>/shelf/`) shown in the page's
 * iframe. Sandboxed without allow-same-origin, so it runs in an opaque
 * origin: no cookie, no way past the API's checks, nothing of the app's to
 * read; with no network (`connect-src 'none'`, inline scripts, styles and
 * data: pictures only) and no pop-ups (a new window could carry data out in
 * its URL). The iframe carries the same sandbox attribute. Framed only by
 * the app's own origin, named exactly (`origin`: the checked request origin).
 */
function shelfPageCsp(origin: string): string {
  return "sandbox allow-scripts allow-forms allow-modals; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; "
    + `img-src data: blob:; media-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors ${origin}`;
}
/**
 * A shelf PDF shown in the page's iframe by the browser's own viewer
 * (`/api/v1/shelf/pdf`), and a chat's PDF the same way
 * (`/api/v1/sessions/:id/pdf`). Sandboxed (an opaque origin, as every other shelf
 * file), which Chrome's and Firefox's viewers accept, except when the page
 * asks for `viewer=webkit`: Safari's viewer shows nothing in a sandboxed
 * document, so there the PDF is in the app's own origin. What keeps that
 * safe is that it is never a page: served only when the bytes start with
 * `%PDF-`, always as `application/pdf` with `nosniff`, so a browser either
 * hands it to its PDF viewer or downloads it; should anything still parse it
 * as HTML, `default-src 'none'` lets it run, load and submit nothing. Framed
 * only by the app's own origin (`origin`).
 */
export function shelfPdfCsp(origin: string, sandboxed = true): string {
  return `${sandboxed ? "sandbox; " : ""}default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors ${origin}`;
}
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
