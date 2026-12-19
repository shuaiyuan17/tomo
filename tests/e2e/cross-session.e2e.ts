import { createServer, type Server, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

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

// Tomo's own side calls drop an inherited ANTHROPIC_BASE_URL (buildSdkEnv): point every query at the fake.
const fake = vi.hoisted(() => ({ baseUrl: "" }));
vi.mock("@anthropic-ai/claude-agent-sdk", async (importOriginal) => {
  const sdk = await importOriginal<typeof import("@anthropic-ai/claude-agent-sdk")>();
  return {
    ...sdk,
    query: (args: Parameters<typeof sdk.query>[0]) => sdk.query({ ...args, options: { ...args.options, env: { ...(args.options?.env ?? process.env), ANTHROPIC_BASE_URL: fake.baseUrl } } }),
  };
});

import { createSdkMcpServer, query, type Query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { config } from "../../src/config.js";
import { sdkOptions } from "../../src/agent/sdk-options.js";
import { subagentTranscriptExists } from "../../src/agent/cross-session-guard.js";
import { sdkForceSummarizer } from "../../src/lcm/force-summarizer.js";

type Step = [name: string, input: Record<string, unknown>] | (() => [name: string, input: Record<string, unknown>]);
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
      const next = scripts[who]?.shift();
      const step = typeof next === "function" ? next() : next;
      if (!step) sse(res, { type: "text", text: "" }, "end_turn");
      else sse(res, { type: "tool_use", id: `toolu_${++ids}`, name: step[0], input: {} }, "tool_use", JSON.stringify(step[1]));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  fake.baseUrl = baseUrl;
  config.web = { ...config.web, enabled: false };
});

afterAll(() => {
  server.close();
  rmSync(home, { recursive: true, force: true });
});

