import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { vi } from "vitest";
import { query, type Options, type Query, type SDKMessage, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { dieWithThisProcess } from "./die-with.js";

/**
 * The real CLI the pinned SDK ships, driven through the real SDK, against a
 * local stand-in for the Messages API (docs/cli-contract.md). Nothing reaches
 * a model, the network or anyone's login:
 *
 * - every directory the CLI is given (HOME, CLAUDE_CONFIG_DIR, TMPDIR, the cwd)
 *   is a fresh one under the test's own HOME (tests/setup/isolate-home.ts), and
 *   its env is built whole, never merged with this process's;
 * - the model is `FakeMessagesApi`: each request waits until the test answers
 *   it (or a queued answer takes it), so no step waits on a clock;
 * - HTTP(S)_PROXY points at the same server, which records and refuses any
 *   connection the CLI tries elsewhere (`FakeMessagesApi.escaped`): a probe
 *   that ends with one fails (`closeProbes`).
 *
 * Every CLI started is killed, and every directory removed, by `closeProbes`
 * (each probe file's `afterEach`), also after a timeout; a CLI that outlives a
 * killed test worker is killed by its watcher (die-with.ts).
 */

/** `inputTokens`: the usage the answer reports (default 10). `cut`: the stream is cut after the first block's text, mid-reply. */
interface StreamedReply {
  inputTokens?: number;
  cut?: true;
}

export type ModelReply =
  | ({ text: string } & StreamedReply)
  /** Tool calls, in one answer. */
  | ({ calls: Array<{ name: string; input?: Record<string, unknown>; id?: string }>; text?: string } & StreamedReply)
  /** An HTTP error, as the API sends one: status, JSON body, headers. */
  | { status: number; body: unknown; headers?: Record<string, string> }
  /** The connection dropped before any answer. */
  | { drop: true };

export interface ApiRequest {
  n: number;
  url: string;
  headers: IncomingHttpHeaders;
  body: {
    model: string;
    system?: string | Array<{ type: string; text: string }>;
    messages: Array<{ role: string; content: string | Array<Record<string, unknown>> }>;
    tools?: Array<{ name: string }>;
    max_tokens?: number;
  };
  /** The system prompt as one string. */
  system: string;
  /** Everything sent, as one string, to search for a marker. */
  text: string;
}

/** A request the CLI makes for itself (a title, a summary): it offers no tools. Main-loop requests always offer some. */
const isSideRequest = (body: ApiRequest["body"]): boolean => !body.tools?.length;

export class FakeMessagesApi {
  /** Every main-loop request, in order. */
  readonly requests: ApiRequest[] = [];
  /** Requests the CLI made for itself (no tools offered), answered with a short text at once. */
  readonly side: ApiRequest[] = [];
  /** Connections the CLI tried to anything but this server, through the proxy. */
  readonly escaped: string[] = [];
  /** Requests to this server for anything but the Messages API, answered `{}`: method and path. */
  readonly other: string[] = [];
  private readonly queue: ModelReply[] = [];
  private readonly pending: Array<{ request: ApiRequest; res: ServerResponse }> = [];
  private server: Server | undefined;
  private readonly sockets = new Set<Socket>();
  private ids = 0;
  url = "";

  /** Queue answers for the next main-loop requests. A request with none queued waits for `answer`. */
  reply(...replies: ModelReply[]): void {
    this.queue.push(...replies);
    this.drain();
  }

  /** Answer the oldest request still waiting (waits for one to come). */
  async answer(reply: ModelReply, what = "a model request"): Promise<ApiRequest> {
    await waitFor(what, () => this.pending.length > 0 || this.queue.length > 0, () => this.describe());
    const request = this.pending[0]?.request;
    this.reply(reply);
    return request ?? this.requests.at(-1)!;
  }

  /** Wait until main-loop request `n` (1-based) has come in. */
  async request(n: number): Promise<ApiRequest> {
    await waitFor(`model request ${n}`, () => this.requests.length >= n, () => this.describe());
    return this.requests[n - 1]!;
  }

  /** How many requests are waiting for an answer. */
  get waiting(): number {
    return this.pending.length;
  }

  describe(): string {
    return `${this.requests.length} request(s), ${this.pending.length} waiting, ${this.queue.length} answer(s) queued, ${this.side.length} side request(s)`;
  }

  private drain(): void {
    while (this.pending.length > 0 && this.queue.length > 0) {
      const { request, res } = this.pending.shift()!;
      this.respond(res, request, this.queue.shift()!);
    }
  }

  private respond(res: ServerResponse, request: ApiRequest, reply: ModelReply): void {
    if ("drop" in reply) {
      res.socket?.destroy();
      return;
    }
    if ("status" in reply) {
      res.writeHead(reply.status, { "content-type": "application/json", "request-id": `req_probe_${request.n}`, ...reply.headers });
      res.end(JSON.stringify(reply.body));
      return;
    }
    const n = ++this.ids;
    const send = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    const blocks: Array<{ start: object; delta: object }> = [];
    if ("text" in reply && reply.text !== undefined) blocks.push({ start: { type: "text", text: "" }, delta: { type: "text_delta", text: reply.text } });
    if ("calls" in reply) {
      for (const [i, call] of reply.calls.entries()) {
        blocks.push({
          start: { type: "tool_use", id: call.id ?? `toolu_probe_${n}_${i}`, name: call.name, input: {} },
          delta: { type: "input_json_delta", partial_json: JSON.stringify(call.input ?? {}) },
        });
      }
    }
    res.writeHead(200, { "content-type": "text/event-stream", "request-id": `req_probe_${request.n}` });
    send("message_start", { message: { id: `msg_probe_${n}`, type: "message", role: "assistant", model: request.body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: reply.inputTokens ?? 10, output_tokens: 1 } } });
    for (const [index, block] of blocks.entries()) {
      send("content_block_start", { index, content_block: block.start });
      send("content_block_delta", { index, delta: block.delta });
      if (reply.cut) {
        // Once what was written has gone out, so the CLI has read part of a reply.
        setImmediate(() => res.socket?.destroy());
        return;
      }
      send("content_block_stop", { index });
    }
    send("message_delta", { delta: { stop_reason: "calls" in reply ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } });
    send("message_stop", {});
    res.end();
  }

  async start(): Promise<string> {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const json = (body: object) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
        const url = req.url ?? "";
        // A proxied request for another host arrives with an absolute URL.
        if (/^https?:\/\//.test(url)) {
          this.escaped.push(url);
          res.writeHead(502);
          res.end();
          return;
        }
        if (!url.startsWith("/v1/messages")) {
          this.other.push(`${req.method ?? ""} ${url}`);
          return json({});
        }
        if (url.includes("count_tokens")) return json({ input_tokens: 10 });
        const body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as ApiRequest["body"];
        const system = typeof body.system === "string" ? body.system : (body.system ?? []).map((block) => block.text).join("\n");
        const side = isSideRequest(body);
        const request: ApiRequest = { n: side ? this.side.length + 1 : this.requests.length + 1, url, headers: req.headers, body, system, text: JSON.stringify(body) };
        if (side) {
          this.side.push(request);
          this.respond(res, request, { text: "t" });
          return;
        }
        this.requests.push(request);
        this.pending.push({ request, res });
        // A request the CLI gave up on (an interrupt, a kill) is answered by no one: a queued answer goes to the next.
        res.once("close", () => {
          const at = this.pending.findIndex((p) => p.res === res);
          if (at >= 0) this.pending.splice(at, 1);
        });
        this.drain();
      });
    });
    this.server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
    });
    // HTTPS through the proxy: refused and recorded.
    this.server.on("connect", (req, socket) => {
      this.escaped.push(`CONNECT ${req.url ?? ""}`);
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    });
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this.url;
  }

  async stop(): Promise<void> {
    for (const { res } of this.pending.splice(0)) res.destroy();
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }
}

