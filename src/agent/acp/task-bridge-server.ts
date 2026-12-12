/**
 * The daemon side of `tomo task-bridge`: one unix socket per task whose
 * turns run in another vendor's agent CLI (the ACP backend). The CLI starts
 * `tomo task-bridge` as a stdio MCP server; that process forwards every
 * tools/list and tools/call here, and the task's `task_*` tools run in this
 * process against the same SubsessionService a local task uses — the same
 * tool objects (buildTaskSelfTools), validated and run like a cloud task's
 * (customToolsFrom / runTaskTool). The other side only sees names,
 * descriptions and schemas.
 *
 * Fenced to one task: the socket lives in a 0700 directory, is itself 0600,
 * and every request must carry that task's random token. A task's socket
 * serves only its own key's tools, so a token can never reach another task.
 */
import { createServer, type Server, type Socket } from "node:net";
import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { log } from "../../logger.js";
import { errorMessage } from "../../error-text.js";
import { customToolsFrom, runTaskTool, type TaskToolDefinition } from "../managed/tools.js";
import { TASK_SOCKET_ENV, TASK_TOKEN_ENV, type BridgeRequest, type BridgeResponse, type BridgeTool } from "./task-bridge-protocol.js";

/** macOS caps a unix socket path at 104 bytes (sun_path), NUL included. */
const SOCKET_PATH_MAX = 103;
/** A line longer than this from the bridge is refused and the connection dropped. */
const LINE_MAX = 4 * 1024 * 1024;

/** An ACP stdio MCP server entry (`session/new.mcpServers[]`). */
export interface AcpStdioMcpServer {
  name: string;
  /** Absolute path: ACP requires one. */
  command: string;
  args: string[];
  env: Array<{ name: string; value: string }>;
}

export interface OpenTaskBridge {
  /**
   * What to pass in `session/new` (and `session/resume`) for this task. Its
   * name is fresh for every open (`tomo_<random>`): a permission request
   * naming it can only be about this bridge, never a server of the agent's
   * own configuration.
   */
  mcpServer: AcpStdioMcpServer;
  /** The names of the tools this bridge serves (the only calls the fence lets through). */
  toolNames: readonly string[];
  /** The socket's path (logs, tests). */
  socketPath: string;
  /** Stop listening, drop the bridge's connections, delete the socket file. */
  close(): Promise<void>;
}

export interface TaskBridgeHostDeps {
  /** Where sockets go; created 0700. Keep it short (the socket path limit). */
  runDir: string;
  /** The task's own tools (buildTaskSelfTools for its key, local flavour). */
  tools(key: string): readonly TaskToolDefinition[];
  /** A tool call ran: counts toward the task's turn (SubsessionService.noteToolUse). */
  noteToolUse?(key: string): void;
  /** How to start `tomo task-bridge` (default: this Node and the built CLI entry). */
  command?: { command: string; args: string[] };
  /** The prefix of the MCP server's name on the other side (a random suffix is added per open). */
  serverName?: string;
}

/** The prefix of the server name the ACP backend registers the bridge under (`tomo_<random>`). */
export const TASK_BRIDGE_SERVER_NAME = "tomo";

/** How this install starts `tomo task-bridge`: this Node, the CLI entry beside this module. */
export function defaultBridgeCommand(): { command: string; args: string[] } {
  const entry = fileURLToPath(new URL("../../cli.js", import.meta.url));
  // Under tsx (development) the entry is a .ts file: keep the loader flags.
  const ts = import.meta.url.endsWith(".ts");
  return { command: process.execPath, args: [...(ts ? process.execArgv : []), ts ? entry.replace(/\.js$/, ".ts") : entry, "task-bridge"] };
}

/** The socket file name for a task key (`task:s12` → `task-s12.sock`). */
export function socketNameFor(key: string): string {
  return `${key.replace(/[^A-Za-z0-9_-]/g, "-")}.sock`;
}

function sameToken(given: unknown, expected: Buffer): boolean {
  if (typeof given !== "string") return false;
  const g = Buffer.from(given);
  return g.length === expected.length && timingSafeEqual(g, expected);
}

/** Opens and closes the per-task bridge sockets. One open bridge per task key. */
export class TaskBridgeHost {
  private readonly open = new Map<string, OpenTaskBridge>();
  /** Per key, the last open still in progress: opens of one key run one after another. */
  private readonly opening = new Map<string, Promise<unknown>>();

  constructor(private readonly deps: TaskBridgeHostDeps) {}

  /** The open bridge of a task, if any. */
  get(key: string): OpenTaskBridge | undefined {
    return this.open.get(key);
  }

