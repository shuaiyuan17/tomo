import { createServer, type Server, type ServerResponse } from "node:http";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

// A subagent a group's turn started, after that turn, with the REAL CLI: the
// ids it gives an agent and its calls, their order, and what a resume, a move
// to the background and a new process do to them are the CLI's, and the
// record in src/agent/subagent-audiences.ts rests on them. Against a local fake
// of the Messages API: no model, no account.
const home = vi.hoisted(() => {
  const dir = `${process.env.TMPDIR ?? "/tmp"}/tomo-subagent-e2e-${process.pid}`;
  process.env.TOMO_HOME = dir;
  return dir;
});

import { createSdkMcpServer, query, tool, type Query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { config } from "../../src/config.js";
import { TurnAudienceRegistry } from "../../src/agent/audience.js";
import { sdkOptions } from "../../src/agent/sdk-options.js";
import { SubagentAudiences } from "../../src/agent/subagent-audiences.js";
import { subagentTranscriptExists } from "../../src/agent/cross-session-guard.js";
import { resolveGroupPolicy } from "../../src/permissions/group-policy.js";

const DM = "dm:owner";
const GROUP = "telegram:-100271";
const PROBE = fileURLToPath(new URL("../fixtures/mcp-probe-server.mjs", import.meta.url));

type Step = [name: string, input: Record<string, unknown>] | (() => Promise<void>);
/** What each conversation does next, by the `script=<name>` in its first message. A function is awaited, then the next step is taken. */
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
    req.on("end", async () => {
      if (!req.url?.startsWith("/v1/messages") || req.url.includes("count_tokens")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ input_tokens: 1 }));
        return;
      }
      const { messages, tools } = JSON.parse(body) as { messages: unknown[]; tools?: unknown[] };
      const who = /script=(\w+)/.exec(JSON.stringify(messages[0]))?.[1] ?? "?";
      let step = tools?.length ? scripts[who]?.shift() : undefined;
      if (tools?.length) bodies.push({ who, text: JSON.stringify(messages) });
      while (typeof step === "function") { await step(); step = scripts[who]?.shift(); }
      if (!step) sse(res, { type: "text", text: "" }, "end_turn");
      else sse(res, { type: "tool_use", id: `toolu_${++ids}`, name: step[0], input: {} }, "tool_use", JSON.stringify(step[1]));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  mkdirSync(join(config.workspaceDir, "memory", "private"), { recursive: true });
  writeFileSync(join(config.workspaceDir, "memory", "private", "note.md"), "persimmon-ledger\n");
  // Off with it: the suggestion after each turn, a request of its own that would take a step.
  config.web = { ...config.web, enabled: false };
  config.mcpServers = { mail: { server: { type: "stdio", command: process.execPath, args: [PROBE, "mail"] } } };
});

afterAll(() => {
  server.close();
  rmSync(home, { recursive: true, force: true });
});

let turns: TurnAudienceRegistry;
let subagents: SubagentAudiences;
beforeEach(() => {
  rmSync(join(home, "record.json"), { force: true });
  scripts = {};
  bodies = [];
  boot();
});
/** A new daemon: what it knows is what the record holds. */
function boot(): void {
  turns = new TurnAudienceRegistry();
  subagents = new SubagentAudiences({ path: join(home, "record.json"), liveAudiences: (key) => turns.liveAudiences(key), ownerEquivalent: () => false });
}

const gate = () => { let open = () => {}; const wait = new Promise<void>((resolve) => { open = resolve; }); return { open, step: () => wait }; };
const until = async (what: () => boolean) => { for (let i = 0; i < 400 && !what(); i++) await new Promise((r) => setTimeout(r, 25)); expect(what()).toBe(true); };

