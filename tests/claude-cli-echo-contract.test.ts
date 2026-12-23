import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { createSdkMcpServer, query, tool, type Query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { dieWithThisProcess } from "./helpers/die-with.js";

// What src/agent/model-holds.ts takes from the REAL Claude CLI: when it echoes
// a message under the uuid Tomo sent it with (`--replay-user-messages`), and
// where the results fall. The CLI is the one the pinned SDK ships; only the
// model is a stand-in, on a local port, so no login and no network. No step
// waits on a clock: the model answers when the test lets it.
//
// Part of `npm test`. On an SDK bump, alone:
//   npx vitest run tests/claude-cli-echo-contract.test.ts

type Reply = { text: string } | { calls: string[] };

const cleanups: Array<() => void | Promise<void>> = [];
/** Every step runs, whatever the ones before it did; what failed is thrown at the end. */
afterEach(async () => {
  const failed: unknown[] = [];
  for (const cleanup of cleanups.splice(0).reverse()) {
    try { await cleanup(); } catch (err) { failed.push(err); }
  }
  if (failed.length > 0) throw new AggregateError(failed, `cleanup failed: ${failed.map(String).join("; ")}`);
});

/** Every CLI started here. Each is killed as its test ends (killed), and if this process is killed first, by its watcher (dieWithThisProcess). */
const children: ChildProcess[] = [];
const running = (child: ChildProcess): boolean => child.pid !== undefined && child.exitCode === null && child.signalCode === null;
afterAll(() => { expect(children.filter(running).map((child) => child.pid), "CLIs still running after their tests").toEqual([]); });

/**
 * Kill the CLI and wait until it is gone. `Query.close()` alone is not enough:
 * the SIGTERM it sends a CLI still waiting on the model is on an unref'd
 * timer, which a test process that ends first never fires.
 */
async function killed(child: ChildProcess): Promise<void> {
  if (!running(child)) return;
  let timer: NodeJS.Timeout | undefined;
  const exited = new Promise<void>((resolve, reject) => {
    child.once("exit", () => resolve());
    timer = setTimeout(() => reject(new Error(`the CLI (pid ${child.pid}) did not exit within 5 s of SIGKILL`)), 5_000);
  });
  child.kill("SIGKILL");
  await exited.finally(() => clearTimeout(timer));
}

/** A Messages API stream of one text or some tool calls. */
function stream(res: ServerResponse, model: string, n: number, reply: Reply): void {
  const send = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  const blocks = "calls" in reply
    ? reply.calls.map((tag, i) => ({ start: { type: "tool_use", id: `toolu_${n}_${i}`, name: "mcp__t__step", input: {} }, delta: { type: "input_json_delta", partial_json: JSON.stringify({ tag }) } }))
    : [{ start: { type: "text", text: "" }, delta: { type: "text_delta", text: reply.text } }];
  res.writeHead(200, { "content-type": "text/event-stream" });
  send("message_start", { message: { id: `msg_${n}`, type: "message", role: "assistant", model, content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 1 } } });
  for (const [index, block] of blocks.entries()) {
    send("content_block_start", { index, content_block: block.start });
    send("content_block_delta", { index, delta: block.delta });
    send("content_block_stop", { index });
  }
  send("message_delta", { delta: { stop_reason: "calls" in reply ? "tool_use" : "end_turn" }, usage: { output_tokens: 5 } });
  send("message_stop", {});
  res.end();
}

