/**
 * Browser takeover, the web process's half (the daemon's: src/browser-takeover/).
 * Once the owner accepts, this process starts the ego bridge for that one tab
 * and passes its frames to the one viewer and the viewer's input to the tab.
 * Frames stay in this process's memory: never on disk, in a log, or across the
 * daemon IPC (as with the Screen window).
 *
 * The stream needs a one-time ticket from the accept (or a later token) route,
 * good for TICKET_MS; the stream's first event names the viewer key that input
 * must carry, so only the latest stream drives the tab. At most one takeover
 * runs, ending on Give back / Can't do it, after IDLE_MS without input, after
 * ACTIVE_MAX_MS, or when the daemon closes it.
 */
import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inheritedEnv } from "../child-env.js";
import { bridgeScript, type BridgeInput, type BridgeOutput } from "../browser-takeover/bridge.js";
import { findEgoBrowser } from "../browser-takeover/ego.js";
import { sameSite } from "../browser-takeover/same-site.js";
import { shownOrigin, shownUrl } from "../browser-takeover/service.js";
import { WebError } from "./protocol.js";
import type { WebTakeoverEvent, WebTakeoverInputEvent, WebTakeoverTarget, WebTakeoverTicket } from "./takeover-protocol.js";

const TAKEOVER_ACTIVE_MAX_MS = 15 * 60_000;
const TAKEOVER_IDLE_MS = 5 * 60_000;
const TAKEOVER_TICKET_MS = 60_000;
/** Frame limits: ~10 fps of JPEG at quality 60, at most 1600 px on the long side. */
const FRAME = { fps: 10, quality: 60, maxWidth: 1600, maxHeight: 1600 };
const BRIDGE_READY_MS = 20_000;
const LINE_LIMIT = 8 * 1024 * 1024;

/** A running bridge, as this process talks to it. */
export interface BridgeHandle {
  send(message: BridgeInput): void;
  onMessage(fn: (message: BridgeOutput) => void): void;
  /** Ask it to stop; resolves with the last address it reported once it is gone (killed if it lingers). */
  stop(): Promise<{ url?: string; label?: string }>;
  /** Resolves when it is gone, however it went. */
  readonly closed: Promise<void>;
}
export type BridgeLauncher = (target: Pick<WebTakeoverTarget, "space" | "tab" | "spaceId" | "targetId" | "origin">) => Promise<BridgeHandle>;

/**
 * The real bridge: `ego-browser nodejs` with the bridge script on stdin, and a
 * unix socket in a fresh private directory. `command`: a test's stand-in for
 * `[ego-browser, "nodejs"]`.
 */
export function egoBridgeLauncher(options: { command?: readonly string[] } = {}): BridgeLauncher {
  return async ({ space, tab, spaceId, targetId, origin }) => {
    const command = options.command ?? (() => { const binary = findEgoBrowser(inheritedEnv() ?? process.env); return binary ? [binary, "nodejs"] : undefined; })();
    if (!command?.[0]) throw new WebError(503, "browser_unavailable");
    const dir = mkdtempSync(join(tmpdir(), "tomo-tk-"));
    const socketPath = join(dir, "b.sock");
    const child = spawn(command[0], command.slice(1), { stdio: ["pipe", "pipe", "pipe"], env: inheritedEnv() ?? process.env });
    // Only read for the bridge's BRIDGE_ERROR line (ego prints a script's console on stderr); bounded.
    let said = "";
    const hear = (chunk: Buffer) => { if (said.length < 16_384) said += chunk.toString("utf8"); };
    child.stdout?.on("data", hear);
    child.stderr?.on("data", hear);
    const gone = new Promise<void>((resolve) => { child.once("exit", () => resolve()); child.once("error", () => resolve()); });
    let exited = false;
    void gone.then(() => { exited = true; });
    child.stdin?.on("error", () => {});
    child.stdin?.end(bridgeScript({ space, tab, spaceId, targetId, origin, socket: socketPath, maxMs: TAKEOVER_ACTIVE_MAX_MS + 60_000, connectMs: BRIDGE_READY_MS, ...FRAME }));
    const cleanup = () => { if (!exited) child.kill("SIGKILL"); try { rmSync(dir, { recursive: true, force: true }); } catch { /* Best effort. */ } };
    let socket: Socket;
    try {
      socket = await new Promise<Socket>((resolve, reject) => {
        const until = Date.now() + BRIDGE_READY_MS;
        const attempt = () => {
          if (exited) { reject(said.includes("BRIDGE_ERROR target_changed") ? new WebError(409, "takeover_changed") : new WebError(503, "browser_unavailable")); return; }
          if (Date.now() > until) { reject(new WebError(503, "browser_unavailable")); return; }
          if (!existsSync(socketPath)) { setTimeout(attempt, 100); return; }
          const s = connect(socketPath);
          s.once("connect", () => resolve(s));
          s.once("error", () => { s.destroy(); setTimeout(attempt, 100); });
        };
        attempt();
      });
    } catch (error) { cleanup(); throw error; }
    // Connected: the path is no longer needed (the bridge serves one connection only), so nothing is left behind if this process dies.
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* Best effort; cleanup tries again. */ }
    return socketBridge(socket, gone, cleanup);
  };
}

