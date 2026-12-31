import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { createHmac, randomBytes } from "node:crypto";
import { realpath } from "node:fs/promises";
import { MAX_UPLOAD_BYTES, MAX_UPLOAD_FILE_BYTES, type ReceiveOptions } from "./uploads.js";
import type { WebData } from "./data.js";
import type { MachineMonitor } from "../machine/monitor.js";
import type { ScreenLoop } from "./screen.js";
import type { TakeoverHost } from "./takeover.js";
import { MemoryReadError } from "../workspace/memory-reader.js";
import { checkRequest, CsrfTokens, securityHeaders } from "./security.js";
import { CompressedAssets } from "./static-assets.js";
import { HomePageFile } from "./home-page.js";
import { WebAccess } from "./access.js";
import { webConfigSchema } from "./config.js";
import { TailnetPairing, type PairDecision, type TailnetPairingOptions } from "./tailnet-pairing.js";
import { rpcTimeoutMs, WebError, type EventEnvelope, type Rpc } from "./protocol.js";
import type { LinkPreviews } from "./link-preview/service.js";
import { BundleFiles } from "./bundle-files.js";
import { json, type FrontContext, type RequestContext, type Route, type WebServer } from "./api/route.js";
import { findRoute } from "./api/routes.js";
import { UPLOAD_MIN_BYTES_PER_MS } from "./api/files.js";

export interface HttpDependencies {
  accessToken: string;
  externalOrigin?: string;
  now?: () => number;
  data: WebData;
  assetsDir: string;
  /** Copies of earlier bundles' hashed files, for pages opened before an upgrade (kept-assets.ts). */
  keptAssetsDir?: string;
  /** index.html went out from another build than the last time: its files are in use now (kept-assets.ts). */
  onNewBundle?: () => void;
  /** One RPC to the daemon; `timeoutMs`: its deadline (default rpcTimeoutMs(method)). */
  rpc(value: Rpc, timeoutMs?: number): Promise<unknown>;
  subscribe(fn: (event: EventEnvelope) => void): () => void;
  /** The figures of the machine Tomo runs on (src/machine/); absent: unavailable. */
  machine?: Pick<MachineMonitor, "view">;
  /** The shared desktop capture loop; absent where the screen cannot be captured. */
  screen?: ScreenLoop;
  /** Browser takeover: the bridge and the one view (takeover.ts); absent: takeover is unavailable. */
  takeover?: TakeoverHost;
  /** Where uploads wait to be sent (uploads.ts); absent: uploads are unavailable. */
  uploadsDir?: string;
  /** Which uploads `uploadsDir` takes (default: images only). Images follow
   *  saveInboundImages, other files saveInboundFiles. */
  uploadKinds?: { images: boolean; files: boolean };
  /** Overrides for tests: the largest file taken, and how free space is read. */
  uploadLimits?: Pick<ReceiveOptions, "maxFileBytes" | "disk">;
  /** Link cards (link-preview/service.ts); absent: links stay links. */
  linkPreviews?: LinkPreviews;
  /** Pairing by Tailscale identity (tailnet-pairing.ts); off when absent. */
  tailnetPairing?: TailnetPairingOptions;
  /** A device was given the access token by its Tailscale identity (for the daemon log). */
  onPaired?: () => void;
  /** Overrides for tests: BODY_TIMEOUT_MS, UPLOAD_TIMEOUT_MS, STREAM_HEARTBEAT_MS. */
  limits?: { bodyMs?: number; uploadMs?: number; heartbeatMs?: number };
  /** A pairing was refused, and why (for the daemon log; never the token). */
  onPairRefused?: (refusal: Extract<PairDecision, { ok: false }>) => void;
}

/** Idle socket timeout; every RPC deadline (e.g. USAGE_RPC_TIMEOUT_MS) stays under it. */
export const SOCKET_TIMEOUT_MS = 30_000;
/** Timed per request: node's `requestTimeout` is one value for all and checked only every 30 s. */
const BODY_TIMEOUT_MS = 10_000;
/** The same once the request has shown a login session. */
const SESSION_BODY_TIMEOUT_MS = 30_000;
/** Plus the size's time at UPLOAD_MIN_BYTES_PER_MS; the idle timeout still ends a stalled one sooner. */
const UPLOAD_TIMEOUT_MS = 10 * 60_000;
/** All of one request's RPC waits, under the socket timeout, so a stalled daemon ends in 503 daemon_timeout. */
export const REQUEST_RPC_BUDGET_MS = SOCKET_TIMEOUT_MS - 4_000;

