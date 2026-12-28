// The fake-host world the opencode-session*.test.ts files share: an OpencodeRuntime on
// FakeOpencodeHost with Tomo's real plugin, a prepared and opened session, and a turn
// started on it. A file that uses it calls useOpencodeWorld() once at top level.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, vi } from "vitest";
import { z } from "zod";
import { renderBlock } from "../../src/agent/block-render.js";
import type { ReplyContext } from "../../src/agent/turn-request.js";
import { clearSecretValuesForTests } from "../../src/credentials/redactor.js";
import { defineTool } from "../../src/mcp/define-tool.js";
import { ALLOW } from "../../src/runtime/tool-gate.js";
import { OpencodeRuntime, type OpencodeOpenRequest, type OpencodePrepareRequest, type OpencodeSession, type PrepareBlock, type PreparedOpencodeSession, type OpencodeContexts } from "../../src/runtime/opencode/index.js";
import type { UsageLedgerRow } from "../../src/usage/ledger.js";
import { FakeOpencodeHost, runPluginSetup, type PluginHarness } from "./fake-opencode-host.js";

export const WORKSPACE = mkdtempSync(join(tmpdir(), "tomo-opencode-session-"));
const ELSEWHERE = mkdtempSync(join(tmpdir(), "tomo-opencode-elsewhere-"));
export const ELSEWHERE_FILE = join(ELSEWHERE, "file.txt");
writeFileSync(ELSEWHERE_FILE, "outside\n");

export const MODEL = { providerID: "openai", id: "gpt-test" };
export const note = defineTool("note_add", "Save a note.", { text: z.string() }, async () => ({ content: [{ type: "text", text: "saved" }] }));
/** The Claude path's block rules, with a visible stand-in for the fabricated-marker advisory. */
export const prepareBlock = (showThinking: boolean): PrepareBlock => (block) => {
  const rendered = renderBlock(block, showThinking);
  return rendered.kind === "ship" ? { text: rendered.text, outgoing: rendered.text } : null;
};
export const tick = async (times = 6): Promise<void> => { for (let i = 0; i < times; i++) await new Promise((resolve) => setImmediate(resolve)); };

export interface World {
  host: FakeOpencodeHost;
  runtime: OpencodeRuntime;
  harness: PluginHarness;
  setupFails?: string;
}

export function world(over: { setupFails?: string; models?: FakeOpencodeHost["models"]; readyTimeoutMs?: number; contexts?: OpencodeContexts; summaryTimeoutMs?: number } = {}): World {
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

export function request(over: Partial<OpencodePrepareRequest> = {}): OpencodePrepareRequest {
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

export interface Opened extends World {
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

export async function opened(over: { request?: Partial<OpencodePrepareRequest>; open?: Partial<OpencodeOpenRequest>; world?: World } = {}): Promise<Opened> {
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
export async function turn(o: Opened, options: Parameters<OpencodeSession["send"]>[0] = { text: "hi" }): Promise<{ done: Promise<string>; settled: () => string }> {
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

export const step = (input: number, output: number, reasoning = 0, read = 0, write = 0, cost = 0) => ({ tokens: { input, output, reasoning, cache: { read, write } }, cost });

/** The cleanup every file on this world registers: the scratch dirs, fake timers, registered secrets. */
export function useOpencodeWorld(): void {
  afterAll(() => {
    rmSync(WORKSPACE, { recursive: true, force: true });
    rmSync(ELSEWHERE, { recursive: true, force: true });
  });
  afterEach(() => {
    vi.useRealTimers();
    clearSecretValuesForTests();
  });
}
