import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { discardUpload, MAX_UPLOAD_BYTES, MAX_UPLOAD_FILE_BYTES, peekUpload, receiveUpload, UploadError, type ReceiveOptions } from "./uploads.js";
import { constants } from "node:fs";
import { open, realpath, type FileHandle } from "node:fs/promises";
import { resolve, sep } from "node:path";
import type { WebData } from "./data.js";
import type { MachineMonitor } from "../machine/monitor.js";
import { SCREEN_RATES, type ScreenLoop, type ScreenRate } from "./screen.js";
import { MemoryReadError } from "../workspace/memory-reader.js";
import { checkRequest, CsrfTokens, securityHeaders } from "./security.js";
import { ASSET_NAME } from "./kept-assets.js";
import { CompressedAssets, compressDynamic, IMMUTABLE_CACHE, localizeIndexHtml, MIN_COMPRESS_BYTES, pickEncoding, THEME_INIT_CACHE } from "./static-assets.js";
import { HOME_PAGE_CSP, HOME_PAGE_FILE, HomePageFile } from "./home-page.js";
import { WebAccess } from "./access.js";
import { webConfigSchema } from "./config.js";
import { mcpView } from "./config-view.js";
import type { McpConfigEdit } from "../mcp/config-edit.js";
import { PAIR_PATH, TailnetPairing, type PairDecision, type TailnetPairingOptions } from "./tailnet-pairing.js";
import { clipSearchQuery, credentialSubmitSchema, groupPolicyMoveSchema, groupPolicySaveSchema, permissionDecisionSchema, permissionRevokeSchema, personaWriteSchema, cronChangeSchema, cronCreateSchema, cronEditSchema, settingSaveSchema, WEB_SETTING_KEYS, type WebSettingKey, HOME_SNAPSHOT_MAX_BYTES, homeSnapshotSchema, MAX_BODY_BYTES, MAX_BUFFER_BYTES, mcpAddSchema, mcpLoginCompleteSchema, mcpLoginSchema, mcpRemoveSchema, mcpToggleSchema, mcpReconnectSchema, messageInputSchema, restartSchema, modelChangeSchema, voiceLanguageChangeSchema, rpcTimeoutMs, WebError,
  type EventEnvelope, type Rpc, type TaskAction, type WebCompaction, type WebHome, type WebMcpEditResult, type WebMcpLive, type WebRequest, type WebStreamSnapshot, type WebSync, type WebTaskAccess, type WebUsage, SUBSESSION_ID, subsessionDoneSchema, subsessionMessageSchema } from "./protocol.js";
import type { WebSkillsLive } from "./protocol.js";
import { homeSceneSchema } from "../home/scene.js";
import { SUBAGENT_ID } from "./sdk-transcript.js";
import { SERVER_NAME_RE } from "../mcp/names.js";
import { decodeSnapshotPng } from "../home/snapshot.js";
import { PERSONA_MAX_BYTES } from "./persona-files.js";
import type { LinkPreviews, ServedAsset } from "./link-preview/service.js";
import { LINK_URL_MAX } from "./link-kind.js";

/** The permission card's answer: POST /api/v1/permissions/<request id>. */
const PERMISSION_PATH = /^\/api\/v1\/permissions\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
/** The credential card's answer: POST /api/v1/credentials/<request id>. */
const CREDENTIAL_PATH = /^\/api\/v1\/credentials\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
/** A persona file's save: PUT /api/v1/persona/<name> (the name is checked against the four in persona-files.ts). */
const PERSONA_PATH = /^\/api\/v1\/persona\/([A-Z]{1,16}\.md)$/;
/** Its body: the file's cap, every byte escaped at worst as a two-character JSON escape, and the envelope. */
const PERSONA_BODY_BYTES = PERSONA_MAX_BYTES * 2 + 1024;
/** The snapshot route's body: the schema's base64 bound plus the JSON envelope around it. */
export const HOME_SNAPSHOT_BODY_BYTES = Math.ceil(HOME_SNAPSHOT_MAX_BYTES * 4 / 3) + 4 + 1024;
/** A home picture is served with a CSP of its own: an SVG opened directly can run, fetch and embed nothing. */
export const HOME_ASSET_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
/**
 * A Shelf page (an .html file from `<workspace>/shelf/`) shown in the page's
 * iframe. Sandboxed without allow-same-origin, so it runs in an opaque
 * origin: no cookie, no way past the API's checks, nothing of the app's to
 * read; with no network (`connect-src 'none'`, inline scripts, styles and
 * data: pictures only) and no pop-ups (a new window could carry data out in
 * its URL). The iframe carries the same sandbox attribute. Framed only by
 * the app's own origin, named exactly (`origin`: the checked request origin).
 */
export function shelfPageCsp(origin: string): string {
  return "sandbox allow-scripts allow-forms allow-modals; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; "
    + `img-src data: blob:; media-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors ${origin}`;
}
/**
 * A shelf PDF shown in the page's iframe by the browser's own viewer
 * (`/api/v1/shelf/pdf`), and a chat's PDF the same way
 * (`/api/v1/sessions/:id/pdf`). Sandboxed (an opaque origin, as every other shelf
 * file), which Chrome's and Firefox's viewers accept, except when the page
 * asks for `viewer=webkit`: Safari's viewer shows nothing in a sandboxed
 * document, so there the PDF is in the app's own origin. What keeps that
 * safe is that it is never a page: served only when the bytes start with
 * `%PDF-`, always as `application/pdf` with `nosniff`, so a browser either
 * hands it to its PDF viewer or downloads it; should anything still parse it
 * as HTML, `default-src 'none'` lets it run, load and submit nothing. Framed
 * only by the app's own origin (`origin`).
 */
export function shelfPdfCsp(origin: string, sandboxed = true): string {
  return `${sandboxed ? "sandbox; " : ""}default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors ${origin}`;
}
/** A shelf file fetched as bytes is only ever a download. */
const DOWNLOAD_CSP = "sandbox; default-src 'none'";

/**
 * App icons and the web manifest, served like the bundle: public, no cookie.
 * Browsers fetch them without our headers or credentials (a favicon or
 * manifest request never carries the CSRF header), and they reveal nothing.
 */
const ICON_FILES = new Set(["/favicon.svg", "/favicon.ico", "/apple-touch-icon.png", "/icon-192.png", "/icon-512.png", "/manifest.webmanifest", "/theme-init.js"]);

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
/**
 * How long a request may take to arrive whole. Timed per request here, not by
 * node's `requestTimeout`, which has one value for every request and is only
 * checked every 30 s.
 */
const BODY_TIMEOUT_MS = 10_000;
/** The same once the request has shown a login session. */
const SESSION_BODY_TIMEOUT_MS = 30_000;
/**
 * The same for an upload, once it has passed every check, plus the time its
 * size takes at UPLOAD_MIN_BYTES_PER_MS: a large file on a slow connection.
 * The idle timeout still applies, so one that stalls goes long before.
 */
const UPLOAD_TIMEOUT_MS = 10 * 60_000;
/** 64 KB/s: 2 GB may take about nine hours (under UPLOAD_TTL_MS, so what was attached beside it is still there). */
export const UPLOAD_MIN_BYTES_PER_MS = 64;
/** How long a refused upload's sender has to read the answer before the connection goes. */
const REFUSED_UPLOAD_GRACE_MS = 2_000;
const STREAM_HEARTBEAT_MS = 15_000;
const MOBILE_HEARTBEAT_MS = 5_000;
/** A /screen client is dropped after this many heartbeats in a row on one unfinished frame. */
const STALLED_HEARTBEATS = 4;
/**
 * What all the RPCs of one HTTP request may wait together (an epoch check
 * then the write, say): under the socket timeout, so waiting on a stalled
 * daemon ends in 503 daemon_timeout rather than a connection dropped
 * mid-request. It bounds the RPC waits only, not local work around them.
 */
export const REQUEST_RPC_BUDGET_MS = SOCKET_TIMEOUT_MS - 4_000;

const SUBSESSION_PATH = new RegExp(`^/api/v1/subsessions/(${SUBSESSION_ID.source.slice(1, -1)})$`);
const SUBSESSION_MESSAGE_PATH = new RegExp(`^/api/v1/subsessions/(${SUBSESSION_ID.source.slice(1, -1)})/messages$`);
const SUBSESSION_DONE_PATH = new RegExp(`^/api/v1/subsessions/(${SUBSESSION_ID.source.slice(1, -1)})/done$`);
/**
 * The task routes take a task id as `SUBAGENT_ID` (no `.` or `:`), narrower
 * than the board's `BOARD_TASK_ID` (protocol.ts): a listed task whose id held
 * either would answer 404 here.
 */