/** What the front door needs beyond what a route's handler sees. */
interface FrontDoor {
  server: WebServer;
  bundle: BundleFiles;
  externalOrigin?: string;
  /** The port bound, once listening (the Host and Origin checks name it). */
  port: number;
  bodyMs: number;
  sessionBodyMs: number;
}

export async function startWebHttp(port: number, deps: HttpDependencies) {
  const { server, externalOrigin } = webServer(deps);
  const front: FrontDoor = {
    server, bundle: new BundleFiles(deps, server.compressed), externalOrigin, port,
    bodyMs: deps.limits?.bodyMs ?? BODY_TIMEOUT_MS, sessionBodyMs: deps.limits?.bodyMs ?? SESSION_BODY_TIMEOUT_MS,
  };
  // node's own limit is only the backstop: arriveWithin holds each request to its own.
  const http = createServer({ maxHeaderSize: 16 * 1024, requestTimeout: server.uploadMs + Math.ceil(server.maxUploadBytes / UPLOAD_MIN_BYTES_PER_MS) + 60_000 }, (req, res) => {
    server.arriveWithin(req, front.bodyMs);
    for (const [key, value] of Object.entries(securityHeaders)) res.setHeader(key, value);
    void handle(front, req, res).catch((error: unknown) => {
      if (res.headersSent) { res.destroy(); return; }
      const err = error instanceof WebError ? error : error instanceof MemoryReadError
        ? new WebError(({ invalid_path: 400, not_found: 404, limit: 413, unavailable: 503 } as const)[error.code], `memory_${error.code}`)
        : new WebError(503, "service_unavailable");
      json(res, err.status, { ...err.detail, error: err.code });
      req.resume();
    });
  });
  http.maxConnections = 64;
  http.headersTimeout = 10_000;
  http.setTimeout(SOCKET_TIMEOUT_MS);
  http.on("timeout", (socket: Socket) => socket.destroy());
  // Bad header syntax is never allowed to escape as a process error.
  http.on("clientError", (_err, socket) => socket.destroy());

  const { streams, screenStreams, takeoverStreams } = server;
  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(port, "127.0.0.1", () => { http.off("error", reject); resolve(); });
  });
  // Keep runtime listener errors local even after the startup promise settles.
  http.on("error", () => { for (const stream of [...streams, ...screenStreams, ...takeoverStreams]) stream.destroy(); });
  front.port = (http.address() as { port: number }).port;
  // The bundle's brotli copies, made now rather than on the first page load.
  void realpath(deps.assetsDir).then((root) => server.compressed.warm(root), () => undefined);
  return { port: front.port, async close() {
    for (const stream of [...streams, ...screenStreams, ...takeoverStreams]) stream.destroy();
    deps.takeover?.close();
    http.closeAllConnections();
    await new Promise<void>((resolve) => http.close(() => resolve()));
  } };
}

function webServer(deps: HttpDependencies): { server: WebServer; externalOrigin?: string } {
  const csrf = new CsrfTokens(deps.now);
  const mcpRevKey = randomBytes(32);
  const uploadKinds = deps.uploadKinds ?? { images: true, files: false };
  const access = new WebAccess(deps.accessToken, deps.now);
  const externalOrigin = webConfigSchema.shape.externalOrigin.parse(deps.externalOrigin);
  const maxFileBytes = deps.uploadLimits?.maxFileBytes ?? MAX_UPLOAD_FILE_BYTES;
  const arrival = new WeakMap<IncomingMessage, NodeJS.Timeout>();
  const server: WebServer = {
    deps, csrf, access, uploadKinds, maxFileBytes, ...(externalOrigin ? { externalOrigin } : {}),
    pairing: new TailnetPairing(deps.tailnetPairing ?? { enabled: false }, externalOrigin),
    homePage: new HomePageFile(deps.assetsDir),
    compressed: new CompressedAssets(deps.assetsDir),
    maxUploadBytes: uploadKinds.files ? Math.max(MAX_UPLOAD_BYTES, maxFileBytes) : MAX_UPLOAD_BYTES,
    uploadMs: deps.limits?.uploadMs ?? UPLOAD_TIMEOUT_MS,
    load: { active: 0, uploading: 0, downloading: 0, inspecting: false },
    streams: new Set(), screenStreams: new Set(), takeoverStreams: new Set(),
    mcpRev: (name, digest) => createHmac("sha256", mcpRevKey).update(`${name}\0${digest}`).digest("hex").slice(0, 32),
    arriveWithin: (req, ms) => {
      clearTimeout(arrival.get(req));
      if (req.complete) return;
      const timer = setTimeout(() => { if (!req.complete) req.socket.destroy(); }, ms);
      timer.unref();
      arrival.set(req, timer);
    },
  };
  return { server, externalOrigin };
}

