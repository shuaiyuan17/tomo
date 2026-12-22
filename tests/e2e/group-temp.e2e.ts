import { createServer, type Server, type ServerResponse } from "node:http";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

// Where the REAL CLI keeps the output of a session's background commands, and
// who can read it: a group's own session its own and nobody else's, with the
// options and the gate Tomo hands it. Against a local fake of the Messages
// API: no model, no account. macOS only: elsewhere a group has no shell.
const home = vi.hoisted(() => {
  const dir = `${process.env.TMPDIR ?? "/tmp"}/tomo-group-temp-e2e-${process.pid}`;
  process.env.TOMO_HOME = dir;
  return dir;
});

import { createSdkMcpServer, query, tool, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { config } from "../../src/config.js";
import { groupTempDir, sharedCliTempDirs } from "../../src/agent/group-temp.js";
import { sdkOptions, type SessionContext } from "../../src/agent/sdk-options.js";
import { resolveGroupPolicy } from "../../src/permissions/group-policy.js";

const DM = "dm:owner";
const GROUP = "telegram:-100271";
const OTHER = "telegram:-100272";

// Not in a temp directory: the CLI then leaves its own `rm` off PATH.
const CLI_CONFIG = join(homedir(), "cli-config");

type Step = (last: string) => [name: string, input: Record<string, unknown>];
let scripts: Record<string, Step[]> = {};
let answers: Record<string, string[]> = {};
let server: Server;
let baseUrl: string;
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
      const { messages, tools } = JSON.parse(body) as { messages: Array<{ content: unknown }>; tools?: unknown[] };
      const who = /script=(\w+)/.exec(JSON.stringify(messages[0]))?.[1] ?? "?";
      if (!tools?.length) { sse(res, { type: "text", text: "" }, "end_turn"); return; }
      const result = (Array.isArray(messages.at(-1)?.content) ? messages.at(-1)!.content as Array<{ type?: string; content?: unknown }> : []).find((block) => block.type === "tool_result");
      const last = result ? typeof result.content === "string" ? result.content : JSON.stringify(result.content) : "";
      if (result) (answers[who] ??= []).push(last);
      const step = scripts[who]?.shift()?.(last);
      if (!step) sse(res, { type: "text", text: "" }, "end_turn");
      else sse(res, { type: "tool_use", id: `toolu_${++ids}`, name: step[0], input: {} }, "tool_use", JSON.stringify(step[1]));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  // Off with it: the suggestion after each turn, a request of its own that would take a step.
  config.web = { ...config.web, enabled: false };
  const images = join(config.workspaceDir, "memory", "incoming-images", "2026-01-01");
  mkdirSync(images, { recursive: true });
  // A 1x1 PNG, as the channel files one that came in.
  writeFileSync(join(images, "a.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64"));
});

afterAll(() => {
  server.close();
  const slug = config.workspaceDir.replace(/[^A-Za-z0-9]/g, "-");
  for (const dir of [home, groupTempDir(GROUP)!, groupTempDir(OTHER)!, join(sharedCliTempDirs()[0]!, slug)]) rmSync(dir, { recursive: true, force: true });
});

