import type { IncomingMessage, ServerResponse } from "node:http";
import { credentialSubmitSchema, messageInputSchema, modelChangeSchema, permissionDecisionSchema, permissionRevokeSchema, WebError,
  type WebCompaction, type WebRequest } from "../protocol.js";
import { LINK_URL_MAX } from "../link-kind.js";
import type { ServedAsset } from "../link-preview/service.js";
import { body, capture, cursorParam, json, type RequestContext } from "./route.js";

export function sessions({ deps, res }: RequestContext): void {
  const { sessions, ownerId, setupRequired } = deps.data.catalog();
  json(res, 200, { sessions, ownerId, setupRequired });
}

export async function history({ deps, res, url, params }: RequestContext): Promise<void> {
  const sessionId = capture(params, 0);
  json(res, 200, await deps.data.history(sessionId, url.searchParams.get("cursor") ?? undefined));
}

export async function tools({ deps, res, url, params }: RequestContext): Promise<void> {
  const sessionId = capture(params, 0);
  const transcript = url.searchParams.get("transcript") ?? undefined;
  if (transcript !== undefined && !/^[A-Za-z0-9_-]{0,32}$/.test(transcript)) throw new WebError(400, "invalid_cursor");
  json(res, 200, await deps.data.tools(sessionId, { from: cursorParam(url, "from"), after: cursorParam(url, "after"), transcript }));
}

export async function context({ deps, res, params, rpc }: RequestContext): Promise<void> {
  const sessionId = capture(params, 0);
  const value = await deps.data.context(sessionId);
  const recentCompactions = await rpc({ method: "context-events", sessionId }).catch(() => []) as WebCompaction[];
  json(res, 200, { ...value, recentCompactions });
}

/** The model of a conversation the catalog shows, from the daemon (which holds the overrides). */
export async function model({ res, url, rpc }: RequestContext): Promise<void> {
  const sessionId = url.searchParams.get("session") ?? "";
  if (!/^[A-Za-z0-9_-]{43}$/.test(sessionId)) throw new WebError(400, "invalid_session");
  json(res, 200, await rpc({ method: "model", sessionId }));
}

/** A model switch: only the owner's own conversation (groups are read-only in the browser). */
export async function switchModel({ req, res, rpc, currentEpoch, requireOwner }: RequestContext): Promise<void> {
  const epoch = await currentEpoch();
  const parsed = modelChangeSchema.safeParse(await body(req));
  if (!parsed.success) throw new WebError(400, "invalid_model_change");
  const ownerId = requireOwner();
  if (parsed.data.sessionId !== ownerId) throw new WebError(403, "owner_dm_only");
  json(res, 200, await rpc({ method: "model-switch", epoch, sessionId: parsed.data.sessionId, model: parsed.data.model, from: parsed.data.from }));
}

export async function requestStatus({ res, params, rpc }: RequestContext): Promise<void> {
  const requestId = capture(params, 0);
  const value = await rpc({ method: "request", requestId }) as WebRequest;
  json(res, 200, value);
}

export async function sendMessage({ req, res, rpc, requireOwner, namedEpoch }: RequestContext): Promise<void> {
  // Which client sent it comes from its header alone: a body's own `client`, whatever it is, is dropped unread.
  const raw = await body(req);
  if (raw && typeof raw === "object" && !Array.isArray(raw)) delete (raw as Record<string, unknown>).client;
  const parsed = messageInputSchema.safeParse(raw);
  if (!parsed.success) throw new WebError(400, "invalid_message");
  const ownerId = requireOwner();
  if (parsed.data.targetId !== undefined && parsed.data.targetId !== ownerId) throw new WebError(403, "owner_dm_only");
  const epoch = namedEpoch();
  const input = { ...parsed.data, client: webClient(req.headers["x-tomo-client"]) };
  if (!input.client) delete input.client;
  json(res, 202, await rpc({ method: "message", input, epoch }));
}

export async function dismiss({ req, res, params, rpc, requireOwner, namedEpoch }: RequestContext): Promise<void> {
  const requestId = capture(params, 0);
  const epoch = namedEpoch();
  await body(req); // Content is unused; read so the connection stays clean.
  requireOwner();
  json(res, 200, await rpc({ method: "dismiss", requestId, epoch }));
}

export async function compact({ req, res, rpc, requireOwner, namedEpoch }: RequestContext): Promise<void> {
  await body(req);
  requireOwner();
  const epoch = namedEpoch();
  json(res, 202, await rpc({ method: "compact", epoch }));
}

