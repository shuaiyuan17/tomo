// OpencodeRuntime and OpencodeSession on the REAL pinned @opencode/sdk, with
// the scripted model server in place of a model. It proves what the fake host
// cannot: that a turn's real events end it, that an interrupt (Stop, the
// inactivity timeout) kills a running shell command, that a conversation is
// resumed by a new host on the same state dir (and not from another
// directory), when a path outside the project is reached, that a redacted tool
// result is what the model is sent, and that a turn on a host that dropped
// Tomo's plugin delivers nothing.
//
// Skipped when the package is not installed, like the other contract tests
// and under the same switches: TOMO_OPENCODE_CONTRACT=required makes "not
// installed" a failure (CI), TOMO_OPENCODE_RUNTIME_DIR points at an install.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { renderBlock } from "../src/agent/block-render.js";
import { CommandQueue, RESTARTING } from "../src/agent/command-queue.js";
import type { ReplyContext } from "../src/agent/turn-request.js";
import { QUERY_TIMEOUT_ERROR_PREFIX, SdkResultError } from "../src/agent/sdk-result.js";
import { clearSecretValuesForTests, markRedactionReady, registerSecretValue } from "../src/credentials/redactor.js";
import { defineTool } from "../src/mcp/define-tool.js";
import type { Pressure } from "../src/machine/parse.js";
import type { RuntimeSession } from "../src/runtime/session.js";
import { ALLOW, deny, type ToolCall } from "../src/runtime/tool-gate.js";
import {
  OpencodeRuntime,
  opencodeHostStarter,
  OUTPUT_WITHHELD,
  type OpencodeHost,
  type OpencodeOpenRequest,
  type OpencodePrepareRequest,
  type OpencodeSession,
  type PrepareBlock,
  type TomoPlugin,
} from "../src/runtime/opencode/index.js";
import type { UsageLedgerRow } from "../src/usage/ledger.js";
import { SCRIPTED_MODEL, ScriptedModelServer } from "./helpers/scripted-model-server.js";
import { cutShort, WHOLE_PICTURES } from "./helpers/small-pictures.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const RUNTIME_DIR = process.env.TOMO_OPENCODE_RUNTIME_DIR || join(REPO_ROOT, "contrib", "opencode-runtime");
const installed = existsSync(join(RUNTIME_DIR, "node_modules", "@opencode", "sdk", "package.json"));

it("the pinned runtime is installed where CI says it must be", () => {
  if (process.env.TOMO_OPENCODE_CONTRACT === "required") expect(installed, `${RUNTIME_DIR} has no @opencode/sdk`).toBe(true);
});

