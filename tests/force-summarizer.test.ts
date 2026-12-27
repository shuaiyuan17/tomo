import { afterEach, describe, expect, it, vi } from "vitest";

type QueryArgs = { options: Record<string, unknown> & { abortController: AbortController } };
const { calls, fake } = vi.hoisted(() => ({
  calls: [] as unknown[],
  /** One call's stream in place of the default success; cleared once used. */
  fake: { next: undefined as undefined | ((args: QueryArgs) => AsyncGenerator<unknown>) },
}));
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: (args: QueryArgs) => {
    calls.push(args);
    const next = fake.next;
    fake.next = undefined;
    if (next) return next(args);
    return (async function* () {
      yield { type: "result", subtype: "success", is_error: false, result: "the summary", total_cost_usd: 0.42, duration_ms: 1200, num_turns: 1,
        usage: { input_tokens: 150_000, output_tokens: 900, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } };
    })();
  },
}));
const envArgs = vi.hoisted(() => [] as Array<{ subscriptionProfile?: { name: string } }>);
vi.mock("../src/agent/sdk-options.js", () => ({ buildSdkEnv: (o: { subscriptionProfile?: { name: string } }) => { envArgs.push(o); return { PATH: "/bin" }; } }));
const routing = vi.hoisted(() => ({ monitor: undefined as unknown }));
vi.mock("../src/agent/subscription-routing.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/agent/subscription-routing.js")>(),
  profileMonitorForModel: () => routing.monitor,
}));
vi.mock("../src/logger.js", () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
const { sdkForceSummarizer, summaryModels } = await import("../src/lcm/force-summarizer.js");
const { resolveModelName } = await import("../src/models.js");
const { forceSummaryLedgerRow } = await import("../src/usage/ledger.js");
const { SubscriptionProfileMonitor } = await import("../src/agent/subscription-profiles.js");

describe("force summarizer", () => {
  it("is a clean one-turn call, and reports what it cost for the usage ledger", async () => {
    const onUsage = vi.fn();
    const text = await sdkForceSummarizer({ model: "sonnet", onUsage, boundProfile: () => undefined })({ from: "a", to: "b", events: 3, label: "whole day x", text: "conversation" });
    expect(text).toBe("the summary");
    expect(onUsage).toHaveBeenCalledWith(expect.objectContaining({
      costUsd: 0.42, subtype: "success", tokens: { input: 150_000, output: 900, cacheRead: 0, cacheCreated: 0 },
      // No modelUsage on this result: the whole call under the model asked for, so "By model" can split it.
      models: { [resolveModelName("sonnet")!]: { input: 150_000, output: 900, cacheRead: 0, cacheCreated: 0, webSearch: 0, costUsd: 0.42 } },
    }));
    const opts = (calls[0] as { options: Record<string, unknown> }).options;
    expect(opts).toMatchObject({ tools: [], allowedTools: [], mcpServers: {}, strictMcpConfig: true, settingSources: [], settingsDelivery: "initialize", settings: { crossSessionInbound: "refuse" }, plugins: [], persistSession: false });
    expect(opts).not.toHaveProperty("maxTurns");
    expect(opts.env).toMatchObject({ CLAUDE_CODE_DISABLE_TERMINAL_TITLE: "1", CLAUDE_CODE_MAX_RETRIES: "2" });
  });

  // Sonnet 5.6 and Opus 5.6 refuse a request that turns thinking off; the call asks for it, hidden, rather than leave it to the CLI.
  it.each([["sonnet", "claude-sonnet-5-6"], ["opus", "claude-opus-5-6"]])("asks %s for adaptive thinking", async (alias, id) => {
    calls.length = 0;
    await sdkForceSummarizer({ model: alias, boundProfile: () => undefined })({ from: "a", to: "b", events: 3, label: "whole day x", text: "conversation" });
    expect((calls[0] as { options: Record<string, unknown> }).options).toMatchObject({ model: id, thinking: { type: "adaptive", display: "omitted" } });
  });

  const stretch = { from: "a", to: "b", events: 3, label: "whole day x", text: "conversation" };

  it("throws on an error result, after reporting what it cost", async () => {
    fake.next = async function* () {
      yield { type: "result", subtype: "error_during_execution", is_error: true, errors: ["overloaded", "gave up"], total_cost_usd: 0.01 };
    };
    const onUsage = vi.fn();
    await expect(sdkForceSummarizer({ model: "sonnet", onUsage, boundProfile: () => undefined })(stretch))
      .rejects.toThrow("summary call failed (error_during_execution): overloaded; gave up");
    expect(onUsage).toHaveBeenCalledWith(expect.objectContaining({ costUsd: 0.01, subtype: "error_during_execution" }));
  });

  it("throws on a success result flagged is_error", async () => {
    fake.next = async function* () {
      yield { type: "result", subtype: "success", is_error: true, result: "API Error: 529" };
    };
    await expect(sdkForceSummarizer({ model: "sonnet", boundProfile: () => undefined })(stretch)).rejects.toThrow("summary call failed (success): API Error: 529");
  });

  it("throws when the call outlives its timeout", async () => {
    fake.next = async function* ({ options }) {
      // The stream starts, then never reaches a result; the SDK throws once its controller aborts.
      yield { type: "system", subtype: "init" };
      const { signal } = options.abortController;
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      throw new Error("aborted");
    };
    await expect(sdkForceSummarizer({ model: "sonnet", timeoutMs: 10, boundProfile: () => undefined })(stretch)).rejects.toThrow("aborted");
  });
});

describe("what a failed summary call says about trying again", () => {
  const stretch = { from: "a", to: "b", events: 3, label: "whole day x", text: "conversation" };
  const failed = async (events: unknown[], opts: { hangs?: boolean } = {}) => {
    fake.next = async function* ({ options }) {
      yield* events;
      if (!opts.hangs) return;
      await new Promise((resolve) => options.abortController.signal.addEventListener("abort", resolve, { once: true }));
      throw new Error("aborted");
    };
    const err: unknown = await sdkForceSummarizer({ model: "sonnet", timeoutMs: opts.hangs ? 10 : 10_000, boundProfile: () => undefined })(stretch).then(() => null, (e: unknown) => e);
    const { retry, resetsAt } = err as { retry: string; resetsAt?: number };
    return { retry, ...(resetsAt !== undefined ? { resetsAt } : {}) };
  };
  const result = (text: string, over: Record<string, unknown> = {}) => ({ type: "result", subtype: "success", is_error: true, result: text, ...over });
  const apiError = (error: string) => ({ type: "assistant", error, message: { content: [] } });
  const retry = (error: string) => ({ type: "system", subtype: "api_retry", attempt: 1, max_retries: 2, retry_delay_ms: 1, error });
  const answer = { type: "assistant", message: { content: [] } };

  it("later, with the reset the SDK named, at the account's limit", async () => {
    const event = { type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "five_hour", resetsAt: 1_800_000_000 } };
    expect(await failed([event, result("some new wording")])).toEqual({ retry: "later", resetsAt: 1_800_000_000_000 });
    expect(await failed([event], { hangs: true })).toEqual({ retry: "later", resetsAt: 1_800_000_000_000 });
  });

  it.each([
    ["the typed error", [apiError("overloaded"), result("odd")]],
    ["the typed error of a login", [apiError("authentication_failed"), result("odd")]],
    ["the status", [result("odd", { api_error_status: 503 })]],
    ["the limit's own line", [result("You've hit your 5-hour limit · resets 10:30pm (America/Los_Angeles)")]],
    ["the typed error of a limit", [apiError("rate_limit"), result("odd")]],
    ["the plan's limit mark", [{ ...apiError("rate_limit"), api_error: "usage_limit_reached" }, result("odd")]],
    ["a short rate limit's line", [result("API Error: Request rejected (429) · slow down")]],
    ["a server error's line", [result("API Error: 529 Overloaded. Try again later")]],
    ["a network error's text", [{ type: "result", subtype: "error_during_execution", is_error: true, errors: ["getaddrinfo ENOTFOUND api.example.com"] }]],
  ])("later, by %s", async (_what, events) => {
    expect(await failed(events)).toEqual({ retry: "later" });
  });

  it("later when it ran out of time in the provider's retries, unclear when it was at work", async () => {
    expect(await failed([retry("overloaded")], { hangs: true })).toEqual({ retry: "later" });
    expect(await failed([], { hangs: true })).toEqual({ retry: "unclear" });
    expect(await failed([retry("overloaded"), answer], { hangs: true })).toEqual({ retry: "unclear" });
  });

  it("never when this text is what is refused, unclear when nothing says why", async () => {
    expect(await failed([apiError("invalid_request"), result("Prompt is too long")])).toEqual({ retry: "never" });
    expect(await failed([apiError("max_output_tokens"), result("odd")])).toEqual({ retry: "never" });
    expect(await failed([apiError("invalid_request"), result("API Error: 400 odd")])).toEqual({ retry: "unclear" });
    expect(await failed([result("API Error: Claude Code's safeguards flagged this message as harmful")])).toEqual({ retry: "never" });
  });

  it("the typed kind wins over the words: a refused request that mentions the network or a 429 does not wait for good", async () => {
    expect(await failed([apiError("invalid_request"), result("API Error: 400 network_config: field rate_limit_429 is not allowed")])).toEqual({ retry: "unclear" });
    expect(await failed([apiError("model_not_found"), result("odd: connection reset")])).toEqual({ retry: "unclear" });
  });

  it("a retry's status is not carried onto the error frame that ends the call", async () => {
    const retried = { ...retry("server_error"), error_status: 503 };
    expect(await failed([retried, apiError("invalid_request"), result("API Error: 400 odd")])).toEqual({ retry: "unclear" });
    // The status the result itself names still counts.
    expect(await failed([retried, apiError("invalid_request"), result("API Error: 400 odd", { api_error_status: 503 })])).toEqual({ retry: "later" });
  });

  it("later, by the typed error alone, when the result does not say it failed", async () => {
    expect(await failed([apiError("overloaded"), result("a long text that names no error ".repeat(20), { is_error: false })])).toEqual({ retry: "later" });
  });

  it("later when every account is full", async () => {
    routing.monitor = { forTurn: async () => undefined };
    try {
      expect(await failed([])).toEqual({ retry: "later" });
    } finally {
      routing.monitor = undefined;
      fake.next = undefined;
    }
  });
});

