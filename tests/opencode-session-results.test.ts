// OpencodeSession on the fake host (world: helpers/opencode-session-world.ts): what a turn
// reports, the plugin's redaction of tool results, recovery from a request the provider
// refused as too long, and the summary call of a forced compaction.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReplyContext } from "../src/agent/turn-request.js";
import { EXECUTION_ERROR_RESPONSE, QUERY_TIMEOUT_ERROR_PREFIX, SdkResultError } from "../src/agent/sdk-result.js";
import { markRedactionReady, registerSecretValue } from "../src/credentials/redactor.js";
import { BindingRegistry, OUTPUT_WITHHELD, tomoPlugin, type OpencodeOpenRequest, type OpencodePrepareRequest, type SessionBinding, type ForceCompactOutcome, type OpencodeContexts } from "../src/runtime/opencode/index.js";
import { formatVisibleError, geminiRefusalText } from "../src/agent/api-errors.js";
import { isOverflowError } from "../src/runtime/opencode/session.js";
import { FORCE_SUMMARY_SYSTEM_PROMPT } from "../src/lcm/force-summary-prompt.js";
import { runPluginSetup } from "./helpers/fake-opencode-host.js";
import { useOpencodeWorld, MODEL, tick, type World, world, type Opened, opened, turn, step } from "./helpers/opencode-session-world.js";

useOpencodeWorld();

const GOOGLE_OVERFLOW = "The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).";

describe("a Gemini call Google turned down", () => {
  const KEY = "AIzaFakeKeyForTests";
  const FLASH = { providerID: "google", id: "gemini-flash-latest" };

  it.each([
    ["key", { type: "provider.auth", status: 400, message: `API key not valid. Please pass a valid API key. (${KEY})` }, "aistudio.google.com/apikey", "authentication_failed"],
    ["key", { type: "provider.auth", status: 403, message: "Your API key was reported as leaked. Please use another API key." }, "tomo init", "authentication_failed"],
    ["permission", { type: "provider.auth", status: 403, message: "Generative Language API has not been used in project 123 before or it is disabled." }, "Gemini API turned on", "authentication_failed"],
    ["quota", { type: "provider.quota", status: 429, message: "You exceeded your current quota, please check your plan and billing details." }, "billing", "billing_error"],
    ["quota", { type: "provider.rate-limit", status: 429, message: "Resource has been exhausted (e.g. check quota)." }, "Wait a few minutes", "rate_limit"],
    ["quota", { type: "provider.quota", status: 429, message: "You exceeded your current quota, please check your plan and billing details.", response: { body: '{"quotaId":"GenerateRequestsPerMinutePerProjectPerModel-FreeTier"}' } }, "Wait a few minutes", "rate_limit"],
    ["quota", { type: "provider.quota", status: 429, message: "You exceeded your current quota, please check your plan and billing details.", response: { body: '[{"quotaId":"GenerateRequestsPerMinutePerProjectPerModel-FreeTier"},{"quotaId":"GenerateRequestsPerDayPerProjectPerModel-FreeTier"}]' } }, "billing", "billing_error"],
  ] as const)("says it is the %s and what to do, with none of Google's words", async (refusal, error, hint, kind) => {
    const o = await opened({ world: world({ models: [FLASH] }), request: { model: FLASH } });
    const t = await turn(o);
    o.emit("session.step.started", { model: FLASH });
    o.emit("session.execution.failed", { error });
    const err = await t.done.then(() => { throw new Error("the turn did not fail"); }, (e: unknown) => e as SdkResultError);
    expect(err).toBeInstanceOf(SdkResultError);
    expect(err.message).toBe(geminiRefusalText(refusal));
    expect(err.message).toContain(hint);
    expect(err.message).not.toContain(KEY);
    expect(err.apiError).toEqual({ kind, nothingRan: false });
    expect(formatVisibleError("reply", err.message, "en")).toBe(`[error] ${geminiRefusalText(refusal)}`);
    expect(formatVisibleError("reply", err.message, "zh-Hans")).toBe(`[错误] ${geminiRefusalText(refusal, "zh-Hans")}`);
    o.session.close();
  });

  it("says so only for Google, and only for those", async () => {
    const google = await opened({ world: world({ models: [FLASH] }), request: { model: FLASH } });
    const other = await turn(google);
    google.emit("session.step.started", { model: FLASH });
    google.emit("session.execution.failed", { error: { type: "provider.internal", status: 500, message: "Internal error" } });
    await expect(other.done).rejects.toMatchObject({ message: EXECUTION_ERROR_RESPONSE, errors: ["provider.internal: Internal error"] });
    google.session.close();
    const openai = await opened();
    const t = await turn(openai);
    openai.emit("session.execution.failed", { error: { type: "provider.auth", status: 401, message: "Incorrect API key provided" } });
    await expect(t.done).rejects.toMatchObject({ message: EXECUTION_ERROR_RESPONSE });
    openai.session.close();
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

  it("compacts for Google's words too, to the window they name", async () => {
    const o = await withContext(async () => compacted());
    const t = await turn(o);
    o.emit("session.execution.failed", { error: { type: "provider.invalid-request", message: GOOGLE_OVERFLOW, status: 400 } });
    await tick(12);
    expect(o.windows).toEqual([1_048_576]);
    o.emit("session.execution.succeeded");
    await t.done;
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
    await expect(o.session.stop()).resolves.toBe("stopped");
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
    expect(isOverflowError({ message: GOOGLE_OVERFLOW })).toBe(true);
    expect(isOverflowError({ message: "rate limited" })).toBe(false);
    expect(isOverflowError({ message: "Quota exceeded for metric: generate_content_free_tier_input_token_count, limit: 250000" })).toBe(false);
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
