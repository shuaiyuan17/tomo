// The session manager with a second runtime: which branch of
// `createLiveSession` a key takes, and what the OpenCode branch does with the
// registry, a refused turn and a session that went away. The manager is the
// real one; the Claude runtime is a recording stand-in (its `open` request is
// what the Claude path was handed), the OpenCode runtime is the real one on
// the fake host, and the registry is a real SessionStore.
import { chmodSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { z } from "zod";
import { installAgentTestHooks, resetConfig } from "./helpers/agent-harness.js";
import { GROUP_PROMPT_MARK, SHARED_PROMPT_MARK } from "./helpers/agent-mocks.js";
import { PRIVATE_MEMORY_DIR } from "../src/workspace/index.js";
import { FakeOpencodeHost, runPluginSetup, type PluginHarness } from "./helpers/fake-opencode-host.js";
import { makeSessionStore } from "./helpers/session-store-fixtures.js";
import type { ClaudeOpenRequest, ClaudeSessionRuntime } from "../src/agent/claude-runtime.js";
import type { HandoffTicket } from "../src/agent/session-links.js";
import { LiveSessionManager } from "../src/agent/live-session-manager.js";
import { type LiveSessionManagerDeps, type OpencodeSessionDeps, type OpencodeSessionHooks, type OpencodeSessionRequest } from "../src/agent/live-session-manager-deps.js";
import { buildOpencodeRequest, opencodeContextNotice } from "../src/agent/opencode-wiring.js";
import { PRIVATE_MEMORY_GATE, sessionHookArgs } from "../src/agent/sdk-options.js";
import { sessionToolGates } from "../src/agent/tool-gates.js";
import { SdkResultError, SharedPromptUnavailableError, SteerDeclinedError } from "../src/agent/sdk-result.js";
import { defineTool } from "../src/mcp/define-tool.js";
import { OpencodeRuntime, type OpencodeSessionRuntime } from "../src/runtime/opencode/index.js";
import { CLOSE_SETTLE_MS } from "../src/runtime/opencode/session.js";
import { chooseRuntime } from "../src/runtime/select.js";
import type { RuntimeSession } from "../src/runtime/session.js";
import { parkedLink } from "../src/sessions/store-support.js";
import type { SessionStore } from "../src/sessions/store.js";
import type { OwedHandoff, SessionMessage } from "../src/sessions/types.js";

installAgentTestHooks();

const ROOT = mkdtempSync(join(tmpdir(), "tomo-opencode-manager-"));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

const OWNER = "dm:owner";
const GPT = "openai/gpt-test";
const ON = { enabled: true, models: [GPT] };
const note = defineTool("note_add", "Save a note.", { text: z.string() }, async () => ({ content: [{ type: "text", text: "saved" }] }));
const tick = async (times = 8): Promise<void> => { for (let i = 0; i < times; i++) await new Promise((resolve) => setImmediate(resolve)); };

/** The next send to a Claude session fails before its prompt reaches the model (a refusal, a turn stopped before it started). */
let refuseNextClaudeSend = false;

/** The next send to a Claude session starts a tool call, then its CLI dies (the R1 retry follows). */
let dieAfterToolNextClaudeSend = false;

/** A Claude session as the manager holds it: enough of RuntimeSession to run a turn. */
class FakeClaudeSession {
  closed = false;
  lastResult = null;
  compactedSinceLastResult = false;
  constructor(readonly request: ClaudeOpenRequest, private readonly id: string, private readonly sent: string[] = []) {}
  async send(req: { text: string; onPromptHandedOff?: () => void; toolCalls?: { started(call: { id: string; name: string; input: unknown }): void } }): Promise<string> {
    if (dieAfterToolNextClaudeSend) {
      dieAfterToolNextClaudeSend = false;
      req.onPromptHandedOff?.();
      this.sent.push(req.text);
      req.toolCalls?.started({ id: "t1", name: "Bash", input: { command: "touch x" } });
      this.closed = true;
      throw new Error("Claude Code process exited with code 1");
    }
    if (refuseNextClaudeSend) {
      refuseNextClaudeSend = false;
      throw new Error("refused before it reached the model");
    }
    req.onPromptHandedOff?.();
    this.sent.push(req.text);
    return "claude says hi";
  }
  async steer(req: { text: string }): Promise<string> { this.sent.push(req.text); return "claude says hi"; }
  async stop(): Promise<boolean> { return false; }
  interrupt(): void { this.closed = true; }
  close(): void { this.closed = true; }
  async whenClosed(): Promise<void> {}
  async whenEventLoopDone(): Promise<void> {}
  isAlive(): boolean { return !this.closed; }
  isBusy(): boolean { return false; }
  isInteractiveTurn(): boolean { return false; }
  getSessionId(): string | null { return this.id; }
  takeUndeliveredReply(): boolean { return false; }
  async waitForIdle(): Promise<void> {}
  async waitForTurnStart(): Promise<boolean> { return true; }
  noteActivity(): void {}
  lastActivityAt(): number { return Date.now(); }
  steeredRequestCount(): number { return 0; }
}

interface World {
  manager: LiveSessionManager;
  /** Stop the manager and start a new one on the same registry and transcript: a daemon restart. */
  restart: () => Promise<void>;
  dir: string;
  store: SessionStore;
  host: FakeOpencodeHost;
  harness: () => PluginHarness;
  /** Every request the Claude runtime's `open` was handed. */
  claudeOpens: ClaudeOpenRequest[];
  claudeResumes: string[];
  /** The text of every prompt a Claude session was sent. */
  claudeSent: string[];
  /** How often the manager asked for the OpenCode runtime. */
  runtimeAsked: () => number;
  requestsBuilt: () => number;
  /** How often the selector was asked. */
  choicesAsked: () => number;
  /** How often the retire-keeping-parked write was asked for. */
  retiresAsked: () => number;
  deps: LiveSessionManagerDeps;
  hooks: OpencodeSessionHooks[];
  prompts: () => Array<{ sessionID: string; text: string }>;
  /** Run the turn OpenCode was just prompted for to its end, with `text` as the reply. */
  answer: (text?: string) => Promise<void>;
  ownAudience: { value: boolean };
}

let dirSeq = 0;
let worlds: World[] = [];

function world(over: {
  model?: string | undefined;
  opencode?: typeof ON | { enabled: false; models: string[] } | "absent";
  deps?: Partial<LiveSessionManagerDeps>;
  opencodeDeps?: Partial<OpencodeSessionDeps>;
  runtime?: () => Promise<OpencodeSessionRuntime>;
  /** The Claude runtime cannot open a session while this answers true (a CLI that does not start). */
  claudeFails?: () => boolean;
} = {}): World {
  const dir = join(ROOT, `w${++dirSeq}`);
  const store = makeSessionStore(dir);
  const host = new FakeOpencodeHost();
  host.models = [{ providerID: "openai", id: "gpt-test" }];
  let harness: PluginHarness | undefined;
  const real = new OpencodeRuntime({
    workspaceDir: dir,
    catalog: () => [note],
    startHost: async (plugin, directory) => { harness = await runPluginSetup(plugin, { directory }); return host; },
    readyTimeoutMs: 400,
  });
  let asked = 0;
  let built = 0;
  let chosen = 0;
  let retired = 0;
  const hooks: OpencodeSessionHooks[] = [];
  const claudeOpens: ClaudeOpenRequest[] = [];
  const claudeResumes: string[] = [];
  const claudeSent: string[] = [];
  const ownAudience = { value: true };
  let claudeSeq = 0;
  const claude: ClaudeSessionRuntime = {
    name: "claude",
    prepareResume: ({ resumeId }) => { claudeResumes.push(resumeId); },
    open: (request) => {
      if (over.claudeFails?.()) throw new Error("Claude did not start");
      claudeOpens.push(request);
      return new FakeClaudeSession(request, request.resumeId ?? request.plannedId ?? `sdk-${++claudeSeq}`, claudeSent) as unknown as ReturnType<ClaudeSessionRuntime["open"]>;
    },
  };
  const opencodeConfig = over.opencode === "absent" ? undefined : over.opencode ?? ON;
  const opencode: OpencodeSessionDeps | undefined = opencodeConfig && {
    enabled: () => opencodeConfig.enabled,
    retireKeepingParked: (key) => { retired++; store.retireSdkSessionId(key); },
    chooseRuntime: (key) => { chosen++; return chooseRuntime({ key, model: deps.getModelOverride(key), opencode: opencodeConfig, ownerKey: OWNER }); },
    runtime: () => { asked++; return (over.runtime ?? (async () => real))(); },
    buildRequest: (key, model, sessionHooks) => {
      built++;
      hooks.push(sessionHooks);
      return buildOpencodeRequest(key, model, sessionHooks, { tools: [note], barred: () => !ownAudience.value });
    },
    getSessionLink: (key) => store.getSessionLink(key),
    resumeId: (key) => store.sessionIdOn(key, "opencode"),
    switchRuntimeLink: (key, to, seenSeq, startId, handoff) => store.switchRuntimeLink(key, to, seenSeq, startId, handoff),
    parkedSeenSeq: (key, runtime) => store.parkedSeenSeq(key, runtime),
    owedHandoff: (key) => store.owedHandoff(key),
    settleHandoff: (key, told) => store.settleHandoff(key, told),
    skipHandoffInput: (key, owed, skip) => store.skipHandoffInput(key, owed, skip),
    conversationStartSeq: (key) => store.conversationStartSeq(key),
    transcriptRange: (key, fromSeq, toSeq, limit) => store.readTranscriptRange(key, fromSeq, toSeq, limit),
    ...over.opencodeDeps,
  };
  const deps: LiveSessionManagerDeps = {
    buildIdentityPrompt: () => "prompt-v1",
    getSdkSessionId: (key) => store.getSdkSessionId(key),
    setSdkSessionId: vi.fn((key, sessionId, replaces, runtime) => store.setSdkSessionId(key, sessionId, replaces, runtime)),
    clearSdkSessionId: vi.fn((key) => store.clearSdkSessionId(key)),
    getUsageBaseline: () => undefined,
    updateStats: vi.fn(),
    getSessionMessages: (key) => store.get(key).messages,
    getModelOverride: () => ("model" in over ? over.model : GPT),
    createInternalMcpServer: () => ({} as ReturnType<LiveSessionManagerDeps["createInternalMcpServer"]>),
    buildExternalMcpServers: async () => ({}),
    buildGroupContext: () => undefined,
    isOwnAudienceTurn: () => ownAudience.value,
    scopedCallerKey: (key) => key,
    handleMcpElicitation: async () => ({ action: "decline" as const }),
    createUnownedTurnRequest: () => undefined,
    maybeNudgeCompact: vi.fn(),
    onContextOverflow: vi.fn(() => false),
    handleTurnComplete: vi.fn(),
    refreshExternalMcpToken: vi.fn(async () => "refreshed" as const),
    ...(opencode ? { opencode } : {}),
    ...over.deps,
  };
  const manager = new LiveSessionManager(deps, claude);
  const prompts = () => host.calls.filter(([name]) => name === "sessions.prompt").map(([, input]) => input as { sessionID: string; text: string });
  const made: World = {
    manager, restart: async () => { await made.manager.stop(); made.manager = new LiveSessionManager(deps, claude); },
    dir, store, host, harness: () => harness!, claudeOpens, claudeResumes, claudeSent, deps, hooks, prompts, ownAudience,
    runtimeAsked: () => asked, requestsBuilt: () => built, choicesAsked: () => chosen, retiresAsked: () => retired,
    answer: async (text = "from opencode") => {
      await tick();
      const sessionID = prompts().at(-1)!.sessionID;
      host.emit("session.execution.started", { sessionID });
      await harness!.fire("session context", { sessionID, system: [], tools: {} });
      host.emit("session.step.started", { sessionID, model: { providerID: "openai", id: "gpt-test", variant: "default" } });
      host.emit("session.text.ended", { sessionID, text });
      host.emit("session.step.ended", { sessionID, tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 });
      host.emit("session.execution.succeeded", { sessionID });
      await tick();
    },
  };
  worlds.push(made);
  return made;
}

/** One turn through the manager's own entry, answered by the fake host when it reaches OpenCode. */
async function ownerTurn(w: World, key = OWNER, onBlock?: (block: string) => void): Promise<string> {
  const before = w.prompts().length;
  const done = w.manager.runWithRetry({ key, prompt: "hi", ...(onBlock ? { onBlock: async (block: string) => { onBlock(block); } } : {}) });
  let settled = false;
  done.then(() => { settled = true; }, () => { settled = true; });
  await tick();
  if (!settled && w.prompts().length > before) await w.answer();
  return done;
}

const registry = (w: World, key = OWNER) => w.store.getEntry(key);

beforeEach(() => { resetConfig(); });
afterEach(async () => {
  vi.useRealTimers();
  for (const w of worlds) await w.manager.stop();
  worlds = [];
});

describe("which runtime a session is built on", () => {
  it("opens the owner's session on OpenCode for a listed model, runs the turn there and delivers its blocks through the turn's sink", async () => {
    const w = world();
    const blocks: string[] = [];
    await expect(ownerTurn(w, OWNER, (block) => blocks.push(block))).resolves.toBe("from opencode");
    expect(blocks).toEqual(["from opencode"]);
    expect(w.claudeOpens).toHaveLength(0);
    expect(w.host.calls.filter(([name]) => name === "sessions.create")).toHaveLength(1);
    // The session was asked for with the owner's reach, and its link is stored with its runtime.
    const created = w.host.calls.find(([name]) => name === "sessions.create")![1] as { model: unknown; permissions: Array<{ action: string }> };
    expect(created.model).toEqual({ providerID: "openai", id: "gpt-test" });
    expect(created.permissions.some((rule) => rule.action === "external_directory")).toBe(true);
    expect(w.store.getSessionLink(OWNER)).toEqual({ runtime: "opencode", id: w.prompts()[0]!.sessionID });
    // Readers of the Claude SDK's files see no conversation under this key.
    expect(w.store.getSdkSessionId(OWNER)).toBeUndefined();
  });

  it.each([
    ["a group's key", "telegram:-100123", GPT, ON],
    ["another person's dm key", "dm:someone", GPT, ON],
    ["a sub-session's key", "task:s1", GPT, ON],
    ["a model the config does not list", OWNER, "openai/other", ON],
  ] as const)("runs %s on Claude, on the default model, and touches nothing of OpenCode", async (_name, key, model, opencode) => {
    const w = world({ model, opencode });
    await expect(ownerTurn(w, key)).resolves.toBe("claude says hi");
    expect(w.claudeOpens).toHaveLength(1);
    // Never the provider/model id: Claude could only refuse it.
    expect(w.claudeOpens[0]!.model).toBeUndefined();
    expect(w.runtimeAsked()).toBe(0);
    expect(w.requestsBuilt()).toBe(0);
    expect(w.host.calls).toEqual([]);
    expect(w.store.getSessionLink(key)?.runtime).toBe("claude");
  });

  it("with the switch off hands Claude the override as it is, and touches nothing of OpenCode", async () => {
    const getModelOverride = vi.fn(() => GPT);
    const getSdkSessionId = vi.fn(() => undefined);
    const w = world({ opencode: { enabled: false, models: [GPT] }, deps: { getModelOverride, getSdkSessionId } });
    await ownerTurn(w);
    expect(w.claudeOpens.map((request) => request.model)).toEqual([GPT]);
    // The selector is not asked, and the model is read once, after the resume id.
    expect(w.choicesAsked()).toBe(0);
    expect(getModelOverride).toHaveBeenCalledTimes(1);
    expect(getModelOverride.mock.invocationCallOrder[0]).toBeGreaterThan(getSdkSessionId.mock.invocationCallOrder[0]!);
    expect(w.runtimeAsked()).toBe(0);
    expect(w.requestsBuilt()).toBe(0);
    expect(w.host.calls).toEqual([]);
  });

  it("without the dep builds every session as before: the override goes to Claude and no selector is asked", async () => {
    const w = world({ opencode: "absent" });
    await ownerTurn(w);
    expect(w.claudeOpens.map((request) => request.model)).toEqual([GPT]);
    expect(w.host.calls).toEqual([]);
    expect(w.deps.setSdkSessionId).toHaveBeenCalledTimes(1);
    // The Claude link is written without a runtime argument.
    expect(vi.mocked(w.deps.setSdkSessionId).mock.calls[0]).toEqual([OWNER, w.claudeOpens[0]!.plannedId]);
  });

  it("a Claude model on the owner's key is a Claude session, with that model", async () => {
    const w = world({ model: "claude-sonnet-5-5" });
    await ownerTurn(w);
    expect(w.claudeOpens.map((request) => request.model)).toEqual(["claude-sonnet-5-5"]);
    expect(w.runtimeAsked()).toBe(0);
  });

  it("fails the turn, and does not fall back to Claude, when the runtime cannot be had", async () => {
    const w = world({ runtime: async () => { throw new Error("the OpenCode runtime is not installed"); } });
    await expect(ownerTurn(w)).rejects.toThrow("the OpenCode runtime is not installed");
    expect(w.claudeOpens).toHaveLength(0);
    expect(w.store.getSessionLink(OWNER)).toBeUndefined();
    // Not remembered against the key: the next turn asks again.
    await expect(ownerTurn(w)).rejects.toThrow("not installed");
    expect(w.runtimeAsked()).toBe(2);
  });

  it("fails the turn when the host does not list the model, creating no conversation", async () => {
    const w = world();
    w.host.models = [];
    await expect(ownerTurn(w)).rejects.toThrow("The model openai/gpt-test is not available");
    expect(w.claudeOpens).toHaveLength(0);
    expect(w.host.calls.some(([name]) => name === "sessions.create" || name === "sessions.prompt")).toBe(false);
  });
});

describe("what the forced compactor is told of a key on OpenCode", () => {
  it("a session built there and each turn that ends there say so; a turn on Claude does not", async () => {
    const turnsOnOpencode = vi.fn();
    const w = world({ deps: { turnsOnOpencode } });
    await ownerTurn(w);
    // Once when the session was built, once when its turn ended.
    expect(turnsOnOpencode.mock.calls).toEqual([[OWNER], [OWNER]]);
    await ownerTurn(w);
    expect(turnsOnOpencode).toHaveBeenCalledTimes(3);

    const onClaude = vi.fn();
    const c = world({ model: undefined, deps: { turnsOnOpencode: onClaude } });
    await expect(ownerTurn(c)).resolves.toBe("claude says hi");
    expect(onClaude).not.toHaveBeenCalled();
  });

  it("a hook that throws does not fail the turn", async () => {
    const w = world({ deps: { turnsOnOpencode: () => { throw new Error("boom"); } } });
    await expect(ownerTurn(w)).resolves.toBe("from opencode");
  });
});

describe("the registry link of a session on OpenCode", () => {
  it("sets the key's Claude conversation aside instead of retiring it, and takes it back when the key returns to Claude", async () => {
    let model: string | undefined = "claude-sonnet-5-5";
    const w = world({ deps: { getModelOverride: () => model } });
    await ownerTurn(w);
    const claudeId = w.store.getSdkSessionId(OWNER)!;
    expect(claudeId).toBeTruthy();

    model = GPT;
    w.manager.closeToResume(OWNER);
    await ownerTurn(w);
    const opencodeId = w.prompts()[0]!.sessionID;
    expect(w.store.getSessionLink(OWNER)).toEqual({ runtime: "opencode", id: opencodeId });
    expect(parkedLink(registry(w)!, "claude")?.id).toBe(claudeId);
    // One entry throughout: nothing was retired.
    expect(w.store.listActiveEntries().filter((entry) => entry.channelKey === OWNER)).toHaveLength(1);
    expect(w.deps.clearSdkSessionId).not.toHaveBeenCalled();

    model = "claude-sonnet-5-5";
    w.manager.closeToResume(OWNER);
    await ownerTurn(w);
    // The Claude conversation is resumed, and the OpenCode one is the one set aside now.
    expect(w.claudeOpens.at(-1)!.resumeId).toBe(claudeId);
    expect(w.claudeResumes.at(-1)).toBe(claudeId);
    expect(w.store.getSessionLink(OWNER)).toEqual({ runtime: "claude", id: claudeId });
    expect(parkedLink(registry(w)!, "opencode")?.id).toBe(opencodeId);

    model = GPT;
    w.manager.closeToResume(OWNER);
    await ownerTurn(w);
    // Back again: the same OpenCode conversation, resumed, not a new one.
    expect(w.host.calls.filter(([name]) => name === "sessions.create")).toHaveLength(1);
    expect(w.prompts().at(-1)!.sessionID).toBe(opencodeId);
    expect(w.store.getSessionLink(OWNER)).toEqual({ runtime: "opencode", id: opencodeId });
    expect(parkedLink(registry(w)!, "claude")?.id).toBe(claudeId);
  });

  it("fails the turn back on Claude while the OpenCode conversation cannot be set aside, starting no Claude session and keeping both links", async () => {
    let model: string | undefined = "claude-sonnet-5-5";
    let failing = false;
    const w = world({ deps: { getModelOverride: () => model } });
    w.deps.opencode!.switchRuntimeLink = (key, to, seenSeq, startId, handoff) => {
      if (failing) throw new Error("registry is locked");
      return w.store.switchRuntimeLink(key, to, seenSeq, startId, handoff);
    };
    await ownerTurn(w);
    const claudeId = w.store.getSdkSessionId(OWNER)!;
    model = GPT;
    w.manager.closeToResume(OWNER);
    await ownerTurn(w);
    const opencodeId = w.prompts()[0]!.sessionID;

    model = "claude-sonnet-5-5";
    failing = true;
    w.manager.closeToResume(OWNER);
    const opens = w.claudeOpens.length;
    await expect(ownerTurn(w)).rejects.toThrow("registry is locked");
    expect(w.claudeOpens).toHaveLength(opens);
    expect(w.store.getSessionLink(OWNER)).toEqual({ runtime: "opencode", id: opencodeId });
    expect(parkedLink(registry(w)!, "claude")?.id).toBe(claudeId);

    // Once the registry can be written, the same Claude conversation is resumed.
    failing = false;
    await ownerTurn(w);
    expect(w.claudeOpens.at(-1)!.resumeId).toBe(claudeId);
  });

  it("resumes the linked conversation in a new session", async () => {
    const w = world();
    await ownerTurn(w);
    const id = w.prompts()[0]!.sessionID;
    w.manager.closeToResume(OWNER);
    await ownerTurn(w);
    expect(w.host.calls.filter(([name]) => name === "sessions.create")).toHaveLength(1);
    expect(w.prompts().map((prompt) => prompt.sessionID)).toEqual([id, id]);
  });

  it("starts a new conversation, once, for one OpenCode no longer has, and replaces the dead id in place", async () => {
    let model: string | undefined = "claude-sonnet-5-5";
    const w = world({ deps: { getModelOverride: () => model } });
    await ownerTurn(w);
    const claudeId = w.store.getSdkSessionId(OWNER)!;
    model = GPT;
    w.manager.closeToResume(OWNER);
    await ownerTurn(w);
    const dead = w.prompts()[0]!.sessionID;

    // The host's database lost it (a wiped state folder).
    w.manager.closeToResume(OWNER);
    w.host.known.delete(dead);
    await expect(ownerTurn(w)).resolves.toBe("from opencode");
    const fresh = w.prompts().at(-1)!.sessionID;
    expect(fresh).not.toBe(dead);
    expect(w.host.calls.filter(([name]) => name === "sessions.create")).toHaveLength(2);
    expect(w.store.getSessionLink(OWNER)).toEqual({ runtime: "opencode", id: fresh });
    // In place: the Claude conversation set aside on the entry is still there.
    expect(parkedLink(registry(w)!, "claude")?.id).toBe(claudeId);
    expect(w.deps.clearSdkSessionId).not.toHaveBeenCalled();
  });

  it("keeps the entry, and the Claude conversation set aside on it, when a turn's own error says the conversation is gone", async () => {
    let model: string | undefined = "claude-sonnet-5-5";
    const w = world({ deps: { getModelOverride: () => model } });
    await ownerTurn(w);
    const claudeId = w.store.getSdkSessionId(OWNER)!;
    model = GPT;
    w.manager.closeToResume(OWNER);
    await ownerTurn(w);
    const opencodeId = w.prompts()[0]!.sessionID;

    const session = await w.manager.getOrCreateLiveSession(OWNER);
    const send = vi.spyOn(session, "send").mockRejectedValueOnce(new Error(`No conversation found with session ID: ${opencodeId}`));
    // The retry builds a new session; the conversation is in fact still there, so it is resumed.
    await expect(ownerTurn(w)).resolves.toBe("from opencode");
    expect(send).toHaveBeenCalledTimes(1);
    expect(w.deps.clearSdkSessionId).not.toHaveBeenCalled();
    expect(w.store.getSessionLink(OWNER)).toEqual({ runtime: "opencode", id: opencodeId });
    expect(parkedLink(registry(w)!, "claude")?.id).toBe(claudeId);
  });

  it("starts a new conversation in place for a linked one that belongs to another directory", async () => {
    let model: string | undefined = "claude-sonnet-5-5";
    const w = world({ deps: { getModelOverride: () => model } });
    await ownerTurn(w);
    const claudeId = w.store.getSdkSessionId(OWNER)!;
    model = GPT;
    w.manager.closeToResume(OWNER);
    await ownerTurn(w);
    const foreign = w.prompts()[0]!.sessionID;
    w.manager.closeToResume(OWNER);
    w.host.info.set(foreign, { model: { providerID: "openai", id: "gpt-test" }, location: { directory: "/somewhere/else" } });

    await expect(ownerTurn(w)).resolves.toBe("from opencode");
    const fresh = w.prompts().at(-1)!.sessionID;
    expect(fresh).not.toBe(foreign);
    expect(w.store.getSessionLink(OWNER)).toEqual({ runtime: "opencode", id: fresh });
    expect(parkedLink(registry(w)!, "claude")?.id).toBe(claudeId);
    expect(w.deps.clearSdkSessionId).not.toHaveBeenCalled();
    expect(w.claudeOpens).toHaveLength(1);
  });

  it("keeps the entry and both links when a build on an OpenCode-linked key fails for a missing conversation, before there is a session", async () => {
    let model: string | undefined = "claude-sonnet-5-5";
    const w = world({ deps: { getModelOverride: () => model } });
    await ownerTurn(w);
    const claudeId = w.store.getSdkSessionId(OWNER)!;
    model = GPT;
    w.manager.closeToResume(OWNER);
    await ownerTurn(w);
    const opencodeId = w.prompts()[0]!.sessionID;
    w.manager.closeToResume(OWNER);
    // A runtime that answers every prepare this way (the retry without an id too).
    w.deps.opencode!.runtime = async () => ({
      name: "opencode",
      prepare: async () => { throw new Error("No conversation found with session ID: whatever"); },
      open: () => { throw new Error("not reached"); },
    });
    await expect(ownerTurn(w)).rejects.toThrow("No conversation found");
    expect(w.deps.clearSdkSessionId).not.toHaveBeenCalled();
    expect(w.store.getSessionLink(OWNER)).toEqual({ runtime: "opencode", id: opencodeId });
    expect(parkedLink(registry(w)!, "claude")?.id).toBe(claudeId);
  });

  it("keeps the OpenCode conversation set aside with the key when the Claude conversation is gone and a new one starts", async () => {
    let model: string | undefined = GPT;
    const w = world({ deps: { getModelOverride: () => model } });
    await ownerTurn(w);
    const opencodeId = w.prompts()[0]!.sessionID;
    model = "claude-sonnet-5-5";
    w.manager.closeToResume(OWNER);
    await ownerTurn(w);
    const goneId = w.store.getSdkSessionId(OWNER)!;
    expect(parkedLink(registry(w)!, "opencode")?.id).toBe(opencodeId);

    const session = await w.manager.getOrCreateLiveSession(OWNER);
    vi.spyOn(session, "send").mockRejectedValueOnce(new Error(`No conversation found with session ID: ${goneId}`));
    await ownerTurn(w);
    // A new Claude conversation, not a resume of the one that is gone. One write did it: no clear, no second link.
    expect(w.deps.clearSdkSessionId).not.toHaveBeenCalled();
    expect(w.retiresAsked()).toBe(1);
    // The gone conversation is retired on its own entry, which holds nothing parked.
    const retiredEntry = w.store.listAllSessions().find((entry) => entry.sdkSessionId === goneId)!;
    expect(retiredEntry.unlinkedAt).not.toBeNull();
    expect(parkedLink(retiredEntry, "opencode")).toBeUndefined();
    expect(w.claudeOpens.at(-1)!.resumeId).toBeUndefined();
    const link = w.store.getSessionLink(OWNER)!;
    expect(link.runtime).toBe("claude");
    expect(link.id).not.toBe(goneId);
    expect(parkedLink(registry(w)!, "opencode")?.id).toBe(opencodeId);

    // And the switch back finds it: the same OpenCode conversation, no new one.
    model = GPT;
    w.manager.closeToResume(OWNER);
    await ownerTurn(w);
    expect(w.prompts().at(-1)!.sessionID).toBe(opencodeId);
    expect(w.host.calls.filter(([name]) => name === "sessions.create")).toHaveLength(1);
  });

  it.skipIf(process.getuid?.() === 0)("changes nothing when that write fails, fails the turn, and does it whole on the next one", async () => {
    let model: string | undefined = GPT;
    const w = world({ deps: { getModelOverride: () => model } });
    await ownerTurn(w);
    const opencodeId = w.prompts()[0]!.sessionID;
    model = "claude-sonnet-5-5";
    w.manager.closeToResume(OWNER);
    await ownerTurn(w);
    const goneId = w.store.getSdkSessionId(OWNER)!;
    const file = join(w.dir, "_sessions.json");
    const before = readFileSync(file, "utf-8");

    // The registry cannot be written while the retire runs (its folder is read-only).
    const retire = w.deps.opencode!.retireKeepingParked;
    w.deps.opencode!.retireKeepingParked = (key) => {
      chmodSync(w.dir, 0o500);
      try { retire(key); } finally { chmodSync(w.dir, 0o700); }
    };
    const session = await w.manager.getOrCreateLiveSession(OWNER);
    const gone = () => vi.spyOn(session, "send").mockRejectedValueOnce(new Error(`No conversation found with session ID: ${goneId}`));
    gone();
    const opens = w.claudeOpens.length;
    await expect(ownerTurn(w)).rejects.toThrow();
    // Neither half happened: the file is as it was, and so is what the store answers.
    expect(readFileSync(file, "utf-8")).toBe(before);
    expect(w.store.getSessionLink(OWNER)).toEqual({ runtime: "claude", id: goneId });
    expect(parkedLink(registry(w)!, "opencode")?.id).toBe(opencodeId);
    expect(w.claudeOpens).toHaveLength(opens);
    expect(w.deps.clearSdkSessionId).not.toHaveBeenCalled();

    // The registry can be written again: the same error now retires and keeps in one go.
    w.deps.opencode!.retireKeepingParked = retire;
    const again = await w.manager.getOrCreateLiveSession(OWNER);
    vi.spyOn(again, "send").mockRejectedValueOnce(new Error(`No conversation found with session ID: ${goneId}`));
    await ownerTurn(w);
    expect(w.store.getSessionLink(OWNER)!.id).not.toBe(goneId);
    expect(parkedLink(registry(w)!, "opencode")?.id).toBe(opencodeId);
  });

  it("clears a key that holds no OpenCode conversation exactly as without the dep: the registry files are the same, byte for byte", async () => {
    const run = async (opencode: "absent" | { enabled: false; models: string[] }): Promise<{ w: World; text: string }> => {
      const w = world({ opencode, model: "claude-sonnet-5-5" });
      await ownerTurn(w);
      const goneId = w.store.getSdkSessionId(OWNER)!;
      const session = await w.manager.getOrCreateLiveSession(OWNER);
      vi.spyOn(session, "send").mockRejectedValueOnce(new Error(`No conversation found with session ID: ${goneId}`));
      await ownerTurn(w);
      expect(w.store.getSdkSessionId(OWNER)).not.toBe(goneId);
      // Ids are random and times are the clock's: each is named by the order it first appears in.
      const seen: string[] = [];
      const name = (value: string): string => { if (!seen.includes(value)) seen.push(value); return `<${seen.indexOf(value)}>`; };
      const text = readFileSync(join(w.dir, "_sessions.json"), "utf-8")
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, (id) => name(id))
        .replace(/\b1[0-9]{12}\b/g, "<time>");
      return { w, text };
    };
    const main = await run("absent");
    const off = await run({ enabled: false, models: [GPT] });
    expect(off.text).toBe(main.text);
    expect(main.text).toContain("<1>");
    expect(off.w.deps.clearSdkSessionId).toHaveBeenCalledTimes(1);
    expect(off.w.retiresAsked()).toBe(0);
  });

  it("does not retry a second time: a host that cannot create the new conversation either fails the turn", async () => {
    const w = world();
    await ownerTurn(w);
    const dead = w.prompts()[0]!.sessionID;
    w.manager.closeToResume(OWNER);
    w.host.known.delete(dead);
    w.host.sessions.create = async (input) => { w.host.calls.push(["sessions.create", input]); throw new Error("the database is locked"); };
    await expect(ownerTurn(w)).rejects.toThrow("the database is locked");
    expect(w.host.calls.filter(([name]) => name === "sessions.create")).toHaveLength(2);
    // The link is left as it was: the next turn tries the same again.
    expect(w.store.getSessionLink(OWNER)).toEqual({ runtime: "opencode", id: dead });
  });

  it("keeps the link for a failure that is not a missing conversation", async () => {
    const w = world();
    await ownerTurn(w);
    const id = w.prompts()[0]!.sessionID;
    w.manager.closeToResume(OWNER);
    w.host.getError = new Error("the database could not be read");
    await expect(ownerTurn(w)).rejects.toThrow("could not be read");
    expect(w.host.calls.filter(([name]) => name === "sessions.create")).toHaveLength(1);
    expect(w.store.getSessionLink(OWNER)).toEqual({ runtime: "opencode", id });
  });

  it("stores the link after the next turn when the write at publish failed", async () => {
    let fail = true;
    const w = world();
    const real = w.deps.opencode!.switchRuntimeLink;
    w.deps.opencode!.switchRuntimeLink = (key, to, seenSeq, startId, handoff) => {
      if (fail) throw new Error("registry unreadable");
      return real(key, to, seenSeq, startId, handoff);
    };
    // The session is live and answers; only the durable link is missing.
    await expect(ownerTurn(w)).resolves.toBe("from opencode");
    expect(w.store.getSessionLink(OWNER)).toBeUndefined();
    fail = false;
    await ownerTurn(w);
    expect(w.store.getSessionLink(OWNER)).toEqual({ runtime: "opencode", id: w.prompts()[0]!.sessionID });
  });
});

