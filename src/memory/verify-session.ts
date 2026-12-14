import { query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { tmpdir } from "node:os";
import { buildSdkEnv } from "../agent/sdk-options.js";
import type { SdkResultLike } from "../agent/sdk-result.js";
import { toClaudeMcpServer } from "../mcp/claude-server.js";
import { resolveModelName } from "../models.js";
import { sdkCallUsage, type ForceSummaryUsage } from "../lcm/force-summarizer.js";
import type { RuntimeTool } from "../runtime/types.js";

/**
 * One session of the nightly memory check (memory/verify.ts), the way
 * `lcm/force-summarizer.ts` makes its call: a fresh CLI child through the
 * same SDK path and auth env the live sessions use, with NOTHING of any
 * session's context. Its system prompt is the check's own; its tools are
 * exactly the ones handed in (an in-process MCP server: no built-in tools,
 * no other MCP server, no settings files, no CLAUDE.md, no plugins, no
 * skills, no subagents); its cwd is outside the workspace; nothing is
 * persisted; it sends nothing. Its one output is what its `report_checks`
 * tool collects in memory.
 */
export type VerifySession = (input: { systemPrompt: string; prompt: string; tools: readonly RuntimeTool[]; signal: AbortSignal }) => Promise<void>;

/** The check's own MCP server name: the tools reach the model as `mcp__tomo-verify__<name>`. */
export const VERIFY_MCP_NAME = "tomo-verify";
/** One session may take this long before it is stopped (and counts as failed). */
export const VERIFY_SESSION_TIMEOUT_MS = 20 * 60 * 1000;
/** Each search is a turn; enough for about 50 changes with a few searches each. */
export const VERIFY_SESSION_MAX_TURNS = 150;

/** Claude cannot be used at all (not signed in, the CLI missing): the run is skipped, not failed. */
export class VerifyUnavailableError extends Error {}

/** An SDK error that says Claude is not usable, as opposed to a call that went wrong. */
const UNAVAILABLE = /not logged in|please run \/login|invalid api key|authentication_error|authentication failed|OAuth token has expired|credit balance is too low|spawn \S+ ENOENT|executable not found/i;

export interface SdkVerifySessionOptions {
  /** Model alias or id (config memory.verify.model). */
  model: string;
  timeoutMs?: number;
  /** What each session cost, success or not: for the usage ledger. */
  onUsage?: (u: ForceSummaryUsage) => void;
}

/** The MCP-qualified names of `tools`, as the CLI knows them. */
export function verifyAllowedToolNames(tools: readonly RuntimeTool[]): string[] {
  return tools.map((t) => `mcp__${VERIFY_MCP_NAME}__${t.name}`);
}

export function sdkVerifySession(opts: SdkVerifySessionOptions): VerifySession {
  return async ({ systemPrompt, prompt, tools, signal }) => {
    const model = resolveModelName(opts.model) ?? opts.model;
    const abortController = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; abortController.abort(); }, opts.timeoutMs ?? VERIFY_SESSION_TIMEOUT_MS);
    const onAbort = () => abortController.abort();
    if (signal.aborted) abortController.abort();
    else signal.addEventListener("abort", onAbort, { once: true });
    // With `tools: []` and strictMcpConfig these are the only tools there
    // are; `dontAsk` denies anything not pre-approved here, never prompting.
    // (No canUseTool: the SDK warns that allowedTools shadow it for these
    // names, and `dontAsk` already refuses every other one.)
    const allowed = verifyAllowedToolNames(tools);
    // In-process (SDK) MCP tools are served over the control channel on the
    // CLI's stdin, so the prompt goes in streaming input mode: one user
    // message, and the stream held open until the result arrives (as the live
    // sessions keep theirs open), so stdin is not closed under a tool call.
    let finished!: () => void;
    const done = new Promise<void>((resolve) => { finished = resolve; });
    abortController.signal.addEventListener("abort", () => finished(), { once: true });
    const input = (async function* (): AsyncGenerator<SDKUserMessage> {
      yield { type: "user", message: { role: "user", content: prompt }, parent_tool_use_id: null };
      await done;
    })();
    try {
      const q = query({
        prompt: input,
        options: {
          model,
          systemPrompt,
          tools: [],
          allowedTools: allowed,
          permissionMode: "dontAsk",
          mcpServers: { [VERIFY_MCP_NAME]: toClaudeMcpServer(VERIFY_MCP_NAME, "0.1.0", tools) },
          strictMcpConfig: true,
          settingSources: [],
          plugins: [],
          skills: [],
          agents: {},
          maxTurns: VERIFY_SESSION_MAX_TURNS,
          persistSession: false,
          cwd: tmpdir(),
          abortController,
          // As the force summarizer: no second titling call, and a call that
          // can wait for tomorrow does not sit in minutes of retries.
          env: {
            ...buildSdkEnv({ disableAutoCompact: true, model }),
            CLAUDE_CODE_DISABLE_TERMINAL_TITLE: "1",
            CLAUDE_CODE_MAX_RETRIES: "2",
          },
        },
      });
      for await (const msg of q) {
        if (msg.type !== "result") continue;
        finished();
        const r = msg as unknown as SdkResultLike;
        try { opts.onUsage?.(sdkCallUsage(r, model)); } catch { /* bookkeeping only */ }
        if (msg.subtype !== "success" || msg.is_error) {
          const detail = msg.subtype === "success" ? msg.result : (msg as { errors?: string[] }).errors?.join("; ");
          if (UNAVAILABLE.test(detail ?? "")) throw new VerifyUnavailableError(`Claude is not available (${(detail ?? "").slice(0, 200)})`);
          throw new Error(`the check session ended with ${msg.subtype}${msg.is_error ? " (error)" : ""}`);
        }
      }
    } catch (err) {
      if (err instanceof VerifyUnavailableError) throw err;
      if (timedOut) throw new Error("the check session timed out", { cause: err });
      if (signal.aborted) throw new Error("the check was stopped", { cause: err });
      const text = err instanceof Error ? err.message : String(err);
      if (UNAVAILABLE.test(text)) throw new VerifyUnavailableError(`Claude is not available (${text.slice(0, 200)})`, { cause: err });
      throw err;
    } finally {
      finished();
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  };
}
