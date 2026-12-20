// Tomo's context management of a session on the REAL pinned @opencode/sdk,
// with the scripted model server in place of a model: what the model is sent
// (the view) and what OpenCode stores, step by step. It proves what the fake
// host cannot: that the view reaches every model call of a turn, the steps
// after a tool call included; that OpenCode's stored history is never
// changed; that the view is byte-stable while the record is; that a rollup
// made by the model's own tool call shrinks the very next request; that a
// request the provider refuses as too long is recovered inside the turn,
// with the summary written by a one-off call to the session's model and the
// user's message not sent twice; and that OpenCode's own compaction is
// refused.
//
// Skipped when the package is not installed, like the other contract tests
// and under the same switches: TOMO_OPENCODE_CONTRACT=required makes "not
// installed" a failure (CI), TOMO_OPENCODE_RUNTIME_DIR points at an install.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { renderBlock } from "../src/agent/block-render.js";
import { config } from "../src/config.js";
import { log } from "../src/logger.js";
import { FORCE_SUMMARY_SYSTEM_PROMPT } from "../src/lcm/force-summary-prompt.js";
import { buildOpencodeLcmTools } from "../src/mcp/opencode-lcm-tools.js";
import { ALLOW } from "../src/runtime/tool-gate.js";
import {
  createHost,
  loadOpencode,
  OpencodeContexts,
  OpencodeContextStore,
  OpencodeRuntime,
  type BrokenRecord,
  type OpencodeHost,
  type OpencodePrepareRequest,
  type OpencodeSession,
  type PrepareBlock,
} from "../src/runtime/opencode/index.js";
import { SCRIPTED_MODEL, ScriptedModelServer, type ChatRequest } from "./helpers/scripted-model-server.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const RUNTIME_DIR = process.env.TOMO_OPENCODE_RUNTIME_DIR || join(REPO_ROOT, "contrib", "opencode-runtime");
const installed = existsSync(join(RUNTIME_DIR, "node_modules", "@opencode", "sdk", "package.json"));

const KEY = "dm:context-contract";
const BIG = "Q".repeat(6_000);