describe("force summarizer with subscription profiles on (failover off)", () => {
  const stretch = { from: "a", to: "b", events: 3, label: "whole day x", text: "conversation" };
  const monitorWith = (fullPrimary: boolean) => {
    const monitor = new SubscriptionProfileMonitor([{ name: "primary", configDir: "/p" }, { name: "backup", configDir: "/b" }], {
      read: async (p) => ({ fiveHour: { percent: p.name === "backup" ? 5 : 40 }, weekly: { percent: 10 } }),
    });
    if (fullPrimary) monitor.reject("primary", "five_hour", Date.now() + 3_600_000);
    return monitor;
  };
  afterEach(() => { routing.monitor = undefined; envArgs.length = 0; calls.length = 0; });

  it("summarizes on the account the conversation is bound to, not the least-used one", async () => {
    routing.monitor = monitorWith(false);
    await sdkForceSummarizer({ model: "sonnet", boundProfile: () => "primary" })(stretch);
    expect(envArgs.at(-1)?.subscriptionProfile?.name).toBe("primary");
  });

  it("stays on the bound account even when it is full: the call fails there (the stretch waits), never moves", async () => {
    routing.monitor = monitorWith(true);
    await sdkForceSummarizer({ model: "sonnet", boundProfile: () => "primary" })(stretch);
    expect(envArgs.at(-1)?.subscriptionProfile?.name).toBe("primary");
  });
});

