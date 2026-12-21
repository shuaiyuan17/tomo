/**
 * Where the page shows a PDF in the browser's own viewer, in an iframe of a
 * PDF route (the Shelf's `/api/v1/shelf/pdf`, a chat's
 * `/api/v1/sessions/:id/pdf`; src/web/api/shelf.ts shelfPdfCsp), and where it
 * does not: one rule for the Shelf's pane and a chat file card's preview.
 */

/** Safari, on a Mac or not (Apple's WebKit); every other engine's viewer works sandboxed. */
export const isWebKit = () => navigator.vendor === "Apple Computer, Inc.";

/**
 * Where a PDF is not framed: a touch screen, since iPadOS Safari draws only a
 * framed PDF's first page (seen in Safari on iPadOS 27) and Chrome on Android
 * has no viewer to frame; and a browser whose viewer is off (it would
 * download the file on each pick). There the PDF opens in a new tab.
 */
export const NO_PDF_FRAME_QUERY = "(pointer: coarse)";

/** Whether a PDF is framed here, now (see NO_PDF_FRAME_QUERY). */
export const framesPdf = () => !window.matchMedia?.(NO_PDF_FRAME_QUERY).matches && navigator.pdfViewerEnabled !== false;

/** A PDF route's address as the frame loads it: Safari's viewer asks for it unsandboxed (`viewer=webkit`). */
export const pdfFrameSrc = (url: string, webkit = isWebKit()) => webkit ? `${url}&viewer=webkit` : url;

/**
 * Opens a framed PDF (`pdfUrl`, a PDF route served under its own PDF-friendly
 * CSP) in a new tab, by framing it in a same-origin wrapper the way the inline
 * preview does. A new tab cannot navigate straight to the route — that is a
 * top-level request, and the front door admits the route only as a same-origin
 * iframe (src/web/http.ts) — and a `blob:` PDF opens blank, since it inherits
 * the app's `object-src 'none'` and that blocks the browser's viewer plugin.
 * Returns false when a pop-up blocker took the tab (the caller downloads instead).
 */
export function openPdfFrameTab(pdfUrl: string, title: string): boolean {
  const tab = window.open("", "_blank");
  if (!tab) return false;
  tab.opener = null;
  const doc = tab.document;
  doc.title = title;
  const body = doc.body ?? doc.documentElement.appendChild(doc.createElement("body"));
  // Programmatic style (the CSSOM) is not an inline style attribute: style-src 'self' does not block it.
  doc.documentElement.style.height = "100%";
  body.style.margin = "0";
  body.style.height = "100%";
  body.style.background = "#525659";
  const frame = doc.createElement("iframe");
  frame.src = pdfFrameSrc(pdfUrl);
  frame.title = title;
  frame.referrerPolicy = "no-referrer";
  frame.style.border = "0";
  frame.style.display = "block";
  frame.style.width = "100%";
  frame.style.height = "100%";
  body.appendChild(frame);
  return true;
}