describe.skipIf(!installed)("Tomo's context management on the pinned @opencode/sdk", () => {
  const model = new ScriptedModelServer({ usage: "estimate" });
  const MODEL = { providerID: "ollama", id: SCRIPTED_MODEL };
  const prepareBlock: PrepareBlock = (block) => {
    const rendered = renderBlock(block, false);
    return rendered.kind === "ship" ? { text: rendered.text, outgoing: rendered.text } : null;
  };

  let tmp = "";
  let workspace = "";
  let runtime: OpencodeRuntime;
  /** The host as OpenCode gave it, for the calls Tomo's narrow interface leaves out. */
  let raw: { sessions: Record<"context" | "compact", (input: { sessionID: string }) => Promise<unknown>> & { list(input: { location: { directory: string } }): Promise<unknown> } };
  let contexts: OpencodeContexts;
  const hostLog: string[] = [];
  const notices: BrokenRecord[] = [];
  const tools = buildOpencodeLcmTools({ sessionKey: KEY, context: () => contexts.forKey(KEY) });

  function request(over: Partial<OpencodePrepareRequest> = {}): OpencodePrepareRequest {
    return {
      key: KEY,
      resumeId: undefined,
      model: MODEL,
      systemPrompt: () => ["You are Tomo. CONTEXT-CONTRACT-PROMPT."],
      builtinTools: ["shell"],
      tools,
      gates: () => [{ name: "contract", gate: () => ALLOW }],
      barred: () => false,
      shellEnv: () => ({ PATH: process.env.PATH ?? "", HOME: join(tmp, "shell-home") }),
      redactOutput: false,
      outsideWorkspace: false,
      ...over,
    };
  }

  async function open(over: Partial<OpencodePrepareRequest> = {}): Promise<{ session: OpencodeSession; id: string }> {
    const prepared = await runtime.prepare(request(over));
    const session = runtime.open({ prepared, timeoutMs: 60_000, showThinking: false, prepareBlock });
    return { session, id: prepared.sessionID };
  }

  /** What OpenCode stores of a conversation, as JSON. */
  async function stored(id: string): Promise<string> {
    return JSON.stringify(await raw.sessions.context({ sessionID: id }));
  }

  const text = (r: ChatRequest): string => JSON.stringify(r.messages);
  /** The user messages a request carries, as text. */
  const users = (r: ChatRequest): string[] => r.messages.filter((m) => m.role === "user").map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));

  beforeAll(async () => {
    const cache = join(REPO_ROOT, "node_modules", ".cache");
    mkdirSync(cache, { recursive: true });
    tmp = mkdtempSync(join(cache, "tomo-opencode-context-contract-"));
    workspace = join(tmp, "workspace");
    mkdirSync(workspace);
    const url = await model.start();
    contexts = new OpencodeContexts(new OpencodeContextStore(join(tmp, "context")), (broken) => { notices.push(broken); });
    runtime = new OpencodeRuntime({
      workspaceDir: workspace,
      catalog: () => tools,
      contexts,
      readyTimeoutMs: 60_000,
      startHost: async (plugin, directory): Promise<OpencodeHost> => {
        const mod = await loadOpencode({ runtimeDir: RUNTIME_DIR, dataDir: join(tmp, "data") });
        return createHost({ OpenCode: { create: async (options: unknown) => (raw = await mod.OpenCode.create(options as never) as typeof raw) } } as never, {
          stateDir: join(tmp, "state"), workspaceDir: directory, plugin,
          log: (entry) => { hostLog.push(JSON.stringify(entry)); },
          providers: { ollama: { settings: { baseURL: `${url}/v1` } } }, fetchModels: false,
        });
      },
    });
  }, 120_000);

  // A reply a test scripted and no request took fails that test, and is not the next test's answer.
  afterEach(() => {
    expect(model.clearScript(), "every scripted reply was asked for").toBe(0);
  });

  /**
   * Ask the host to compact `id` as OpenCode would by itself, and resolve once
   * the plugin's tripwire refused it. `whenEnded`: once the execution it ran
   * in has ended too (the session logs that end as no turn's).
   */
  async function askCompaction(id: string): Promise<{ whenEnded: () => Promise<void>; restore: () => void }> {
    const errors = vi.spyOn(log, "error");
    const warns = vi.spyOn(log, "warn");
    await raw.sessions.compact({ sessionID: id });
    const until = async (done: () => boolean, what: string): Promise<void> => {
      const deadline = Date.now() + 10_000;
      while (!done() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 1));
      expect(done(), what).toBe(true);
    };
    await until(() => errors.mock.calls.some((call) => String(call[1]).includes("asked to compact")), "the tripwire was hit");
    return {
      whenEnded: () => until(() => warns.mock.calls.some((call) => String(call[1]).includes("was not the turn's ended")), "the compaction's execution ended"),
      restore: () => { errors.mockRestore(); warns.mockRestore(); },
    };
  }

  const freshTail = config.lcm.dailyFreshTail;
  afterAll(async () => {
    config.lcm.dailyFreshTail = freshTail;
    await runtime?.shutdown();
    await model.stop();
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  it("renders the view on every model call: a rollup takes the period out of the very next step, the stored history keeps it, and the model reads the summary", async () => {
    const o = await open();
    expect(existsSync(join(tmp, "context")), "nothing is written before there is something to keep").toBe(false);

    model.reply({ calls: [{ name: "shell", input: { command: `printf '${BIG}'` } }] }, { text: "T1-ANSWER" });
    expect(await o.session.send({ text: "T1-USER print the long line" })).toBe("T1-ANSWER");
    model.reply({ text: "T2-ANSWER" });
    expect(await o.session.send({ text: "T2-USER the secret word is PELICAN" })).toBe("T2-ANSWER");
    expect(text(model.requests.at(-1)!)).toContain(BIG);

    // The model rolls today up with its own tool call, then answers in the same turn. Two raw messages stay as the fresh tail.
    config.lcm.dailyFreshTail = 2;
    const before = model.requests.length;
    model.reply(
      { calls: [{ name: "tomo-internal_lcm_rollup", input: { level: "daily", summary: "ROLLUP-SUMMARY: printed a long line; the secret word is PELICAN." } }] },
      { text: "ROLLED" },
    );
    expect(await o.session.send({ text: "T3-USER roll today up" })).toBe("ROLLED");
    const [call, after] = model.requests.slice(before);
    expect(text(call!)).toContain(BIG);
    // The step right after the tool call: the summary in place of the period, the raw messages gone.
    expect(text(after!)).toContain("ROLLUP-SUMMARY");
    expect(text(after!)).toContain("[daily ");
    expect(text(after!)).not.toContain(BIG);
    expect(text(after!)).not.toContain("T1-USER");
    // The fresh tail stays as it was: the newest turns are not summarized.
    expect(text(after!)).toContain("T3-USER");
    expect(String(after!.messages.at(-1)!.content)).toContain("\"status\":\"ok\"");
    expect(readdirSync(join(tmp, "context"))).toHaveLength(1);

    // OpenCode's own history is untouched: the raw messages are all stored, the block is not (the summary is only in the tool call's input).
    const history = await stored(o.id);
    expect(history).toContain(BIG);
    expect(history).toContain("T1-USER");
    expect(history).not.toContain("[daily ");
    expect(history).not.toContain("\"type\":\"compaction\"");

    // The next turn: the model is still sent the summary, and answers from it.
    model.reply({ text: "It was PELICAN." });
    expect(await o.session.send({ text: "T4-USER what was the secret word?" })).toBe("It was PELICAN.");
    const next = model.requests.at(-1)!;
    expect(text(next)).toContain("ROLLUP-SUMMARY");
    expect(text(next)).not.toContain(BIG);
    o.session.close();
    await o.session.whenClosed();
  }, 120_000);

  it("is byte-stable while the record does not change, prunes tool results to a placeholder, and never splits a call from its result", async () => {
    const o = await open({ key: "dm:context-stable" });
    const ownTools = buildOpencodeLcmTools({ sessionKey: "dm:context-stable", context: () => contexts.forKey("dm:context-stable") });
    expect(ownTools.map((tool) => tool.name)).toEqual(["lcm_rollup", "lcm_prune"]);

    const first = model.requests.length;
    model.reply({ calls: [{ name: "shell", input: { command: `printf 'STEP-ONE-${"Y".repeat(3_000)}'` } }] }, { text: "S1" });
    await o.session.send({ text: "S1-USER one" });
    model.reply({ text: "S2" });
    await o.session.send({ text: "S2-USER two" });
    const requests = model.requests.slice(first);
    // Every request starts with the whole of the one before it: the prompt cache holds.
    for (let i = 1; i < requests.length; i++) {
      const prev = requests[i - 1]!.messages;
      expect(requests[i]!.messages.slice(0, prev.length)).toEqual(prev);
      expect(requests[i]!.tools).toEqual(requests[i - 1]!.tools);
    }

    // Prune through what the model has seen; the next call has the placeholder where the result was.
    const context = contexts.forKey("dm:context-stable")!;
    const outcome = context.prune({});
    expect(outcome.results).toBe(1);
    model.reply({ text: "S3" });
    await o.session.send({ text: "S3-USER three" });
    const pruned = model.requests.at(-1)!;
    expect(pruned.messages.filter((m) => m.role === "tool").map((m) => m.content)).toEqual(["[tool result pruned by Tomo: 3009 characters]"]);
    // The call and its (pruned) result are both there, paired.
    const callIds = pruned.messages.flatMap((m) => ((m.tool_calls as Array<{ id: string }> | undefined) ?? []).map((c) => c.id));
    const resultIds = pruned.messages.filter((m) => m.role === "tool").map((m) => m.tool_call_id);
    expect(resultIds).toEqual(callIds);
    expect(await stored(o.id)).toContain("STEP-ONE-YYY");

    // A summary block over the first turn: it ends on the assistant message that made the call, so the result goes with it.
    const firstTurnEnd = JSON.parse(await stored(o.id)).filter((m: { type: string }) => m.type === "assistant")[1].id as string;
    const firstUser = JSON.parse(await stored(o.id)).find((m: { type: string }) => m.type === "user").id as string;
    contexts.store.write("dm:context-stable", o.id, { blocks: [{ firstId: firstUser, lastId: firstTurnEnd, text: "BLOCK-OVER-S1", tokens: 3, messages: 3, createdAt: "2026-12-14T00:00:00.000Z" }], ...(context.state().pruned ? { pruned: context.state().pruned } : {}) });
    model.reply({ text: "S4" });
    await o.session.send({ text: "S4-USER four" });
    model.reply({ text: "S5" });
    await o.session.send({ text: "S5-USER five" });
    const [s4, s5] = model.requests.slice(-2);
    expect(text(s4!)).toContain("BLOCK-OVER-S1");
    expect(s4!.messages.filter((m) => m.role === "tool")).toEqual([]);
    expect(s4!.messages.some((m) => m.tool_calls)).toBe(false);
    expect(s5!.messages.slice(0, s4!.messages.length)).toEqual(s4!.messages);
    o.session.close();
    await o.session.whenClosed();
  }, 120_000);

  it("recovers an overflow inside the turn: the summary comes from a one-off call to the session's model, the turn succeeds, and the user's message is sent once", async () => {
    const o = await open({ key: "dm:context-overflow" });
    model.reply({ calls: [{ name: "shell", input: { command: `printf 'OLD-${"Z".repeat(4_000)}'` } }] }, { text: "O1" });
    await o.session.send({ text: "O1-USER first" });
    for (let i = 2; i <= 6; i++) {
      model.reply({ text: `O${i}` });
      await o.session.send({ text: `O${i}-USER ${"w".repeat(400)}` });
    }
    const size = model.requests.at(-1)!;
    const window = Math.ceil((JSON.stringify(size.messages) + JSON.stringify(size.tools)).length / 4) + 50;
    model.overflowAt = window;

    const before = model.requests.length;
    model.reply({ text: "FORCED-SUMMARY: the user printed an old line and sent a few long messages; nothing else of note happened." }, { text: "ANSWERED-AFTER-RECOVERY" });
    const reply = await o.session.send({ text: `OVER-USER ${"x".repeat(800)}` });
    model.overflowAt = undefined;
    expect(reply).toBe("ANSWERED-AFTER-RECOVERY");
    const [refused, summary, retried] = model.requests.slice(before);
    expect(text(refused!)).toContain("OVER-USER");
    // The summary call: the summary prompt as the system, the stretch as the prompt, no tool, nothing of the conversation's own prompt.
    expect(model.offered(before + 1).system).toEqual([FORCE_SUMMARY_SYSTEM_PROMPT]);
    expect(summary!.tools ?? []).toEqual([]);
    expect(text(summary!)).toContain("O1-USER");
    // The retry: the block in place of the oldest stretch, the user's message once, and the note after it.
    expect(text(retried!)).toContain("FORCED-SUMMARY");
    expect(text(retried!)).not.toContain("OLD-ZZZ");
    expect(users(retried!).filter((u) => u.includes("OVER-USER"))).toHaveLength(1);
    expect(users(retried!).at(-1)).toContain("force-compacted");
    expect(model.requests.length - before).toBe(3);
    // The one-off conversation is gone, and the history of this one is whole.
    const listed = await raw.sessions.list({ location: { directory: workspace } });
    expect(JSON.stringify(listed)).not.toContain("Tomo summary");
    expect(await stored(o.id)).toContain("OLD-ZZZ");
    o.session.close();
    await o.session.whenClosed();
  }, 180_000);

  /**
   * An owner's turn reads a file whose folder has an AGENTS.md (OpenCode
   * loads it, once per session), five more turns, then a turn that
   * overflows: the owner's own (`summoned` false) or a summoned group's.
   */
  async function overflowAfterInstructionFile(key: string, summoned: boolean) {
    const docs = join(workspace, `${key.replace(/\W/g, "-")}-docs`);
    mkdirSync(docs, { recursive: true });
    writeFileSync(join(docs, "AGENTS.md"), "AGENTS-CTX-MARKER\n");
    writeFileSync(join(docs, "f.txt"), "plain\n");
    let own = true;
    const o = await open({
      key,
      builtinTools: ["read", "shell"],
      systemPrompt: () => [own ? "FULL-PROMPT-MARKER" : "SHARED-PROMPT-MARKER"],
      stripInstructions: () => !own,
    });
    model.reply({ calls: [{ name: "read", input: { path: join(docs, "f.txt") } }] }, { text: "S1" });
    await o.session.send({ text: "S1-USER read it" });
    expect(text(model.requests.at(-1)!)).toContain("AGENTS-CTX-MARKER");
    for (let i = 2; i <= 6; i++) {
      model.reply({ text: `S${i}` });
      // Long enough that a summary of them gets the view under the safe line with the tools' definitions still in it.
      await o.session.send({ text: `S${i}-USER ${"w".repeat(4_000)}` });
    }
    const size = model.requests.at(-1)!;
    model.overflowAt = Math.ceil((JSON.stringify(size.messages) + JSON.stringify(size.tools)).length / 4) + 50;
    own = !summoned;
    const before = model.requests.length;
    model.reply({ text: "FORCED-SUMMARY-MARKER: the user had a file read and sent a few long messages; nothing else of note happened." }, { text: "ANSWERED-AFTER-RECOVERY" });
    try {
      expect(await o.session.send({ text: `OVER-USER ${"x".repeat(800)}` })).toBe("ANSWERED-AFTER-RECOVERY");
    } finally {
      model.overflowAt = undefined;
    }
    expect(model.requests.length - before).toBe(3);
    const [refused, summary, retried] = model.requests.slice(before);
    expect(model.offered(before + 1).system).toEqual([FORCE_SUMMARY_SYSTEM_PROMPT]);
    // The summary reads the owner's turn, the read included, never the file OpenCode loaded after it.
    expect(text(summary!)).toContain("S1-USER");
    expect(text(summary!)).toContain("f.txt");
    expect(text(summary!)).not.toContain("AGENTS-CTX-MARKER");
    expect(text(retried!)).toContain("FORCED-SUMMARY-MARKER");
    return { o, refused: refused!, retried: retried!, before, setOwn: (value: boolean) => { own = value; } };
  }

  it("keeps an instruction file in the owner's view past a forced summary: OpenCode does not load it again", async () => {
    const { o, retried, setOwn } = await overflowAfterInstructionFile("dm:context-owner-instructions", false);
    expect(text(retried)).toContain("AGENTS-CTX-MARKER");
    expect(text(retried).indexOf("FORCED-SUMMARY-MARKER")).toBeLessThan(text(retried).indexOf("AGENTS-CTX-MARKER"));
    // And on the next turn, with nothing read again.
    setOwn(true);
    model.reply({ text: "NEXT" });
    await o.session.send({ text: "NEXT-USER" });
    expect(text(model.requests.at(-1)!)).toContain("AGENTS-CTX-MARKER");
    o.session.close();
    await o.session.whenClosed();
  }, 180_000);

  it("recovers an overflow on a summoned turn with the shared prompt and no instruction file: not in the refused call, the summary or the retry", async () => {
    const { o, refused, retried, before } = await overflowAfterInstructionFile("dm:context-summoned", true);
    for (const [name, r] of [["refused", refused], ["retried", retried]] as const) {
      expect(text(r), name).not.toContain("AGENTS-CTX-MARKER");
      expect(JSON.stringify(r), name).not.toContain("FULL-PROMPT-MARKER");
    }
    expect(model.offered(before).system.join("\n")).toContain("SHARED-PROMPT-MARKER");
    expect(model.offered(before + 2).system.join("\n")).toContain("SHARED-PROMPT-MARKER");
    o.session.close();
    await o.session.whenClosed();
  }, 180_000);

  it("refuses OpenCode's own compaction: the tripwire is hit, nothing is summarized with OpenCode's prompt, and the conversation goes on", async () => {
    const o = await open({ key: "dm:context-compaction" });
    model.reply({ text: "C1" });
    await o.session.send({ text: "C1-USER hello" });
    const before = model.requests.length;
    const compaction = await askCompaction(o.id);
    // Its execution is over before the next message is sent (the race is the test below).
    await compaction.whenEnded();
    compaction.restore();
    // No summary request reached the model.
    expect(model.requests.length).toBe(before);
    expect(await stored(o.id)).not.toContain("\"summary\":\"");
    model.reply({ text: "C2" });
    expect(await o.session.send({ text: "C2-USER still here?" })).toBe("C2");
    o.session.close();
    await o.session.whenClosed();
  }, 120_000);

  it("a message sent while a refused compaction is still ending gets its own answer: the compaction's end is no turn's", async () => {
    const o = await open({ key: "dm:context-compaction-race" });
    model.reply({ text: "R1" });
    await o.session.send({ text: "R1-USER hello" });
    // Sent the moment the tripwire is hit, and the moment the request is taken: the compaction's execution has not ended either time.
    for (const [n, when] of [[2, "tripped"], [3, "asked"]] as const) {
      const compaction = when === "tripped" ? await askCompaction(o.id) : undefined;
      const asked = when === "asked" ? raw.sessions.compact({ sessionID: o.id }) : undefined;
      if (asked) await asked;
      model.reply({ text: `R${n}` });
      expect(await o.session.send({ text: `R${n}-USER still here?` }), when).toBe(`R${n}`);
      compaction?.restore();
    }
    // Each message reached the model once, and the conversation holds each once.
    const users = model.requests.flatMap((r) => r.messages.filter((m) => m.role === "user").map((m) => JSON.stringify(m.content)));
    for (const n of [2, 3]) expect(users.filter((u) => u.includes(`R${n}-USER`)).length, `R${n}`).toBeGreaterThan(0);
    const conversation = await stored(o.id);
    for (const n of [2, 3]) expect(conversation.split(`R${n}-USER`).length - 1, `R${n} stored once`).toBe(1);
    o.session.close();
    await o.session.whenClosed();
  }, 120_000);

  it("a record that cannot be used does not stop the conversation: the turn runs on the full history and the owner is told once", async () => {
    const o = await open();
    model.reply({ text: "B1-ANSWER" });
    expect(await o.session.send({ text: "B1-USER first" })).toBe("B1-ANSWER");
    const store = contexts.store;
    const path = store.path(KEY, o.id);
    const before = notices.length;

    // A block naming a message this conversation does not have.
    store.write(KEY, o.id, { blocks: [{ firstId: "msg_not_here", lastId: "msg_not_here", text: "WRONG-SUMMARY", tokens: 2, messages: 1, createdAt: new Date().toISOString() }] });
    model.reply({ text: "B2-ANSWER" });
    expect(await o.session.send({ text: "B2-USER second" })).toBe("B2-ANSWER");
    expect(text(model.requests.at(-1)!)).toContain("B1-USER");
    expect(text(model.requests.at(-1)!)).not.toContain("WRONG-SUMMARY");
    expect(notices.length).toBe(before + 1);
    expect(notices.at(-1)!.movedTo).toMatch(/\.broken-\d+$/);
    expect(existsSync(path)).toBe(false);

    // A folder Tomo cannot read: same, and the record is not taken for an empty one.
    store.write(KEY, o.id, { blocks: [] });
    chmodSync(store.dir, 0o000);
    try {
      model.reply({ text: "B3-ANSWER" });
      expect(await o.session.send({ text: "B3-USER third" })).toBe("B3-ANSWER");
      model.reply({ text: "B4-ANSWER" });
      expect(await o.session.send({ text: "B4-USER fourth" })).toBe("B4-ANSWER");
    } finally {
      chmodSync(store.dir, 0o700);
    }
    expect(text(model.requests.at(-1)!)).toContain("B1-USER");
    expect(notices.length).toBe(before + 2);
    expect(notices.at(-1)!.movedTo).toBeUndefined();

    // Removed by hand: the conversation goes on with no record, no restart, no further notice.
    rmSync(path);
    model.reply({ text: "B5-ANSWER" });
    expect(await o.session.send({ text: "B5-USER fifth" })).toBe("B5-ANSWER");
    expect(notices.length).toBe(before + 2);
    // The id `sessions.prompt` answered is the stored user message's: the turn in flight's boundary (context.ts).
    const promptId = contexts.forKey(KEY)!.turnPromptId;
    const storedPrompt = (await raw.sessions.context({ sessionID: o.id }) as Array<{ id: string }>).find((m) => JSON.stringify(m).includes("B5-USER"));
    expect(promptId).toMatch(/^msg_/);
    expect(promptId).toBe(storedPrompt?.id);
    o.session.close();
  }, 60_000);
});
