// OpencodeRuntime and OpencodeSession on the fake host: what prepare() does
// before a session exists, how a turn's events become reply blocks and a
// result, and every way a turn ends. The plugin is Tomo's real one, run
// against the recording context, so "bound", "barred" and "unbound" are what
// the gate hook answers. tests/opencode-session-contract.test.ts runs the same
// session on the real package.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { renderBlock } from "../src/agent/block-render.js";
import type { ReplyContext } from "../src/agent/live-session.js";
import { EMPTY_REPLY, QUERY_TIMEOUT_ERROR_PREFIX, SdkResultError, SteerDeclinedError } from "../src/agent/sdk-result.js";
import { DELIVERY_TIMEOUT_MS } from "../src/agent/turn-timeouts.js";
import { clearSecretValuesForTests, markRedactionReady, registerSecretValue } from "../src/credentials/redactor.js";
import { defineTool } from "../src/mcp/define-tool.js";
import type { RuntimeSession } from "../src/runtime/session.js";
import { ALLOW, deny } from "../src/runtime/tool-gate.js";
import {
  BindingRegistry,
  OpencodeRuntime,
  OUTPUT_WITHHELD,
  tomoPlugin,
  type OpencodeOpenRequest,
  type OpencodePrepareRequest,
  type OpencodeSession,
  type PrepareBlock,
  type PreparedOpencodeSession,
  type SessionBinding,
  type ForceCompactOutcome,
  type OpencodeContexts,
} from "../src/runtime/opencode/index.js";
import { OPENCODE_SESSION_ENV } from "../src/runtime/opencode/plugin.js";
import { CLOSE_SETTLE_MS, LATE_DELIVERY_MS, isOverflowError, OpencodeSession as SessionClass } from "../src/runtime/opencode/session.js";
import { FORCE_SUMMARY_SYSTEM_PROMPT } from "../src/lcm/force-summary-prompt.js";
import type { UsageLedgerRow } from "../src/usage/ledger.js";
import { FakeOpencodeHost, runPluginSetup, type PluginHarness } from "./helpers/fake-opencode-host.js";

const WORKSPACE = mkdtempSync(join(tmpdir(), "tomo-opencode-session-"));
const ELSEWHERE = mkdtempSync(join(tmpdir(), "tomo-opencode-elsewhere-"));
const ELSEWHERE_FILE = join(ELSEWHERE, "file.txt");
writeFileSync(ELSEWHERE_FILE, "outside\n");
afterAll(() => {
  rmSync(WORKSPACE, { recursive: true, force: true });
  rmSync(ELSEWHERE, { recursive: true, force: true });
});

const MODEL = { providerID: "openai", id: "gpt-test" };
const note = defineTool("note_add", "Save a note.", { text: z.string() }, async () => ({ content: [{ type: "text", text: "saved" }] }));
/** The Claude path's block rules, with a visible stand-in for the fabricated-marker advisory. */
const prepareBlock = (showThinking: boolean): PrepareBlock => (block) => {
  const rendered = renderBlock(block, showThinking);
  return rendered.kind === "ship" ? { text: rendered.text, outgoing: rendered.text } : null;
};
const tick = async (times = 6): Promise<void> => { for (let i = 0; i < times; i++) await new Promise((resolve) => setImmediate(resolve)); };

interface World {
  host: FakeOpencodeHost;
  runtime: OpencodeRuntime;
  harness: PluginHarness;
  setupFails?: string;
}

function world(over: { setupFails?: string; models?: FakeOpencodeHost["models"]; readyTimeoutMs?: number; contexts?: OpencodeContexts; summaryTimeoutMs?: number } = {}): World {
  const host = new FakeOpencodeHost();
  host.models = over.models ?? [MODEL];
  const made: World = { host, harness: undefined as never, runtime: undefined as never };
  made.runtime = new OpencodeRuntime({
    workspaceDir: WORKSPACE,
    catalog: () => [note],
    startHost: async (plugin) => {
      // The real host sets the plugin up lazily; the fake does it here.
      made.harness = await runPluginSetup(plugin, { directory: WORKSPACE, ...(over.setupFails ? { failOn: over.setupFails } : {}) }).catch(() => made.harness);
      return host;
    },
    readyTimeoutMs: over.readyTimeoutMs ?? 400,
    ...(over.contexts ? { contexts: over.contexts } : {}),
    ...(over.summaryTimeoutMs ? { summaryTimeoutMs: over.summaryTimeoutMs } : {}),
  });
  return made;
}

function request(over: Partial<OpencodePrepareRequest> = {}): OpencodePrepareRequest {
  return {
    key: "dm:owner",
    resumeId: undefined,
    model: MODEL,
    systemPrompt: () => ["You are Tomo."],
    builtinTools: ["shell", "read"],
    tools: [note],
    gates: () => [{ name: "allow", gate: () => ALLOW }],
    barred: () => false,
    shellEnv: () => ({ PATH: "/usr/bin", GONE: undefined }),
    redactOutput: false,
    outsideWorkspace: false,
    ...over,
  };
}

interface Opened extends World {
  prepared: PreparedOpencodeSession;
  session: OpencodeSession;
  id: string;
  toolResults: Array<{ name: string; content: unknown; isError: boolean; turn?: ReplyContext }>;
  rows: UsageLedgerRow[];
  /** One event of this session. */
  emit(type: string, data?: Record<string, unknown>): void;
  /** The plugin's context hook, as before a model call. */
  modelCall(): Promise<void>;
  gate(tool?: string, input?: unknown, call?: string): Promise<unknown>;
  interrupts(): number;
  prompts(): Array<{ sessionID: string; text: string; files?: unknown[] }>;
}

async function opened(over: { request?: Partial<OpencodePrepareRequest>; open?: Partial<OpencodeOpenRequest>; world?: World } = {}): Promise<Opened> {
  const base = over.world ?? world();
  const prepared = await base.runtime.prepare(request(over.request));
  const toolResults: Opened["toolResults"] = [];
  const rows: UsageLedgerRow[] = [];
  const session = base.runtime.open({
    prepared,
    timeoutMs: 60_000,
    showThinking: false,
    prepareBlock: prepareBlock(over.open?.showThinking ?? false),
    onToolResult: (name, content, isError, turn) => { toolResults.push({ name, content, isError, ...(turn ? { turn } : {}) }); },
    recordUsage: (build) => { const row = build(); if (row) rows.push(row); },
    ...over.open,
  });
  const id = prepared.sessionID;
  return {
    ...base, prepared, session, id, toolResults, rows,
    emit: (type, data = {}) => base.host.emit(type, { sessionID: id, ...data }),
    modelCall: async () => { await base.harness.fire("session context", { sessionID: id, system: [], tools: {} }); },
    gate: (tool = "shell", input: unknown = { command: "ls" }, call = "call_1") => base.harness.fire("tool execute.before", { sessionID: id, messageID: "msg_1", id: call, tool, input, codemode: false }),
    interrupts: () => base.host.calls.filter(([name]) => name === "sessions.interrupt").length,
    prompts: () => base.host.calls.filter(([name]) => name === "sessions.prompt").map(([, input]) => input as never),
  };
}

/** A turn started, its prompt admitted and its first model call made. */
async function turn(o: Opened, options: Parameters<OpencodeSession["send"]>[0] = { text: "hi" }): Promise<{ done: Promise<string>; settled: () => string }> {
  let state = "pending";
  const done = o.session.send(options);
  done.then(() => { state = "resolved"; }, () => { state = "rejected"; });
  await tick();
  o.emit("session.execution.started");
  await o.modelCall();
  o.emit("session.step.started", { model: { ...MODEL, variant: "default" } });
  await tick();
  return { done, settled: () => state };
}

const step = (input: number, output: number, reasoning = 0, read = 0, write = 0, cost = 0) => ({ tokens: { input, output, reasoning, cache: { read, write } }, cost });

afterEach(() => {
  vi.useRealTimers();
  clearSecretValuesForTests();
});