describe("a session that is not published, or went away", () => {
  it("replaces a session that closed itself, on the same conversation", async () => {
    const w = world();
    await ownerTurn(w);
    const first = await w.manager.getOrCreateLiveSession(OWNER);
    // What a timeout, a lost event stream or the background-shell tripwire does.
    first.close();
    expect(first.isAlive()).toBe(false);
    await expect(ownerTurn(w)).resolves.toBe("from opencode");
    const second = await w.manager.getOrCreateLiveSession(OWNER);
    expect(second).not.toBe(first);
    expect(second.isAlive()).toBe(true);
    expect(w.prompts().map((prompt) => prompt.sessionID)).toEqual([first.getSessionId(), first.getSessionId()]);
  });

  it("gives a prepared session back when it cannot be opened", async () => {
    const discard = vi.fn();
    const runtime: OpencodeSessionRuntime = {
      name: "opencode",
      prepare: async () => ({ sessionID: "ses_x", resumed: false, discard }),
      open: () => { throw new Error("could not open"); },
    };
    const w = world({ runtime: async () => runtime });
    await expect(ownerTurn(w)).rejects.toThrow("could not open");
    expect(discard).toHaveBeenCalledTimes(1);
    expect(w.store.getSessionLink(OWNER)).toBeUndefined();
    expect(w.manager.hasLiveSession(OWNER)).toBe(false);
  });

  it("closes, and does not link, a session built for a conversation the key moved on from meanwhile", async () => {
    const w = world();
    let opened: RuntimeSession | undefined;
    const real = new OpencodeRuntime({ workspaceDir: ROOT, catalog: () => [note], startHost: async (plugin, directory) => { await runPluginSetup(plugin, { directory }); return w.host; }, readyTimeoutMs: 400 });
    const runtime: OpencodeSessionRuntime = {
      name: "opencode",
      prepare: async (request) => {
        const prepared = await real.prepare(request);
        // While prepare was away, the key was linked to another conversation.
        w.store.setSdkSessionId(OWNER, "ses_other", undefined, "opencode");
        return prepared;
      },
      open: (request) => (opened = real.open(request)),
    };
    w.deps.opencode!.runtime = async () => runtime;
    // Called directly: getOrCreateLiveSession would build again for the new conversation.
    const session = await (w.manager as unknown as { createLiveSession(key: string): Promise<RuntimeSession> }).createLiveSession(OWNER);
    expect(session).toBe(opened);
    expect(session.isAlive()).toBe(false);
    expect(w.store.getSessionLink(OWNER)).toEqual({ runtime: "opencode", id: "ses_other" });
    expect(w.manager.hasLiveSession(OWNER)).toBe(false);
    await real.shutdown();
  });
});

