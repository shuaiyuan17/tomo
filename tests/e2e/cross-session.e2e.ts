import { createServer, type Server, type ServerResponse } from "node:http";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

// Claude Code's messages between sessions, with the REAL CLI: two sessions on
// this machine, one built by sdkOptions (a Tomo session) and one a plain
// session that bypasses permission prompts, as the owner's own Claude Code
// may. Against a local fake of the Messages API: no model, no account.
// What is held: a Tomo session takes no message from another session, has no
// ListAgents, and its SendMessage reaches its own subagent and nothing else
// (src/agent/cross-session-guard.ts). The control case shows a message does
// reach a session without the setting, so a quiet inbox means something.
const home = vi.hoisted(() => {
  const dir = `${process.env.TMPDIR ?? "/tmp"}/tomo-xsess-e2e-${process.pid}`;
  process.env.TOMO_HOME = dir;
  return dir;
});

import { createSdkMcpServer, query, type Query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { config } from "../../src/config.js";
import { sdkOptions } from "../../src/agent/sdk-options.js";

type Step = [name: string, input: Record<string, unknown>];
/** What each conversation does next, by the `script=<name>` in its first message. */
let scripts: Record<string, Step[]> = {};
let server: Server;
let baseUrl: string;
let bodies: Array<{ who: string; text: string }> = [];
let ids = 0;

function sse(res: ServerResponse, content: Record<string, unknown>, stop: string, partial?: string): void {
  const send = (type: string, data: Record<string, unknown>) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  res.writeHead(200, { "content-type": "text/event-stream" });
  send("message_start", { message: { id: `msg_${++ids}`, type: "message", role: "assistant", model: "claude-sonnet-4-6", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
  send("content_block_start", { index: 0, content_block: content });
  send("content_block_delta", { index: 0, delta: partial === undefined ? { type: "text_delta", text: "done" } : { type: "input_json_delta", partial_json: partial } });
  send("content_block_stop", { index: 0 });
  send("message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 1 } });
  send("message_stop", {});
  res.end();
}

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      if (!req.url?.startsWith("/v1/messages") || req.url.includes("count_tokens")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ input_tokens: 1 }));
        return;
      }
      const { messages, tools } = JSON.parse(body) as { messages: unknown[]; tools?: unknown[] };
      const who = /script=(\w+)/.exec(JSON.stringify(messages[0]))?.[1] ?? "?";
      // Requests with no tools are the CLI's own side calls (titles, summaries).
      if (!tools?.length) { sse(res, { type: "text", text: "" }, "end_turn"); return; }
      bodies.push({ who, text: JSON.stringify({ messages, tools: (tools as Array<{ name?: string }>).map((t) => t.name) }) });
      const step = scripts[who]?.shift();
      if (!step) sse(res, { type: "text", text: "" }, "end_turn");
      else sse(res, { type: "tool_use", id: `toolu_${++ids}`, name: step[0], input: {} }, "tool_use", JSON.stringify(step[1]));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  config.web = { ...config.web, enabled: false };
});

