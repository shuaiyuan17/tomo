/**
 * `tomo task-bridge`: the stdio MCP server another vendor's agent CLI starts
 * for a task (the ACP backend passes it in `session/new`). It has no logic
 * of its own: tools/list and tools/call go to the daemon's socket for that
 * task (TOMO_TASK_SOCKET, with TOMO_TASK_TOKEN), where the task's tools run.
 *
 * Loaded straight from cli.ts, before the rest of the CLI: it imports node
 * built-ins and the wire types only, starts fast, and writes nothing to
 * stdout but MCP. It exits when stdin closes.
 */
import { connect, type Socket } from "node:net";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { TASK_SOCKET_ENV, TASK_TOKEN_ENV, type BridgeRequest, type BridgeResponse } from "../agent/acp/task-bridge-protocol.js";

/** MCP protocol versions this server speaks; the client's is echoed when it is one of them. */
export const MCP_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

/** After stdin ends, how long calls still in flight may take before they are failed. */
export const DRAIN_MS = 10_000;

type JsonRpcId = string | number;
interface JsonRpcMessage { jsonrpc?: string; id?: JsonRpcId; method?: string; params?: Record<string, unknown> }

/** The daemon connection: one socket, requests matched to answers by id. */
class DaemonLink {
  private socket?: Socket;
  private connecting?: Promise<Socket>;
  /** The socket whose connect has not completed yet. */
  private dialing?: Socket;
  private nextId = 1;
  private readonly pending = new Map<number, (r: BridgeResponse) => void>();

  constructor(private readonly socketPath: string, private readonly token: string) {}

  private connect(): Promise<Socket> {
    if (this.socket && !this.socket.destroyed) return Promise.resolve(this.socket);
    this.connecting ??= new Promise<Socket>((resolve, reject) => {
      const s = connect(this.socketPath);
      this.dialing = s;
      let buf = "";
      s.setEncoding("utf8");
      s.once("connect", () => { this.socket = s; this.dialing = undefined; this.connecting = undefined; resolve(s); });
      s.once("error", (err) => { this.dialing = undefined; this.connecting = undefined; reject(err); });
      s.on("data", (chunk: string) => {
        buf += chunk;
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          try {
            const r = JSON.parse(line) as BridgeResponse;
            this.pending.get(r.id)?.(r);
            this.pending.delete(r.id);
          } catch { /* not ours */ }
        }
      });
      s.on("close", () => {
        this.socket = undefined;
        for (const done of this.pending.values()) done({ id: -1, ok: false, error: "Tomo closed the connection" });
        this.pending.clear();
      });
    });
    return this.connecting;
  }

  async request(req: { op: "list" } | { op: "call"; name: string; input: unknown }): Promise<BridgeResponse> {
    const id = this.nextId++;
    let s: Socket;
    try { s = await this.connect(); } catch (err) {
      return { id, ok: false, error: `Tomo is not reachable (${err instanceof Error ? err.message : String(err)})` };
    }
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      s.write(`${JSON.stringify({ ...req, id, token: this.token } as BridgeRequest)}\n`);
    });
  }

  close(): void {
    // A connect still pending fails its waiting request (an error, not a
    // plain destroy: that would leave the connect promise unsettled).
    this.dialing?.destroy(new Error("the bridge is shutting down"));
    this.socket?.destroy();
    for (const done of this.pending.values()) done({ id: -1, ok: false, error: "the bridge is shutting down" });
    this.pending.clear();
  }
}

/**
 * Serve MCP on `input`/`output` until `input` ends, forwarding to the
 * daemon socket. Resolves when input has ended and every answer is written.
 */
export async function runTaskBridge(io: { input: Readable; output: Writable; env: NodeJS.ProcessEnv; drainMs?: number }): Promise<void> {
  const socketPath = io.env[TASK_SOCKET_ENV];
  const token = io.env[TASK_TOKEN_ENV];
  const link = socketPath && token ? new DaemonLink(socketPath, token) : undefined;
  const send = (m: Record<string, unknown>) => { io.output.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`); };
  const fail = (id: JsonRpcId, code: number, message: string) => send({ id, error: { code, message } });
  const notConfigured = `tomo task-bridge is not configured (${TASK_SOCKET_ENV} and ${TASK_TOKEN_ENV} must be set)`;
  const inflight = new Set<Promise<void>>();

  const handle = async (m: JsonRpcMessage): Promise<void> => {
    const id = m.id;
    if (id === undefined || id === null) return; // a notification (notifications/initialized and the like)
    switch (m.method) {
      case "initialize": {
        const asked = typeof m.params?.protocolVersion === "string" ? m.params.protocolVersion : undefined;
        const protocolVersion = asked && MCP_PROTOCOL_VERSIONS.includes(asked) ? asked : MCP_PROTOCOL_VERSIONS[0];
        return send({ id, result: { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "tomo", version: "1" } } });
      }
      case "ping":
        return send({ id, result: {} });
      case "tools/list": {
        if (!link) return fail(id, -32603, notConfigured);
        const r = await link.request({ op: "list" });
        if (!r.ok) return fail(id, -32603, r.error);
        return send({ id, result: { tools: "tools" in r ? r.tools : [] } });
      }
      case "tools/call": {
        const name = m.params?.name;
        if (typeof name !== "string") return fail(id, -32602, "tools/call needs a tool name");
        if (!link) return send({ id, result: { content: [{ type: "text", text: notConfigured }], isError: true } });
        const r = await link.request({ op: "call", name, input: m.params?.arguments ?? {} });
        if (!r.ok) return send({ id, result: { content: [{ type: "text", text: `${name} failed: ${r.error}` }], isError: true } });
        const text = "text" in r ? r.text : "";
        return send({ id, result: { content: [{ type: "text", text }], ...("isError" in r && r.isError ? { isError: true } : {}) } });
      }
      default:
        return fail(id, -32601, `method not found: ${m.method ?? "(none)"}`);
    }
  };

  const lines = createInterface({ input: io.input, crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    let m: JsonRpcMessage;
    try { m = JSON.parse(line) as JsonRpcMessage; } catch {
      send({ id: null, error: { code: -32700, message: "parse error" } });
      continue;
    }
    const p = handle(m).catch((err: unknown) => {
      if (m.id !== undefined) fail(m.id, -32603, err instanceof Error ? err.message : String(err));
    });
    inflight.add(p);
    void p.finally(() => inflight.delete(p));
  }
  // Input is over: answer what is in flight, but not forever. Closing the
  // link fails whatever Tomo has not answered by then.
  let grace: NodeJS.Timeout | undefined;
  await Promise.race([Promise.all(inflight), new Promise<void>((resolve) => { grace = setTimeout(resolve, io.drainMs ?? DRAIN_MS); })]);
  clearTimeout(grace);
  link?.close();
  await Promise.all(inflight);
}

/**
 * The `tomo task-bridge` process: serve on stdio. Once stdin closes and the
 * socket is gone nothing holds the event loop, so Node exits by itself,
 * after stdout has flushed (process.exit could cut a pending answer).
 */
export async function taskBridgeMain(): Promise<void> {
  await runTaskBridge({ input: process.stdin, output: process.stdout, env: process.env });
  process.exitCode = 0;
}