describe("a session whose plugin went away", () => {
  it("is closed without a prompt, and the turn is run once more on a new session, which fails while the plugin stays away: no loop, nothing on Claude", async () => {
    const w = world();
    await ownerTurn(w);
    const first = await w.manager.getOrCreateLiveSession(OWNER);
    const linked = w.store.getSessionLink(OWNER);
    // OpenCode took the hooks out (a reload, an unload).
    w.harness().cleanup();
    await expect(ownerTurn(w)).rejects.toThrow("was not set up for");
    expect(first.isAlive()).toBe(false);
    // One prompt in all (the first turn's), and one more build: the retry's.
    expect(w.prompts()).toHaveLength(1);
    expect(w.runtimeAsked()).toBe(2);
    expect(w.claudeOpens).toEqual([]);
    expect(w.manager.hasLiveSession(OWNER)).toBe(false);
    expect(w.store.getSessionLink(OWNER)).toEqual(linked);
  });

  it("a tool call the plugin did not decide fails the turn with its error, with no retry, and the next turn gets a new session on the same conversation", async () => {
    const w = world();
    await ownerTurn(w);
    const first = await w.manager.getOrCreateLiveSession(OWNER);
    const sessionID = w.prompts()[0]!.sessionID;
    const done = w.manager.runWithRetry({ key: OWNER, prompt: "again" }).catch((err: unknown) => err);
    await tick();
    w.host.emit("session.execution.started", { sessionID });
    w.host.emit("permission.asked", { sessionID, id: "per_1", action: "shell", resources: ["rm -rf x"] });
    await tick();
    const failed = await done;
    expect(failed).toBeInstanceOf(SdkResultError);
    expect(first.isAlive()).toBe(false);
    expect(w.prompts()).toHaveLength(2);
    expect(w.claudeOpens).toEqual([]);
    expect(w.deps.clearSdkSessionId).not.toHaveBeenCalled();
    // The cut execution has ended; the next turn builds a new session and resumes.
    w.host.emit("session.execution.interrupted", { sessionID });
    await expect(ownerTurn(w)).resolves.toBe("from opencode");
    expect(w.prompts().at(-1)!.sessionID).toBe(sessionID);
    expect(await w.manager.getOrCreateLiveSession(OWNER)).not.toBe(first);
  });
});

