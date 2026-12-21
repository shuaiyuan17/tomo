import { WebError } from "../protocol.js";
import { spaceCreateSchema, spaceDeleteSchema, spaceInstructionsSaveSchema, spaceUpdateSchema } from "../space-protocol.js";
import { body, capture, json, type RequestContext } from "./route.js";

/** A save carries the whole instructions file (64 KiB at most) as JSON. */
const INSTRUCTIONS_BODY_BYTES = 192 * 1024;

export async function createSpace({ req, res, rpc }: RequestContext, epoch: string): Promise<void> {
  const parsed = spaceCreateSchema.safeParse(await body(req));
  if (!parsed.success) throw new WebError(400, "invalid_space");
  json(res, 200, await rpc({ method: "space-create", epoch, input: parsed.data }));
}

/** Rename, or change the icon. */
export async function updateSpace({ req, res, params, rpc }: RequestContext, epoch: string): Promise<void> {
  const sessionId = capture(params, 0);
  const parsed = spaceUpdateSchema.safeParse(await body(req));
  if (!parsed.success) throw new WebError(400, "invalid_space");
  json(res, 200, await rpc({ method: "space-update", epoch, sessionId, input: parsed.data }));
}

/** Its instructions, transcript and memory go to archives; nothing is deleted. */
export async function deleteSpace({ req, res, params, rpc }: RequestContext, epoch: string): Promise<void> {
  const sessionId = capture(params, 0);
  if (!spaceDeleteSchema.safeParse(await body(req)).success) throw new WebError(400, "invalid_space");
  json(res, 200, await rpc({ method: "space-delete", epoch, sessionId }));
}

export async function spaceInstructions({ res, params, rpc }: RequestContext): Promise<void> {
  json(res, 200, await rpc({ method: "space-instructions", sessionId: capture(params, 0) }));
}

/** The daemon refuses a save over a revision other than the one the page showed (409 space_changed). */
export async function saveSpaceInstructions({ req, res, params, rpc }: RequestContext, epoch: string): Promise<void> {
  const sessionId = capture(params, 0);
  const parsed = spaceInstructionsSaveSchema.safeParse(await body(req, INSTRUCTIONS_BODY_BYTES));
  if (!parsed.success) throw new WebError(400, "invalid_space");
  json(res, 200, await rpc({ method: "space-instructions-save", epoch, sessionId, input: parsed.data }));
}