describe("prepare", () => {
  it("waits for the model, creates the session under rules that allow nothing, , binds it and registers its shell environment", async () => {
    const w = world({ models: [] });
    setTimeout(() => { w.host.models = [MODEL]; }, 150);
    const prepared = await w.runtime.prepare(request());
    expect(prepared.resumed).toBe(false);

    const [, created] = w.host.calls.find(([name]) => name === "sessions.create")! as [string, any];
    expect(created).toMatchObject({ location: { directory: WORKSPACE }, agent: "tomo", model: MODEL });
    expect(created.permissions[0]).toEqual({ action: "*", resource: "*", effect: "deny" });
    expect(created.permissions.slice(1).map((rule: any) => `${rule.effect} ${rule.action}`)).toEqual(["ask shell", "ask read", "ask tomo-internal_*"]);
    // Only what is a string, and the variable the shell hook finds the binding by.
    expect(w.host.environments.get(prepared.sessionID)).toEqual({ PATH: "/usr/bin", [OPENCODE_SESSION_ENV]: prepared.sessionID });
    // Bound: the context hook answers for it (an unbound session throws there).
    const context = await w.harness.fire("session context", { sessionID: prepared.sessionID, system: [{ type: "text", text: "OpenCode's own" }], tools: {} });
    expect(context.system).toEqual([{ type: "text", text: "You are Tomo." }]);
  });

  it("never allows a path outside the workspace by rule: a question, and only when the request asks for it", async () => {
    const w = world();
    const prepared = await w.runtime.prepare(request({ outsideWorkspace: true }));
    expect(w.host.permissions.get(prepared.sessionID)!.at(-1)).toEqual({ action: "external_directory", resource: "*", effect: "ask" });
    const inside = await w.runtime.prepare(request());
    expect(w.host.permissions.get(inside.sessionID)!.some((rule) => rule.action === "external_directory")).toBe(false);
    for (const id of [prepared.sessionID, inside.sessionID]) {
      expect(w.host.permissions.get(id)!.some((rule) => rule.effect === "allow")).toBe(false);
    }
  });

  it("answers the outside-the-workspace question only for a call the gates just approved, in a session that asked for it", async () => {
    const outside = await opened({ request: { outsideWorkspace: true } });
    const inside = await opened({ world: outside, request: { key: "dm:other" } });
    const ask = (o: Opened, id: string, action = "external_directory") =>
      o.harness.fire("permission evaluate", { sessionID: o.id, action, resources: ["/elsewhere/*"], effect: "ask", source: { type: "tool", messageID: "msg_1", id } }).then((event) => event.effect);
    const tOut = await turn(outside);
    const tIn = await turn(inside);

    // Nothing approved yet: no.
    expect(await ask(outside, "call_1")).toBe("deny");
    await outside.gate("read", { path: ELSEWHERE_FILE }, "call_1");
    expect(await ask(outside, "call_1")).toBe("allow");
    // Another call, which no gate saw: no.
    expect(await ask(outside, "call_2")).toBe("deny");
    // Not from a tool call at all: no.
    expect((await outside.harness.fire("permission evaluate", { sessionID: outside.id, action: "external_directory", resources: ["/elsewhere/*"], effect: "ask" })).effect).toBe("deny");
    // The call ended: no more.
    await outside.harness.fire("tool execute.after", { sessionID: outside.id, messageID: "msg_1", id: "call_1", tool: "read", status: "completed", result: { content: [] } });
    expect(await ask(outside, "call_1")).toBe("deny");

    // The same approved call in a session that did not ask for outside: its own action yes, outside no.
    await inside.gate("read", { path: ELSEWHERE_FILE }, "call_1");
    expect(await ask(inside, "call_1", "read")).toBe("allow");
    expect(await ask(inside, "call_1")).toBe("deny");

    // A call the gates refused is never granted.
    const refusing = await opened({ request: { outsideWorkspace: true, key: "dm:third", gates: () => [{ name: "no", gate: () => deny("not that file") }] }, world: outside });
    const tNo = await turn(refusing);
    await expect(refusing.gate("read", { path: ELSEWHERE_FILE }, "call_9")).rejects.toThrow("not that file");
    expect(await ask(refusing, "call_9")).toBe("deny");

    for (const [o, t] of [[outside, tOut], [inside, tIn], [refusing, tNo]] as const) { o.emit("session.execution.succeeded"); await t.done; }
  });

  it("refuses when the model is never listed, and creates nothing", async () => {
    const w = world({ models: [{ providerID: "openai", id: "another" }], readyTimeoutMs: 200 });
    await expect(w.runtime.prepare(request())).rejects.toThrow("The model openai/gpt-test is not available");
    expect(w.host.calls.some(([name]) => name === "sessions.create")).toBe(false);
  });

  it("refuses when Tomo's plugin did not set up: a host without it has no gate", async () => {
    const w = world({ setupFails: "tool execute.before" });
    await expect(w.runtime.prepare(request())).rejects.toThrow("Tomo's OpenCode plugin failed to set up");
    expect(w.host.calls.some(([name]) => name === "sessions.create" || name === "sessions.prompt")).toBe(false);
  });

  it("shuts down while the event stream is still connecting: the start fails, the host is closed, nothing hangs", async () => {
    const host = new FakeOpencodeHost();
    host.models = [MODEL];
    // A stream that never says it is connected.
    host.events.subscribe = () => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise<IteratorResult<never>>(() => {}) }) });
    const runtime = new OpencodeRuntime({
      workspaceDir: WORKSPACE, catalog: () => [note], readyTimeoutMs: 300,
      startHost: async (plugin) => { await runPluginSetup(plugin, { directory: WORKSPACE }); return host; },
    });
    const preparing = runtime.prepare(request()).catch((err: Error) => err);
    await tick();
    await runtime.shutdown();
    expect(await preparing).toBeInstanceOf(Error);
    expect(host.closed).toBe(true);
    await expect(runtime.prepare(request())).rejects.toThrow("Session is closed");
  });

  it("fails a start whose event stream never connects within readyTimeoutMs, closes its host, and starts the host again on the next prepare", async () => {
    // From the review: prepare() waited for ever on a stream that never attached, and every later build queued behind it.
    const host = new FakeOpencodeHost();
    host.models = [MODEL];
    const subscribe = host.events.subscribe;
    host.events.subscribe = () => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise<IteratorResult<never>>(() => {}) }) });
    let starts = 0;
    const runtime = new OpencodeRuntime({
      workspaceDir: WORKSPACE, catalog: () => [note], readyTimeoutMs: 150,
      startHost: async (plugin) => { starts += 1; await runPluginSetup(plugin, { directory: WORKSPACE }); return host; },
    });
    await expect(runtime.prepare(request())).rejects.toThrow("event stream did not connect within 1 s");
    expect(host.closed).toBe(true);
    host.closed = false;
    host.events.subscribe = subscribe;
    await expect(runtime.prepare(request())).resolves.toMatchObject({ resumed: false });
    expect(starts).toBe(2);
    await runtime.shutdown();
  });

  it("a host slower than readyTimeoutMs: the prepares fail in time, no second host is started beside it, and a later prepare takes it", async () => {
    const host = new FakeOpencodeHost();
    host.models = [MODEL];
    let release: (() => void) | undefined;
    let starts = 0;
    const runtime = new OpencodeRuntime({
      workspaceDir: WORKSPACE, catalog: () => [note], readyTimeoutMs: 150,
      startHost: async (plugin) => {
        starts += 1;
        await new Promise<void>((resolve) => { release = resolve; });
        await runPluginSetup(plugin, { directory: WORKSPACE });
        return host;
      },
    });
    // The second joins the first one's start: both are bounded.
    const both = await Promise.allSettled([runtime.prepare(request()), runtime.prepare(request())]);
    expect(both.map((result) => result.status === "rejected" && String(result.reason))).toEqual([expect.stringContaining("did not start within 1 s"), expect.stringContaining("did not start within 1 s")]);
    await expect(runtime.prepare(request())).rejects.toThrow("did not start within 1 s");
    expect(starts).toBe(1);
    release!();
    await tick();
    expect(host.closed).toBe(false);
    await expect(runtime.prepare(request())).resolves.toMatchObject({ resumed: false });
    expect(starts).toBe(1);
    await runtime.shutdown();
    expect(host.closed).toBe(true);
  });

  it("a host that never comes up is given up on in the end: another is started, and the late one is closed when it does come up", async () => {
    const late = new FakeOpencodeHost();
    const host = new FakeOpencodeHost();
    host.models = [MODEL];
    let release: (() => void) | undefined;
    let starts = 0;
    const runtime = new OpencodeRuntime({
      workspaceDir: WORKSPACE, catalog: () => [note], readyTimeoutMs: 50,
      startHost: async (plugin) => {
        starts += 1;
        if (starts === 1) {
          await new Promise<void>((resolve) => { release = resolve; });
          return late;
        }
        await runPluginSetup(plugin, { directory: WORKSPACE });
        return host;
      },
    });
    await expect(runtime.prepare(request())).rejects.toThrow("did not start within 1 s");
    await new Promise((resolve) => setTimeout(resolve, 500));
    await expect(runtime.prepare(request())).resolves.toMatchObject({ resumed: false });
    expect(starts).toBe(2);
    release!();
    await tick();
    expect(late.closed).toBe(true);
    expect(host.closed).toBe(false);
    await runtime.shutdown();
  });

  it("a host left coming up is closed when it arrives after a shutdown", async () => {
    const late = new FakeOpencodeHost();
    let release: (() => void) | undefined;
    const runtime = new OpencodeRuntime({
      workspaceDir: WORKSPACE, catalog: () => [note], readyTimeoutMs: 50,
      startHost: async () => { await new Promise<void>((resolve) => { release = resolve; }); return late; },
    });
    await expect(runtime.prepare(request())).rejects.toThrow("did not start within 1 s");
    await runtime.shutdown();
    release!();
    await tick();
    expect(late.closed).toBe(true);
  });

  it("a host whose close hangs does not hold up a start that failed, nor the next one", async () => {
    const stuck = new FakeOpencodeHost();
    stuck.events.subscribe = () => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise<IteratorResult<never>>(() => {}) }) });
    stuck.close = () => new Promise<void>(() => {});
    const host = new FakeOpencodeHost();
    host.models = [MODEL];
    let starts = 0;
    const runtime = new OpencodeRuntime({
      workspaceDir: WORKSPACE, catalog: () => [note], readyTimeoutMs: 150,
      startHost: async (plugin) => { starts += 1; await runPluginSetup(plugin, { directory: WORKSPACE }); return starts === 1 ? stuck : host; },
    });
    await expect(runtime.prepare(request())).rejects.toThrow("event stream did not connect within 1 s");
    await expect(runtime.prepare(request())).resolves.toMatchObject({ resumed: false });
    await runtime.shutdown();
  }, 15_000);

  it("fails a prepare by its deadline when the host never answers the model list", async () => {
    const host = new FakeOpencodeHost();
    host.model.list = () => new Promise(() => {});
    const runtime = new OpencodeRuntime({
      workspaceDir: WORKSPACE, catalog: () => [note], readyTimeoutMs: 150,
      startHost: async (plugin) => { await runPluginSetup(plugin, { directory: WORKSPACE }); return host; },
    });
    await expect(runtime.prepare(request())).rejects.toThrow("did not list its models within 1 s");
    await runtime.shutdown();
  });

  it("fails a prepare by its deadline while a lost event stream does not come back", async () => {
    const host = new FakeOpencodeHost();
    host.models = [MODEL];
    const runtime = new OpencodeRuntime({
      workspaceDir: WORKSPACE, catalog: () => [note], readyTimeoutMs: 300,
      startHost: async (plugin) => { await runPluginSetup(plugin, { directory: WORKSPACE }); return host; },
    });
    (await runtime.prepare(request())).discard();
    // The stream ends, and every subscription after it never connects.
    host.events.subscribe = () => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise<IteratorResult<never>>(() => {}) }) });
    host.endStream();
    await tick();
    await expect(runtime.prepare(request())).rejects.toThrow("event stream did not connect within 1 s");
    await runtime.shutdown();
  });

  it("starts the host again after a start that failed", async () => {
    const host = new FakeOpencodeHost();
    host.models = [MODEL];
    let starts = 0;
    const runtime = new OpencodeRuntime({
      workspaceDir: WORKSPACE, catalog: () => [note], readyTimeoutMs: 300,
      startHost: async (plugin) => {
        starts += 1;
        if (starts === 1) throw new Error("the runtime is not installed");
        await runPluginSetup(plugin, { directory: WORKSPACE });
        return host;
      },
    });
    await expect(runtime.prepare(request())).rejects.toThrow("the runtime is not installed");
    await expect(runtime.prepare(request())).resolves.toMatchObject({ resumed: false });
    expect(starts).toBe(2);
  });

  it("answers a resume id that is not one of OpenCode's with 'No conversation found' too, without asking the host", async () => {
    const w = world();
    await expect(w.runtime.prepare(request({ resumeId: "0b1c2d3e-not-an-opencode-id" }))).rejects.toThrow("No conversation found with session ID: 0b1c2d3e-not-an-opencode-id");
    expect(w.host.calls.some(([name]) => name === "sessions.get")).toBe(false);
  });

  it("answers a resume id the database does not hold with 'No conversation found', before anything is bound or prompted", async () => {
    const w = world();
    await expect(w.runtime.prepare(request({ resumeId: "ses_gone" }))).rejects.toThrow("No conversation found with session ID: ses_gone");
    expect(w.host.calls.map(([name]) => name).filter((name) => /update|environment|prompt|create/.test(name))).toEqual([]);
    await expect(w.harness.fire("session context", { sessionID: "ses_gone", system: [], tools: {} })).rejects.toThrow("not one Tomo runs");
  });

  it("does not call a database it could not read 'no conversation': the link is the caller's to keep", async () => {
    const w = world();
    w.host.getError = new Error("database is locked");
    const failed = await w.runtime.prepare(request({ resumeId: "ses_any" })).catch((err: Error) => err);
    expect((failed as Error).message).toBe("database is locked");
    expect((failed as Error).message).not.toContain("No conversation found");
  });

  it("resumes a known conversation under this build's rules and registers its environment again", async () => {
    const w = world();
    const first = await w.runtime.prepare(request());
    first.discard();
    w.host.calls.length = 0;
    const again = await w.runtime.prepare(request({ resumeId: first.sessionID, outsideWorkspace: true }));
    expect(again).toMatchObject({ sessionID: first.sessionID, resumed: true });
    expect(w.host.calls.map(([name]) => name)).toEqual(["model.list", "sessions.get", "sessions.update", "sessions.environment"]);
    expect(w.host.permissions.get(first.sessionID)!.at(-1)!.action).toBe("external_directory");
  });

  it("switches a resumed conversation to the model asked for", async () => {
    const other = { providerID: "openai", id: "gpt-other" };
    const w = world({ models: [MODEL, other] });
    const first = await w.runtime.prepare(request());
    first.discard();
    await w.runtime.prepare(request({ resumeId: first.sessionID, model: other }));
    expect(w.host.calls.filter(([name]) => name === "sessions.switchModel").map(([, input]) => input)).toEqual([{ sessionID: first.sessionID, model: other }]);
  });

  it("waits for the plugin to be live in the workspace, not anywhere: set up for another directory is not set up", async () => {
    const host = new FakeOpencodeHost();
    host.models = [MODEL];
    const runtime = new OpencodeRuntime({
      workspaceDir: WORKSPACE, catalog: () => [note], readyTimeoutMs: 200,
      startHost: async (plugin) => {
        await runPluginSetup(plugin, { directory: "/somewhere/else" });
        return host;
      },
    });
    await expect(runtime.prepare(request())).rejects.toThrow("was not set up for");
    expect(host.calls.some(([name]) => name === "sessions.create")).toBe(false);
  });

  it("does not resume a conversation of another directory, and says so as for one that is gone: the caller starts a new one", async () => {
    const w = world();
    const first = await w.runtime.prepare(request());
    first.discard();
    w.host.info.set(first.sessionID, { model: MODEL, location: { directory: "/somewhere/else" } });
    w.host.calls.length = 0;
    const failed = await w.runtime.prepare(request({ resumeId: first.sessionID })).catch((err: Error) => err);
    expect((failed as Error).message).toContain("belongs to another directory");
    // What the manager keys on to drop the stored id and open a new conversation.
    expect((failed as Error).message).toContain("No conversation found");
    // Nothing of it was touched or bound.
    expect(w.host.calls.some(([name]) => /update|environment|prompt|switchModel/.test(name))).toBe(false);
    await expect(w.harness.fire("session context", { sessionID: first.sessionID, system: [], tools: {} })).rejects.toThrow("not one Tomo runs");
    // A conversation whose directory the host does not say is treated the same.
    w.host.info.set(first.sessionID, { model: MODEL });
    await expect(w.runtime.prepare(request({ resumeId: first.sessionID }))).rejects.toThrow("No conversation found");
  });

  it("refuses a tool the host was never given", async () => {
    const w = world();
    const stranger = defineTool("stranger", "Not in the catalog.", {}, async () => ({ content: [] }));
    await expect(w.runtime.prepare(request({ tools: [note, stranger] }))).rejects.toThrow("not registered with the OpenCode host: stranger");
  });

  it("takes the binding back when the environment could not be registered: a shell would get the daemon's", async () => {
    const w = world();
    w.host.environmentError = new Error("environment failed");
    await expect(w.runtime.prepare(request())).rejects.toThrow("environment failed");
    await expect(w.harness.fire("session context", { sessionID: "ses_fake1", system: [], tools: {} })).rejects.toThrow("not one Tomo runs");
  });

  it("bars every tool between prepare and open, and unbinds a session given back unopened", async () => {
    const w = world();
    const prepared = await w.runtime.prepare(request());
    const call = { sessionID: prepared.sessionID, tool: "shell", input: { command: "ls" }, codemode: false };
    await expect(w.harness.fire("tool execute.before", { ...call })).rejects.toThrow("Tools are not available on this turn.");
    prepared.discard();
    await expect(w.harness.fire("tool execute.before", { ...call })).rejects.toThrow("not one Tomo runs");
    expect(() => w.runtime.open({ prepared, timeoutMs: 1_000, showThinking: false, prepareBlock: prepareBlock(false) })).toThrow("already opened or given back");
  });

  it("opens a prepared session once, and none after shutdown", async () => {
    const o = await opened();
    expect(() => o.runtime.open({ prepared: o.prepared, timeoutMs: 1_000, showThinking: false, prepareBlock: prepareBlock(false) })).toThrow("already opened");
    const spare = await o.runtime.prepare(request());
    await o.runtime.shutdown();
    expect(o.session.isAlive()).toBe(false);
    expect(o.host.closed).toBe(true);
    expect(() => o.runtime.open({ prepared: spare, timeoutMs: 1_000, showThinking: false, prepareBlock: prepareBlock(false) })).toThrow("Session is closed");
    await expect(o.runtime.prepare(request())).rejects.toThrow("Session is closed");
  });
});

