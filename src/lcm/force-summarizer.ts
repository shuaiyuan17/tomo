import { query } from "@anthropic-ai/claude-agent-sdk";
import { tmpdir } from "node:os";
import { profileMonitorForModel, requireAvailableProfile } from "../agent/subscription-routing.js";
import { claudeExecutableOption } from "../agent/claude-login.js";
import { buildSdkEnv } from "../agent/sdk-options.js";
import { adaptiveThinkingFor, resolveModelName } from "../models.js";
import { cumulativeModelCounters, type ModelTurnUsage, type SdkResultLike } from "../agent/sdk-result.js";
import { errorMessage } from "../error-text.js";
import { log } from "../logger.js";
import { sdkSignalOf } from "../agent/sdk-signals.js";
import { SummaryCallError, summaryRetryOf, type SummaryCallEvidence } from "./summary-failure.js";
import type { StretchForSummary } from "./force-compact.js";
import { FORCE_SUMMARY_SYSTEM_PROMPT, FORCE_SUMMARY_TIMEOUT_MS, forceSummaryPrompt } from "./force-summary-prompt.js";
import { CROSS_SESSION_SETTINGS } from "../agent/cross-session-guard.js";

/**
 * A clean model call (same SDK path, auth and routing env) with no tools, MCP,
 * settings, plugins or persistence; its only input is the stretch's original
 * text.
 */


export interface ForceSummarizerOptions {
  /** Model alias or id (config lcm.forceCompactModel). */
  model: string;
  timeoutMs?: number;
  /** Shutdown: aborts the call. */
  signal?: AbortSignal;
  /**
   * Runs on the conversation's bound account (without failover its text never
   * goes elsewhere; a full account fails and the stretch waits). Required:
   * pass `() => undefined` when there is none.
   */
  boundProfile: () => string | undefined;
  /** What the call cost, from its SDK result (success or not): for the usage ledger. */
  onUsage?: (u: ForceSummaryUsage) => void;
}

export interface ForceSummaryUsage {
  costUsd: number;
  tokens: { input: number; output: number; cacheRead: number; cacheCreated: number };
  durationMs?: number;
  numTurns?: number;
  subtype: string;
  model: string;
  /** The call per model, as the ledger's `models` (see summaryModels); absent when the split does not add up. */
  models?: Record<string, ModelTurnUsage>;
}

/** Build the summary function `forceCompactSession` is given. Throws a SummaryCallError on any failure: the caller waits or archives by its `retry`. */
export function sdkForceSummarizer(opts: ForceSummarizerOptions): (stretch: StretchForSummary) => Promise<string> {
  return async (stretch) => {
    const model = resolveModelName(opts.model) ?? opts.model;
    const thinking = adaptiveThinkingFor(model, false);
    const abortController = new AbortController();
    let timedOut = false;
    let evidence: SummaryCallEvidence = {};
    /** The CLI's own words, without this module's prefix. */
    let detail: string | undefined;
    const timer = setTimeout(() => { timedOut = true; abortController.abort(); }, opts.timeoutMs ?? FORCE_SUMMARY_TIMEOUT_MS);
    const onAbort = () => abortController.abort();
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const prompt = forceSummaryPrompt(stretch);
    try {
      const monitor = profileMonitorForModel(model);
      const subscriptionProfile = monitor ? await requireAvailableProfile(monitor, opts.boundProfile())
        // Thrown only when every account is at its limit.
        .catch((err: unknown) => { evidence = { limited: true }; throw err; }) : undefined;
      const q = query({
        prompt,
        options: {
          model,
          ...(thinking ? { thinking } : {}),
          systemPrompt: FORCE_SUMMARY_SYSTEM_PROMPT,
          tools: [],
          allowedTools: [],
          mcpServers: {},
          strictMcpConfig: true,
          settingSources: [],
          // No message from another Claude session on the machine reaches it
          // (agent/cross-session-guard.ts). Over stdin, as on the live sessions.
          settingsDelivery: "initialize",
          settings: { ...CROSS_SESSION_SETTINGS },
          plugins: [],
          // No maxTurns: with no tools there is no second round to cap.
          persistSession: false,
          cwd: tmpdir(),
          abortController,
          ...claudeExecutableOption(),
          // No session title call (it would double the cost) and two retries:
          // the session is held meanwhile, and a failed stretch only waits.
          env: {
            ...buildSdkEnv({ disableAutoCompact: true, model, subscriptionProfile }),
            CLAUDE_CODE_DISABLE_TERMINAL_TITLE: "1",
            CLAUDE_CODE_MAX_RETRIES: "2",
          },
        },
      });
      let text = "";
      let answerFailed = false;
      for await (const msg of q) {
        evidence = noteEvidence(evidence, msg);
        if (msg.type === "assistant") answerFailed = typeof msg.error === "string";
        if (msg.type === "result") {
          try {
            opts.onUsage?.(sdkCallUsage(msg as unknown as SdkResultLike, model));
          } catch (err) {
            log.warn({ err: errorMessage(err) }, "Forced compaction: could not record the summary call's usage");
          }
          if (msg.subtype !== "success" || msg.is_error || answerFailed) {
            detail = msg.subtype === "success" ? msg.result : (msg as { errors?: string[] }).errors?.join("; ");
            throw new Error(`summary call failed (${msg.subtype}): ${detail ?? "no detail"}`);
          }
          text = msg.result ?? "";
        }
      }
      return text;
    } catch (err) {
      const retry = summaryRetryOf(detail ?? errorMessage(err), evidence);
      const { resetsAt } = evidence;
      log.warn({ err: errorMessage(err), model, retry, timedOut, kind: evidence.kind, status: evidence.status, resetsAt }, "Forced compaction: the summary call failed");
      throw new SummaryCallError(timedOut ? `summary call timed out: ${errorMessage(err)}` : errorMessage(err), retry, resetsAt, { cause: err });
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
    }
  };
}

