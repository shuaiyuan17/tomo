import { clipSearchQuery, subsessionDoneSchema, subsessionMessageSchema, WebError, type TaskAction, type WebTaskAccess } from "../protocol.js";
import { body, capture, cursorParam, json, type RequestContext } from "./route.js";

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
 * `?groups=1`: the client knows a group's task (`WebSubsession.group`) and asks for them too. A
 * client that does not say so is shown, and may write to, the owner's own tasks only: an older one
 * would take a group's task for the owner's.
 */
function withGroups(url: URL): { groups?: true } {
  return url.searchParams.get("groups") === "1" ? { groups: true } : {};
}

/** `?q=`: the tasks matching it, older ones included (a client's search). Cut, not refused: a search field is typed into. */
export async function subsessions({ res, url, rpc }: RequestContext): Promise<void> {
  const query = clipSearchQuery(url.searchParams.get("q")?.trim() ?? "");
  json(res, 200, await rpc({ method: "subsessions", ...(query ? { query } : {}), ...withGroups(url) }));
}

export async function subsession({ res, url, params, rpc }: RequestContext): Promise<void> {
  const id = capture(params, 0);
  json(res, 200, await rpc({ method: "subsession", id, ...withGroups(url) }));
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