describe("the summary call's ledger row", () => {
  const usage = {
    costUsd: 0.42, tokens: { input: 10, output: 2, cacheRead: 0, cacheCreated: 0 }, subtype: "success", model: "claude-sonnet-5-5", durationMs: 1200, numTurns: 1,
    models: { "claude-sonnet-5-5": { input: 10, output: 2, cacheRead: 0, cacheCreated: 0, webSearch: 0, costUsd: 0.42 } },
  };
  it("carries the per-model split, under the compacted session", () => {
    expect(forceSummaryLedgerRow("dm:owner", usage, 5)).toEqual({
      v: 1, ts: 5, sessionKey: "dm:owner", source: "background", trigger: "force-compact",
      costUsd: 0.42, tokens: usage.tokens, durationMs: 1200, numTurns: 1, models: usage.models,
    });
  });
  it("is the task's own cost when the compacted session is a sub-session", () => {
    expect(forceSummaryLedgerRow("task:s7", { ...usage, subtype: "error_during_execution" }, 5))
      .toMatchObject({ sessionKey: "task:s7", source: "task", taskId: "s7", subtype: "error_during_execution", models: usage.models });
  });
});

describe("summaryModels (the summary row's per-model split always adds up to the row)", () => {
  const tokens = { input: 10, output: 2, cacheRead: 0, cacheCreated: 0 };
  const usage = (costs: Record<string, number | undefined>) => ({ subtype: "success", modelUsage: Object.fromEntries(Object.entries(costs).map(([m, c]) => [m, { inputTokens: 5, outputTokens: 1, ...(c !== undefined ? { costUSD: c } : {}) }])) });
  it("takes modelUsage when its costs add up to the total", () => {
    const out = summaryModels(usage({ "claude-sonnet-5-5": 0.3, "claude-haiku-5-5": 0.12 }), "sonnet", tokens, 0.42)!;
    expect(Object.values(out).reduce((s, m) => s + m.costUsd, 0)).toBeCloseTo(0.42);
  });
  it("a single model with no cost gets the total", () => {
    expect(summaryModels(usage({ "claude-sonnet-5-5": undefined }), "sonnet", tokens, 0.42)).toMatchObject({ "claude-sonnet-5-5": { costUsd: 0.42 } });
  });
  it("several models that do not add up: no split (the row shows as unsplit, not as $0 by model)", () => {
    expect(summaryModels(usage({ "claude-sonnet-5-5": undefined, "claude-haiku-5-5": 0.1 }), "sonnet", tokens, 0.42)).toBeUndefined();
  });
});
