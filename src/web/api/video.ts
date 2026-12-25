import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { WebError } from "../protocol.js";
import { byteRange, rangeHeaders } from "./byte-range.js";
import { contentDisposition, type RequestContext } from "./route.js";

/** A video that passed its route's checks, held open. Exactly one of `read` (bytes `start`..`end`, both inclusive; it closes the file as it ends) and `close` is called. */
export interface OpenVideo {
  name: string;
  /** The video type its extension names (shelfVideoType). */
  type: string;
  size: number;
  read(start: number, end: number): Readable;
  close(): void | Promise<void>;
}

/**
 * A video for the page's `<video>` (a same-origin media read the front door
 * lets through without the API header, or an ordinary API read), in the range
 * asked for: Safari plays nothing and nobody can seek without ranges. Always
 * the video type its extension names, `nosniff`, sandboxed, inline: never a
 * page. Read from the file as it goes out, never whole.
 */
export async function sendVideo({ server: { load }, req, res }: RequestContext, open: () => OpenVideo | Promise<OpenVideo>): Promise<void> {
  if (load.downloading >= 8) throw new WebError(429, "request_limit");
  // Counted as a download, like a chat file: a player holds its request open while it buffers.
  load.downloading++; load.active--;
  try {
    const video = await open();
    const range = byteRange(req.headers.range, video.size);
    const { status, headers } = rangeHeaders(range, video.size);
    res.writeHead(status, { "content-type": video.type, "cache-control": "no-store", "x-content-type-options": "nosniff",
      "content-disposition": contentDisposition(video.name, "inline"), "content-security-policy": "sandbox; default-src 'none'", ...headers });
    const span = range.kind === "partial" ? range : range.kind === "full" && video.size > 0 ? { start: 0, end: video.size - 1 } : undefined;
    if (!span) { await video.close(); res.end(); return; }
    await pipeline(video.read(span.start, span.end), res).catch(() => { res.destroy(); });
  } finally { load.downloading--; load.active++; }
}
