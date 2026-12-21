import { useEffect, useState } from "react";
import type { WebShelfItem } from "../../../src/web/protocol.js";
import { previewText } from "../attachments.js";
import { shelfPath } from "./route.js";
import { SHELF_IMAGE_TYPES, shelfFileUrl, shelfPdfUrl } from "./shared.js";

/**
 * Whether the PDF route has a PDF to frame for this item (it asks before the frame does, so a file named
 * .pdf that is not one, or one gone since the list, gets the no-preview card and not a browser error page).
 */
export function usePdfCheck(item: WebShelfItem, wanted: boolean): "checking" | "pdf" | "other" | "failed" {
  const [state, setState] = useState<"checking" | "pdf" | "other" | "failed">("checking");
  const path = shelfPath(item);
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    setState("checking");
    void (async () => {
      try {
        const response = await fetch(shelfPdfUrl(path), { credentials: "same-origin", headers: { "x-tomo-request": "1" } });
        if (live) setState(response.status === 204 ? "pdf" : response.status === 404 ? "other" : "failed");
      } catch { if (live) setState("failed"); }
    })();
    return () => { live = false; };
  }, [path, item.updatedAt, wanted]);
  return state;
}

type ShelfRead = { state: "loading" | "failed" } | { state: "ready"; text?: string; truncated?: boolean; picture?: string };

/** A Markdown or text file's beginning, or a picture as a blob URL (revoked when the item changes); nothing for other kinds. */
export function useShelfRead(item: WebShelfItem, wanted: boolean): ShelfRead {
  const [read, setRead] = useState<ShelfRead>({ state: "loading" });
  const path = shelfPath(item);
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    let picture: string | undefined;
    setRead({ state: "loading" });
    void (async () => {
      try {
        const response = await fetch(shelfFileUrl(path), { credentials: "same-origin", headers: { "x-tomo-request": "1" } });
        if (!response.ok) throw new Error(String(response.status));
        const blob = await response.blob();
        if (!live) return;
        if (item.kind === "image") {
          const ext = /\.([a-z0-9]+)$/i.exec(item.name)?.[1]?.toLowerCase() ?? "";
          picture = URL.createObjectURL(new Blob([blob], { type: SHELF_IMAGE_TYPES[ext] ?? "application/octet-stream" }));
          setRead({ state: "ready", picture });
        } else {
          const text = previewText(new Uint8Array(await blob.arrayBuffer()));
          if (live) setRead({ state: "ready", ...text });
        }
      } catch { if (live) setRead({ state: "failed" }); }
    })();
    return () => { live = false; if (picture) URL.revokeObjectURL(picture); };
  }, [path, item.name, item.kind, item.updatedAt, wanted]);
  return read;
}
