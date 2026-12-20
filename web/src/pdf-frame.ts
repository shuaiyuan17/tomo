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