/** A real CLI session whose model says what the test tells it to, with everything seen in `log`, in order. */
async function start({ replay = true, concurrent = false, onTool }: { replay?: boolean; concurrent?: boolean; onTool?: (tag: string) => Promise<void> } = {}) {
  const log: string[] = [];
  const sent = new Map<string, string>();
  const waiting: Array<(reply: Reply) => void> = [];
  let requests = 0;
  let failure: unknown;

  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const json = (body: object) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
      if (!req.url?.includes("/v1/messages") || req.url.includes("count_tokens")) return json({ input_tokens: 10 });
      const body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as { model: string; messages: unknown; tools?: unknown[] };
      // The CLI's own side requests (a title) offer no tools.
      if (!body.tools?.length) return json({ id: "side", type: "message", role: "assistant", model: body.model, content: [{ type: "text", text: "t" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } });
      const n = ++requests;
      const messages = JSON.stringify(body.messages);
      log.push(`request ${n}: ${[...sent.values()].filter((text) => messages.includes(text)).join(" ")}`);
      waiting.push((reply) => stream(res, body.model, n, reply));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }));

  const dir = mkdtempSync(join(tmpdir(), "tomo-cli-echo-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const cwd = join(dir, "cwd");
  mkdirSync(cwd);

  const outbox: SDKUserMessage[] = [];
  let wake: (() => void) | undefined;
  let written = 0;
  async function* prompt(): AsyncGenerator<SDKUserMessage> {
    for (;;) {
      while (outbox.length === 0) await new Promise<void>((resolve) => { wake = resolve; });
      yield outbox.shift()!;
      written++;
    }
  }
  const step = tool("step", "A step.", { tag: z.string() }, async ({ tag }) => {
    log.push(`tool ${tag}`);
    await onTool?.(tag);
    log.push(`tool ${tag} over`);
    return { content: [{ type: "text", text: "ok" }] };
  }, { annotations: { readOnlyHint: concurrent } });
  const q: Query = query({
    prompt: prompt(),
    options: {
      cwd, model: "claude-sonnet-4-5", settingSources: [], persistSession: false,
      allowedTools: ["mcp__t__step"],
      // The SDK's own spawn, but with the child in hand (killed).
      spawnClaudeCodeProcess: ({ command, args, cwd: dir, env, signal }) => {
        const child = spawn(command, args, { cwd: dir, env, signal, stdio: ["pipe", "pipe", "ignore"] });
        children.push(child);
        dieWithThisProcess(child);
        cleanups.push(() => killed(child));
        return child;
      },
      mcpServers: { t: createSdkMcpServer({ name: "t", version: "1", tools: [step] }) },
      ...(replay ? { extraArgs: { "replay-user-messages": null } } : {}),
      // Whole, not merged: nothing of this machine's login or settings reaches the CLI.
      env: {
        HOME: dir, CLAUDE_CONFIG_DIR: dir, TMPDIR: dir, PATH: "/usr/bin:/bin",
        ANTHROPIC_API_KEY: "not-a-key", ANTHROPIC_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", ENABLE_TOOL_SEARCH: "false",
      },
    },
  });
  cleanups.push(() => q.close());
  void (async () => {
    for await (const event of q) {
      if (event.type === "user" && "isReplay" in event && event.isReplay) log.push(`echo ${sent.get(event.uuid ?? "") ?? "of an unknown uuid"}`);
      else if (event.type === "assistant") log.push("answer");
      else if (event.type === "result") log.push(`result ${event.subtype}`);
    }
  })().catch((err: unknown) => { failure = err; });

  /** Wait for `met`; says what was seen if it does not come, and does not wait on a session that failed. */
  async function until(what: string, met: () => boolean): Promise<void> {
    await vi.waitUntil(() => failure !== undefined || met(), { timeout: 15_000 }).catch(() => {});
    if (!met()) throw new Error(`the CLI did not get to: ${what}. Seen: ${JSON.stringify(log)}`, { cause: failure });
  }

  return {
    log,
    /** Hand messages over, as Tomo does; resolves once the CLI has read them. */
    async send(texts: string[], steer = false): Promise<void> {
      const target = written + outbox.length + texts.length;
      for (const text of texts) {
        const uuid = randomUUID();
        sent.set(uuid, text);
        outbox.push({ type: "user", uuid, parent_tool_use_id: null, ...(steer ? { priority: "next" as const } : {}), message: { role: "user", content: [{ type: "text", text }] } });
      }
      wake?.();
      await until("reading the messages", () => written === target);
      // The CLI reads its stdin in order: its answer to this comes after the messages.
      await q.mcpServerStatus();
    },
    /** Answer the next model request, once it is there. */
    async answer(reply: Reply): Promise<void> {
      await until("a model request", () => waiting.length > 0);
      waiting.shift()!(reply);
    },
    /** Wait until model request `n` is in, still unanswered. */
    async request(n: number): Promise<void> {
      await until(`model request ${n}`, () => requests === n);
    },
    async results(n: number): Promise<void> {
      await until(`result ${n}`, () => log.filter((line) => line.startsWith("result")).length === n);
    },
  };
}

describe("the real CLI's echoes", { timeout: 60_000 }, () => {
  it("a turn of its own: echoed only as its first answer comes, after the request and before the tool call", async () => {
    const cli = await start();
    await cli.send(["OPENING"]);
    await cli.request(1);
    // The model has the message, and nothing has been said of it yet.
    expect(cli.log).toEqual(["request 1: OPENING"]);
    await cli.answer({ calls: ["one"] });
    await cli.answer({ text: "done" });
    await cli.results(1);
    expect(cli.log).toEqual(["request 1: OPENING", "echo OPENING", "answer", "tool one", "tool one over", "request 2: OPENING", "answer", "result success"]);
  });

  it("without --replay-user-messages (steering off): no echo at all", async () => {
    const cli = await start({ replay: false });
    await cli.send(["OPENING"]);
    await cli.answer({ calls: ["one"] });
    await cli.answer({ text: "done" });
    await cli.results(1);
    expect(cli.log).toEqual(["request 1: OPENING", "answer", "tool one", "tool one over", "request 2: OPENING", "answer", "result success"]);
  });

  it("messages steered into a running turn: each echoed under its own uuid, before the request that first holds them", async () => {
    const cli = await start({ onTool: (tag) => (tag === "one" ? cli.send(["STEER-A", "STEER-B"], true) : Promise.resolve()) });
    await cli.send(["OPENING"]);
    await cli.answer({ calls: ["one"] });
    await cli.answer({ text: "done" });
    await cli.results(1);
    expect(cli.log.slice(3)).toEqual(["tool one", "tool one over", "echo STEER-A", "echo STEER-B", "request 2: OPENING STEER-A STEER-B", "answer", "result success"]);
  });

  it.each([["one after the other", false], ["side by side", true]])("steered in while the first of two calls in one answer runs (%s): echoed after both, before the next request", async (_name, concurrent) => {
    let started!: () => void;
    const second = new Promise<void>((resolve) => { started = resolve; });
    const cli = await start({
      concurrent,
      onTool: async (tag) => {
        if (tag === "two") return started();
        // Side by side, so that both run before the message is there.
        if (concurrent) await second;
        await cli.send(["STEER-A"], true);
      },
    });
    await cli.send(["OPENING"]);
    await cli.answer({ calls: ["one", "two"] });
    await cli.answer({ text: "done" });
    await cli.results(1);
    expect(cli.log.filter((line) => line !== "answer")).toEqual([
      "request 1: OPENING", "echo OPENING",
      ...(concurrent ? ["tool one", "tool two", "tool two over", "tool one over"] : ["tool one", "tool one over", "tool two", "tool two over"]),
      "echo STEER-A", "request 2: OPENING STEER-A", "result success",
    ]);
  });

  it("steered in while two calls run side by side: echoed after both, though the first is over long before", async () => {
    let started!: () => void;
    let steered!: () => void;
    const second = new Promise<void>((resolve) => { started = resolve; });
    const there = new Promise<void>((resolve) => { steered = resolve; });
    const cli = await start({
      concurrent: true,
      onTool: async (tag) => {
        if (tag === "one") {
          await second;
          await cli.send(["STEER-A"], true);
          return steered();
        }
        started();
        await there;
        await vi.waitUntil(() => cli.log.includes("tool one over"), { timeout: 15_000 });
        // The CLI has read the first call's result too, and still says nothing.
        await cli.send([]);
      },
    });
    await cli.send(["OPENING"]);
    await cli.answer({ calls: ["one", "two"] });
    await cli.answer({ text: "done" });
    await cli.results(1);
    expect(cli.log.filter((line) => line !== "answer")).toEqual([
      "request 1: OPENING", "echo OPENING",
      "tool one", "tool two", "tool one over", "tool two over",
      "echo STEER-A", "request 2: OPENING STEER-A", "result success",
    ]);
  });

  it("three that missed the turn run as one batch: each echoed under its own uuid, after the turn's result and before a tool call", async () => {
    const cli = await start();
    await cli.send(["OPENING"]);
    await cli.request(1);
    await cli.send(["STEER-A", "STEER-B", "STEER-C"], true);
    await cli.answer({ text: "done" });
    await cli.answer({ calls: ["two"] });
    await cli.answer({ text: "done" });
    await cli.results(2);
    expect(cli.log.filter((line) => line !== "answer")).toEqual([
      "request 1: OPENING", "echo OPENING", "result success",
      "echo STEER-A", "echo STEER-B", "request 2: OPENING STEER-A STEER-B STEER-C",
      // The last one, as the batch's first answer comes.
      "echo STEER-C", "tool two", "tool two over", "request 3: OPENING STEER-A STEER-B STEER-C", "result success",
    ]);
  });

  it("one steered in after the next run started, which makes no tool call: a run of its own, echoed after that run's result", async () => {
    const cli = await start();
    await cli.send(["OPENING"]);
    await cli.request(1);
    await cli.send(["STEER-A"], true);
    await cli.answer({ text: "done" });
    await cli.request(2);
    await cli.send(["STEER-B"], true);
    await cli.answer({ text: "done" });
    await cli.answer({ calls: ["three"] });
    await cli.answer({ text: "done" });
    await cli.results(3);
    expect(cli.log.filter((line) => line !== "answer")).toEqual([
      "request 1: OPENING", "echo OPENING", "result success",
      "request 2: OPENING STEER-A", "echo STEER-A", "result success",
      "request 3: OPENING STEER-A STEER-B", "echo STEER-B", "tool three", "tool three over", "request 4: OPENING STEER-A STEER-B", "result success",
    ]);
  });

  // Last: a CLI left waiting on the model does not end by itself, so if it is not killed `afterAll` finds it.
  it("a test that ends with a model request open", async () => {
    const cli = await start();
    await cli.send(["OPENING"]);
    await cli.request(1);
  });
});
