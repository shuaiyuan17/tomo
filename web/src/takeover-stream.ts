/**
 * The browser takeover's client side, without React: the owner routes, the
 * stream, the input queue, and the mapping from what the owner does on the
 * picture to what the tab receives (page CSS pixels, CDP key fields).
 */
import type { WebTakeoverEvent, WebTakeoverInputEvent, WebTakeoverTicket } from "../../src/web/takeover-protocol.js";
import { ApiError, mutate, type WebBootstrap } from "./api.js";

type Refresh = () => Promise<WebBootstrap>;

/** `force`: start though other browser commands are running (the owner chose to). */
export function acceptTakeover(id: string, bootstrap: WebBootstrap, refresh: Refresh, force = false): Promise<WebTakeoverTicket> {
  return mutate<WebTakeoverTicket>(`/takeovers/${encodeURIComponent(id)}/accept`, "POST", force ? { force: true } : {}, bootstrap, refresh);
}
export function takeoverTicket(id: string, bootstrap: WebBootstrap, refresh: Refresh): Promise<WebTakeoverTicket> {
  return mutate<WebTakeoverTicket>(`/takeovers/${encodeURIComponent(id)}/token`, "POST", {}, bootstrap, refresh);
}
export function finishTakeover(id: string, result: "done" | "failed", bootstrap: WebBootstrap, refresh: Refresh): Promise<unknown> {
  return mutate<unknown>(`/takeovers/${encodeURIComponent(id)}/finish`, "POST", { result }, bootstrap, refresh);
}

/** One batch of input (answered 204). */
async function postInput(id: string, viewer: string, nav: number, events: WebTakeoverInputEvent[], bootstrap: WebBootstrap): Promise<void> {
  const response = await fetch(`/api/v1/takeovers/${encodeURIComponent(id)}/input`, {
    method: "POST", credentials: "same-origin",
    headers: { "x-tomo-request": "1", "content-type": "application/json", "x-tomo-csrf": bootstrap.csrfToken, "x-tomo-epoch": bootstrap.epoch },
    body: JSON.stringify({ viewer, nav, events }),
  });
  if (!response.ok) {
    const value = await response.json().catch(() => ({})) as { error?: string };
    throw new ApiError(response.status, value.error ?? "unavailable");
  }
}