const ROUTE_TASK_ID = SUBAGENT_ID.source.slice(1, -1);
const TASK_ACTION_PATH = new RegExp(`^/api/v1/sessions/([A-Za-z0-9_-]{43})/tasks/(${ROUTE_TASK_ID})/(stop|background)$`);
const TASK_READ_PATH = new RegExp(`^/api/v1/sessions/([A-Za-z0-9_-]{43})/tasks/(${ROUTE_TASK_ID})/(transcript|output|command|brief)$`);

const SETTING_PATH = new RegExp(`^/api/v1/settings/(${WEB_SETTING_KEYS.join("|")})$`);
const GROUP_POLICY_PATH = /^\/api\/v1\/group-policies\/([A-Za-z0-9_-]{43})(\/move)?$/;

/** Bundle files read at once; the rest wait (see `serveAsset`). */
const MAX_ASSET_READS = 8;
const MAX_ASSET_WAITING = 256;

export async function startWebHttp(port: number, deps: HttpDependencies) {
  const csrf = new CsrfTokens(deps.now);
  // The `rev` of an mcpServers entry the page sees: keyed with a secret of
  // this process, so it identifies a version without revealing anything
  // about the entry (the plain digest stays here and in the daemon).
  const mcpRevKey = randomBytes(32);
  const mcpRev = (name: string, digest: string) => createHmac("sha256", mcpRevKey).update(`${name}\0${digest}`).digest("hex").slice(0, 32);
  const sameRev = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
  const uploadKinds = deps.uploadKinds ?? { images: true, files: false };
  const access = new WebAccess(deps.accessToken, deps.now);
  const externalOrigin = webConfigSchema.shape.externalOrigin.parse(deps.externalOrigin);
  const pairing = new TailnetPairing(deps.tailnetPairing ?? { enabled: false }, externalOrigin);
  const streams = new Set<ServerResponse>();
  const screenStreams = new Set<ServerResponse>();
  let active = 0;
  /** The build index.html was last served from. */
  let bundle = "";
  /** Uploads whose body is still arriving: counted apart from `active`, so slow ones do not hold up the page for minutes. */
  let uploading = 0;
  /** File downloads still being read, for the same reason. */
  let downloading = 0;
  let inspecting = false;
  /**
   * Bundle files being read, apart from `active`. A page asks for dozens at once, so past the limit they
   * wait their turn instead of a 429: a refused script is not asked for again, and the page would go
   * without it until a reload. Only a line longer than any page makes (MAX_ASSET_WAITING) is refused.
   */
  let serving = 0;
  const waiting: Array<() => void> = [];
  const serveAsset = async (serve: () => Promise<void>): Promise<void> => {
    // A slot given up is handed straight to the next in line, so `serving` stays as it is.
    if (serving >= MAX_ASSET_READS && waiting.length >= MAX_ASSET_WAITING) throw new WebError(429, "request_limit");
    if (serving >= MAX_ASSET_READS) await new Promise<void>((resolve) => { waiting.push(resolve); });
    else serving++;
    try { await serve(); } finally {
      const next = waiting.shift();
      if (next) next(); else serving--;
    }
  };
  let boundPort = port;
  const compressed = new CompressedAssets();
  const homePage = new HomePageFile(deps.assetsDir);
  const bodyMs = deps.limits?.bodyMs ?? BODY_TIMEOUT_MS;
  const sessionBodyMs = deps.limits?.bodyMs ?? SESSION_BODY_TIMEOUT_MS;
  const uploadMs = deps.limits?.uploadMs ?? UPLOAD_TIMEOUT_MS;
  const maxFileBytes = deps.uploadLimits?.maxFileBytes ?? MAX_UPLOAD_FILE_BYTES;
  const maxUploadBytes = uploadKinds.files ? Math.max(MAX_UPLOAD_BYTES, maxFileBytes) : MAX_UPLOAD_BYTES;
  const arrival = new WeakMap<IncomingMessage, NodeJS.Timeout>();
  /** Drop the connection if `req` has not arrived whole in `ms` (replaces its earlier limit). */
  const arriveWithin = (req: IncomingMessage, ms: number) => {
    clearTimeout(arrival.get(req));
    if (req.complete) return;
    const timer = setTimeout(() => { if (!req.complete) req.socket.destroy(); }, ms);
    timer.unref();
    arrival.set(req, timer);
  };
  // node's own limit is only the backstop: arriveWithin holds each request to its own.
  const server = createServer({ maxHeaderSize: 16 * 1024, requestTimeout: uploadMs + Math.ceil(maxUploadBytes / UPLOAD_MIN_BYTES_PER_MS) + 60_000 }, (req, res) => {
    arriveWithin(req, bodyMs);
    for (const [key, value] of Object.entries(securityHeaders)) res.setHeader(key, value);
    void handle(req, res).catch((error: unknown) => {
      if (res.headersSent) { res.destroy(); return; }
      const err = error instanceof WebError ? error : error instanceof MemoryReadError
        ? new WebError(({ invalid_path: 400, not_found: 404, limit: 413, unavailable: 503 } as const)[error.code], `memory_${error.code}`)
        : new WebError(503, "service_unavailable");
      json(res, err.status, { error: err.code });
      req.resume();
    });
  });
  server.maxConnections = 64;
  server.headersTimeout = 10_000;
  server.setTimeout(SOCKET_TIMEOUT_MS);
  server.on("timeout", (socket) => socket.destroy());
  // Bad header syntax is never allowed to escape as a process error.
  server.on("clientError", (_err, socket) => socket.destroy());

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const started = performance.now();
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
    // THE GATE OF EVERY WRITE, behind the exact Origin (checkRequest) and the
    // login cookie (access.require). The login is the owner's, so a write needs
    // one more thing: an owner conversation, whose id is returned. The routes
    // differ in what they check first, and so in which refusal a request that
    // is wrong twice gets: hence the parts beside `ownerWrite`.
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
    /** The whole gate, the default for a new write: CSRF and JSON, the current epoch, the owner. Returns the epoch. */
    const ownerWrite = async (): Promise<string> => {
      csrf.verify(req, session!);
      const epoch = await currentEpoch();
      requireOwner();
      return epoch;
    };
    const api = req.url?.startsWith("/api/") ?? false;
    // An <img> cannot send our x-tomo-request header, so the media endpoint
    // (GET, read-only, cookie-authenticated like every API) instead requires
    // a same-origin image fetch: a hostile page's <img> is cross-site.
    // The same holds for a picture the agent sent (`/outgoing/<id>`).
    // A home picture (`/home/assets/<name>`) is loaded the same way, by the renderer's image loader.
    const mediaRequest = req.method === "GET" && (/^\/api\/v1\/sessions\/[A-Za-z0-9_-]{43}\/(?:media(?:\?|$)|outgoing\/[a-f0-9]{32}$)/.test(req.url ?? "")
      // The page adds `?r=<revision>` so a replaced picture is fetched again; the query is otherwise ignored.
      || /^\/api\/v1\/home\/assets\/[^/?#]+(?:\?[^#]*)?$/.test(req.url ?? "")
      // A link card's picture, sound or map tile (link-preview/service.ts), fetched by the server for the page.
      || /^\/api\/v1\/link-(?:assets\/[a-f0-9]{32}|tiles\/\d{1,2}\/\d{1,6}\/\d{1,6})$/.test(req.url ?? ""));
    // A Shelf page loads in the page's iframe, a navigation that cannot carry
    // our header either: allowed only as a same-origin iframe navigation of
    // the shelf file route (a sandboxed page navigating itself is cross-site),
    // and served only for an .html name, with shelfPageCsp. A shelf PDF loads
    // the same way from its own route (`/api/v1/shelf/pdf`, shelfPdfCsp); a
    // fetch of that route only learns whether there is one. A browser that sends no Sec-Fetch-Dest (none current:
    // Safari has it since 16.4) is not exempt: its iframe request is an
    // ordinary API read without the header, refused.
    const shelfFrame = req.method === "GET" && req.headers["sec-fetch-dest"] === "iframe" && /^\/api\/v1\/shelf\/(?:file|pdf)\?[^#]*$/.test(req.url ?? "");
    // A PDF in a chat (a file card's preview) loads the same way, from the
    // session's PDF route: the same gates as its file and outgoing routes,
    // served only when the bytes are a PDF, with shelfPdfCsp.
    const sessionPdfFrame = req.method === "GET" && req.headers["sec-fetch-dest"] === "iframe" && /^\/api\/v1\/sessions\/[A-Za-z0-9_-]{43}\/pdf\?[^#]*$/.test(req.url ?? "");
    const frame = shelfFrame || sessionPdfFrame;
    const origin = checkRequest(req, boundPort, api && !mediaRequest && !frame, externalOrigin);
    if (frame && (req.headers["sec-fetch-site"] !== "same-origin" || req.headers["sec-fetch-mode"] !== "navigate")) {
      throw new WebError(403, "same_origin_required");
    }
    if (mediaRequest && (req.headers["sec-fetch-site"] !== "same-origin" || !["image", "empty", "audio"].includes(String(req.headers["sec-fetch-dest"] ?? "")))) {
      throw new WebError(403, "same_origin_required");
    }
    const url = new URL(req.url!, origin);
    // Before the login check: what a device without the token asks.
    if (url.pathname === PAIR_PATH) {
      req.resume();
      if (req.method === "GET") { json(res, 200, { service: "tomo", pairing: pairing.offered(origin) }); return; }
      if (req.method !== "POST") throw new WebError(405, "method_not_allowed");
      const decision = await pairing.decide(req, origin);
      if (!decision.ok) {
        deps.onPairRefused?.(decision);
        throw new WebError(403, decision.reason);
      }
      deps.onPaired?.();
      json(res, 200, { accessToken: deps.accessToken });
      return;
    }
    const bootstrap = url.pathname === "/api/v1/bootstrap" && req.method === "GET";
    // The streams below are served before the API routes: each asks for the session itself.
    const session = api ? (bootstrap ? access.bootstrap(req, res, url, origin) : access.require(req, origin)) : undefined;
    if (session !== undefined && !bootstrap) arriveWithin(req, sessionBodyMs);
    if (session !== undefined && url.pathname === "/api/v1/events" && req.method === "GET") {
      await events(url, req, res, origin, rpc, session);
      return;
    }
    if (session !== undefined && url.pathname === "/api/v1/screen" && req.method === "GET") {
      await screen(url, req, res, origin, rpc);
      return;
    }
    if (!api) {
      if (req.method !== "GET") throw new WebError(405, "method_not_allowed");
      // Nothing is read for a page that left while it waited.
      await serveAsset(async () => { if (!res.destroyed) await asset(url.pathname, req, res); });
      return;
    }
    if (active >= 8) throw new WebError(429, "request_limit");
    // One bounded disk inspection (TODOs, memory, context) at a time across
    // clients; chat, SSE and the other reads stay available meanwhile.
    const inspection = req.method === "GET" && (url.pathname === "/api/v1/todos"
      || url.pathname.startsWith("/api/v1/memory/") || /^\/api\/v1\/sessions\/[^/]+\/context$/.test(url.pathname));
    if (inspection && inspecting) throw new WebError(429, "inspection_busy");
    if (inspection) inspecting = true;
    active++;
    try {
      if (req.method === "GET") {
        if (url.pathname === "/api/v1/todos") { json(res, 200, await deps.data.todos()); return; }
        if (url.pathname === "/api/v1/memory/tree") { json(res, 200, await required(deps.data.memory).tree()); return; }
        if (url.pathname === "/api/v1/memory/file") { json(res, 200, await required(deps.data.memoryView).file(url.searchParams.get("path") ?? "")); return; }
        if (url.pathname === "/api/v1/memory/checks") { json(res, 200, await required(deps.data.memoryView).checks()); return; }
        if (url.pathname === "/api/v1/memory/overview") { json(res, 200, await required(deps.data.memoryView).overview()); return; }
        if (url.pathname === "/api/v1/memory/folder") {
          json(res, 200, await required(deps.data.memoryView).folder(url.searchParams.get("path") ?? "", url.searchParams.get("cursor")));
          return;
        }
        if (url.pathname === "/api/v1/memory/search") { json(res, 200, await required(deps.data.memory).search(url.searchParams.get("q") ?? "")); return; }
        if (url.pathname === "/api/v1/persona") { json(res, 200, required(deps.data.persona).list()); return; }
        if (url.pathname === "/api/v1/cron") { json(res, 200, await deps.data.cron.list()); return; }
        if (url.pathname === "/api/v1/cost") {
          json(res, 200, await deps.data.cost({ from: url.searchParams.get("from"), to: url.searchParams.get("to"), top: url.searchParams.get("top") }, deps.now?.() ?? Date.now()));
          return;
        }
        if (url.pathname === "/api/v1/machine") { json(res, 200, await required(deps.machine).view()); return; }
        if (url.pathname === "/api/v1/config") { json(res, 200, await required(deps.data.config).view()); return; }
        if (url.pathname === "/api/v1/mcp") {
          const saved = await required(deps.data.config).mcp();
          // Live health is whatever the SDK reports; unreachable is "unknown", never healthy.
          const live = await rpc({ method: "mcp-status" }).then((value) => ({ available: true, ...value as WebMcpLive }),
            (): { available: false } & WebMcpLive => ({ available: false, sessions: [], oauth: [] }));
          json(res, 200, mcpView(saved, live, mcpRev));
          return;
        }
        if (url.pathname === "/api/v1/settings") {
          if (!deps.data.catalog().ownerId) throw new WebError(409, "owner_setup_required");
          json(res, 200, await rpc({ method: "settings" }));
          return;
        }
        if (url.pathname === "/api/v1/group-policies") {
          if (!deps.data.catalog().ownerId) throw new WebError(409, "owner_setup_required");
          json(res, 200, await rpc({ method: "group-policies" }));
          return;
        }
        if (url.pathname === "/api/v1/skills") {
          // The owner's live session says what it loaded; without one, the workspace folder (read here, never through a link).
          const live = await rpc({ method: "skills" }).then((value) => value as WebSkillsLive, (): WebSkillsLive => null);
          json(res, 200, await deps.data.skills(live));
          return;
        }
        const context = /^\/api\/v1\/sessions\/([A-Za-z0-9_-]{43})\/context$/.exec(url.pathname);
        if (context) {
          const value = await deps.data.context(context[1]);
          const recentCompactions = await rpc({ method: "context-events", sessionId: context[1] }).catch(() => []) as WebCompaction[];
          json(res, 200, { ...value, recentCompactions });
          return;
        }
        if (url.pathname === "/api/v1/bootstrap") {
          const info = await bootstrapInfo(session!);
          const { snapshot } = await rpc({ method: "snapshot" }) as WebSync;
          json(res, 200, { ...info, ...snapshot });
          return;
        }
        if (url.pathname === "/api/v1/sessions") {
          const { sessions, ownerId, setupRequired } = deps.data.catalog();
          json(res, 200, { sessions, ownerId, setupRequired });
          return;
        }
        const history = /^\/api\/v1\/sessions\/([A-Za-z0-9_-]{43})\/messages$/.exec(url.pathname);
        if (history) {
          json(res, 200, await deps.data.history(history[1], url.searchParams.get("cursor") ?? undefined));
          return;
        }
        const tools = /^\/api\/v1\/sessions\/([A-Za-z0-9_-]{43})\/tools$/.exec(url.pathname);
        if (tools) {
          const number = (name: string) => {
            const raw = url.searchParams.get(name);
            if (raw === null) return undefined;
            if (!/^\d{1,15}$/.test(raw)) throw new WebError(400, "invalid_cursor");
            return Number(raw);
          };
          const transcript = url.searchParams.get("transcript") ?? undefined;
          if (transcript !== undefined && !/^[A-Za-z0-9_-]{0,32}$/.test(transcript)) throw new WebError(400, "invalid_cursor");
          json(res, 200, await deps.data.tools(tools[1], { from: number("from"), after: number("after"), transcript }));
          return;
        }
        if (url.pathname === "/api/v1/usage") {
          // Cached for 30 minutes in the daemon; refresh=1 forces a read, at most every 30 s.
          try { json(res, 200, await rpc({ method: "usage", refresh: url.searchParams.get("refresh") === "1" })); }
          catch (error) {
            // The daemon did not answer in time: a named state, not a dropped request.
            if (!(error instanceof WebError) || error.code !== "daemon_timeout") throw error;
            const now = Date.now();
            json(res, 200, { state: "timeout", windows: [], fetchedAt: now, updatedAt: null, nextRefreshAt: now, expiresAt: now, serverNow: now } satisfies WebUsage);
          }
          return;
        }
        if (url.pathname === "/api/v1/voice") {
          json(res, 200, await rpc({ method: "voice" }));
          return;
        }
        if (url.pathname === "/api/v1/models") {
          // The model of a conversation the catalog shows, from the daemon (which holds the overrides).
          const sessionId = url.searchParams.get("session") ?? "";
          if (!/^[A-Za-z0-9_-]{43}$/.test(sessionId)) throw new WebError(400, "invalid_session");
          json(res, 200, await rpc({ method: "model", sessionId }));
          return;
        }
        const task = TASK_READ_PATH.exec(url.pathname);
        if (task) {
          const [, sessionId, taskId, what] = task;
          const access = await rpc({ method: "task", sessionId, taskId, output: what === "output", command: what === "command" }) as WebTaskAccess;
          if (what === "output") { json(res, 200, access.output); return; }
          if (what === "command") { json(res, 200, access.command); return; }
          if (what === "brief") { json(res, 200, await deps.data.subagentBrief(access.sessionKey, taskId)); return; }
          const number = (name: string) => {
            const raw = url.searchParams.get(name);
            if (raw === null) return undefined;
            if (!/^\d{1,15}$/.test(raw)) throw new WebError(400, "invalid_cursor");
            return Number(raw);
          };
          json(res, 200, await deps.data.subagent(access.sessionKey, taskId, { before: number("before"), after: number("after") }));
          return;
        }
        const preview = /^\/api\/v1\/sessions\/([A-Za-z0-9_-]{43})\/link-preview$/.exec(url.pathname);
        if (preview) {
          const link = url.searchParams.get("url") ?? "";
          if (!link || link.length > LINK_URL_MAX) throw new WebError(400, "invalid_link");
          // Only where the catalog offers cards: the owner's conversation and the owner's equals (data.ts, linkPreviewGroups).
          if (!deps.linkPreviews || !deps.data.catalog().sessions.some((s) => s.id === preview[1] && s.linkPreviews)) throw new WebError(404, "link_previews_off");
          json(res, 200, await deps.linkPreviews.preview(link));
          return;
        }
        const linkAsset = /^\/api\/v1\/link-assets\/([a-f0-9]{32})$/.exec(url.pathname);
        const linkTile = /^\/api\/v1\/link-tiles\/(\d{1,2})\/(\d{1,6})\/(\d{1,6})$/.exec(url.pathname);
        if (linkAsset || linkTile) {
          const served = !deps.linkPreviews ? undefined : linkAsset ? await deps.linkPreviews.asset(linkAsset[1])
            : await deps.linkPreviews.tile(Number(linkTile![1]), Number(linkTile![2]), Number(linkTile![3]));
          if (!served) throw new WebError(404, "not_found");
          sendLinkAsset(req, res, served);
          return;
        }
        const media = /^\/api\/v1\/sessions\/([A-Za-z0-9_-]{43})\/media$/.exec(url.pathname);
        if (media) {
          const path = url.searchParams.get("path") ?? "";
          if (!path || path.length > 1024) throw new WebError(400, "invalid_media");
          const file = await deps.data.mediaFile(media[1], path);
          res.writeHead(200, { "content-type": file.type, "content-length": file.bytes.length, "cache-control": "no-store" });
          res.end(file.bytes);
          return;
        }
        // A file or document the owner sent from a messaging channel or this
        // page: an ordinary API read (cookie + x-tomo-request), fetched by the
        // page and shown by it. As served, only ever a download.
        const inboundFile = /^\/api\/v1\/sessions\/([A-Za-z0-9_-]{43})\/file$/.exec(url.pathname);
        if (inboundFile) {
          const path = url.searchParams.get("path") ?? "";
          if (!path || path.length > 1024) throw new WebError(400, "invalid_file");
          if (downloading >= 8) throw new WebError(429, "request_limit");
          const file = await deps.data.attachmentFile(inboundFile[1], path);
          res.writeHead(200, { "content-type": "application/octet-stream", "content-length": file.size, "cache-control": "no-store", "x-content-type-options": "nosniff",
            "content-disposition": `attachment; filename="${file.name}"`, "content-security-policy": "sandbox; default-src 'none'" });
          // Closes the file too when the reader goes away half-way.
          downloading++; active--;
          try { await pipeline(file.stream, res).catch(() => { res.destroy(); }); } finally { downloading--; active++; }
          return;
        }
        // A PDF in a chat, for the browser's own viewer in the page's preview
        // iframe: `?path=` a file the owner sent (the file route's gates), or
        // `?sent=` one the agent sent (the outgoing route's), only when its
        // bytes are a PDF. A fetch (with the API header) only asks whether
        // there is one to frame: 204 or the 404, never the bytes.
        const sessionPdf = /^\/api\/v1\/sessions\/([A-Za-z0-9_-]{43})\/pdf$/.exec(url.pathname);
        if (sessionPdf) {
          const path = url.searchParams.get("path");
          const sentId = url.searchParams.get("sent");
          const headers = (name: string, length: number) => ({ "content-type": "application/pdf", "content-length": length, "cache-control": "no-store", "x-content-type-options": "nosniff",
            "content-disposition": contentDisposition(name, "inline"), "content-security-policy": shelfPdfCsp(origin, url.searchParams.get("viewer") !== "webkit") });
          if (sentId !== null && path === null) {
            if (!/^[a-f0-9]{32}$/.test(sentId)) throw new WebError(404, "media_not_found");
            const file = deps.data.outgoingPdf(sessionPdf[1], sentId);
            if (!sessionPdfFrame) { res.writeHead(204); res.end(); return; }
            res.writeHead(200, headers(file.name, file.bytes.length));
            res.end(file.bytes);
            return;
          }
          if (!path || sentId !== null || path.length > 1024) throw new WebError(400, "invalid_file");
          if (downloading >= 8) throw new WebError(429, "request_limit");
          const file = await deps.data.attachmentFile(sessionPdf[1], path, { pdf: true });
          if (!sessionPdfFrame) { file.stream.destroy(); res.writeHead(204); res.end(); return; }
          res.writeHead(200, headers(file.name, file.size));
          downloading++; active--;
          try { await pipeline(file.stream, res).catch(() => { res.destroy(); }); } finally { downloading--; active++; }
          return;
        }
        // A staged upload, for a page restoring its tray after a reload: an
        // ordinary API read (cookie + x-tomo-request), owner-only like uploading.
        const staged = /^\/api\/v1\/uploads\/([a-f0-9]{32})$/.exec(url.pathname);
        if (staged) {
          if (!deps.data.catalog().ownerId) throw new WebError(409, "owner_setup_required");
          const upload = deps.uploadsDir ? peekUpload(deps.uploadsDir, staged[1]) : undefined;
          if (!upload) throw new WebError(404, "upload_missing");
          if (upload.kind === "claimed" || upload.kind === "unsettled") throw new WebError(409, `upload_${upload.kind}`);
          if (upload.kind === "file") { json(res, 200, { kind: "file", size: upload.size }); return; }
          res.writeHead(200, { "content-type": upload.type, "content-length": upload.bytes.length, "cache-control": "no-store", "x-content-type-options": "nosniff" });
          res.end(upload.bytes);
          return;
        }
        const sent = /^\/api\/v1\/sessions\/([A-Za-z0-9_-]{43})\/outgoing\/([a-f0-9]{32})$/.exec(url.pathname);
        if (sent) {
          const file = deps.data.outgoingFile(sent[1], sent[2]);
          // A file (not a picture) is only ever a download: opaque bytes, never
          // rendered, and sandboxed should a browser open it anyway.
          res.writeHead(200, { "content-type": file.type, "content-length": file.bytes.length, "cache-control": "no-store", "x-content-type-options": "nosniff",
            ...(file.name !== undefined ? { "content-disposition": `attachment; filename="${file.name}"`, "content-security-policy": "sandbox; default-src 'none'" } : {}) });
          res.end(file.bytes);
          return;
        }
        if (url.pathname === "/api/v1/home") {
          // Validated by the daemon; checked again here before it is served.
          const home = await rpc({ method: "home" }) as WebHome;
          if (!home || !homeSceneSchema.safeParse(home.scene).success || typeof home.revision !== "string") throw new WebError(503, "home_unavailable");
          json(res, 200, home);
          return;
        }
        if (url.pathname === "/api/v1/home/page") {
          // The room's renderer in one file, for an app's web view: an ordinary API read, like the room it draws.
          const page = await homePage.read();
          if (!page) throw new WebError(404, "not_found");
          const encoding = pickEncoding(req.headers["accept-encoding"]);
          const bytes = encoding ? await compressed.get(HOME_PAGE_FILE, page.stamp, encoding, page.bytes) : page.bytes;
          res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-length": bytes.length, "cache-control": "no-store", "x-content-type-options": "nosniff", vary: "accept-encoding",
            ...(encoding ? { "content-encoding": encoding } : {}), "content-disposition": `attachment; filename="${HOME_PAGE_FILE}"`, "content-security-policy": HOME_PAGE_CSP });
          res.end(bytes);
          return;
        }
        if (url.pathname === "/api/v1/subsessions") {
          // `?q=`: the tasks matching it, older ones included (a client's search). Cut, not refused: a search field is typed into.
          const query = clipSearchQuery(url.searchParams.get("q")?.trim() ?? "");
          json(res, 200, await rpc(query ? { method: "subsessions", query } : { method: "subsessions" }));
          return;
        }
        const subsession = SUBSESSION_PATH.exec(url.pathname);
        if (subsession) { json(res, 200, await rpc({ method: "subsession", id: subsession[1] })); return; }
        if (url.pathname === "/api/v1/shelf") { json(res, 200, await deps.data.shelf()); return; }
        if (url.pathname === "/api/v1/shelf/file") {
          const name = url.searchParams.get("name") ?? "";
          if (shelfFrame && !/\.html?$/i.test(name)) throw new WebError(404, "shelf_file_not_found");
          const file = deps.data.shelfFile(name);
          if (shelfFrame) {
            res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-length": file.bytes.length, "cache-control": "no-store", "x-content-type-options": "nosniff",
              "content-security-policy": shelfPageCsp(origin) });
          } else {
            res.writeHead(200, { "content-type": "application/octet-stream", "content-length": file.bytes.length, "cache-control": "no-store", "x-content-type-options": "nosniff",
              "content-disposition": contentDisposition(file.name), "content-security-policy": DOWNLOAD_CSP });
          }
          res.end(file.bytes);
          return;
        }
        if (url.pathname === "/api/v1/shelf/pdf") {
          const file = deps.data.shelfPdf(url.searchParams.get("name") ?? "");
          // A fetch (the page's own, with the API header) only asks whether there is a PDF to frame:
          // 204 or the 404 above, never the bytes (those come from /shelf/file).
          if (!shelfFrame) { res.writeHead(204); res.end(); return; }
          res.writeHead(200, { "content-type": "application/pdf", "content-length": file.bytes.length, "cache-control": "no-store", "x-content-type-options": "nosniff",
            "content-disposition": contentDisposition(file.name, "inline"), "content-security-policy": shelfPdfCsp(origin, url.searchParams.get("viewer") !== "webkit") });
          res.end(file.bytes);
          return;
        }
        const homeAsset = /^\/api\/v1\/home\/assets\/([^/]+)$/.exec(url.pathname);
        if (homeAsset) {
          const file = deps.data.homeAsset(homeAsset[1]);
          res.writeHead(200, { "content-type": file.type, "content-length": file.bytes.length, "cache-control": "no-store", "x-content-type-options": "nosniff",
            ...(file.type === "image/svg+xml" ? { "content-security-policy": HOME_ASSET_CSP } : {}) });
          res.end(file.bytes);
          return;
        }
        const request = /^\/api\/v1\/messages\/([a-f0-9-]{36})$/.exec(url.pathname);
        if (request) {
          const value = await rpc({ method: "request", requestId: request[1] }) as WebRequest;
          json(res, 200, value);
          return;
        }
      } else if ((req.method === "PATCH" || req.method === "DELETE") && /^\/api\/v1\/cron\/[A-Za-z0-9-]{1,64}$/.test(url.pathname)) {
        // Same guards as a message: exact Origin (checkRequest), cookie,
        // CSRF and JSON; plus the daemon epoch the page was loaded under, and a
        // configured owner.
        await ownerWrite();
        const raw = await body(req);
        const id = url.pathname.split("/").at(-1)!;
        // A PATCH with `enabled` pauses or resumes; one without edits the
        // job's name, message or schedule; a DELETE has neither.
        if (req.method === "PATCH" && !(typeof raw === "object" && raw !== null && "enabled" in raw)) {
          const edit = cronEditSchema.safeParse(raw);
          if (!edit.success) throw new WebError(400, "invalid_cron_change");
          json(res, 200, await deps.data.cron.edit(id, edit.data.revision, { name: edit.data.name, message: edit.data.message, schedule: edit.data.schedule }));
          return;
        }
        const parsed = cronChangeSchema.safeParse(raw);
        if (!parsed.success || (req.method === "PATCH") !== (parsed.data.enabled !== undefined)) throw new WebError(400, "invalid_cron_change");
        json(res, 200, await deps.data.cron.change(id, parsed.data.revision, parsed.data.enabled));
        return;
      } else if (req.method === "POST" && url.pathname === "/api/v1/cron") {
        // A new job, for the owner's own conversation: the gate of every
        // write, then the store's own transaction (no RPC).
        await ownerWrite();
        const parsed = cronCreateSchema.safeParse(await body(req));
        if (!parsed.success) throw new WebError(400, "invalid_cron_change");
        json(res, 200, await deps.data.cron.create(parsed.data));
        return;
      } else if (req.method === "PUT" && PERSONA_PATH.test(url.pathname)) {
        // A persona file saved whole (Memory → Core self): the gate of every
        // write, then written here, in the web process (src/web/persona-files.ts).
        // The daemon sees the new text by itself; no RPC.
        await ownerWrite();
        const parsed = personaWriteSchema.safeParse(await body(req, PERSONA_BODY_BYTES));
        if (!parsed.success) throw new WebError(400, "invalid_persona_write");
        json(res, 200, required(deps.data.persona).write(PERSONA_PATH.exec(url.pathname)![1], parsed.data.content, parsed.data.rev));
        return;
      } else if (req.method === "POST" && url.pathname === "/api/v1/models") {
        // A model switch, guarded like a cron action: exact Origin, cookie,
        // CSRF, JSON with confirm: true, the current daemon epoch; and only
        // the owner's own conversation (groups are read-only in the browser).
        csrf.verify(req, session!);
        const epoch = await currentEpoch();
        const parsed = modelChangeSchema.safeParse(await body(req));
        if (!parsed.success) throw new WebError(400, "invalid_model_change");
        const ownerId = requireOwner();
        if (parsed.data.sessionId !== ownerId) throw new WebError(403, "owner_dm_only");
        json(res, 200, await rpc({ method: "model-switch", epoch, sessionId: parsed.data.sessionId, model: parsed.data.model, from: parsed.data.from }));
        return;
      } else if (req.method === "POST" && url.pathname === "/api/v1/voice") {
        // The voice language (config voice.language): exact Origin, cookie,
        // CSRF, JSON with confirm: true, the current daemon epoch, a configured owner.
        const epoch = await ownerWrite();
        const parsed = voiceLanguageChangeSchema.safeParse(await body(req));
        if (!parsed.success) throw new WebError(400, "invalid_voice_language");
        json(res, 200, await rpc({ method: "voice-language", epoch, language: parsed.data.language }));
        return;
      } else if (req.method === "POST" && url.pathname === "/api/v1/mcp/reconnect") {
        // Reconnect one MCP server on the owner conversation's live session.
        // The gate of every write: exact Origin (checkRequest), cookie, CSRF,
        // JSON, the current daemon epoch, a configured owner.
        const epoch = await ownerWrite();
        const parsed = mcpReconnectSchema.safeParse(await body(req));
        if (!parsed.success) throw new WebError(400, "invalid_mcp_reconnect");
        json(res, 200, await rpc({ method: "mcp-reconnect", epoch, server: parsed.data.server }));
        return;
      } else if (req.method === "POST" && (url.pathname === "/api/v1/mcp/login" || url.pathname === "/api/v1/mcp/login/complete")) {
        // Sign in to one MCP server (the page opens the URL in a new tab), or
        // hand over the address a browser on another device ended on. The
        // gate of every write: exact Origin, cookie, CSRF, the current daemon
        // epoch, a configured owner. The pasted address carries a one-time
        // code: it is never logged or echoed.
        const epoch = await ownerWrite();
        if (url.pathname === "/api/v1/mcp/login") {
          const parsed = mcpLoginSchema.safeParse(await body(req));
          if (!parsed.success) throw new WebError(400, "invalid_mcp_login");
          json(res, 200, await rpc({ method: "mcp-login", epoch, server: parsed.data.server }));
        } else {
          const parsed = mcpLoginCompleteSchema.safeParse(await body(req));
          if (!parsed.success) throw new WebError(400, "invalid_mcp_login");
          json(res, 200, await rpc({ method: "mcp-login-complete", epoch, redirect: parsed.data.redirect }));
        }
        return;
      } else if ((req.method === "POST" && url.pathname === "/api/v1/mcp/servers")
        || ((req.method === "PATCH" || req.method === "DELETE") && /^\/api\/v1\/mcp\/servers\/[^/]+$/.test(url.pathname))) {
        // Add, turn on or off, or remove an mcpServers entry: the daemon
        // writes config.json (locked, backed up). The gate of every write:
        // exact Origin, cookie, CSRF, the current daemon epoch, a configured
        // owner, a JSON body with confirm: true.
        const epoch = await ownerWrite();
        const raw = await body(req);
        let edit: McpConfigEdit;
        if (req.method === "POST") {
          const parsed = mcpAddSchema.safeParse(raw);
          if (!parsed.success) throw new WebError(400, "invalid_mcp_edit");
          edit = { op: "add", servers: parsed.data.servers };
        } else {
          let name: string;
          try { name = decodeURIComponent(url.pathname.split("/").at(-1)!); } catch { throw new WebError(400, "invalid_mcp_edit"); }
          if (!SERVER_NAME_RE.test(name)) throw new WebError(400, "invalid_mcp_edit");
          const parsed = req.method === "PATCH" ? mcpToggleSchema.safeParse(raw) : mcpRemoveSchema.safeParse(raw);
          if (!parsed.success) throw new WebError(400, "invalid_mcp_edit");
          // The page names the version it saw by its keyed `rev`; the daemon
          // gets the plain digest of that version, and refuses the edit if
          // the entry changed again before its locked write.
          const { fingerprints } = await required(deps.data.config).mcp();
          const from = Object.hasOwn(fingerprints, name) ? fingerprints[name] : undefined;
          if (from === undefined) { json(res, 200, { ok: false, error: "mcp_not_found", name } satisfies WebMcpEditResult); return; }
          if (!sameRev(mcpRev(name, from), parsed.data.rev)) { json(res, 200, { ok: false, error: "mcp_changed", name } satisfies WebMcpEditResult); return; }
          edit = "enabled" in parsed.data && typeof parsed.data.enabled === "boolean" ? { op: "set-enabled", name, enabled: parsed.data.enabled, from } : { op: "remove", name, from };
        }
        json(res, 200, await rpc({ method: "mcp-edit", epoch, edit }));
        return;
      } else if ((req.method === "PATCH" || req.method === "POST") && GROUP_POLICY_PATH.test(url.pathname)) {
        // What a group may do on this machine: the daemon checks and writes it
        // (permissions/policy-edit.ts). The gate of every write: exact Origin,
        // cookie, CSRF, the current daemon epoch, a configured owner, a JSON
        // body with confirm: true and the version the page showed.
        csrf.verify(req, session!);
        const [, id, move] = GROUP_POLICY_PATH.exec(url.pathname)!;
        if ((req.method === "POST") !== (move !== undefined)) throw new WebError(405, "method_not_allowed");
        const epoch = await currentEpoch();
        requireOwner();
        const raw = await body(req);
        if (move !== undefined) {
          const parsed = groupPolicyMoveSchema.safeParse(raw);
          if (!parsed.success) throw new WebError(400, "invalid_group_policy");
          json(res, 200, await rpc({ method: "group-policy-move", epoch, id: id!, input: { rev: parsed.data.rev, move: parsed.data.move } }));
          return;
        }
        const parsed = groupPolicySaveSchema.safeParse(raw);
        if (!parsed.success) throw new WebError(400, "invalid_group_policy");
        json(res, 200, await rpc({ method: "group-policy-save", epoch, id: id!, input: { rev: parsed.data.rev, entry: parsed.data.entry, accepted: parsed.data.accepted } }));
        return;
      } else if (req.method === "PATCH" && SETTING_PATH.test(url.pathname)) {
        // One config.json key (settings/web-settings.ts): the daemon checks
        // the value, writes under the config lock and refuses a key that
        // changed since the page showed it. The gate of every write.
        const epoch = await ownerWrite();
        const parsed = settingSaveSchema.safeParse(await body(req));
        if (!parsed.success) throw new WebError(400, "invalid_setting");
        const key = SETTING_PATH.exec(url.pathname)![1] as WebSettingKey;
        json(res, 200, await rpc({ method: "setting-save", epoch, key, value: parsed.data.value, from: parsed.data.from }));
        return;
      } else if (req.method === "POST" && url.pathname === "/api/v1/restart") {
        // Restart Tomo (to apply mcpServers changes). The gate of every
        // write: exact Origin, cookie, CSRF, the current daemon epoch, a
        // configured owner; refused while the owner's turn runs.
        const epoch = await ownerWrite();
        if (!restartSchema.safeParse(await body(req)).success) throw new WebError(400, "invalid_restart");
        json(res, 200, await rpc({ method: "restart", epoch }));
        return;
      } else if (req.method === "POST" && url.pathname === "/api/v1/home/snapshot") {
        // A picture of the room for Tomo: exact Origin, cookie, CSRF, the
        // current daemon epoch, a configured owner, a JSON body of at most the
        // schema's size (this route alone is allowed more than MAX_BODY_BYTES), a real PNG.
        const epoch = await ownerWrite();
        const parsed = homeSnapshotSchema.safeParse(await body(req, HOME_SNAPSHOT_BODY_BYTES));
        if (!parsed.success) throw new WebError(400, "invalid_snapshot");
        decodeSnapshotPng(parsed.data.png);
        json(res, 200, await rpc({ method: "home-snapshot", epoch, snapshot: parsed.data }));
        return;
      } else if (req.method === "POST" && CREDENTIAL_PATH.test(url.pathname)) {
        // The credential card's answer. Its own route, NOT /messages: that one
        // journals the request to requests.jsonl and draws a chat bubble. Same
        // gate as every write: exact Origin (checkRequest), cookie, CSRF, the
        // current daemon epoch, the owner. Nothing here echoes the body: every
        // refusal is a fixed code, and the value is not logged.
        const epoch = await ownerWrite();
        const parsed = credentialSubmitSchema.safeParse(await body(req));
        if (!parsed.success) throw new WebError(400, "invalid_credential");
        const id = CREDENTIAL_PATH.exec(url.pathname)![1];
        json(res, 200, await rpc({ method: "credential-submit", epoch, id, input: parsed.data }));
        return;
      } else if (req.method === "POST" && url.pathname === "/api/v1/permissions/revoke") {
        // Take back a group's Always allow: the owner only, same gate as the card.
        const epoch = await ownerWrite();
        const parsed = permissionRevokeSchema.safeParse(await body(req));
        if (!parsed.success) throw new WebError(400, "invalid_revoke");
        json(res, 200, await rpc({ method: "permission-revoke", epoch, grantId: parsed.data.grantId }));
        return;
      } else if (req.method === "POST" && PERMISSION_PATH.test(url.pathname)) {
        // The permission card's answer: the credential route's gate (Origin,
        // cookie, CSRF, epoch, owner), its own route so nothing is journaled.
        const epoch = await ownerWrite();
        const parsed = permissionDecisionSchema.safeParse(await body(req));
        if (!parsed.success) throw new WebError(400, "invalid_decision");
        const id = PERMISSION_PATH.exec(url.pathname)![1];
        json(res, 200, await rpc({ method: "permission-decide", epoch, id, decision: parsed.data.decision }));
        return;
      } else if (req.method === "POST" && url.pathname === "/api/v1/compact-request") {
        // Same gate as sending a message: CSRF, the owner, the daemon epoch.
        csrf.verify(req, session!);
        await body(req);
        requireOwner();
        const epoch = namedEpoch();
        json(res, 202, await rpc({ method: "compact", epoch }));
        return;
      } else if (req.method === "POST" && url.pathname === "/api/v1/stop") {
        // Stops the owner conversation's running turn. Same gate as a message.
        csrf.verify(req, session!);
        await body(req);
        requireOwner();
        const epoch = namedEpoch();
        json(res, 200, await rpc({ method: "stop", epoch }));
        return;
      } else if (req.method === "POST" && TASK_ACTION_PATH.test(url.pathname)) {
        // Stop one running task of the owner conversation, or move it to the background. Same gate as a message.
        csrf.verify(req, session!);
        await body(req);
        const [, sessionId, taskId, action] = TASK_ACTION_PATH.exec(url.pathname)!;
        const ownerId = requireOwner();
        if (sessionId !== ownerId) throw new WebError(403, "owner_dm_only");
        const epoch = namedEpoch();
        json(res, 200, await rpc({ method: "task-action", epoch, sessionId, taskId, action: action as TaskAction }));
        return;
      } else if (req.method === "POST" && SUBSESSION_MESSAGE_PATH.test(url.pathname)) {
        // The owner writes to one of their sub-sessions. Same gate as a message
        // (CSRF, the owner, the daemon epoch); the daemon accepts only a task
        // the owner's DM owns. Every other non-DM session stays read-only.
        csrf.verify(req, session!);
        const parsed = subsessionMessageSchema.safeParse(await body(req));
        if (!parsed.success) throw new WebError(400, "invalid_message");
        requireOwner();
        const epoch = namedEpoch();
        const id = SUBSESSION_MESSAGE_PATH.exec(url.pathname)![1];
        json(res, 200, await rpc({ method: "subsession-message", epoch, id, input: parsed.data }));
        return;
      } else if (req.method === "POST" && SUBSESSION_DONE_PATH.test(url.pathname)) {
        // The owner's Done on a task that needs them: the same gate as writing to it.
        csrf.verify(req, session!);
        const parsed = subsessionDoneSchema.safeParse(await body(req));
        if (!parsed.success) throw new WebError(400, "invalid_request");
        requireOwner();
        const epoch = namedEpoch();
        const id = SUBSESSION_DONE_PATH.exec(url.pathname)![1];
        json(res, 200, await rpc({ method: "subsession-done", epoch, id, input: parsed.data }));
        return;
      } else if (req.method === "POST" && url.pathname === "/api/v1/uploads") {
        // An image or file for the owner's next message: the same gate as
        // sending one (CSRF, the owner, the daemon epoch), a raw body of at
        // most MAX_UPLOAD_BYTES for an image / MAX_UPLOAD_FILE_BYTES for any
        // other file, and the kind decided by its leading bytes. A file goes
        // to disk as it arrives (receiveUpload).
        csrf.verify(req, session!, "application/octet-stream");
        const ownerId = requireOwner();
        if (url.searchParams.get("targetId") !== ownerId) throw new WebError(403, "owner_dm_only");
        await currentEpoch();
        if (!uploadKinds.images && !uploadKinds.files) throw new WebError(409, "uploads_disabled");
        if (uploading >= 8) throw new WebError(429, "request_limit");
        const dir = required(deps.uploadsDir);
        const declaredBytes = req.headers["content-length"] === undefined ? undefined : Number(req.headers["content-length"]);
        uploading++; active--;
        try {
          if (declaredBytes !== undefined && declaredBytes > maxUploadBytes) throw new UploadError("too_large");
          arriveWithin(req, uploadMs + Math.ceil((declaredBytes ?? maxUploadBytes) / UPLOAD_MIN_BYTES_PER_MS));
          // Not destroyed when refused half-way: the answer still has to go out on this connection.
          json(res, 201, await receiveUpload(dir, req.iterator({ destroyOnReturn: false }), { ...uploadKinds, declaredBytes, ...deps.uploadLimits }));
        } catch (error) {
          // Nothing more of it is wanted: what still comes is dropped unread, and
          // soon the connection with it. Not closed at once (nor by "Connection:
          // close"): a sender still writing would be reset before it read why.
          arriveWithin(req, REFUSED_UPLOAD_GRACE_MS);
          if (!(error instanceof UploadError)) throw error;
          throw new WebError(({ not_image: 415, too_large: 413, no_space: 507, upload_limit: 429, upload_missing: 409 } as const)[error.code], error.code);
        } finally { uploading--; active++; }
        return;
      } else if (req.method === "DELETE" && /^\/api\/v1\/uploads\/[a-f0-9]{32}$/.test(url.pathname)) {
        csrf.verify(req, session!);
        await body(req).catch(() => undefined);
        requireOwner();
        discardUpload(required(deps.uploadsDir), url.pathname.split("/").at(-1)!);
        json(res, 200, {});
        return;
      } else if (req.method === "POST" && url.pathname === "/api/v1/messages") {
        csrf.verify(req, session!);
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
        return;
      } else if (req.method === "POST" && /^\/api\/v1\/messages\/[a-f0-9-]{36}\/dismiss$/.test(url.pathname)) {
        csrf.verify(req, session!);
        const epoch = namedEpoch();
        await body(req); // Content is unused; read so the connection stays clean.
        requireOwner();
        const requestId = url.pathname.split("/")[4];
        json(res, 200, await rpc({ method: "dismiss", requestId, epoch }));
        return;
      }
      throw new WebError(404, "not_found");
    } finally { active--; if (inspection) inspecting = false; }
  }

  async function bootstrapInfo(session: string) {
    const csrfToken = csrf.bootstrap(session);
    const { sessions, ownerId, setupRequired } = deps.data.catalog();
    const roomPage = await homePage.read();
    return {
      sessions, ownerId, setupRequired, csrfToken, agentName: deps.data.agentName(), locale: deps.data.locale(),
      capabilities: {
        streamBootstrap: true, ...(roomPage ? { homePage: roomPage.version } : {}), screen: !!deps.screen,
        uploads: !!deps.uploadsDir && uploadKinds.images, files: !!deps.uploadsDir && uploadKinds.files,
        maxImageBytes: MAX_UPLOAD_BYTES, maxFileBytes,
      },
    };
  }

  async function events(url: URL, req: IncomingMessage, res: ServerResponse, origin: string, rpc: (input: Rpc) => Promise<unknown>, session: string): Promise<void> {
    if (streams.size >= 16) throw new WebError(429, "stream_limit");
    const cursor = url.searchParams.get("cursor") ?? undefined;
    if (cursor && cursor.length > 128) throw new WebError(400, "invalid_cursor");
    streams.add(res);
    let pending: EventEnvelope[] | undefined = [];
    let pendingBytes = 0;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    const write = (name: string, data: unknown, id?: string) => {
      if (res.destroyed) return;
      const frame = `${id ? `id: ${id}\n` : ""}event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
      if (res.writableLength + Buffer.byteLength(frame) > MAX_BUFFER_BYTES) { res.destroy(); return; }
      res.write(frame);
    };
    // Subscribe before asking for the daemon watermark: RPC and activity
    // share an ordered IPC connection. Only events beyond that watermark
    // survive the buffer, so snapshot/replay never races live delivery.
    const unsubscribe = deps.subscribe((event) => {
      if (pending) {
        pendingBytes += Buffer.byteLength(JSON.stringify(event));
        if (pendingBytes > MAX_BUFFER_BYTES) { res.destroy(); return; }
        pending.push(event);
      } else write("update", event.event, event.id);
    });
    // The slot stays taken while the snapshot RPC is pending, even for a
    // client that has gone: a client reconnecting over and over during a
    // daemon stall must not pile up RPCs past the stream limit.
    let waiting = true;
    const cleanup = () => { unsubscribe(); if (!waiting) streams.delete(res); clearInterval(heartbeat); };
    res.once("close", cleanup);
    try {
      // Cookie-authenticated only. The first frame replaces both GET /bootstrap
      // and the initial snapshot, at the same watermark as transient replay.
      const info = url.searchParams.get("bootstrap") === "1" ? await bootstrapInfo(session) : undefined;
      if (res.destroyed) { streams.delete(res); return; }
      let sync: WebSync;
      try { sync = await rpc({ method: "snapshot", cursor }) as WebSync; }
      finally { waiting = false; if (res.destroyed) streams.delete(res); }
      if (res.destroyed) return;
      req.socket.setTimeout(0);
      res.writeHead(200, { "content-type": "text/event-stream", "x-accel-buffering": "no", "cache-control": "no-store" });
      res.flushHeaders();
      const snapshot = { ...sync.snapshot, resync: sync.replay === null } satisfies WebStreamSnapshot;
      if (info) write("bootstrap", { ...info, ...snapshot }, snapshot.cursor);
      else write("snapshot", snapshot, snapshot.cursor);
      // Durable blocks/receipts come from the snapshot. Replaying old blocks
      // would resurrect settled work; only transient activity needs replay.
      for (const item of sync.replay ?? []) {
        if (item.event.type === "tool" || item.event.type === "typing") write("update", item.event);
      }
      const watermark = Number(sync.snapshot.cursor.split(":")[1]);
      for (const item of pending) {
        const [epoch, sequence] = item.id.split(":");
        if (epoch === sync.snapshot.epoch && Number(sequence) > watermark) write("update", item.event, item.id);
      }
      pending = undefined;
      // A first frame too large for the buffer destroyed the stream: no heartbeat for it.
      if (res.destroyed) return;
      // A first login already has a bootstrap and only needs the mobile cadence.
      const mobile = info !== undefined || url.searchParams.get("heartbeat") === "fast";
      heartbeat = setInterval(() => {
        try { access.require(req, origin); } catch { res.destroy(); return; }
        if (res.writableLength > 0) res.destroy();
        else res.write(": heartbeat\n\n");
      }, deps.limits?.heartbeatMs ?? (mobile ? MOBILE_HEARTBEAT_MS : STREAM_HEARTBEAT_MS));
      heartbeat.unref();
    } catch (error) { waiting = false; cleanup(); throw error; }
  }

  /**
   * Read-only view of the desktop: an SSE stream (read with fetch, so it
   * carries the same custom header, cookie and same-origin checks as every
   * other API) of base64 JPEG frames from the one shared capture loop. The
   * loop runs only while a stream is open. A frame is skipped for a client
   * that has not drained the previous one, so a slow browser never queues
   * pictures. Nothing here accepts input.
   */
  async function screen(url: URL, req: IncomingMessage, res: ServerResponse, origin: string, rpc: (input: Rpc) => Promise<unknown>): Promise<void> {
    const loop = deps.screen;
    if (!loop) throw new WebError(503, "screen_unavailable");
    const rate = Number(url.searchParams.get("fps") ?? "1") as ScreenRate;
    if (!SCREEN_RATES.includes(rate)) throw new WebError(400, "invalid_rate");
    const epoch = url.searchParams.get("epoch");
    // The slot is taken before the snapshot RPC and held until it settles,
    // as /events does, even if the client goes: requests waiting on a stalled
    // daemon must not pile up past the stream limit and use up the web
    // process's RPC slots (8 + 16 + 4 stays under its 32).
    if (screenStreams.size >= 4) throw new WebError(429, "stream_limit");
    screenStreams.add(res);
    try {
      const { snapshot } = await rpc({ method: "snapshot" }) as WebSync;
      if (!epoch || epoch !== snapshot.epoch) throw new WebError(409, "epoch_changed");
    } catch (error) { screenStreams.delete(res); throw error; }
    if (res.destroyed) { screenStreams.delete(res); return; }
    req.socket.setTimeout(0);
    res.writeHead(200, { "content-type": "text/event-stream", "x-accel-buffering": "no", "cache-control": "no-store" });
    res.flushHeaders();
    // Heartbeats in a row that found the client still not done with what was
    // last written. A slow client that finishes a frame gets the next one,
    // which starts the count again; one that takes a minute over a single
    // frame has stopped reading, and would hold its slot and the capture loop.
    let stalled = 0;
    const unsubscribe = loop.subscribe(rate, (frame) => {
      if (res.destroyed || res.writableLength > 0) return;
      stalled = 0;
      const data = JSON.stringify({ status: frame.status, capturedAt: frame.capturedAt, ...(frame.jpeg ? { jpeg: frame.jpeg.toString("base64") } : {}) });
      res.write(`event: frame\ndata: ${data}\n\n`);
    });
    const heartbeat = setInterval(() => {
      try { access.require(req, origin); } catch { res.destroy(); return; }
      if (res.writableLength === 0) { stalled = 0; res.write(": heartbeat\n\n"); }
      else if (++stalled >= STALLED_HEARTBEATS) res.destroy();
    }, deps.limits?.heartbeatMs ?? STREAM_HEARTBEAT_MS);
    heartbeat.unref();
    res.once("close", () => { unsubscribe(); clearInterval(heartbeat); screenStreams.delete(res); });
  }

  async function asset(path: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const relative = path === "/" ? "index.html" : isBundleFile(path) || ICON_FILES.has(path) ? path.slice(1) : null;
    if (!relative) throw new WebError(404, "not_found");
    // A page opened before an upgrade asks for chunks this package no longer has.
    const file = await openWithin(deps.assetsDir, relative)
      ?? (deps.keptAssetsDir && isBundleFile(path) ? await openWithin(deps.keptAssetsDir, path.slice("/assets/".length)) : undefined);
    if (!file) throw new WebError(404, "not_found");
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > MAX_BUFFER_BYTES) throw new WebError(404, "not_found");
      const ext = relative.split(".").pop()!;
      // Hashed bundle files never change under their name; /theme-init.js uses short ETag caching; everything else keeps no-store.
      const hashed = relative.startsWith("assets/");
      const themeInit = relative === "theme-init.js";
      const etag = themeInit ? `"${stat.size.toString(36)}-${Math.trunc(stat.mtimeMs).toString(36)}"` : undefined;
      if (etag && req.headers["if-none-match"] === etag) {
        res.writeHead(304, { etag, "cache-control": THEME_INIT_CACHE });
        res.end();
        return;
      }
      if (relative === "index.html" && bundle !== (bundle = `${stat.size}:${stat.mtimeMs}`)) deps.onNewBundle?.();
      const locale = relative === "index.html" ? deps.data.locale() : undefined;
      const version = locale ? `${stat.size}:${stat.mtimeMs}:${locale}` : `${stat.size}:${stat.mtimeMs}`;
      const requestedEncoding = pickEncoding(req.headers["accept-encoding"]);
      // Check the compressed cache before reading the file off disk (matches startup `warm()` keys).
      const cached = requestedEncoding && CompressedAssets.compressible(ext, stat.size)
        ? compressed.peek(relative, version, requestedEncoding) : undefined;
      let compressible: boolean;
      let encoding: ReturnType<typeof pickEncoding>;
      let body: Buffer;
      if (cached) {
        compressible = true;
        encoding = requestedEncoding;
        body = await cached;
      } else {
        const raw = await file.readFile();
        const bytes = relative === "index.html" ? localizeIndexHtml(raw, locale) : raw;
        compressible = CompressedAssets.compressible(ext, bytes.length);
        encoding = compressible ? requestedEncoding : undefined;
        body = encoding ? await compressed.get(relative, version, encoding, bytes) : bytes;
      }
      res.writeHead(200, { "content-type": ({ html: "text/html; charset=utf-8", js: "text/javascript; charset=utf-8",
        css: "text/css; charset=utf-8", woff2: "font/woff2", svg: "image/svg+xml", ico: "image/x-icon", png: "image/png",
        webmanifest: "application/manifest+json" } as Record<string, string>)[ext], "content-length": body.length,
        ...(hashed ? { "cache-control": IMMUTABLE_CACHE } : themeInit ? { "cache-control": THEME_INIT_CACHE, etag } : {}),
        ...(compressible ? { vary: "accept-encoding" } : {}), ...(encoding ? { "content-encoding": encoding } : {}) });
      res.end(body);
    } finally { await file.close(); }
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  // Keep runtime listener errors local even after the startup promise settles.
  server.on("error", () => { for (const stream of [...streams, ...screenStreams]) stream.destroy(); });
  boundPort = (server.address() as { port: number }).port;
  // The bundle's brotli copies, made now rather than on the first page load.
  void realpath(deps.assetsDir).then((root) => compressed.warm(root), () => undefined);
  return { port: boundPort, async close() {
    for (const stream of [...streams, ...screenStreams]) stream.destroy();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  } };
}

const isBundleFile = (path: string): boolean => path.startsWith("/assets/") && ASSET_NAME.test(path.slice("/assets/".length));

/** `relative` under `dir`, never through a link; undefined when there is no such file. */
async function openWithin(dir: string, relative: string): Promise<FileHandle | undefined> {
  try {
    const root = await realpath(dir);
    const candidate = resolve(root, relative);
    const canonical = await realpath(candidate);
    if (canonical !== candidate || !canonical.startsWith(root + sep)) return undefined;
    return await open(candidate, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * `attachment` (or `inline`) with the name as given (RFC 6266 / 5987: a UTF-8
 * `filename*`) and an ASCII stand-in for old clients. A shelf name has no
 * quote, slash or control character (SHELF_NAME), but the stand-in is built
 * to be safe anyway.
 */
export function contentDisposition(name: string, type: "attachment" | "inline" = "attachment"): string {
  const ascii = name.replace(/[^A-Za-z0-9 ._()+,@!~#&-]/g, "_");
  const encoded = encodeURIComponent(name).replace(/['()*!]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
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

function json(res: ServerResponse, status: number, value: unknown): void {
  const bytes = Buffer.from(JSON.stringify(value), "utf8");
  if (bytes.length > MAX_BUFFER_BYTES) throw new WebError(413, "response_too_large");
  const compressible = bytes.length >= MIN_COMPRESS_BYTES;
  const encoding = compressible ? pickEncoding(res.req?.headers["accept-encoding"]) : undefined;
  const body = encoding ? compressDynamic(encoding, bytes) : bytes;
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": body.length,
    ...(compressible ? { vary: "accept-encoding" } : {}),
    ...(encoding ? { "content-encoding": encoding } : {}),
  });
  res.end(body);
}

/** A raw body of at most `limit` bytes (a larger one is refused before it is read in full). */
async function body(req: IncomingMessage, limit = MAX_BODY_BYTES): Promise<unknown> {
  if (Number(req.headers["content-length"]) > limit) throw new WebError(413, "body_too_large");
  let bytes = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > limit) throw new WebError(413, "body_too_large");
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new WebError(400, "invalid_json"); }
}

function required<T>(value: T | undefined): T {
  if (!value) throw new WebError(503, "service_unavailable");
  return value;
}

/**
 * The client a message came from, by its `X-Tomo-Client` header: `ios/<version>`
 * (or bare `ios`) is Tomo for iOS. Anything else, or none (the browser, an older
 * app), is the web UI itself.
 */
export function webClient(header: string | string[] | undefined): "ios" | undefined {
  return typeof header === "string" && /^ios(?:\/[0-9A-Za-z.+-]{1,32})?$/.test(header) ? "ios" : undefined;
}
