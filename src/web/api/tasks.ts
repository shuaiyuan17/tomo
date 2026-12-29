import { clipSearchQuery, subsessionDoneSchema, subsessionMessageSchema, WebError, type TaskAction, type WebSubsessionAttachment, type WebSubsessionDetail, type WebTaskAccess } from "../protocol.js";
import { shelfPdfCsp } from "./shelf.js";
import { body, capture, contentDisposition, cursorParam, json, type RequestContext } from "./route.js";

/** One task the Tasks panel shows: its transcript page, output, command or brief. */
export async function readTask({ deps, res, url, params, rpc }: RequestContext): Promise<void> {
  const sessionId = capture(params, 0);
  const taskId = capture(params, 1);
  const what = capture(params, 2);
  const access = await rpc({ method: "task", sessionId, taskId, output: what === "output", command: what === "command" }) as WebTaskAccess;
  if (what === "output") { json(res, 200, access.output); return; }
  if (what === "command") { json(res, 200, access.command); return; }
  if (what === "brief") { json(res, 200, await deps.data.subagentBrief(access.sessionKey, taskId)); return; }
  json(res, 200, await deps.data.subagent(access.sessionKey, taskId, { before: cursorParam(url, "before"), after: cursorParam(url, "after") }));
}

/** Stop one running task of the owner conversation, or move it to the background. */
export async function taskAction({ req, res, params, rpc, requireOwner, namedEpoch }: RequestContext): Promise<void> {
  const sessionId = capture(params, 0);
  const taskId = capture(params, 1);
  const action = capture(params, 2);
  await body(req);
  const ownerId = requireOwner();
  if (sessionId !== ownerId) throw new WebError(403, "owner_dm_only");
  const epoch = namedEpoch();
  json(res, 200, await rpc({ method: "task-action", epoch, sessionId, taskId, action: action as TaskAction }));
}

/**
 * `?groups=1`: the client knows a group's task (`WebSubsession.group`) and asks for them too;
 * `?projects=1`, the same for a project's (`WebSubsession.parent`). A client that does not say so
 * is shown, and may write to, the owner's own tasks only: an older one would take another
 * session's task for the owner's.
 */
function withGroups(url: URL): { groups?: true; projects?: true } {
  return { ...(url.searchParams.get("groups") === "1" ? { groups: true as const } : {}), ...(url.searchParams.get("projects") === "1" ? { projects: true as const } : {}) };
}

/** `?q=`: the tasks matching it, older ones included (a client's search). Cut, not refused: a search field is typed into. */
export async function subsessions({ res, url, rpc }: RequestContext): Promise<void> {
  const query = clipSearchQuery(url.searchParams.get("q")?.trim() ?? "");
  json(res, 200, await rpc({ method: "subsessions", ...(query ? { query } : {}), ...withGroups(url) }));
}

export async function subsession({ deps, res, url, params, rpc }: RequestContext): Promise<void> {
  const id = capture(params, 0);
  json(res, 200, deps.data.markGoneAttachments(await rpc({ method: "subsession", id, ...withGroups(url) }) as WebSubsessionDetail));
}

/**
 * A file one of the task's reports carries: only one its view, as this page
 * may read it, lists (the latest report's or a past one's), read from the
 * store under that task's key. A picture as one; anything else only ever a
 * download, sandboxed should a browser open it anyway.
 */
export async function subsessionAttachment(ctx: RequestContext): Promise<void> {
  const { deps, req, res } = ctx;
  const { id, fileId, listed } = await listedAttachment(ctx);
  // Read without the API header (http.ts lets an <img> do that): a picture only.
  if (!listed || (req.headers["x-tomo-request"] !== "1" && !listed.image)) throw new WebError(404, "media_not_found");
  const file = deps.data.subsessionAttachment(id, fileId);
  res.writeHead(200, { "content-type": file.type, "content-length": file.bytes.length, "cache-control": "no-store", "x-content-type-options": "nosniff",
    ...(file.name !== undefined ? { "content-disposition": contentDisposition(listed.name), "content-security-policy": "sandbox; default-src 'none'" } : {}) });
  res.end(file.bytes);
}

/**
 * The same file for the page to frame, when it is a PDF by its name and its
 * bytes (as sessionPdf in files.ts): a fetch only asks whether it is, 204 or
 * 404, never the bytes.
 */
export async function subsessionAttachmentPdf(ctx: RequestContext): Promise<void> {
  const { deps, res, url, origin, frame } = ctx;
  const { id, fileId, listed } = await listedAttachment(ctx);
  if (!listed || !/\.pdf$/i.test(listed.name)) throw new WebError(404, "media_not_found");
  const bytes = deps.data.subsessionAttachmentPdf(id, fileId);
  if (!frame) { res.writeHead(204); res.end(); return; }
  res.writeHead(200, { "content-type": "application/pdf", "content-length": bytes.length, "cache-control": "no-store", "x-content-type-options": "nosniff",
    "content-disposition": contentDisposition(listed.name, "inline"), "content-security-policy": shelfPdfCsp(origin, url.searchParams.get("viewer") !== "webkit") });
  res.end(bytes);
}

/** The file a request names, as the task's view (as this page may read it) lists it; `listed` undefined when it does not. */
async function listedAttachment({ url, params, rpc }: RequestContext): Promise<{ id: string; fileId: string; listed: WebSubsessionAttachment | undefined }> {
  const id = capture(params, 0);
  const fileId = capture(params, 1);
  const detail = await rpc({ method: "subsession", id, ...withGroups(url) }) as WebSubsessionDetail;
  return { id, fileId, listed: reportAttachments(detail).find((a) => a.id === fileId) };
}

function reportAttachments(detail: Pick<WebSubsessionDetail, "attachments" | "pastReports">): WebSubsessionAttachment[] {
  return [...(detail.attachments ?? []), ...(detail.pastReports ?? []).flatMap((p) => p.attachments ?? [])];
}

/**
 * The owner writes to one of their sub-sessions; the daemon accepts only a
 * task the owner's DM owns. Every other non-DM session stays read-only.
 */
export async function messageSubsession({ req, res, url, params, rpc, requireOwner, namedEpoch }: RequestContext): Promise<void> {
  const id = capture(params, 0);
  const parsed = subsessionMessageSchema.safeParse(await body(req));
  if (!parsed.success) throw new WebError(400, "invalid_message");
  requireOwner();
  const epoch = namedEpoch();
  json(res, 200, await rpc({ method: "subsession-message", epoch, id, input: parsed.data, ...withGroups(url) }));
}

/** The owner's Done on a task that needs them. */
export async function markSubsessionDone({ req, res, url, params, rpc, requireOwner, namedEpoch }: RequestContext): Promise<void> {
  const id = capture(params, 0);
  const parsed = subsessionDoneSchema.safeParse(await body(req));
  if (!parsed.success) throw new WebError(400, "invalid_request");
  requireOwner();
  const epoch = namedEpoch();
  json(res, 200, await rpc({ method: "subsession-done", epoch, id, input: parsed.data, ...withGroups(url) }));
}