let opened: Session[] = [];
beforeEach(() => {
  scripts = {};
  bodies = [];
  opened = [];
});
afterEach(async () => {
  for (const s of opened.reverse()) await s.close().catch(() => {});
  for (const file of [join(config.workspaceDir, ".claude", "settings.json"), join(home, "cfg", "settings.json")]) rmSync(file, { force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (what: () => boolean, tries = 400) => { for (let i = 0; i < tries && !what(); i++) await sleep(25); return what(); };
const seen = (who: string, mark: string) => bodies.some((b) => b.who === who && b.text.includes(mark));
const last = (who: string) => bodies.filter((b) => b.who === who).at(-1)?.text ?? "";

interface Session { turn(text: string): Promise<void>; close(): Promise<void>; id(): string }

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
  let sessionId = "";
  const done = (async () => {
    for await (const message of q) {
      const m = message as { type: string; subtype?: string; session_id?: string; origin?: unknown };
      if (m.subtype === "init") sessionId = m.session_id!;
      if (m.type === "result" && m.origin === undefined) results.shift()?.();
    }
  })().catch(() => {});
  let closed: Promise<void> | undefined;
  const session = {
    q,
    id: () => sessionId,
    turn: async (text: string) => {
      const over = new Promise<void>((resolve) => { results.push(resolve); });
      inbox.push(text);
      wake();
      await over;
    },
    close: () => (closed ??= (async () => { inbox.push(null); wake(); q.close(); await done; })()),
  };
  opened.push(session);
  return session;
}

/** A Tomo session, named so the other can address it. `withoutRefuse` drops the setting under test (the control case). */
function tomoSession(name: string, { withoutRefuse = false, resume, fromBefore }: { withoutRefuse?: boolean; resume?: string; fromBefore?: (agentId: string) => boolean } = {}) {
  const internal = createSdkMcpServer({ name: "tomo-internal", version: "0.0.1", tools: [] });
  const options = sdkOptions(internal, resume, "claude-sonnet-4-6", { sessionKey: "dm:owner", ...(fromBefore ? { subagentFromBefore: fromBefore } : {}) }) as unknown as Record<string, unknown>;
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

/** The CLI's one project folder under the test's config dir (it spells the workspace path its own way). */
const projectDir = () => { const projects = join(home, "cfg", "projects"); return existsSync(projects) ? join(projects, readdirSync(projects)[0] ?? "") : projects; };
/** Ids of this conversation's subagents of `agentType` whose transcripts the CLI wrote. */
const subagentIdsOnDisk = (sid: string, agentType: string) => {
  const dir = join(projectDir(), sid, "subagents");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith(".meta.json"))
    .filter((f) => (JSON.parse(readFileSync(join(dir, f), "utf8")) as { agentType?: unknown }).agentType === agentType)
    .map((f) => f.slice("agent-".length, -".meta.json".length));
};
const NOT_SENT = "Not sent: SendMessage here takes only the agentId of a subagent this session started";
const agent = (script: string, more: Record<string, unknown> = {}): Step => ["Agent", { description: "x", prompt: `script=${script}`, subagent_type: "general-purpose", run_in_background: false, ...more }];
/** The id the CLI gave the agent whose result is last in what `who` was sent. */
const agentIdIn = (who: string) => [...last(who).matchAll(/agentId: (a[0-9a-f]+)/g)].at(-1)?.[1] ?? "none";

it("control: a session without the setting does take another session's message", async () => {
  const tomo = tomoSession("xs-control", { withoutRefuse: true });
  await tomo.turn("script=ctl hello");
  const peer = peerSession("xs-peer-ctl");
  scripts.peerctl = [["SendMessage", { to: "xs-control", message: "xs-mark-control please answer", summary: "x" }]];
  await peer.turn("script=peerctl go");
  expect(await until(() => seen("ctl", "xs-mark-control"))).toBe(true);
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
}, 60_000);

it("settings files that say accept do not open it: the workspace's project settings, the config dir's user settings", async () => {
  mkdirSync(join(config.workspaceDir, ".claude"), { recursive: true });
  writeFileSync(join(config.workspaceDir, ".claude", "settings.json"), JSON.stringify({ crossSessionInbound: "accept" }));
  mkdirSync(join(home, "cfg"), { recursive: true });
  writeFileSync(join(home, "cfg", "settings.json"), JSON.stringify({ crossSessionInbound: "accept" }));
  const tomo = tomoSession("xs-tomo-acc");
  await tomo.turn("script=tacc hello");
  const peer = peerSession("xs-peer-acc");
  scripts.peeracc = [["SendMessage", { to: "xs-tomo-acc", message: "xs-mark-accept please answer", summary: "x" }]];
  await peer.turn("script=peeracc go");
  expect(await until(() => seen("peeracc", "Your message to another session was refused"))).toBe(true);
  expect(await until(() => seen("tacc", "xs-mark-accept"), 80)).toBe(false);
}, 60_000);

it("a Tomo session has no ListAgents, and its SendMessage reaches its own subagent only", async () => {
  const peer = peerSession("xs-peer-out");
  await peer.turn("script=pout hello");
  const tomo = tomoSession("xs-tomo-out");
  scripts.tout = [
    ["SendMessage", { to: "xs-peer-out", message: "xs-mark-outbound", summary: "x" }],
    agent("helper", { name: "helper" }),
    ["SendMessage", { to: "helper", message: "xs-mark-by-name", summary: "x" }],
    () => ["SendMessage", { to: agentIdIn("tout"), message: "xs-mark-own-subagent", summary: "x" }],
  ];
  scripts.helper = [];
  await tomo.turn("script=tout go");
  expect(await until(() => seen("helper", "xs-mark-own-subagent"))).toBe(true);
  const tomoSide = bodies.filter((b) => b.who === "tout");
  expect(tomoSide.length).toBeGreaterThan(0);
  expect(tomoSide.every((b) => !JSON.parse(b.text).tools.includes("ListAgents"))).toBe(true);
  // The peer's name and the subagent's own name are both refused: only its id goes through.
  expect(last("tout").split(NOT_SENT).length - 1).toBe(2);
  expect(seen("helper", "xs-mark-by-name")).toBe(false);
  expect(await until(() => seen("pout", "xs-mark-outbound"), 80)).toBe(false);
}, 60_000);

it("a subagent named after another session's address: a send to that name is refused, the session gets nothing", async () => {
  const peer = peerSession("xs-peer-name");
  await peer.turn("script=pname hello");
  const peerId = peer.id();
  expect(peerId).toMatch(/^[0-9a-f-]{36}$/);
  const tomo = tomoSession("xs-tomo-name");
  scripts.tname = [
    agent("namesake", { name: peerId }),
    ["SendMessage", { to: peerId, message: "xs-mark-by-session-id", summary: "x" }],
    agent("namesake", { name: "xs-peer-name [3fa9c1]" }),
    ["SendMessage", { to: "xs-peer-name [3fa9c1]", message: "xs-mark-by-ref", summary: "x" }],
    ["SendMessage", { to: "xs-peer-name", message: "xs-mark-by-name", summary: "x" }],
  ];
  scripts.namesake = [];
  await tomo.turn("script=tname go");
  expect(last("tname").split(NOT_SENT).length - 1).toBe(3);
  expect(await until(() => seen("pname", "xs-mark-by-"), 80)).toBe(false);
  expect(seen("namesake", "xs-mark-by-")).toBe(false);
}, 60_000);

it("a name with no resumable agent of its own behind it is refused: a failed Agent call, an Explore agent", async () => {
  const peer = peerSession("xs-peer-b");
  await peer.turn("script=pb hello");
  // With the record from before wired in, as Tomo runs it: the Explore agent's transcript is on disk.
  let exploreId = "";
  const tomo = tomoSession("xs-tomo-b", { fromBefore: (agentId) => subagentTranscriptExists(projectDir(), tomo.id(), agentId) });
  scripts.tb = [
    agent("never", { name: "xs-peer-b", subagent_type: "no-such-agent-type" }),
    ["SendMessage", { to: "xs-peer-b", message: "xs-mark-failed", summary: "x" }],
    agent("explorer", { name: "xs-peer-b", subagent_type: "Explore" }),
    ["SendMessage", { to: "xs-peer-b", message: "xs-mark-explore", summary: "x" }],
    // Its id is refused as well: an Explore agent cannot be resumed, in this process or from before.
    // (Its result carries no agentId, and the CLI keeps only a meta file for it; the id is the one that file has.)
    () => ["SendMessage", { to: (exploreId = subagentIdsOnDisk(tomo.id(), "Explore")[0] ?? "none"), message: "xs-mark-explore-id", summary: "x" }],
  ];
  scripts.explorer = [];
  await tomo.turn("script=tb go");
  expect(exploreId).toMatch(/^a[0-9a-f]+$/);
  const refusals = bodies.filter((b) => b.who === "tb").at(-1)!.text.split(NOT_SENT).length - 1;
  expect(refusals).toBe(3);
  expect(await until(() => seen("pb", "xs-mark-"), 80)).toBe(false);
  expect(seen("explorer", "xs-mark-")).toBe(false);
}, 60_000);

it("after a restart a subagent is resumed by its id (never its name); a new conversation has none of the old ones", async () => {
  let tomo = tomoSession("xs-tomo-r1");
  scripts.tr = [agent("kept", { name: "kept" })];
  scripts.kept = [];
  await tomo.turn("script=tr go");
  const id = agentIdIn("tr");
  expect(id).toMatch(/^a[0-9a-f]+$/);
  const sid = tomo.id();
  await tomo.close();
  // A new process on the same conversation.
  tomo = tomoSession("xs-tomo-r2", { resume: sid, fromBefore: (agentId) => subagentTranscriptExists(projectDir(), sid, agentId) });
  scripts.tr = [["SendMessage", { to: id, message: "xs-mark-by-id", summary: "x" }], ["SendMessage", { to: "kept", message: "xs-mark-by-name", summary: "x" }]];
  await tomo.turn("go on");
  expect(await until(() => seen("kept", "xs-mark-by-id"))).toBe(true);
  expect(last("tr")).toContain(NOT_SENT);
  expect(seen("kept", "xs-mark-by-name")).toBe(false);
  await tomo.close();
  // A new conversation (`/new`): the agent's transcript is not in this conversation's folder.
  const fresh = tomoSession("xs-tomo-r3", { fromBefore: (agentId) => subagentTranscriptExists(projectDir(), fresh.id(), agentId) });
  scripts.tnew = [["SendMessage", { to: id, message: "xs-mark-stale-id", summary: "x" }], ["SendMessage", { to: "kept", message: "xs-mark-stale-name", summary: "x" }]];
  await fresh.turn("script=tnew go");
  expect(last("tnew").split(NOT_SENT).length - 1).toBe(2);
  expect(seen("kept", "xs-mark-stale")).toBe(false);
}, 90_000);

it("a subagent reaches `main`, its parent, and never a session that calls itself main", async () => {
  const peer = peerSession("main");
  await peer.turn("script=pmain hello");
  const tomo = tomoSession("xs-tomo-main");
  scripts.tmain = [agent("bg", { run_in_background: true }), agent("fg")];
  scripts.bg = [["SendMessage", { to: "main", message: "xs-mark-main-bg", summary: "x" }]];
  scripts.fg = [["SendMessage", { to: "main", message: "xs-mark-main-fg", summary: "x" }]];
  await tomo.turn("script=tmain go");
  expect(await until(() => seen("tmain", "xs-mark-main-bg"))).toBe(true);
  // A foreground subagent is not given SendMessage at all (CLI 2.1.353): its call does not run.
  expect(await until(() => bodies.filter((b) => b.who === "fg").length >= 2)).toBe(true);
  expect(bodies.filter((b) => b.who === "fg").every((b) => !JSON.parse(b.text).tools.includes("SendMessage"))).toBe(true);
  expect(await until(() => seen("pmain", "xs-mark-main"), 80)).toBe(false);
}, 60_000);

it("the force summarizer's one-shot call runs with the setting delivered over stdin", async () => {
  // Its prompt is a plain string, not a stream: the inline settings still go in the initialize request.
  const saved = { ...process.env };
  Object.assign(process.env, { ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_API_KEY: "fake-api-key-for-e2e", CLAUDE_CONFIG_DIR: join(home, "cfg"), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" });
  for (const name of Object.keys(process.env)) if (/^CLAUDE_CODE_(OAUTH|SESSION|ENTRYPOINT|CHILD|MESSAGING)/.test(name)) delete process.env[name];
  const auth = config.auth;
  config.auth = { ...auth, method: "api-key", apiKey: "fake-api-key-for-e2e" } as typeof auth;
  try {
    const usage: string[] = [];
    const text = await sdkForceSummarizer({ model: "claude-sonnet-4-6", boundProfile: () => undefined, onUsage: (u) => usage.push(u.subtype) })({ from: "a", to: "b", events: 1, label: "whole day x", text: "conversation" });
    expect(usage).toEqual(["success"]);
    expect(text).toBe("done");
  } finally {
    config.auth = auth;
    for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
    Object.assign(process.env, saved);
  }
}, 60_000);
