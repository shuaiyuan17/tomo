import { createHash } from "node:crypto";
import { pushDeviceSchema, pushDeviceTokenSchema } from "../../push/device.js";
import { presenceSchema, WebError } from "../protocol.js";
import { body, json, type RequestContext } from "./route.js";

/** Tomo for iOS turned notifications on, or started with them on. The same token again replaces its entry. */
export async function registerDevice({ req, res, rpc }: RequestContext, epoch: string): Promise<void> {
  const parsed = pushDeviceSchema.safeParse(await body(req));
  if (!parsed.success) throw new WebError(400, "invalid_device");
  json(res, 200, await rpc({ method: "push-register", epoch, device: parsed.data }));
}

export async function unregisterDevice({ req, res, rpc }: RequestContext, epoch: string): Promise<void> {
  const parsed = pushDeviceTokenSchema.safeParse(await body(req));
  if (!parsed.success) throw new WebError(400, "invalid_device");
  json(res, 200, await rpc({ method: "push-unregister", epoch, token: parsed.data.token }));
}

/** This login's page is in use, or no longer (web/src/presence.ts). */
export async function presence({ req, res, session, rpc }: RequestContext, epoch: string): Promise<void> {
  const parsed = presenceSchema.safeParse(await body(req));
  if (!parsed.success) throw new WebError(400, "invalid_presence");
  // The daemon tells logins apart without being given the cookie.
  const login = createHash("sha256").update(session).digest("hex");
  await rpc({ method: "presence", epoch, login, active: parsed.data.active });
  res.writeHead(204).end();
}