describe("a turn", () => {
  let o: Opened;
  beforeEach(async () => { o = await opened(); });
  afterEach(() => { o.session.close(); });

  it("hands the prompt over with its files inline, and says so as it goes out, before the host answers", async () => {
    let admit!: () => void;
    o.host.promptGate = new Promise<void>((resolve) => { admit = resolve; });
    const handedOff = vi.fn();
    const done = o.session.send({
      text: "look at this",
      images: [{ data: "aW1n", mediaType: "image/png" }],
      documents: [{ data: "cGRm", mediaType: "application/pdf", filename: "a.pdf" }],
      onPromptHandedOff: handedOff,
    });
    await tick();
    expect(o.prompts()).toEqual([{
      sessionID: o.id, text: "look at this",
      files: [
        { uri: "data:image/png;base64,aW1n", source: { type: "inline" } },
        { uri: "data:application/pdf;base64,cGRm", source: { type: "inline" }, name: "a.pdf" },
      ],
    }]);
    // The host may run it before the call returns: a crash then must not send it again.
    expect(handedOff).toHaveBeenCalledTimes(1);
    admit();
    await tick();
    expect(handedOff).toHaveBeenCalledTimes(1);
    o.emit("session.execution.started");
    o.emit("session.execution.succeeded");
    await expect(done).resolves.toBe(EMPTY_REPLY);
    expect(handedOff).toHaveBeenCalledTimes(1);
  });

  it("ships a step's text blocks when the step ends, in order, and resolves with them joined", async () => {
    const shipped: string[] = [];
    const t = await turn(o, { text: "hi", onBlock: (block) => { shipped.push(block); } });
    o.emit("session.text.ended", { text: "First." });
    o.emit("session.text.ended", { text: "   " });
    o.emit("session.reasoning.ended", { text: "private reasoning" });
    o.emit("session.text.ended", { text: "Second." });
    await tick();
    // Not before the model call is complete: it may still fail and be made again.
    expect(shipped).toEqual([]);
    o.emit("session.step.ended", step(1, 1));
    await tick();
    expect(shipped).toEqual(["First.", "Second."]);
    expect(t.settled()).toBe("pending");
    o.emit("session.execution.succeeded");
    await expect(t.done).resolves.toBe("First.\nSecond.");
    expect(o.session.isBusy()).toBe(false);
    expect(o.session.takeUndeliveredReply()).toBe(false);
  });

  it("drops what a model call said when it fails, so a call made again is not said twice", async () => {
    const shipped: string[] = [];
    const t = await turn(o, { text: "hi", onBlock: (block) => { shipped.push(block); } });
    for (let tries = 0; tries < 3; tries++) {
      o.emit("session.reasoning.ended", { text: "thinking, cut off" });
      o.emit("session.text.ended", { text: "PARTIAL" });
      o.emit("session.tool.input.started", { id: `call_cut_${tries}`, name: "shell" });
      o.emit("session.step.failed", step(0, 0));
      await o.modelCall();
      o.emit("session.step.started", { model: MODEL });
    }
    o.emit("session.text.ended", { text: "FULL ANSWER" });
    o.emit("session.step.ended", step(10, 5));
    o.emit("session.execution.succeeded");
    await expect(t.done).resolves.toBe("FULL ANSWER");
    expect(shipped).toEqual(["FULL ANSWER"]);
    // A call the failed tries only began has no outcome, and is not counted.
    expect(o.rows).toHaveLength(1);
    expect(o.rows[0]).toMatchObject({ tools: 0, tokens: { input: 10, output: 5 } });
    expect(o.toolResults).toEqual([]);
    expect(o.session.lastResult).toMatchObject({ inputTokens: 10, outputTokens: 5 });
  });

  it("hands on the text written before a tool call once the tool is seen to run, not when the tool is done", async () => {
    const shipped: string[] = [];
    const t = await turn(o, { text: "hi", onBlock: (block) => { shipped.push(block); } });
    o.emit("session.tool.input.started", { id: "call_1", name: "shell" });
    o.emit("session.tool.called", { id: "call_1" });
    o.emit("session.text.ended", { text: "I WILL RUN IT" });
    o.emit("session.step.streamed");
    await tick();
    // The stream ended, well or not: nothing says yet.
    expect(shipped).toEqual([]);
    o.emit("session.tool.progress", { id: "call_1" });
    await tick();
    expect(shipped).toEqual(["I WILL RUN IT"]);
    o.emit("session.tool.success", { id: "call_1", content: [] });
    o.emit("session.step.ended", step(10, 5));
    o.emit("session.execution.succeeded");
    await expect(t.done).resolves.toBe("I WILL RUN IT");
    expect(shipped).toEqual(["I WILL RUN IT"]);

    // A tool that reports no progress: its result says as much.
    const second = await turn(o, { text: "hi", onBlock: (block) => { shipped.push(block); } });
    o.emit("session.tool.input.started", { id: "call_2", name: "tomo-internal_note_add" });
    o.emit("session.text.ended", { text: "NOTING" });
    o.emit("session.step.streamed");
    o.emit("session.tool.success", { id: "call_2", content: [] });
    await tick();
    expect(shipped).toEqual(["I WILL RUN IT", "NOTING"]);
    o.emit("session.step.ended", step(10, 5));
    o.emit("session.execution.succeeded");
    await second.done;
  });

  it("does not take a failed tool call for a model call that stands: a stream cut in the middle of a call fails the call too", async () => {
    const shipped: string[] = [];
    const t = await turn(o, { text: "hi", onBlock: (block) => { shipped.push(block); } });
    o.emit("session.text.ended", { text: "PARTIAL" });
    o.emit("session.tool.input.started", { id: "call_1", name: "shell" });
    o.emit("session.step.streamed");
    o.emit("session.tool.failed", { id: "call_1", error: { message: "cut off" } });
    o.emit("session.tool.progress", { id: "call_1" });
    await tick();
    expect(shipped).toEqual(["PARTIAL"]);
    o.emit("session.execution.succeeded");
    await t.done;

    const cut = await turn(o, { text: "hi", onBlock: (block) => { shipped.push(block); } });
    shipped.length = 0;
    o.emit("session.text.ended", { text: "PARTIAL" });
    o.emit("session.tool.input.started", { id: "call_2", name: "shell" });
    o.emit("session.step.streamed");
    o.emit("session.tool.failed", { id: "call_2", error: { message: "cut off" } });
    o.emit("session.step.failed", step(0, 0));
    // Nothing after a failed step hands its text on, whatever arrives.
    o.emit("session.tool.progress", { id: "call_2" });
    o.emit("session.tool.success", { id: "call_2", content: [] });
    o.emit("session.retry.scheduled", { attempt: 2 });
    await o.modelCall();
    o.emit("session.step.started", { model: MODEL });
    o.emit("session.text.ended", { text: "FULL" });
    o.emit("session.step.streamed");
    o.emit("session.step.ended", step(10, 5));
    o.emit("session.execution.succeeded");
    await expect(cut.done).resolves.toBe("FULL");
    expect(shipped).toEqual(["FULL"]);
  });

  it("the owner's Stop during a tool: what the step said is delivered once, though the step then fails", async () => {
    const shipped: string[] = [];
    const t = await turn(o, { text: "hi", onBlock: (block) => { shipped.push(block); } });
    o.emit("session.tool.input.started", { id: "call_1", name: "tomo-internal_note_add" });
    o.emit("session.text.ended", { text: "PRE-STOP" });
    o.emit("session.step.streamed");
    await tick();
    expect(await o.session.stop()).toBe(true);
    o.emit("session.tool.failed", { id: "call_1", error: { message: "aborted" } });
    o.emit("session.step.failed", step(0, 0));
    o.emit("session.execution.interrupted", { reason: "user" });
    await expect(t.done).resolves.toBe("PRE-STOP");
    expect(shipped).toEqual(["PRE-STOP"]);
  });

  it("Tomo gives up on a turn whose tool hangs without a word (timeout, lost stream, close): what the step said is delivered once", async () => {
    for (const how of ["timeout", "lost", "close"] as const) {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const w = await opened({ open: { timeoutMs: 5_000 } });
      const shipped: string[] = [];
      const done = w.session.send({ text: "hi", onBlock: (block) => { shipped.push(block); } }).catch((err: unknown) => err);
      await tick();
      w.emit("session.execution.started");
      await w.modelCall();
      w.emit("session.step.started", { model: MODEL });
      w.emit("session.tool.input.started", { id: "call_1", name: "tomo-internal_note_add" });
      w.emit("session.text.ended", { text: `BEFORE-THE-HANG ${how}` });
      w.emit("session.step.streamed");
      await tick();
      expect(shipped).toEqual([]);
      if (how === "timeout") await vi.advanceTimersByTimeAsync(5_000);
      else if (how === "lost") w.host.failStream(new Error("stream reset"));
      else w.session.close();
      const failed = await done;
      expect(failed).toBeInstanceOf(Error);
      await tick();
      expect(shipped).toEqual([`BEFORE-THE-HANG ${how}`]);
      vi.useRealTimers();
      await w.runtime.shutdown();
    }
  });

  /** A turn whose step said two blocks and then hangs in a silent tool, on a session with a 5 s timeout. Fake timers are on. */
  async function hanging(onBlock: (block: string) => void | Promise<void>, onBlockAbandoned?: () => void) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const w = await opened({ open: { timeoutMs: 5_000, showThinking: true, prepareBlock: prepareBlock(true) } });
    let state = "pending";
    const done = w.session.send({ text: "hi", onBlock, ...(onBlockAbandoned ? { onBlockAbandoned } : {}) }).catch((err: unknown) => { state = "rejected"; return err; });
    await tick();
    w.emit("session.execution.started");
    await w.modelCall();
    w.emit("session.step.started", { model: MODEL });
    w.emit("session.tool.input.started", { id: "call_1", name: "tomo-internal_note_add" });
    w.emit("session.reasoning.ended", { text: "first block" });
    w.emit("session.text.ended", { text: "second block" });
    w.emit("session.step.streamed");
    await tick();
    return { w, done, settled: () => state };
  }

  it("giving up with a slow channel: the turn's error comes after its blocks, which arrive in order", async () => {
    const order: string[] = [];
    let release!: () => void;
    const h = await hanging((block) => {
      if (order.length === 0) { order.push(`start ${block}`); return new Promise<void>((resolve) => { release = () => { order.push("first landed"); resolve(); }; }); }
      order.push(block);
    });
    await vi.advanceTimersByTimeAsync(5_000);
    await tick();
    // Timed out, and waiting for the first block to land: not rejected, and the second not sent ahead of it.
    expect(h.settled()).toBe("pending");
    expect(order).toEqual(["start 💭 first block"]);
    release();
    void h.done.then(() => order.push("rejected"));
    vi.useRealTimers();
    expect(((await h.done) as Error).message).toContain(QUERY_TIMEOUT_ERROR_PREFIX);
    await tick();
    expect(order).toEqual(["start 💭 first block", "first landed", "second block", "rejected"]);
    await h.w.runtime.shutdown();
  });

  it("giving up with a send that never settles: the turn still rejects within the bound, and nothing of it is sent afterwards", async () => {
    const sent: string[] = [];
    const abandoned = vi.fn();
    let release!: () => void;
    const h = await hanging((block) => { sent.push(block); return new Promise<void>((resolve) => { release = resolve; }); }, abandoned);
    await vi.advanceTimersByTimeAsync(5_000);
    await tick();
    expect(h.settled()).toBe("pending");
    await vi.advanceTimersByTimeAsync(LATE_DELIVERY_MS);
    expect(((await h.done) as Error).message).toContain(QUERY_TIMEOUT_ERROR_PREFIX);
    expect(abandoned).toHaveBeenCalledTimes(1);
    // The stuck send comes back long after: the block behind it stays unsent.
    release();
    await vi.advanceTimersByTimeAsync(60_000);
    vi.useRealTimers();
    await tick();
    expect(sent).toEqual(["💭 first block"]);
    expect(abandoned).toHaveBeenCalledTimes(1);

    // And the next turn, on a new session of the same conversation, gets nothing of the old one.
    h.w.emit("session.execution.interrupted", { reason: "user" });
    await h.w.session.whenClosed();
    const next = await opened({ world: h.w, request: { resumeId: h.w.id } });
    const nextBlocks: string[] = [];
    const t = await turn(next, { text: "next", onBlock: (block) => { nextBlocks.push(block); } });
    next.emit("session.text.ended", { text: "of the new turn" });
    next.emit("session.execution.succeeded");
    expect(await t.done).toBe("of the new turn");
    expect(nextBlocks).toEqual(["of the new turn"]);
    expect(sent).toEqual(["💭 first block"]);
    await h.w.runtime.shutdown();
  });

  it("giving up with a block whose send fails: it is given up on once, the next one is still sent, then the error", async () => {
    const sent: string[] = [];
    const abandoned = vi.fn();
    const h = await hanging((block) => { sent.push(block); if (sent.length === 1) throw new Error("channel down"); }, abandoned);
    await vi.advanceTimersByTimeAsync(5_000);
    vi.useRealTimers();
    expect(await h.done).toBeInstanceOf(Error);
    expect(sent).toEqual(["💭 first block", "second block"]);
    expect(abandoned).toHaveBeenCalledTimes(1);
    await h.w.runtime.shutdown();
  });

  it("ACCEPTED: events lost right after a stream ended and before its failure was read deliver that step's text, in a turn that fails", async () => {
    // `step.streamed` is also what a dropped stream emits, with `step.failed` right behind. Lose the events between the
    // two and the partial is delivered. Decided, not an accident: the other choice loses real text when a silent tool hangs.
    const shipped: string[] = [];
    const t = await turn(o, { text: "hi", onBlock: (block) => { shipped.push(block); } });
    const outcome = t.done.catch((err: unknown) => err);
    o.emit("session.text.ended", { text: "PARTIAL-OF-A-DROPPED-STREAM" });
    o.emit("session.step.streamed");
    await tick();
    o.host.failStream(new Error("stream reset"));
    expect(await outcome).toBeInstanceOf(SdkResultError);
    expect(shipped).toEqual(["PARTIAL-OF-A-DROPPED-STREAM"]);
  });

  describe("a tool call counts in the usage row only when its step is known to stand", () => {
    // One call, written in full; then the stream ends; then what the table says. `end` is how the turn ends.
    const cases: Array<{ name: string; after: Array<[string, Record<string, unknown>?]>; end: "succeeded" | "failed" | "stop" | "timeout" | "none"; tools: number; stopFirst?: true }> = [
      { name: "the step ends well", after: [["session.tool.success", { id: "c", content: [] }], ["session.step.ended", step(10, 5)]], end: "succeeded", tools: 1 },
      { name: "the gate refuses the call, in a step that stands", after: [["session.tool.failed", { id: "c", error: { message: "refused" } }], ["session.step.ended", step(10, 5)]], end: "succeeded", tools: 1 },
      { name: "the stream dropped and a retry is scheduled", after: [["session.tool.failed", { id: "c", error: { message: "cut" } }], ["session.step.failed", step(0, 0)], ["session.retry.scheduled", { attempt: 2 }], ["session.step.started", { model: MODEL }], ["session.step.ended", step(10, 5)]], end: "succeeded", tools: 0 },
      { name: "the stream dropped and the call is made again without a word", after: [["session.tool.failed", { id: "c", error: { message: "cut" } }], ["session.step.failed", step(0, 0)], ["session.step.started", { model: MODEL }], ["session.step.ended", step(10, 5)]], end: "succeeded", tools: 0 },
      { name: "the stream dropped and the execution fails", after: [["session.tool.failed", { id: "c", error: { message: "cut" } }], ["session.step.failed", step(1, 0)]], end: "failed", tools: 0 },
      { name: "the stream dropped, and the owner stops during the wait for the retry", after: [["session.tool.failed", { id: "c", error: { message: "cut" } }], ["session.step.failed", step(1, 0)], ["session.retry.scheduled", { attempt: 2 }]], end: "stop", tools: 0 },
      { name: "the stream dropped, and the owner stops before anything else is said", after: [["session.tool.failed", { id: "c", error: { message: "cut" } }], ["session.step.failed", step(1, 0)]], end: "stop", tools: 0 },
      { name: "the owner stops a running tool", after: [["session.tool.progress", { id: "c" }], ["session.tool.failed", { id: "c", error: { message: "aborted" } }], ["session.step.failed", step(1, 0)]], end: "stop", tools: 1 },
      { name: "the owner stops a tool that says nothing while it runs", after: [["session.tool.failed", { id: "c", error: { message: "aborted" } }], ["session.step.failed", step(1, 0)]], end: "stop", tools: 1, stopFirst: true },
      { name: "the timeout during a running tool", after: [["session.tool.progress", { id: "c" }], ["session.step.ended", step(0, 0)]], end: "timeout", tools: 1 },
      { name: "the timeout during a tool that says nothing while it runs, after an earlier step", after: [], end: "timeout", tools: 1 },
    ];
    for (const row of cases) {
      it(`${row.name}: ${row.tools}`, async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const w = await opened({ open: { timeoutMs: 5_000 } });
        const done = w.session.send({ text: "hi" }).catch((err: unknown) => err);
        await tick();
        w.emit("session.execution.started");
        // The context hook as often as any model call of the row needs.
        await w.modelCall();
        await w.modelCall();
        w.emit("session.step.started", { model: MODEL });
        // An earlier step, so every row has a usage row to read.
        w.emit("session.step.ended", step(1, 1));
        w.emit("session.step.started", { model: MODEL });
        w.emit("session.tool.input.started", { id: "c", name: "shell" });
        w.emit("session.tool.called", { id: "c" });
        w.emit("session.step.streamed");
        await w.modelCall();
        // `stopFirst`: the owner's Stop is what fails the step, so it is asked before the step's failure is read.
        if (row.stopFirst) expect(await w.session.stop()).toBe(true);
        for (const [type, data] of row.after) w.emit(type, data ?? {});
        await tick();
        if (row.end === "stop") {
          if (!row.stopFirst) expect(await w.session.stop()).toBe(true);
          w.emit("session.execution.interrupted", { reason: "user" });
        } else if (row.end === "timeout") {
          await vi.advanceTimersByTimeAsync(5_000);
        } else {
          w.emit(`session.execution.${row.end}`, row.end === "failed" ? { error: { message: "gave up" } } : {});
        }
        vi.useRealTimers();
        await done;
        expect(w.rows).toHaveLength(1);
        expect(w.rows[0]!.tools).toBe(row.tools);
        await w.runtime.shutdown();
      });
    }
  });

  it("Tomo gives up on a turn in the middle of a model call's text, or after its stream failed: nothing half-said is delivered", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const midText = await opened({ open: { timeoutMs: 5_000 } });
    const shipped: string[] = [];
    const first = midText.session.send({ text: "hi", onBlock: (block) => { shipped.push(block); } }).catch((err: unknown) => err);
    await tick();
    await midText.modelCall();
    midText.emit("session.step.started", { model: MODEL });
    midText.emit("session.text.ended", { text: "the stream has not ended" });
    await tick();
    await vi.advanceTimersByTimeAsync(5_000);
    await first;

    const failedStep = await opened({ open: { timeoutMs: 5_000 } });
    const second = failedStep.session.send({ text: "hi", onBlock: (block) => { shipped.push(block); } }).catch((err: unknown) => err);
    await tick();
    await failedStep.modelCall();
    failedStep.emit("session.step.started", { model: MODEL });
    failedStep.emit("session.text.ended", { text: "PARTIAL" });
    failedStep.emit("session.step.streamed");
    failedStep.emit("session.step.failed", step(0, 0));
    await tick();
    await vi.advanceTimersByTimeAsync(5_000);
    await second;
    vi.useRealTimers();
    await tick();
    expect(shipped).toEqual([]);
    await midText.runtime.shutdown();
    await failedStep.runtime.shutdown();
  });

  it("the plugin gone in the middle of a turn: what the step had said is not handed on with the failure", async () => {
    const shipped: string[] = [];
    const t = await turn(o, { text: "hi", onBlock: (block) => { shipped.push(block); } });
    const outcome = t.done.catch((err: unknown) => err);
    o.emit("session.tool.input.started", { id: "call_1", name: "shell" });
    o.emit("session.text.ended", { text: "said under no gate?" });
    o.emit("session.step.streamed");
    o.host.emit("permission.asked", { sessionID: o.id, id: "per_9", action: "shell", resources: ["x"] });
    expect(await outcome).toBeInstanceOf(SdkResultError);
    await tick();
    expect(shipped).toEqual([]);
  });

  it("drops the unfinished step's text of an execution that failed, and keeps it for one the owner stopped", async () => {
    const shipped: string[] = [];
    const failing = await turn(o, { text: "hi", onBlock: (block) => { shipped.push(block); } });
    o.emit("session.text.ended", { text: "half of a failed call" });
    o.emit("session.execution.failed", { error: { message: "boom" } });
    await expect(failing.done).rejects.toBeInstanceOf(SdkResultError);
    expect(shipped).toEqual([]);

    const stopping = await turn(o, { text: "hi", onBlock: (block) => { shipped.push(block); } });
    o.emit("session.text.ended", { text: "said before Stop" });
    await tick();
    expect(await o.session.stop()).toBe(true);
    o.emit("session.execution.interrupted", { reason: "user" });
    await expect(stopping.done).resolves.toBe("said before Stop");
    expect(shipped).toEqual(["said before Stop"]);
  });

  it("a close while the finished turn's context is being read: the reply stands, and there is one usage row", async () => {
    let answer!: (value: { window: { measured: number; limit: number } }) => void;
    o.host.experimental.session.contextUsage = () => new Promise((resolve) => { answer = resolve; });
    const shipped: string[] = [];
    const t = await turn(o, { text: "hi", onBlock: (block) => { shipped.push(block); } });
    o.emit("session.text.ended", { text: "DELIVERED-FULLY" });
    o.emit("session.step.ended", step(10, 5));
    o.emit("session.execution.succeeded");
    await tick();
    expect(t.settled()).toBe("pending");
    o.session.close();
    await expect(t.done).resolves.toBe("DELIVERED-FULLY");
    expect(shipped).toEqual(["DELIVERED-FULLY"]);
    expect(o.rows).toHaveLength(1);
    expect(o.rows[0]!.subtype).toBeUndefined();
    expect(o.session.lastResult).toMatchObject({ inputTokens: 10, contextEstimated: true });
    answer({ window: { measured: 1, limit: 2 } });
    await tick();
    expect(o.rows).toHaveLength(1);
  });

  it("the timeout, a lost stream or a Stop while a finished turn's context is being read change nothing: one row, the turn as it ended", async () => {
    for (const disturb of ["lost", "stop", "interrupt"] as const) {
      const w = await opened();
      w.host.experimental.session.contextUsage = () => new Promise(() => {});
      const t = await turn(w);
      w.emit("session.text.ended", { text: "done" });
      w.emit("session.step.ended", step(3, 1));
      w.emit("session.execution.failed", { error: { message: "the provider said no" } });
      const outcome = t.done.catch((err: unknown) => err);
      await tick();
      if (disturb === "lost") w.host.failStream(new Error("stream reset"));
      else if (disturb === "stop") expect(await w.session.stop()).toBe(false);
      else w.session.interrupt(new Error("Query timed out after 5 seconds"));
      if (disturb === "stop") w.session.close();
      const failed = await outcome;
      expect(failed).toBeInstanceOf(SdkResultError);
      expect((failed as SdkResultError).errors).toEqual(["the provider said no"]);
      expect(w.rows).toHaveLength(1);
      await w.runtime.shutdown();
    }
  });

  it("ships reasoning as a thinking block only when thinking is shown", async () => {
    const shown = await opened({ open: { showThinking: true } });
    const shipped: string[] = [];
    const t = await turn(shown, { text: "hi", onBlock: (block) => { shipped.push(block); } });
    shown.emit("session.reasoning.ended", { text: "weighing it" });
    shown.emit("session.text.ended", { text: "Done." });
    shown.emit("session.execution.succeeded");
    await expect(t.done).resolves.toBe("💭 weighing it\nDone.");
    expect(shipped).toEqual(["💭 weighing it", "Done."]);
    shown.session.close();
  });

  it("resolves a turn with no text as an empty reply, and keeps a trailing NO_REPLY", async () => {
    const empty = await turn(o);
    o.emit("session.reasoning.ended", { text: "nothing to say" });
    o.emit("session.execution.succeeded");
    await expect(empty.done).resolves.toBe(EMPTY_REPLY);

    const shipped: string[] = [];
    const silent = await turn(o, { text: "heartbeat", onBlock: (block) => { shipped.push(block); } });
    o.emit("session.text.ended", { text: "NO_REPLY" });
    o.emit("session.execution.succeeded");
    await expect(silent.done).resolves.toBe("NO_REPLY");
    expect(shipped).toEqual([]);
  });

  it("delivers one block at a time and does not end the turn before the last one landed", async () => {
    const releases: Array<() => void> = [];
    const started: string[] = [];
    const t = await turn(o, { text: "hi", onBlock: (block) => { started.push(block); return new Promise<void>((resolve) => { releases.push(resolve); }); } });
    o.emit("session.text.ended", { text: "One." });
    o.emit("session.text.ended", { text: "Two." });
    o.emit("session.execution.succeeded");
    await tick();
    expect(started).toEqual(["One."]);
    releases[0]!();
    await tick();
    expect(started).toEqual(["One.", "Two."]);
    expect(t.settled()).toBe("pending");
    releases[1]!();
    await expect(t.done).resolves.toBe("One.\nTwo.");
  });

  it("gives up on a block whose delivery outlasts the budget, once, and moves on", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const abandoned = vi.fn();
    const started: string[] = [];
    const done = o.session.send({ text: "hi", onBlockAbandoned: abandoned, onBlock: (block) => { started.push(block); return block === "Stuck." ? new Promise<void>(() => {}) : undefined; } });
    await tick();
    await o.modelCall();
    o.emit("session.text.ended", { text: "Stuck." });
    o.emit("session.text.ended", { text: "Next." });
    o.emit("session.execution.succeeded");
    await tick();
    expect(started).toEqual(["Stuck."]);
    await vi.advanceTimersByTimeAsync(DELIVERY_TIMEOUT_MS - 1);
    expect(abandoned).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    vi.useRealTimers();
    await expect(done).resolves.toBe("Stuck.\nNext.");
    expect(abandoned).toHaveBeenCalledTimes(1);
    expect(started).toEqual(["Stuck.", "Next."]);
  });

  it("gives up on a block whose sink throws, and the turn goes on", async () => {
    const abandoned = vi.fn();
    const t = await turn(o, { text: "hi", onBlockAbandoned: abandoned, onBlock: () => { throw new Error("channel down"); } });
    o.emit("session.text.ended", { text: "Said." });
    o.emit("session.execution.succeeded");
    await expect(t.done).resolves.toBe("Said.");
    expect(abandoned).toHaveBeenCalledTimes(1);
  });

  it("closed in the middle of a delivery: the block is given up on once, the turn rejects, the execution is interrupted and the binding is gone", async () => {
    const abandoned = vi.fn();
    const t = await turn(o, { text: "hi", onBlockAbandoned: abandoned, onBlock: () => new Promise<void>(() => {}) });
    o.emit("session.text.ended", { text: "Half." });
    o.emit("session.step.ended", step(1, 1));
    await tick();
    o.session.close();
    await expect(t.done).rejects.toThrow(/^Session is closed$/);
    expect(abandoned).toHaveBeenCalledTimes(1);
    expect(o.session.isAlive()).toBe(false);
    await tick();
    expect(o.interrupts()).toBe(1);
    await expect(o.gate()).rejects.toThrow("not one Tomo runs");
    // The execution's end is what whenClosed() waits for.
    let closed = false;
    void o.session.whenClosed().then(() => { closed = true; });
    await tick();
    expect(closed).toBe(false);
    o.emit("session.execution.interrupted", { reason: "user" });
    await o.session.whenClosed();
    await o.session.whenEventLoopDone();
    await expect(o.session.send({ text: "again" })).rejects.toThrow("Session is closed");
    o.session.close();
    expect(abandoned).toHaveBeenCalledTimes(1);
  });

  it("rejects a failed execution as an SDK result error the manager never retries, and stays usable", async () => {
    const t = await turn(o);
    o.emit("session.text.ended", { text: "Partly." });
    o.emit("session.step.failed", step(10, 2));
    o.emit("session.execution.failed", { error: { type: "provider", message: "rate limited" } });
    const failed = await t.done.catch((err: unknown) => err);
    expect(failed).toBeInstanceOf(SdkResultError);
    expect(failed).toMatchObject({ subtype: "error_during_execution", errors: ["provider: rate limited"], numTurns: 1, isResumeMissing: false });
    expect(o.session.isAlive()).toBe(true);
    expect(o.interrupts()).toBe(0);

    const next = await turn(o);
    o.emit("session.text.ended", { text: "Fine now." });
    o.emit("session.execution.succeeded");
    await expect(next.done).resolves.toBe("Fine now.");
  });

  it("an execution interrupted by nobody Tomo knows fails the turn", async () => {
    const t = await turn(o);
    o.emit("session.execution.interrupted", { reason: "shutdown" });
    await expect(t.done).rejects.toMatchObject({ name: "SdkResultError", errors: ["interrupted: shutdown"] });
  });

  it("a prompt the host says it did not take is not one to send again: an error result, handed over, and the session goes", async () => {
    o.host.promptError = new Error("Session is closed");
    const handedOff = vi.fn();
    const failed = await o.session.send({ text: "hi", onPromptHandedOff: handedOff }).catch((err: unknown) => err);
    // The host may have started it all the same. Not the plain error: the manager would run the message again on "Session is closed".
    expect(failed).toBeInstanceOf(SdkResultError);
    expect((failed as SdkResultError).errors).toEqual(["the OpenCode host did not take the prompt", "Session is closed"]);
    expect((failed as Error).message).not.toContain("Session is closed");
    expect(handedOff).toHaveBeenCalledTimes(1);
    expect(o.rows).toEqual([]);
    // No later turn of this session can be handed the events of an execution nobody knows about.
    expect(o.session.isAlive()).toBe(false);
    await tick();
    expect(o.interrupts()).toBe(1);
    await expect(o.session.send({ text: "next" })).rejects.toThrow("Session is closed");
  });

  it("a prompt rejected with words the manager retries on is still not one to send again", async () => {
    o.host.promptError = new Error("No conversation found with session ID: ses_any");
    const failed = await o.session.send({ text: "hi" }).catch((err: unknown) => err);
    expect(failed).toBeInstanceOf(SdkResultError);
    // Zero turns and "No conversation found" in every error is what the manager clears the link and runs the message again on.
    expect((failed as SdkResultError).isResumeMissing).toBe(false);
    expect((failed as Error).message).not.toContain("No conversation found");
  });

  it("closed while the prompt call is still out: says handed over, because the host may have it", async () => {
    o.host.promptGate = new Promise<void>(() => {});
    const order: string[] = [];
    const done = o.session.send({ text: "hi", onPromptHandedOff: () => { order.push("handed off"); } });
    done.catch(() => { order.push("rejected"); });
    await tick();
    o.session.close();
    await tick();
    expect(order).toEqual(["handed off", "rejected"]);
  });

  it("runs a second send after the first, never into it", async () => {
    const first = await turn(o, { text: "one" });
    const second = o.session.send({ text: "two" });
    await tick();
    expect(o.prompts().map((prompt) => prompt.text)).toEqual(["one"]);
    o.emit("session.execution.succeeded");
    await expect(first.done).resolves.toBe(EMPTY_REPLY);
    await tick();
    expect(o.prompts().map((prompt) => prompt.text)).toEqual(["one", "two"]);
    o.emit("session.execution.started");
    o.emit("session.execution.succeeded");
    await expect(second).resolves.toBe(EMPTY_REPLY);
  });
});

