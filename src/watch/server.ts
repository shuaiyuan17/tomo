import { createServer, type Server, type Socket } from "node:net";
import { chmodSync, existsSync, unlinkSync } from "node:fs";
import { log } from "../logger.js";
import { watchBus, type WatchBus } from "./bus.js";
import type { ClientFrame, ServerFrame, WatchSnapshot } from "./protocol.js";
import type { CompactReservation } from "../lcm/background-gate.js";
import { errorMessage } from "../error-text.js";

/** `text` is still checked where used: `{ kind: "send" }` without it is well-shaped but unusable. */
function isClientFrame(value: unknown): value is ClientFrame {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  return typeof (value as { kind?: unknown }).kind === "string";
}

/** Shape gate for a finish frame's reservation (it comes off the wire). */
function isApproval(value: unknown): value is CompactReservation {
  if (value === null || typeof value !== "object") return false;
  const r = value as { ok?: unknown; key?: unknown; reservationId?: unknown };
  return r.ok === true && (r.key === null || typeof r.key === "string")
    && (r.reservationId === null || typeof r.reservationId === "string");
}

export interface WatchServerDeps {
  /** Built fresh per client connect: vitals and feed backfill. */
  getSnapshot(): WatchSnapshot | Promise<WatchSnapshot>;
  /** Route a chat message typed in the TUI into the owner's dm session. */
  sendChat(text: string): Promise<void>;
  /** Absent: `compact-reserve` is unsupported, which the CLI treats as a refusal. */
  compactGate?: {
    reserve(sdkSessionId: string): CompactReservation;
    finish(reservation: CompactReservation): void;
  };
}

/** The daemon never depends on clients: fire-and-forget writes, a slow reader disconnected, errors close only that socket. */
export class WatchServer {
  private server: Server | null = null;
  private clients = new Set<Socket>();
  private unsubscribe: (() => void) | null = null;

  constructor(
    private readonly socketPath: string,
    private readonly deps: WatchServerDeps,
    private readonly bus: WatchBus = watchBus,
  ) {}

  start(): void {
    // A stale socket file from a crashed daemon blocks listen(); we hold the
    // pid file, so no other daemon can own it.
    try {
      if (existsSync(this.socketPath)) unlinkSync(this.socketPath);
    } catch (err) {
      log.warn({ err, socketPath: this.socketPath }, "Could not remove stale watch socket");
    }

    const server = createServer((socket) => this.handleConnection(socket));
    server.on("error", (err) => {
      log.warn({ err, socketPath: this.socketPath }, "Watch server error");
    });
    server.listen(this.socketPath, () => {
      // Owner-only: the socket carries transcripts and accepts chat sends.
      try {
        chmodSync(this.socketPath, 0o600);
      } catch (err) {
        log.warn({ err }, "Could not chmod watch socket");
      }
      log.info({ socketPath: this.socketPath }, "Watch server listening");
    });
    this.server = server;

    this.unsubscribe = this.bus.subscribe((event) => {
      this.broadcast({ kind: "event", event });
    });
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    for (const socket of this.clients) socket.destroy();
    this.clients.clear();
    this.server?.close();
    this.server = null;
    try {
      if (existsSync(this.socketPath)) unlinkSync(this.socketPath);
    } catch {
      // Best effort; a leftover file is cleaned on next start.
    }
  }

  private handleConnection(socket: Socket): void {
    this.clients.add(socket);
    socket.setEncoding("utf-8");
    socket.on("error", () => socket.destroy());
    socket.on("close", () => this.clients.delete(socket));

    let buffer = "";
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      // Guard against a client streaming garbage without newlines.
      if (buffer.length > 64 * 1024) {
        socket.destroy();
        return;
      }
      let idx: number;
      while ((idx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        // Fire-and-forget off a socket event: nothing else holds the promise,
        // so a rejection must be caught here.
        if (line) {
          this.handleClientLine(socket, line).catch((err) => {
            log.warn({ err }, "Watch client frame handling failed");
          });
        }
      }
    });

    void this.sendSnapshot(socket);
  }

  private async sendSnapshot(socket: Socket): Promise<void> {
    try {
      const snapshot = await this.deps.getSnapshot();
      this.write(socket, { kind: "snapshot", snapshot });
    } catch (err) {
      log.warn({ err }, "Watch snapshot failed");
      socket.destroy();
    }
  }

  private async handleClientLine(socket: Socket, line: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.write(socket, { kind: "send-result", ok: false, error: "invalid frame" });
      return;
    }
    // JSON.parse also accepts `null`, `42`, `[1]` and `"str"`; reading
    // `frame.kind` on null would throw outside the try.
    if (!isClientFrame(parsed)) {
      this.write(socket, { kind: "send-result", ok: false, error: "invalid frame" });
      return;
    }
    const frame: ClientFrame = parsed;

    if (frame.kind === "send" && typeof frame.text === "string" && frame.text.trim()) {
      try {
        await this.deps.sendChat(frame.text);
        this.write(socket, { kind: "send-result", ok: true });
      } catch (err) {
        const msg = errorMessage(err);
        log.warn({ err }, "Watch chat send failed");
        this.write(socket, { kind: "send-result", ok: false, error: msg });
      }
      return;
    }

    // The rollup gate. An approval is not tied to this connection: the CLI
    // may still be rewriting after it drops, so only an explicit finish (or
    // the reservation's own safety timeout) resolves it.
    const gate = this.deps.compactGate;
    if (frame.kind === "compact-reserve" && typeof frame.sdkSessionId === "string" && gate) {
      const reservation = gate.reserve(frame.sdkSessionId);
      this.write(socket, { kind: "compact-reserve", sdkSessionId: frame.sdkSessionId, reservation });
      return;
    }
    if (frame.kind === "compact-finish" && isApproval(frame.reservation) && gate) {
      gate.finish(frame.reservation);
      this.write(socket, { kind: "send-result", ok: true });
      return;
    }

    this.write(socket, { kind: "send-result", ok: false, error: "unsupported frame" });
  }

  private broadcast(frame: ServerFrame): void {
    if (this.clients.size === 0) return;
    const line = JSON.stringify(frame) + "\n";
    for (const socket of this.clients) {
      this.writeLine(socket, line);
    }
  }

  private write(socket: Socket, frame: ServerFrame): void {
    this.writeLine(socket, JSON.stringify(frame) + "\n");
  }

  /** A client that stopped reading would grow daemon memory without bound; it reconnects later. */
  private static readonly MAX_BUFFERED_BYTES = 1024 * 1024;

  private writeLine(socket: Socket, line: string): void {
    if (!socket.writable) return;
    if (socket.writableLength > WatchServer.MAX_BUFFERED_BYTES) {
      // Destroy before logging: log.warn publishes an issue event back into
      // this server's broadcast, which re-enters writeLine on this socket. It
      // must already be unwritable then, or this branch recurses until the
      // stack overflows.
      const buffered = socket.writableLength;
      this.clients.delete(socket);
      socket.destroy();
      log.warn({ buffered }, "Watch client too slow; disconnected it");
      return;
    }
    socket.write(line);
  }
}