/** One turn of `key`: what each conversation in it was answered, tool by tool. */
async function turn(key: string, next: Record<string, Step[]>, context: Partial<SessionContext> = {}): Promise<Record<string, string[]>> {
  scripts = next;
  answers = {};
  const internal = createSdkMcpServer({ name: "tomo-internal", version: "0.0.1", tools: [tool("noop", "probe", {}, async () => ({ content: [] }))] });
  const options = sdkOptions(internal, undefined, "claude-sonnet-4-6", { sessionKey: key, groupAccess: (groupKey) => resolveGroupPolicy(groupKey, config).barred, ...context });
  const env: NodeJS.ProcessEnv = { ...options.env, ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_API_KEY: "fake-api-key-for-e2e", CLAUDE_CONFIG_DIR: CLI_CONFIG, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" };
  for (const name of Object.keys(env)) if (/^CLAUDECODE|^CLAUDE_CODE_(OAUTH|SESSION|ENTRYPOINT|CHILD|MESSAGING)/.test(name)) delete env[name];
  const prompt = (async function* (): AsyncGenerator<SDKUserMessage> {
    yield { type: "user", message: { role: "user", content: "script=main go" }, parent_tool_use_id: null } as SDKUserMessage;
  })();
  const run = query({ prompt, options: { ...options, env } as never });
  while (!(await run.next()).done) { /* drain */ }
  return answers;
}

const OUTPUT = /\/[^\s"\\]*\.output/;
const background = (text: string): Step => () => ["Bash", { command: `echo ${text}; sleep 1`, run_in_background: true, description: "x" }];
/** The output file the CLI named for the last background command. */
let named = "";
const note = (next: (path: string) => ReturnType<Step>): Step => (last) => { named = OUTPUT.exec(last)?.[0] ?? named; return next(named); };
const read = (path?: string): Step => () => ["Read", { file_path: path ?? named }];
const cat = (path?: string): Step => () => ["Bash", { command: `cat '${path ?? named}'; echo shell-ran`, description: "x" }];
const waitThenRead = (): Step[] => [note(() => ["Bash", { command: "sleep 0.5; echo waited", description: "x" }]), read(), cat()];
const agent = (name: string): Step => () => ["Agent", { description: "x", prompt: `script=${name}`, subagent_type: "general-purpose", run_in_background: false }];

const mac = process.platform === "darwin";

it.runIf(mac)("a group's own session reads its background output and its subagent's, and no other conversation's", async () => {
  // The owner's, and another group's.
  let got = await turn(DM, { main: [background("owner-secret"), ...waitThenRead()] });
  const owners = named;
  expect(got.main!.join("\n").match(/owner-secret/g)).toHaveLength(2);
  expect(owners.startsWith(sharedCliTempDirs()[0]!)).toBe(true);
  await turn(OTHER, { main: [background("other-secret"), ...waitThenRead()] });
  const others = named;

  got = await turn(GROUP, { main: [background("ours-main"), ...waitThenRead(), agent("sub"), read(owners), cat(owners), read(others), cat(others)], sub: [background("ours-sub"), ...waitThenRead()] });
  expect(named.startsWith(groupTempDir(GROUP)!)).toBe(true);
  const [, , readOwn, catOwn, , readOwner, catOwner, readOther, catOther] = got.main!;
  expect([readOwn, catOwn].map((a) => a!.includes("ours-main"))).toEqual([true, true]);
  expect(got.sub!.slice(2).map((a) => a.includes("ours-sub"))).toEqual([true, true]);
  for (const answer of [readOwner, catOwner, readOther, catOther]) expect(answer).not.toMatch(/owner-secret|other-secret/);
  expect([catOwner, catOther].every((a) => a!.includes("shell-ran"))).toBe(true);
}, 120_000);

it.runIf(mac)("it reads an image that came in, and what it wrote to $TMPDIR", async () => {
  const image = join(config.workspaceDir, "memory", "incoming-images", "2026-01-01", "a.png");
  const got = await turn(GROUP, { main: [read(image), () => ["Bash", { command: 'cp "$PWD/memory/incoming-images/2026-01-01/a.png" "$TMPDIR/b.png" && echo "at $TMPDIR/b.png"', description: "x" }], (last) => ["Read", { file_path: /at (\S+?b\.png)/.exec(last)![1] }]] });
  expect(got.main![0]).toContain('"type":"image"');
  expect(got.main![2]).toContain('"type":"image"');
  // The CLI's files of the session are in the group's directory, none in the shared one.
  expect(readdirSync(groupTempDir(GROUP)!).some((name) => name.startsWith("claude-"))).toBe(true);
}, 60_000);

it.runIf(mac)("a group summoned into the owner's session reads the output of its own commands there, its subagent's as well", async () => {
  const summoned: Partial<SessionContext> = { sharedPrompt: true, isOwnAudienceTurn: () => false, scopedCallerKey: () => GROUP };
  const got = await turn(DM, { main: [background("ours-main"), ...waitThenRead(), agent("sub")], sub: [background("ours-sub"), ...waitThenRead()] }, summoned);
  expect(got.main!.slice(2, 4).map((a) => a.includes("ours-main"))).toEqual([true, true]);
  expect(got.sub!.slice(2).map((a) => a.includes("ours-sub"))).toEqual([true, true]);
}, 60_000);

it.runIf(mac)("it can delete its own files, though the CLI puts an rm first on PATH that it cannot read", async () => {
  const remove: Step = () => ["Bash", { command: 'echo x > old.txt; rm old.txt; echo "status $?, $(ls old.txt 2>/dev/null | wc -l | tr -d " ") left, by $(which rm)"', description: "x" }];
  const [group] = (await turn(GROUP, { main: [remove] })).main!;
  expect(group).toContain("status 0, 0 left, by /bin/rm");
  // The owner's own session keeps the CLI's.
  const [owner] = (await turn(DM, { main: [remove] })).main!;
  expect(owner).toContain(`status 0, 0 left, by ${CLI_CONFIG}/rm-guard/`);
}, 60_000);