/** Stops the owner conversation's running turn. */
export async function stop({ req, res, rpc, requireOwner, namedEpoch }: RequestContext): Promise<void> {
  await body(req);
  requireOwner();
  const epoch = namedEpoch();
  json(res, 200, await rpc({ method: "stop", epoch }));
}

/**
 * The credential card's answer. Its own route, not /messages, which journals
 * the request to requests.jsonl and draws a chat bubble. Nothing here echoes
 * the body: every refusal is a fixed code, and the value is not logged.
 */
export async function answerCredential({ req, res, params, rpc }: RequestContext, epoch: string): Promise<void> {
  const id = capture(params, 0);
  const parsed = credentialSubmitSchema.safeParse(await body(req));
  if (!parsed.success) throw new WebError(400, "invalid_credential");
  json(res, 200, await rpc({ method: "credential-submit", epoch, id, input: parsed.data }));
}

/** Take back a group's Always allow. */
export async function revokePermission({ req, res, rpc }: RequestContext, epoch: string): Promise<void> {
  const parsed = permissionRevokeSchema.safeParse(await body(req));
  if (!parsed.success) throw new WebError(400, "invalid_revoke");
  json(res, 200, await rpc({ method: "permission-revoke", epoch, grantId: parsed.data.grantId }));
}

/** The permission card's answer, on its own route so nothing is journaled. */
export async function answerPermission({ req, res, params, rpc }: RequestContext, epoch: string): Promise<void> {
  const id = capture(params, 0);
  const parsed = permissionDecisionSchema.safeParse(await body(req));
  if (!parsed.success) throw new WebError(400, "invalid_decision");
  json(res, 200, await rpc({ method: "permission-decide", epoch, id, decision: parsed.data.decision }));
}

export async function linkPreview({ deps, res, url, params: [sessionId] }: RequestContext): Promise<void> {
  const link = url.searchParams.get("url") ?? "";
  if (!link || link.length > LINK_URL_MAX) throw new WebError(400, "invalid_link");
  // Only where the catalog offers cards: the owner's conversation and the owner's equals (data.ts, linkPreviewGroups).
  if (!deps.linkPreviews || !deps.data.catalog().sessions.some((s) => s.id === sessionId && s.linkPreviews)) throw new WebError(404, "link_previews_off");
  json(res, 200, await deps.linkPreviews.preview(link));
}

/** A link card's picture or sound, fetched by the server for the page (link-preview/service.ts). */
export async function linkAsset({ deps, req, res, params }: RequestContext): Promise<void> {
  const id = capture(params, 0);
  const served = !deps.linkPreviews ? undefined : await deps.linkPreviews.asset(id);
  if (!served) throw new WebError(404, "not_found");
  sendLinkAsset(req, res, served);
}

/** A link card's map tile. */
export async function linkTile({ deps, req, res, params: [z, x, y] }: RequestContext): Promise<void> {
  const served = !deps.linkPreviews ? undefined : await deps.linkPreviews.tile(Number(z), Number(x), Number(y));
  if (!served) throw new WebError(404, "not_found");
  sendLinkAsset(req, res, served);
}

/**
 * A link card's picture or sound: bytes the server checked (link-preview/media.ts),
 * never a page. A sound is asked for in ranges (Safari plays nothing otherwise).
 */
function sendLinkAsset(req: IncomingMessage, res: ServerResponse, asset: ServedAsset): void {
  const headers = { "content-type": asset.type, "cache-control": "private, max-age=86400", "x-content-type-options": "nosniff",
    "content-security-policy": "sandbox; default-src 'none'", "accept-ranges": "bytes" };
  const total = asset.bytes.length;
  const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ""));
  if (range && (range[1] || range[2])) {
    const start = range[1] ? Number(range[1]) : Math.max(0, total - Number(range[2]));
    const end = range[1] && range[2] ? Math.min(Number(range[2]), total - 1) : total - 1;
    if (start >= total || start > end) {
      res.writeHead(416, { ...headers, "content-range": `bytes */${total}` });
      res.end();
      return;
    }
    res.writeHead(206, { ...headers, "content-range": `bytes ${start}-${end}/${total}`, "content-length": end - start + 1 });
    res.end(asset.bytes.subarray(start, end + 1));
    return;
  }
  res.writeHead(200, { ...headers, "content-length": total });
  res.end(asset.bytes);
}

/**
 * The client a message came from, by its `X-Tomo-Client` header: `ios/<version>`
 * (or bare `ios`) is Tomo for iOS. Anything else, or none (the browser, an older
 * app), is the web UI itself.
 */
function webClient(header: string | string[] | undefined): "ios" | undefined {
  return typeof header === "string" && /^ios(?:\/[0-9A-Za-z.+-]{1,32})?$/.test(header) ? "ios" : undefined;
}