/** A bridge over a connected socket (also what a test's fake bridge is reached through). */
function socketBridge(socket: Socket, gone: Promise<void>, cleanup: () => void): BridgeHandle {
  const listeners: Array<(message: BridgeOutput) => void> = [];
  let last: { url?: string; label?: string } = {};
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    buffer += chunk;
    if (buffer.length > LINE_LIMIT) { socket.destroy(); return; }
    let end: number;
    while ((end = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      let message: BridgeOutput;
      try { message = JSON.parse(line) as BridgeOutput; } catch { continue; }
      if (message.t === "ask") { socket.write(`${JSON.stringify({ t: "answer", id: message.id, same: sameSite(message.from, message.to) } satisfies BridgeInput)}\n`); continue; }
      if (message.t === "ready" || message.t === "url" || message.t === "tab" || message.t === "stopped") last = { url: message.url, label: message.label };
      for (const fn of listeners) { try { fn(message); } catch { /* One listener never stops the others. */ } }
    }
  });
  socket.on("error", () => {});
  const closed = new Promise<void>((resolve) => socket.once("close", () => resolve())).then(() => { cleanup(); });
  return {
    send: (message) => { if (!socket.destroyed) socket.write(`${JSON.stringify(message)}\n`); },
    onMessage: (fn) => { listeners.push(fn); },
    stop: async () => {
      if (!socket.destroyed) socket.write(`${JSON.stringify({ t: "stop" })}\n`);
      const timer = setTimeout(() => socket.destroy(), 3_000);
      await closed;
      clearTimeout(timer);
      await Promise.race([gone, new Promise((resolve) => setTimeout(resolve, 2_000).unref())]);
      return last;
    },
    closed,
  };
}

type Sink = (event: WebTakeoverEvent) => boolean;
interface Viewer { key: string; send: Sink; close(): void }
interface Live {
  id: string;
  site: string;
  bridge: BridgeHandle;
  tickets: Map<string, number>;
  viewer?: Viewer;
  startedAt: number;
  lastInputAt: number;
  page: { url: string; label: string; v: number };
  lastFrame?: Extract<WebTakeoverEvent, { type: "frame" }>;
  dialog?: Extract<WebTakeoverEvent, { type: "dialog" }>;
  /** Input is held (the page went elsewhere) until the owner says go on. */
  hold?: Extract<WebTakeoverEvent, { type: "hold" }>;
  casting: boolean;
  ending: boolean;
  timer: ReturnType<typeof setInterval>;
}

/** What the daemon is told once the bridge is gone (`stopped`: the daemon closed it). */
type HostEnding = "done" | "failed" | "expired" | "stopped";

export interface TakeoverHostDeps {
  launch: BridgeLauncher;
  /** Tell the daemon how it ended (RPC takeover-finish), always after the bridge is gone. */
  report(id: string, result: HostEnding | "unreachable" | "changed", url?: string, label?: string): Promise<void>;
  now?: () => number;
  idleMs?: number;
  maxMs?: number;
  ticketMs?: number;
  /** How often the deadlines are checked. */
  tickMs?: number;
}

export class TakeoverHost {
  private live: Live | undefined;
  /**
   * A bridge being launched; `cancelled`: the takeover ended meanwhile, so it
   * is stopped as soon as it is up, and only then is the daemon told
   * (`result`: how the owner ended it; unset, the daemon closed it).
   */
  private starting: { id: string; cancelled: boolean; result?: "done" | "failed" } | undefined;
  private readonly now: () => number;