describe("the inactivity timeout", () => {
  it("fails the turn with the timeout the manager keys on, and interrupts the execution so a hung command is killed", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const o = await opened({ open: { timeoutMs: 5_000 } });
    const done = o.session.send({ text: "run it" });
    const outcome = done.catch((err: Error) => err);
    await tick();
    o.emit("session.execution.started");
    await tick();
    // Each event of the turn gives it a full window again.
    await vi.advanceTimersByTimeAsync(4_000);
    o.emit("session.tool.input.started", { id: "call_1", name: "shell" });
    await o.modelCall();
    await tick();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(o.session.isAlive()).toBe(true);
    expect(o.interrupts()).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    const err = await outcome as Error;
    expect(err.message).toBe(`${QUERY_TIMEOUT_ERROR_PREFIX} 5 seconds`);
    expect(err).not.toBeInstanceOf(SdkResultError);
    expect(o.session.isAlive()).toBe(false);
    await tick();
    expect(o.interrupts()).toBe(1);
    await expect(o.gate()).rejects.toThrow("not one Tomo runs");
    // Nobody saw the execution end: the wait is bounded.
    await vi.advanceTimersByTimeAsync(CLOSE_SETTLE_MS);
    vi.useRealTimers();
    await o.session.whenClosed();
  });

  it("is not running while a block is being delivered", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const o = await opened({ open: { timeoutMs: 5_000 } });
    let release!: () => void;
    const done = o.session.send({ text: "hi", onBlock: () => new Promise<void>((resolve) => { release = resolve; }) });
    await tick();
    await o.modelCall();
    o.emit("session.text.ended", { text: "Slow channel." });
    o.emit("session.step.ended", step(1, 1));
    await tick();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(o.session.isAlive()).toBe(true);
    release();
    o.emit("session.execution.succeeded");
    await tick();
    vi.useRealTimers();
    await expect(done).resolves.toBe("Slow channel.");
    o.session.close();
  });
});

