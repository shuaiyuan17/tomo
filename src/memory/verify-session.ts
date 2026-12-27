import { query, type SDKResultMessage, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { tmpdir } from "node:os";
import { log } from "../logger.js";
import { buildSdkEnv } from "../agent/sdk-options.js";
import type { SdkResultLike } from "../agent/sdk-result.js";
import { toClaudeMcpServer } from "../mcp/claude-server.js";
import { adaptiveThinkingFor, resolveModelName } from "../models.js";
import { sdkCallUsage, type ForceSummaryUsage } from "../lcm/force-summarizer.js";
import type { RuntimeTool } from "../runtime/types.js";
import { CROSS_SESSION_SETTINGS } from "../agent/cross-session-guard.js";
import { errorMessage } from "../error-text.js";

/**
 * A fresh CLI child as in `lcm/force-summarizer.ts`, with the check's own
 * system prompt and exactly the tools handed in: no built-ins, other MCP,
 * settings, CLAUDE.md, plugins, skills or subagents; cwd outside the
 * workspace; nothing persisted or sent. Its one output is what `report_checks`
 * collects.
 */
export type VerifySession = (input: { systemPrompt: string; prompt: string; tools: readonly RuntimeTool[]; signal: AbortSignal }) => Promise<void>;

/** The check's own MCP server name: the tools reach the model as `mcp__tomo-verify__<name>`. */
export const VERIFY_MCP_NAME = "tomo-verify";
/** One session may take this long before it is stopped (and counts as failed). */
export const VERIFY_SESSION_TIMEOUT_MS = 20 * 60 * 1000;
/** Each search is a turn; enough for about 50 changes with a few searches each. */
const VERIFY_SESSION_MAX_TURNS = 150;

/** `unavailable`, `provider` and `stopped` would end every later session too, so the night stops; the rest are this session's own. */
export type VerifySessionFailure = "unavailable" | "provider" | "stopped" | "timeout" | "max-turns" | "ended-early" | "error";

/** Fixed text, never the SDK's or the model's words. */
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
const PROVIDER = /rate.?limit|usage limit|you['’]ve hit (?:your )?(?:[\w-]+ ){0,2}limit\b|temporarily limiting requests|overloaded|\b(?:429|529)\b|API Error: 5\d\d\b|ECONNRESET|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|fetch failed|socket hang up|network|connection (?:error|refused|reset)/i;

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

/**
 * Provider trouble by the result's typed fields, read by shape: a 429 or a 5xx
 * the CLI gave up on (`api_error_status`), or the plan's limit (`api_error`).
 */
function typedProviderFailure(msg: SDKResultMessage): boolean {
  const typed = msg as { api_error_status?: unknown; api_error?: unknown };
  const status = typed.api_error_status;
  return typed.api_error === "usage_limit_reached" || status === 429 || (typeof status === "number" && status >= 500 && status < 600);
}

/** What a result that is not a success fails the session with. The SDK's words are only matched, never kept: the reason is fixed text. */
function resultFailure(msg: SDKResultMessage): VerifySessionError | VerifyUnavailableError {
  const detail = msg.subtype === "success" ? msg.result : (msg as { errors?: string[] }).errors?.join("; ");
  const kind = typedProviderFailure(msg) ? "provider" : classify(detail ?? "");
  if (kind === "unavailable") return new VerifyUnavailableError();
  if (kind) return new VerifySessionError(kind);
  return new VerifySessionError(msg.subtype === "error_max_turns" ? "max-turns" : "error");
}

/** What a session that threw fails with: its own failure as it is, else stopped or timed out (as the run says then), else what the error names. */
function sessionFailure(err: unknown, aborted: boolean, timedOut: boolean): VerifySessionError | VerifyUnavailableError {
  if (err instanceof VerifySessionError && err.kind !== "ended-early") return err;
  if (aborted) return new VerifySessionError("stopped", { cause: err });
  if (timedOut) return new VerifySessionError("timeout", { cause: err });
  if (err instanceof VerifySessionError) return err;
  const kind = classify(errorMessage(err));
  if (kind === "unavailable") return new VerifyUnavailableError({ cause: err });
  return new VerifySessionError(kind ?? "error", { cause: err });
}

export function sdkVerifySession(opts: SdkVerifySessionOptions): VerifySession {
  return async ({ systemPrompt, prompt, tools, signal }) => {
    const model = resolveModelName(opts.model) ?? opts.model;
    const thinking = adaptiveThinkingFor(model, false);
    const abortController = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; abortController.abort(); }, opts.timeoutMs ?? VERIFY_SESSION_TIMEOUT_MS);
    const onAbort = () => abortController.abort();
    if (signal.aborted) abortController.abort();
    else signal.addEventListener("abort", onAbort, { once: true });
    // These are the only tools; `dontAsk` refuses everything else, never
    // prompting (no canUseTool: allowedTools would shadow it).
    const allowed = verifyAllowedToolNames(tools);
    // SDK MCP tools are served over stdin, so the input stream stays open
    // until the result, or it closes under a tool call.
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
          ...(thinking ? { thinking } : {}),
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
        if (msg.subtype !== "success" || msg.is_error) throw resultFailure(msg);
      }
      if (!gotResult) throw new VerifySessionError("ended-early");
    } catch (err) {
      if (!gotResult) {
        log.info("Memory check: a session ended without usage (no result came back; its cost is not recorded)");
      }
      throw sessionFailure(err, signal.aborted, timedOut);
    } finally {
      finished();
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  };
}