/**
 * In this order: Host and exact Origin, the API header or a Fetch Metadata
 * exemption, pairing, the login cookie, streams, bundle, limits, the route's gate.
 */
async function handle(front: FrontDoor, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const { server } = front;
  const { deps, load } = server;
  const started = performance.now();
  const api = req.url?.startsWith("/api/") ?? false;
  const exempt = headerExemption(req);
  const origin = checkRequest(req, front.port, api && !exempt, front.externalOrigin);
  if (exempt) requireSameOriginFetch(req, exempt);
  const frame = exempt === "frame";
  const url = new URL(req.url!, origin);
  const found = api ? findRoute(req.method, url.pathname) : undefined;
  const at: FrontContext = { server, deps, req, res, url, origin };
  // Before the login check: what a device without the token asks.
  if (found?.route.gate === "pair") { await found.route.handle(at); return; }
  const bootstrap = found?.route.gate === "bootstrap";
  const session = api ? (bootstrap ? server.access.bootstrap(req, res, url, origin) : server.access.require(req, origin)) : undefined;
  if (session === undefined) {
    if (req.method !== "GET") throw new WebError(405, "method_not_allowed");
    await front.bundle.serve(url.pathname, req, res);
    return;
  }
  if (!bootstrap) server.arriveWithin(req, front.sessionBodyMs);
  const ctx = requestContext(at, session, found?.params ?? [], frame, started);
  if (found?.route.gate === "stream") { await runGate(found.route, ctx); return; }
  if (load.active >= 8) throw new WebError(429, "request_limit");
  // One bounded disk inspection (TODOs, memory, context) at a time across
  // clients; chat, SSE and the other reads stay available meanwhile.
  const inspection = req.method === "GET" && isInspection(url.pathname);
  if (inspection && load.inspecting) throw new WebError(429, "inspection_busy");
  if (inspection) load.inspecting = true;
  load.active++;
  try {
    if (!found) throw new WebError(404, "not_found");
    await runGate(found.route, ctx);
  } finally { load.active--; if (inspection) load.inspecting = false; }
}

/** A read the page makes without our API header, because the element that makes it cannot send one. */
type HeaderExemption = "media" | "frame" | "video";

