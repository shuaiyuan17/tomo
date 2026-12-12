import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { connect } from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { PassThrough } from "node:stream";
import { z } from "zod";
import { TaskBridgeHost, defaultBridgeCommand, type OpenTaskBridge } from "../src/agent/acp/task-bridge-server.js";
import { TASK_SOCKET_ENV, TASK_TOKEN_ENV } from "../src/agent/acp/task-bridge-protocol.js";
import { runTaskBridge, MCP_PROTOCOL_VERSIONS } from "../src/cli/task-bridge.js";
import type { TaskToolDefinition } from "../src/agent/managed/tools.js";

interface Call { key: string; tool: string; args: unknown }

let dir: string;
let calls: Call[];
let noted: string[];
let host: TaskBridgeHost;
/** A handler that never answers, for the drain test. */
let hang = false;

/** Each key gets its own tools, whose handler records which key ran it. */
function toolsFor(key: string): TaskToolDefinition[] {
  const make = (name: string, shape: Record<string, z.ZodType>): TaskToolDefinition => ({
    name,
    description: `${name} for ${key}`,
    inputSchema: shape,
    handler: (async (args: unknown) => {
      calls.push({ key, tool: name, args });
      if (hang) await new Promise(() => undefined);
      return { content: [{ type: "text", text: `${name} done for ${key}` }] };
    }) as TaskToolDefinition["handler"],
  });
  return [make("task_update", { line: z.string() }), make("task_finish", { report: z.string() })];
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tb-"));
  calls = [];
  noted = [];
  hang = false;
  host = new TaskBridgeHost({
    runDir: join(dir, "run"),
    tools: toolsFor,
    noteToolUse: (key) => noted.push(key),
    command: { command: "/usr/bin/true", args: ["task-bridge"] },
  });
});

afterEach(async () => {
  await host.closeAll();
  rmSync(dir, { recursive: true, force: true });
});

function envOf(bridge: OpenTaskBridge): NodeJS.ProcessEnv {
  return Object.fromEntries(bridge.mcpServer.env.map((e) => [e.name, e.value]));
}

/** Drive the stdio MCP loop with in-memory streams; returns the answers by id. */
async function mcp(env: NodeJS.ProcessEnv, messages: object[], drainMs?: number): Promise<Map<unknown, Record<string, unknown>>> {
  const input = new PassThrough();
  const output = new PassThrough();
  let out = "";
  output.on("data", (d: Buffer) => { out += d.toString(); });
  const done = runTaskBridge({ input, output, env, ...(drainMs !== undefined ? { drainMs } : {}) });
  for (const m of messages) input.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
  input.end();
  await done;
  const answers = new Map<unknown, Record<string, unknown>>();
  for (const line of out.split("\n").filter(Boolean)) {
    const m = JSON.parse(line) as Record<string, unknown>;
    answers.set(m.id, m);
  }
  return answers;
}

/** One raw request on the socket, as a bridge would send it. */
function raw(socketPath: string, req: object): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const s = connect(socketPath);
    let buf = "";
    s.on("data", (d) => {
      buf += d.toString();
      const nl = buf.indexOf("\n");
      if (nl >= 0) { s.destroy(); resolve(JSON.parse(buf.slice(0, nl)) as Record<string, unknown>); }
    });
    s.on("error", reject);
    s.write(`${JSON.stringify(req)}\n`);
  });
}

