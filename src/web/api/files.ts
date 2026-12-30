import { pipeline } from "node:stream/promises";
import { discardUpload, peekUpload, receiveUpload, UploadError } from "../uploads.js";
import { WebError } from "../protocol.js";
import { kindsFor } from "./attachment-kinds.js";
import { shelfPdfCsp } from "./shelf.js";
import { body, capture, contentDisposition, json, required, type RequestContext } from "./route.js";
import { sendVideo } from "./video.js";

/** 64 KB/s: 2 GB may take about nine hours (under UPLOAD_TTL_MS, so what was attached beside it is still there). */
export const UPLOAD_MIN_BYTES_PER_MS = 64;
/** How long a refused upload's sender has to read the answer before the connection goes. */
const REFUSED_UPLOAD_GRACE_MS = 2_000;

/** A picture in a chat: a same-origin image fetch (the front door's Fetch Metadata check), not the API header. */
export async function media({ deps, res, url, params }: RequestContext): Promise<void> {
  const sessionId = capture(params, 0);
  const path = url.searchParams.get("path") ?? "";
  if (!path || path.length > 1024) throw new WebError(400, "invalid_media");
  const file = await deps.data.mediaFile(sessionId, path);
  res.writeHead(200, { "content-type": file.type, "content-length": file.bytes.length, "cache-control": "no-store" });
  res.end(file.bytes);
}

/** An ordinary API read; as served, only ever a download. */
export async function inboundFile({ server: { load }, deps, res, url, params }: RequestContext): Promise<void> {
  const sessionId = capture(params, 0);
  const path = url.searchParams.get("path") ?? "";
  if (!path || path.length > 1024) throw new WebError(400, "invalid_file");
  if (load.downloading >= 8) throw new WebError(429, "request_limit");
  const file = await deps.data.attachmentFile(sessionId, path);
  res.writeHead(200, { "content-type": "application/octet-stream", "content-length": file.size, "cache-control": "no-store", "x-content-type-options": "nosniff",
    "content-disposition": `attachment; filename="${file.name}"`, "content-security-policy": "sandbox; default-src 'none'" });
  // Closes the file too when the reader goes away half-way.
  load.downloading++; load.active--;
  try { await pipeline(file.stream, res).catch(() => { res.destroy(); }); } finally { load.downloading--; load.active++; }
}

/**
 * `?path=` (the owner's, file gates) or `?sent=` (the agent's, outgoing
 * gates), PDFs by their bytes only. A fetch only asks whether one exists:
 * 204 or 404, never the bytes.
 */
export async function sessionPdf({ server: { load }, deps, res, url, origin, frame, params }: RequestContext): Promise<void> {
  const sessionId = capture(params, 0);
  const path = url.searchParams.get("path");
  const sentId = url.searchParams.get("sent");
  const headers = (name: string, length: number) => ({ "content-type": "application/pdf", "content-length": length, "cache-control": "no-store", "x-content-type-options": "nosniff",
    "content-disposition": contentDisposition(name, "inline"), "content-security-policy": shelfPdfCsp(origin, url.searchParams.get("viewer") !== "webkit") });
  if (sentId !== null && path === null) {
    if (!/^[a-f0-9]{32}$/.test(sentId)) throw new WebError(404, "media_not_found");
    const file = deps.data.outgoingPdf(sessionId, sentId);
    if (!frame) { res.writeHead(204); res.end(); return; }
    res.writeHead(200, headers(file.name, file.bytes.length));
    res.end(file.bytes);
    return;
  }
  if (!path || sentId !== null || path.length > 1024) throw new WebError(400, "invalid_file");
  if (load.downloading >= 8) throw new WebError(429, "request_limit");
  const file = await deps.data.attachmentFile(sessionId, path, { pdf: true });
  if (!frame) { file.stream.destroy(); res.writeHead(204); res.end(); return; }
  res.writeHead(200, headers(file.name, file.size));
  load.downloading++; load.active--;
  try { await pipeline(file.stream, res).catch(() => { res.destroy(); }); } finally { load.downloading--; load.active++; }
}

/** A chat's video for the page's `<video>`, in ranges (sendVideo): `?path=` (the owner's, file gates) or `?sent=` (the agent's, outgoing gates). */
export async function sessionVideo(ctx: RequestContext): Promise<void> {
  const { deps, url, params } = ctx;
  const sessionId = capture(params, 0);
  const path = url.searchParams.get("path");
  const sentId = url.searchParams.get("sent");
  if (sentId !== null && path === null) { await sendVideo(ctx, () => deps.data.outgoingVideo(sessionId, sentId)); return; }
  if (!path || sentId !== null || path.length > 1024) throw new WebError(400, "invalid_file");
  await sendVideo(ctx, () => deps.data.attachmentVideo(sessionId, path));
}

