import { MAX_UPLOAD_BYTES } from "../uploads.js";
import { WebError, type WebSync } from "../protocol.js";
import { listedCatalog } from "./attachment-kinds.js";
import { json, type FrontContext, type RequestContext, type WebServer } from "./route.js";

/** `/api/v1/pair`, before the login: what a device without the token asks (tailnet-pairing.ts). */
export async function pair({ server, deps, req, res, origin }: FrontContext): Promise<void> {
  req.resume();
  if (req.method === "GET") { json(res, 200, { service: "tomo", pairing: server.pairing.offered(origin) }); return; }
  if (req.method !== "POST") throw new WebError(405, "method_not_allowed");
  const decision = await server.pairing.decide(req, origin);
  if (!decision.ok) {
    deps.onPairRefused?.(decision);
    throw new WebError(403, decision.reason);
  }
  deps.onPaired?.();
  json(res, 200, { accessToken: deps.accessToken });
}

export async function bootstrap({ server, res, session, rpc }: RequestContext): Promise<void> {
  const info = await bootstrapInfo(server, session);
  const { snapshot } = await rpc({ method: "snapshot" }) as WebSync;
  json(res, 200, { ...info, ...snapshot });
}

/** What a page learns at login: GET /bootstrap, or the first frame of /events?bootstrap=1. */
export async function bootstrapInfo(server: WebServer, session: string) {
  const { deps, csrf, homePage, uploadKinds, maxFileBytes, externalOrigin } = server;
  const csrfToken = csrf.bootstrap(session);
  const { sessions, ownerId, setupRequired, spacesUnreadable } = listedCatalog(server);
  const roomPage = await homePage.read();
  return {
    sessions, ownerId, setupRequired, ...(spacesUnreadable ? { spacesUnreadable } : {}), csrfToken, agentName: deps.data.agentName(), locale: deps.data.locale(), ...(externalOrigin ? { externalOrigin } : {}),
    capabilities: {
      streamBootstrap: true, ...(roomPage ? { homePage: roomPage.version } : {}), screen: !!deps.screen, takeover: !!deps.takeover,
      uploads: !!deps.uploadsDir && uploadKinds.images, files: !!deps.uploadsDir && uploadKinds.files,
      maxImageBytes: MAX_UPLOAD_BYTES, maxFileBytes, shelfDelete: deps.data.shelfDeletable(), shelfPin: deps.data.shelfDeletable(), shelfAsk: deps.data.shelfDeletable(), shelfQuote: deps.data.shelfDeletable(),
      todoActions: deps.data.todosWritable(), todoAsk: deps.data.todosWritable(), spaces: true, decisions: true,
    },
  };
}