/** What one SDK event adds to why the call may fail. An answer clears the retries before it. */
function noteEvidence(before: SummaryCallEvidence, msg: unknown): SummaryCallEvidence {
  const { type, api_error_status: status } = msg as { type?: string; api_error_status?: number | null };
  if (type === "result") return typeof status === "number" ? { ...before, status } : before;
  const signal = sdkSignalOf(msg);
  if (signal?.kind === "rate_limit") {
    return signal.status === "rejected" ? { ...before, limited: true, ...(signal.resetsAt !== undefined ? { resetsAt: signal.resetsAt } : {}) } : before;
  }
  // A final error frame says why on its own: a status an earlier retry named is not its.
  if (signal?.kind === "error") return { ...before, kind: signal.error, planLimit: signal.planLimit ? true : undefined, status: undefined };
  if (signal?.kind === "retry") return { ...before, kind: signal.error, planLimit: undefined, status: signal.status };
  return type === "assistant" ? { ...before, kind: undefined, planLimit: undefined, status: undefined } : before;
}

/** For the usage ledger. */
export function sdkCallUsage(result: SdkResultLike, model: string): ForceSummaryUsage {
  const r = result as SdkResultLike & { usage?: Record<string, number> };
  const tokens = {
    input: r.usage?.input_tokens ?? 0, output: r.usage?.output_tokens ?? 0,
    cacheRead: r.usage?.cache_read_input_tokens ?? 0, cacheCreated: r.usage?.cache_creation_input_tokens ?? 0,
  };
  const costUsd = r.total_cost_usd ?? 0;
  return {
    costUsd,
    tokens,
    models: summaryModels(r, model, tokens, costUsd),
    ...(r.duration_ms !== undefined ? { durationMs: r.duration_ms } : {}),
    ...(r.num_turns !== undefined ? { numTurns: r.num_turns } : {}),
    subtype: r.subtype,
    model,
  };
}

/**
 * `modelUsage` when it adds up to the total; a single model missing a cost
 * gets the total; none: all under the model asked for. A split that cannot be
 * mended is left out, so the cost shows as unsplit.
 */
export function summaryModels(
  result: SdkResultLike,
  model: string,
  tokens: { input: number; output: number; cacheRead: number; cacheCreated: number },
  costUsd: number,
): Record<string, ModelTurnUsage> | undefined {
  const split = cumulativeModelCounters(result);
  if (!split) return { [model]: { ...tokens, webSearch: 0, costUsd } };
  const entries = Object.entries(split);
  const sum = entries.reduce((total, [, m]) => total + m.costUsd, 0);
  if (Math.abs(sum - costUsd) <= 1e-9 * Math.max(1, costUsd)) return split;
  const [only] = entries;
  if (entries.length === 1 && only) return { [only[0]]: { ...only[1], costUsd } };
  return undefined;
}