/** What the agent sent: a picture, or a file that is only ever a download (opaque bytes, never rendered, sandboxed should a browser open it anyway). */
export function outgoing({ deps, res, params }: RequestContext): void {
  const sessionId = capture(params, 0);
  const sentId = capture(params, 1);
  const file = deps.data.outgoingFile(sessionId, sentId);
  res.writeHead(200, { "content-type": file.type, "content-length": file.bytes.length, "cache-control": "no-store", "x-content-type-options": "nosniff",
    ...(file.name !== undefined ? { "content-disposition": `attachment; filename="${file.name}"`, "content-security-policy": "sandbox; default-src 'none'" } : {}) });
  res.end(file.bytes);
}

/** A picture a tool returned, for the step that shows it. */
export function toolImage({ deps, res, params }: RequestContext): void {
  const file = deps.data.toolImage(capture(params, 0), capture(params, 1));
  res.writeHead(200, { "content-type": file.type, "content-length": file.bytes.length, "cache-control": "no-store", "x-content-type-options": "nosniff" });
  res.end(file.bytes);
}

/** A staged upload, for a page restoring its tray after a reload. */
export function stagedUpload({ deps, res, params }: RequestContext): void {
  const uploadId = capture(params, 0);
  const upload = deps.uploadsDir ? peekUpload(deps.uploadsDir, uploadId) : undefined;
  if (!upload) throw new WebError(404, "upload_missing");
  if (upload.kind === "claimed" || upload.kind === "unsettled") throw new WebError(409, `upload_${upload.kind}`);
  if (upload.kind === "file") { json(res, 200, { kind: "file", size: upload.size }); return; }
  res.writeHead(200, { "content-type": upload.type, "content-length": upload.bytes.length, "cache-control": "no-store", "x-content-type-options": "nosniff" });
  res.end(upload.bytes);
}

/** Kind by leading bytes; a file streams to disk as it arrives. */
export async function upload({ server, deps, req, res, url, requireOwner, currentEpoch }: RequestContext): Promise<void> {
  const { load } = server;
  const ownerId = requireOwner();
  const targetId = url.searchParams.get("targetId");
  const space = targetId === ownerId ? undefined : deps.data.catalog().sessions.find((s) => s.id === targetId && s.kind === "space");
  if (targetId !== ownerId && !space) throw new WebError(403, "owner_dm_only");
  const uploadKinds = space ? kindsFor(space, server.uploadKinds) : server.uploadKinds;
  await currentEpoch();
  if (!uploadKinds.images && !uploadKinds.files) throw new WebError(409, "uploads_disabled");
  if (load.uploading >= 8) throw new WebError(429, "request_limit");
  const dir = required(deps.uploadsDir);
  const declaredBytes = req.headers["content-length"] === undefined ? undefined : Number(req.headers["content-length"]);
  load.uploading++; load.active--;
  try {
    if (declaredBytes !== undefined && declaredBytes > server.maxUploadBytes) throw new UploadError("too_large");
    server.arriveWithin(req, server.uploadMs + Math.ceil((declaredBytes ?? server.maxUploadBytes) / UPLOAD_MIN_BYTES_PER_MS));
    // Not destroyed when refused half-way: the answer still goes out on this connection.
    const staged = await receiveUpload(dir, req.iterator({ destroyOnReturn: false }), { ...uploadKinds, declaredBytes, ...deps.uploadLimits });
    // Still HEIC: it could not be converted, so the model could not see it, and here nothing else could open it.
    if (space && !uploadKinds.files && staged.type === "image/heic") {
      discardUpload(dir, staged.uploadId);
      throw new UploadError("not_image");
    }
    json(res, 201, staged);
  } catch (error) {
    // Nothing more of it is wanted: what still comes is dropped unread, and
    // soon the connection with it. Not closed at once (nor by "Connection:
    // close"): a sender still writing would be reset before it read why.
    server.arriveWithin(req, REFUSED_UPLOAD_GRACE_MS);
    if (!(error instanceof UploadError)) throw error;
    throw new WebError(({ not_image: 415, too_large: 413, no_space: 507, upload_limit: 429, upload_missing: 409 } as const)[error.code], error.code);
  } finally { load.uploading--; load.active++; }
}

/** Give a staged upload back. Its body is never looked at, nor the epoch: an upload belongs to no epoch. */
export async function discardStagedUpload({ deps, req, res, params, requireOwner }: RequestContext): Promise<void> {
  const uploadId = capture(params, 0);
  await body(req).catch(() => undefined);
  requireOwner();
  discardUpload(required(deps.uploadsDir), uploadId);
  json(res, 200, {});
}
