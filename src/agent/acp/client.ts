/**
 * A minimal Agent Client Protocol (ACP) v1 client: newline-delimited
 * JSON-RPC 2.0 over an agent CLI's stdio. Only what the acp backend uses:
 *
 * - out: initialize, session/new, session/resume, session/load,
 *   session/prompt, session/set_config_option, session/cancel (notification);
 * - in: session/update (notification), session/request_permission (request).
 *   Any other request from the agent is answered -32601.
 *
 * No `fs` or `terminal` client capability is declared: the agent uses its
 * own file and shell tools, inside its own sandbox. Incoming messages are
 * checked only for the fields read here; unknown update kinds are passed on
 * untouched (the backend ignores what it does not know).
 *
 * Why not the published SDK: six methods of a frozen wire protocol, against
 * a package that ships breaking majors every few months.
 *
 * The agent runs in its own process group (detached), so `kill()` takes the
 * commands it started with it: an ACP cancel ends the turn but does not stop
 * a shell command already running.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, type Hash } from "node:crypto";
import { z } from "zod";
import { log } from "../../logger.js";
import { normalizeTimeoutMs } from "../turn-timeouts.js";
import { childEnv } from "../../child-env.js";

const ACP_PROTOCOL_VERSION = 1;
/** A line longer than this from the agent ends the connection (a runaway or a wrong program). */
const LINE_MAX = 16 * 1024 * 1024;
/** How much of the agent's stderr is kept for a failure's detail. */
const STDERR_KEEP = 2000;
/** Each setup RPC has a fixed deadline, even while a load replays history. */
const SETUP_TIMEOUT_MS = 60_000;
/** After a broken connection, how long the agent has to end itself and its commands. */
const DISCONNECT_GRACE_MS = 2000;

/** An error response from the agent. */
export class AcpRpcError extends Error {
  constructor(readonly method: string, readonly code: number, message: string, readonly data?: unknown) {
    super(message);
    this.name = "AcpRpcError";
  }
}

/** The agent process ended (or could not start) while a request was waiting. */
export class AcpClosedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AcpClosedError";
  }
}

interface AcpStdioMcpServerSpec {
  name: string;
  command: string;
  args: string[];
  env: Array<{ name: string; value: string }>;
}

const configOptionSchema = z.looseObject({ id: z.string(), currentValue: z.unknown().optional() });
export type AcpConfigOption = z.infer<typeof configOptionSchema>;

const initializeSchema = z.looseObject({
  protocolVersion: z.number(),
  agentCapabilities: z.looseObject({
    loadSession: z.boolean().optional(),
    sessionCapabilities: z.looseObject({
      resume: z.unknown().optional(),
      systemPrompt: z.unknown().optional(),
    }).nullish(),
  }).optional(),
  agentInfo: z.looseObject({ name: z.string().optional(), version: z.string().optional() }).nullish(),
});
export interface AcpAgentInfo {
  protocolVersion: number;
  loadSession: boolean;
  resume: boolean;
  systemPrompt: boolean;
  name?: string;
  version?: string;
}

const setupSchema = z.looseObject({
  sessionId: z.string().optional(),
  configOptions: z.array(z.unknown()).nullish(),
});
const promptSchema = z.looseObject({ stopReason: z.string() });
const permissionSchema = z.looseObject({
  sessionId: z.string(),
  toolCall: z.looseObject({ toolCallId: z.string() }),
  options: z.array(z.looseObject({ optionId: z.string(), kind: z.string(), name: z.string().optional() })),
});
export type AcpPermissionRequest = z.infer<typeof permissionSchema>;
export type AcpPermissionOutcome = { outcome: "cancelled" } | { outcome: "selected"; optionId: string };
const updateSchema = z.looseObject({ sessionId: z.string(), update: z.looseObject({ sessionUpdate: z.string() }) });
export type AcpSessionUpdate = z.infer<typeof updateSchema>["update"];