  constructor(private readonly deps: TakeoverHostDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** The takeover this process runs, if any (for tests and the daemon list check). */
  get runningId(): string | undefined { return this.live?.id; }

  /** Accepted: start the bridge on the daemon's target and hand out the first ticket. */
  async start(id: string, target: WebTakeoverTarget): Promise<WebTakeoverTicket> {
    if (this.live?.id === id) return this.ticket(id);
    if (this.live || this.starting) throw new WebError(409, "takeover_busy");
    const starting: { id: string; cancelled: boolean; result?: "done" | "failed" } = { id, cancelled: false };
    this.starting = starting;
    let bridge: BridgeHandle;
    try { bridge = await this.deps.launch({ space: target.space, tab: target.tab, spaceId: target.spaceId, targetId: target.targetId, origin: target.origin }); }
    catch (error) {
      this.starting = undefined;
      if (starting.cancelled) {
        await this.deps.report(id, starting.result ?? "stopped").catch(() => {});
        throw new WebError(409, "takeover_closed");
      }
      const changed = error instanceof WebError && error.code === "takeover_changed";
      await this.deps.report(id, changed ? "changed" : "unreachable").catch(() => {});
      throw changed ? error : new WebError(503, "browser_unavailable");
    }
    this.starting = undefined;
    // Given up (or closed by the daemon) while the bridge started: it stops before anything is shown.
    if (starting.cancelled) {
      await bridge.stop().catch(() => undefined);
      await this.deps.report(id, starting.result ?? "stopped").catch(() => {});
      throw new WebError(409, "takeover_closed");
    }
    const at = this.now();
    const live: Live = {
      id, site: target.site, bridge, tickets: new Map(), startedAt: at, lastInputAt: at, page: { url: "", label: target.tab, v: 0 }, casting: false, ending: false,
      timer: setInterval(() => this.checkDeadlines(live), this.deps.tickMs ?? 5_000),
    };
    live.timer.unref?.();
    this.live = live;
    bridge.onMessage((message) => this.fromBridge(live, message));
    void bridge.closed.then(() => {
      if (this.live !== live || live.ending) return;
      // The bridge went by itself (ego quit, the tab and every tab opened from it closed).
      void this.end(live, "expired", "bridge_gone");
    });
    return this.ticket(id);
  }

  /** A fresh one-time ticket for the running takeover (a reload, another device). */
  ticket(id: string): WebTakeoverTicket {
    const live = this.running(id);
    const token = randomBytes(24).toString("base64url");
    const expiresAt = this.now() + (this.deps.ticketMs ?? TAKEOVER_TICKET_MS);
    for (const [key, until] of live.tickets) if (until <= this.now()) live.tickets.delete(key);
    live.tickets.set(token, expiresAt);
    return { token, expiresAt };
  }

  /** Opens the view: the ticket is spent here, whatever follows. A newer view replaces an older one. */
  attach(id: string, token: string, send: Sink, close: () => void): () => void {
    const live = this.running(id);
    if (!this.spend(live, token)) throw new WebError(403, "takeover_ticket");
    if (live.viewer) {
      const old = live.viewer;
      live.viewer = undefined;
      try { old.send({ type: "replaced" }); } catch { /* Gone already. */ }
      old.close();
      live.bridge.send({ t: "release" });
    }
    const viewer: Viewer = { key: randomBytes(16).toString("base64url"), send, close };
    live.viewer = viewer;
    send({ type: "viewer", viewer: viewer.key, site: live.site, idleMs: this.deps.idleMs ?? TAKEOVER_IDLE_MS, endsAt: live.startedAt + (this.deps.maxMs ?? TAKEOVER_ACTIVE_MAX_MS) });
    if (live.page.url) send({ type: "page", ...live.page });
    if (live.lastFrame) send(live.lastFrame);
    if (live.dialog) send(live.dialog);
    if (live.hold) send(live.hold);
    // A still page sends no frames of its own: the bridge takes a picture for the new view.
    live.bridge.send(live.casting ? { t: "shot" } : { t: "start" });
    live.casting = true;
    return () => {
      if (live.viewer !== viewer) return;
      live.viewer = undefined;
      // A button held when the view went would stay down in the tab.
      live.bridge.send({ t: "release" });
    };
  }

  /** The viewer's input, for the tab; only from the current view. `nav`: the newest page it had shown (the bridge drops input for an older one). */
  input(id: string, viewerKey: string, nav: number, events: readonly WebTakeoverInputEvent[]): void {
    const live = this.running(id);
    if (!live.viewer || !equal(live.viewer.key, viewerKey)) throw new WebError(409, "takeover_viewer");
    live.lastInputAt = this.now();
    for (const event of events) live.bridge.send(event.t === "resume" || event.t === "release" || event.t === "shot" ? event : { ...event, v: nav });
  }

  /**
   * Give back (`done`) or Can't do it (`failed`), from the viewer or the card.
   * False: this process does not run it. A bridge still starting is stopped
   * once up, and the daemon told then.
   */
  async finish(id: string, result: "done" | "failed"): Promise<boolean> {
    if (this.starting?.id === id) {
      this.starting.cancelled = true;
      this.starting.result ??= result;
      return true;
    }
    const live = this.live;
    if (!live || live.id !== id) return false;
    await this.end(live, result, "finished");
    return true;
  }

  /** The daemon's list of open takeovers changed: one it no longer has stops here, untold. */
  daemonList(open: ReadonlyArray<{ id: string; state: string }>): void {
    const starting = this.starting;
    if (starting && !open.some((t) => t.id === starting.id)) starting.cancelled = true;
    const live = this.live;
    if (!live || live.ending) return;
    if (open.some((t) => t.id === live.id && t.state === "active")) return;
    void this.end(live, "stopped", "closed");
  }

  /** The process is stopping: the bridge goes with it. */
  close(): void {
    if (this.starting) this.starting.cancelled = true;
    const live = this.live;
    if (live) void this.end(live, "stopped", "closed");
  }

  private running(id: string): Live {
    const live = this.live;
    if (!live || live.id !== id || live.ending) throw new WebError(404, "takeover_closed");
    return live;
  }

  private spend(live: Live, token: string): boolean {
    let found: string | undefined;
    for (const key of live.tickets.keys()) if (equal(key, token)) found = key;
    if (!found) return false;
    const until = live.tickets.get(found)!;
    live.tickets.delete(found);
    return until > this.now();
  }

  private fromBridge(live: Live, message: BridgeOutput): void {
    const out = (event: WebTakeoverEvent) => { if (live.viewer) { try { live.viewer.send(event); } catch { /* A closing view. */ } } };
    switch (message.t) {
      case "ready": live.page = { url: shownUrl(message.url), label: message.label, v: message.v }; out({ type: "page", ...live.page }); return;
      case "frame": {
        const width = Number(message.meta?.deviceWidth), height = Number(message.meta?.deviceHeight);
        if (!(width > 0 && height > 0) || typeof message.data !== "string") return;
        live.lastFrame = { type: "frame", seq: message.seq, jpeg: message.data, width, height };
        out(live.lastFrame);
        return;
      }
      case "url": live.page = { url: shownUrl(message.url), label: message.label, v: message.v }; out({ type: "page", ...live.page }); return;
      case "tab": live.page = { url: shownUrl(message.url), label: message.label, v: message.v }; out({ type: "page", ...live.page, opened: message.opened }); return;
      case "hold": {
        const hold: Extract<WebTakeoverEvent, { type: "hold" }> = { type: "hold", url: shownUrl(message.url), origin: String(message.origin).slice(0, 2_048), reason: message.reason, v: message.v, ...(message.from ? { from: shownOrigin(message.from) } : {}) };
        live.hold = hold;
        out(hold);
        return;
      }
      case "resumed": live.hold = undefined; out({ type: "resumed", v: message.v }); return;
      case "visible": out({ type: "visible", visible: message.visible }); return;
      case "dialog": live.dialog = { type: "dialog", kind: message.kind, message: message.message, ...(message.defaultPrompt !== undefined ? { defaultPrompt: message.defaultPrompt } : {}) }; out(live.dialog); return;
      case "dialog-closed": live.dialog = undefined; out({ type: "dialog-closed" }); return;
      default: return;
    }
  }

  private checkDeadlines(live: Live): void {
    if (this.live !== live || live.ending) return;
    const now = this.now();
    if (now - live.lastInputAt >= (this.deps.idleMs ?? TAKEOVER_IDLE_MS) || now - live.startedAt >= (this.deps.maxMs ?? TAKEOVER_ACTIVE_MAX_MS)) {
      void this.end(live, "expired", "timeout");
    }
  }

  /** Stops the bridge, tells the view, and then the daemon. */
  private async end(live: Live, result: HostEnding, reason: string): Promise<void> {
    if (live.ending) return;
    live.ending = true;
    clearInterval(live.timer);
    const viewer = live.viewer;
    live.viewer = undefined;
    const last = await live.bridge.stop().catch(() => ({} as { url?: string; label?: string }));
    if (this.live === live) this.live = undefined;
    if (viewer) { try { viewer.send({ type: "ended", reason }); } catch { /* Gone. */ } viewer.close(); }
    const url = last.url ? shownUrl(last.url) : live.page.url;
    await this.deps.report(live.id, result, url || undefined, last.label ?? live.page.label).catch(() => {});
  }
}

function equal(a: string, b: string): boolean {
  const left = Buffer.from(a), right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