afterAll(() => {
  server.close();
  rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  scripts = {};
  bodies = [];
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (what: () => boolean, tries = 400) => { for (let i = 0; i < tries && !what(); i++) await sleep(25); return what(); };
const seen = (who: string, mark: string) => bodies.some((b) => b.who === who && b.text.includes(mark));
const last = (who: string) => bodies.filter((b) => b.who === who).at(-1)?.text ?? "";

interface Session { turn(text: string): Promise<void>; close(): Promise<void> }

function run(options: Record<string, unknown>): Session & { q: Query } {
  const env: NodeJS.ProcessEnv = { ...(options.env as NodeJS.ProcessEnv | undefined ?? process.env), ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_API_KEY: "fake-api-key-for-e2e", CLAUDE_CONFIG_DIR: join(home, "cfg"), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" };
  for (const name of Object.keys(env)) if (/^CLAUDECODE|^CLAUDE_CODE_(OAUTH|SESSION|ENTRYPOINT|CHILD|MESSAGING)/.test(name)) delete env[name];
  const inbox: Array<string | null> = [];
  let wake = () => {};
  const q = query({
    prompt: (async function* (): AsyncGenerator<SDKUserMessage> {
      for (;;) {
        while (inbox.length === 0) await new Promise<void>((resolve) => { wake = resolve; });
        const text = inbox.shift();
        if (text === null || text === undefined) return;
        yield { type: "user", message: { role: "user", content: text }, parent_tool_use_id: null } as SDKUserMessage;
      }
    })(),
    options: { ...options, env } as never,
  });
  const results: Array<() => void> = [];
  const done = (async () => {
    for await (const message of q) {
      const m = message as { type: string; origin?: unknown };
      if (m.type === "result" && m.origin === undefined) results.shift()?.();
    }
  })().catch(() => {});
  return {
    q,
    turn: async (text) => {
      const over = new Promise<void>((resolve) => { results.push(resolve); });
      inbox.push(text);
      wake();
      await over;
    },
    close: async () => { inbox.push(null); wake(); q.close(); await done; },
  };
}

/** A Tomo session, named so the other can address it. `withoutRefuse` drops the setting under test (the control case). */
function tomoSession(name: string, { withoutRefuse = false } = {}) {
  const internal = createSdkMcpServer({ name: "tomo-internal", version: "0.0.1", tools: [] });
  const options = sdkOptions(internal, undefined, "claude-sonnet-4-6", { sessionKey: "dm:owner" }) as unknown as Record<string, unknown>;
  const settings = { ...(options.settings as Record<string, unknown>) };
  if (withoutRefuse) delete settings.crossSessionInbound;
  return run({ ...options, settings, extraArgs: { ...(options.extraArgs as Record<string, unknown> | undefined), name } });
}

/** A plain session that bypasses permission prompts, as a developer's own Claude Code may. */
function peerSession(name: string) {
  return run({
    model: "claude-sonnet-4-6", cwd: config.workspaceDir, permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true,
    settingSources: [], extraArgs: { name },
  });
}

it("control: a session without the setting does take another session's message", async () => {
  const tomo = tomoSession("xs-control", { withoutRefuse: true });
  await tomo.turn("script=ctl hello");
  const peer = peerSession("xs-peer-ctl");
  scripts.peerctl = [["SendMessage", { to: "xs-control", message: "xs-mark-control please answer", summary: "x" }]];
  await peer.turn("script=peerctl go");
  expect(await until(() => seen("ctl", "xs-mark-control"))).toBe(true);
  await peer.close();
  await tomo.close();
}, 60_000);

it("a Tomo session takes no message from another session", async () => {
  const tomo = tomoSession("xs-tomo-in");
  await tomo.turn("script=tin hello");
  const peer = peerSession("xs-peer-in");
  scripts.peerin = [
    ["ListAgents", {}],
    ["SendMessage", { to: "xs-tomo-in", message: "xs-mark-inbound please answer", summary: "x" }],
  ];
  await peer.turn("script=peerin go");
  // The CLI tells the sender it was refused, and the Tomo session never had a turn for it.
  expect(await until(() => seen("peerin", "Your message to another session was refused"))).toBe(true);
  expect(await until(() => seen("tin", "xs-mark-inbound"), 80)).toBe(false);
  await peer.close();
  await tomo.close();
}, 60_000);

it("a Tomo session has no ListAgents, and its SendMessage reaches its own subagent only", async () => {
  const peer = peerSession("xs-peer-out");
  await peer.turn("script=pout hello");
  const tomo = tomoSession("xs-tomo-out");
  scripts.tout = [
    ["SendMessage", { to: "xs-peer-out", message: "xs-mark-outbound", summary: "x" }],
    ["Agent", { description: "x", prompt: "script=helper", subagent_type: "general-purpose", name: "helper", run_in_background: false }],
    ["SendMessage", { to: "helper", message: "xs-mark-own-subagent", summary: "x" }],
  ];
  scripts.helper = [];
  await tomo.turn("script=tout go");
  expect(await until(() => seen("helper", "xs-mark-own-subagent"))).toBe(true);
  const tomoSide = bodies.filter((b) => b.who === "tout");
  expect(tomoSide.length).toBeGreaterThan(0);
  expect(tomoSide.every((b) => !JSON.parse(b.text).tools.includes("ListAgents"))).toBe(true);
  expect(last("tout")).toContain("Not sent: SendMessage here reaches only a subagent this session started");
  expect(await until(() => seen("pout", "xs-mark-outbound"), 200)).toBe(false);
  await tomo.close();
  await peer.close();
}, 60_000);
