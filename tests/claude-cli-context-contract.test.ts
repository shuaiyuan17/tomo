import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { query, type Query, type SDKMessage, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { isUsageLimitError } from "../src/agent/api-errors.js";
import { readContextView } from "../src/agent/context-view.js";
import { PendingNotesQueue } from "../src/agent/pending-notes-queue.js";
import { usageLimitResetAt } from "../src/agent/usage-limit-reset.js";
import { formatTomoEvent } from "../src/tomo-event.js";
import { dieWithThisProcess } from "./helpers/die-with.js";

// What src/agent/context-view.ts takes from the REAL Claude CLI: after a turn
// that failed, a prompt is in the next model request if and only if the
// transcript has it on its active chain, in the same process and in one that
// resumes. The CLI is the one the pinned SDK ships; the model is a stand-in on
// a local port, so no login and no network.
//
// Part of `npm test`. On an SDK bump, alone:
//   npx vitest run tests/claude-cli-context-contract.test.ts

type Mode = "ok" | "two-tools" | "full" | "limit" | "limit-after-tool" | "server-error" | "bad-request" | "too-long" | "drop" | "drop-mid-reply" | "tool-hangs" | "hang";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  const failed: unknown[] = [];
  for (const cleanup of cleanups.splice(0).reverse()) {
    try { await cleanup(); } catch (err) { failed.push(err); }
  }
  if (failed.length > 0) throw new AggregateError(failed, `cleanup failed: ${failed.map(String).join("; ")}`);
});
const children: ChildProcess[] = [];
const running = (child: ChildProcess): boolean => child.pid !== undefined && child.exitCode === null && child.signalCode === null;
afterAll(() => { expect(children.filter(running).map((child) => child.pid), "CLIs still running after their tests").toEqual([]); });

async function killed(child: ChildProcess): Promise<void> {
  if (!running(child)) return;
  const exited = new Promise<void>((resolve) => { child.once("exit", () => { resolve(); }); });
  child.kill("SIGKILL");
  await exited;
}