/** Which exemption a request asks for, by its method, URL and Sec-Fetch-Dest; the URL patterns do not overlap. */
function headerExemption(req: IncomingMessage): HeaderExemption | undefined {
  if (req.method !== "GET") return undefined;
  const url = req.url ?? "";
  const dest = req.headers["sec-fetch-dest"];
  // An <img> cannot send our header, so media, outgoing and tool pictures and home
  // pictures need a same-origin image fetch instead (a hostile <img> is cross-site).
  if (/^\/api\/v1\/sessions\/[A-Za-z0-9_-]{43}\/(?:media(?:\?|$)|(?:outgoing|tool-images)\/[a-f0-9]{32}$)/.test(url)
    // The page adds `?r=<revision>` so a replaced picture is fetched again; the query is otherwise ignored.
    || /^\/api\/v1\/home\/assets\/[^/?#]+(?:\?[^#]*)?$/.test(url)
    // A picture a sub-session's report carries (its route checks the task's view lists it, and serves a file that is not a picture only with the header).
    || /^\/api\/v1\/subsessions\/s[1-9]\d{0,8}\/attachments\/[a-f0-9]{32}(?:\?(?:groups=1|projects=1|groups=1&projects=1))?$/.test(url)
    // A link card's picture, sound or map tile (link-preview/service.ts), fetched by the server for the page.
    || /^\/api\/v1\/link-(?:assets\/[a-f0-9]{32}|tiles\/\d{1,2}\/\d{1,6}\/\d{1,6})$/.test(url)) return "media";
  // A Shelf page (or one in a project's files, by the same handlers) cannot send our header either: exempt only as a same-origin
  // iframe navigation of the shelf file or PDF route, served under its CSP.
  // A browser sending no Sec-Fetch-Dest is not exempt.
  // A PDF in a chat (a file card's preview) loads the same way, from the
  // session's PDF route, or a report's file from its own: the same gates as the file and outgoing routes,
  // served only when the bytes are a PDF, with shelfPdfCsp.
  if (dest === "iframe" && (/^\/api\/v1\/(?:shelf|spaces\/[A-Za-z0-9_-]{43}\/files)\/(?:file|pdf)\?[^#]*$/.test(url) || /^\/api\/v1\/sessions\/[A-Za-z0-9_-]{43}\/pdf\?[^#]*$/.test(url)
    || /^\/api\/v1\/subsessions\/s[1-9]\d{0,8}\/attachments\/[a-f0-9]{32}\/pdf\?[^#]*$/.test(url))) return "frame";
  // A shelf video, or a chat's, read by the page's <video> (which cannot send the
  // header either, and asks in ranges): a same-origin video read only. Served only
  // for a video name, as a video type with nosniff (api/video.ts).
  if (dest === "video" && /^\/api\/v1\/(?:shelf|sessions\/[A-Za-z0-9_-]{43}|spaces\/[A-Za-z0-9_-]{43}\/files)\/video\?[^#]*$/.test(url)) return "video";
  return undefined;
}

/** An exempt request must say it is same-origin, and be the kind of fetch its exemption is for. */
function requireSameOriginFetch(req: IncomingMessage, exempt: HeaderExemption): void {
  const site = req.headers["sec-fetch-site"];
  const allowed = exempt === "frame" ? site === "same-origin" && req.headers["sec-fetch-mode"] === "navigate"
    : exempt === "video" ? site === "same-origin"
    : site === "same-origin" && ["image", "empty", "audio"].includes(String(req.headers["sec-fetch-dest"] ?? ""));
  if (!allowed) throw new WebError(403, "same_origin_required");
}

/** A read of the disk that is bounded but slow (TODOs, memory, a session's context). */
function isInspection(pathname: string): boolean {
  return pathname === "/api/v1/todos" || pathname.startsWith("/api/v1/memory/") || /^\/api\/v1\/sessions\/[^/]+\/context$/.test(pathname);
}

/** The gate parts of one request behind the login (`started`: when it arrived, for its RPC budget). */
function requestContext(at: FrontContext, session: string, params: string[], frame: boolean, started: number): RequestContext {
  const { deps, req } = at;
  /** This request passed `requireOwner`. */
  let ownerKnown = false;
  const rpc = (input: Rpc): Promise<unknown> => {
    // Every write is the owner's alone. A write route that never asked for the
    // owner gets nothing from the daemon but its epoch (which a gate reads).
    if (req.method !== "GET" && !ownerKnown && input.method !== "epoch") return Promise.reject(new WebError(503, "service_unavailable"));
    const left = REQUEST_RPC_BUDGET_MS - (performance.now() - started);
    if (left <= 0) return Promise.reject(new WebError(503, "daemon_timeout"));
    return deps.rpc(input, Math.min(rpcTimeoutMs(input.method), left));
  };
  // A write also needs an owner conversation. Routes differ in what they check
  // first (so in which refusal a doubly wrong request gets): hence the parts
  // beside `ownerWrite`.
  const requireOwner = (): string => {
    const { ownerId } = deps.data.catalog();
    if (!ownerId) throw new WebError(409, "owner_setup_required");
    ownerKnown = true;
    return ownerId;
  };
  /** The epoch the page was loaded under, checked against the daemon's now. */
  const currentEpoch = async (): Promise<string> => {
    const epoch = req.headers["x-tomo-epoch"];
    if (typeof epoch !== "string" || epoch !== await rpc({ method: "epoch" })) throw new WebError(409, "epoch_changed");
    return epoch;
  };
  /** The epoch the request names, checked for its shape only: the daemon compares it when it takes the RPC. */
  const namedEpoch = (): string => {
    const epoch = req.headers["x-tomo-epoch"];
    if (typeof epoch !== "string" || !/^[a-f0-9-]{36}$/.test(epoch)) throw new WebError(409, "epoch_required");
    return epoch;
  };
  return { ...at, session, params, frame, rpc, requireOwner, currentEpoch, namedEpoch };
}

/** The whole gate, the default for a new write: CSRF and JSON, the current epoch, the owner. Returns the epoch. */
async function ownerWrite({ server, req, session, currentEpoch, requireOwner }: RequestContext): Promise<string> {
  server.csrf.verify(req, session);
  const epoch = await currentEpoch();
  requireOwner();
  return epoch;
}

/** Run `route`'s gate (api/routes.ts says what each checks), then its handler. */
async function runGate(route: Exclude<Route, { gate: "pair" }>, ctx: RequestContext): Promise<void> {
  switch (route.gate) {
    case "bootstrap": case "stream": case "read":
      return route.handle(ctx);
    case "owner-read":
      ctx.requireOwner();
      return route.handle(ctx);
    case "owner":
      return route.handle(ctx, await ownerWrite(ctx));
    case "csrf":
      ctx.server.csrf.verify(ctx.req, ctx.session, route.contentType);
      return route.handle(ctx);
  }
}