describe("stop, interrupt and steer", () => {
  let o: Opened;
  beforeEach(async () => { o = await opened(); });
  afterEach(() => { o.session.close(); });

  it("stop() interrupts the execution, and the turn resolves with what was said, marked stopped; the session stays", async () => {
    expect(await o.session.stop()).toBe(false);
    const replyContext: ReplyContext = { turnId: "t1", channel: "telegram" };
    const t = await turn(o, { text: "long job", replyContext });
    o.emit("session.text.ended", { text: "Starting." });
    await tick();
    expect(await o.session.stop()).toBe(true);
    expect(o.interrupts()).toBe(1);
    expect(t.settled()).toBe("pending");
    o.emit("session.execution.interrupted", { reason: "user" });
    await expect(t.done).resolves.toBe("Starting.");
    expect(replyContext.stopped).toBe(true);
    expect(o.session.isAlive()).toBe(true);

    const quiet: ReplyContext = { turnId: "t2", channel: "telegram" };
    const second = await turn(o, { text: "again", replyContext: quiet });
    await o.session.stop();
    o.emit("session.execution.interrupted", { reason: "user" });
    await expect(second.done).resolves.toBe("NO_REPLY");
    expect(quiet.stopped).toBe(true);
  });

  it("stop() that could not interrupt says so, and the turn is not taken for a stopped one", async () => {
    const replyContext: ReplyContext = { turnId: "t1", channel: "telegram" };
    const t = await turn(o, { text: "long job", replyContext });
    o.host.interruptError = new Error("host busy");
    expect(await o.session.stop()).toBe(false);
    o.host.interruptError = undefined;
    o.emit("session.execution.interrupted", { reason: "other" });
    await expect(t.done).rejects.toBeInstanceOf(SdkResultError);
    expect(replyContext.stopped).toBeUndefined();
  });

  it("stop() in the same tick as send(): the turn is stopped before it starts, and the next one runs", async () => {
    const replyContext: ReplyContext = { turnId: "t-now", channel: "telegram" };
    const done = o.session.send({ text: "never sent", replyContext });
    expect(await o.session.stop()).toBe(true);
    expect(await done).toBe("NO_REPLY");
    expect(replyContext.stopped).toBe(true);
    await tick();
    expect(o.prompts()).toEqual([]);
    expect(o.session.isBusy()).toBe(false);
    // Nothing to stop now.
    expect(await o.session.stop()).toBe(false);
    const next = await turn(o, { text: "the next one" });
    o.emit("session.text.ended", { text: "ran" });
    o.emit("session.execution.succeeded");
    expect(await next.done).toBe("ran");
    expect(o.prompts().map((prompt) => prompt.text)).toEqual(["the next one"]);
  });

  it("stop() before the prompt was sent: it is never sent, and the turn ends as stopped", async () => {
    const replyContext: ReplyContext = { turnId: "t-early", channel: "telegram" };
    const done = o.session.send({ text: "never sent", replyContext });
    for (let i = 0; i < 50 && !o.session.isBusy(); i++) await Promise.resolve();
    expect(o.session.isBusy()).toBe(true);
    expect(o.prompts()).toEqual([]);
    expect(await o.session.stop()).toBe(true);
    expect(await done).toBe("NO_REPLY");
    expect(replyContext.stopped).toBe(true);
    await tick();
    expect(o.prompts()).toEqual([]);
    expect(o.session.isAlive()).toBe(true);
    expect(o.session.isBusy()).toBe(false);
  });

  it("stop() while the prompt call is still out interrupts again once the host has the prompt", async () => {
    let admit!: () => void;
    o.host.promptGate = new Promise<void>((resolve) => { admit = resolve; });
    const done = o.session.send({ text: "hi" });
    await tick();
    expect(o.prompts()).toHaveLength(1);
    expect(await o.session.stop()).toBe(true);
    expect(o.interrupts()).toBe(1);
    admit();
    await tick();
    // The first interrupt found nothing to interrupt.
    expect(o.interrupts()).toBe(2);
    o.emit("session.execution.started");
    o.emit("session.execution.interrupted", { reason: "user" });
    expect(await done).toBe("NO_REPLY");
  });

  it("closed while the prompt call is still out: not settled before the call returned, and what it started is interrupted", async () => {
    let admit!: () => void;
    o.host.promptGate = new Promise<void>((resolve) => { admit = resolve; });
    const done = o.session.send({ text: "hi" }).catch((err: unknown) => err);
    await tick();
    o.session.close();
    await done;
    let settled = false;
    void o.session.whenClosed().then(() => { settled = true; });
    await tick();
    expect(settled).toBe(false);
    expect(o.interrupts()).toBe(1);
    admit();
    await tick();
    expect(o.interrupts()).toBe(2);
    o.emit("session.execution.interrupted", { reason: "user" });
    await o.session.whenClosed();
    expect(settled).toBe(true);
  });

  it("a prompt call that fails after its execution started does not free the session: the turn ends with the execution", async () => {
    let admit!: () => void;
    o.host.promptGate = new Promise<void>((resolve) => { admit = resolve; });
    let handedOff = 0;
    const done = o.session.send({ text: "hi", onPromptHandedOff: () => { handedOff += 1; } });
    let state = "pending";
    done.then(() => { state = "resolved"; }, () => { state = "rejected"; });
    await tick();
    o.emit("session.execution.started");
    await tick();
    o.host.promptError = new Error("connection reset");
    // A Stop whose interrupt came before the host reported anything is repeated now.
    expect(await o.session.stop()).toBe(true);
    admit();
    await tick();
    expect(o.interrupts()).toBe(2);
    expect(state).toBe("pending");
    expect(o.session.isBusy()).toBe(true);
    expect(handedOff).toBe(1);
    await o.modelCall();
    o.emit("session.step.started", { model: MODEL });
    o.emit("session.text.ended", { text: "ran anyway" });
    o.emit("session.execution.interrupted", { reason: "user" });
    expect(await done).toBe("ran anyway");
  });

  it("its events ending under a turn the host has: an error result, never 'Session is closed' (that would run the message again)", async () => {
    const t = await turn(o);
    const outcome = t.done.catch((err: unknown) => err);
    // The pump stops under the session, with nobody having closed it.
    await (await (o.runtime as unknown as { started: Promise<{ pump: { stop(): Promise<void> } }> }).started).pump.stop();
    const failed = await outcome;
    expect(failed).toBeInstanceOf(SdkResultError);
    expect((failed as Error).message).not.toBe("Session is closed");
    expect((failed as SdkResultError).errors[0]).toContain("event queue ended");
    expect(o.session.isAlive()).toBe(false);
  });

  it("a conversation prepared again while a session on it is open: the earlier one is retired, turn and execution, before the new binding", async () => {
    const t = await turn(o);
    const outcome = t.done.catch((err: unknown) => err);
    const again = o.runtime.prepare(request({ resumeId: o.id, gates: () => [{ name: "second", gate: () => deny("the second session's gate") }] }));
    const failed = await outcome;
    expect(failed).toBeInstanceOf(SdkResultError);
    expect((failed as SdkResultError).errors[0]).toContain("prepared again");
    expect(o.session.isAlive()).toBe(false);
    expect(o.interrupts()).toBe(1);
    await tick();
    // Not bound again until the earlier execution was seen to end.
    await expect(o.gate()).rejects.toThrow("not one Tomo runs");
    o.emit("session.execution.interrupted", { reason: "user" });
    const second = await again;
    expect(second.sessionID).toBe(o.id);
    // A prepared session nobody opened is retired by the next prepare too.
    // Two at once on one conversation run one after the other: the later one's rules and environment are the last set.
    let letGo!: () => void;
    const realEnvironment = o.host.sessions.environment;
    let held = 0;
    const asked: string[] = [];
    o.host.sessions.environment = async (input) => { asked.push(String(input.variables.WHOSE)); if (held++ === 0) await new Promise<void>((resolve) => { letGo = resolve; }); return realEnvironment(input); };
    const slow = o.runtime.prepare(request({ resumeId: o.id, shellEnv: () => ({ WHOSE: "earlier" }) }));
    await tick();
    const later = o.runtime.prepare(request({ resumeId: o.id, shellEnv: () => ({ WHOSE: "later" }) }));
    await tick();
    // The later one has not touched the host while the earlier one's call is out.
    expect(asked).toEqual(["earlier"]);
    letGo();
    const earlier = await slow;
    const third = await later;
    expect(o.host.environments.get(o.id)).toMatchObject({ WHOSE: "later" });
    expect(() => o.runtime.open({ prepared: earlier, timeoutMs: 1_000, showThinking: false, prepareBlock: prepareBlock(false) })).toThrow("already opened or given back");
    const live = o.runtime.open({ prepared: third, timeoutMs: 60_000, showThinking: false, prepareBlock: prepareBlock(false) });
    await tick();
    expect(live.isAlive()).toBe(true);
    live.close();
    await tick();
    expect(() => o.runtime.open({ prepared: second, timeoutMs: 1_000, showThinking: false, prepareBlock: prepareBlock(false) })).toThrow("already opened or given back");
  });

  it("closed with a prompt call that outlasts the wait: the conversation is not opened again until it returned, and what it started is interrupted", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let admit!: () => void;
    o.host.promptGate = new Promise<void>((resolve) => { admit = resolve; });
    const done = o.session.send({ text: "hi" }).catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(0);
    o.session.close();
    await done;
    await vi.advanceTimersByTimeAsync(CLOSE_SETTLE_MS * 2);
    await o.session.whenClosed();
    expect(o.interrupts()).toBe(1);
    vi.useRealTimers();
    // Its interrupt, when it comes, must not hit a turn of a new session on the same conversation.
    await expect(o.runtime.prepare(request({ resumeId: o.id }))).rejects.toThrow("an earlier prompt to the host has not returned");
    await expect(o.harness.fire("session context", { sessionID: o.id, system: [], tools: {} })).rejects.toThrow("not one Tomo runs");
    admit();
    await tick();
    expect(o.interrupts()).toBe(2);
    const again = await o.runtime.prepare(request({ resumeId: o.id }));
    again.discard();
  });

  it("interrupt(err) rejects the turn with that error and retires the session", async () => {
    const t = await turn(o);
    const reason = new Error("Turn stopped by /rewind.");
    o.session.interrupt(reason);
    await expect(t.done).rejects.toBe(reason);
    expect(o.session.isAlive()).toBe(false);
    await tick();
    expect(o.interrupts()).toBe(1);
  });

  it("steer() runs as a turn of its own when idle, and declines while a turn is in flight", async () => {
    const handedOff = vi.fn();
    const idle = o.session.steer({ text: "first", join: { replyContext: { turnId: "t1", channel: "telegram" }, onPromptHandedOff: handedOff } });
    await tick();
    expect(o.prompts().map((prompt) => prompt.text)).toEqual(["first"]);
    expect(handedOff).toHaveBeenCalledTimes(1);
    await expect(o.session.steer({ text: "second" })).rejects.toBeInstanceOf(SteerDeclinedError);
    expect(o.prompts()).toHaveLength(1);
    expect(o.session.steeredRequestCount()).toBe(0);
    o.emit("session.execution.started");
    o.emit("session.execution.succeeded");
    await idle;
    // The owner's browser input goes through the queue, never around it.
    await expect(o.session.steer({ text: "web", join: { replyContext: { turnId: "t2", channel: "web" } } })).rejects.toBeInstanceOf(SteerDeclinedError);
    expect(o.prompts()).toHaveLength(1);
  });

  it("keeps the manager's bookkeeping: idle and turn-start waits, activity, the interactive flag, the id", async () => {
    expect(o.session.getSessionId()).toBe(o.id);
    const asManaged: RuntimeSession = o.session;
    expect(asManaged.tasks).toBeUndefined();
    expect(asManaged.tooling).toBeUndefined();
    expect(await o.session.waitForTurnStart(20)).toBe(false);
    const waiting = o.session.waitForTurnStart(5_000);
    const before = o.session.lastActivityAt();
    const t = await turn(o, { text: "hi", replyContext: { turnId: "t1", channel: "telegram", interactive: true } });
    expect(await waiting).toBe(true);
    expect(o.session.isInteractiveTurn()).toBe(true);
    expect(o.session.lastActivityAt()).toBeGreaterThanOrEqual(before);
    let idle = false;
    void o.session.waitForIdle().then(() => { idle = true; });
    await tick();
    expect(idle).toBe(false);
    o.emit("session.execution.succeeded");
    await t.done;
    await tick();
    expect(idle).toBe(true);
    expect(o.session.isInteractiveTurn()).toBe(false);
  });
});

describe("nothing runs without a turn of Tomo's", () => {
  let o: Opened;
  beforeEach(async () => { o = await opened(); });
  afterEach(() => { o.session.close(); });

  it("bars the session's tools unless a turn is in flight", async () => {
    await expect(o.gate()).rejects.toThrow("Tools are not available on this turn.");
    const t = await turn(o);
    await expect(o.gate()).resolves.toBeDefined();
    o.emit("session.execution.succeeded");
    await t.done;
    await expect(o.gate()).rejects.toThrow("Tools are not available on this turn.");
  });

  it("still bars a turn the request itself bars", async () => {
    let barred = true;
    const own = await opened({ request: { barred: () => barred } });
    const t = await turn(own);
    await expect(own.gate()).rejects.toThrow("Tools are not available on this turn.");
    barred = false;
    await expect(own.gate()).resolves.toBeDefined();
    own.emit("session.execution.succeeded");
    await t.done;
    own.session.close();
  });

  it("interrupts an execution nobody prompted and delivers nothing of it", async () => {
    const shipped: string[] = [];
    const t = await turn(o, { text: "hi", onBlock: (block) => { shipped.push(block); } });
    o.emit("session.text.ended", { text: "Mine." });
    o.emit("session.execution.succeeded");
    await t.done;

    o.emit("session.execution.started");
    o.emit("session.text.ended", { text: "Nobody asked." });
    o.emit("session.tool.success", { id: "call_9", content: [{ type: "text", text: "ran" }] });
    o.emit("session.execution.succeeded");
    await tick();
    expect(o.interrupts()).toBe(1);
    expect(shipped).toEqual(["Mine."]);
    expect(o.toolResults).toEqual([]);
    expect(o.rows).toHaveLength(1);
    expect(o.session.isAlive()).toBe(true);
    expect(o.session.isBusy()).toBe(false);
  });

  it("a command left in the background: cancelled, the turn fails loudly and the session closes", async () => {
    const t = await turn(o);
    await o.harness.fire("tool execute.after", { tool: "shell", sessionID: o.id, status: "completed", result: { content: [], metadata: { status: "running", shellID: "sh_left" } } });
    const failed = await t.done.catch((err: unknown) => err);
    expect(failed).toBeInstanceOf(SdkResultError);
    expect((failed as SdkResultError).message).toContain("left running in the background");
    expect((failed as SdkResultError).errors).toEqual(["background shell sh_left"]);
    await tick();
    expect(o.host.calls.filter(([name]) => name === "experimental.job.cancel").map(([, input]) => input)).toEqual([{ id: "sh_left" }]);
    expect(o.interrupts()).toBe(1);
    expect(o.session.isAlive()).toBe(false);
    // What OpenCode then starts to report the cancellation finds no binding.
    await expect(o.modelCall()).rejects.toThrow("not one Tomo runs");
  });

  it("the model answered without the plugin being asked for the prompt: the turn fails and the session closes", async () => {
    const done = o.session.send({ text: "hi", onBlock: () => { throw new Error("must not ship"); } });
    const outcome = done.catch((err: unknown) => err);
    await tick();
    o.emit("session.execution.started");
    o.emit("session.step.started", { model: MODEL });
    await tick();
    expect(o.session.isAlive()).toBe(true);
    o.emit("session.text.ended", { text: "From a host with no gate." });
    const failed = await outcome;
    expect(failed).toBeInstanceOf(SdkResultError);
    expect((failed as SdkResultError).errors[0]).toContain("plugin is not active");
    expect(o.session.isAlive()).toBe(false);
    await tick();
    expect(o.interrupts()).toBe(1);
  });

  it("does not prompt when the plugin is not live in the workspace: the turn is refused and the session closes", async () => {
    const first = await turn(o);
    o.emit("session.execution.succeeded");
    await first.done;
    // OpenCode took the hooks out (a reload, an unload).
    o.harness.cleanup();
    let handedOff = false;
    const blocks: string[] = [];
    const failed = await o.session.send({ text: "again", onPromptHandedOff: () => { handedOff = true; }, onBlock: async (text) => { blocks.push(text); } }).catch((err: unknown) => err);
    // "Session is closed" and never handed over: the caller may run the message on a new session, which waits for the plugin.
    expect(failed).toBeInstanceOf(Error);
    expect(failed).not.toBeInstanceOf(SdkResultError);
    expect((failed as Error).message).toBe("Session is closed");
    expect(handedOff).toBe(false);
    expect(o.prompts().map((prompt) => prompt.text)).toEqual(["hi"]);
    expect(blocks).toEqual([]);
    expect(o.session.isAlive()).toBe(false);
    await expect(o.gate()).rejects.toThrow();
  });

  it("a permission question the plugin did not decide: the turn fails with an error result, nothing more is delivered, the execution is interrupted and the session closes", async () => {
    const blocks: string[] = [];
    const t = await turn(o, { text: "hi", onBlock: async (text) => { blocks.push(text); } });
    const outcome = t.done.catch((err: unknown) => err);
    o.emit("session.tool.input.started", { id: "call_1", name: "shell" });
    o.host.emit("permission.asked", { sessionID: o.id, id: "per_1", action: "shell", resources: ["rm -rf x"] });
    await tick();
    const failed = await outcome;
    expect(failed).toBeInstanceOf(SdkResultError);
    expect(failed).toMatchObject({ subtype: "error_during_execution" });
    expect((failed as SdkResultError).errors[0]).toContain("did not decide a tool call (shell)");
    // The pump said no to the question, so the call does not run.
    expect(o.host.calls.filter(([name]) => name === "permission.reply").map(([, input]) => input)).toEqual([{ sessionID: o.id, requestID: "per_1", decision: "reject" }]);
    expect(o.interrupts()).toBe(1);
    expect(o.session.isAlive()).toBe(false);
    // What the execution says afterwards reaches nobody.
    o.emit("session.text.ended", { text: "done anyway" });
    o.emit("session.execution.succeeded");
    await tick();
    expect(blocks).toEqual([]);
    await expect(o.gate()).rejects.toThrow();
  });

  it("a permission question while no turn is in flight closes the session too", async () => {
    o.host.emit("permission.asked", { sessionID: o.id, id: "per_2", action: "read", resources: ["x"] });
    await tick();
    expect(o.session.isAlive()).toBe(false);
    expect(o.interrupts()).toBe(0);
    await expect(o.session.send({ text: "hi" })).rejects.toThrow("Session is closed");
  });

  it("checks the plugin for every model call of a turn: a later call the plugin was not asked about delivers nothing", async () => {
    const blocks: string[] = [];
    const t = await turn(o, { text: "hi", onBlock: async (text) => { blocks.push(text); } });
    const outcome = t.done.catch((err: unknown) => err);
    o.emit("session.text.ended", { text: "first call" });
    o.emit("session.step.ended", step(1, 1));
    // The second model call, with no context hook before it: the plugin went away in between.
    o.emit("session.step.started", { model: MODEL });
    o.emit("session.text.ended", { text: "second call, without Tomo's prompt" });
    await tick();
    const failed = await outcome;
    expect(failed).toBeInstanceOf(SdkResultError);
    expect((failed as SdkResultError).errors[0]).toContain("plugin is not active");
    expect(blocks).toEqual(["first call"]);
    expect(o.session.isAlive()).toBe(false);
  });

  it("a turn whose every model call the plugin was asked about goes through", async () => {
    const blocks: string[] = [];
    const t = await turn(o, { text: "hi", onBlock: async (text) => { blocks.push(text); } });
    o.emit("session.text.ended", { text: "one" });
    await o.modelCall();
    o.emit("session.step.started", { model: MODEL });
    o.emit("session.text.ended", { text: "two" });
    o.emit("session.execution.succeeded");
    await t.done;
    expect(blocks).toEqual(["one", "two"]);
  });

  it("checks the plugin again on every turn", async () => {
    const first = await turn(o);
    o.emit("session.execution.succeeded");
    await first.done;
    const second = o.session.send({ text: "again" });
    const outcome = second.catch((err: unknown) => err);
    await tick();
    o.emit("session.step.ended", step(1, 1));
    expect(await outcome).toBeInstanceOf(SdkResultError);
  });

  it("the event stream lost during a turn fails that turn and closes the session; lost while idle changes nothing", async () => {
    o.host.endStream();
    await tick();
    expect(o.session.isAlive()).toBe(true);

    const other = await opened();
    const done = other.session.send({ text: "hi" });
    const outcome = done.catch((err: unknown) => err);
    await tick();
    other.host.failStream(new Error("stream reset"));
    const failed = await outcome;
    expect(failed).toBeInstanceOf(SdkResultError);
    expect(failed).toMatchObject({ subtype: "error_during_execution", errors: ["stream reset"] });
    expect((failed as Error).message).toContain("event stream was lost");
    expect(other.session.isAlive()).toBe(false);
    await other.runtime.shutdown();
  });

  it("a turn sent while the stream is down waits for it, however many tries to subscribe again fail: its prompt goes out once attached", async () => {
    // From the review: every failed try says `lost` again, and that failed a turn nothing of which had been sent.
    o.host.endStream();
    await tick();
    o.host.subscribeError = new Error("still down");
    const done = o.session.send({ text: "hi" });
    const outcome = done.then(() => "ended", (err: unknown) => String(err));
    await vi.waitFor(() => expect(o.host.subscribeError).toBeUndefined(), { timeout: 5_000 });
    await tick();
    expect(o.session.isAlive()).toBe(true);
    expect(o.host.calls.filter(([name]) => name === "sessions.prompt")).toHaveLength(0);
    await vi.waitFor(() => expect(o.host.calls.filter(([name]) => name === "sessions.prompt")).toHaveLength(1), { timeout: 5_000 });
    expect(o.session.isAlive()).toBe(true);
    // Sent now: a loss from here on does fail it.
    o.host.failStream(new Error("stream reset"));
    expect(await outcome).toContain("event stream was lost");
  }, 15_000);

  it("ends with the pump: a session whose events stopped is not alive", async () => {
    const t = await turn(o);
    await o.runtime.shutdown();
    await expect(t.done).rejects.toThrow("Session is closed");
    expect(o.session.isAlive()).toBe(false);
  });
});