describe("what the session runtime decides, as the manager passes it on", () => {
  it("a prompt the host rejects fails the turn once: the owner's message is not sent again, nothing runs on Claude, and the next turn resumes on a new session", async () => {
    const w = world();
    await ownerTurn(w);
    const first = await w.manager.getOrCreateLiveSession(OWNER);
    const sessionID = w.prompts()[0]!.sessionID;
    w.host.promptError = new Error("the provider said no");
    let handedOff = 0;
    const failed = await w.manager.runWithRetry({ key: OWNER, prompt: "again", onPromptHandedOff: () => { handedOff++; } }).catch((err: unknown) => err);
    expect(failed).toBeInstanceOf(SdkResultError);
    // Reported as handed over (it may have reached the host), and asked of the host exactly once.
    expect(handedOff).toBe(1);
    expect(w.prompts()).toHaveLength(2);
    expect(first.isAlive()).toBe(false);
    expect(w.claudeOpens).toEqual([]);
    expect(w.deps.clearSdkSessionId).not.toHaveBeenCalled();
    w.host.promptError = undefined;
    // (The host's word that nothing is running any more; without it the next open waits for it first.)
    w.host.emit("session.execution.failed", { sessionID });
    await expect(ownerTurn(w)).resolves.toBe("from opencode");
    expect(w.prompts().at(-1)!.sessionID).toBe(sessionID);
  });

  it("a conversation whose last prompt has not returned is not opened: the turn says so, once, nothing runs on Claude, and a later turn opens it", async () => {
    const w = world();
    await ownerTurn(w);
    const first = await w.manager.getOrCreateLiveSession(OWNER);
    const sessionID = w.prompts()[0]!.sessionID;
    let admit!: () => void;
    w.host.promptGate = new Promise<void>((resolve) => { admit = resolve; });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stuck = w.manager.runWithRetry({ key: OWNER, prompt: "stuck" }).catch((err: unknown) => err);
    await tick();
    // What a lost event stream does to the session while its prompt call is still out.
    first.close();
    // The closed session gives the call that long to return, then the execution that long to end; neither happens.
    await vi.advanceTimersByTimeAsync(CLOSE_SETTLE_MS + 1);
    await vi.advanceTimersByTimeAsync(CLOSE_SETTLE_MS + 1);
    // The turn's one retry finds the conversation not yet free, and that is what the owner is told.
    expect(((await stuck) as Error).message).toContain("cannot be opened yet");
    expect(w.prompts()).toHaveLength(2);
    const asked = w.runtimeAsked();
    const refused = await w.manager.runWithRetry({ key: OWNER, prompt: "next" }).catch((err: unknown) => err);
    expect((refused as Error).message).toContain("cannot be opened yet: an earlier prompt to the host has not returned");
    // One build for that turn, no second try, and the link is the same conversation's.
    expect(w.runtimeAsked()).toBe(asked + 1);
    expect(w.claudeOpens).toEqual([]);
    expect(w.manager.hasLiveSession(OWNER)).toBe(false);
    expect(w.store.getSessionLink(OWNER)).toEqual({ runtime: "opencode", id: sessionID });

    w.host.promptGate = undefined;
    admit();
    await tick();
    vi.useRealTimers();
    await expect(ownerTurn(w)).resolves.toBe("from opencode");
    expect(w.prompts().at(-1)!.sessionID).toBe(sessionID);
  });

  it("two callers that want the key's session at once get one session from one prepare", async () => {
    const w = world();
    const [a, b] = await Promise.all([w.manager.getOrCreateLiveSession(OWNER), w.manager.getOrCreateLiveSession(OWNER)]);
    expect(a).toBe(b);
    expect(w.host.calls.filter(([name]) => name === "sessions.create")).toHaveLength(1);
    expect(w.runtimeAsked()).toBe(1);
  });

  it("a turn stopped in the tick it was sent in ends as stopped with nothing sent, and the session takes the next turn", async () => {
    const w = world();
    await ownerTurn(w);
    const session = await w.manager.getOrCreateLiveSession(OWNER);
    const send = session.send.bind(session);
    const spy = vi.spyOn(session, "send").mockImplementationOnce((options) => {
      const done = send(options);
      void session.stop();
      return done;
    });
    const replyContext: { stopped?: boolean } = {};
    await w.manager.runWithRetry({ key: OWNER, prompt: "never sent", replyContext } as Parameters<LiveSessionManager["runWithRetry"]>[0]);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(replyContext.stopped).toBe(true);
    expect(w.prompts().map((prompt) => prompt.text)).not.toContain("never sent");
    expect(session.isAlive()).toBe(true);
    await expect(ownerTurn(w)).resolves.toBe("from opencode");
    expect(await w.manager.getOrCreateLiveSession(OWNER)).toBe(session);
  });

  it.each([
    ["after the first attempt reached the host: stopped, not marked not run (it may have run)", true],
    ["when no attempt reached the host: not run", false],
  ] as const)("the R1 retry stopped in the tick it was sent in, %s [P1, R1]", async (_name, handedOff) => {
    const w = world();
    await ownerTurn(w);
    const first = await w.manager.getOrCreateLiveSession(OWNER);
    const proto = Object.getPrototypeOf(first) as RuntimeSession;
    const realSend = proto.send;
    let calls = 0;
    const spy = vi.spyOn(proto, "send").mockImplementation(function (this: RuntimeSession, options) {
      calls++;
      if (calls === 1) {
        if (handedOff) options.onPromptHandedOff?.();
        return Promise.reject(new Error("Session is closed"));
      }
      const done = realSend.call(this, options);
      void this.stop();
      return done;
    });
    try {
      const replyContext: { stopped?: boolean; notRun?: boolean } = {};
      await w.manager.runWithRetry({ key: OWNER, prompt: "retried", replyContext } as Parameters<LiveSessionManager["runWithRetry"]>[0]);
      expect(calls).toBe(2);
      expect(replyContext.stopped).toBe(true);
      expect(replyContext.notRun).toBe(handedOff ? undefined : true);
      expect(w.prompts().map((prompt) => prompt.text)).not.toContain("retried");
    } finally { spy.mockRestore(); }
  });

  it("delivers a step's text when the step ends, not when the text does", async () => {
    const w = world();
    const blocks: string[] = [];
    const done = w.manager.runWithRetry({ key: OWNER, prompt: "hi", onBlock: async (block: string) => { blocks.push(block); } });
    await tick();
    const sessionID = w.prompts()[0]!.sessionID;
    w.host.emit("session.execution.started", { sessionID });
    await w.harness().fire("session context", { sessionID, system: [], tools: {} });
    w.host.emit("session.step.started", { sessionID, model: { providerID: "openai", id: "gpt-test", variant: "default" } });
    w.host.emit("session.text.ended", { sessionID, text: "held" });
    await tick();
    expect(blocks).toEqual([]);
    w.host.emit("session.step.ended", { sessionID, tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 });
    await tick();
    expect(blocks).toEqual(["held"]);
    w.host.emit("session.execution.succeeded", { sessionID });
    await done;
    expect(blocks).toEqual(["held"]);
  });

  it("starts a new conversation in place for a stored id that is no id of OpenCode's", async () => {
    const w = world();
    w.store.setSdkSessionId(OWNER, "not-an-opencode-id", undefined, "opencode");
    await expect(ownerTurn(w)).resolves.toBe("from opencode");
    const fresh = w.prompts()[0]!.sessionID;
    expect(fresh).not.toBe("not-an-opencode-id");
    expect(w.store.getSessionLink(OWNER)).toEqual({ runtime: "opencode", id: fresh });
    expect(w.deps.clearSdkSessionId).not.toHaveBeenCalled();
  });
});

describe("an OpenCode session that finished building after the key moved on", () => {
  type Internals = { stopping: boolean; sessionHolds: Map<string, Promise<void>>; generations: Map<string, number>; createLiveSession(key: string): Promise<RuntimeSession>; retirePrompt(key: string): void };
  it.each<[string, (manager: Internals) => void]>([
    ["shutdown began", (manager) => { manager.stopping = true; }],
    ["a rewind holds the key", (manager) => { manager.sessionHolds.set(OWNER, Promise.resolve()); }],
    ["the key was reset (/new, a retirement)", (manager) => { manager.generations.set(OWNER, (manager.generations.get(OWNER) ?? 0) + 1); }],
    ["the key's prompt changed (a space's instructions saved, the space deleted)", (manager) => { manager.retirePrompt(OWNER); }],
  ])("is closed, not published and not linked: %s", async (_name, moveOn) => {
    const w = world();
    const internals = w.manager as unknown as Internals;
    const real = new OpencodeRuntime({ workspaceDir: ROOT, catalog: () => [note], startHost: async (plugin, directory) => { await runPluginSetup(plugin, { directory }); return w.host; }, readyTimeoutMs: 400 });
    w.deps.opencode!.runtime = async () => ({
      name: "opencode",
      prepare: async (request) => {
        const prepared = await real.prepare(request);
        moveOn(internals);
        return prepared;
      },
      open: (request) => real.open(request),
    });
    const session = await internals.createLiveSession(OWNER);
    expect(session.isAlive()).toBe(false);
    expect(w.manager.hasLiveSession(OWNER)).toBe(false);
    expect(w.store.getSessionLink(OWNER)).toBeUndefined();
    internals.sessionHolds.delete(OWNER);
    await real.shutdown();
  });
  it("built while the key's prompt changed, is built again on the new prompt before any turn has it", async () => {
    let prompt = "old instructions";
    const builtWith: string[] = [];
    const w = world({ opencodeDeps: { buildRequest: (key, model, hooks) => { builtWith.push(prompt); return buildOpencodeRequest(key, model, hooks, { tools: [note], barred: () => false }); } } });
    const real = new OpencodeRuntime({ workspaceDir: ROOT, catalog: () => [note], startHost: async (plugin, directory) => { await runPluginSetup(plugin, { directory }); return w.host; }, readyTimeoutMs: 400 });
    let release!: () => void;
    const paused = new Promise<void>((resolve) => { release = resolve; });
    const opened: { prompt: string; session: RuntimeSession }[] = [];
    w.deps.opencode!.runtime = async () => ({
      name: "opencode",
      prepare: async (request) => {
        const prepared = await real.prepare(request);
        if (opened.length === 0) await paused;
        return prepared;
      },
      open: (request) => { const session = real.open(request); opened.push({ prompt: builtWith.at(-1)!, session }); return session; },
    });
    const pending = w.manager.getOrCreateLiveSession(OWNER);
    await tick();
    expect(builtWith).toEqual(["old instructions"]);
    prompt = "new instructions";
    w.manager.retirePrompt(OWNER);
    release();
    const session = await pending;
    expect(builtWith).toEqual(["old instructions", "new instructions"]);
    expect(opened.map((o) => [o.prompt, o.session.isAlive()])).toEqual([["old instructions", false], ["new instructions", true]]);
    expect(session).toBe(opened[1]!.session);
    expect(w.manager.hasLiveSession(OWNER)).toBe(true);
    await w.manager.stop();
    await real.shutdown();
  });
});

describe("a turn on an OpenCode session", () => {
  it("does not run the Claude session's compaction checks, but OpenCode's own check, with the turn's reading", async () => {
    const afterTurn = vi.fn();
    const w = world({ opencodeDeps: { afterTurn } });
    await ownerTurn(w);
    expect(w.deps.updateStats).toHaveBeenCalledTimes(1);
    expect(w.deps.onContextOverflow).not.toHaveBeenCalled();
    expect(w.deps.maybeNudgeCompact).not.toHaveBeenCalled();
    expect(afterTurn).toHaveBeenCalledTimes(1);
    expect(afterTurn.mock.calls[0]![0]).toBe(OWNER);
    expect(afterTurn.mock.calls[0]![1]).toMatchObject({ outputTokens: 1 });
  });

  it("still runs both for a Claude session, and not OpenCode's", async () => {
    const afterTurn = vi.fn();
    const w = world({ model: "claude-sonnet-5-5", opencodeDeps: { afterTurn } });
    await ownerTurn(w);
    expect(w.deps.onContextOverflow).toHaveBeenCalledTimes(1);
    expect(w.deps.maybeNudgeCompact).toHaveBeenCalledTimes(1);
    expect(afterTurn).not.toHaveBeenCalled();
  });

  it("refuses a turn that is not the owner's own, with no model call, as a group's turn that found no shared prompt", async () => {
    const w = world();
    await ownerTurn(w);
    expect(w.prompts()).toHaveLength(1);
    // A summoned group's message is the turn in flight.
    w.ownAudience.value = false;
    await expect(w.manager.runWithRetry({ key: OWNER, prompt: "from the group" })).rejects.toBeInstanceOf(SharedPromptUnavailableError);
    expect(w.prompts()).toHaveLength(1);
    // The session is neither closed nor rebuilt for it.
    expect(w.host.calls.filter(([name]) => name === "sessions.create")).toHaveLength(1);
    expect(w.manager.hasLiveSession(OWNER)).toBe(true);
    // And the owner's next turn runs on it.
    w.ownAudience.value = true;
    await expect(ownerTurn(w)).resolves.toBe("from opencode");
  });

  it("refuses it when the session has to be built for it too, and whatever the prompt variant asked for", async () => {
    for (const promptVariant of [undefined, () => ({ shared: true, required: true })]) {
      const w = world({ deps: promptVariant ? { promptVariant } : {} });
      w.ownAudience.value = false;
      await expect(w.manager.runWithRetry({ key: OWNER, prompt: "from the group" })).rejects.toBeInstanceOf(SharedPromptUnavailableError);
      expect(w.prompts()).toHaveLength(0);
    }
  });

  it("does not retry a turn on a replacement session once it is not the owner's own", async () => {
    const w = world();
    await ownerTurn(w);
    const session = await w.manager.getOrCreateLiveSession(OWNER);
    const done = w.manager.runWithRetry({ key: OWNER, prompt: "again" });
    done.catch(() => {});
    await tick();
    expect(w.prompts()).toHaveLength(2);
    // The session goes away under the turn (a session error, retried once on a new session),
    // and by then a group's turn is what is registered on the key.
    w.ownAudience.value = false;
    session.close();
    // The host ends the interrupted execution; the next session on this conversation waits for that.
    w.host.emit("session.execution.interrupted", { sessionID: session.getSessionId(), reason: "user" });
    await expect(done).rejects.toThrow("Session is closed");
    await tick();
    expect(w.prompts()).toHaveLength(2);
  });

  it("retries that turn when it is still the owner's own", async () => {
    const w = world();
    await ownerTurn(w);
    const session = await w.manager.getOrCreateLiveSession(OWNER);
    const done = w.manager.runWithRetry({ key: OWNER, prompt: "again" });
    await tick();
    session.close();
    w.host.emit("session.execution.interrupted", { sessionID: session.getSessionId(), reason: "user" });
    await tick(20);
    expect(w.prompts()).toHaveLength(3);
    await w.answer("second try");
    await expect(done).resolves.toBe("second try");
  });

  describe("with runtimes.opencode.groups (the gate to group turns)", () => {
    /** A summoned group's turn on the owner's session, past the turn already run; `system`: the prompt its model call got. */
    async function summonedTurn(w: World): Promise<{ reply: Promise<string>; system: string }> {
      const before = w.prompts().length;
      const reply = w.manager.runWithRetry({ key: OWNER, prompt: "from the group" });
      reply.catch(() => {});
      await tick();
      expect(w.prompts()).toHaveLength(before + 1);
      const sessionID = w.prompts().at(-1)!.sessionID;
      w.host.emit("session.execution.started", { sessionID });
      const event = await w.harness().fire("session context", { sessionID, system: [], tools: {} });
      const system = (event.system as Array<{ text: string }>).map((part) => part.text).join("\n");
      w.host.emit("session.step.started", { sessionID, model: { providerID: "openai", id: "gpt-test", variant: "default" } });
      w.host.emit("session.text.ended", { sessionID, text: "to the owner" });
      w.host.emit("session.step.ended", { sessionID, tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 });
      w.host.emit("session.execution.succeeded", { sessionID });
      await tick();
      return { reply, system };
    }

    it("on, runs a summoned group's turn on the owner's session with the shared prompt: no refusal, no reload", async () => {
      // Bounded: a dispatch that loops on the turn (asking for its prompt over
      // and over, with no timer between) would hang the test, not fail it.
      let asked = 0;
      const promptVariant = () => {
        if (++asked > 50) throw new Error("the dispatch loops on this turn");
        return { shared: !w.ownAudience.value, required: !w.ownAudience.value };
      };
      const w = world({ opencodeDeps: { groups: () => true }, deps: { promptVariant } });
      await ownerTurn(w);
      w.ownAudience.value = false;
      const { reply, system } = await summonedTurn(w);
      await expect(reply).resolves.toBe("to the owner");
      expect(system).toContain(SHARED_PROMPT_MARK);
      // The same session and conversation: nothing closed or rebuilt for it.
      expect(w.host.calls.filter(([name]) => name === "sessions.create")).toHaveLength(1);
      expect(w.requestsBuilt()).toBe(1);
      // And the owner's next turn runs on it, on the full prompt.
      w.ownAudience.value = true;
      await expect(ownerTurn(w)).resolves.toBe("from opencode");
    });

    it("off, or not given, refuses that turn as before", async () => {
      for (const groups of [() => false, undefined]) {
        const w = world({ opencodeDeps: groups ? { groups } : {} });
        await ownerTurn(w);
        w.ownAudience.value = false;
        await expect(w.manager.runWithRetry({ key: OWNER, prompt: "from the group" })).rejects.toBeInstanceOf(SharedPromptUnavailableError);
        expect(w.prompts()).toHaveLength(1);
      }
    });

    it("on, still refuses such a turn on a session that has no shared prompt (not a dm: key)", async () => {
      const TASK = "task:t1";
      const w = world({ opencodeDeps: { groups: () => true, chooseRuntime: () => ({ runtime: "opencode", model: { providerID: "openai", modelID: "gpt-test" } }) } });
      await ownerTurn(w, TASK);
      expect(w.prompts()).toHaveLength(1);
      w.ownAudience.value = false;
      await expect(w.manager.runWithRetry({ key: TASK, prompt: "not its own" })).rejects.toBeInstanceOf(SharedPromptUnavailableError);
      expect(w.prompts()).toHaveLength(1);
    });
  });

  it("declines a steer that is not the owner's own", async () => {
    const w = world();
    await ownerTurn(w);
    w.ownAudience.value = false;
    await expect(w.manager.runWithRetry({ key: OWNER, prompt: "from the group", steer: true })).rejects.toBeInstanceOf(SteerDeclinedError);
    expect(w.prompts()).toHaveLength(1);
  });

  it("runs the owner's own turn while a group is summoned in, on the session as it is", async () => {
    // The owner's turn would prefer the shared variant then; there is none to reload as.
    const w = world({ deps: { promptVariant: () => ({ shared: true, required: false }) } });
    await expect(ownerTurn(w)).resolves.toBe("from opencode");
    await expect(ownerTurn(w)).resolves.toBe("from opencode");
    expect(w.host.calls.filter(([name]) => name === "sessions.create")).toHaveLength(1);
    expect(w.manager.hasSharedPrompt(OWNER)).toBe(false);
  });

  it("hands a turn that is not the owner's own, should one reach the session, the shared prompt, no instruction file and the gates' answers, per model call", async () => {
    const w = world();
    await ownerTurn(w);
    const sessionID = w.prompts()[0]!.sessionID;
    const done = w.manager.runWithRetry({ key: OWNER, prompt: "again" });
    await tick();
    w.host.emit("session.execution.started", { sessionID });
    const instruction = { role: "user", content: [{ type: "text", text: "Instructions from AGENTS.md" }], metadata: { instruction: { paths: [join(tmpdir(), "AGENTS.md")] } } };
    const context = async () => {
      const event = await w.harness().fire("session context", { sessionID, system: [], tools: { read: { description: "read", input: {} } }, messages: [instruction] });
      return { system: (event.system as Array<{ text: string }>).map((part) => part.text).join("\n"), tools: Object.keys(event.tools as object), instructions: (event.messages as unknown[]).length };
    };
    let calls = 0;
    const call = (tool: string, input: unknown) => w.harness().fire("tool execute.before", { sessionID, messageID: "msg_1", id: `call_${++calls}`, tool, input, codemode: false });
    const privateRead = () => call("read", { path: join(PRIVATE_MEMORY_DIR, "notes.md") });

    const own = await context();
    expect(own.system).not.toContain(SHARED_PROMPT_MARK);
    expect(own.instructions).toBe(1);
    // The owner may read it (there is no such file: past the gates).
    await expect(privateRead()).rejects.toThrow("File not found");

    // A summoned group's turn is what is registered now.
    w.ownAudience.value = false;
    const summoned = await context();
    expect(summoned.system).toContain(SHARED_PROMPT_MARK);
    expect(summoned.system.replace(SHARED_PROMPT_MARK, "")).toBe(own.system);
    expect(summoned.tools).toEqual(["read"]);
    expect(summoned.instructions).toBe(0);
    // The gates, not a bar, decide: Tomo's own tool runs, private memory is refused by the private-memory gate.
    await expect(call("tomo-internal_note_add", { text: "x" })).resolves.toBeDefined();
    await expect(privateRead()).rejects.toThrow("unavailable during a summoned turn");

    w.ownAudience.value = true;
    expect(await context()).toEqual(own);
    w.host.emit("session.execution.succeeded", { sessionID });
    await done;
    // No session was built for it.
    expect(w.host.calls.filter(([name]) => name === "sessions.create")).toHaveLength(1);
  });
});

