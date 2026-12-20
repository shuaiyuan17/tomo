import { Resolver } from "node:dns/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { pipeline, type Readable } from "node:stream";
import { isPublicAddress } from "./address.js";

/**
 * The one way a link preview reaches the internet. A URL in a chat is someone
 * else's text, and the server fetching it runs on the owner's machine, inside
 * the owner's network: unchecked, a link could make it read a router's page, a
 * service on localhost or a cloud metadata endpoint, and hand the answer to
 * the page. So:
 *
 * - http and https only, on their default ports, with no credentials in the URL;
 * - the host is resolved here and every address it has must be public
 *   (address.ts), and the connection goes to the address that was checked
 *   (the socket's `lookup` returns it), so a name that answers differently a
 *   moment later (DNS rebinding) changes nothing;
 * - redirects are followed by hand, each hop checked the same way, at most
 *   MAX_REDIRECTS of them;
 * - one deadline for the whole fetch, every hop included, and a byte limit on
 *   what is read (after decompression); `enough` stops the read early (an
 *   HTML page's head is all a preview needs);
 * - no cookies, no proxy, no connection reuse.
 */

export class LinkFetchError extends Error {
  constructor(readonly code: "url" | "address" | "redirects" | "status" | "type" | "size" | "timeout" | "network") {
    super(code);
    this.name = "LinkFetchError";
  }
}

export interface SafeFetchOptions {
  /** What may come back: a content type (without parameters) passes when this returns true. */
  accept(contentType: string): boolean;
  maxBytes: number;
  /** Stop reading once this says so of the bytes just read (with a few before them): an HTML head's end. */
  enough?(body: Buffer): boolean;
  timeoutMs?: number;
  maxRedirects?: number;
  userAgent: string;
  headers?: Record<string, string>;
  /** Tests only: the resolver, and which addresses and ports count as allowed. */
  resolve?(host: string): Promise<Array<{ address: string; family: number }>>;
  allowAddress?(address: string): boolean;
  allowPort?(port: number): boolean;
}

export interface SafeFetchResult {
  /** Where the bytes came from, after redirects. */
  url: string;
  contentType: string;
  /** The content type's charset parameter, when it has one. */
  charset?: string;
  body: Buffer;
  /** Reading stopped before the end (limit or `enough`). */
  partial: boolean;
}

const MAX_REDIRECTS = 4;
const FETCH_TIMEOUT_MS = 6_000;

/**
 * DNS answers, through c-ares with a short timeout of its own: `dns.lookup` (getaddrinfo) holds
 * one of libuv's four pool threads for as long as the system resolver waits, past any deadline
 * here, and a name whose server never answers would stall the process's file reads with it.
 * /etc/hosts is not read, which a fetch of public addresses only does not need. A name that does
 * not exist resolves to nothing (refused as "address").
 */
async function defaultResolve(host: string): Promise<Array<{ address: string; family: number }>> {
  const resolver = new Resolver({ timeout: 2_500, tries: 1 });
  const [v4, v6] = await Promise.allSettled([resolver.resolve4(host), resolver.resolve6(host)]);
  const found = [...(v4.status === "fulfilled" ? v4.value.map((address) => ({ address, family: 4 })) : []),
    ...(v6.status === "fulfilled" ? v6.value.map((address) => ({ address, family: 6 })) : [])];
  const missing = (r: PromiseSettledResult<unknown>) => r.status === "rejected" && ["ENOTFOUND", "ENODATA", "ENONAME"].includes((r.reason as { code?: string }).code ?? "");
  if (!found.length && !missing(v4) && !missing(v6)) throw new LinkFetchError("network");
  return found;
}

/** A URL a preview may ask for: http(s), default port, no user or password. */
function fetchableUrl(raw: string | URL, allowPort: (port: number) => boolean = () => false): URL | undefined {
  let url: URL;
  try { url = new URL(raw); } catch { return undefined; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  if (url.username || url.password) return undefined;
  if (url.port && !allowPort(Number(url.port))) return undefined;
  if (!url.hostname) return undefined;
  return url;
}

export async function safeFetch(raw: string, options: SafeFetchOptions): Promise<SafeFetchResult> {
  const deadline = AbortSignal.timeout(options.timeoutMs ?? FETCH_TIMEOUT_MS);
  const maxRedirects = options.maxRedirects ?? MAX_REDIRECTS;
  let current = raw;
  for (let hop = 0; ; hop++) {
    const url = fetchableUrl(current, options.allowPort);
    if (!url) throw new LinkFetchError("url");
    const address = await checkedAddress(url, options, deadline);
    const response = await open(url, address, options, deadline);
    const status = response.statusCode ?? 0;
    if (status >= 300 && status < 400 && status !== 304) {
      response.resume();
      const location = response.headers.location;
      if (!location) throw new LinkFetchError("status");
      if (hop >= maxRedirects) throw new LinkFetchError("redirects");
      try { current = new URL(location, url).href; } catch { throw new LinkFetchError("url"); }
      continue;
    }
    if (status < 200 || status >= 300) { response.resume(); throw new LinkFetchError("status"); }
    const [type = "", ...params] = String(response.headers["content-type"] ?? "").split(";");
    const contentType = type.trim().toLowerCase();
    if (!options.accept(contentType)) { response.destroy(); throw new LinkFetchError("type"); }
    const charset = params.map((p) => /^\s*charset\s*=\s*"?([^";\s]+)/i.exec(p)?.[1]).find(Boolean);
    const { body, partial } = await read(response, options, deadline);
    return { url: url.href, contentType, ...(charset ? { charset } : {}), body, partial };
  }
}

