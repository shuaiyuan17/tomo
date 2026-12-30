import { createHash } from "node:crypto";
import { HOME_SNAPSHOT_MAX_BYTES, homeSnapshotSchema, WebError, type WebHome } from "../protocol.js";
import { homeSceneSchema } from "../../home/scene.js";
import { decodeSnapshotPng } from "../../home/snapshot.js";
import { HOME_PAGE_CSP, HOME_PAGE_FILE } from "../home-page.js";
import { pickEncoding } from "../static-assets.js";
import { body, capture, json, type RequestContext } from "./route.js";

/** The snapshot route's body: the schema's base64 bound plus the JSON envelope around it. */
const HOME_SNAPSHOT_BODY_BYTES = Math.ceil(HOME_SNAPSHOT_MAX_BYTES * 4 / 3) + 4 + 1024;
/** A home picture is served with a CSP of its own: an SVG opened directly can run, fetch and embed nothing. */
export const HOME_ASSET_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

/** The room, validated by the daemon and checked again here before it is served. */
export async function home({ res, rpc }: RequestContext): Promise<void> {
  const home = await rpc({ method: "home" }) as WebHome;
  if (!home || !homeSceneSchema.safeParse(home.scene).success || typeof home.revision !== "string") throw new WebError(503, "home_unavailable");
  json(res, 200, home);
}

/** The room's renderer in one file, for an app's web view: an ordinary API read, like the room it draws. */
export async function homePage({ server: { homePage, compressed }, req, res }: RequestContext): Promise<void> {
  const page = await homePage.read();
  if (!page) throw new WebError(404, "not_found");
  const encoding = pickEncoding(req.headers["accept-encoding"]);
  const bytes = encoding ? await compressed.get(HOME_PAGE_FILE, page.stamp, encoding, page.bytes) : page.bytes;
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-length": bytes.length, "cache-control": "no-store", "x-content-type-options": "nosniff", vary: "accept-encoding",
    ...(encoding ? { "content-encoding": encoding } : {}), "content-disposition": `attachment; filename="${HOME_PAGE_FILE}"`, "content-security-policy": HOME_PAGE_CSP });
  res.end(bytes);
}

/** A home picture, loaded by the renderer's image loader (a same-origin image fetch, not the API header). */
export function homeAsset({ deps, res, params }: RequestContext): void {
  const name = capture(params, 0);
  const file = deps.data.homeAsset(name);
  res.writeHead(200, { "content-type": file.type, "content-length": file.bytes.length, "cache-control": "no-store", "x-content-type-options": "nosniff",
    ...(file.type === "image/svg+xml" ? { "content-security-policy": HOME_ASSET_CSP } : {}) });
  res.end(file.bytes);
}

/**
 * A home model's file, read by the page's own script (with the API header,
 * like any read) and only ever parsed as data. `no-cache` with an ETag of
 * its bytes: the page asks each time, and gets the file again only when it
 * changed.
 */
export function homeModel({ deps, req, res, params }: RequestContext): void {
  const file = deps.data.homeModel(capture(params, 0));
  const etag = `"${createHash("sha256").update(file.bytes).digest("base64url").slice(0, 32)}"`;
  const headers = { etag, "cache-control": "private, no-cache", "x-content-type-options": "nosniff", "content-security-policy": HOME_ASSET_CSP };
  if (req.headers["if-none-match"] === etag) { res.writeHead(304, headers); res.end(); return; }
  res.writeHead(200, { ...headers, "content-type": file.type, "content-length": file.bytes.length });
  res.end(file.bytes);
}

/** A picture of the room for Tomo: a JSON body of at most the schema's size (more than MAX_BODY_BYTES), holding a real PNG. */
export async function homeSnapshot({ req, res, rpc }: RequestContext, epoch: string): Promise<void> {
  const parsed = homeSnapshotSchema.safeParse(await body(req, HOME_SNAPSHOT_BODY_BYTES));
  if (!parsed.success) throw new WebError(400, "invalid_snapshot");
  decodeSnapshotPng(parsed.data.png);
  json(res, 200, await rpc({ method: "home-snapshot", epoch, snapshot: parsed.data }));
}