describe("task bridge host", () => {
  it("opens a 0600 socket in a 0700 directory and hands out an ACP stdio server spec", async () => {
    const bridge = await host.openFor("task:s1");
    expect(statSync(bridge.socketPath).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "run")).mode & 0o777).toBe(0o700);
    expect(bridge.mcpServer).toMatchObject({ command: "/usr/bin/true", args: ["task-bridge"] });
    // A fresh server name per open, so a permission request naming it can only be about this bridge.
    expect(bridge.mcpServer.name).toMatch(/^tomo_[0-9a-f]{12}$/);
    const again = await host.openFor("task:s1");
    expect(again.mcpServer.name).not.toBe(bridge.mcpServer.name);
    expect(again.toolNames).toEqual(toolsFor("task:s1").map((t) => t.name));
    const env = envOf(bridge);
    expect(env[TASK_SOCKET_ENV]).toBe(bridge.socketPath);
    expect(env[TASK_TOKEN_ENV]).toMatch(/^[0-9a-f]{64}$/);
  });

  it("deletes the socket on close", async () => {
    const bridge = await host.openFor("task:s1");
    await bridge.close();
    expect(existsSync(bridge.socketPath)).toBe(false);
    expect(host.get("task:s1")).toBeUndefined();
  });

  it("refuses a request with a wrong token and runs nothing", async () => {
    const bridge = await host.openFor("task:s1");
    const answer = await raw(bridge.socketPath, { id: 1, token: "nope", op: "call", name: "task_update", input: { line: "x" } });
    expect(answer).toMatchObject({ ok: false, error: "unauthorized" });
    expect(calls).toEqual([]);
    expect(noted).toEqual([]);
  });

  it("never lets one task's token reach another task", async () => {
    const a = await host.openFor("task:s1");
    const b = await host.openFor("task:s2");
    const answer = await raw(b.socketPath, { id: 1, token: envOf(a)[TASK_TOKEN_ENV], op: "call", name: "task_update", input: { line: "x" } });
    expect(answer).toMatchObject({ ok: false, error: "unauthorized" });
    // With its own token, B's socket runs B's tools only.
    const own = await raw(b.socketPath, { id: 2, token: envOf(b)[TASK_TOKEN_ENV], op: "call", name: "task_update", input: { line: "x" } });
    expect(own).toMatchObject({ ok: true, text: "task_update done for task:s2" });
    expect(calls.map((c) => c.key)).toEqual(["task:s2"]);
  });

  it("a reopened bridge gets a new token; the old one stops working", async () => {
    const first = await host.openFor("task:s1");
    const oldToken = envOf(first)[TASK_TOKEN_ENV];
    const second = await host.openFor("task:s1");
    expect(envOf(second)[TASK_TOKEN_ENV]).not.toBe(oldToken);
    const answer = await raw(second.socketPath, { id: 1, token: oldToken, op: "list" });
    expect(answer).toMatchObject({ ok: false, error: "unauthorized" });
  });

  it("opens of one key run one after another: the earlier bridge and its connections are closed", async () => {
    const first = await host.openFor("task:s1");
    const conn = connect(first.socketPath);
    await new Promise((resolve) => conn.once("connect", resolve));
    const closed = new Promise((resolve) => conn.once("close", resolve));
    const [a, b] = await Promise.all([host.openFor("task:s1"), host.openFor("task:s1")]);
    await closed;
    expect(host.get("task:s1")).toBe(b);
    const stale = await raw(b.socketPath, { id: 1, token: envOf(a)[TASK_TOKEN_ENV], op: "list" });
    expect(stale).toMatchObject({ ok: false, error: "unauthorized" });
    await host.closeAll();
    expect(existsSync(b.socketPath)).toBe(false);
  });

  it("a close and an open of the same key at once: the new bridge keeps its socket", async () => {
    const first = await host.openFor("task:s1");
    const conn = connect(first.socketPath);
    await new Promise((resolve) => conn.once("connect", resolve));
    const [, next] = await Promise.all([first.close(), host.openFor("task:s1")]);
    expect(existsSync(next.socketPath)).toBe(true);
    const answer = await raw(next.socketPath, { id: 1, token: envOf(next)[TASK_TOKEN_ENV], op: "list" });
    expect(answer).toMatchObject({ ok: true });
  });

  it("drops a connection that sends something other than a request object, and keeps serving", async () => {
    const bridge = await host.openFor("task:s1");
    const conn = connect(bridge.socketPath);
    const closed = new Promise((resolve) => conn.once("close", resolve));
    conn.write("null\n");
    await closed;
    const answer = await raw(bridge.socketPath, { id: 1, token: envOf(bridge)[TASK_TOKEN_ENV], op: "list" });
    expect(answer).toMatchObject({ ok: true });
  });

  it("the default command is this Node and an absolute CLI entry", () => {
    const { command, args } = defaultBridgeCommand();
    expect(command).toBe(process.execPath);
    expect(args.at(-1)).toBe("task-bridge");
    const entry = args.at(-2) ?? "";
    expect(isAbsolute(entry)).toBe(true);
    expect(entry).toMatch(/cli\.(js|ts)$/);
  });
});