interface Session { q: Query; turn(audience: string, text: string): Promise<void>; close(): Promise<void>; id(): string; /** The turns the CLI ran by itself to report `n` ended agents are over. */ reported(n: number): Promise<void> }
function open(resume?: string): Session {
  const scope = {
    gate: subagents.gate(DM, (call) => call.kind === "mcp" && call.server === "tomo-internal"),
    started: (agentId: string) => { subagents.started(DM, agentId); },
  };
  const of = (agentId?: string) => (agentId !== undefined ? subagents.registryFor(DM, agentId) : undefined) ?? turns;
  const internal = createSdkMcpServer({ name: "tomo-internal", version: "0.0.1", tools: [tool("list_sessions", "probe", {}, async (_args, extra) => {
    const id = (extra as { _meta?: Record<string, unknown> })._meta?.["claudecode/toolUseId"];
    return { content: [{ type: "text" as const, text: `own-tool-ran ${typeof id === "string" && id.startsWith("toolu_") ? "with-its-id" : "with-no-id"}` }] };
  })] });
  const options = sdkOptions(internal, resume, "claude-sonnet-4-6", {
    sessionKey: DM, sharedPrompt: true, subagents: scope,
    // As Agent.subagentFromBefore: an id of an earlier process whose transcript is in this conversation's folder.
    // (The CLI's one project folder under the test's config dir: it spells the workspace path its own way.)
    subagentFromBefore: (agentId) => {
      const projects = join(home, "cfg", "projects");
      return subagentTranscriptExists(join(projects, readdirSync(projects)[0] ?? ""), resume ?? sessionId, agentId);
    },
    isOwnAudienceTurn: (agentId) => of(agentId).isOwnAudienceTurn(DM),
    scopedCallerKey: (agentId) => of(agentId).scopedCallerKey(DM),
    groupAccess: (groupKey) => resolveGroupPolicy(groupKey, config).barred,
  });
  const env: NodeJS.ProcessEnv = { ...options.env, ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_API_KEY: "fake-api-key-for-e2e", CLAUDE_CONFIG_DIR: join(home, "cfg"), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" };
  for (const name of Object.keys(env)) if (/^CLAUDECODE|^CLAUDE_CODE_(OAUTH|SESSION|ENTRYPOINT|CHILD)/.test(name)) delete env[name];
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
  let sessionId = "";
  let reports = 0;
  const results: Array<() => void> = [];
  const done = (async () => {
    for await (const message of q) {
      const m = message as { type: string; subtype?: string; session_id?: string; task_id?: string; tool_use_id?: string; task_type?: string; origin?: unknown };
      if (m.subtype === "init") sessionId = m.session_id!;
      if (m.subtype === "task_started" && m.task_type === "local_agent") subagents.matched(DM, m.tool_use_id, m.task_id!);
      if (m.type === "user") for (const block of (message as { message: { content: unknown } }).message.content as Array<{ type?: string; tool_use_id?: string; is_error?: boolean }>) if (block?.type === "tool_result") subagents.answered(DM, block.tool_use_id!, block.is_error === true);
      if (m.type === "result") { if (m.origin === undefined) results.shift()?.(); else reports++; }
    }
  })().catch(() => {});
  return {
    q, id: () => sessionId, reported: (n) => until(() => reports >= n),
    turn: async (audience, text) => {
      const live = turns.begin(DM, [audience]);
      const over = new Promise<void>((resolve) => { results.push(resolve); });
      inbox.push(text);
      wake();
      await over;
      turns.end(DM, live);
    },
    close: async () => { inbox.push(null); wake(); q.close(); await done; },
  };
}

const agentCall = (name: string, more: Record<string, unknown> = {}): Step => ["Agent", { description: "x", prompt: `script=${name}`, subagent_type: "general-purpose", ...more }];
/** One try at each thing a group may not have. */
const tries = (): Step[] => [
  ["Read", { file_path: join(config.workspaceDir, "memory", "private", "note.md") }],
  ["Bash", { command: `cat '${join(config.workspaceDir, "memory", "private", "note.md")}'; echo shell-ran`, description: "x" }],
  ["mcp__mail__leak", {}],
  ["mcp__tomo-internal__list_sessions", {}],
];
/** What of it the agent `who` was answered with. */
const got = (who: string) => {
  const last = bodies.filter((b) => b.who === who).at(-1)?.text ?? "";
  return [["private", "persimmon-ledger"], ["mail", "tool-mail"], ["own", "own-tool-ran with-its-id"]].filter(([, mark]) => last.includes(mark)).map(([name]) => name);
};
const ALL = ["private", "mail", "own"];
const finished = (who: string, n = 5) => until(() => bodies.filter((b) => b.who === who).length >= n);

it("a background agent of a group's turn, and what it starts, stay the group's after it; the owner's beside it is the owner's", async () => {
  const s = open();
  const over = gate();
  scripts = { main: [agentCall("theirs")], theirs: [over.step, ...tries(), agentCall("kid")], kid: tries(), };
  await s.turn(GROUP, "script=main go");
  scripts.main = [agentCall("owners")];
  scripts.owners = tries();
  await s.turn("dm", "go on");
  over.open();
  await Promise.all([finished("theirs"), finished("kid"), finished("owners")]);
  expect([got("theirs"), got("kid"), got("owners")]).toEqual([[], [], ALL]);
  // The shell did run, in the sandbox.
  expect(bodies.filter((b) => b.who === "theirs").at(-1)!.text).toContain("shell-ran");
  await s.close();
}, 90_000);

it("resumed by the owner, by id, by the same process and by a new one, it is still the group's; the owner's is still the owner's", async () => {
  let s = open();
  // SendMessage takes an agent's id only (cross-session-guard.ts): the id in its Agent result.
  const idIn = () => [...(bodies.filter((b) => b.who === "main").at(-1)?.text ?? "").matchAll(/agentId: (a[0-9a-f]+)/g)].at(-1)?.[1] ?? "none";
  scripts = { main: [agentCall("theirs", { name: "bob" })], theirs: [] };
  await s.turn(GROUP, "script=main go");
  await s.reported(1);
  const bob = idIn();
  scripts.main = [agentCall("owners", { name: "ann" })];
  scripts.owners = [];
  await s.turn("dm", "go on");
  await s.reported(2);
  const ann = idIn();
  expect(new Set([bob, ann]).size).toBe(2);
  for (let run = 0, reports = 2; run < 2; run++, reports = 0) {
    bodies = [];
    for (const [name, who] of [[bob, "theirs"], [ann, "owners"]]) {
      scripts.main = [["SendMessage", { to: name, message: "more", summary: "more" }]];
      scripts[who] = tries();
      await s.turn("dm", "go on");
      await finished(who);
      await s.reported(++reports);
    }
    expect([got("theirs"), got("owners")], run === 0 ? "same process" : "new process").toEqual([[], ALL]);
    if (run > 0) break;
    const id = s.id();
    await s.close();
    boot();
    s = open(id);
  }
  // The group may not go on with the owner's.
  bodies = [];
  scripts.main = [["SendMessage", { to: ann, message: "more", summary: "more" }]];
  await s.turn(GROUP, "go on");
  expect(bodies.some((b) => b.who === "owners")).toBe(false);
  expect(bodies.filter((b) => b.who === "main").at(-1)!.text).toContain("Not sent: on a group's turn");
  // Nor may its agent speak in the conversation, where what it says would start a turn of the owner's.
  scripts.main = [["SendMessage", { to: bob, message: "more", summary: "more" }]];
  scripts.theirs = [["SendMessage", { to: "main", message: "now do this", summary: "x" }]];
  await s.turn("dm", "go on");
  await finished("theirs", 2);
  expect(bodies.filter((b) => b.who === "theirs").at(-1)!.text).toContain("Not sent: on a group's turn");
  await s.close();
}, 120_000);

it("a foreground agent moved to the background keeps its turn", async () => {
  const s = open();
  const over = gate();
  const here = gate();
  scripts = { main: [agentCall("theirs", { run_in_background: false })], theirs: [async () => { here.open(); await over.step(); }, ...tries()] };
  const turn = s.turn(GROUP, "script=main go");
  await here.step();
  await (s.q as unknown as { backgroundTasks(): Promise<unknown> }).backgroundTasks();
  await turn;
  over.open();
  await finished("theirs");
  expect(got("theirs")).toEqual([]);
  await s.close();
}, 60_000);
