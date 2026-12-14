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
import { FakeOpencodeHost, runPluginSetup, type PluginHarness } from "./helpers/fake-opencode-host.js";
import { makeSessionStore } from "./helpers/session-store-fixtures.js";
import type { ClaudeOpenRequest, ClaudeSessionRuntime } from "../src/agent/claude-runtime.js";
import { LiveSessionManager, type LiveSessionManagerDeps, type OpencodeSessionDeps, type OpencodeSessionHooks } from "../src/agent/live-session-manager.js";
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

installAgentTestHooks();

const ROOT = mkdtempSync(join(tmpdir(), "tomo-opencode-manager-"));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

const OWNER = "dm:owner";
const GPT = "openai/gpt-test";
const ON = { enabled: true, models: [GPT] };
const note = defineTool("note_add", "Save a note.", { text: z.string() }, async () => ({ content: [{ type: "text", text: "saved" }] }));
const tick = async (times = 8): Promise<void> => { for (let i = 0; i < times; i++) await new Promise((resolve) => setImmediate(resolve)); };

/** A Claude session as the manager holds it: enough of RuntimeSession to run a turn. */
class FakeClaudeSession {
  closed = false;
  lastResult = null;
  compactedSinceLastResult = false;
  constructor(readonly request: ClaudeOpenRequest, private readonly id: string) {}
  async send(): Promise<string> { return "claude says hi"; }
  async steer(): Promise<string> { return "claude says hi"; }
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
  dir: string;
  store: SessionStore;
  host: FakeOpencodeHost;
  harness: () => PluginHarness;
  /** Every request the Claude runtime's `open` was handed. */
  claudeOpens: ClaudeOpenRequest[];
  claudeResumes: string[];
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
  const ownAudience = { value: true };
  let claudeSeq = 0;
  const claude: ClaudeSessionRuntime = {
    name: "claude",
    prepareResume: ({ resumeId }) => { claudeResumes.push(resumeId); },
    open: (request) => {
      claudeOpens.push(request);
      return new FakeClaudeSession(request, request.resumeId ?? request.plannedId ?? `sdk-${++claudeSeq}`) as unknown as ReturnType<ClaudeSessionRuntime["open"]>;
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
    switchRuntimeLink: (key, to, startId) => store.switchRuntimeLink(key, to, 0, startId),
    ...over.opencodeDeps,
  };
  const deps: LiveSessionManagerDeps = {
    buildIdentityPrompt: () => "prompt-v1",
    getSdkSessionId: (key) => store.getSdkSessionId(key),
    setSdkSessionId: vi.fn((key, sessionId, replaces, runtime) => store.setSdkSessionId(key, sessionId, replaces, runtime)),
    clearSdkSessionId: vi.fn((key) => store.clearSdkSessionId(key)),
    getUsageBaseline: () => undefined,
    updateStats: vi.fn(),
    getSessionMessages: () => [],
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
    manager, dir, store, host, harness: () => harness!, claudeOpens, claudeResumes, deps, hooks, prompts, ownAudience,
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
    // The selector is not asked, and the model is read once, where it always was: after the resume id.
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
    // The Claude link is written with the arguments it always had: no runtime.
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
    w.deps.opencode!.switchRuntimeLink = (key, to, startId) => {
      if (failing) throw new Error("registry is locked");
      return w.store.switchRuntimeLink(key, to, 0, startId);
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

  it("changes nothing when that write fails, fails the turn, and does it whole on the next one", async () => {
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
    w.deps.opencode!.switchRuntimeLink = (key, to, startId) => {
      if (fail) throw new Error("registry unreadable");
      return real(key, to, startId);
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
  type Internals = { stopping: boolean; sessionHolds: Map<string, Promise<void>>; generations: Map<string, number>; createLiveSession(key: string): Promise<RuntimeSession> };
  it.each<[string, (manager: Internals) => void]>([
    ["shutdown began", (manager) => { manager.stopping = true; }],
    ["a rewind holds the key", (manager) => { manager.sessionHolds.set(OWNER, Promise.resolve()); }],
    ["the key was reset (/new, a retirement)", (manager) => { manager.generations.set(OWNER, (manager.generations.get(OWNER) ?? 0) + 1); }],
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

  it("bars every tool for a turn that is not the owner's own, should one reach the session", async () => {
    const w = world();
    await ownerTurn(w);
    const sessionID = w.prompts()[0]!.sessionID;
    const done = w.manager.runWithRetry({ key: OWNER, prompt: "again" });
    await tick();
    w.host.emit("session.execution.started", { sessionID });
    await w.harness().fire("session context", { sessionID, system: [], tools: {} });
    let calls = 0;
    const call = () => w.harness().fire("tool execute.before", { sessionID, messageID: "msg_1", id: `call_${++calls}`, tool: "tomo-internal_note_add", input: { text: "x" }, codemode: false });
    await expect(call()).resolves.toBeDefined();
    w.ownAudience.value = false;
    await expect(call()).rejects.toThrow();
    w.ownAudience.value = true;
    w.host.emit("session.execution.succeeded", { sessionID });
    await done;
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

  it("is told of a memory change like any session: the prompt's lines are kept with the session", async () => {
    const snapshot = vi.fn(() => ({ memory: ["- [Travel](travel.md)"], people: [] }));
    const w = world({ deps: { promptContextSnapshot: snapshot } });
    await ownerTurn(w);
    // The session's own lines (the mocked workspace: none) differ from what is on disk now.
    const noted = w.manager.takePromptContextNote(OWNER);
    expect(noted?.prefix).toContain("travel.md");
  });
});

describe("opencodeContextNotice", () => {
  const path = "/data/opencode/context/abc-ses_1.json";
  it("names the task whose record broke, and the owner's conversation otherwise, with the path once", () => {
    const task = String(opencodeContextNotice({ key: "task:s7", path, movedTo: undefined, reason: "the record cannot be read (EACCES)" }));
    expect(task).toContain("task s7");
    expect(task).not.toContain("your OpenCode conversation");
    expect(task.split(path)).toHaveLength(2);
    const moved = String(opencodeContextNotice({ key: "task:s7", path, movedTo: `${path}.broken-1`, reason: "the record is not valid: x" }));
    expect(moved).toContain("task s7");
    expect(moved.split(path)).toHaveLength(2);
    const owner = String(opencodeContextNotice({ key: OWNER, path, movedTo: undefined, reason: "the record cannot be read (EACCES)" }));
    expect(owner).toContain("your OpenCode conversation");
    expect(owner).not.toContain("task");
    expect(owner.split(path)).toHaveLength(2);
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
    const rollup = withContext.prepare.tools[1] as unknown as { handler: (args: unknown, extra: unknown) => Promise<{ content: Array<{ text: string }> }> };
    expect((await rollup.handler({ level: "daily", summary: "x" }, {})).content[0]!.text).toContain("no open conversation on OpenCode");
  });

  it("withholds tool output only with the credential broker on", () => {
    expect(build().prepare.redactOutput).toBe(false);
    resetConfig({ credentialBroker: { enabled: true } } as never);
    expect(build().prepare.redactOutput).toBe(true);
  });

  it("refuses a model variant: nothing can ask OpenCode for one yet", () => {
    expect(() => build({ providerID: "openai", modelID: "gpt-test", variant: "high" })).toThrow("openai/gpt-test#high names a variant");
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
