import { SCREEN_RATES, type ScreenRate } from "../screen.js";
import { MAX_BUFFER_BYTES, WebError, type EventEnvelope, type WebStreamSnapshot, type WebSync } from "../protocol.js";
import { bootstrapInfo } from "./login.js";
import type { RequestContext } from "./route.js";

const STREAM_HEARTBEAT_MS = 15_000;
const MOBILE_HEARTBEAT_MS = 5_000;
/** A /screen client is dropped after this many heartbeats in a row on one unfinished frame. */
const STALLED_HEARTBEATS = 4;

/** GET /api/v1/events: the page's one SSE stream of what changes. */
export async function events({ server, deps, req, res, url, origin, session, rpc }: RequestContext): Promise<void> {
  const { streams, access } = server;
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
    const info = url.searchParams.get("bootstrap") === "1" ? await bootstrapInfo(server, session) : undefined;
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
 * GET /api/v1/screen: a read-only view of the desktop. An SSE stream (read
 * with fetch, so it carries the same custom header, cookie and same-origin
 * checks as every other API) of base64 JPEG frames from the one shared
 * capture loop. The loop runs only while a stream is open. A frame is skipped
 * for a client that has not drained the previous one, so a slow browser never
 * queues pictures. Nothing here accepts input.
 */
export async function screen({ server, deps, req, res, url, origin, rpc }: RequestContext): Promise<void> {
  const { screenStreams, access } = server;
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