/** Reads the stream until it ends; rejects when it drops (or with the server's refusal). */
export async function readTakeover(id: string, ticket: string, signal: AbortSignal, onEvent: (event: WebTakeoverEvent) => void): Promise<void> {
  const response = await fetch(`/api/v1/takeovers/${encodeURIComponent(id)}/stream?ticket=${encodeURIComponent(ticket)}`, {
    signal, credentials: "same-origin", headers: { "x-tomo-request": "1" }, cache: "no-store",
  });
  if (!response.ok || !response.body) {
    const value = await response.json().catch(() => ({})) as { error?: string };
    throw new ApiError(response.status, value.error ?? "unavailable");
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) throw new Error("Stream disconnected");
      buffer += value;
      if (buffer.length > 8 * 1024 * 1024) throw new Error("Stream limit exceeded");
      let end: number;
      while ((end = buffer.indexOf("\n\n")) !== -1) {
        const event = parseTakeoverEvent(buffer.slice(0, end));
        buffer = buffer.slice(end + 2);
        if (event) {
          onEvent(event);
          if (event.type === "ended" || event.type === "replaced") return;
        }
      }
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

const EVENT_TYPES = new Set(["viewer", "frame", "page", "visible", "dialog", "dialog-closed", "ended", "replaced", "hold", "resumed"]);

/** One SSE block → an event, or null for heartbeats and anything malformed. */
function parseTakeoverEvent(block: string): WebTakeoverEvent | null {
  let name = "", data = "";
  for (const line of block.split("\n")) {
    if (line.startsWith("event:")) name = line.slice(6).trim();
    else if (line.startsWith("data:")) data += line.slice(5).trimStart();
  }
  if (!EVENT_TYPES.has(name) || !data) return null;
  try {
    const value = JSON.parse(data) as WebTakeoverEvent;
    if (value.type !== name) return null;
    if (value.type === "frame" && (typeof value.jpeg !== "string" || !/^[A-Za-z0-9+/=]+$/.test(value.jpeg) || !(value.width > 0) || !(value.height > 0))) return null;
    return value;
  } catch { return null; }
}

/**
 * Input goes out one request at a time; what comes meanwhile waits, and a
 * pointer move replaces a move still waiting (the tab needs the latest place,
 * not every step).
 */
export class InputQueue {
  /** Each event with the page it was meant for (`nav`: the newest page `v` shown when it happened). */
  private queue: Array<{ event: WebTakeoverInputEvent; nav: number }> = [];
  private sending = false;

  constructor(private readonly deliver: (events: WebTakeoverInputEvent[], nav: number) => Promise<void>, private readonly onError: (error: unknown) => void) {}

  push(event: WebTakeoverInputEvent, nav: number): void {
    const last = this.queue.at(-1);
    if (event.t === "mouse" && event.type === "move" && last?.event.t === "mouse" && last.event.type === "move" && last.nav === nav) this.queue[this.queue.length - 1] = { event, nav };
    else this.queue.push({ event, nav });
    void this.flush();
  }

  private async flush(): Promise<void> {
    if (this.sending || !this.queue.length) return;
    this.sending = true;
    // One batch, one page: input meant for different pages never shares a `nav`.
    const nav = this.queue[0]!.nav;
    let count = 0;
    while (count < this.queue.length && count < 64 && this.queue[count]!.nav === nav) count++;
    const batch = this.queue.splice(0, count).map((entry) => entry.event);
    try { await this.deliver(batch, nav); }
    catch (error) { this.queue = []; this.onError(error); }
    finally { this.sending = false; }
    void this.flush();
  }
}

/** Sends a batch; a CSRF token that has run out is renewed once (an input batch is safe to send again). */
export function inputSender(id: string, viewer: () => string | undefined, bootstrap: () => WebBootstrap | undefined, refresh: Refresh) {
  return async (events: WebTakeoverInputEvent[], nav: number) => {
    const key = viewer(), boot = bootstrap();
    if (!key || !boot) return;
    try { await postInput(id, key, nav, events, boot); }
    catch (error) {
      if (!(error instanceof ApiError) || error.status !== 403 || error.code !== "invalid_csrf") throw error;
      const fresh = await refresh();
      if (fresh.epoch !== boot.epoch) throw new ApiError(409, "epoch_changed");
      await postInput(id, key, nav, events, fresh);
    }
  };
}

/** A point on the shown picture, in the tab's CSS pixels (the picture may be scaled, zoomed or letterboxed). */
export function pagePoint(clientX: number, clientY: number, box: { left: number; top: number; width: number; height: number }, page: { width: number; height: number }): { x: number; y: number } {
  const x = ((clientX - box.left) / Math.max(1, box.width)) * page.width;
  const y = ((clientY - box.top) / Math.max(1, box.height)) * page.height;
  return { x: Math.round(Math.min(page.width, Math.max(0, x)) * 100) / 100, y: Math.round(Math.min(page.height, Math.max(0, y)) * 100) / 100 };
}

/** CDP's modifier bits: Alt 1, Ctrl 2, Meta 4, Shift 8. */
export function modifierBits(e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): number {
  return (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
}

export const MOUSE_BUTTONS = ["left", "middle", "right"] as const;

/** The editing shortcut a key stands for, which a dispatched key alone does not perform on a Mac. */
function editingCommands(e: { key: string; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean }, mac: boolean): Array<"selectAll" | "undo" | "redo" | "cut" | "copy"> | undefined {
  if (!(mac ? e.metaKey : e.ctrlKey)) return undefined;
  const key = e.key.toLowerCase();
  if (key === "a") return ["selectAll"];
  if (key === "z") return [e.shiftKey ? "redo" : "undo"];
  if (key === "y" && !mac) return ["redo"];
  if (key === "x") return ["cut"];
  if (key === "c") return ["copy"];
  return undefined;
}

/**
 * A key as the tab gets it: printable text rides on keydown (no other key
 * types a character), Enter types a return. `undefined`: the key is left to
 * the paste and composition handlers (Cmd/Ctrl+V, and a key the input method
 * is using).
 */
export function keyInput(type: "down" | "up", e: { key: string; code: string; keyCode: number; location: number; altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; isComposing?: boolean }, mac: boolean): WebTakeoverInputEvent | undefined {
  if (e.isComposing || e.keyCode === 229) return undefined;
  if ((mac ? e.metaKey : e.ctrlKey) && e.key.toLowerCase() === "v") return undefined;
  const modifiers = modifierBits(e);
  const shortcut = e.ctrlKey || e.metaKey;
  const text = type === "down" && !shortcut ? (e.key === "Enter" ? "\r" : [...e.key].length === 1 ? e.key : undefined) : undefined;
  const commands = type === "down" ? editingCommands(e, mac) : undefined;
  return {
    t: "key", type, key: e.key.slice(0, 32), code: e.code.slice(0, 32), keyCode: Math.min(255, Math.max(0, e.keyCode | 0)),
    modifiers, location: Math.min(3, Math.max(0, e.location | 0)),
    ...(text ? { text } : {}), ...(commands ? { commands } : {}),
  };
}
