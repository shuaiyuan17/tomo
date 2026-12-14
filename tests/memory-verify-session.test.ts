import { describe, expect, it, vi } from "vitest";
import { tmpdir } from "node:os";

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

const { sdkVerifySession, VerifyUnavailableError, VERIFY_MCP_NAME, verifyAllowedToolNames } = await import("../src/memory/verify-session.js");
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
      systemPrompt: "SYS", tools: [], strictMcpConfig: true, settingSources: [], plugins: [], skills: [], agents: {},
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

  it("pre-approves only its own tools and denies the rest without asking (dontAsk)", async () => {
    await sdkVerifySession({ model: "sonnet" })(input);
    const { options } = calls.at(-1)!;
    expect(options.permissionMode).toBe("dontAsk");
    expect(options).not.toHaveProperty("canUseTool");
    expect((options.allowedTools as string[]).every((n) => n.startsWith(`mcp__${VERIFY_MCP_NAME}__`))).toBe(true);
    expect(options.disallowedTools).toBeUndefined();
  });

  it("an error result fails the session; one that says Claude is not signed in makes it unavailable (the night is skipped)", async () => {
    fake.next = async function* () { yield { type: "result", subtype: "error_max_turns", is_error: true, errors: ["max turns"] }; };
    await expect(sdkVerifySession({ model: "sonnet" })(input)).rejects.toThrow("the check session ended with error_max_turns");
    fake.next = async function* () { yield { type: "result", subtype: "success", is_error: true, result: "Not logged in · Please run /login" }; };
    await expect(sdkVerifySession({ model: "sonnet" })(input)).rejects.toBeInstanceOf(VerifyUnavailableError);
  });

  it("times out", async () => {
    fake.next = (args) => (async function* () {
      yield await new Promise((_, reject) => args.options.abortController.signal.addEventListener("abort", () => reject(new Error("aborted"))));
    })();
    await expect(sdkVerifySession({ model: "sonnet", timeoutMs: 10 })(input)).rejects.toThrow("the check session timed out");
  });
});
