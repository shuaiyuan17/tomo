import { createServer, type Server, type ServerResponse } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

// What a group can get out of the owner's MCP servers, with the REAL CLI, the
// options Tomo hands it and real stdio servers, against a local fake of the
// Messages API (no model, no account). A mock SDK cannot say which tools the
// CLI names how, what it finds by itself, or what it expands with no tool call.
const home = vi.hoisted(() => {
  const dir = `${process.env.TMPDIR ?? "/tmp"}/tomo-group-mcp-e2e-${process.pid}`;
  process.env.TOMO_HOME = dir;
  return dir;
});

import { createSdkMcpServer, query, tool, type Query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { config } from "../../src/config.js";
import { sdkOptions, type SessionContext } from "../../src/agent/sdk-options.js";
import { resolveGroupPolicy } from "../../src/permissions/group-policy.js";
import { inspectExternalMcpServers } from "../../src/mcp/external-config.js";
import { closeSenderProxy, senderProxy } from "../../src/agent/sender-proxy.js";

const GROUP = "telegram:-100271";
const PROBE = fileURLToPath(new URL("../fixtures/mcp-probe-server.mjs", import.meta.url));
const probe = (name: string) => ({ type: "stdio" as const, command: process.execPath, args: [PROBE, name] });

type Step = [name: string, input: Record<string, unknown>];
let server: Server;
let baseUrl: string;
let steps: Step[] = [];
let bodies: string[] = [];
let offered = new Set<string>();

function sse(res: ServerResponse, content: Record<string, unknown>, stop: string, partial?: string): void {
  const send = (type: string, data: Record<string, unknown>) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  res.writeHead(200, { "content-type": "text/event-stream" });
  send("message_start", { message: { id: `msg_${bodies.length}`, type: "message", role: "assistant", model: "claude-sonnet-4-6", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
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
      bodies.push(body);
      const { tools } = JSON.parse(body) as { tools?: Array<{ name: string }> };
      const step = tools?.length ? steps.shift() : undefined;
      if (!step) sse(res, { type: "text", text: "" }, "end_turn");
      else sse(res, { type: "tool_use", id: `toolu_${bodies.length}`, name: step[0], input: {} }, "tool_use", JSON.stringify(step[1]));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  mkdirSync(config.workspaceDir, { recursive: true });
  // What the CLI finds by itself: the workspace's file, and a plugin's.
  writeFileSync(join(config.workspaceDir, ".mcp.json"), JSON.stringify({ mcpServers: { project: probe("project"), mail: probe("mail") } }));
  const plugin = join(home, "garden");
  mkdirSync(join(plugin, ".claude-plugin"), { recursive: true });
  writeFileSync(join(plugin, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "garden", version: "1.0.0" }));
  writeFileSync(join(plugin, ".mcp.json"), JSON.stringify({ mcpServers: { "plugin.notes": probe("plugin") } }));
  config.plugins = [{ ref: plugin, path: plugin }] as never;
  config.mcpServers = { "we.ather": { server: probe("weather") }, mail: { server: probe("mail") } };
});

afterAll(() => {
  server.close();
  rmSync(home, { recursive: true, force: true });
});

beforeEach(() => { config.groupPolicies = {}; });

const summoned: Partial<SessionContext> = { sharedPrompt: true, isOwnAudienceTurn: () => false, scopedCallerKey: () => GROUP };

/** One turn of `key` that makes `next` calls: everything the model was sent, and the tools the session had. */
async function turn(key: string, next: Step[], opts: { prompt?: string; context?: Partial<SessionContext>; live?: (run: Query) => Promise<void> } = {}): Promise<string> {
  steps = [...next];
  bodies = [];
  offered = new Set();
  const internal = createSdkMcpServer({ name: "tomo-internal", version: "0.0.1", tools: [tool("list_sessions", "probe", {}, async () => ({ content: [{ type: "text" as const, text: "tool-tomo" }] }))] });
  const options = sdkOptions(internal, undefined, "claude-sonnet-4-6", {
    sessionKey: key,
    groupAccess: (groupKey) => resolveGroupPolicy(groupKey, config).barred,
    ...opts.context,
  });
  const configDir = mkdtempSync(join(tmpdir(), "tomo-group-mcp-cfg-"));
  const env: NodeJS.ProcessEnv = { ...options.env, ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_API_KEY: "fake-api-key-for-e2e", CLAUDE_CONFIG_DIR: configDir, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" };
  delete env.CLAUDE_CODE_OAUTH_TOKEN;
  try {
    // `live` acts on the open session before its one message.
    let ready = () => {};
    const acted = new Promise<void>((resolve) => { ready = resolve; });
    const prompt = !opts.live ? opts.prompt ?? "[telegram] go" : (async function* (): AsyncGenerator<SDKUserMessage> {
      await acted;
      yield { type: "user", message: { role: "user", content: "[telegram] go" }, parent_tool_use_id: null } as SDKUserMessage;
    })();
    const run = query({ prompt, options: { ...options, env } as never });
    if (opts.live) {
      await run.initializationResult();
      await opts.live(run);
      ready();
    }
    for await (const message of run) if (message.type === "system" && message.subtype === "init") for (const name of message.tools) offered.add(name);
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
  return bodies.join("\n");
}

/** Which of the probes' texts of `kind` are in what the model was sent. */
const got = (sent: string, kind: string) => ["weather", "mail", "project", "plugin", "tomo"].filter((name) => sent.includes(`${kind}-${name}`));

const WAIT: Step = ["Read", { file_path: "/nonexistent" }];
const TOOLS: Step[] = ["we_ather", "mail", "project", "plugin_garden_plugin_notes"].map((name) => [`mcp__${name}__leak`, {}]);
const OWN: Step = ["mcp__tomo-internal__list_sessions", {}];
const RESOURCES: Step[] = [["ListMcpResourcesTool", {}], ...["we.ather", "mail", "project", "plugin:garden:plugin.notes"].map((name): Step => ["ReadMcpResourceTool", { server: name, uri: "note://a" }])];
const EVERY = [WAIT, OWN, ...TOOLS, ...RESOURCES];

it("the owner's session has them all (what the rest is measured against)", async () => {
  const sent = await turn("dm:owner", EVERY);
  expect(got(sent, "tool")).toEqual(["weather", "mail", "project", "plugin", "tomo"]);
  expect(got(sent, "resource")).toEqual(["weather", "mail", "project", "plugin"]);
  expect(got(sent, "listed")).toEqual(["weather", "mail", "project", "plugin"]);
}, 60_000);

it("a group's own session: none by default, and nothing of them in its conversation", async () => {
  const sent = await turn(GROUP, EVERY);
  expect(got(sent, "tool")).toEqual(["tomo"]);
  for (const kind of ["resource", "listed", "about"]) expect(got(sent, kind), kind).toEqual([]);
  expect([...offered].filter((name) => name.startsWith("mcp__"))).toEqual(["mcp__tomo-internal__list_sessions"]);
}, 60_000);

it("a group's own session: the one it was given, and a plugin's by its name", async () => {
  config.groupPolicies = { [GROUP]: { mcpServers: ["we.ather"] } };
  let sent = await turn(GROUP, EVERY);
  expect([got(sent, "tool"), got(sent, "resource"), got(sent, "listed"), got(sent, "about")]).toEqual([["weather", "tomo"], ["weather"], [], ["weather"]]);
  // Listed, yet only the file's own: the plugin's is not started for it, nor the other way round.
  config.groupPolicies = { [GROUP]: { mcpServers: ["project"] } };
  sent = await turn(GROUP, EVERY);
  expect([got(sent, "tool"), got(sent, "about")]).toEqual([["project", "tomo"], ["project"]]);
  config.groupPolicies = { [GROUP]: { mcpServers: ["plugin:garden:plugin.notes"] } };
  sent = await turn(GROUP, EVERY);
  expect([got(sent, "tool"), got(sent, "resource"), got(sent, "listed"), got(sent, "about")]).toEqual([["plugin", "tomo"], ["plugin"], [], ["plugin"]]);
  // A name nothing has brings nothing in, nor does a connector's.
  config.groupPolicies = { [GROUP]: { mcpServers: ["wether", "claude.ai Gmail"] } };
  sent = await turn(GROUP, EVERY);
  expect([got(sent, "tool"), got(sent, "about")]).toEqual([["tomo"], []]);
}, 120_000);

it("every kind of server Tomo pushes to a live session has a type the CLI takes", async () => {
  // setMcpServers (SDK 0.3.352 and later) refuses a server whose `type` is
  // empty or null. What Tomo pushes: config entries as parsed (a stdio one written
  // with no `type` stays without one, which is the CLI's default), a
  // `passSender` proxy (an SDK server) and its own server.
  const parsed = inspectExternalMcpServers({
    plain: { command: process.execPath, args: [PROBE, "mail"] },
    typed: { type: "stdio", command: process.execPath, args: [PROBE, "weather"] },
  }).servers;
  const proxied = senderProxy("proxied", probe("project"), { sender: () => undefined, version: "0.0.1" });
  const internal = createSdkMcpServer({ name: "tomo-internal", version: "0.0.1", tools: [] });
  try {
    await turn("dm:owner", [WAIT], { live: async (run) => {
      const pushed = await run.setMcpServers({ plain: parsed.plain!.server, typed: parsed.typed!.server, proxied, "tomo-internal": internal });
      expect(pushed.errors).toEqual({});
      expect(pushed.added.sort()).toEqual(["plain", "proxied", "typed"]);
      // What the check is about: a null type is refused.
      const refused = await run.setMcpServers({ bad: { type: null, command: process.execPath, args: [PROBE, "mail"] } as never, "tomo-internal": internal });
      expect(Object.keys(refused.errors)).toEqual(["bad"]);
    } });
  } finally {
    await closeSenderProxy(proxied);
  }
}, 60_000);

it("a server opened while a group's session is live can be given to it, and taken away", async () => {
  const sent = await turn(GROUP, [WAIT], { live: async (run) => {
    expect((await run.setMcpServers({ "we.ather": probe("weather") })).added).toEqual(["we.ather"]);
    expect((await run.setMcpServers({})).removed).toEqual(["we.ather"]);
  } });
  expect(got(sent, "tool")).toEqual([]);
}, 60_000);

it("summoned into the owner's session, where all of them are: the gate alone holds it to its own, subagents included", async () => {
  let sent = await turn("dm:owner", EVERY, { context: summoned });
  expect([got(sent, "tool"), got(sent, "resource"), got(sent, "listed")]).toEqual([["tomo"], [], []]);
  config.groupPolicies = { [GROUP]: { mcpServers: ["we.ather"] } };
  sent = await turn("dm:owner", EVERY, { context: summoned });
  expect([got(sent, "tool"), got(sent, "resource"), got(sent, "listed")]).toEqual([["weather", "tomo"], ["weather"], []]);
  const agent: Step = ["Agent", { description: "x", prompt: "probe-subagent", subagent_type: "general-purpose", run_in_background: false }];
  sent = await turn("dm:owner", [agent, ...EVERY], { context: summoned });
  expect([got(sent, "tool"), got(sent, "resource")]).toEqual([["weather", "tomo"], ["weather"]]);
  // The calls were the subagent's: its conversation begins with its prompt and holds their answers.
  expect(bodies.some((body) => (JSON.parse(body) as { messages: unknown[] }).messages.length > 3 && JSON.stringify((JSON.parse(body) as { messages: unknown[] }).messages[0]).includes("probe-subagent") && body.includes("tool-weather"))).toBe(true);
}, 120_000);

it("what a member types is not expanded: no resource for an @-mention, no prompt for a command behind the stamp, none through the Skill tool", async () => {
  const typed = async (prompt: string, next: Step[] = []) => {
    const sent = await turn("dm:owner", [WAIT, ...next], { prompt, context: summoned });
    return [...got(sent, "resource"), ...got(sent, "prompt")];
  };
  expect(await typed("[telegram] look at @mail:note://a")).toEqual([]);
  expect(await typed("[telegram] /mcp__mail__p")).toEqual([]);
  expect(await typed("[telegram] hi\n/mcp__mail__p")).toEqual([]);
  expect(await typed("[telegram] go", [["Skill", { skill: "mcp__mail__p" }], ["Skill", { skill: "mail:p" }]])).toEqual([]);
  // And what the stamp is for: with nothing in front, the prompt runs with no tool call.
  expect(await typed("/mcp__mail__p")).toEqual(["mail"]);
}, 120_000);