  /**
   * Open the task's socket with a fresh token. A bridge already open for
   * the key is closed first: its token stops working.
   */
  openFor(key: string): Promise<OpenTaskBridge> {
    // Two opens at once would both listen on the path, and the one the map
    // lost could never be closed: each waits for the one before.
    const before = this.opening.get(key) ?? Promise.resolve();
    const next = before.catch(() => undefined).then(() => this.openNow(key));
    this.opening.set(key, next);
    void next.catch(() => undefined).finally(() => { if (this.opening.get(key) === next) this.opening.delete(key); });
    return next;
  }

  private async openNow(key: string): Promise<OpenTaskBridge> {
    await this.open.get(key)?.close();
    mkdirSync(this.deps.runDir, { recursive: true, mode: 0o700 });
    chmodSync(this.deps.runDir, 0o700);
    const socketPath = join(this.deps.runDir, socketNameFor(key));
    if (Buffer.byteLength(socketPath) > SOCKET_PATH_MAX) throw new Error(`task bridge socket path is too long (${socketPath})`);
    // A stale file from a crashed daemon blocks listen(). Only this process
    // hands out these names, so one left behind is never live.
    rmSync(socketPath, { force: true });
    const token = randomBytes(32).toString("hex");
    const expected = Buffer.from(token);
    const sockets = new Set<Socket>();
    const server: Server = createServer((socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      this.serve(key, socket, expected);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => { server.off("error", reject); resolve(); });
    });
    server.on("error", (err) => log.warn({ err, key }, "Task bridge socket error"));
    try {
      chmodSync(socketPath, 0o600);
    } catch (err) {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(socketPath, { force: true });
      throw err;
    }
    const { command, args } = this.deps.command ?? defaultBridgeCommand();
    let closing: Promise<void> | undefined;
    const bridge: OpenTaskBridge = {
      socketPath,
      toolNames: this.deps.tools(key).map((t) => t.name),
      mcpServer: {
        // Letters, digits and "_" only: every agent takes that as a server name.
        name: `${this.deps.serverName ?? TASK_BRIDGE_SERVER_NAME}_${randomBytes(6).toString("hex")}`,
        command,
        args,
        env: [{ name: TASK_SOCKET_ENV, value: socketPath }, { name: TASK_TOKEN_ENV, value: token }],
      },
      // One close, however often asked. The bridge stays in the map until the
      // file is gone, so an open of the same key waits for it (openNow) and
      // this close can never unlink the next bridge's socket.
      close: () => {
        closing ??= (async () => {
          for (const s of sockets) s.destroy();
          await new Promise<void>((resolve) => server.close(() => resolve()));
          rmSync(socketPath, { force: true });
          if (this.open.get(key) === bridge) this.open.delete(key);
        })();
        return closing;
      },
    };
    this.open.set(key, bridge);
    return bridge;
  }

  /** Close every open bridge (daemon shutdown). */
  async closeAll(): Promise<void> {
    await Promise.all([...this.opening.values()].map((p) => p.catch(() => undefined)));
    await Promise.all([...this.open.values()].map((b) => b.close()));
  }

  private serve(key: string, socket: Socket, expected: Buffer): void {
    let buf = "";
    socket.setEncoding("utf8");
    socket.on("error", () => socket.destroy());
    socket.on("data", (chunk: string) => {
      buf += chunk;
      if (buf.length > LINE_MAX) { socket.destroy(); return; }
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.trim()) void this.handleLine(key, socket, expected, line);
      }
    });
  }

  private async handleLine(key: string, socket: Socket, expected: Buffer, line: string): Promise<void> {
    let parsed: unknown;
    try { parsed = JSON.parse(line); } catch { socket.destroy(); return; }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) { socket.destroy(); return; }
    const req = parsed as Partial<BridgeRequest> & { id?: unknown };
    const id = typeof req.id === "number" ? req.id : -1;
    const reply = (r: BridgeResponse) => { if (!socket.destroyed) socket.write(`${JSON.stringify(r)}\n`); };
    if (!sameToken(req.token, expected)) {
      log.warn({ key }, "Task bridge: a request with a wrong token was refused");
      reply({ id, ok: false, error: "unauthorized" });
      socket.end();
      return;
    }
    try {
      if (req.op === "list") {
        reply({ id, ok: true, tools: this.listTools(key) });
      } else if (req.op === "call" && typeof req.name === "string") {
        this.deps.noteToolUse?.(key);
        const result = await runTaskTool(this.deps.tools(key), req.name, req.input);
        reply({ id, ok: true, text: result.text, ...(result.isError ? { isError: true } : {}) });
      } else {
        reply({ id, ok: false, error: "unknown request" });
      }
    } catch (err) {
      reply({ id, ok: false, error: errorMessage(err) });
    }
  }

  private listTools(key: string): BridgeTool[] {
    return customToolsFrom(this.deps.tools(key)).map((t) => ({
      name: t.name,
      description: t.description ?? "",
      inputSchema: t.input_schema as Record<string, unknown>,
    }));
  }
}
