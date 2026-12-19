import { query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { tmpdir } from "node:os";
import { log } from "../logger.js";
import { buildSdkEnv } from "../agent/sdk-options.js";
import type { SdkResultLike } from "../agent/sdk-result.js";
import { toClaudeMcpServer } from "../mcp/claude-server.js";
import { resolveModelName } from "../models.js";
import { sdkCallUsage, type ForceSummaryUsage } from "../lcm/force-summarizer.js";
import type { RuntimeTool } from "../runtime/types.js";
import { CROSS_SESSION_SETTINGS } from "../agent/cross-session-guard.js";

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

/**
 * How a check session ended without completing. `unavailable` (Claude
 * cannot be used: not signed in, the CLI missing), `provider` (a rate or
 * usage limit, an overload, the network) and `stopped` (the run was
 * aborted: shutdown, Ctrl-C) would end every later session the same way, so
 * the night stops; the others are this session's own and the next chunk
 * still runs.
 */
export type VerifySessionFailure = "unavailable" | "provider" | "stopped" | "timeout" | "max-turns" | "ended-early" | "error";

/**
 * The reason recorded for each (memory_runs.reason, the log, status): fixed
 * text written here, never the SDK's or the model's words.
 */
export const VERIFY_SESSION_REASONS: Readonly<Record<VerifySessionFailure, string>> = {
  unavailable: "Claude is not available (not signed in, or the Claude CLI could not start)",
  provider: "Claude could not take the work (a rate or usage limit, an overload, or the network)",
  stopped: "the check was stopped",
  timeout: "a check session timed out",
  "max-turns": "a check session ran out of turns",
  "ended-early": "a check session ended without a result",
  error: "a check session ended with an error",
};

/** A check session that did not complete, with how (its message is the fixed reason). */
export class VerifySessionError extends Error {
  constructor(readonly kind: VerifySessionFailure, options?: ErrorOptions) {
    super(VERIFY_SESSION_REASONS[kind], options);
  }
}

/** Claude cannot be used at all: the run is skipped, not failed. */
export class VerifyUnavailableError extends VerifySessionError {
  constructor(options?: ErrorOptions) {
    super("unavailable", options);
  }
}

/** Trouble on the provider's side or on the way to it: every later session would meet it too. */
const PROVIDER = /rate.?limit|usage limit|overloaded|\b(?:429|529)\b|ECONNRESET|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|fetch failed|socket hang up|network|connection (?:error|refused|reset)/i;

/** Which failure an error text names (only matched: the text itself is never kept). */
function classify(text: string): "unavailable" | "provider" | undefined {
  if (UNAVAILABLE.test(text)) return "unavailable";
  if (PROVIDER.test(text)) return "provider";
  return undefined;
}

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
    let gotResult = false;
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
          // No message from another Claude session on the machine reaches it
          // (agent/cross-session-guard.ts). Over stdin, as on the live sessions.
          settingsDelivery: "initialize",
          settings: { ...CROSS_SESSION_SETTINGS },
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
        gotResult = true;
        finished();
        const r = msg as unknown as SdkResultLike;
        try { opts.onUsage?.(sdkCallUsage(r, model)); } catch { /* bookkeeping only */ }
        if (msg.subtype !== "success" || msg.is_error) {
          const detail = msg.subtype === "success" ? msg.result : (msg as { errors?: string[] }).errors?.join("; ");
          // The detail is only matched, never kept: the reason is fixed text.
          const kind = classify(detail ?? "");
          if (kind === "unavailable") throw new VerifyUnavailableError();
          if (kind) throw new VerifySessionError(kind);
          throw new VerifySessionError(msg.subtype === "error_max_turns" ? "max-turns" : "error");
        }
      }
      if (!gotResult) throw new VerifySessionError("ended-early");
    } catch (err) {
      if (!gotResult) {
        // No result message, so nothing to account the session's cost from.
        log.info("Memory check: a session ended without usage (no result came back; its cost is not recorded)");
      }
      if (err instanceof VerifySessionError && err.kind !== "ended-early") throw err;
      if (signal.aborted) throw new VerifySessionError("stopped", { cause: err });
      if (timedOut) throw new VerifySessionError("timeout", { cause: err });
      if (err instanceof VerifySessionError) throw err;
      const kind = classify(err instanceof Error ? err.message : String(err));
      if (kind === "unavailable") throw new VerifyUnavailableError({ cause: err });
      throw new VerifySessionError(kind ?? "error", { cause: err });
    } finally {
      finished();
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  };
}
