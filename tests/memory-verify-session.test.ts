import { describe, expect, it, vi } from "vitest";
import { tmpdir } from "node:os";
import { concreteLine, readCorpus } from "./helpers/cli-prose-corpus.js";

// The nightly memory check's session (src/memory/verify-session.ts): a fresh,
// isolated CLI child like the force summarizer, whose ONLY tools are the
// check's own in-process server. The SDK is faked: no model is called.
type QueryArgs = { prompt: unknown; options: Record<string, unknown> & { abortController: AbortController } };
const { calls, fake, sent } = vi.hoisted(() => ({
  calls: [] as QueryArgs[],
  sent: { first: undefined as unknown, openBeforeResult: false, closedAfterResult: false },
  fake: { next: undefined as undefined | ((args: QueryArgs) => AsyncGenerator<unknown>) },
}));
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: (args: QueryArgs) => {
    calls.push(args);
    const next = fake.next;
    fake.next = undefined;
    if (next) return next(args);
    return (async function* () {
      // Streaming input: read the one user message; the stream must still be open (a tool call would be served now).
      const stream = args.prompt as AsyncIterator<unknown>;
      sent.first = (await stream.next()).value;
      let closed = false;
      const rest = stream.next().then((r) => { closed = r.done === true; });
      await new Promise((r) => setTimeout(r, 5));
      sent.openBeforeResult = !closed;
      yield { type: "result", subtype: "success", is_error: false, result: "", total_cost_usd: 0.2, num_turns: 9,
        usage: { input_tokens: 40_000, output_tokens: 2_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } };
      await rest;
      sent.closedAfterResult = closed;
    })();
  },
  tool: (name: string, description: string, inputSchema: unknown, handler: unknown) => ({ name, description, inputSchema, handler }),
  createSdkMcpServer: (o: { name: string; tools: Array<{ name: string }> }) => ({ type: "sdk", name: o.name, tools: o.tools }),
}));
vi.mock("../src/agent/sdk-options.js", () => ({ buildSdkEnv: () => ({ PATH: "/bin" }) }));
vi.mock("../src/logger.js", () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const { sdkVerifySession, VerifyUnavailableError, VerifySessionError, VERIFY_SESSION_REASONS, VERIFY_MCP_NAME, verifyAllowedToolNames } = await import("../src/memory/verify-session.js");
const { log } = await import("../src/logger.js");
const { buildVerifyTools } = await import("../src/mcp/verify-tools.js");
const { VerifyReport } = await import("../src/memory/verify-report.js");
const { MemoryStore } = await import("../src/memory/store.js");

const tools = buildVerifyTools({
  store: () => new MemoryStore({ memoryDir: "/nonexistent/memory", historyDir: "/nonexistent/history" }),
  recall: { search: () => [], recall: () => ({ hits: [], matched: 0, scanned: 0 }), groups: () => [], recallGroup: () => ({ hits: [], matched: 0, scanned: 0 }) },
  report: new VerifyReport([]),
});
const input = { systemPrompt: "SYS", prompt: "CHANGES", tools, signal: new AbortController().signal };

describe("the check session", () => {
  it("is a fresh CLI with only the check's own tools: no built-ins, no other MCP, no settings, plugins, skills or subagents, nothing persisted, cwd outside the workspace", async () => {
    const onUsage = vi.fn();
    await sdkVerifySession({ model: "sonnet", onUsage })(input);
    const { options } = calls.at(-1)!;
    // Streaming input mode (in-process MCP tools are served over stdin): one user message, kept open until the result.
    expect(sent.first).toEqual({ type: "user", message: { role: "user", content: "CHANGES" }, parent_tool_use_id: null });
    expect(sent.openBeforeResult).toBe(true);
    expect(sent.closedAfterResult).toBe(true);
    expect(options).toMatchObject({
      systemPrompt: "SYS", tools: [], strictMcpConfig: true, settingSources: [], settingsDelivery: "initialize", settings: { crossSessionInbound: "refuse" }, plugins: [], skills: [], agents: {},
      persistSession: false, permissionMode: "dontAsk", cwd: tmpdir(),
    });
    expect(Object.keys(options.mcpServers as object)).toEqual([VERIFY_MCP_NAME]);
    const server = (options.mcpServers as Record<string, { tools: Array<{ name: string }> }>)[VERIFY_MCP_NAME];
    expect(server.tools.map((t) => t.name)).toEqual(["memory_list", "memory_read", "memory_search", "recall_conversation", "report_checks"]);
    expect(options.allowedTools).toEqual(verifyAllowedToolNames(tools));
    expect(options.allowedTools).toEqual([
      "mcp__tomo-verify__memory_list", "mcp__tomo-verify__memory_read", "mcp__tomo-verify__memory_search",
      "mcp__tomo-verify__recall_conversation", "mcp__tomo-verify__report_checks",
    ]);
    expect(options.env).toMatchObject({ CLAUDE_CODE_DISABLE_TERMINAL_TITLE: "1", CLAUDE_CODE_MAX_RETRIES: "2" });
    expect(onUsage).toHaveBeenCalledWith(expect.objectContaining({ costUsd: 0.2, subtype: "success", numTurns: 9 }));
  });

  it("asks its model (Sonnet 5.6 by default, which refuses thinking off) for adaptive thinking, hidden", async () => {
    await sdkVerifySession({ model: "sonnet" })(input);
    expect(calls.at(-1)!.options).toMatchObject({ model: "claude-sonnet-5-6", thinking: { type: "adaptive", display: "omitted" } });
  });

  it("pre-approves only its own tools and denies the rest without asking (dontAsk)", async () => {
    await sdkVerifySession({ model: "sonnet" })(input);
    const { options } = calls.at(-1)!;
    expect(options.permissionMode).toBe("dontAsk");
    expect(options).not.toHaveProperty("canUseTool");
    expect((options.allowedTools as string[]).every((n) => n.startsWith(`mcp__${VERIFY_MCP_NAME}__`))).toBe(true);
    expect(options.disallowedTools).toBeUndefined();
  });

  it("an error result fails the session with a fixed reason, never the SDK's words; one that says Claude is not signed in makes it unavailable", async () => {
    fake.next = async function* () { yield { type: "result", subtype: "error_max_turns", is_error: true, errors: ["SDK-WORDS max turns"] }; };
    const turns = await sdkVerifySession({ model: "sonnet" })(input).catch((e: unknown) => e);
    expect(turns).toBeInstanceOf(VerifySessionError);
    expect((turns as InstanceType<typeof VerifySessionError>).kind).toBe("max-turns");
    expect((turns as Error).message).toBe(VERIFY_SESSION_REASONS["max-turns"]);
    fake.next = async function* () { yield { type: "result", subtype: "error_during_execution", is_error: true, errors: ["SDK-WORDS boom"] }; };
    const other = await sdkVerifySession({ model: "sonnet" })(input).catch((e: unknown) => e);
    expect((other as InstanceType<typeof VerifySessionError>).kind).toBe("error");
    expect((other as Error).message).not.toContain("SDK-WORDS");
    fake.next = async function* () { yield { type: "result", subtype: "success", is_error: true, result: "Not logged in · Please run /login SDK-WORDS" }; };
    const unavailable = await sdkVerifySession({ model: "sonnet" })(input).catch((e: unknown) => e);
    expect(unavailable).toBeInstanceOf(VerifyUnavailableError);
    expect((unavailable as Error).message).toBe(VERIFY_SESSION_REASONS.unavailable);
    fake.next = async function* () { yield await Promise.reject(new Error("spawn claude ENOENT SDK-WORDS")); };
    const spawn = await sdkVerifySession({ model: "sonnet" })(input).catch((e: unknown) => e);
    expect((spawn as InstanceType<typeof VerifySessionError>).kind).toBe("unavailable");
    expect((spawn as Error).message).not.toContain("SDK-WORDS");
  });

  it("an error result that says nothing, and a throw it cannot place, are plain errors; a run stopped before it began is stopped", async () => {
    fake.next = async function* () { yield { type: "result", subtype: "error_during_execution", is_error: true }; };
    const silent = await sdkVerifySession({ model: "sonnet" })(input).catch((e: unknown) => e);
    expect([silent instanceof VerifySessionError, (silent as InstanceType<typeof VerifySessionError>).kind]).toEqual([true, "error"]);
    fake.next = async function* () { yield await Promise.reject(new Error("SDK-WORDS something odd")); };
    const odd = await sdkVerifySession({ model: "sonnet" })(input).catch((e: unknown) => e);
    expect([(odd as InstanceType<typeof VerifySessionError>).kind, (odd as Error).message]).toEqual(["error", VERIFY_SESSION_REASONS.error]);
    const stopped = new AbortController();
    stopped.abort();
    fake.next = (args: QueryArgs) => (async function* () {
      yield await new Promise((_, reject) => { if (args.options.abortController.signal.aborted) reject(new Error("aborted")); });
    })();
    const early = await sdkVerifySession({ model: "sonnet" })({ ...input, signal: stopped.signal }).catch((e: unknown) => e);
    expect((early as InstanceType<typeof VerifySessionError>).kind).toBe("stopped");
  });

  it("provider trouble (overload, limits, the network) is its own kind: the night stops", async () => {
    for (const text of ["API Error: 529 overloaded_error", "Claude AI usage limit reached", "rate_limit_error"]) {
      fake.next = async function* () { yield { type: "result", subtype: "success", is_error: true, result: text }; };
      const err = await sdkVerifySession({ model: "sonnet" })(input).catch((e: unknown) => e);
      expect((err as InstanceType<typeof VerifySessionError>).kind).toBe("provider");
      expect((err as Error).message).toBe(VERIFY_SESSION_REASONS.provider);
    }
    fake.next = async function* () { yield await Promise.reject(new Error("fetch failed: ECONNRESET")); };
    const thrown = await sdkVerifySession({ model: "sonnet" })(input).catch((e: unknown) => e);
    expect((thrown as InstanceType<typeof VerifySessionError>).kind).toBe("provider");
  });

  it("every limit, overload and server-error line the real CLI writes is provider trouble, and so is a result typed as one whatever its words", async () => {
    const kindOf = async (result: Record<string, unknown>) => {
      fake.next = async function* () { yield { type: "result", subtype: "success", is_error: true, ...result }; };
      return ((await sdkVerifySession({ model: "sonnet" })(input).catch((e: unknown) => e)) as InstanceType<typeof VerifySessionError>).kind;
    };
    for (const line of ["usage-limit", "api-error"].flatMap((name) => readCorpus(name).map(concreteLine))) {
      expect(await kindOf({ result: line }), line).toBe("provider");
    }
    expect(await kindOf({ result: "Worded some new way", api_error: "usage_limit_reached", api_error_status: 429 })).toBe("provider");
    expect(await kindOf({ result: "Worded some new way", api_error: "usage_limit_reached" })).toBe("provider");
    expect(await kindOf({ result: "Worded some new way", api_error_status: 429 })).toBe("provider");
    expect(await kindOf({ result: "Worded some new way", api_error_status: 529 })).toBe("provider");
    expect(await kindOf({ result: "Worded some new way", api_error_status: 400 })).toBe("error");
  });

  it("a stream that ends without a result is a failure (ended early), not a success, and says once that no usage came back", async () => {
    vi.mocked(log.info).mockClear();
    fake.next = async function* () { yield { type: "assistant" }; };
    const onUsage = vi.fn();
    const err = await sdkVerifySession({ model: "sonnet", onUsage })(input).catch((e: unknown) => e);
    expect((err as InstanceType<typeof VerifySessionError>).kind).toBe("ended-early");
    expect(onUsage).not.toHaveBeenCalled();
    expect(vi.mocked(log.info).mock.calls).toEqual([["Memory check: a session ended without usage (no result came back; its cost is not recorded)"]]);
  });

  it("times out (a session's own failure), and an abort from outside is the run being stopped", async () => {
    const hang = (args: QueryArgs) => (async function* () {
      yield await new Promise((_, reject) => args.options.abortController.signal.addEventListener("abort", () => reject(new Error("aborted"))));
    })();
    fake.next = hang;
    const timedOut = await sdkVerifySession({ model: "sonnet", timeoutMs: 10 })(input).catch((e: unknown) => e);
    expect((timedOut as InstanceType<typeof VerifySessionError>).kind).toBe("timeout");
    expect((timedOut as Error).message).toBe(VERIFY_SESSION_REASONS.timeout);
    fake.next = hang;
    const stop = new AbortController();
    const running = sdkVerifySession({ model: "sonnet" })({ ...input, signal: stop.signal }).catch((e: unknown) => e);
    stop.abort();
    expect(((await running) as InstanceType<typeof VerifySessionError>).kind).toBe("stopped");
  });
});
