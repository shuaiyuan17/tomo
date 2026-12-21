import { z } from "zod";
import { WebError, MAX_BUFFER_BYTES } from "../protocol.js";
import { takeoverAcceptSchema, takeoverFinishSchema, takeoverInputSchema, type WebTakeoverEvent, type WebTakeoverTarget } from "../takeover-protocol.js";
import type { TakeoverHost } from "../takeover.js";
import { body, capture, json, type RequestContext } from "./route.js";

const HEARTBEAT_MS = 15_000;
/** A view this many heartbeats in a row on one unsent frame has stopped reading. */
const STALLED_HEARTBEATS = 4;
/** Input arrives in small batches, one request at a time. */
const MAX_INPUT_BYTES = 64 * 1024;

/** Token takes no fields, but a JSON body all the same (a write's body is always checked). */
const emptyBody = z.object({}).strict();

function host({ deps }: RequestContext): TakeoverHost {
  if (!deps.takeover) throw new WebError(503, "takeover_unavailable");
  return deps.takeover;
}

/**
 * Take over pressed on the card: the daemon marks it accepted (refused while
 * other browser commands run, unless `force`), this process starts the bridge.
 */
export async function acceptTakeover(ctx: RequestContext, epoch: string): Promise<void> {
  const takeovers = host(ctx);
  const id = capture(ctx.params, 0);
  const parsed = takeoverAcceptSchema.safeParse(await body(ctx.req));
  if (!parsed.success) throw new WebError(400, "invalid_body");
  if (takeovers.runningId === id) { json(ctx.res, 200, takeovers.ticket(id)); return; }
  const target = await ctx.rpc({ method: "takeover-accept", epoch, id, ...(parsed.data.force ? { force: true } : {}) }) as WebTakeoverTarget;
  json(ctx.res, 200, await takeovers.start(id, target));
}

/** A fresh ticket for the running takeover (reconnecting, another device). */
export async function takeoverTicket(ctx: RequestContext): Promise<void> {
  const takeovers = host(ctx);
  if (!emptyBody.safeParse(await body(ctx.req)).success) throw new WebError(400, "invalid_body");
  json(ctx.res, 200, takeovers.ticket(capture(ctx.params, 0)));
}

/** Give back or Can't do it. Before anyone took over, only Can't do it (the card's decline). */
export async function finishTakeover(ctx: RequestContext, epoch: string): Promise<void> {
  const takeovers = host(ctx);
  const id = capture(ctx.params, 0);
  const parsed = takeoverFinishSchema.safeParse(await body(ctx.req));
  if (!parsed.success) throw new WebError(400, "invalid_takeover_result");
  if (await takeovers.finish(id, parsed.data.result)) { json(ctx.res, 200, { ok: true }); return; }
  if (parsed.data.result !== "failed") throw new WebError(409, "takeover_not_running");
  json(ctx.res, 200, await ctx.rpc({ method: "takeover-finish", epoch, id, result: "failed" }));
}

export async function takeoverInput(ctx: RequestContext): Promise<void> {
  const id = capture(ctx.params, 0);
  const parsed = takeoverInputSchema.safeParse(await body(ctx.req, MAX_INPUT_BYTES));
  if (!parsed.success) throw new WebError(400, "invalid_takeover_input");
  host(ctx).input(id, parsed.data.viewer, parsed.data.nav, parsed.data.events);
  ctx.res.writeHead(204).end();
}

/**
 * The tab as SSE: the viewer key first, then frames and page changes. Needs the
 * owner and a one-time ticket (`?ticket=`), spent on arrival. A view that has
 * not taken the last frame skips the next.
 */
export async function takeoverStream(ctx: RequestContext): Promise<void> {
  const { server, req, res, url, origin } = ctx;
  const takeovers = host(ctx);
  ctx.requireOwner();
  const id = capture(ctx.params, 0);
  const ticket = url.searchParams.get("ticket") ?? "";
  if (!/^[A-Za-z0-9_-]{32}$/.test(ticket)) throw new WebError(403, "takeover_ticket");
  if (server.takeoverStreams.size >= 2) throw new WebError(429, "stream_limit");
  let stalled = 0;
  let detach: (() => void) | undefined;
  /** What the view is sent before its headers are out (the ticket is checked first). */
  let early: WebTakeoverEvent[] | undefined = [];
  const send = (event: WebTakeoverEvent): boolean => {
    if (early) { if (event.type !== "frame" || !early.some((e) => e.type === "frame")) early.push(event); return true; }
    if (res.destroyed) return false;
    // A frame waits for the last one to drain; anything else always goes.
    if (event.type === "frame" && res.writableLength > 0) return false;
    const data = `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
    if (res.writableLength + data.length > MAX_BUFFER_BYTES) { res.destroy(); return false; }
    stalled = 0;
    res.write(data);
    return true;
  };
  // Spends the ticket (or refuses, with nothing sent yet); its first events wait for the headers.
  detach = takeovers.attach(id, ticket, send, () => { res.end(); });
  server.takeoverStreams.add(res);
  req.socket.setTimeout(0);
  res.writeHead(200, { "content-type": "text/event-stream", "x-accel-buffering": "no", "cache-control": "no-store" });
  res.flushHeaders();
  const first = early;
  early = undefined;
  for (const event of first) send(event);
  const heartbeat = setInterval(() => {
    try { server.access.require(req, origin); } catch { res.destroy(); return; }
    if (res.writableLength === 0) { stalled = 0; res.write(": heartbeat\n\n"); }
    else if (++stalled >= STALLED_HEARTBEATS) res.destroy();
  }, ctx.deps.limits?.heartbeatMs ?? HEARTBEAT_MS);
  heartbeat.unref();
  res.once("close", () => { clearInterval(heartbeat); detach?.(); detach = undefined; server.takeoverStreams.delete(res); });
}