/** A conversation of the real CLI, whose model does what `mode` says. */
async function conversation() {
  const dir = mkdtempSync(join(tmpdir(), "tomo-cli-context-"));
  cleanups.push(() => { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  mkdirSync(join(dir, "cwd"));
  const model = { mode: "ok" as Mode, requests: [] as string[] };
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const json = (body: object) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
      if (!req.url?.includes("/v1/messages") || req.url.includes("count_tokens")) { json({ input_tokens: 10 }); return; }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as { model: string; messages: unknown[]; tools?: unknown[] };
      if (!body.tools?.length) { json({ id: "side", type: "message", role: "assistant", model: body.model, content: [{ type: "text", text: "t" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }); return; }
      const n = model.requests.push(JSON.stringify(body.messages));
      const afterTool = JSON.stringify(body.messages.at(-1)).includes("tool_result");
      const { mode } = model;
      const refuse = (status: number, type: string, message: string, headers: Record<string, string> = {}) => {
        res.writeHead(status, { "content-type": "application/json", "x-should-retry": "false", ...headers });
        res.end(JSON.stringify({ type: "error", error: { type, message } }));
      };
      if (mode === "limit" || (mode === "limit-after-tool" && afterTool)) {
        const reset = String(Math.floor(Date.now() / 1000) + 3600);
        refuse(429, "rate_limit_error", "over the limit", {
          "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": reset,
          "anthropic-ratelimit-unified-representative-claim": "five_hour", "anthropic-ratelimit-unified-5h-reset": reset,
          "anthropic-ratelimit-unified-5h-utilization": "1.0", "anthropic-ratelimit-unified-overage-status": "rejected",
        });
      } else if (mode === "server-error") refuse(500, "api_error", "Internal server error");
      else if (mode === "bad-request") refuse(400, "invalid_request_error", "something is wrong");
      else if (mode === "too-long") refuse(400, "invalid_request_error", "prompt is too long: 212345 tokens > 200000 maximum");
      else if (mode === "drop") req.socket.destroy();
      else if (mode !== "hang") {
        const tool = !afterTool && (mode === "limit-after-tool" || mode === "tool-hangs" || mode === "two-tools");
        const send = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
        res.writeHead(200, { "content-type": "text/event-stream" });
        send("message_start", { message: { id: `msg_${n}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, usage: { input_tokens: mode === "full" ? 199_000 : 10, output_tokens: 1 } } });
        send("content_block_start", { index: 0, content_block: tool ? { type: "tool_use", id: `toolu_${n}`, name: "Bash", input: {} } : { type: "text", text: "" } });
        send("content_block_delta", { index: 0, delta: tool ? { type: "input_json_delta", partial_json: JSON.stringify({ command: mode === "tool-hangs" ? "sleep 20" : "true", description: "x" }) } : { type: "text_delta", text: "reply" } });
        if (mode === "drop-mid-reply") { setImmediate(() => req.socket.destroy()); return; }
        send("content_block_stop", { index: 0 });
        if (tool && mode === "two-tools") {
          send("content_block_start", { index: 1, content_block: { type: "tool_use", id: `toolu_${n}b`, name: "Bash", input: {} } });
          send("content_block_delta", { index: 1, delta: { type: "input_json_delta", partial_json: JSON.stringify({ command: "true", description: "y" }) } });
          send("content_block_stop", { index: 1 });
        }
        send("message_delta", { delta: { stop_reason: tool ? "tool_use" : "end_turn" }, usage: { output_tokens: 5 } });
        send("message_stop", {});
        res.end();
      }
    });
  });
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  cleanups.push(() => new Promise<void>((resolve) => { server.close(() => { resolve(); }); server.closeAllConnections(); }));

  const sessionId = randomUUID();
  const transcript = (): string => {
    const projects = join(dir, "projects");
    const found = existsSync(projects) ? readdirSync(projects).map((p) => join(projects, p, `${sessionId}.jsonl`)).find((p) => existsSync(p)) : undefined;
    return found ?? join(projects, "none.jsonl");
  };
  const view = () => readContextView(transcript());

  /** Start the CLI on the conversation, as Tomo's sessions run it. */
  function start(resume: boolean, resumeSessionAt?: string) {
    const outbox: SDKUserMessage[] = [];
    const seen: SDKMessage[] = [];
    let wake: (() => void) | undefined;
    let failure: unknown;
    let child: ChildProcess | undefined;
    async function* prompt(): AsyncGenerator<SDKUserMessage> {
      for (;;) {
        while (outbox.length === 0) await new Promise<void>((resolve) => { wake = resolve; });
        yield outbox.shift()!;
      }
    }
    const q: Query = query({
      prompt: prompt(),
      options: {
        cwd: join(dir, "cwd"), model: "claude-sonnet-4-5", settingSources: [], allowedTools: ["Bash"],
        ...(resume ? { resume: sessionId } : { sessionId }), ...(resumeSessionAt ? { resumeSessionAt } : {}),
        spawnClaudeCodeProcess: ({ command, args, cwd, env, signal }) => {
          const spawned = child = spawn(command, args, { cwd, env, signal, stdio: ["pipe", "pipe", "ignore"] });
          children.push(spawned);
          dieWithThisProcess(spawned);
          cleanups.push(() => killed(spawned));
          return spawned;
        },
        // Whole, not merged: nothing of this machine's login or settings reaches the CLI.
        env: {
          HOME: dir, CLAUDE_CONFIG_DIR: dir, TMPDIR: dir, PATH: "/usr/bin:/bin", TZ: "America/Los_Angeles",
          CLAUDE_CODE_OAUTH_TOKEN: "not-a-token", ANTHROPIC_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", ENABLE_TOOL_SEARCH: "false", CLAUDE_CODE_MAX_RETRIES: "0", DISABLE_AUTO_COMPACT: "1",
        },
      },
    });
    cleanups.push(() => { q.close(); });
    void (async () => { for await (const event of q) seen.push(event); })().catch((err: unknown) => { failure = err; });
    const results = () => seen.filter((e) => e.type === "result");
    const until = async (what: string, met: () => boolean) => {
      await vi.waitUntil(() => failure !== undefined || met(), { timeout: 15_000, interval: 5 }).catch(() => {});
      if (!met()) throw new Error(`the CLI did not get to: ${what}. Seen: ${seen.map((e) => e.type).join(" ")}`, { cause: failure });
    };
    return {
      push(text: string): string {
        const uuid = randomUUID();
        outbox.push({ type: "user", uuid, parent_tool_use_id: null, message: { role: "user", content: [{ type: "text", text }] } });
        wake?.();
        return uuid;
      },
      /** One turn to its result: its uuid, and whether it worked. */
      async turn(text: string): Promise<{ uuid: string; ok: boolean; said: string }> {
        const n = results().length;
        const uuid = this.push(text);
        await until(`the result of ${text.slice(0, 40)}`, () => results().length > n);
        const result = results()[n] as { is_error: boolean; result?: string };
        return { uuid, ok: !result.is_error, said: result.result ?? "" };
      },
      until, seen,
      interrupt: () => q.interrupt(),
      kill: () => killed(child!),
    };
  }
  return { model, view, start, transcript, sessionId };
}

const NOTE = "THE-NOTE";

describe("the real CLI: a failed turn's prompt and the next model request", { timeout: 60_000 }, () => {
  it.each<[string, Mode, string]>([
    ["the subscription's limit", "limit", "hit your"],
    ["the limit, after a tool ran", "limit-after-tool", "hit your"],
    ["a server error", "server-error", "500"],
    ["a refused request", "bad-request", "400"],
    ["the API calling the prompt too long", "too-long", "too long"],
    ["a dropped connection", "drop", "API Error"],
    ["a connection lost in the middle of the reply", "drop-mid-reply", "API Error"],
  ])("%s: on the chain, and shown, in the same process and in one that resumes", async (_name, mode, says) => {
    const c = await conversation();
    let cli = c.start(false);
    expect((await cli.turn("OPENING")).ok).toBe(true);
    c.model.mode = mode;
    const failed = await cli.turn(NOTE);
    expect(failed.ok).toBe(false);
    expect(failed.said).toContain(says);
    expect(c.view()?.promptText(failed.uuid)).toBe(NOTE);
    c.model.mode = "ok";
    expect((await cli.turn("NEXT")).ok).toBe(true);
    expect(c.model.requests.at(-1)).toContain(NOTE);
    await cli.kill();
    cli = c.start(true);
    expect((await cli.turn("RESUMED")).ok).toBe(true);
    expect(c.model.requests.at(-1)).toContain(NOTE);
    expect(c.view()?.promptText(failed.uuid)).toBe(NOTE);
  });

  it("the CLI's own \"Prompt is too long\", with no request made: on the chain, and shown once the context fits", async () => {
    const c = await conversation();
    let cli = c.start(false);
    c.model.mode = "full";
    await cli.turn("OPENING");
    const refused = await cli.turn(NOTE);
    expect(refused).toMatchObject({ ok: false, said: "Prompt is too long" });
    expect(c.model.requests).toHaveLength(1);
    expect(c.view()?.promptText(refused.uuid)).toBe(NOTE);
    await cli.kill();
    // The size the CLI goes by is the last reply's.
    writeFileSync(c.transcript(), readFileSync(c.transcript(), "utf8").replaceAll("199000", "10"));
    c.model.mode = "ok";
    cli = c.start(true);
    expect((await cli.turn("RESUMED")).ok).toBe(true);
    expect(c.model.requests.at(-1)).toContain(NOTE);
  });

  it("an interrupt with the model request open: as the transcript says", async () => {
    const c = await conversation();
    const cli = c.start(false);
    await cli.turn("OPENING");
    c.model.mode = "hang";
    const uuid = cli.push(NOTE);
    await cli.until("a model request", () => c.model.requests.length === 2);
    await cli.interrupt();
    await cli.until("the interrupted turn's result", () => cli.seen.filter((e) => e.type === "result").length === 2);
    c.model.mode = "ok";
    await cli.turn("NEXT");
    expect(c.model.requests.at(-1)!.includes(NOTE)).toBe(c.view()?.promptText(uuid) !== undefined);
  });

  it.each<[string, Mode]>([["as its request reaches the model", "hang"], ["while a tool runs", "tool-hangs"]])("a CLI killed %s: as the transcript says", async (when, mode) => {
    const c = await conversation();
    let cli = c.start(false);
    await cli.turn("OPENING");
    c.model.mode = mode;
    const uuid = cli.push(NOTE);
    await cli.until("a model request", () => c.model.requests.length === 2);
    if (when === "while a tool runs") {
      await cli.until("the tool call", () => cli.seen.some((e) => e.type === "assistant" && e.message.content.some((b) => b.type === "tool_use")));
      await vi.waitUntil(() => c.view()?.promptText(uuid) !== undefined, { timeout: 15_000 });
    }
    await cli.kill();
    const written = c.view()?.promptText(uuid) !== undefined;
    c.model.mode = "ok";
    cli = c.start(true);
    expect((await cli.turn("RESUMED")).ok).toBe(true);
    expect(c.model.requests.at(-1)!.includes(NOTE)).toBe(written);
  });

  it("a resume that finds no conversation: no request, no record", async () => {
    const c = await conversation();
    const cli = c.start(true);
    cli.push(NOTE);
    await cli.until("the refusal", () => cli.seen.some((e) => e.type === "result" && e.is_error));
    expect(c.model.requests).toEqual([]);
    expect(c.view()).toBeUndefined();
  });

  it("after a /compact: off the chain, another state, and not shown", async () => {
    const c = await conversation();
    const cli = c.start(false);
    await cli.turn("OPENING");
    c.model.mode = "limit";
    const { uuid } = await cli.turn(NOTE);
    const before = c.view()!.compactions;
    c.model.mode = "ok";
    await cli.turn("/compact");
    await cli.turn("NEXT");
    expect(c.view()!.promptText(uuid)).toBeUndefined();
    expect(c.view()!.compactions).not.toBe(before);
    expect(c.model.requests.at(-1)).not.toContain(NOTE);
  });

  it("a branch the conversation left, before or after the live one in the file: no note is said to be shown", async () => {
    const c = await conversation();
    type Rec = { uuid?: string; type: string; parentUuid?: string | null };
    const read = () => readFileSync(c.transcript(), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Rec);
    let cli = c.start(false);
    await cli.turn("OPENING");
    const fork = read().filter((r) => r.type === "assistant").at(-1)!.uuid!;
    c.model.mode = "limit";
    const { uuid } = await cli.turn(NOTE);
    expect(c.view()?.promptText(uuid)).toBe(NOTE);
    await cli.kill();
    const onLeft = new Set(read().map((r) => r.uuid).slice(read().findIndex((r) => r.uuid === fork) + 1).filter(Boolean));
    c.model.mode = "ok";
    cli = c.start(true, fork);
    await cli.turn("OTHER");
    expect(c.model.requests.at(-1)).not.toContain(NOTE);
    expect(c.view()?.promptText(uuid)).toBeUndefined();
    await cli.kill();
    // The left branch last in the file: the CLI still does not resume it.
    const lines = read(), left = lines.filter((r) => onLeft.has(r.uuid));
    expect(left.some((r) => r.uuid === uuid)).toBe(true);
    const at = lines.indexOf(lines.filter((r) => r.uuid !== undefined).at(-1)!) + 1;
    writeFileSync(c.transcript(), [...lines.slice(0, at).filter((r) => !left.includes(r)), ...left, ...lines.slice(at)].map((r) => `${JSON.stringify(r)}\n`).join(""));
    expect(c.view()?.promptText(uuid)).toBeUndefined();
    cli = c.start(true);
    await cli.turn("RESUMED");
    expect(c.model.requests.at(-1)).toContain("OTHER");
    expect(c.model.requests.at(-1)).not.toContain(NOTE);
  });

  it("two tool calls side by side are no branch: on the chain, and shown", async () => {
    const c = await conversation();
    const cli = c.start(false);
    await cli.turn("OPENING");
    c.model.mode = "two-tools";
    const { uuid, ok } = await cli.turn(NOTE);
    expect(ok).toBe(true);
    expect(c.model.requests.at(-1)!.split('"type":"tool_result"')).toHaveLength(3);
    expect(c.view()?.promptText(uuid)).toBe(NOTE);
    c.model.mode = "ok";
    await cli.turn("NEXT");
    expect(c.model.requests.at(-1)).toContain(NOTE);
  });

  it("the reset time comes once, with the first failure of the limit; each failure says rate_limit", async () => {
    const c = await conversation();
    const cli = c.start(false);
    await cli.turn("OPENING");
    c.model.mode = "limit";
    for (let i = 0; i < 3; i++) {
      const { said } = await cli.turn(NOTE);
      // Each failure's words name it, to the minute.
      expect(isUsageLimitError(said)).toBe(true);
      expect(Math.abs(usageLimitResetAt(said, Date.now())! - (Date.now() + 3_600_000))).toBeLessThan(2 * 60_000);
    }
    c.model.mode = "ok";
    await cli.turn("NEXT");
    const said = cli.seen.flatMap((e) => (e.type === "rate_limit_event" ? [e.rate_limit_info.status] : e.type === "assistant" && e.error ? [e.error] : []));
    expect(said).toEqual(["allowed", "rejected", "rate_limit", "rate_limit", "rate_limit", "allowed"]);
  });

  it("many failed turns with notes: each note is in the conversation once, and the first turn that works is shown them all", async () => {
    const c = await conversation();
    const cli = c.start(false);
    await cli.turn("OPENING");
    const stored = new Map<string, string[]>();
    const queue = new PendingNotesQueue({ getPendingNotes: (k) => stored.get(k) ?? [], setPendingNotes: (k, n) => { stored.set(k, n); } },
      { sessionId: () => c.sessionId, view: () => c.view() });
    const body = (n: number) => `BODY-${n}.`;
    const turn = async () => {
      const prefix = queue.drain("dm:owner");
      const done = await cli.turn(`${prefix}CHECK`);
      const sent = { uuid: done.uuid, sessionId: () => c.sessionId };
      if (done.ok) queue.settle("dm:owner", prefix, sent);
      else queue.restoreInterrupted("dm:owner", prefix, sent);
    };
    c.model.mode = "limit";
    for (let n = 0; n < 5; n++) {
      queue.queueNote("dm:owner", formatTomoEvent("subsession-message", body(n), { name: `s${n}` }));
      for (let i = 0; i < 4; i++) await turn();
    }
    expect(queue.peekNotes("dm:owner")).toHaveLength(5);
    c.model.mode = "ok";
    await turn();
    expect(queue.peekNotes("dm:owner")).toEqual([]);
    const shown = c.model.requests.at(-1)!;
    const file = readFileSync(c.transcript(), "utf8").split("\n").filter((line) => line.startsWith("{") && (JSON.parse(line) as { type: string }).type === "user").join("\n");
    for (let n = 0; n < 5; n++) {
      expect(shown.split(body(n))).toHaveLength(2);
      expect(file.split(body(n))).toHaveLength(2);
    }
  });
});