describe("what a session on OpenCode is built from", () => {
  it("has the owner's full prompt without the cache marker, naming the model, and the gates of the Claude path", async () => {
    const w = world();
    await ownerTurn(w);
    const sessionID = w.prompts()[0]!.sessionID;
    const context = await w.harness().fire("session context", { sessionID, system: [{ type: "text", text: "OpenCode's own" }], tools: {} });
    const texts = (context.system as Array<{ text: string }>).map((part) => part.text);
    expect(texts.join("\n")).not.toContain("__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__");
    expect(texts.join("\n")).not.toContain("OpenCode's own");
    expect(texts.some((text) => text.includes(`- Session key: ${OWNER}`))).toBe(true);
    expect(texts.at(-1)).toBe(`# RUNTIME\n- Current model: ${GPT}\n- Treat this model value as authoritative.`);
    // The shell environment is registered for the session, with its identity.
    expect(w.host.environments.get(sessionID)).toMatchObject({ TOMO_SESSION_KEY: OWNER });
    // The file tools reach outside the workspace, as the owner's Claude session does.
    expect(w.host.permissions.get(sessionID)!.at(-1)).toEqual({ action: "external_directory", resource: "*", effect: "ask" });
  });

  it("gives a group's session the Group Chat Context block the Claude path gives it: title, memory folder, the passive listen rule", async () => {
    const GROUP = "imessage:chat-family";
    const asked: string[] = [];
    const w = world({
      opencodeDeps: { groups: () => true, chooseRuntime: () => ({ runtime: "opencode", model: { providerID: "openai", modelID: "gpt-test" } }) },
      deps: { buildGroupContext: (key) => { asked.push(key); return key === GROUP ? { chatTitle: "Family", isPassive: true } : undefined; } },
    });
    // A group session's own turn is its own audience (audience.ts).
    await ownerTurn(w, GROUP);
    expect(asked).toContain(GROUP);
    expect(w.hooks.at(-1)!.group).toEqual({ chatTitle: "Family", isPassive: true });
    const sessionID = w.prompts()[0]!.sessionID;
    const context = await w.harness().fire("session context", { sessionID, system: [], tools: {} });
    const text = (context.system as Array<{ text: string }>).map((part) => part.text).join("\n");
    expect(text).toContain("## Group Chat Context");
    expect(text).toContain('- Group title: "Family"');
    expect(text).toContain("- Memory folder: ");
    expect(text).toContain("**Listen mode: passive.**");
    expect(text).toContain("NO_REPLY");
  });

  it("is told of a memory change like any session: the prompt's lines are kept with the session", async () => {
    const snapshot = vi.fn(() => ({ memory: ["- [Travel](travel.md)"], people: [] }));
    const w = world({ deps: { promptContextSnapshot: snapshot } });
    await ownerTurn(w);
    // The session's own lines (the mocked workspace: none) differ from what is on disk now.
    const noted = w.manager.promptNotes.take(OWNER);
    expect(noted?.prefix).toContain("travel.md");
  });
});

describe("opencodeContextNotice", () => {
  const path = "/data/opencode/context/abc-ses_1.json";
  const named = (key: string) => `the space “Notes” (${key})`;
  it("names the task whose record broke, and the owner's conversation otherwise, with the path once", () => {
    const task = String(opencodeContextNotice({ key: "task:s7", path, movedTo: undefined, reason: "the record cannot be read (EACCES)" }, named));
    expect(task).toContain("task s7");
    expect(task).not.toContain("your OpenCode conversation");
    expect(task.split(path)).toHaveLength(2);
    const moved = String(opencodeContextNotice({ key: "task:s7", path, movedTo: `${path}.broken-1`, reason: "the record is not valid: x" }, named));
    expect(moved).toContain("task s7");
    expect(moved.split(path)).toHaveLength(2);
    const owner = String(opencodeContextNotice({ key: OWNER, path, movedTo: undefined, reason: "the record cannot be read (EACCES)" }, named));
    expect(owner).toContain("your OpenCode conversation");
    expect(owner).not.toContain("task");
    expect(owner.split(path)).toHaveLength(2);
  });

  it("says an unreadable record was left as it is, not that it could not be moved", () => {
    const owner = String(opencodeContextNotice({ key: OWNER, path, movedTo: undefined, reason: "the record cannot be read (EMFILE)", unreadable: true }, named));
    expect(owner).toContain("could not read");
    expect(owner).toContain(`left the file (${path}) as it is`);
    expect(owner).not.toContain("move");
    const task = String(opencodeContextNotice({ key: "task:s7", path, movedTo: undefined, reason: "the record cannot be read (EMFILE)", unreadable: true }, named));
    expect(task).toContain("task s7");
    expect(task.split(path)).toHaveLength(2);
  });

  it("names a space whose record broke, by the name the web shows, never as the owner's own conversation", () => {
    for (const broken of [
      { key: "space:sp1", path, movedTo: undefined, reason: "the record cannot be read (EACCES)" },
      { key: "space:sp1", path, movedTo: `${path}.broken-1`, reason: "the record is not valid: x" },
      { key: "space:sp1", path, movedTo: undefined, reason: "the record cannot be read (EMFILE)", unreadable: true },
    ]) {
      const text = String(opencodeContextNotice(broken, named));
      expect(text).toContain("the space “Notes” (space:sp1)");
      expect(text).not.toContain("your OpenCode conversation");
      expect(text).not.toContain("task");
      expect(text.split(path)).toHaveLength(2);
    }
  });
});

describe("buildOpencodeRequest", () => {
  const hooks = (): OpencodeSessionHooks => ({
    onPromptContext: () => {}, isOwnAudienceTurn: () => true, scopedCallerKey: () => OWNER,
    backgroundLaunchDenial: () => null, spawnDenial: () => null,
  });
  const build = (model = { providerID: "openai", modelID: "gpt-test" } as { providerID: string; modelID: string; variant?: string }) =>
    buildOpencodeRequest(OWNER, model, hooks(), { tools: [note], barred: () => false });

  it("hands over the gates the Claude path installs for the key, in its order, the private-memory gate last", () => {
    const request = build();
    const claude = sessionToolGates(sessionHookArgs({ sessionKey: OWNER, ...hooks() }, { isGroup: false, pluginDirs: () => [] }));
    const names = request.prepare.gates().map((gate) => gate.name);
    expect(names).toEqual(claude.map((gate) => gate.name));
    expect(names.at(-1)).toBe(PRIVATE_MEMORY_GATE);
    expect(names).toEqual(expect.arrayContaining(["todo-store", "db", "memory-store"]));
    // Built once for the session, as the Claude hooks are.
    expect(request.prepare.gates()).toBe(request.prepare.gates());
  });

  it("gives the session OpenCode's own lcm_rollup and lcm_prune with a context to act on, and leaves every other tool", async () => {
    const claudeRollup = defineTool("lcm_rollup", "the Claude session's", { level: z.string() }, async () => ({ content: [{ type: "text", text: "claude" }] }));
    const without = buildOpencodeRequest(OWNER, { providerID: "openai", modelID: "gpt-test" }, hooks(), { tools: [note, claudeRollup], barred: () => false });
    expect(without.prepare.tools).toEqual([note, claudeRollup]);
    const withContext = buildOpencodeRequest(OWNER, { providerID: "openai", modelID: "gpt-test" }, hooks(), { tools: [note, claudeRollup], barred: () => false, context: () => undefined });
    expect(withContext.prepare.tools.map((tool) => tool.name)).toEqual(["note_add", "lcm_rollup"]);
    expect(withContext.prepare.tools[0]).toBe(note);
    const rollup = withContext.prepare.tools[1]!;
    expect((await rollup.handler({ level: "daily", summary: "x" }, {})).content[0]).toMatchObject({ type: "text", text: expect.stringContaining("no open conversation on OpenCode") });
  });

  it("hands a resume gate and a sub-session's prompt on to the session", () => {
    const model = { providerID: "openai", modelID: "gpt-test" };
    const names = (request: OpencodeSessionRequest) => request.prepare.gates().map((gate) => gate.name);
    expect(names(build())).not.toContain("resume");
    expect(names(buildOpencodeRequest(OWNER, model, { ...hooks(), resumeGate: () => null }, { tools: [note], barred: () => false }))).toContain("resume");
    const task = buildOpencodeRequest("task:s1", model, hooks(), { tools: [note], barred: () => false, subsession: { staticPrompt: "the task's own prompt", groupScope: false } });
    expect(task.prepare.systemPrompt().join("\n")).toContain("the task's own prompt");
  });

  it("withholds tool output only with the credential broker on", () => {
    expect(build().prepare.redactOutput).toBe(false);
    resetConfig({ credentialBroker: { enabled: true } } as never);
    expect(build().prepare.redactOutput).toBe(true);
  });

  it("refuses a model variant: nothing can ask OpenCode for one yet", () => {
    expect(() => build({ providerID: "openai", modelID: "gpt-test", variant: "high" })).toThrow("openai/gpt-test#high names a variant");
  });

  describe("for a turn that is barred from private memory (BARRED TURNS)", () => {
    const GROUP = "telegram:-100555";
    const audience = { own: true };
    const told: unknown[] = [];
    const turnHooks = (key: string): OpencodeSessionHooks => ({
      onPromptContext: (context) => { told.push(context); }, isOwnAudienceTurn: () => audience.own, scopedCallerKey: () => key,
      backgroundLaunchDenial: () => null, spawnDenial: () => null,
    });
    // What the Agent passes: `isPrivateMemoryBarred(key)`, true on every turn of a group.
    const barredBy = (key: string) => () => key === GROUP || !audience.own;
    const request = (key: string) => buildOpencodeRequest(key, { providerID: "openai", modelID: "gpt-test" }, turnHooks(key), { tools: [note], barred: barredBy(key) }).prepare;
    const text = (prepare: ReturnType<typeof request>) => prepare.systemPrompt().join("\n");
    beforeEach(() => { audience.own = true; told.length = 0; });

    it("a group's session: its own gates decide instead of a bar, with the group's prompt, no instruction files and no file tool outside the workspace", () => {
      audience.own = false;
      const prepare = request(GROUP);
      expect(prepare.barred()).toBe(false);
      expect(prepare.stripInstructions?.()).toBe(true);
      expect(prepare.outsideWorkspace).toBe(false);
      expect(text(prepare)).toContain(GROUP_PROMPT_MARK);
      // The list the Claude path installs for the group, the private-memory gate last.
      const claude = sessionToolGates(sessionHookArgs({ sessionKey: GROUP, ...turnHooks(GROUP) }, { isGroup: true, pluginDirs: () => [] }));
      expect(prepare.gates().map((gate) => gate.name)).toEqual(claude.map((gate) => gate.name));
      expect(prepare.gates().at(-1)!.name).toBe(PRIVATE_MEMORY_GATE);
      audience.own = true;
      expect(prepare.barred()).toBe(false);
      expect(prepare.stripInstructions?.()).toBe(true);
    });

    it("a group's session gets its Group Chat Context block from the hooks, and a session without one gets none", () => {
      const withGroup = buildOpencodeRequest(GROUP, { providerID: "openai", modelID: "gpt-test" }, { ...turnHooks(GROUP), group: { chatTitle: "Book club", participants: ["Ann", "Bo"], isPassive: true } }, { tools: [note], barred: barredBy(GROUP) }).prepare;
      expect(text(withGroup)).toContain("## Group Chat Context");
      expect(text(withGroup)).toContain('- Group title: "Book club"');
      expect(text(withGroup)).toContain("- Known participants: Ann, Bo");
      expect(text(withGroup)).toContain("Reply only when directly addressed or genuinely useful; otherwise reply `NO_REPLY`.");
      const mention = buildOpencodeRequest(GROUP, { providerID: "openai", modelID: "gpt-test" }, { ...turnHooks(GROUP), group: { isPassive: false } }, { tools: [note], barred: barredBy(GROUP) }).prepare;
      expect(text(mention)).toContain("**Listen mode: mention-required.**");
      expect(text(request(OWNER))).not.toContain("## Group Chat Context");
    });

    it("a groupFullAccess group's session: the owner's prompt, instruction files and files outside the workspace", () => {
      resetConfig({ groupFullAccess: [GROUP] });
      try {
        const prepare = request(GROUP);
        expect(prepare.outsideWorkspace).toBe(true);
        expect(prepare.stripInstructions?.()).toBe(false);
        expect(text(prepare)).not.toContain(GROUP_PROMPT_MARK);
      } finally {
        resetConfig();
      }
    });

    it("the owner's dm: session: the full prompt on the owner's turn, the shared one and no instruction files on any other, never barred, the prompt's lines told once", () => {
      const prepare = request(OWNER);
      expect(told).toHaveLength(1);
      expect(prepare.outsideWorkspace).toBe(true);
      const full = text(prepare);
      expect(full).not.toContain(SHARED_PROMPT_MARK);
      expect(prepare.stripInstructions?.()).toBe(false);
      audience.own = false;
      expect(prepare.barred()).toBe(false);
      expect(text(prepare)).toContain(SHARED_PROMPT_MARK);
      expect(text(prepare).replace(SHARED_PROMPT_MARK, "")).toBe(full);
      expect(prepare.stripInstructions?.()).toBe(true);
      audience.own = true;
      expect(text(prepare)).toBe(full);
      expect(told).toHaveLength(1);
    });

    it("a session with no shared variant (the owner's sub-session) stays barred on such a turn, with its one prompt", () => {
      const prepare = request("task:abc");
      const prompt = text(prepare);
      expect(prepare.barred()).toBe(false);
      audience.own = false;
      expect(prepare.barred()).toBe(true);
      expect(text(prepare)).toBe(prompt);
      expect(prepare.stripInstructions?.()).toBe(false);
      expect(prepare.outsideWorkspace).toBe(true);
    });
  });

  it("uses the session's own timeout and thinking settings, and Tomo's block rules", () => {
    resetConfig({ showThinking: true, liveSessionTimeoutMs: 1234 } as never);
    const request = build();
    expect(request.open.timeoutMs).toBe(1234);
    expect(request.open.showThinking).toBe(true);
    expect(request.open.prepareBlock({ type: "thinking", text: "hm" })).toEqual({ text: "💭 hm", outgoing: "💭 hm" });
    expect(request.open.prepareBlock({ type: "text", text: "  " })).toBeNull();
  });
});