describe("a turn takes only its own execution (session.ts, A TURN TAKES ONLY ITS OWN EXECUTION)", () => {
  let o: Opened;
  beforeEach(async () => { o = await opened(); o.host.promptIds = true; });
  afterEach(() => { o.session.close(); });

  /** A turn sent, its prompt admitted (`msg_prompt<n>`), and nothing of any execution seen yet. */
  async function sent(text: string): Promise<{ done: Promise<string>; settled: () => string }> {
    let state = "pending";
    const done = o.session.send({ text });
    done.then(() => { state = "resolved"; }, () => { state = "rejected"; });
    await tick();
    return { done, settled: () => state };
  }
  /** The turn's own execution: it delivers `inboxID` first, says `text` and succeeds. */
  async function ownExecution(inboxID: string | undefined, text: string): Promise<void> {
    o.emit("session.execution.started");
    if (inboxID) o.emit("session.inbox.delivered", { inboxID });
    await o.modelCall();
    o.emit("session.step.started", { model: { ...MODEL, variant: "default" } });
    o.emit("session.text.ended", { text });
    o.emit("session.step.ended", step(1, 1));
    o.emit("session.execution.succeeded");
    await tick();
  }

  it("a turn that claims the session while an execution nobody prompted is still ending does not take that end", async () => {
    // A compaction asked for while idle: enqueued, started (interrupted: no turn), and not ended yet.
    o.emit("session.inbox.enqueued", { inboxID: "msg_compaction", item: { type: "compaction" } });
    o.emit("session.execution.started");
    await tick();
    const t = await sent("hello");
    o.emit("session.inbox.delivered", { inboxID: "msg_compaction" });
    o.emit("session.execution.failed", { error: { message: "OpenCode's own compaction is refused" } });
    await tick();
    expect(t.settled()).toBe("pending");
    await ownExecution("msg_prompt1", "Mine.");
    await expect(t.done).resolves.toBe("Mine.");
  });

  it("an execution that starts in the turn and delivers an item that is not the turn's: its events and end go to no turn", async () => {
    const shipped: string[] = [];
    let state = "pending";
    const done = o.session.send({ text: "hello", onBlock: (block) => { shipped.push(block); } });
    done.then(() => { state = "resolved"; }, () => { state = "rejected"; });
    await tick();
    // Enqueued with the turn in flight, but not a user prompt: not the turn's.
    o.emit("session.inbox.enqueued", { inboxID: "msg_compaction", item: { type: "compaction" } });
    o.emit("session.execution.started");
    o.emit("session.inbox.delivered", { inboxID: "msg_compaction" });
    o.emit("session.text.ended", { text: "Not mine." });
    o.emit("session.execution.failed", { error: { message: "refused" } });
    await tick();
    expect(state).toBe("pending");
    // Once the turn's prompts are all back with their ids, an item that is none of them is not the turn's either.
    o.emit("session.execution.started");
    o.emit("session.inbox.delivered", { inboxID: "msg_somebody" });
    o.emit("session.execution.interrupted", { reason: "user" });
    await tick();
    expect(state).toBe("pending");
    o.emit("session.inbox.enqueued", { inboxID: "msg_prompt1", item: { type: "user" } });
    await ownExecution("msg_prompt1", "Mine.");
    await expect(done).resolves.toBe("Mine.");
    expect(shipped).toEqual(["Mine."]);
    expect(o.rows).toHaveLength(1);
  });

  it("waits for the id of a prompt still out to tell, and no longer than the bound: then the execution is the turn's, as before", async () => {
    let admit!: () => void;
    o.host.promptGate = new Promise<void>((resolve) => { admit = resolve; });
    const t = await sent("hello");
    // Admitted later: the item turns out to be the turn's.
    o.emit("session.execution.started");
    o.emit("session.inbox.delivered", { inboxID: "msg_prompt1" });
    await tick();
    admit();
    await tick();
    await o.modelCall();
    o.emit("session.step.started", { model: { ...MODEL, variant: "default" } });
    o.emit("session.text.ended", { text: "Mine." });
    o.emit("session.step.ended", step(1, 1));
    o.emit("session.execution.succeeded");
    await expect(t.done).resolves.toBe("Mine.");

    // A prompt call that never returns: told after the bound, as the turn's.
    o.host.promptGate = new Promise<void>(() => {});
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const second = o.session.send({ text: "again" });
    await vi.advanceTimersByTimeAsync(0);
    o.emit("session.execution.started");
    o.emit("session.inbox.delivered", { inboxID: "msg_unknown" });
    await vi.advanceTimersByTimeAsync(4_000);
    // Not decided before the bound: what comes meanwhile waits behind it.
    o.emit("session.step.started", { model: { ...MODEL, variant: "default" } });
    await vi.advanceTimersByTimeAsync(1_500);
    vi.useRealTimers();
    await o.modelCall();
    o.emit("session.text.ended", { text: "Again." });
    o.emit("session.step.ended", step(1, 1));
    o.emit("session.execution.succeeded");
    await tick();
    await expect(second).resolves.toBe("Again.");
  });

  it("the turn's own item delivered into an execution that was not its own makes it the turn's", async () => {
    o.emit("session.inbox.enqueued", { inboxID: "msg_other", item: { type: "user" } });
    o.emit("session.execution.started");
    await tick();
    const t = await sent("hello");
    o.emit("session.inbox.delivered", { inboxID: "msg_prompt1" });
    await o.modelCall();
    o.emit("session.step.started", { model: { ...MODEL, variant: "default" } });
    o.emit("session.text.ended", { text: "Mine." });
    o.emit("session.step.ended", step(1, 1));
    o.emit("session.execution.succeeded");
    await expect(t.done).resolves.toBe("Mine.");
  });

  it("an execution not the turn's whose end is never seen ends at the next start: the turn's own execution is not lost", async () => {
    o.emit("session.inbox.enqueued", { inboxID: "msg_other", item: { type: "user" } });
    o.emit("session.execution.started");
    await tick();
    const t = await sent("hello");
    // No end of it is ever seen; the host starts the next one, which delivers nothing the turn could tell by.
    await ownExecution(undefined, "Mine.");
    await expect(t.done).resolves.toBe("Mine.");
  });

  it("an item enqueued while no turn was in flight is told at once as not the turn's, with the turn's prompt still out", async () => {
    o.emit("session.inbox.enqueued", { inboxID: "msg_other", item: { type: "user" } });
    await tick();
    let admit!: () => void;
    o.host.promptGate = new Promise<void>((resolve) => { admit = resolve; });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let state = "pending";
    const done = o.session.send({ text: "hello" });
    done.then(() => { state = "resolved"; }, () => { state = "rejected"; });
    await vi.advanceTimersByTimeAsync(0);
    o.emit("session.execution.started");
    o.emit("session.inbox.delivered", { inboxID: "msg_other" });
    o.emit("session.execution.failed", { error: { message: "not the turn's" } });
    // Past the bound with the prompt call still out: nothing to wait for, it was known.
    await vi.advanceTimersByTimeAsync(6_000);
    vi.useRealTimers();
    expect(state).toBe("pending");
    admit();
    await tick();
    await ownExecution("msg_prompt1", "Mine.");
    await expect(done).resolves.toBe("Mine.");
  });

  it("the turn's own item delivered into an execution that was not its own before its prompt call returned: the id is waited for, and the execution is the turn's", async () => {
    o.emit("session.inbox.enqueued", { inboxID: "msg_other", item: { type: "user" } });
    o.emit("session.execution.started");
    await tick();
    let admit!: () => void;
    o.host.promptGate = new Promise<void>((resolve) => { admit = resolve; });
    const t = await sent("hello");
    o.emit("session.inbox.delivered", { inboxID: "msg_prompt1" });
    await tick();
    admit();
    await tick();
    await o.modelCall();
    o.emit("session.step.started", { model: { ...MODEL, variant: "default" } });
    o.emit("session.text.ended", { text: "Mine." });
    o.emit("session.step.ended", step(1, 1));
    o.emit("session.execution.succeeded");
    await expect(t.done).resolves.toBe("Mine.");
  });

  it("Stop while an execution that is not the turn's runs: sent again once the turn's own execution runs, and the turn ends as stopped", async () => {
    o.emit("session.inbox.enqueued", { inboxID: "msg_compaction", item: { type: "compaction" } });
    o.emit("session.execution.started");
    await tick();
    const before = o.interrupts();
    const t = await sent("hello");
    expect(await o.session.stop()).toBe(true);
    expect(o.interrupts()).toBe(before + 1);
    // That interrupt hit the foreign execution: its end is no turn's.
    o.emit("session.inbox.delivered", { inboxID: "msg_compaction" });
    o.emit("session.execution.interrupted", { reason: "user" });
    await tick();
    expect(t.settled()).toBe("pending");
    // The turn's own execution starts: the Stop is sent again.
    o.emit("session.execution.started");
    o.emit("session.inbox.delivered", { inboxID: "msg_prompt1" });
    await tick();
    expect(o.interrupts()).toBe(before + 2);
    o.emit("session.execution.interrupted", { reason: "user" });
    await expect(t.done).resolves.toBe("NO_REPLY");
  });

  it("Stop whose interrupt call is still out when the turn's own execution is told: that execution is interrupted too", async () => {
    o.emit("session.inbox.enqueued", { inboxID: "msg_compaction", item: { type: "compaction" } });
    o.emit("session.execution.started");
    await tick();
    const before = o.interrupts();
    const t = await sent("hello");
    let release!: () => void;
    o.host.interruptGate = new Promise<void>((resolve) => { release = resolve; });
    const stopping = o.session.stop();
    await tick();
    expect(o.interrupts()).toBe(before + 1);
    o.emit("session.inbox.delivered", { inboxID: "msg_compaction" });
    o.emit("session.execution.interrupted", { reason: "user" });
    // The turn's own execution is told while the Stop's call has not returned.
    o.emit("session.execution.started");
    o.emit("session.inbox.delivered", { inboxID: "msg_prompt1" });
    await tick();
    expect(o.interrupts()).toBe(before + 2);
    release();
    o.host.interruptGate = undefined;
    await expect(stopping).resolves.toBe(true);
    o.emit("session.execution.interrupted", { reason: "user" });
    await expect(t.done).resolves.toBe("NO_REPLY");
  });

  it("Stop while the item an execution delivers is being told, and it is not the turn's: the turn's own execution is interrupted once it runs", async () => {
    o.emit("session.inbox.enqueued", { inboxID: "msg_x", item: { type: "user" } });
    await tick();
    let admit!: () => void;
    o.host.promptGate = new Promise<void>((resolve) => { admit = resolve; });
    const t = await sent("hello");
    o.emit("session.execution.started");
    o.emit("session.inbox.delivered", { inboxID: "msg_unknown" });
    await tick();
    // Told only once the prompt's id is back: the Stop comes meanwhile.
    expect(await o.session.stop()).toBe(true);
    admit();
    await tick();
    // That execution was not the turn's: its end is no turn's.
    o.emit("session.execution.interrupted", { reason: "user" });
    await tick();
    expect(t.settled()).toBe("pending");
    const sentSoFar = o.interrupts();
    o.emit("session.execution.started");
    o.emit("session.inbox.delivered", { inboxID: "msg_prompt1" });
    await tick();
    expect(o.interrupts()).toBe(sentSoFar + 1);
    o.emit("session.execution.interrupted", { reason: "user" });
    await expect(t.done).resolves.toBe("NO_REPLY");
  });

  it("a turn that fails after an execution not its own ended, with its prompt admitted and its execution still to come: the close still interrupts", async () => {
    o.emit("session.inbox.enqueued", { inboxID: "msg_compaction", item: { type: "compaction" } });
    o.emit("session.execution.started");
    await tick();
    const t = await sent("hello");
    o.emit("session.inbox.delivered", { inboxID: "msg_compaction" });
    o.emit("session.execution.failed", { error: { message: "refused" } });
    await tick();
    expect(t.settled()).toBe("pending");
    const before = o.interrupts();
    // Failed by Tomo (as a lost stream or the timeout would): the queued prompt must not run after the close.
    o.session.interrupt(new Error("given up"));
    await expect(t.done).rejects.toThrow("given up");
    await tick();
    expect(o.interrupts()).toBeGreaterThan(before);
  });

  it("the wait for a prompt's id stays well inside a short inactivity timeout", async () => {
    const short = await opened({ open: { timeoutMs: 400 } });
    short.host.promptIds = true;
    short.emit("session.inbox.enqueued", { inboxID: "msg_x", item: { type: "user" } });
    await tick();
    short.host.promptGate = new Promise<void>(() => {});
    let state = "pending";
    const done = short.session.send({ text: "hello" });
    done.then(() => { state = "resolved"; }, () => { state = "rejected"; });
    await tick();
    short.emit("session.execution.started");
    short.emit("session.inbox.delivered", { inboxID: "msg_unknown" });
    // Told (as the turn's: its prompt is still out) after at most a quarter of the timeout, and the turn goes on.
    await new Promise((resolve) => setTimeout(resolve, 200));
    await short.modelCall();
    short.emit("session.step.started", { model: { ...MODEL, variant: "default" } });
    short.emit("session.text.ended", { text: "In time." });
    short.emit("session.step.ended", step(1, 1));
    short.emit("session.execution.succeeded");
    await expect(done).resolves.toBe("In time.");
    expect(state).toBe("resolved");
    short.session.close();
  });

  it("a prompt call that rejects while the item an execution delivers is being told fails the turn at once, as a prompt the host did not take", async () => {
    o.emit("session.inbox.enqueued", { inboxID: "msg_x", item: { type: "user" } });
    await tick();
    let admit!: () => void;
    o.host.promptGate = new Promise<void>((resolve) => { admit = resolve; });
    const t = await sent("hello");
    o.emit("session.execution.started");
    o.emit("session.inbox.delivered", { inboxID: "msg_unknown" });
    await tick();
    o.host.promptError = new Error("the host refused it");
    admit();
    await tick();
    expect(t.settled()).toBe("rejected");
    await expect(t.done).rejects.toMatchObject({ errors: expect.arrayContaining(["the OpenCode host did not take the prompt", "the host refused it"]) });
    expect(o.session.isAlive()).toBe(false);
  });

  it("with no inbox events at all, an execution nobody prompted that a turn claims runs it, as before", async () => {
    o.emit("session.execution.started");
    await tick();
    const t = await sent("hello");
    await o.modelCall();
    o.emit("session.step.started", { model: { ...MODEL, variant: "default" } });
    o.emit("session.text.ended", { text: "Mine." });
    o.emit("session.step.ended", step(1, 1));
    o.emit("session.execution.succeeded");
    await expect(t.done).resolves.toBe("Mine.");
  });

  it("with no inbox events at all, a turn takes the execution as before", async () => {
    const t = await sent("hello");
    await ownExecution(undefined, "Mine.");
    await expect(t.done).resolves.toBe("Mine.");
  });

  // A turn is handed over only once the host has ITS prompt: an execution that starts before the prompt is sent,
  // and turns out to be another's, hands over nothing, so a turn refused before anything was sent may run again.
  it("an execution that is not the turn's, started before the turn's prompt was sent, does not hand the turn over", async () => {
    const items: unknown[] = [];
    let wake: (() => void) | undefined;
    let closed = false;
    const events = {
      close() { closed = true; wake?.(); },
      async *[Symbol.asyncIterator]() {
        for (;;) {
          if (items.length > 0) { yield items.shift() as never; continue; }
          if (closed) return;
          await new Promise<void>((resolve) => { wake = resolve; });
          wake = undefined;
        }
      },
    };
    const push = (type: string, data: Record<string, unknown> = {}) => { items.push({ kind: "event", event: { type, data: { sessionID: "ses_x", ...data } } }); wake?.(); };
    let attach!: () => void;
    const attached = new Promise<void>((resolve) => { attach = resolve; });
    let live = true;
    const host = new FakeOpencodeHost();
    const session = new SessionClass({
      key: "dm:owner", sessionID: "ses_x", model: "openai/gpt-test", host, events, whenAttached: () => attached,
      prepareBlock: prepareBlock(false), timeoutMs: 60_000, showThinking: false, live: () => live,
      plugin: { arm() {}, consulted: () => 0 }, unbind() {},
    });
    try {
      // Taken by the host while no turn was in flight: not a prompt of Tomo's.
      push("session.inbox.enqueued", { inboxID: "msg_other", item: { type: "user" } });
      await tick();
      let handedOff = false;
      const done = session.send({ text: "hello", onPromptHandedOff: () => { handedOff = true; } }).catch((err: unknown) => err);
      await tick();
      // Dispatch still waits for the stream; meanwhile the other item's execution starts and delivers it.
      push("session.execution.started");
      push("session.inbox.delivered", { inboxID: "msg_other" });
      await tick();
      expect(handedOff).toBe(false);
      // Then the plugin is found gone: nothing was sent, so the turn is not handed over and may run again.
      live = false;
      attach();
      const failed = await done;
      expect(failed).toBeInstanceOf(Error);
      expect(failed).not.toBeInstanceOf(SdkResultError);
      expect((failed as Error).message).toBe("Session is closed");
      expect(handedOff).toBe(false);
      expect(host.calls.filter(([name]) => name === "sessions.prompt")).toEqual([]);
    } finally {
      session.close();
    }
  });
});

