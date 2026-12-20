import { clipSearchQuery, subsessionDoneSchema, subsessionMessageSchema, WebError, type TaskAction, type WebTaskAccess } from "../protocol.js";
import { body, cursorParam, json, type RequestContext } from "./route.js";

/** One task the Tasks panel shows: its transcript page, output, command or brief. */
export async function readTask({ deps, res, url, params: [sessionId, taskId, what], rpc }: RequestContext): Promise<void> {
  const access = await rpc({ method: "task", sessionId, taskId, output: what === "output", command: what === "command" }) as WebTaskAccess;
  if (what === "output") { json(res, 200, access.output); return; }
  if (what === "command") { json(res, 200, access.command); return; }
  if (what === "brief") { json(res, 200, await deps.data.subagentBrief(access.sessionKey, taskId)); return; }
  json(res, 200, await deps.data.subagent(access.sessionKey, taskId, { before: cursorParam(url, "before"), after: cursorParam(url, "after") }));
}

/** Stop one running task of the owner conversation, or move it to the background. */
export async function taskAction({ req, res, params: [sessionId, taskId, action], rpc, requireOwner, namedEpoch }: RequestContext): Promise<void> {
  await body(req);
  const ownerId = requireOwner();
  if (sessionId !== ownerId) throw new WebError(403, "owner_dm_only");
  const epoch = namedEpoch();
  json(res, 200, await rpc({ method: "task-action", epoch, sessionId, taskId, action: action as TaskAction }));
}

/** `?q=`: the tasks matching it, older ones included (a client's search). Cut, not refused: a search field is typed into. */
export async function subsessions({ res, url, rpc }: RequestContext): Promise<void> {
  const query = clipSearchQuery(url.searchParams.get("q")?.trim() ?? "");
  json(res, 200, await rpc(query ? { method: "subsessions", query } : { method: "subsessions" }));
}

export async function subsession({ res, params: [id], rpc }: RequestContext): Promise<void> {
  json(res, 200, await rpc({ method: "subsession", id }));
}

/**
 * The owner writes to one of their sub-sessions; the daemon accepts only a
 * task the owner's DM owns. Every other non-DM session stays read-only.
 */
export async function messageSubsession({ req, res, params: [id], rpc, requireOwner, namedEpoch }: RequestContext): Promise<void> {
  const parsed = subsessionMessageSchema.safeParse(await body(req));
  if (!parsed.success) throw new WebError(400, "invalid_message");
  requireOwner();
  const epoch = namedEpoch();
  json(res, 200, await rpc({ method: "subsession-message", epoch, id, input: parsed.data }));
}

/** The owner's Done on a task that needs them. */
export async function markSubsessionDone({ req, res, params: [id], rpc, requireOwner, namedEpoch }: RequestContext): Promise<void> {
  const parsed = subsessionDoneSchema.safeParse(await body(req));
  if (!parsed.success) throw new WebError(400, "invalid_request");
  requireOwner();
  const epoch = namedEpoch();
  json(res, 200, await rpc({ method: "subsession-done", epoch, id, input: parsed.data }));
}