export interface AcpSpawnSpec {
  command: string;
  args: string[];
  /** Added to the environment it inherits. */
  env: Record<string, string>;
  /** What it inherits; all of this process's when left out. */
  inherit?(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
  cwd: string;
}

export interface AcpHandlers {
  /** `seq`: the order this message arrived in, among every message from the agent (see setConfigOption). */
  onUpdate(sessionId: string, update: AcpSessionUpdate, seq: number): void;
  /** Must resolve: the agent waits for the answer. */
  onPermission(request: AcpPermissionRequest): Promise<AcpPermissionOutcome>;
  /** The process ended (any reason). */
  onExit?(detail: string): void;
}

export interface AcpSessionSetup {
  cwd: string;
  mcpServers: AcpStdioMcpServerSpec[];
  /** Sent only when the agent declared the capability. */
  systemPrompt?: string;
}

interface ToolProgress { status: "pending" | "in_progress" | "done"; output?: string }

const toolText = z.object({ type: z.literal("content"), content: z.object({ type: z.literal("text"), text: z.string().min(1) }) });

// One build can stay in_progress for longer than a prompt's idle limit.
// Keep a fingerprint, not its output: same-size changes count, repeated
// snapshots (even with changing metadata) do not.
function outputFingerprint(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  let hash: Hash | undefined;
  for (const part of content) {
    const block = toolText.safeParse(part);
    if (!block.success) continue;
    hash ??= createHash("sha256");
    hash.update(block.data.content.text);
  }
  return hash?.digest("hex");
}

// Only a prompt can earn more time. Heartbeats, usage reports, replay,
// stderr and repeat status snapshots do not show the turn is advancing.
function madeProgress(update: AcpSessionUpdate, tools: Map<string, ToolProgress>): boolean {
  if (update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk") {
    const content = update.content;
    return !!content && typeof content === "object" && "text" in content && typeof content.text === "string" && content.text.length > 0;
  }
  if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return false;
  const id = update.toolCallId;
  if (typeof id !== "string" || !id) return false;
  const previous = tools.get(id);
  if (previous?.status === "done") return false;
  // ACP updates may omit unchanged fields, including the current status.
  const status = update.status ?? previous?.status;
  if (status === "completed" || status === "failed") {
    tools.set(id, { status: "done" });
  } else if (status === "in_progress") {
    const output = outputFingerprint(update.content);
    if (previous?.status === status && (!output || previous.output === output)) return false;
    tools.set(id, { status, output });
  } else {
    if (previous) return false;
    tools.set(id, { status: "pending" });
  }
  return true;
}

interface Pending {
  method: string;
  timer: NodeJS.Timeout;
  prompt?: { sessionId: string; tools: Map<string, ToolProgress> };
  resolve(value: { result: unknown; seq: number }): void;
  reject(err: Error): void;
}

/** One running agent process and its JSON-RPC connection. */
export class AcpConnection {
  private nextId = 1;
  /** Messages received so far (each one's `seq`). */
  private received = 0;
  private readonly pending = new Map<number, Pending>();
  private buffer = "";
  private stderrTail = "";
  private exited = false;
  /** The transport can fail before the child actually exits. */
  private closed?: string;
  /** The process was sent SIGTERM: not sent again, a second one could cut its own clean-up short. */
  private told = false;
  private readonly exitWaiters: Array<() => void> = [];