describe("what a turn reports", () => {
  let o: Opened;
  beforeEach(async () => { o = await opened(); });
  afterEach(() => { o.session.close(); });

  it("reports a shell result as Bash with the running turn, and any other tool under its own name with none", async () => {
    const replyContext: ReplyContext = { turnId: "t1", channel: "telegram" };
    const t = await turn(o, { text: "restart", replyContext });
    o.emit("session.tool.input.started", { id: "call_1", name: "shell" });
    o.emit("session.tool.success", { id: "call_1", content: [{ type: "text", text: "restarting" }], metadata: { exit: 0 } });
    o.emit("session.tool.input.started", { id: "call_2", name: "tomo-internal_note_add" });
    o.emit("session.tool.failed", { id: "call_2", error: { type: "unknown", message: "Invalid arguments" } });
    o.emit("session.tool.success", { id: "call_unknown", content: [] });
    o.emit("session.execution.succeeded");
    await t.done;
    expect(o.toolResults).toEqual([
      { name: "Bash", content: [{ type: "text", text: "restarting" }], isError: false, turn: replyContext },
      { name: "tomo-internal_note_add", content: "Invalid arguments", isError: true },
    ]);
  });

  it("hands over the command behind a shell result", async () => {
    const calls: unknown[] = [];
    const own = await opened({ open: { onToolResult: (name, _content, _isError, _turn, call) => { calls.push([name, call]); } } });
    const t = await turn(own, { text: "go" });
    own.emit("session.tool.input.started", { id: "call_1", name: "shell" });
    own.emit("session.tool.called", { id: "call_1", input: { command: "gh pr create" } });
    own.emit("session.tool.success", { id: "call_1", content: [] });
    own.emit("session.tool.input.started", { id: "call_2", name: "read" });
    own.emit("session.tool.called", { id: "call_2", input: { command: "not a shell" } });
    own.emit("session.tool.success", { id: "call_2", content: [] });
    own.emit("session.execution.succeeded");
    await t.done;
    expect(calls).toEqual([["Bash", { command: "gh pr create", startedAt: expect.any(Number) }], ["read", undefined]]);
    own.session.close();
  });

  it("sums tokens and cost over the steps and reads the context from the host", async () => {
    expect(o.session.lastResult).toBeNull();
    o.host.contextWindow = { measured: 4_321, limit: 128_000 };
    const t = await turn(o);
    o.emit("session.step.ended", step(100, 20, 5, 1_000, 50, 0.01));
    o.emit("session.step.ended", step(200, 30, 0, 2_000, 0, 0.02));
    o.emit("session.execution.succeeded");
    await t.done;
    expect(o.session.lastResult).toEqual({
      costUsd: 0.03, inputTokens: 300, outputTokens: 55, cacheReadTokens: 3_000, cacheCreationTokens: 50,
      contextUsed: 4_321, contextMax: 128_000,
    });
    expect(o.host.calls.filter(([name]) => name === "experimental.session.contextUsage")).toHaveLength(1);
  });

  it("marks the context figure an estimate when the host gives none, with the last real limit", async () => {
    o.host.contextWindow = undefined;
    const first = await turn(o);
    o.emit("session.step.ended", step(100, 20, 0, 400, 0));
    o.emit("session.execution.succeeded");
    await first.done;
    expect(o.session.lastResult).toMatchObject({ contextEstimated: true, contextUsed: 500, contextMax: 0 });

    o.host.contextWindow = { measured: 900, limit: 64_000 };
    const second = await turn(o);
    o.emit("session.execution.succeeded");
    await second.done;
    expect(o.session.lastResult).toMatchObject({ contextUsed: 900, contextMax: 64_000 });
    expect(o.session.lastResult!.contextEstimated).toBeUndefined();

    o.host.contextWindow = undefined;
    const third = await turn(o);
    o.emit("session.step.ended", step(10, 1));
    o.emit("session.execution.succeeded");
    await third.done;
    expect(o.session.lastResult).toMatchObject({ contextEstimated: true, contextUsed: 10, contextMax: 64_000 });
  });

  it("takes a measured 0 for no reading (a provider that reports no usage), and keeps the window it gave", async () => {
    o.host.contextWindow = { measured: 0, limit: 32_000 };
    const t = await turn(o);
    o.emit("session.step.ended", step(70, 5));
    o.emit("session.execution.succeeded");
    await t.done;
    expect(o.session.lastResult).toMatchObject({ contextEstimated: true, contextUsed: 70, contextMax: 32_000 });
  });

  it("notes a compaction until the next result", async () => {
    const t = await turn(o);
    o.emit("session.compaction.started");
    await tick();
    expect(o.session.compactedSinceLastResult).toBe(true);
    o.emit("session.execution.succeeded");
    await t.done;
    expect(o.session.compactedSinceLastResult).toBe(false);
  });

  it("writes one usage row per execution, attributed to the turn and marked as this runtime's", async () => {
    const replyContext: ReplyContext = { turnId: "t1", channel: "web", requestId: "req_1", usage: { source: "cron", jobId: "j1", jobName: "digest", trigger: "09:00" } };
    const t = await turn(o, { text: "hi", replyContext });
    o.emit("session.tool.input.started", { id: "call_1", name: "read" });
    o.emit("session.step.ended", step(100, 20, 5, 1_000, 50));
    o.emit("session.tool.success", { id: "call_1", content: [] });
    o.emit("session.step.ended", step(10, 1));
    o.emit("session.execution.succeeded");
    await t.done;
    expect(o.rows).toHaveLength(1);
    const { ts, durationMs, ...row } = o.rows[0]!;
    expect(ts).toBeGreaterThan(0);
    expect(durationMs).toBeGreaterThanOrEqual(0);
    expect(row).toEqual({
      v: 1, sessionKey: "dm:owner", sdkSessionId: o.id, runtime: "opencode",
      source: "cron", jobId: "j1", jobName: "digest", requestId: "req_1", trigger: "09:00",
      costUsd: 0, tokens: { input: 110, output: 26, cacheRead: 1_000, cacheCreated: 50 },
      numTurns: 2, tools: 1,
      models: { "openai/gpt-test": { input: 110, output: 26, cacheRead: 1_000, cacheCreated: 50, webSearch: 0, costUsd: 0 } },
    });

    const failing = await turn(o);
    o.emit("session.step.failed", step(7, 0));
    o.emit("session.execution.failed", { error: { message: "boom" } });
    await failing.done.catch(() => {});
    expect(o.rows).toHaveLength(2);
    expect(o.rows[1]).toMatchObject({ source: "background", subtype: "error_during_execution", numTurns: 1, tokens: { input: 7 } });
    expect(o.rows[1]!.snapshot).toBeUndefined();
  });

  it("still writes the row of a turn Tomo gave up on after steps ran", async () => {
    const t = await turn(o);
    o.emit("session.step.ended", step(40, 4));
    await tick();
    o.session.close();
    await t.done.catch(() => {});
    expect(o.rows).toMatchObject([{ numTurns: 1, subtype: "error_during_execution", tokens: { input: 40, output: 4 } }]);
  });
});

describe("credential redaction of tool results (the plugin's after hook)", () => {
  const SECRET = "sk-test-0123456789abcdef";
  const completed = (o: Opened, result: unknown = { content: [{ type: "text", text: `token=${SECRET}` }], metadata: { exit: 0, note: SECRET } }) =>
    o.harness.fire("tool execute.after", { tool: "shell", sessionID: o.id, status: "completed", result } as Record<string, unknown>);

  it("replaces a known value in the result, whatever field holds it", async () => {
    registerSecretValue(SECRET, "api");
    markRedactionReady();
    const o = await opened({ request: { redactOutput: true } });
    expect((await completed(o)).result).toEqual({ content: [{ type: "text", text: "token=[REDACTED secret://api]" }], metadata: { exit: 0, note: "[REDACTED secret://api]" } });
    const clean = { content: [{ type: "text", text: "nothing here" }] };
    expect((await completed(o, clean)).result).toBe(clean);
    o.session.close();
  });

  it("replaces a known value in a failed call's message", async () => {
    registerSecretValue(SECRET, "api");
    markRedactionReady();
    const o = await opened({ request: { redactOutput: true } });
    const event = await o.harness.fire("tool execute.after", { tool: "shell", sessionID: o.id, status: "error", error: { type: "unknown", message: `bad key ${SECRET}` } } as Record<string, unknown>);
    expect(event.error).toEqual({ message: "bad key [REDACTED secret://api]" });
    // What was thrown repeats the message: it is not passed on beside a redacted one.
    const thrown = await o.harness.fire("tool execute.after", { tool: "shell", sessionID: o.id, status: "error", error: { message: "failed", error: new Error(`inner ${SECRET}`) } } as Record<string, unknown>);
    expect(thrown.error).toEqual({ message: "failed" });
    const clean = { message: "plain failure", error: new Error("plain failure") };
    expect((await o.harness.fire("tool execute.after", { tool: "shell", sessionID: o.id, status: "error", error: clean } as Record<string, unknown>)).error).toBe(clean);
    o.session.close();
  });

  it("withholds the whole output while the redactor does not know the stored values", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    registerSecretValue(SECRET, "api");
    const o = await opened({ request: { redactOutput: true } });
    const pending = completed(o);
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await pending).result).toEqual({ content: [{ type: "text", text: OUTPUT_WITHHELD }] });
    o.session.close();
  });

  it("withholds the output when the redactor throws, and never throws itself", async () => {
    const bindings = new BindingRegistry([]);
    const harness = await runPluginSetup(tomoPlugin(bindings, { redact: async () => { throw new Error("redactor broke"); } }));
    bindings.bind("ses_x", { redactOutput: () => true, backgroundShell: () => {} } as unknown as SessionBinding);
    const done = await harness.fire("tool execute.after", { tool: "read", sessionID: "ses_x", status: "completed", result: { content: [{ type: "text", text: SECRET }] } } as Record<string, unknown>);
    expect(done.result).toEqual({ content: [{ type: "text", text: OUTPUT_WITHHELD }] });
    const failed = await harness.fire("tool execute.after", { tool: "read", sessionID: "ses_x", status: "error", error: { type: "unknown", message: SECRET } } as Record<string, unknown>);
    expect(failed.error).toEqual({ message: OUTPUT_WITHHELD });
  });

  it("leaves results alone when the session does not redact, and withholds a result of a session nobody bound", async () => {
    registerSecretValue(SECRET, "api");
    markRedactionReady();
    const o = await opened();
    const result = { content: [{ type: "text", text: SECRET }] };
    expect((await completed(o, result)).result).toBe(result);
    const stray = await o.harness.fire("tool execute.after", { tool: "read", sessionID: "ses_stranger", status: "completed", result } as Record<string, unknown>);
    expect(stray.result).toEqual({ content: [{ type: "text", text: OUTPUT_WITHHELD }] });
    // Its error too: nothing says it holds no credential.
    const strayError = await o.harness.fire("tool execute.after", { tool: "read", sessionID: "ses_stranger", status: "error", error: { type: "unknown", message: `failed with ${SECRET}`, error: new Error(SECRET) } } as Record<string, unknown>);
    expect(strayError.error).toEqual({ message: OUTPUT_WITHHELD });
    o.session.close();
    // A tool that started while the session was bound and failed after it closed: checked by nobody, so withheld.
    const late = await o.harness.fire("tool execute.after", { tool: "shell", sessionID: o.id, status: "error", error: { type: "unknown", message: `late failure with ${SECRET}` } } as Record<string, unknown>);
    expect(JSON.stringify(late.error)).not.toContain(SECRET);
    expect(late.error).toEqual({ message: OUTPUT_WITHHELD });
  });
});