describe("tomo task-bridge (stdio MCP)", () => {
  it("lists the task's tools and runs a call in the daemon, end to end over the socket", async () => {
    const bridge = await host.openFor("task:s7");
    const answers = await mcp(envOf(bridge), [
      { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } },
      { method: "notifications/initialized" },
      { id: 2, method: "tools/list" },
      { id: 3, method: "tools/call", params: { name: "task_update", arguments: { line: "hello" } } },
    ]);
    expect(answers.get(1)).toMatchObject({ result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } });
    const tools = (answers.get(2)?.result as { tools: Array<{ name: string; description: string; inputSchema: { type: string; properties: object } }> }).tools;
    expect(tools.map((t) => t.name)).toEqual(["task_update", "task_finish"]);
    expect(tools[0]).toMatchObject({ description: "task_update for task:s7", inputSchema: { type: "object", properties: { line: { type: "string" } } } });
    expect(answers.get(3)).toMatchObject({ result: { content: [{ type: "text", text: "task_update done for task:s7" }] } });
    expect(calls).toEqual([{ key: "task:s7", tool: "task_update", args: { line: "hello" } }]);
    expect(noted).toEqual(["task:s7"]);
    // A notification gets no answer.
    expect(answers.size).toBe(3);
  });

  it("answers bad input as a tool error, without running the handler", async () => {
    const bridge = await host.openFor("task:s7");
    const answers = await mcp(envOf(bridge), [{ id: 1, method: "tools/call", params: { name: "task_update", arguments: { line: 5 } } }]);
    expect(answers.get(1)).toMatchObject({ result: { isError: true } });
    expect(calls).toEqual([]);
  });

  it("a wrong token comes back as a tool error and runs nothing", async () => {
    const bridge = await host.openFor("task:s7");
    const answers = await mcp({ ...envOf(bridge), [TASK_TOKEN_ENV]: "0".repeat(64) }, [
      { id: 1, method: "tools/call", params: { name: "task_finish", arguments: { report: "x" } } },
      { id: 2, method: "tools/list" },
    ]);
    expect(answers.get(1)).toMatchObject({ result: { isError: true } });
    expect(answers.get(2)).toMatchObject({ error: { code: -32603 } });
    expect(calls).toEqual([]);
  });

  it("speaks the client's protocol version only when it knows it, and refuses unknown methods", async () => {
    const answers = await mcp({}, [
      { id: 1, method: "initialize", params: { protocolVersion: "1999-01-01" } },
      { id: 2, method: "server/discover" },
      { id: 3, method: "ping" },
    ]);
    expect(answers.get(1)).toMatchObject({ result: { protocolVersion: MCP_PROTOCOL_VERSIONS[0] } });
    expect(answers.get(2)).toMatchObject({ error: { code: -32601 } });
    expect(answers.get(3)).toMatchObject({ result: {} });
  });

  it("once stdin ends, a call Tomo never answers is failed after the drain time", async () => {
    hang = true;
    const bridge = await host.openFor("task:s7");
    const answers = await mcp(envOf(bridge), [{ id: 1, method: "tools/call", params: { name: "task_update", arguments: { line: "x" } } }], 50);
    expect(answers.get(1)).toMatchObject({ result: { isError: true } });
  });

  it("with no socket configured, tools fail plainly", async () => {
    const answers = await mcp({}, [{ id: 1, method: "tools/call", params: { name: "task_finish", arguments: {} } }]);
    expect(answers.get(1)).toMatchObject({ result: { isError: true } });
  });

  it("as a process: answers everything, then exits 0 on its own once stdin closes", async () => {
    const bridge = await host.openFor("task:s7");
    const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
    const child = spawn(process.execPath, ["--import", "tsx", cli, "task-bridge"], { env: { ...process.env, ...envOf(bridge) }, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d: Buffer) => { out += d.toString(); });
    const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
    const lines = [
      { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
      { id: 2, method: "tools/list" },
      ...Array.from({ length: 20 }, (_, i) => ({ id: 3 + i, method: "tools/call", params: { name: "task_update", arguments: { line: `n${i}` } } })),
    ];
    child.stdin.end(lines.map((m) => JSON.stringify({ jsonrpc: "2.0", ...m })).join("\n") + "\n");
    expect(await exited).toBe(0);
    const ids = out.split("\n").filter(Boolean).map((l) => (JSON.parse(l) as { id: number }).id).sort((x, y) => x - y);
    expect(ids).toEqual(lines.map((m) => m.id));
    expect(calls).toHaveLength(20);
  }, 30_000);
});