  private constructor(private readonly child: ChildProcess, private readonly handlers: AcpHandlers, private readonly promptIdleMs: number) {
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => this.onData(chunk));
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => { this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_KEEP); });
    child.stdin?.on("error", () => this.disconnect("lost stdin"));
    child.stdin?.on("close", () => this.disconnect("closed stdin"));
    child.stdout?.on("error", () => this.disconnect("lost stdout"));
    child.stdout?.on("close", () => this.disconnect("closed stdout"));
    child.stdout?.on("end", () => this.disconnect("ended stdout"));
    child.on("error", (err) => this.onExit(`could not start: ${err.message}`));
    child.on("exit", (code, signal) => this.onExit(signal ? `ended by ${signal}` : `exited with code ${code}`));
  }

  /** Start the agent in its own process group. */
  static start(spec: AcpSpawnSpec, handlers: AcpHandlers, promptIdleMs?: number): AcpConnection {
    const child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: { ...(spec.inherit ? spec.inherit(childEnv()) : childEnv()), ...spec.env },
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
    return new AcpConnection(child, handlers, normalizeTimeoutMs(promptIdleMs));
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  get alive(): boolean {
    return this.closed === undefined;
  }

  /** The last of the agent's stderr (for a failure's detail; may be empty). */
  get stderr(): string {
    return this.stderrTail;
  }

  async initialize(clientVersion: string): Promise<AcpAgentInfo> {
    const raw = await this.request("initialize", {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "tomo", version: clientVersion },
    });
    const r = initializeSchema.parse(raw);
    const caps = r.agentCapabilities;
    const session = caps?.sessionCapabilities ?? undefined;
    return {
      protocolVersion: r.protocolVersion,
      loadSession: caps?.loadSession === true,
      resume: session?.resume !== undefined && session.resume !== null,
      systemPrompt: session?.systemPrompt !== undefined && session.systemPrompt !== null,
      ...(r.agentInfo?.name ? { name: r.agentInfo.name } : {}),
      ...(r.agentInfo?.version ? { version: r.agentInfo.version } : {}),
    };
  }

  async newSession(setup: AcpSessionSetup): Promise<{ sessionId: string; configOptions: AcpConfigOption[] }> {
    const r = setupSchema.parse(await this.request("session/new", setupParams(setup)));
    if (!r.sessionId) throw new AcpRpcError("session/new", -32603, "the agent answered session/new without a session id");
    return { sessionId: r.sessionId, configOptions: options(r.configOptions) };
  }

  /** `session/resume` (no history replayed) or, `load`, `session/load` (history replayed as updates the caller drops). */
  async resumeSession(sessionId: string, setup: AcpSessionSetup, how: "resume" | "load"): Promise<{ configOptions: AcpConfigOption[] }> {
    const r = setupSchema.parse(await this.request(how === "resume" ? "session/resume" : "session/load", { sessionId, ...setupParams(setup) }));
    return { configOptions: options(r.configOptions) };
  }

  /**
   * Set one config option; the agent answers with every option's current
   * value. `seq` is the answer's place among the agent's messages: an update
   * with a higher seq came after it (even if it was handled before the
   * caller's continuation ran).
   */
  async setConfigOption(sessionId: string, configId: string, value: string): Promise<{ options: AcpConfigOption[]; seq: number }> {
    const { result, seq } = await this.requestWithSeq("session/set_config_option", { sessionId, configId, value });
    return { options: options(setupSchema.parse(result).configOptions), seq };
  }

  async prompt(sessionId: string, text: string): Promise<{ stopReason: string; raw: Record<string, unknown> }> {
    const r = promptSchema.parse(await this.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] }));
    return { stopReason: r.stopReason, raw: r };
  }

  cancel(sessionId: string): void {
    this.write({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
  }

  /**
   * End the process group: SIGTERM, then SIGKILL after `graceMs`. Resolves
   * once the process has exited (or right away when it already has).
   */
  async kill(graceMs = 3000): Promise<void> {
    const signal = (sig: NodeJS.Signals) => this.signalGroup(sig);
    // The leader is gone, but a command it started may still run in its group.
    if (this.exited) {
      signal("SIGKILL");
      return;
    }
    const exited = new Promise<void>((resolve) => this.exitWaiters.push(resolve));
    this.tell();
    const timer = setTimeout(() => signal("SIGKILL"), graceMs);
    timer.unref?.();
    await exited;
    clearTimeout(timer);
    // The group may outlive its leader (a command the agent started): make sure.
    signal("SIGKILL");
  }

  private tell(): void {
    if (this.told) return;
    this.told = true;
    this.signalGroup("SIGTERM");
  }

  /** Signal the agent's process group (its commands too); never throws. */
  private signalGroup(sig: NodeJS.Signals): void {
    const pid = this.child.pid;
    try {
      if (pid !== undefined) process.kill(-pid, sig);
      else this.child.kill(sig);
    } catch {
      try { this.child.kill(sig); } catch { /* gone */ }
    }
  }

  private async request(method: string, params: Record<string, unknown>): Promise<unknown> {
    return (await this.requestWithSeq(method, params)).result;
  }

  private requestWithSeq(method: string, params: Record<string, unknown>): Promise<{ result: unknown; seq: number }> {
    if (this.closed !== undefined) return Promise.reject(new AcpClosedError("the agent " + this.closed));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const prompt = method === "session/prompt" && typeof params.sessionId === "string"
        ? { sessionId: params.sessionId, tools: new Map<string, ToolProgress>() } : undefined;
      const timer = setTimeout(() => this.disconnect(method + " timed out"), prompt ? this.promptIdleMs : SETUP_TIMEOUT_MS);
      timer.unref();
      this.pending.set(id, { method, timer, prompt, resolve, reject });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  private write(message: Record<string, unknown>): void {
    if (!this.alive) return;
    if (!this.child.stdin?.writable) return this.disconnect("cannot write to stdin");
    try { this.child.stdin.write(`${JSON.stringify(message)}\n`); } catch { this.disconnect("cannot write to stdin"); }
  }

  private onData(chunk: string): void {
    if (!this.alive) return;
    this.buffer += chunk;
    if (this.buffer.length > LINE_MAX && !this.buffer.includes("\n")) {
      log.warn({ pid: this.child.pid }, "ACP agent sent an over-long line; ending it");
      this.buffer = "";
      void this.kill();
      return;
    }
    let i: number;
    while ((i = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, i).trim();
      this.buffer = this.buffer.slice(i + 1);
      if (line) this.onLine(line);
    }
  }

  private onLine(line: string): void {
    let message: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      message = parsed as Record<string, unknown>;
    } catch {
      return; // not a JSON-RPC line (a stray log line on stdout)
    }
    const seq = ++this.received;
    const id = message.id;
    const method = typeof message.method === "string" ? message.method : undefined;
    if (!method) {
      if (typeof id !== "number") return;
      const p = this.pending.get(id);
      if (!p) return;
      this.pending.delete(id);
      clearTimeout(p.timer);
      const error = message.error as { code?: unknown; message?: unknown; data?: unknown } | undefined;
      if (error && typeof error === "object") {
        p.reject(new AcpRpcError(p.method, typeof error.code === "number" ? error.code : -32603, typeof error.message === "string" ? error.message : "error", error.data));
      } else {
        p.resolve({ result: message.result, seq });
      }
      return;
    }
    if (method === "session/update" && id === undefined) {
      const u = updateSchema.safeParse(message.params);
      if (u.success) {
        for (const p of this.pending.values()) {
          if (p.prompt?.sessionId === u.data.sessionId && madeProgress(u.data.update, p.prompt.tools)) p.timer.refresh();
        }
        try { this.handlers.onUpdate(u.data.sessionId, u.data.update, seq); } catch (err) { log.warn({ err }, "ACP update handler threw"); }
      }
      return;
    }
    if (id === undefined || id === null) return; // another notification: nothing to do
    if (method === "session/request_permission") {
      const p = permissionSchema.safeParse(message.params);
      if (!p.success) {
        this.write({ jsonrpc: "2.0", id, error: { code: -32602, message: "invalid params" } });
        return;
      }
      this.handlers.onPermission(p.data)
        .catch((err: unknown) => {
          log.warn({ err }, "ACP permission handler threw; refusing");
          return { outcome: "cancelled" } as AcpPermissionOutcome;
        })
        .then((outcome) => this.write({ jsonrpc: "2.0", id, result: { outcome } }))
        .catch((err: unknown) => log.warn({ err }, "ACP permission answer could not be sent"));
      return;
    }
    this.write({ jsonrpc: "2.0", id, error: { code: -32601, message: `${method} is not supported by this client` } });
  }

  // A broken pipe need not mean the agent exited. Fail every waiter now
  // and retire the entire group. kill() still waits for the real exit, so
  // the next turn cannot start a replacement alongside the old agent.
  // SIGTERM first: Antigravity runs each command in a process group of its
  // own, which only the agent itself can take down with it.
  private disconnect(detail: string): void {
    if (!this.alive) return;
    this.closed = detail;
    if (this.exited) this.signalGroup("SIGKILL");
    // A kill() under way has its own grace period; this one must not cut it short.
    else if (!this.told) {
      this.tell();
      const timer = setTimeout(() => this.signalGroup("SIGKILL"), DISCONNECT_GRACE_MS);
      timer.unref();
      this.exitWaiters.push(() => { clearTimeout(timer); this.signalGroup("SIGKILL"); });
    }
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new AcpClosedError("the agent " + detail));
    }
    this.pending.clear();
  }

  private onExit(detail: string): void {
    if (this.exited) return;
    this.exited = true;
    this.disconnect(detail);
    for (const w of this.exitWaiters.splice(0)) w();
    try { this.handlers.onExit?.(detail); } catch { /* reported */ }
  }
}

function setupParams(setup: AcpSessionSetup): Record<string, unknown> {
  return {
    cwd: setup.cwd,
    mcpServers: setup.mcpServers,
    ...(setup.systemPrompt ? { systemPrompt: { mode: "append", content: [{ type: "text", text: setup.systemPrompt }] } } : {}),
  };
}

function options(raw: unknown[] | null | undefined): AcpConfigOption[] {
  if (!raw) return [];
  const out: AcpConfigOption[] = [];
  for (const o of raw) {
    const p = configOptionSchema.safeParse(o);
    if (p.success) out.push(p.data);
  }
  return out;
}
