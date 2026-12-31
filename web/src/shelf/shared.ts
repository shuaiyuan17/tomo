import type { ComponentType } from "react";
import { AppWindow, File as FileIcon, FileSpreadsheet, FileText, Film, Image as ImageIcon, Presentation, ScrollText } from "lucide-react";
import type { ShelfKind } from "../../../src/shelf/files.js";

/** The route that serves a shelf file: bytes to a fetch, a sandboxed page to an iframe of this page. */
export const shelfFileUrl = (name: string) => `/api/v1/shelf/file?name=${encodeURIComponent(name)}`;
/** A page for the Shelf's own frame: with the script that tells of a selection in it (src/shelf/selection-script.ts). */
export const shelfPageUrl = (name: string) => `${shelfFileUrl(name)}&selection=1`;
/**
 * The route that shows a shelf PDF in an iframe with the browser's
 * own viewer (src/web/api/shelf.ts shelfPdfCsp): only for a file whose bytes are a
 * PDF, only to an iframe of this page. Sandboxed, but for Safari (`webkit`),
 * whose viewer shows nothing in a sandboxed document. Fetched (with the API
 * header) it only says whether there is a PDF to frame: 204 or 404.
 */
export const shelfPdfUrl = (name: string, webkit = false) => `/api/v1/shelf/pdf?name=${encodeURIComponent(name)}${webkit ? "&viewer=webkit" : ""}`;
/** The route a shelf video plays from in the page's `<video>`, in ranges (src/web/api/shelf.ts shelfVideo). */
export const shelfVideoUrl = (name: string) => `/api/v1/shelf/video?name=${encodeURIComponent(name)}`;

/** The same routes for a file of a project's folder (`id`: its session id), served by the same handlers. */
export function projectFileUrls(id: string, path: string): { file: string; pdf: string; video: string } {
  const at = (route: string) => `/api/v1/spaces/${id}/files/${route}?name=${encodeURIComponent(path)}`;
  return { file: at("file"), pdf: at("pdf"), video: at("video") };
}

/**
 * A shelf page's iframe sandbox. The response carries the same one in its
 * CSP; never allow-same-origin, which would hand the page the app's origin
 * (its cookie, every API).
 */
export const SHELF_FRAME_SANDBOX = "allow-scripts allow-forms allow-modals";

export const SHELF_ICONS: Record<ShelfKind, ComponentType<{ className?: string; strokeWidth?: number }>> = {
  page: AppWindow, markdown: ScrollText, text: FileText, pdf: FileText, image: ImageIcon,
  slides: Presentation, document: FileText, spreadsheet: FileSpreadsheet, video: Film, file: FileIcon,
};

export const SHELF_IMAGE_TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", heic: "image/heic" };

/** A menu or dialog open over the page; one fading out (still there, closed) does not count. */
export const OPEN_OVERLAY = ":is([role=menu], [role=dialog], [role=alertdialog]):not([data-state=closed])";
