import type { IncomingMessage, ServerResponse } from "node:http";
import type { HttpDependencies } from "../http.js";
import type { WebAccess } from "../access.js";
import type { CsrfTokens } from "../security.js";
import type { TailnetPairing } from "../tailnet-pairing.js";
import type { HomePageFile } from "../home-page.js";
import { compressDynamic, MIN_COMPRESS_BYTES, pickEncoding, type CompressedAssets } from "../static-assets.js";
import { MAX_BODY_BYTES, MAX_BUFFER_BYTES, WebError, type Rpc } from "../protocol.js";

/** What the web process holds across requests: one per `startWebHttp`. */
export interface WebServer {
  deps: HttpDependencies;
  csrf: CsrfTokens;
  access: WebAccess;
  pairing: TailnetPairing;
  homePage: HomePageFile;
  compressed: CompressedAssets;
  uploadKinds: { images: boolean; files: boolean };
  maxFileBytes: number;
  maxUploadBytes: number;
  uploadMs: number;
  /**
   * `active`: API requests being served (at most 8). Uploads whose body is
   * still arriving and file downloads being read are counted apart, so slow
   * ones do not hold up the page for minutes. `inspecting`: the one bounded
   * disk inspection (TODOs, memory, context) running across clients.
   */
  load: { active: number; uploading: number; downloading: number; inspecting: boolean };
  streams: Set<ServerResponse>;
  screenStreams: Set<ServerResponse>;
  /**
   * The `rev` of an mcpServers entry the page sees: keyed with a secret of
   * this process, so it identifies a version without revealing anything
   * about the entry (the plain digest stays here and in the daemon).
   */
  mcpRev(name: string, digest: string): string;
  /** Drop the connection if `req` has not arrived whole in `ms` (replaces its earlier limit). */
  arriveWithin(req: IncomingMessage, ms: number): void;
}

/** A request that has passed the front door (Host, Origin, Fetch Metadata), before any login. */
export interface FrontContext {
  server: WebServer;
  deps: HttpDependencies;
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  /** The exact origin `checkRequest` accepted. */
  origin: string;
}

/** A request behind the login, as its handler sees it once its route's gate has passed. */
export interface RequestContext extends FrontContext {
  /** The signed login cookie. */
  session: string;
  /** What the route's pattern captured, in order. */
  params: string[];
  /** A same-origin iframe navigation of a PDF or Shelf page route, which the front door let through without the API header. */
  frame: boolean;
  /** One RPC to the daemon within the request's budget. A write that never called `requireOwner` gets only the epoch. */
  rpc(input: Rpc): Promise<unknown>;
  /** The owner gate's parts (http.ts), for a `csrf` route that checks them in an order of its own. */
  requireOwner(): string;
  currentEpoch(): Promise<string>;
  namedEpoch(): string;
}

type Path = string | RegExp;
type WriteMethod = "POST" | "PUT" | "PATCH" | "DELETE";
type Handler = (ctx: RequestContext) => Promise<void> | void;

/**
 * One route and the gate it passes after the front door. A route cannot be
 * listed without one, and a write cannot name a read's gate. What each gate
 * checks is in `runGate` (http.ts).
 */
export type Route =
  | { gate: "pair"; method: "*"; path: Path; handle: (ctx: FrontContext) => Promise<void> }
  | { gate: "bootstrap" | "stream" | "read" | "owner-read"; method: "GET"; path: Path; handle: Handler }
  | { gate: "owner"; method: WriteMethod | readonly WriteMethod[]; path: Path; handle: (ctx: RequestContext, epoch: string) => Promise<void> }
  | { gate: "csrf"; method: WriteMethod | readonly WriteMethod[]; path: Path; contentType?: string; handle: Handler };

export function json(res: ServerResponse, status: number, value: unknown): void {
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
export async function body(req: IncomingMessage, limit = MAX_BODY_BYTES): Promise<unknown> {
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

export function required<T>(value: T | undefined): T {
  if (!value) throw new WebError(503, "service_unavailable");
  return value;
}

/** What the route's pattern captured at `index`; a group that captured nothing (an optional one) is 404. */
export function capture(params: readonly string[], index: number): string {
  const value = params[index];
  if (value === undefined) throw new WebError(404, "not_found");
  return value;
}

/** A `?name=` query number: absent is undefined, anything but 1-15 digits is 400 invalid_cursor. */
export function cursorParam(url: URL, name: string): number | undefined {
  const raw = url.searchParams.get(name);
  if (raw === null) return undefined;
  if (!/^\d{1,15}$/.test(raw)) throw new WebError(400, "invalid_cursor");
  return Number(raw);
}

/**
 * `attachment` (or `inline`) with the name as given (RFC 6266 / 5987: a UTF-8
 * `filename*`) and an ASCII stand-in for old clients. The stand-in replaces
 * every character outside a safe set, so any name (a shelf name may hold a
 * quote) is safe in it.
 */
export function contentDisposition(name: string, type: "attachment" | "inline" = "attachment"): string {
  const ascii = name.replace(/[^A-Za-z0-9 ._()+,@!~#&-]/g, "_");
  const encoded = encodeURIComponent(name).replace(/['()*!]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