/** Bounded wait on a condition, never a clock: fails saying what did not happen and what was seen. */
export async function waitFor(what: string, met: () => boolean, seen: () => string, timeout = 20_000): Promise<void> {
  await vi.waitUntil(met, { timeout, interval: 5 }).catch(() => {});
  if (!met()) throw new Error(`the CLI did not get to: ${what} within ${timeout / 1000} s. Seen: ${seen()}`);
}

const cleanups: Array<() => void | Promise<void>> = [];
const children: ChildProcess[] = [];
const running = (child: ChildProcess): boolean => child.pid !== undefined && child.exitCode === null && child.signalCode === null;

/** Kill the CLI and wait until it is gone (Query.close alone leaves a SIGTERM on an unref'd timer). */
async function killed(child: ChildProcess, signal: NodeJS.Signals = "SIGKILL"): Promise<void> {
  if (!running(child)) return;
  let timer: NodeJS.Timeout | undefined;
  const exited = new Promise<void>((resolve, reject) => {
    child.once("exit", () => resolve());
    timer = setTimeout(() => reject(new Error(`the CLI (pid ${child.pid}) did not exit within 5 s of ${signal}`)), 5_000);
  });
  child.kill(signal);
  try {
    await exited;
  } catch (err) {
    if (signal === "SIGKILL") throw err;
    child.kill("SIGKILL");
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** Every step runs whatever the ones before it did; the CLIs still running are an error of their own. Call from `afterEach`. */
export async function closeProbes(): Promise<void> {
  const failed: unknown[] = [];
  for (const cleanup of cleanups.splice(0).reverse()) {
    try { await cleanup(); } catch (err) { failed.push(err); }
  }
  const left = children.splice(0).filter(running);
  for (const child of left) child.kill("SIGKILL");
  if (left.length > 0) failed.push(new Error(`CLIs still running after the test: ${left.map((child) => child.pid).join(", ")}`));
  if (failed.length > 0) throw new AggregateError(failed, `probe cleanup failed: ${failed.map(String).join("; ")}`);
}

/** The tool results the request's last message carries, as text, reminders dropped. */
export function toolResults(request: ApiRequest): Array<{ id: string; text: string; isError: boolean }> {
  const content = request.body.messages.at(-1)?.content;
  if (!Array.isArray(content)) return [];
  return content.filter((block) => block.type === "tool_result").map((block) => {
    const raw = block.content;
    const text = typeof raw === "string" ? raw : Array.isArray(raw) ? (raw as Array<{ text?: string }>).map((part) => part.text ?? "").join("\n") : "";
    return { id: String(block.tool_use_id), text: text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim(), isError: block.is_error === true };
  });
}

/** A CLI process the test started itself: killed by `closeProbes`, and by its watcher if this process dies first. */
export function trackChild<T extends ChildProcess>(child: T): T {
  children.push(child);
  dieWithThisProcess(child);
  cleanups.push(() => killed(child));
  return child;
}

/** A model stand-in for one test, stopped by `closeProbes`; fails the test if the CLI reached for anything else. */
export async function fakeApi(): Promise<FakeMessagesApi> {
  const api = new FakeMessagesApi();
  await api.start();
  cleanups.push(async () => {
    await api.stop();
    if (api.escaped.length > 0) throw new Error(`the CLI tried to reach past the fake API: ${api.escaped.join(", ")}`);
  });
  return api;
}

export interface ProbeDirs {
  root: string;
  home: string;
  /** CLAUDE_CONFIG_DIR: where the CLI keeps sessions (`projects/`), session-env and its own files. */
  config: string;
  tmp: string;
  cwd: string;
}

/**
 * Fresh directories, removed by `closeProbes`. Under the test's own HOME, not
 * the temp dir: the CLI decides some things (its `rm` stand-in) by whether its
 * config dir is in a temp directory, and Tomo's is not.
 */
export function probeDirs(cwd?: string): ProbeDirs {
  const root = realpathSync.native(mkdtempSync(join(homedir(), "cli-probe-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const dirs = { root, home: join(root, "home"), config: join(root, "home", ".claude"), tmp: join(root, "tmp"), cwd: cwd ?? join(root, "cwd") };
  for (const dir of [dirs.home, dirs.config, dirs.tmp, dirs.cwd]) mkdirSync(dir, { recursive: true });
  return dirs;
}

/** The env a probe's CLI runs with: nothing of this machine's, only what is named here, plus `extra`. */
export function probeEnv(dirs: ProbeDirs, api: FakeMessagesApi, extra: Record<string, string | undefined> = {}): Record<string, string> {
  const env: Record<string, string | undefined> = {
    // CLAUDE_CODE_TMPDIR: without it the CLI keeps task output under /tmp/claude-<uid>, outside the probe's dirs, where nothing removes it.
    HOME: dirs.home, CLAUDE_CONFIG_DIR: dirs.config, TMPDIR: dirs.tmp, CLAUDE_CODE_TMPDIR: dirs.tmp,
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "en_US.UTF-8", TZ: "UTC",
    ANTHROPIC_API_KEY: "sk-ant-probe-not-a-key", ANTHROPIC_BASE_URL: api.url,
    HTTPS_PROXY: api.url, HTTP_PROXY: api.url, https_proxy: api.url, http_proxy: api.url, NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    ...extra,
  };
  return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined));
}

/**
 * What Tomo's options add to the CLI's env (`buildSdkEnv` spreads this
 * process's env and sets its own on top): the keys whose value is not this
 * process's. Credentials are never among them here (no auth is configured).
 */
export function tomoEnvDelta(env: NodeJS.ProcessEnv | undefined): Record<string, string> {
  if (!env) return {};
  const credentials = /^(ANTHROPIC_|CLAUDE_CODE_OAUTH|CLAUDE_CONFIG_DIR$|HOME$|PATH$|TMPDIR$)/;
  return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined && process.env[entry[0]] !== entry[1] && !credentials.test(entry[0])));
}

export interface ProbeSession {
  q: Query;
  frames: SDKMessage[];
  child: () => ChildProcess;
  /** The executable the SDK spawned. */
  command: () => string;
  dirs: ProbeDirs;
  /** Send a user message over stdin (streaming input). */
  send(text: string, extra?: Partial<SDKUserMessage>): string;
  /** Wait until the CLI has read every message sent so far (it reads stdin in order: a control answer after them proves it). */
  read(): Promise<void>;
  /** Wait for a frame; fails saying which frames came. */
  frame<T extends SDKMessage>(what: string, met: (frame: SDKMessage) => frame is T, after?: number): Promise<T>;
  frame(what: string, met: (frame: SDKMessage) => boolean, after?: number): Promise<SDKMessage>;
  /** Results seen so far. */
  results(): Array<Extract<SDKMessage, { type: "result" }>>;
  /** The session id the CLI reported (system/init). */
  sessionId(): string | undefined;
  /** The session file the CLI writes, and its records (none: []). */
  sessionFile(): string;
  records(): Array<Record<string, unknown>>;
  /** Kill the CLI with `signal` and wait for it to be gone. */
  kill(signal?: NodeJS.Signals): Promise<void>;
  /** The stream's end or error, once it came. */
  ended(): { error?: unknown } | undefined;
  /** A short trace of the frames, for failure messages. */
  trace(): string;
}

/** The folder the CLI keeps `cwd`'s sessions in, under its config dir: as Tomo names it (runtime-paths.ts). */
function projectDir(dirs: ProbeDirs, cwd = dirs.cwd): string {
  return join(dirs.config, "projects", realpathSync.native(cwd).replace(/[^a-zA-Z0-9]/g, "-"));
}

/** A frame in a few words, for a failure message. */
function frameLabel(frame: SDKMessage): string {
  const f = frame as Record<string, unknown> & { message?: { content?: unknown } };
  const content = Array.isArray(f.message?.content) ? (f.message.content as Array<{ type: string; name?: string }>).map((block) => block.name ? `${block.type}:${block.name}` : block.type).join(",") : "";
  return [f.type, f.subtype, content].filter(Boolean).join("/");
}

/**
 * Open a real CLI session with `options` (cwd, env and the spawner are the
 * probe's own unless given). With `prompt` a string, a one-shot query; else a
 * stream the test feeds with `send`.
 */
export function openCli(api: FakeMessagesApi, options: Partial<Options> & { dirs?: ProbeDirs; prompt?: string; env?: Record<string, string> } = {}): ProbeSession {
  const { dirs: givenDirs, prompt: oneShot, ...rest } = options;
  const dirs = givenDirs ?? probeDirs();
  const frames: SDKMessage[] = [];
  const outbox: SDKUserMessage[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
  let child: ChildProcess | undefined;
  let spawnedCommand: string | undefined;
  let ended: { error?: unknown } | undefined;
  let sent = 0;
  let written = 0;
  async function* input(): AsyncGenerator<SDKUserMessage> {
    while (!closed) {
      while (outbox.length === 0 && !closed) await new Promise<void>((resolve) => { wake = resolve; });
      const next = outbox.shift();
      if (next) {
        yield next;
        written++;
      }
    }
  }
  const q = query({
    prompt: oneShot ?? input(),
    options: {
      model: "claude-sonnet-4-6",
      settingSources: [],
      ...rest,
      cwd: rest.cwd ?? dirs.cwd,
      env: rest.env ?? probeEnv(dirs, api),
      spawnClaudeCodeProcess: ({ command, args, cwd, env, signal }) => {
        spawnedCommand = command;
        const spawned = trackChild(rest.spawnClaudeCodeProcess
          ? rest.spawnClaudeCodeProcess({ command, args, cwd, env, signal }) as ChildProcessWithoutNullStreams
          : spawn(command, args, { cwd, env, signal, stdio: ["pipe", "pipe", "pipe"] }));
        // Read and dropped: a full stderr pipe would stall the CLI.
        spawned.stderr.on("data", () => {});
        child = spawned;
        return spawned;
      },
    },
  });
  cleanups.push(() => { closed = true; wake?.(); q.close(); });
  void (async () => {
    for await (const frame of q) frames.push(frame);
    ended = {};
  })().catch((error: unknown) => { ended = { error }; });

  const trace = () => `[${frames.map(frameLabel).join(" ")}]${ended?.error ? ` then ${String(ended.error)}` : ended ? " then end" : ""}; api: ${api.describe()}`;
  const sessionId = () => (frames.find((frame) => frame.type === "system" && frame.subtype === "init") as { session_id?: string } | undefined)?.session_id;
  const sessionFile = () => join(projectDir(dirs, rest.cwd ?? dirs.cwd), `${sessionId() ?? rest.resume ?? rest.sessionId ?? "unknown"}.jsonl`);
  return {
    q, frames, dirs,
    child: () => {
      if (!child) throw new Error("the CLI was not spawned yet");
      return child;
    },
    command: () => {
      if (!spawnedCommand) throw new Error("the CLI was not spawned yet");
      return spawnedCommand;
    },
    send(text, extra = {}) {
      const uuid = randomUUID();
      outbox.push({ type: "user", uuid, parent_tool_use_id: null, message: { role: "user", content: [{ type: "text", text }] }, ...extra } as SDKUserMessage);
      sent++;
      wake?.();
      return uuid;
    },
    async read() {
      await waitFor("reading the messages sent", () => written >= sent || ended !== undefined, trace);
      await q.mcpServerStatus();
    },
    async frame(what: string, met: (frame: SDKMessage) => boolean, after = 0) {
      let found: SDKMessage | undefined;
      await waitFor(what, () => (found = frames.slice(after).find(met)) !== undefined || ended !== undefined, trace);
      if (!found) throw new Error(`the CLI did not get to: ${what}. Seen: ${trace()}`, { cause: ended?.error });
      return found;
    },
    results: () => frames.filter((frame): frame is Extract<SDKMessage, { type: "result" }> => frame.type === "result"),
    sessionId,
    sessionFile,
    records: () => {
      const file = sessionFile();
      if (!existsSync(file)) return [];
      return readFileSync(file, "utf-8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
    },
    async kill(signal = "SIGKILL") {
      if (child) await killed(child, signal);
    },
    ended: () => ended,
    trace,
  } as ProbeSession;
}