/** The address to connect to: the host's, when every one it has is allowed. */
async function checkedAddress(url: URL, options: SafeFetchOptions, deadline: AbortSignal): Promise<{ address: string; family: number }> {
  const allowed = options.allowAddress ?? ((address: string) => isPublicAddress(address));
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const literal = isIP(host);
  const found = literal ? [{ address: host, family: literal }]
    : await race((options.resolve ?? defaultResolve)(host), deadline).catch((error: unknown) => {
      if (error instanceof LinkFetchError) throw error;
      throw new LinkFetchError("network");
    });
  const [first] = found;
  if (first === undefined || !found.every((entry) => allowed(entry.address))) throw new LinkFetchError("address");
  return first;
}

function open(url: URL, address: { address: string; family: number }, options: SafeFetchOptions, deadline: AbortSignal): Promise<IncomingMessage> {
  // The socket gets the checked address, whatever the name resolves to now.
  const lookup: LookupFunction = (_host, opts, callback) => {
    if ((opts as { all?: boolean }).all) (callback as unknown as (e: null, list: Array<{ address: string; family: number }>) => void)(null, [address]);
    else callback(null, address.address, address.family);
  };
  const request = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    if (deadline.aborted) { reject(new LinkFetchError("timeout")); return; }
    const req = request(url, {
      method: "GET",
      agent: false,
      lookup,
      signal: deadline,
      headers: {
        "user-agent": options.userAgent,
        accept: "*/*",
        "accept-encoding": "gzip, deflate, br",
        ...options.headers,
      },
    }, resolve);
    req.on("error", (error) => reject(deadline.aborted ? new LinkFetchError("timeout") : error instanceof LinkFetchError ? error : new LinkFetchError("network")));
    req.end();
  });
}

async function read(response: IncomingMessage, options: SafeFetchOptions, deadline: AbortSignal): Promise<{ body: Buffer; partial: boolean }> {
  const declared = Number(response.headers["content-length"]);
  const encoding = String(response.headers["content-encoding"] ?? "").trim().toLowerCase();
  // A body that says it is larger than the limit is not read at all, unless a head is all that is wanted.
  if (!options.enough && !encoding && Number.isFinite(declared) && declared > options.maxBytes) { response.destroy(); throw new LinkFetchError("size"); }
  const decoder = encoding === "gzip" || encoding === "x-gzip" ? createGunzip()
    : encoding === "deflate" ? createInflate()
      : encoding === "br" ? createBrotliDecompress() : undefined;
  if (!decoder && encoding && encoding !== "identity") { response.destroy(); throw new LinkFetchError("type"); }
  // pipeline() (not pipe()) so that the socket closing ends the decoder too: a stalled compressed body still times out.
  const stream: Readable = decoder ?? response;
  if (decoder) pipeline(response, decoder, () => {});
  const chunks: Buffer[] = [];
  let size = 0;
  const stop = () => { response.destroy(); if (stream !== response) stream.destroy(); };
  // The deadline ends the read itself, whatever the stream is waiting on.
  const onAbort = () => stream.destroy(new LinkFetchError("timeout"));
  deadline.addEventListener("abort", onAbort, { once: true });
  try {
    for await (const chunk of stream.iterator({ destroyOnReturn: true }) as AsyncIterable<Buffer>) {
      if (deadline.aborted) throw new LinkFetchError("timeout");
      const room = options.maxBytes - size;
      if (chunk.length > room) {
        // Over the limit: a head-reader keeps what fits, anything else is refused.
        if (!options.enough) { stop(); throw new LinkFetchError("size"); }
        chunks.push(chunk.subarray(0, room));
        stop();
        return { body: Buffer.concat(chunks), partial: true };
      }
      chunks.push(chunk);
      size += chunk.length;
      // Only the new bytes (and a few before them, for a mark split across chunks) are looked at.
      const previous = chunks.at(-2);
      const tail = previous ? Buffer.concat([previous.subarray(-16), chunk]) : chunk;
      if (options.enough?.(tail)) { stop(); return { body: Buffer.concat(chunks), partial: true }; }
    }
  } catch (error) {
    stop();
    if (error instanceof LinkFetchError) throw error;
    throw new LinkFetchError(deadline.aborted ? "timeout" : "network");
  } finally {
    deadline.removeEventListener("abort", onAbort);
  }
  return { body: Buffer.concat(chunks), partial: false };
}

function race<T>(work: Promise<T>, deadline: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    if (deadline.aborted) { reject(new LinkFetchError("timeout")); return; }
    const onAbort = () => reject(new LinkFetchError("timeout"));
    deadline.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => deadline.removeEventListener("abort", onAbort));
  });
}