describe("the registry file", () => {
  it("names the runtime on an OpenCode link only", async () => {
    const w = world();
    await ownerTurn(w);
    const w2 = world({ model: "claude-sonnet-5-5" });
    await ownerTurn(w2);
    const entryOf = (made: World) => (JSON.parse(readFileSync(join(made.dir, "_sessions.json"), "utf-8")) as { sessions: Array<Record<string, unknown>> }).sessions[0]!;
    expect(entryOf(w).runtime).toBe("opencode");
    expect(entryOf(w2)).not.toHaveProperty("runtime");
    expect(entryOf(w2)).not.toHaveProperty("parked");
  });
});

describe("the hand-off when the conversation changes runtime", () => {
  /**
   * One turn as the turn runner runs it: the owner's message is in the
   * transcript before the turn, the reply after it, and the hand-off is
   * settled by how the turn ended (`told`: ran to its result, not stopped, not
   * cut by shutdown). Returns the text the session was sent.
   */
  async function chatTurn(w: World, text: string, opts: { told?: boolean; withTicketSlot?: boolean; steer?: boolean } = {}): Promise<{ sent: string; ticket: HandoffTicket | undefined }> {
    const told = opts.told ?? true;
    const record = { role: "user" as const, content: text, channel: "telegram", senderName: "Owner", timestamp: Date.now() } as SessionMessage;
    w.store.append(OWNER, record);
    let ticket: HandoffTicket | undefined;
    const claudeBefore = w.claudeSent.length;
    const opencodeBefore = w.prompts().length;
    const done = w.manager.runWithRetry({ key: OWNER, prompt: `[stamp] ${text}`, ...(opts.steer ? { steer: true } : {}),
      ...(opts.withTicketSlot === false ? {} : { onHandoff: (t: HandoffTicket) => { ticket = t; }, transcriptSeqs: [record.seq!] }) });
    let settled = false;
    done.then(() => { settled = true; }, () => { settled = true; });
    await tick();
    if (!settled && w.prompts().length > opencodeBefore) await w.answer();
    const reply = await done;
    // As the turn runner records them: the reply, or the error the owner was shown.
    w.store.append(OWNER, { role: "assistant", content: told ? reply : "[error] the turn did not complete", channel: "telegram", timestamp: Date.now() });
    if (ticket) w.manager.links.settleHandoff(ticket, told);
    const sent = w.claudeSent.length > claudeBefore ? w.claudeSent.at(-1)! : w.prompts().at(-1)!.text;
    return { sent, ticket };
  }

  const HANDOFF = /^<tomo-event type="runtime" name="handoff" [^>]*>\n([\s\S]*?)\n<\/tomo-event>\n\n/;
  /** The hand-off at the head of a prompt, or undefined. */
  const handoffOf = (sent: string): string | undefined => HANDOFF.exec(sent)?.[1];

  function switchTo(w: World, model: { value: string | undefined }, to: string | undefined): void {
    model.value = to;
    w.manager.closeToResume(OWNER);
  }

  it("Claude → OpenCode → Claude: each side is handed what it did not see, and the Claude conversation set aside is resumed", async () => {
    const model = { value: "claude-sonnet-5-5" as string | undefined };
    const w = world({ deps: { getModelOverride: () => model.value } });
    // No switch: the prompt goes as it is.
    expect((await chatTurn(w, "I live in Lisbon")).sent).toBe("[stamp] I live in Lisbon");
    expect((await chatTurn(w, "my cat is Miso")).sent).toBe("[stamp] my cat is Miso");
    const claudeId = w.store.getSdkSessionId(OWNER)!;

    switchTo(w, model, GPT);
    const first = await chatTurn(w, "what did I tell you?");
    const toOpencode = handoffOf(first.sent)!;
    expect(toOpencode).toContain("Owner: I live in Lisbon");
    expect(toOpencode).toContain("Owner: my cat is Miso");
    expect(toOpencode).toContain("You: claude says hi");
    // The turn's own message is the prompt's, not the hand-off's.
    expect(toOpencode).not.toContain("what did I tell you?");
    expect(first.sent.endsWith("\n\n[stamp] what did I tell you?")).toBe(true);
    // Told once: the next turn on OpenCode gets its prompt as it is.
    expect((await chatTurn(w, "my bike is blue")).sent).toBe("[stamp] my bike is blue");

    switchTo(w, model, "claude-sonnet-5-5");
    const back = await chatTurn(w, "and the bike?");
    expect(w.claudeOpens.at(-1)!.resumeId).toBe(claudeId);
    const toClaude = handoffOf(back.sent)!;
    // Only the stretch the Claude conversation was away for.
    expect(toClaude).toContain("Owner: what did I tell you?");
    expect(toClaude).toContain("Owner: my bike is blue");
    expect(toClaude).toContain("You: from opencode");
    expect(toClaude).not.toContain("Lisbon");
    expect(toClaude).not.toContain("Miso");
    expect(toClaude).not.toContain("and the bike?");
    expect((await chatTurn(w, "thanks")).sent).toBe("[stamp] thanks");

    // And to OpenCode again: only what was said on Claude since it left.
    switchTo(w, model, GPT);
    const again = handoffOf((await chatTurn(w, "hello again")).sent)!;
    expect(w.host.calls.filter(([name]) => name === "sessions.create")).toHaveLength(1);
    expect(again).toContain("Owner: and the bike?");
    expect(again).toContain("Owner: thanks");
    expect(again).not.toContain("my bike is blue");
    expect(again).not.toContain("Lisbon");
  });

  it("a turn carrying a hand-off whose Claude CLI dies after a tool call: the retry's note leads, then the hand-off again, then the prompt [R1]", async () => {
    const model = { value: "claude-sonnet-5-5" as string | undefined };
    const w = world({ deps: { getModelOverride: () => model.value } });
    await chatTurn(w, "I live in Lisbon");
    switchTo(w, model, GPT);
    await chatTurn(w, "what did I tell you?");
    switchTo(w, model, "claude-sonnet-5-5");
    dieAfterToolNextClaudeSend = true;
    const before = w.claudeSent.length;
    const back = await chatTurn(w, "and the bike?");
    const [dead, retry] = w.claudeSent.slice(before);
    expect(handoffOf(dead!)).toContain("Owner: what did I tell you?");
    expect(dead!.endsWith("\n\n[stamp] and the bike?")).toBe(true);
    // The retry: the note first, then the dead attempt's prompt as it went (hand-off and all).
    expect(back.sent).toBe(retry);
    const RETRY = /^<tomo-event type="retry" [^>]*>\n[\s\S]*?\n<\/tomo-event>\n\n/;
    const note = RETRY.exec(retry!)?.[0];
    expect(note).toContain(`1. Tool "Bash"`);
    expect(retry!.slice(note!.length)).toBe(dead);
  });

  it("stays owed when the turn that carried it did not complete, and the next turn hands over the stretch anew", async () => {
    const model = { value: "claude-sonnet-5-5" as string | undefined };
    const w = world({ deps: { getModelOverride: () => model.value } });
    await chatTurn(w, "I live in Lisbon");
    switchTo(w, model, GPT);
    const failed = await chatTurn(w, "first try", { told: false });
    expect(failed.ticket).toBeDefined();
    expect(handoffOf(failed.sent)).toContain("Lisbon");
    const next = await chatTurn(w, "second try");
    const retold = handoffOf(next.sent)!;
    expect(retold).toContain("Lisbon");
    // The failed turn ran on OpenCode itself: not part of what it is told.
    expect(retold).not.toContain("first try");
    expect((await chatTurn(w, "third")).sent).toBe("[stamp] third");
  });

  it("a session left before it took its hand-off is set aside with only what it had seen", async () => {
    const model = { value: "claude-sonnet-5-5" as string | undefined };
    const w = world({ deps: { getModelOverride: () => model.value } });
    await chatTurn(w, "on claude, once");
    switchTo(w, model, GPT);
    await chatTurn(w, "on opencode, once");
    switchTo(w, model, "claude-sonnet-5-5");
    // The Claude turn fails: the hand-off to Claude stays owed...
    await chatTurn(w, "claude fails", { told: false });
    // ...and the owner goes back to OpenCode, which is told from where it was set aside.
    switchTo(w, model, GPT);
    expect(handoffOf((await chatTurn(w, "on opencode again")).sent)).toContain("claude fails");
    switchTo(w, model, "claude-sonnet-5-5");
    // Claude never took its hand-off: it is told from what it had seen before the first switch.
    const toClaude = handoffOf((await chatTurn(w, "on claude again")).sent)!;
    expect(toClaude).toContain("Owner: on opencode, once");
    expect(toClaude).toContain("Owner: on opencode again");
    expect(toClaude).not.toContain("on claude, once");
  });

  it("hands the stretch back to a conversation coming back from where it was set aside, when the other side never linked a session", async () => {
    const model = { value: GPT as string | undefined };
    let claudeDown = false;
    const w = world({ deps: { getModelOverride: () => model.value }, claudeFails: () => claudeDown });
    await chatTurn(w, "on opencode");
    claudeDown = true;
    switchTo(w, model, "claude-sonnet-5-5");
    // The message is in the transcript; the Claude session never started, so it has no link.
    await expect(chatTurn(w, "my bike is blue", { told: false })).rejects.toThrow("Claude did not start");
    w.store.append(OWNER, { role: "assistant", content: "[error] Claude did not start", channel: "telegram", timestamp: Date.now() });
    expect(w.store.getSessionLink(OWNER)).toBeUndefined();
    expect(parkedLink(registry(w)!, "opencode")).toBeDefined();
    switchTo(w, model, GPT);
    const back = await chatTurn(w, "what did I just tell you?");
    expect(back.sent.endsWith("[stamp] what did I just tell you?")).toBe(true);
    const handed = handoffOf(back.sent)!;
    expect(handed).toContain("Owner: my bike is blue");
    expect(handed).not.toContain("on opencode");
  });

  it("is never put ahead of a turn that is not the session's own audience, and waits for the owner's next one", async () => {
    const model = { value: GPT as string | undefined };
    const w = world({ deps: { getModelOverride: () => model.value } });
    await chatTurn(w, "on opencode");
    switchTo(w, model, "claude-sonnet-5-5");
    w.ownAudience.value = false;
    const foreign = await chatTurn(w, "a group speaks");
    expect(foreign.sent).toBe("[stamp] a group speaks");
    expect(foreign.ticket).toBeUndefined();
    w.ownAudience.value = true;
    expect(handoffOf((await chatTurn(w, "the owner again")).sent)).toContain("on opencode");
  });

  it("is not put ahead of a prompt whose sender cannot settle it, and stays owed", async () => {
    const model = { value: GPT as string | undefined };
    const w = world({ deps: { getModelOverride: () => model.value } });
    await chatTurn(w, "on opencode");
    switchTo(w, model, "claude-sonnet-5-5");
    expect((await chatTurn(w, "housekeeping", { withTicketSlot: false })).sent).toBe("[stamp] housekeeping");
    expect(handoffOf((await chatTurn(w, "owner")).sent)).toContain("on opencode");
  });

  it("is not put ahead of a steer, nor of a turn on a session with the shared prompt", async () => {
    const model = { value: GPT as string | undefined };
    let shared = false;
    const w = world({ deps: { getModelOverride: () => model.value, promptVariant: () => ({ shared, required: false }) } });
    await chatTurn(w, "on opencode");
    switchTo(w, model, "claude-sonnet-5-5");
    expect((await chatTurn(w, "steered in", { steer: true })).sent).toBe("[stamp] steered in");
    w.manager.closeToResume(OWNER);
    shared = true;
    const onShared = await chatTurn(w, "owner, while a group is in");
    expect(onShared.sent).toBe("[stamp] owner, while a group is in");
    expect(onShared.ticket).toBeUndefined();
    shared = false;
    w.manager.closeToResume(OWNER);
    expect(handoffOf((await chatTurn(w, "owner alone")).sent)).toContain("on opencode");
  });

  it("is dropped by /new", async () => {
    const model = { value: GPT as string | undefined };
    const w = world({ deps: { getModelOverride: () => model.value } });
    await chatTurn(w, "on opencode");
    switchTo(w, model, "claude-sonnet-5-5");
    // Owed: the turn on Claude did not complete.
    expect(handoffOf((await chatTurn(w, "on claude", { told: false })).sent)).toContain("on opencode");
    // /new, as the command does it: the session closed and the link cleared.
    w.manager.closeForNewSession(OWNER);
    w.store.clearSdkSessionId(OWNER);
    expect((await chatTurn(w, "fresh start")).sent).toBe("[stamp] fresh start");
  });

  it("with the switch off nothing is handed over, also to a key coming back from OpenCode", async () => {
    let enabled = true;
    const model = { value: GPT as string | undefined };
    const w = world({ deps: { getModelOverride: () => model.value }, opencodeDeps: { enabled: () => enabled } });
    await chatTurn(w, "on opencode");
    enabled = false;
    switchTo(w, model, GPT);
    const back = await chatTurn(w, "switch is off");
    expect(w.store.getSessionLink(OWNER)?.runtime).toBe("claude");
    expect(back.sent).toBe("[stamp] switch is off");
    expect(back.ticket).toBeUndefined();
    // And nothing is recorded as owed, for when it is turned on again.
    expect(w.store.owedHandoff(OWNER)).toBeUndefined();
  });

  it("with the switch turned off after a switch, the hand-off still owed is not put ahead of any prompt", async () => {
    let enabled = true;
    const model = { value: GPT as string | undefined };
    const w = world({ deps: { getModelOverride: () => model.value }, opencodeDeps: { enabled: () => enabled } });
    await chatTurn(w, "on opencode");
    switchTo(w, model, "claude-sonnet-5-5");
    await chatTurn(w, "failed on claude", { told: false });
    expect(w.store.owedHandoff(OWNER)).toMatchObject({ runtime: "claude" });
    enabled = false;
    expect((await chatTurn(w, "switch is off")).sent).toBe("[stamp] switch is off");
  });

  it("after /new, a first switch hands over only what was said since", async () => {
    const model = { value: "claude-sonnet-5-5" as string | undefined };
    const w = world({ deps: { getModelOverride: () => model.value } });
    await chatTurn(w, "before new, one");
    await chatTurn(w, "before new, two");
    // /new as the command does it with the OpenCode runtime on.
    w.manager.closeForNewSession(OWNER);
    w.store.clearSdkSessionId(OWNER);
    w.store.markConversationStart(OWNER);
    await chatTurn(w, "after new");
    // The Claude conversation is replaced meanwhile (one that was gone): still the same conversation.
    w.store.clearSdkSessionId(OWNER);
    w.manager.closeToResume(OWNER);
    await chatTurn(w, "after the replaced link");
    switchTo(w, model, GPT);
    const handed = handoffOf((await chatTurn(w, "on opencode")).sent)!;
    expect(handed).toContain("Owner: after new");
    expect(handed).toContain("Owner: after the replaced link");
    expect(handed).not.toContain("before new");
  });

  it("does not tell the session what it took part in itself after the switch (a group's turn it answered meanwhile)", async () => {
    const model = { value: GPT as string | undefined };
    const w = world({ deps: { getModelOverride: () => model.value } });
    await chatTurn(w, "on opencode");
    switchTo(w, model, "claude-sonnet-5-5");
    // The switching turn is a group's: Claude answers it without the hand-off.
    w.ownAudience.value = false;
    expect((await chatTurn(w, "[group \"x\"] mallory: hello")).ticket).toBeUndefined();
    w.ownAudience.value = true;
    const handed = handoffOf((await chatTurn(w, "owner")).sent)!;
    expect(handed).toContain("Owner: on opencode");
    expect(handed).not.toContain("mallory");
    expect(handed).not.toContain("claude says hi");
  });

  it("is still owed after a restart, and once told it is told no more, after another one", async () => {
    const model = { value: GPT as string | undefined };
    const w = world({ deps: { getModelOverride: () => model.value } });
    await chatTurn(w, "on opencode");
    switchTo(w, model, "claude-sonnet-5-5");
    // Cut by the restart: not told.
    expect(handoffOf((await chatTurn(w, "cut short", { told: false })).sent)).toContain("on opencode");
    expect(w.store.owedHandoff(OWNER)).toMatchObject({ runtime: "claude" });
    await w.restart();
    expect(handoffOf((await chatTurn(w, "after the restart")).sent)).toContain("on opencode");
    expect(w.store.owedHandoff(OWNER)).toBeUndefined();
    await w.restart();
    expect((await chatTurn(w, "and again")).sent).toBe("[stamp] and again");
  });

  it("a switch whose registry write failed at publish still hands over, and the session set aside keeps the seq it had seen", async () => {
    const model = { value: "claude-sonnet-5-5" as string | undefined };
    const w = world({ deps: { getModelOverride: () => model.value } });
    let failures = 1;
    w.deps.opencode!.switchRuntimeLink = (key, to, seenSeq, startId, handoff) => {
      if (to === "opencode" && failures-- > 0) throw new Error("registry is locked");
      return w.store.switchRuntimeLink(key, to, seenSeq, startId, handoff);
    };
    await chatTurn(w, "on claude");
    const claudeSeen = w.store.get(OWNER).messages.at(-1)!.seq!;
    switchTo(w, model, GPT);
    expect(handoffOf((await chatTurn(w, "first on opencode")).sent)).toContain("Owner: on claude");
    // Written since, as it was decided at the switch, and told already.
    await chatTurn(w, "second on opencode");
    expect(w.store.getSessionLink(OWNER)?.runtime).toBe("opencode");
    expect(w.store.parkedSeenSeq(OWNER, "claude")).toBe(claudeSeen);
    expect(w.prompts().at(-1)!.text).toBe("[stamp] second on opencode");
    switchTo(w, model, "claude-sonnet-5-5");
    const back = handoffOf((await chatTurn(w, "back")).sent)!;
    expect(back).toContain("Owner: first on opencode");
    expect(back).not.toContain("Owner: on claude");
  });

  it("with the switch's registry write still held, the switching turn's input that reached the session is not told again", async () => {
    const model = { value: "claude-sonnet-5-5" as string | undefined };
    const w = world({ deps: { getModelOverride: () => model.value } });
    let failing = true;
    w.deps.opencode!.switchRuntimeLink = (key, to, seenSeq, startId, handoff) => {
      if (to === "opencode" && failing) throw new Error("registry is locked");
      return w.store.switchRuntimeLink(key, to, seenSeq, startId, handoff);
    };
    await chatTurn(w, "on claude");
    switchTo(w, model, GPT);
    expect(handoffOf((await chatTurn(w, "first on opencode", { told: false })).sent)).toContain("on claude");
    failing = false;
    const handed = handoffOf((await chatTurn(w, "second on opencode", { told: false })).sent)!;
    expect(handed).toContain("Owner: on claude");
    expect(handed).not.toContain("first on opencode");
    // The held switch is written by now, with what it left out.
    expect(w.store.owedHandoff(OWNER)?.skip).toHaveLength(1);
    const third = handoffOf((await chatTurn(w, "third on opencode")).sent)!;
    expect(third).toContain("Owner: on claude");
    expect(third).not.toContain("first on opencode");
  });

  it("with the switch's write still held, both the queued steer and the switching turn's input stay left out", async () => {
    const model = { value: "claude-sonnet-5-5" as string | undefined };
    const w = world({ deps: { getModelOverride: () => model.value } });
    let failing = true;
    w.deps.opencode!.switchRuntimeLink = (key, to, seenSeq, startId, handoff) => {
      if (to === "opencode" && failing) throw new Error("registry is locked");
      return w.store.switchRuntimeLink(key, to, seenSeq, startId, handoff);
    };
    await chatTurn(w, "on claude");
    const say = (role: "user" | "assistant", content: string): number => {
      const record = { role, content, channel: "telegram", timestamp: Date.now() } as SessionMessage;
      w.store.append(OWNER, record);
      return record.seq!;
    };
    const first = say("user", "first steer");
    say("user", "second steer");
    say("assistant", "the reply both missed");
    switchTo(w, model, GPT);
    let ticket: HandoffTicket | undefined;
    const done = w.manager.runWithRetry({ key: OWNER, prompt: "first steer", onHandoff: (t) => { ticket = t; }, transcriptSeqs: [first] });
    await w.answer();
    await done;
    w.store.append(OWNER, { role: "assistant", content: "[error] the turn did not complete", channel: "telegram", timestamp: Date.now() });
    w.manager.links.settleHandoff(ticket!, false);
    failing = false;
    const handed = handoffOf((await chatTurn(w, "owner again")).sent)!;
    expect(handed).toContain("You: the reply both missed");
    expect(handed).not.toContain("second steer");
    expect(handed).not.toContain("first steer");
  });

  it("/new drops a hand-off held with a switch whose write has not landed yet", async () => {
    const model = { value: "claude-sonnet-5-5" as string | undefined };
    const w = world({ deps: { getModelOverride: () => model.value } });
    const failing = true;
    w.deps.opencode!.switchRuntimeLink = (key, to, seenSeq, startId, handoff) => {
      if (to === "opencode" && failing) throw new Error("registry is locked");
      return w.store.switchRuntimeLink(key, to, seenSeq, startId, handoff);
    };
    await chatTurn(w, "on claude");
    switchTo(w, model, GPT);
    expect(handoffOf((await chatTurn(w, "first on opencode", { told: false })).sent)).toContain("on claude");
    w.manager.closeForNewSession(OWNER);
    w.store.clearSdkSessionId(OWNER);
    // The registry still refuses the link: the new conversation's session runs unlinked, and owes nothing.
    expect((await chatTurn(w, "fresh start")).sent).toBe("[stamp] fresh start");
  });

  it("does not tell a turn its own input when it was written before the last reply (a steer sent back to the queue)", async () => {
    const model = { value: GPT as string | undefined };
    const w = world({ deps: { getModelOverride: () => model.value } });
    await chatTurn(w, "on opencode");
    // Written while a turn ran, declined as a steer, and queued as its own turn behind the reply.
    const steer = { role: "user", content: "late steer", channel: "telegram", timestamp: Date.now() } as SessionMessage;
    w.store.append(OWNER, steer);
    w.store.append(OWNER, { role: "assistant", content: "the reply before it", channel: "telegram", timestamp: Date.now() });
    switchTo(w, model, "claude-sonnet-5-5");
    await w.manager.runWithRetry({ key: OWNER, prompt: "late steer", onHandoff: () => {}, transcriptSeqs: [steer.seq!] });
    const handed = handoffOf(w.claudeSent.at(-1)!)!;
    expect(handed).toContain("the reply before it");
    expect(handed).not.toContain("late steer");
  });

  it("a first switch hands over the last turns before the switching one, which is not counted among them", async () => {
    const model = { value: "claude-sonnet-5-5" as string | undefined };
    const w = world({ deps: { getModelOverride: () => model.value } });
    for (let i = 1; i <= 9; i++) await chatTurn(w, `turn ${i}.`);
    switchTo(w, model, GPT);
    const handed = handoffOf((await chatTurn(w, "on opencode")).sent)!;
    expect(handed).toContain("Owner: turn 2.");
    expect(handed).toContain("Owner: turn 9.");
    expect(handed).not.toContain("turn 1.");
  });

  it("a later turn that takes the hand-off is not told its own input, already written when the switch was made", async () => {
    const model = { value: GPT as string | undefined };
    const w = world({ deps: { getModelOverride: () => model.value } });
    await chatTurn(w, "on opencode");
    switchTo(w, model, "claude-sonnet-5-5");
    // Two messages queued as two turns, both written before the first one switches.
    const say = (content: string): number => {
      const record = { role: "user", content, channel: "telegram", timestamp: Date.now() } as SessionMessage;
      w.store.append(OWNER, record);
      return record.seq!;
    };
    const first = say("first queued");
    const second = say("second queued");
    let ticket: HandoffTicket | undefined;
    await w.manager.runWithRetry({ key: OWNER, prompt: "first queued", onHandoff: (t) => { ticket = t; }, transcriptSeqs: [first] });
    w.store.append(OWNER, { role: "assistant", content: "[error] the turn did not complete", channel: "telegram", timestamp: Date.now() });
    w.manager.links.settleHandoff(ticket!, false);
    await w.manager.runWithRetry({ key: OWNER, prompt: "second queued", onHandoff: () => {}, transcriptSeqs: [second] });
    const handed = handoffOf(w.claudeSent.at(-1)!)!;
    expect(handed).toContain("Owner: on opencode");
    expect(handed).not.toContain("second queued");
    expect(handed).not.toContain("first queued");
  });

  it("the switching turn's input is left out of a later hand-off only once its prompt reached the session", async () => {
    const model = { value: GPT as string | undefined };
    const w = world({ deps: { getModelOverride: () => model.value } });
    await chatTurn(w, "on opencode");
    switchTo(w, model, "claude-sonnet-5-5");
    const record = { role: "user", content: "never reached claude", channel: "telegram", timestamp: Date.now() } as SessionMessage;
    w.store.append(OWNER, record);
    let ticket: HandoffTicket | undefined;
    refuseNextClaudeSend = true;
    await expect(w.manager.runWithRetry({ key: OWNER, prompt: "never reached claude", onHandoff: (t) => { ticket = t; }, transcriptSeqs: [record.seq!] })).rejects.toThrow("refused");
    w.store.append(OWNER, { role: "assistant", content: "[error] refused", channel: "telegram", timestamp: Date.now() });
    w.manager.links.settleHandoff(ticket!, false);
    expect(w.store.owedHandoff(OWNER)).not.toHaveProperty("skip");
    const handed = handoffOf((await chatTurn(w, "again")).sent)!;
    expect(handed).toContain("Owner: never reached claude");
    expect(handed).toContain("Owner: on opencode");
  });

  it("the first of two inputs queued before the switch is not handed the second, which its own turn carries", async () => {
    const model = { value: GPT as string | undefined };
    const w = world({ deps: { getModelOverride: () => model.value } });
    await chatTurn(w, "on opencode");
    switchTo(w, model, "claude-sonnet-5-5");
    const say = (content: string): number => {
      const record = { role: "user", content, channel: "telegram", timestamp: Date.now() } as SessionMessage;
      w.store.append(OWNER, record);
      return record.seq!;
    };
    const first = say("first queued");
    const second = say("second queued");
    let ticket: HandoffTicket | undefined;
    await w.manager.runWithRetry({ key: OWNER, prompt: "first queued", onHandoff: (t) => { ticket = t; }, transcriptSeqs: [first] });
    const handed = handoffOf(w.claudeSent.at(-1)!)!;
    expect(handed).toContain("Owner: on opencode");
    expect(handed).not.toContain("second queued");
    w.store.append(OWNER, { role: "assistant", content: "claude answers the first", channel: "telegram", timestamp: Date.now() });
    w.manager.links.settleHandoff(ticket!, true);
    await w.manager.runWithRetry({ key: OWNER, prompt: "second queued", onHandoff: () => {}, transcriptSeqs: [second] });
    expect(w.claudeSent.at(-1)).toBe("second queued");
  });

  it("a hand-off holding only the turn's own input is settled once that prompt reached the session, not before", async () => {
    let owed: OwedHandoff | undefined;
    const settled: OwedHandoff[] = [];
    const w = world({ model: "claude-sonnet-5-5", opencodeDeps: { owedHandoff: () => owed, settleHandoff: (_key, told) => { settled.push(told); owed = undefined; } } });
    await chatTurn(w, "earlier");
    const record = { role: "user", content: "only this", channel: "telegram", timestamp: Date.now() } as SessionMessage;
    w.store.append(OWNER, record);
    owed = { runtime: "claude", sinceSeq: record.seq! - 1, untilSeq: record.seq! };
    refuseNextClaudeSend = true;
    await expect(w.manager.runWithRetry({ key: OWNER, prompt: "only this", onHandoff: () => {}, transcriptSeqs: [record.seq!] })).rejects.toThrow("refused");
    expect(settled).toEqual([]);
    // Sent this time: nothing to put ahead of it, and settled at hand-over.
    await w.manager.runWithRetry({ key: OWNER, prompt: "only this", onHandoff: () => {}, transcriptSeqs: [record.seq!] });
    expect(w.claudeSent.at(-1)).toBe("only this");
    expect(settled).toHaveLength(1);
  });

  it("the first of two steers declined behind one reply is not handed the second, which its own turn carries", async () => {
    const model = { value: GPT as string | undefined };
    const w = world({ deps: { getModelOverride: () => model.value } });
    await chatTurn(w, "on opencode");
    const say = (role: "user" | "assistant", content: string): number => {
      const record = { role, content, channel: "telegram", timestamp: Date.now() } as SessionMessage;
      w.store.append(OWNER, record);
      return record.seq!;
    };
    const first = say("user", "first steer");
    say("user", "second steer");
    say("assistant", "the reply both missed");
    switchTo(w, model, "claude-sonnet-5-5");
    let ticket: HandoffTicket | undefined;
    await w.manager.runWithRetry({ key: OWNER, prompt: "first steer", onHandoff: (t) => { ticket = t; }, transcriptSeqs: [first] });
    const handed = handoffOf(w.claudeSent.at(-1)!)!;
    expect(handed).toContain("You: the reply both missed");
    expect(handed).not.toContain("second steer");
    expect(handed).not.toContain("first steer");
    // Not told, so read again from the registry by the next turn: still left out.
    w.store.append(OWNER, { role: "assistant", content: "[error] the turn did not complete", channel: "telegram", timestamp: Date.now() });
    w.manager.links.settleHandoff(ticket!, false);
    const again = handoffOf((await chatTurn(w, "owner again")).sent)!;
    expect(again).toContain("You: the reply both missed");
    expect(again).not.toContain("second steer");
  });

  it("an unreadable transcript is not taken for one with nothing to tell: no hand-off this turn, and it stays owed", async () => {
    const model = { value: GPT as string | undefined };
    const w = world({ deps: { getModelOverride: () => model.value } });
    let unreadable = true;
    w.deps.opencode!.transcriptRange = (key, fromSeq, toSeq, limit) => {
      const read = w.store.readTranscriptRange(key, fromSeq, toSeq, limit);
      // What could be read, and an archive that could not.
      return unreadable ? { records: read.records.slice(-1), complete: false } : read;
    };
    await chatTurn(w, "on opencode, one");
    await chatTurn(w, "on opencode, two");
    switchTo(w, model, "claude-sonnet-5-5");
    const first = await chatTurn(w, "on claude");
    expect(first.sent).toBe("[stamp] on claude");
    expect(first.ticket).toBeUndefined();
    expect(w.store.owedHandoff(OWNER)).toMatchObject({ runtime: "claude" });
    unreadable = false;
    const handed = handoffOf((await chatTurn(w, "on claude, again")).sent)!;
    expect(handed).toContain("Owner: on opencode, one");
    expect(handed).toContain("Owner: on opencode, two");
    expect(w.store.owedHandoff(OWNER)).toBeUndefined();
  });

  it("hands over a human record no reply followed (a watch turn that stayed silent), and the side that ran it is not told it again", async () => {
    const model = { value: "claude-sonnet-5-5" as string | undefined };
    const w = world({ deps: { getModelOverride: () => model.value } });
    await chatTurn(w, "on claude");
    w.store.append(OWNER, { role: "user", content: "a watch Claude ran and stayed silent on", channel: "telegram", timestamp: Date.now() } as SessionMessage);
    switchTo(w, model, GPT);
    expect(handoffOf((await chatTurn(w, "on opencode")).sent)).toContain("Owner: a watch Claude ran and stayed silent on");
    switchTo(w, model, "claude-sonnet-5-5");
    const back = handoffOf((await chatTurn(w, "back on claude")).sent)!;
    expect(back).toContain("Owner: on opencode");
    expect(back).not.toContain("a watch Claude ran");
  });

  it("a steer sent back to the queue never reached the session set aside: a switch back hands it over", async () => {
    const model = { value: GPT as string | undefined };
    const w = world({ deps: { getModelOverride: () => model.value } });
    await chatTurn(w, "on opencode");
    // Written while OpenCode's turn ran, declined as a steer, and queued as its own turn behind the reply.
    const steer = { role: "user", content: "late steer", channel: "telegram", timestamp: Date.now() } as SessionMessage;
    w.store.append(OWNER, steer);
    w.store.append(OWNER, { role: "assistant", content: "the reply before it", channel: "telegram", timestamp: Date.now() });
    switchTo(w, model, "claude-sonnet-5-5");
    let ticket: HandoffTicket | undefined;
    await w.manager.runWithRetry({ key: OWNER, prompt: "late steer", onHandoff: (t) => { ticket = t; }, transcriptSeqs: [steer.seq!] });
    w.store.append(OWNER, { role: "assistant", content: "claude answers the steer", channel: "telegram", timestamp: Date.now() });
    w.manager.links.settleHandoff(ticket!, true);
    switchTo(w, model, GPT);
    const back = handoffOf((await chatTurn(w, "back on opencode")).sent)!;
    expect(back).toContain("Owner: late steer");
    expect(back).toContain("You: claude answers the steer");
  });

  it("a hand-off taken by a turn still in flight is given anew once a switch replaced it", async () => {
    const model = { value: GPT as string | undefined };
    const w = world({ deps: { getModelOverride: () => model.value } });
    await chatTurn(w, "on opencode");
    switchTo(w, model, "claude-sonnet-5-5");
    let first: HandoffTicket | undefined;
    await w.manager.runWithRetry({ key: OWNER, prompt: "one", onHandoff: (t) => { first = t; } });
    expect(handoffOf(w.claudeSent.at(-1)!)).toContain("on opencode");
    w.store.append(OWNER, { role: "assistant", content: "claude replied to one", channel: "telegram", timestamp: Date.now() });
    // Still in flight (not settled) when the owner goes back to OpenCode.
    switchTo(w, model, GPT);
    const next = await chatTurn(w, "back on opencode");
    expect(handoffOf(next.sent)).toContain("You: claude replied to one");
    expect(w.store.owedHandoff(OWNER)).toBeUndefined();
    // The old ticket settles nothing any more.
    w.manager.links.settleHandoff(first!, true);
    expect(w.store.owedHandoff(OWNER)).toBeUndefined();
  });

  it("drops a hand-off owed for longer than a week instead of telling it", async () => {
    const model = { value: GPT as string | undefined };
    const w = world({ deps: { getModelOverride: () => model.value } });
    await chatTurn(w, "on opencode");
    switchTo(w, model, "claude-sonnet-5-5");
    await chatTurn(w, "on claude", { told: false });
    expect(w.store.owedHandoff(OWNER)).toMatchObject({ runtime: "claude" });
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 6 * 24 * 60 * 60 * 1000);
    try {
      // Six days on: still told.
      expect(handoffOf((await chatTurn(w, "six days on", { told: false })).sent)).toContain("on opencode");
      clock.mockReturnValue(now + 8 * 24 * 60 * 60 * 1000);
      expect((await chatTurn(w, "eight days on")).sent).toBe("[stamp] eight days on");
      expect(w.store.owedHandoff(OWNER)).toBeUndefined();
    } finally {
      clock.mockRestore();
    }
  });

  it("reads the stretch from the transcript, not only the tail held in memory", async () => {
    const model = { value: GPT as string | undefined };
    let tailOnly = false;
    const w = world({ deps: { getModelOverride: () => model.value } });
    w.deps.getSessionMessages = (key) => tailOnly ? w.store.get(key).messages.slice(-2) : w.store.get(key).messages;
    await chatTurn(w, "on opencode, one");
    await chatTurn(w, "on opencode, two");
    switchTo(w, model, "claude-sonnet-5-5");
    tailOnly = true;
    const handed = handoffOf((await chatTurn(w, "on claude")).sent)!;
    expect(handed).toContain("on opencode, one");
    expect(handed).not.toContain("(earlier messages left out)");
  });

  it("a hand-off the prompt that last reached a session did not carry stays owed, even when the turn completed", async () => {
    const model = { value: GPT as string | undefined };
    const w = world({ deps: { getModelOverride: () => model.value } });
    await chatTurn(w, "on opencode");
    switchTo(w, model, "claude-sonnet-5-5");
    const session = await w.manager.getOrCreateLiveSession(OWNER);
    // The first attempt dies with the session; by the retry the turn is no longer the owner's own.
    vi.spyOn(session, "send").mockImplementationOnce(async () => { w.ownAudience.value = false; throw new Error("Session is closed"); });
    const turn = await chatTurn(w, "first");
    expect(turn.ticket).toBeDefined();
    expect(turn.sent).toBe("[stamp] first");
    w.ownAudience.value = true;
    expect(handoffOf((await chatTurn(w, "second")).sent)).toContain("on opencode");
  });

  it("goes ahead of one request at a time: another while it is in flight gets none", async () => {
    const model = { value: GPT as string | undefined };
    const w = world({ deps: { getModelOverride: () => model.value } });
    await chatTurn(w, "on opencode");
    switchTo(w, model, "claude-sonnet-5-5");
    let first: HandoffTicket | undefined;
    await w.manager.runWithRetry({ key: OWNER, prompt: "one", onHandoff: (t) => { first = t; } });
    expect(handoffOf(w.claudeSent.at(-1)!)).toContain("on opencode");
    // Not settled yet.
    expect((await chatTurn(w, "two")).sent).toBe("[stamp] two");
    w.manager.links.settleHandoff(first!, false);
    expect(handoffOf((await chatTurn(w, "three")).sent)).toContain("on opencode");
  });

  it("is never put ahead of a prompt to a session of another runtime than it is owed to", async () => {
    const w = world({ model: "claude-sonnet-5-5", opencodeDeps: { owedHandoff: () => ({ runtime: "opencode", sinceSeq: 0, untilSeq: 100 }) } });
    await chatTurn(w, "earlier");
    expect((await chatTurn(w, "on claude")).sent).toBe("[stamp] on claude");
  });

  it("writes nothing to the registry with the switch off, or on with no switch: the files are the same as without the dep, byte for byte", async () => {
    const run = async (opencode: "absent" | typeof ON | { enabled: false; models: string[] }): Promise<string> => {
      const w = world({ opencode, model: "claude-sonnet-5-5" });
      await chatTurn(w, "one");
      await chatTurn(w, "two", { told: false });
      w.manager.closeForNewSession(OWNER);
      w.store.clearSdkSessionId(OWNER);
      await chatTurn(w, "three");
      const seen: string[] = [];
      const name = (value: string): string => { if (!seen.includes(value)) seen.push(value); return `<${seen.indexOf(value)}>`; };
      return readFileSync(join(w.dir, "_sessions.json"), "utf-8")
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, (id) => name(id))
        .replace(/\b1[0-9]{12}\b/g, "<time>");
    };
    const main = await run("absent");
    expect(main).toContain("<1>");
    expect(await run({ enabled: false, models: [GPT] })).toBe(main);
    expect(await run(ON)).toBe(main);
  });

  it("without the OpenCode dep every prompt goes to Claude as it is", async () => {
    const w = world({ opencode: "absent", model: "claude-sonnet-5-5" });
    expect((await chatTurn(w, "one")).sent).toBe("[stamp] one");
    expect((await chatTurn(w, "two")).sent).toBe("[stamp] two");
  });
});