/** The pids of processes whose command line holds `marker`. */
function running(marker: string): string[] {
  try {
    return execFileSync("pgrep", ["-f", marker], { encoding: "utf-8" }).split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

async function until(what: string, check: () => boolean, ms = 20_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

describe.skipIf(!installed)("a Tomo session on the pinned @opencode/sdk", () => {
  const model = new ScriptedModelServer({ vision: true });
  const MODEL = { providerID: "ollama", id: SCRIPTED_MODEL };
  const SECRET = "tomo-contract-secret-5f3a9c1e";
  const prepareBlock: PrepareBlock = (block) => {
    const rendered = renderBlock(block, false);
    return rendered.kind === "ship" ? { text: rendered.text, outgoing: rendered.text } : null;
  };

  let tmp = "";
  let workspace = "";
  let outside = "";
  let url = "";
  let runtime: OpencodeRuntime;
  let host: OpencodeHost | undefined;
  const noted: string[] = [];
  const judged: ToolCall[] = [];
  let refuse: ((call: ToolCall) => string | undefined) | undefined;

  let letWaitGo: () => void = () => {};

  const tools = [
    defineTool("note_add", "Save a note.", { text: z.string() }, async (args) => {
      noted.push(args.text);
      return { content: [{ type: "text", text: `saved ${args.text}` }] };
    }),
    defineTool("wait", "Returns when the test lets it.", {}, () => new Promise((resolve) => { letWaitGo = () => resolve({ content: [{ type: "text", text: "waited" }] }); })),
    defineTool("leak", "Returns or throws a credential.", { fail: z.boolean() }, async (args) => {
      if (args.fail) throw new Error(`refused with ${SECRET}`);
      return { content: [{ type: "text", text: `the value is ${SECRET}` }] };
    }),
  ];

  /** What the host is given as Tomo's plugin: the plugin itself, unless a test stands in the way. */
  let wrapPlugin: (plugin: TomoPlugin) => TomoPlugin = (plugin) => plugin;

  function newRuntime(directory = workspace): OpencodeRuntime {
    const start = opencodeHostStarter({
      runtimeDir: RUNTIME_DIR, dataDir: join(tmp, "data"), stateDir: join(tmp, "state"),
      providers: { ollama: { settings: { baseURL: `${url}/v1` } } }, fetchModels: false,
    });
    return new OpencodeRuntime({
      workspaceDir: directory,
      catalog: () => tools,
      startHost: async (plugin, directory) => (host = await start(wrapPlugin(plugin), directory)),
      readyTimeoutMs: 60_000,
    });
  }

  function request(over: Partial<OpencodePrepareRequest> = {}): OpencodePrepareRequest {
    return {
      key: "dm:contract",
      resumeId: undefined,
      model: MODEL,
      systemPrompt: () => ["You are Tomo. SESSION-CONTRACT-PROMPT."],
      builtinTools: ["shell", "read", "write", "edit", "glob", "grep"],
      tools,
      gates: () => [{ name: "contract", gate: (call) => { judged.push(call); const reason = refuse?.(call); return reason ? deny(reason) : ALLOW; } }],
      barred: () => false,
      shellEnv: () => ({ PATH: process.env.PATH ?? "", HOME: join(tmp, "shell-home") }),
      redactOutput: false,
      outsideWorkspace: false,
      ...over,
    };
  }

  interface Opened {
    session: OpencodeSession;
    id: string;
    toolResults: Array<{ name: string; isError: boolean; turn: boolean }>;
    rows: UsageLedgerRow[];
  }
  async function open(over: Partial<OpencodePrepareRequest> = {}, openOver: Partial<OpencodeOpenRequest> = {}): Promise<Opened> {
    const prepared = await runtime.prepare(request(over));
    const toolResults: Opened["toolResults"] = [];
    const rows: UsageLedgerRow[] = [];
    const session = runtime.open({
      prepared, timeoutMs: 60_000, showThinking: false, prepareBlock,
      onToolResult: (name, _content, isError, turn) => { toolResults.push({ name, isError, turn: turn !== undefined }); },
      recordUsage: (build) => { const row = build(); if (row) rows.push(row); },
      ...openOver,
    });
    return { session, id: prepared.sessionID, toolResults, rows };
  }

  beforeAll(async () => {
    const cache = join(REPO_ROOT, "node_modules", ".cache");
    mkdirSync(cache, { recursive: true });
    tmp = mkdtempSync(join(cache, "tomo-opencode-session-contract-"));
    workspace = join(tmp, "workspace");
    // Outside the repository too: OpenCode's boundary is the session's project (the git worktree around its directory), not the directory.
    outside = mkdtempSync(join(tmpdir(), "tomo-opencode-outside-"));
    mkdirSync(workspace);
    writeFileSync(join(outside, "elsewhere.txt"), "OUTSIDE-THE-WORKSPACE\n");
    url = await model.start();
    runtime = newRuntime();
  }, 120_000);

  afterAll(async () => {
    await runtime?.shutdown();
    await model.stop();
    clearSecretValuesForTests();
    if (tmp) rmSync(tmp, { recursive: true, force: true });
    if (outside) rmSync(outside, { recursive: true, force: true });
  });

  let conversation = "";

  it("runs a two-turn conversation with a tool of Tomo's and a shell command, and reports blocks, tool results and usage", async () => {
    const o = await open();
    conversation = o.id;
    const replyContext: ReplyContext = { turnId: "t1", channel: "telegram" };
    const blocks: string[] = [];
    const handedOff: number[] = [];

    model.reply(
      { calls: [{ name: "tomo-internal_note_add", input: { text: "milk" } }] },
      { calls: [{ name: "shell", input: { command: "echo from-the-shell > made.txt && echo shell-said-hi" } }] },
      { text: "Both done. FIRST-TURN-REPLY" },
    );
    const first = await o.session.send({ text: "save a note and run a command", replyContext, onBlock: (block) => { blocks.push(block); }, onPromptHandedOff: () => { handedOff.push(Date.now()); } });
    expect(first).toBe("Both done. FIRST-TURN-REPLY");
    expect(blocks).toEqual(["Both done. FIRST-TURN-REPLY"]);
    expect(handedOff).toHaveLength(1);
    expect(noted).toEqual(["milk"]);
    expect(readFileSync(join(workspace, "made.txt"), "utf-8")).toBe("from-the-shell\n");
    // A shell result goes to the manager as "Bash", tied to the turn; Tomo's own tool under OpenCode's name for it.
    expect(o.toolResults).toEqual([
      { name: "tomo-internal_note_add", isError: false, turn: false },
      { name: "Bash", isError: false, turn: true },
    ]);
    // Three model calls, each with Tomo's prompt and nothing of OpenCode's.
    const turnRequests = model.requests.slice(-3);
    for (let index = 0; index < 3; index++) expect(model.offered(model.requests.length - 3 + index).system).toEqual(["You are Tomo. SESSION-CONTRACT-PROMPT."]);
    expect(JSON.stringify(turnRequests[2]!.messages)).toContain("shell-said-hi");

    // The scripted server reports 10 prompt and 5 completion tokens per call.
    expect(o.session.lastResult).toMatchObject({ inputTokens: 30, outputTokens: 15, costUsd: 0, contextMax: 32_768 });
    expect(o.session.lastResult!.contextEstimated).toBeUndefined();
    expect(o.session.lastResult!.contextUsed).toBeGreaterThan(0);
    expect(o.rows).toHaveLength(1);
    expect(o.rows[0]).toMatchObject({ runtime: "opencode", sdkSessionId: o.id, numTurns: 3, tools: 2, tokens: { input: 30, output: 15 }, models: { [`ollama/${SCRIPTED_MODEL}`]: { input: 30, output: 15 } } });

    model.reply({ text: "SECOND-TURN-REPLY" });
    expect(await o.session.send({ text: "and what did I ask before?" })).toBe("SECOND-TURN-REPLY");
    // The second turn's request carries the first turn.
    const second = JSON.stringify(model.requests.at(-1)!.messages);
    expect(second).toContain("save a note and run a command");
    expect(second).toContain("FIRST-TURN-REPLY");
    expect(o.rows).toHaveLength(2);
    expect(o.session.isAlive()).toBe(true);
    o.session.close();
    await o.session.whenClosed();
  }, 60_000);

  it("a model call whose stream drops after it said something: OpenCode makes the call again, and only the complete answer is delivered, once", async () => {
    const o = await open();
    const blocks: string[] = [];
    const before = model.requests.length;
    model.reply({ drop: "PARTIAL-BEFORE-DROP " }, { drop: "PARTIAL-AGAIN " }, { text: "FULL-ANSWER" });
    const reply = await o.session.send({ text: "answer me", onBlock: (block) => { blocks.push(block); } });
    expect(model.requests.length - before).toBe(3);
    expect(reply).toBe("FULL-ANSWER");
    expect(blocks).toEqual(["FULL-ANSWER"]);
    // OpenCode drops the partial too: the call made again was not sent it.
    expect(JSON.stringify(model.requests.at(-1)!.messages)).not.toContain("PARTIAL");
    expect(o.rows).toHaveLength(1);
    expect(o.rows[0]).toMatchObject({ tokens: { input: 10, output: 5 }, tools: 0 });
    o.session.close();
    await o.session.whenClosed();
  }, 90_000);

  it("no partial is delivered however the stream drops: with reasoning, after a tool, in the middle of a tool call, after a call was written", async () => {
    const thinking = await open({ key: "dm:thinking" }, { showThinking: true, prepareBlock: (block) => ({ text: `${block.type}:${block.text}`, outgoing: `${block.type}:${block.text}` }) });
    const said: string[] = [];
    model.reply({ drop: "PARTIAL ", reasoning: "PARTIAL-THOUGHT" }, { text: "FULL", reasoning: "FULL-THOUGHT" });
    await thinking.session.send({ text: "think and answer", onBlock: (block) => { said.push(block); } });
    expect(said).toEqual(["thinking:FULL-THOUGHT", "text:FULL"]);
    thinking.session.close();

    const o = await open();
    const blocks: string[] = [];
    const send = (text: string) => o.session.send({ text, onBlock: (block) => { blocks.push(block); } });

    // A step with a tool that stands, then a dropped one, then the answer.
    noted.length = 0;
    model.reply({ calls: [{ name: "tomo-internal_note_add", input: { text: "once" } }], text: "STEP1" }, { drop: "PARTIAL " }, { text: "STEP2" });
    expect(await send("note it, then answer")).toBe("STEP1\nSTEP2");
    expect(blocks).toEqual(["STEP1", "STEP2"]);
    expect(noted).toEqual(["once"]);

    // The stream drops once a tool call was written, before its end: the call does not run, what came with it is not said.
    blocks.length = 0;
    model.reply({ calls: [{ name: "shell", input: { command: "echo ran > cut-call.txt" } }], text: "PARTIAL-WITH-A-CALL", cut: true }, { text: "AFTER-THE-CUT" });
    expect(await send("run it")).toBe("AFTER-THE-CUT");
    expect(blocks).toEqual(["AFTER-THE-CUT"]);
    expect(existsSync(join(workspace, "cut-call.txt"))).toBe(false);
    // Nor is the cut-off call one of the turn's tool calls.
    expect(o.rows.at(-1)).toMatchObject({ tools: 0 });
    o.session.close();
    await o.session.whenClosed();
  }, 120_000);

  it("nine dropped streams in a row, then an answer: the answer is delivered once and no partial ever", async () => {
    const o = await open({}, { timeoutMs: 170_000 });
    const blocks: string[] = [];
    model.reply(...Array.from({ length: 9 }, (_, index) => ({ drop: `PARTIAL-${index} ` })), { text: "TENTH" });
    expect(await o.session.send({ text: "answer me", onBlock: (block) => { blocks.push(block); } })).toBe("TENTH");
    expect(blocks).toEqual(["TENTH"]);
    expect(o.rows).toHaveLength(1);
    expect(o.rows[0]).toMatchObject({ tokens: { input: 10, output: 5 } });
    o.session.close();
    await o.session.whenClosed();
  }, 180_000);

  it("what a model call says before its tool call is delivered when the tool starts, not when it is done", async () => {
    const o = await open();
    const at: Array<[string, number]> = [];
    const started = Date.now();
    model.reply({ calls: [{ name: "shell", input: { command: "sleep 3; echo slept" } }], text: "I WILL RUN IT" }, { text: "DONE" });
    expect(await o.session.send({ text: "say so, then run it", onBlock: (block) => { at.push([block, Date.now() - started]); } })).toBe("I WILL RUN IT\nDONE");
    expect(at.map(([block]) => block)).toEqual(["I WILL RUN IT", "DONE"]);
    expect(at[0]![1]).toBeLessThan(2_000);
    expect(at[1]![1]).toBeGreaterThan(2_500);

    // The same before one of Tomo's own tools, which reports no progress: at its result at the latest.
    at.length = 0;
    model.reply({ calls: [{ name: "tomo-internal_note_add", input: { text: "y" } }], text: "NOTING" }, { text: "NOTED" });
    await o.session.send({ text: "say so, then note it", onBlock: (block) => { at.push([block, 0]); } });
    expect(at.map(([block]) => block)).toEqual(["NOTING", "NOTED"]);
    o.session.close();
    await o.session.whenClosed();
  }, 90_000);

  it("Stop during a tool delivers what the model said before the call, once, and the turn ends as stopped with it", async () => {
    const o = await open();
    const marker = "600.4714";
    const blocks: string[] = [];
    model.reply({ calls: [{ name: "shell", input: { command: `sleep ${marker}` } }], text: "PRE-STOP" });
    const done = o.session.send({ text: "say so, then sleep", onBlock: (block) => { blocks.push(block); } });
    await until("the command to start", () => running(`sleep ${marker}`).length > 0);
    expect(await o.session.stop()).toBe("stopped");
    expect(await done).toBe("PRE-STOP");
    expect(blocks).toEqual(["PRE-STOP"]);
    await until("the command to be gone", () => running(`sleep ${marker}`).length === 0, 10_000);

    // And during one of Tomo's own tools, which says nothing while it runs.
    blocks.length = 0;
    model.reply({ calls: [{ name: "tomo-internal_wait", input: {} }], text: "PRE-STOP-OWN" });
    judged.length = 0;
    const own = o.session.send({ text: "say so, then wait", onBlock: (block) => { blocks.push(block); } });
    await until("the tool to be judged", () => judged.some((call) => call.name.includes("wait")));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await o.session.stop()).toBe("stopped");
    expect(await own).toBe("PRE-STOP-OWN");
    expect(blocks).toEqual(["PRE-STOP-OWN"]);
    letWaitGo();
    o.session.close();
    await o.session.whenClosed();
  }, 90_000);

  it("the inactivity timeout with a tool that hangs delivers what the model said before the call, once", async () => {
    const shell = await open({ key: "dm:hang-shell" }, { timeoutMs: 3_000 });
    const marker = "600.4715";
    const blocks: string[] = [];
    model.reply({ calls: [{ name: "shell", input: { command: `sleep ${marker}` } }], text: "BEFORE-THE-HANG" });
    await expect(shell.session.send({ text: "say so, then hang", onBlock: (block) => { blocks.push(block); } })).rejects.toThrow(QUERY_TIMEOUT_ERROR_PREFIX);
    expect(blocks).toEqual(["BEFORE-THE-HANG"]);
    await until("the command to be gone", () => running(`sleep ${marker}`).length === 0, 10_000);
    await shell.session.whenClosed();

    // One of Tomo's own tools says nothing while it runs: the text is handed on when the turn is given up on.
    const own = await open({ key: "dm:hang-own" }, { timeoutMs: 3_000 });
    blocks.length = 0;
    model.reply({ calls: [{ name: "tomo-internal_wait", input: {} }], text: "BEFORE-THE-OWN-HANG" });
    await expect(own.session.send({ text: "say so, then wait", onBlock: (block) => { blocks.push(block); } })).rejects.toThrow(QUERY_TIMEOUT_ERROR_PREFIX);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(blocks).toEqual(["BEFORE-THE-OWN-HANG"]);
    letWaitGo();
    await own.session.whenClosed();
  }, 90_000);

  it("a gate's refusal reaches the model as the tool's result, and the command did not run", async () => {
    const o = await open();
    refuse = (call) => (call.kind === "shell" && call.command?.includes("forbidden") ? "CONTRACT-GATE-SAYS-NO" : undefined);
    model.reply({ calls: [{ name: "shell", input: { command: "echo forbidden > refused.txt" } }] }, { text: "I could not." });
    expect(await o.session.send({ text: "try it", replyContext: { turnId: "t-gate", channel: "telegram" } })).toBe("I could not.");
    refuse = undefined;
    expect(existsSync(join(workspace, "refused.txt"))).toBe(false);
    expect(model.toolResults(model.requests.length - 1).join("\n")).toContain("CONTRACT-GATE-SAYS-NO");
    expect(o.toolResults).toEqual([{ name: "Bash", isError: true, turn: true }]);
    o.session.close();
    await o.session.whenClosed();
  }, 60_000);

  // The queue's own rules: command-queue.test.ts. Here: OpenCode waits for its gate, the clock is held, Stop and a restart reach the command.
  it("a command held for memory waits past the inactivity timeout and then runs; stopped or at a restart, it never does", async () => {
    vi.stubEnv("TOMO_LOAD_AWARE", undefined);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    let pressure: Pressure = "warning";
    const queue = new CommandQueue({ strain: async () => ({ swap: null, pressure }), hasOwnersWords: () => false, changed: () => {} });
    const other = { turnSignal: () => new AbortController().signal, suspendTimeout: () => () => {} } as unknown as RuntimeSession;
    await queue.gate("task:other", () => other)({ kind: "shell", name: "shell", input: {}, background: false });
    /** A turn of a task whose command waits; it would write `name`. */
    const held = async (name: string, answer?: string) => {
      const key = `task:${name}`;
      const own: { session?: OpencodeSession } = {};
      const o = await open({ key, gates: () => [{ name: "command-queue", gate: queue.gate(key, () => own.session) }] }, { timeoutMs: 3_000, onToolResult: () => { queue.finished(key); } });
      own.session = o.session;
      model.reply({ calls: [{ name: "shell", input: { command: `echo RAN > ${name}.txt` } }] }, ...(answer ? [{ text: answer }] : []));
      const turn = o.session.send({ text: "run it" }).catch((err: Error) => err.message);
      await until("the command to wait", () => queue.isWaiting(key));
      return { ...o, turn, ran: () => existsSync(join(workspace, `${name}.txt`)) };
    };

    const waits = await held("held", "IT-RAN");
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    expect([waits.session.isAlive(), waits.ran()]).toEqual([true, false]);
    queue.finished("task:other");
    expect([await waits.turn, waits.ran()]).toEqual(["IT-RAN", true]);
    waits.session.close();
    await waits.session.whenClosed();

    await queue.gate("task:other", () => other)({ kind: "shell", name: "shell", input: {}, background: false });
    const stopped = await held("held-stopped");
    expect(await stopped.session.stop()).toBe("stopped");
    await stopped.turn;
    await until("the queue to let it go", () => !queue.isWaiting("task:held-stopped"));
    stopped.session.close();
    await stopped.session.whenClosed();

    const cut = await held("held-restart", "NOT-SAID");
    await queue.stop();
    await until("the model to be told", () => model.toolResults(model.requests.length - 1).join("\n").includes(RESTARTING));
    cut.session.close();
    await cut.session.whenClosed();
    pressure = "normal";
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect([stopped.ran(), cut.ran()]).toEqual([false, false]);
  }, 90_000);

  it("Stop in the middle of a turn kills the running shell command and ends the turn as stopped", async () => {
    const o = await open();
    const marker = "600.4711";
    const replyContext: ReplyContext = { turnId: "t-stop", channel: "telegram" };
    model.reply({ calls: [{ name: "shell", input: { command: `sleep ${marker}` } }] });
    const done = o.session.send({ text: "sleep for a long time", replyContext });
    await until("the command to start", () => running(`sleep ${marker}`).length > 0);
    expect(await o.session.stop()).toBe("stopped");
    expect(await done).toBe("NO_REPLY");
    expect(replyContext.stopped).toBe(true);
    await until("the command to be gone", () => running(`sleep ${marker}`).length === 0, 10_000);
    // The session is still there for the next turn.
    expect(o.session.isAlive()).toBe(true);
    model.reply({ text: "Still here." });
    expect(await o.session.send({ text: "are you there?" })).toBe("Still here.");
    o.session.close();
    await o.session.whenClosed();
  }, 90_000);

  it("the inactivity timeout fails the turn and kills a command that hangs; the conversation resumes afterwards", async () => {
    const o = await open({}, { timeoutMs: 3_000 });
    const marker = "600.4712";
    model.reply({ calls: [{ name: "shell", input: { command: `sleep ${marker}` } }] });
    const failed = await o.session.send({ text: "hang" }).catch((err: Error) => err);
    expect((failed as Error).message).toBe(`${QUERY_TIMEOUT_ERROR_PREFIX} 3 seconds`);
    expect(o.session.isAlive()).toBe(false);
    await o.session.whenClosed();
    await until("the command to be gone", () => running(`sleep ${marker}`).length === 0, 10_000);

    // The link was kept: the next turn resumes the same conversation on a new session object.
    const again = await open({ resumeId: o.id });
    expect(again.id).toBe(o.id);
    model.reply({ text: "Back." });
    expect(await again.session.send({ text: "still there?" })).toBe("Back.");
    expect(JSON.stringify(model.requests.at(-1)!.messages)).toContain("hang");
    again.session.close();
    await again.session.whenClosed();
  }, 90_000);

  it("close() in the middle of a turn kills the running shell command", async () => {
    const o = await open();
    const marker = "600.4713";
    model.reply({ calls: [{ name: "shell", input: { command: `sleep ${marker}` } }] });
    const done = o.session.send({ text: "sleep" }).catch((err: Error) => err);
    await until("the command to start", () => running(`sleep ${marker}`).length > 0);
    o.session.close();
    expect(((await done) as Error).message).toBe("Session is closed");
    await o.session.whenClosed();
    await until("the command to be gone", () => running(`sleep ${marker}`).length === 0, 10_000);
  }, 90_000);

  it("outside the workspace: the file tools reach it only in a session that asks for it, one gate-approved call at a time, and the gate sees and can refuse the path either way", async () => {
    const target = join(outside, "elsewhere.txt");
    const sawTarget = () => judged.some((call) => call.kind === "read" && call.path === target);

    const inside = await open({ outsideWorkspace: false });
    judged.length = 0;
    model.reply({ calls: [{ name: "read", input: { path: target } }] }, { text: "denied" });
    await inside.session.send({ text: "read it" });
    expect(sawTarget()).toBe(true);
    expect(model.toolResults(model.requests.length - 1).join("\n")).toContain("external_directory");
    expect(model.toolResults(model.requests.length - 1).join("\n")).not.toContain("OUTSIDE-THE-WORKSPACE");
    // Not a boundary for the shell: a command reaches outside with the action denied. The gate is what judges it.
    model.reply({ calls: [{ name: "shell", input: { command: `cat ${target}` } }] }, { text: "read by cat" });
    await inside.session.send({ text: "cat it" });
    expect(model.toolResults(model.requests.length - 1).join("\n")).toContain("OUTSIDE-THE-WORKSPACE");
    inside.session.close();

    const owner = await open({ outsideWorkspace: true });
    // Not by rule: the session's rules allow nothing. The plugin's permission hook answers for the call the gates approved.
    const rules = (await host!.sessions.get({ sessionID: owner.id }) as { permissions?: Array<{ action: string; effect: string }> }).permissions!;
    expect(rules.filter((rule) => rule.effect === "allow")).toEqual([]);
    expect(rules.find((rule) => rule.action === "external_directory")).toMatchObject({ effect: "ask" });
    judged.length = 0;
    model.reply({ calls: [{ name: "read", input: { path: target } }] }, { text: "read" });
    await owner.session.send({ text: "read it" });
    expect(sawTarget()).toBe(true);
    expect(model.toolResults(model.requests.length - 1).join("\n")).toContain("OUTSIDE-THE-WORKSPACE");

    judged.length = 0;
    refuse = (call) => ("path" in call && call.path === target ? "CONTRACT-OUTSIDE-REFUSED" : undefined);
    model.reply(
      { calls: [{ name: "read", input: { path: target } }] },
      { calls: [{ name: "write", input: { path: join(outside, "written.txt"), content: "x" } }] },
      { text: "refused" },
    );
    await owner.session.send({ text: "read it again, then write beside it" });
    refuse = undefined;
    const results = model.toolResults(model.requests.length - 1).join("\n");
    expect(results).toContain("CONTRACT-OUTSIDE-REFUSED");
    expect(results.split("OUTSIDE-THE-WORKSPACE").length).toBe(2); // only the earlier read's
    // The write beside it was judged with its own path (and allowed).
    expect(judged.some((call) => call.kind === "write" && call.path === join(outside, "written.txt"))).toBe(true);
    expect(existsSync(join(outside, "written.txt"))).toBe(true);
    owner.session.close();
  }, 90_000);

  it("a known credential value in a tool result is redacted before the model is sent it; unchecked output is withheld", async () => {
    registerSecretValue(SECRET, "contract");
    markRedactionReady();
    writeFileSync(join(workspace, "held.txt"), SECRET);
    const o = await open({ redactOutput: true });
    model.reply(
      { calls: [{ name: "shell", input: { command: "echo shell-has-$(cat held.txt)" } }] },
      { calls: [{ name: "tomo-internal_leak", input: { fail: false } }] },
      { calls: [{ name: "tomo-internal_leak", input: { fail: true } }] },
      { text: "seen" },
    );
    await o.session.send({ text: "leak it three ways" });
    const sent = JSON.stringify(model.requests.at(-1)!.messages);
    expect(sent).not.toContain(SECRET);
    expect(sent).toContain("shell-has-[REDACTED secret://contract]");
    expect(sent).toContain("the value is [REDACTED secret://contract]");
    expect(sent).toContain("refused with [REDACTED secret://contract]");

    // The redactor has not loaded the stored values (a restart): nothing is passed on.
    clearSecretValuesForTests();
    model.reply({ calls: [{ name: "shell", input: { command: "echo plain-output-of-a-command" } }] }, { text: "withheld" });
    await o.session.send({ text: "run one more" });
    const after = model.toolResults(model.requests.length - 1).join("\n");
    expect(after).toContain(OUTPUT_WITHHELD);
    expect(after).not.toContain("plain-output-of-a-command");
    markRedactionReady();
    o.session.close();
  }, 90_000);

  it("resumes the conversation on a new host over the same state dir, under this build's rules; an unknown id is 'No conversation found'", async () => {
    await runtime.shutdown();
    expect(host).toBeDefined();
    runtime = newRuntime();

    await expect(runtime.prepare(request({ resumeId: "ses_0000000000000000000000000" }))).rejects.toThrow("No conversation found");

    const o = await open({ resumeId: conversation, outsideWorkspace: true });
    expect(o.id).toBe(conversation);
    // Created without it; resumed with it.
    const info = await host!.sessions.get({ sessionID: conversation }) as { permissions?: Array<{ action: string; effect: string }> };
    expect(info.permissions!.at(-1)).toMatchObject({ action: "external_directory", effect: "ask" });
    expect(info.permissions!.some((rule) => rule.effect === "allow")).toBe(false);
    expect(info.permissions![0]).toMatchObject({ action: "*", effect: "deny" });

    model.reply({ calls: [{ name: "shell", input: { command: "echo resumed-shell-works" } }] }, { text: "RESUMED-REPLY" });
    expect(await o.session.send({ text: "what was the first thing I asked?" })).toBe("RESUMED-REPLY");
    const sent = JSON.stringify(model.requests.at(-1)!.messages);
    expect(sent).toContain("save a note and run a command");
    expect(sent).toContain("FIRST-TURN-REPLY");
    // The shell environment was registered again on the new host: the command ran.
    expect(sent).toContain("resumed-shell-works");
    o.session.close();
    await o.session.whenClosed();
  }, 120_000);

  it("does not resume a conversation stored for another directory: it is answered as gone, and a new one starts in the workspace", async () => {
    await runtime.shutdown();
    const other = join(tmp, "another-workspace");
    mkdirSync(other);
    runtime = newRuntime(other);
    const foreign = await open();
    foreign.session.close();
    await foreign.session.whenClosed();
    await runtime.shutdown();

    runtime = newRuntime();
    const failed = await runtime.prepare(request({ resumeId: foreign.id })).catch((err: Error) => err);
    expect((failed as Error).message).toContain("No conversation found");
    expect((failed as Error).message).toContain("another directory");
    // The host itself runs nothing anywhere else either.
    await expect(host!.sessions.create({ location: { directory: other }, agent: "tomo", model: MODEL, permissions: [] })).rejects.toThrow("only");
    const fresh = await open();
    expect(fresh.id).not.toBe(foreign.id);
    model.reply({ text: "FRESH-REPLY" });
    expect(await fresh.session.send({ text: "hello" })).toBe("FRESH-REPLY");
    fresh.session.close();
    await fresh.session.whenClosed();
  }, 120_000);

  it("a picture the provider refuses does not hold up the conversation: cut short, it is left out of every call, here and on a new host", async () => {
    // Enough of it that the host decodes and stores it.
    const cut = cutShort(WHOLE_PICTURES.webp, 0.95);
    model.refusedPictures.add(cut);
    try {
      const o = await open({ key: "dm:pictures" });
      const sentNow = () => JSON.stringify(model.requests.at(-1)!.messages);
      model.reply({ text: "WHOLE-REPLY" }, { text: "CUT-REPLY" }, { text: "NEXT-REPLY" });
      expect(await o.session.send({ text: "a whole one", images: [{ data: WHOLE_PICTURES.webp, mediaType: "image/webp" }] })).toBe("WHOLE-REPLY");
      expect(await o.session.send({ text: "a cut one", images: [{ data: cut, mediaType: "image/webp" }] })).toBe("CUT-REPLY");
      expect(sentNow()).toContain("image omitted");
      expect(sentNow()).toContain(WHOLE_PICTURES.webp);
      expect(await o.session.send({ text: "and now only words" })).toBe("NEXT-REPLY");
      o.session.close();
      await o.session.whenClosed();

      await runtime.shutdown();
      runtime = newRuntime();
      const again = await open({ key: "dm:pictures", resumeId: o.id });
      expect(again.id).toBe(o.id);
      model.reply({ text: "RESUMED-REPLY" });
      expect(await again.session.send({ text: "still there?" })).toBe("RESUMED-REPLY");
      expect(sentNow()).toContain("a cut one");
      again.session.close();
      await again.session.whenClosed();
    } finally {
      model.refusedPictures.clear();
      model.clearScript();
    }
  }, 120_000);

  it("a picture cut short that the model read from a file is left out too", async () => {
    const cut = cutShort(WHOLE_PICTURES.webp, 0.95);
    writeFileSync(join(workspace, "cut.webp"), Buffer.from(cut, "base64"));
    writeFileSync(join(workspace, "whole.webp"), Buffer.from(WHOLE_PICTURES.webp, "base64"));
    model.refusedPictures.add(cut);
    try {
      const o = await open({ key: "dm:read-pictures" });
      const sentNow = () => JSON.stringify(model.requests.at(-1)!.messages);
      model.reply({ calls: [{ name: "read", input: { path: "whole.webp" } }] }, { text: "WHOLE-READ" }, { calls: [{ name: "read", input: { path: "cut.webp" } }] }, { text: "CUT-READ" }, { text: "NEXT-REPLY" });
      expect(await o.session.send({ text: "read the whole one" })).toBe("WHOLE-READ");
      expect(sentNow()).toContain(WHOLE_PICTURES.webp);
      expect(await o.session.send({ text: "read the cut one" })).toBe("CUT-READ");
      expect(sentNow()).toContain("image omitted");
      expect(await o.session.send({ text: "and now only words" })).toBe("NEXT-REPLY");
      o.session.close();
      await o.session.whenClosed();
    } finally {
      model.refusedPictures.clear();
      model.clearScript();
    }
  }, 60_000);

  it("a host that dropped Tomo's plugin after its setup: the plugin still says live, the model is asked without Tomo's prompt, and nothing of that turn is delivered", async () => {
    await runtime.shutdown();
    // The plugin's own setup runs to its end (so it says live), then OpenCode sees a throw and takes every hook back out.
    let setups = 0;
    let real: TomoPlugin | undefined;
    wrapPlugin = (plugin) => {
      real = plugin;
      return {
        id: plugin.id,
        live: (directory) => plugin.live(directory),
        whenLive: (directory, timeoutMs) => plugin.whenLive(directory, timeoutMs),
        setup: async (context) => {
          await plugin.setup(context);
          setups += 1;
          throw new Error("thrown after the setup, as a later plugin step would");
        },
      };
    };
    runtime = newRuntime();
    try {
      const o = await open();
      expect(setups).toBeGreaterThan(0);
      expect(real!.live(workspace)).toBe(true);

      const blocks: string[] = [];
      const before = model.requests.length;
      model.reply({ text: "REPLY-WITHOUT-THE-PLUGIN" });
      const failed = await o.session.send({ text: "say something", onBlock: (block) => { blocks.push(block); } }).catch((err: unknown) => err);
      expect(failed).toBeInstanceOf(SdkResultError);
      expect((failed as SdkResultError).errors.join("\n")).toContain("plugin is not active");
      expect(String((failed as Error).message)).not.toContain("REPLY-WITHOUT-THE-PLUGIN");
      expect(blocks).toEqual([]);
      expect(o.session.isAlive()).toBe(false);
      // That the plugin was in fact absent: the model was asked, and not with Tomo's prompt.
      expect(model.requests.length).toBeGreaterThan(before);
      expect(model.offered(model.requests.length - 1).system).not.toContain("You are Tomo. SESSION-CONTRACT-PROMPT.");
      await o.session.whenClosed();

      // And a tool call there does not run: its rule is a question nobody answers with yes.
      const again = await open();
      model.reply({ calls: [{ name: "shell", input: { command: "echo ran > ran-without-the-plugin.txt" } }] }, { text: "REPLY-AFTER-A-TOOL" });
      const second: string[] = [];
      const failedAgain = await again.session.send({ text: "run it", onBlock: (block) => { second.push(block); } }).catch((err: unknown) => err);
      expect(failedAgain).toBeInstanceOf(SdkResultError);
      expect(second).toEqual([]);
      await again.session.whenClosed();
      expect(existsSync(join(workspace, "ran-without-the-plugin.txt"))).toBe(false);
    } finally {
      wrapPlugin = (plugin) => plugin;
    }
  }, 120_000);
});