describe("a request the provider refused as too long (context.ts)", () => {
  const OVERFLOW = {
    type: "provider.invalid-request",
    message: "This model's maximum context length is 1000 tokens. However, your messages resulted in 1500 tokens.",
    response: { status: 400, body: '{"error":{"code":"context_length_exceeded"}}' },
  };
  const compacted = (over: Partial<ForceCompactOutcome> = {}): ForceCompactOutcome => ({
    beforeTokens: 1500, afterTokens: 400, window: 1000, pruned: { results: 1, chars: 3000 }, summarized: [{ from: "a", to: "b", events: 3, blockTag: "daily 2026-12-01" }], archived: [], reachedSafe: true, ...over,
  });

  /** A session whose context is a stub: `recover` stands in for `forceCompact`. */
  async function withContext(recover: (window: number | undefined, signal: AbortSignal, onRound: () => void) => Promise<ForceCompactOutcome | null>, open: Partial<OpencodeOpenRequest> = {}, req: Partial<OpencodePrepareRequest> = {}): Promise<Opened & { windows: Array<number | undefined>; opens: Array<{ key: string; archive?: boolean }>; promptIds: Array<string | undefined> }> {
    const windows: Array<number | undefined> = [];
    const opens: Array<{ key: string; archive?: boolean }> = [];
    const promptIds: Array<string | undefined> = [];
    const contexts = {
      open: (deps: { key: string; archive?: boolean }) => {
        opens.push({ key: deps.key, ...(deps.archive !== undefined ? { archive: deps.archive } : {}) });
        return {
          view: (messages: unknown[]) => messages,
          turnStarted: (id: string | undefined) => { promptIds.push(id); },
          forceCompact: (window: number | undefined, signal: AbortSignal, onRound: () => void) => { windows.push(window); return recover(window, signal, onRound); },
        };
      },
      close: () => {},
    } as unknown as OpencodeContexts;
    const o = await opened({ world: world({ contexts }), open, request: req });
    return Object.assign(o, { windows, opens, promptIds });
  }

  it("compacts, and goes on with the turn with a note in place of the message, which is not sent again", async () => {
    const o = await withContext(async () => compacted());
    const t = await turn(o, { text: "the question" });
    o.emit("session.step.failed", step(0, 0));
    o.emit("session.execution.failed", { error: OVERFLOW });
    await tick(12);
    expect(o.windows).toEqual([1000]);
    const prompts = o.prompts();
    expect(prompts.map((p) => p.text.includes("the question"))).toEqual([true, false]);
    expect(prompts[1]!.text).toContain("force-compacted");
    expect(prompts[1]!.text).toContain("daily 2026-12-01");
    expect(t.settled()).toBe("pending");
    o.emit("session.execution.started");
    o.emit("session.text.ended", { text: "Answered." });
    o.emit("session.execution.succeeded");
    await expect(t.done).resolves.toBe("Answered.");
  });

  it("tells a task's model to keep short, not to roll up or prune (it has no lcm tools), and opens its context with no archiving", async () => {
    const still = compacted({ reachedSafe: false });
    const owner = await withContext(async () => still);
    const ot = await turn(owner);
    owner.emit("session.execution.failed", { error: OVERFLOW });
    await tick(12);
    expect(owner.prompts()[1]!.text).toContain("roll up or prune");
    expect(owner.opens).toEqual([{ key: "dm:owner", archive: true }]);
    owner.emit("session.execution.succeeded");
    await ot.done;

    const task = await withContext(async () => still, {}, { key: "task:s1" });
    const tt = await turn(task);
    task.emit("session.execution.failed", { error: OVERFLOW });
    await tick(12);
    expect(task.prompts()[1]!.text).toContain("Context is still high: keep this turn short.");
    expect(task.prompts()[1]!.text).not.toContain("roll up or prune");
    expect(task.opens).toEqual([{ key: "task:s1", archive: false }]);
    task.emit("session.execution.succeeded");
    await tt.done;
  });

  it("hands the context the id OpenCode stored the turn's prompt under", async () => {
    const o = await withContext(async () => compacted());
    const prompt = o.host.sessions.prompt;
    o.host.sessions.prompt = async (input) => { await prompt(input); return { id: "msg_prompt_1" }; };
    const t = await turn(o);
    await tick(12);
    expect(o.promptIds).toEqual([undefined, "msg_prompt_1"]);
    o.emit("session.execution.succeeded");
    await t.done;

    // The next turn's prompt not answered yet (an overflow can come first): the last turn's id is no longer the boundary.
    let admit!: () => void;
    o.host.promptGate = new Promise((resolve) => { admit = resolve; });
    const next = await turn(o);
    expect(o.promptIds.at(-1)).toBeUndefined();
    admit();
    await tick(12);
    expect(o.promptIds.at(-1)).toBe("msg_prompt_1");
    o.emit("session.execution.succeeded");
    await next.done;
  });

  it("does so once a turn: a second refusal fails it", async () => {
    const o = await withContext(async () => compacted());
    const t = await turn(o);
    o.emit("session.execution.failed", { error: OVERFLOW });
    await tick(12);
    o.emit("session.execution.started");
    o.emit("session.execution.failed", { error: OVERFLOW });
    await expect(t.done).rejects.toBeInstanceOf(SdkResultError);
    expect(o.windows).toHaveLength(1);
  });

  it("does not for any other failure", async () => {
    const o = await withContext(async () => compacted());
    const t = await turn(o);
    o.emit("session.execution.failed", { error: { type: "provider", message: "rate limited" } });
    await expect(t.done).rejects.toMatchObject({ errors: ["provider: rate limited"] });
    expect(o.windows).toEqual([]);
  });

  it("fails the turn as before when the compaction changed nothing, could not run, or threw", async () => {
    const nothing = compacted({ pruned: null, summarized: [], archived: [] });
    for (const recover of [async () => nothing, async () => null, async () => { throw new Error("broken"); }]) {
      const o = await withContext(recover);
      const t = await turn(o);
      o.emit("session.execution.failed", { error: OVERFLOW });
      await expect(t.done).rejects.toBeInstanceOf(SdkResultError);
      expect(o.prompts()).toHaveLength(1);
    }
  });

  it("a Stop while it compacts aborts the compaction and ends the turn as stopped, with nothing more sent", async () => {
    let aborted = false;
    const o = await withContext((_window, signal) => new Promise((resolve) => {
      signal.addEventListener("abort", () => { aborted = true; resolve(compacted({ summarized: [], archived: [] })); });
    }));
    const replyContext = {} as ReplyContext;
    const t = await turn(o, { text: "hi", replyContext });
    o.emit("session.text.ended", { text: "Said before." });
    o.emit("session.execution.failed", { error: OVERFLOW });
    await tick();
    await expect(o.session.stop()).resolves.toBe(true);
    await expect(t.done).resolves.toBe("NO_REPLY");
    expect(aborted).toBe(true);
    expect(replyContext.stopped).toBe(true);
    expect(o.prompts()).toHaveLength(1);
    expect(o.interrupts()).toBe(0);
  });

  it("restarts the inactivity clock after each round it finishes", async () => {
    const pause = () => new Promise((resolve) => setTimeout(resolve, 100));
    const o = await withContext(async (_window, _signal, onRound) => {
      // Three rounds of 100 ms against a 150 ms clock: only the restarts keep the turn alive.
      for (let i = 0; i < 3; i++) { await pause(); onRound(); }
      return compacted();
    }, { timeoutMs: 150 });
    const t = await turn(o);
    o.emit("session.execution.failed", { error: OVERFLOW });
    await new Promise((resolve) => setTimeout(resolve, 360));
    expect(t.settled()).toBe("pending");
    expect(o.prompts()).toHaveLength(2);
    o.emit("session.execution.started");
    o.emit("session.text.ended", { text: "Done." });
    o.emit("session.execution.succeeded");
    await expect(t.done).resolves.toBe("Done.");
  });

  it("is bounded by the turn's inactivity timeout, which aborts it", async () => {
    let aborted = false;
    const o = await withContext((_window, signal) => new Promise((resolve) => {
      signal.addEventListener("abort", () => { aborted = true; resolve(null); });
    }), { timeoutMs: 150 });
    const t = await turn(o);
    o.emit("session.execution.failed", { error: OVERFLOW });
    const failed = await t.done.catch((err: unknown) => err);
    expect((failed as Error).message).toContain(QUERY_TIMEOUT_ERROR_PREFIX);
    expect(aborted).toBe(true);
    expect(o.prompts()).toHaveLength(1);
  });

  it("sends nothing more when the session closed while it compacted", async () => {
    let release!: () => void;
    const o = await withContext(() => new Promise((resolve) => { release = () => resolve(compacted()); }));
    const t = await turn(o);
    o.emit("session.execution.failed", { error: OVERFLOW });
    await tick();
    o.session.close();
    await expect(t.done).rejects.toBeDefined();
    release();
    await tick(12);
    expect(o.prompts()).toHaveLength(1);
  });

  it("fails the turn when OpenCode does not take the note", async () => {
    const o = await withContext(async () => compacted());
    const t = await turn(o);
    o.host.promptError = new Error("busy");
    o.emit("session.execution.failed", { error: OVERFLOW });
    await expect(t.done).rejects.toMatchObject({ name: "SdkResultError", errors: ["the OpenCode host did not take the prompt after a forced compaction", "busy"] });
  });

  it("without context management, a refusal fails the turn", async () => {
    const o = await opened();
    const t = await turn(o);
    o.emit("session.execution.failed", { error: OVERFLOW });
    await expect(t.done).rejects.toBeInstanceOf(SdkResultError);
    expect(o.prompts()).toHaveLength(1);
  });

  it("is told apart from other failures by the provider's words, in the message or the response body", () => {
    expect(isOverflowError(OVERFLOW)).toBe(true);
    expect(isOverflowError({ message: "Bad request", response: { body: '{"error":{"code":"context_length_exceeded"}}' } })).toBe(true);
    expect(isOverflowError({ message: "prompt is too long: 210000 tokens > 200000 maximum" })).toBe(true);
    expect(isOverflowError({ message: "rate limited" })).toBe(false);
    expect(isOverflowError(undefined)).toBe(false);
  });
});

describe("the summary call of a forced compaction (OpencodeRuntime.summarize)", () => {
  const stretch = { from: "2026-12-01 10:00", to: "2026-12-01 11:00", events: 3, label: "whole day 2026-12-01", text: "THE STRETCH" };
  const summaryIds = (w: World) => w.host.calls.filter(([name, input]) => name === "sessions.create" && (input as { title?: string }).title === "Tomo summary").length;

  it("asks the model in a conversation of its own that allows nothing, with the summary prompt and no tools, and deletes it", async () => {
    const w = world();
    let hooked: { system?: unknown; tools?: unknown } | undefined;
    const generate = w.host.sessions.generate;
    w.host.sessions.generate = async (input) => {
      hooked = await w.harness.fire("session generate", { sessionID: input.sessionID, system: [{ type: "text", text: "OpenCode's own" }], tools: { shell: {} } });
      return generate(input);
    };
    await expect(w.runtime.summarize(MODEL, stretch)).resolves.toBe(w.host.generated);
    const [, created] = w.host.calls.find(([name]) => name === "sessions.create")! as [string, { permissions: Array<{ effect: string }>; title: string }];
    expect(created.title).toBe("Tomo summary");
    expect(created.permissions.some((rule) => rule.effect !== "deny")).toBe(false);
    const [, asked] = w.host.calls.find(([name]) => name === "sessions.generate")! as [string, { sessionID: string; prompt: string }];
    expect(asked.prompt).toContain("THE STRETCH");
    expect(hooked!.system).toEqual([{ type: "text", text: FORCE_SUMMARY_SYSTEM_PROMPT }]);
    expect(hooked!.tools).toEqual({});
    expect(w.host.calls.some(([name, input]) => name === "sessions.remove" && (input as { sessionID: string }).sessionID === asked.sessionID)).toBe(true);
    // Unbound after: nothing more can be asked in it.
    await expect(w.harness.fire("session generate", { sessionID: asked.sessionID, system: [], tools: {} })).rejects.toThrow("not one Tomo runs");
    expect(summaryIds(w)).toBe(1);
  });

  it("throws, and still deletes the conversation, when the call fails, returns no text, or takes too long", async () => {
    const failing = world();
    failing.host.generateError = new Error("provider down");
    await expect(failing.runtime.summarize(MODEL, stretch)).rejects.toThrow("provider down");
    expect(failing.host.calls.filter(([name]) => name === "sessions.remove")).toHaveLength(1);

    const empty = world();
    empty.host.sessions.generate = async () => ({}) as never;
    await expect(empty.runtime.summarize(MODEL, stretch)).rejects.toThrow("returned no text");
    expect(empty.host.calls.filter(([name]) => name === "sessions.remove")).toHaveLength(1);

    // Stopped while the conversation was being made: no model call at all, and the conversation is still deleted.
    const early = world();
    const create = early.host.sessions.create;
    const stopEarly = new AbortController();
    early.host.sessions.create = async (input) => { stopEarly.abort(); return create(input); };
    await expect(early.runtime.summarize(MODEL, stretch, stopEarly.signal)).rejects.toThrow("was stopped");
    expect(early.host.calls.filter(([name]) => name === "sessions.generate")).toHaveLength(0);
    expect(early.host.calls.filter(([name]) => name === "sessions.remove")).toHaveLength(1);

    const stopped = world();
    stopped.host.sessions.generate = () => new Promise(() => {});
    const stop = new AbortController();
    const asked = stopped.runtime.summarize(MODEL, stretch, stop.signal);
    await tick(12);
    stop.abort();
    await expect(asked).rejects.toThrow("was stopped");
    expect(stopped.host.calls.filter(([name]) => name === "sessions.remove")).toHaveLength(1);

    const slow = world({ summaryTimeoutMs: 30 });
    slow.host.sessions.generate = () => new Promise(() => {});
    await expect(slow.runtime.summarize(MODEL, stretch)).rejects.toThrow("took longer than 30 ms");
    expect(slow.host.calls.filter(([name]) => name === "sessions.remove")).toHaveLength(1);
  });
});
