import { query } from "@anthropic-ai/claude-agent-sdk";
import { tmpdir } from "node:os";
import { profileMonitorForModel, requireAvailableProfile } from "../agent/subscription-routing.js";
import { buildSdkEnv } from "../agent/sdk-options.js";
import { resolveModelName } from "../models.js";
import { cumulativeModelCounters, type ModelTurnUsage, type SdkResultLike } from "../agent/sdk-result.js";
import { errorMessage } from "../error-text.js";
import { log } from "../logger.js";
import type { StretchForSummary } from "./force-compact.js";
import { FORCE_SUMMARY_SYSTEM_PROMPT, FORCE_SUMMARY_TIMEOUT_MS, forceSummaryPrompt } from "./force-summary-prompt.js";
import { CROSS_SESSION_SETTINGS } from "../agent/cross-session-guard.js";

/**
 * The summary call of a forced compaction (`lcm/force-compact.ts`, step 3).
 *
 * The session being compacted cannot write its own summary — it is the thing
 * that no longer fits — so this is a separate, clean model call: a fresh CLI
 * child through the same SDK path (and the same auth/routing env) the live
 * sessions use, with NOTHING of the session's context: no system prompt
 * beyond the summary instructions (force-summary-prompt.ts), no tools, no MCP servers, no settings files,
 * no plugins, one turn, and nothing persisted to disk. Its only input is the
 * original text of the stretch being replaced.
 */

export { FORCE_SUMMARY_TIMEOUT_MS };

export interface ForceSummarizerOptions {
  /** Model alias or id (config lcm.forceCompactModel). */
  model: string;
  timeoutMs?: number;
  /** Shutdown: aborts the call. */
  signal?: AbortSignal;
  /**
   * The Claude account the compacted conversation is bound to (subscription
   * profiles; asked only when they are on). The call runs on that account:
   * without failover the conversation's text never goes to another account;
   * a full bound account is still the one asked, the call fails there and the
   * caller archives instead. Required, so a caller cannot drop it silently:
   * one with no conversation to bind passes `() => undefined`.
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

/** Build the summary function `forceCompactSession` is given. Throws on any failure (the caller falls back to archiving). */
export function sdkForceSummarizer(opts: ForceSummarizerOptions): (stretch: StretchForSummary) => Promise<string> {
  return async (stretch) => {
    const model = resolveModelName(opts.model) ?? opts.model;
    const abortController = new AbortController();
    const timer = setTimeout(() => abortController.abort(), opts.timeoutMs ?? FORCE_SUMMARY_TIMEOUT_MS);
    const onAbort = () => abortController.abort();
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const prompt = forceSummaryPrompt(stretch);
    try {
      const monitor = profileMonitorForModel(model);
      const subscriptionProfile = monitor ? await requireAvailableProfile(monitor, opts.boundProfile()) : undefined;
      const q = query({
        prompt,
        options: {
          model,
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
          // The CLI titles a new session with a second model call fed the
          // same first prompt — here that would double the cost of a call
          // whose input runs to about 150K estimated tokens
          // (FORCE_COMPACT_MAX_INPUT_TOKENS): DISABLE_TERMINAL_TITLE turns
          // titling off. And its own retries back off for minutes on an
          // overloaded API while the session is held; this call has a
          // fallback (archiving), so two retries are enough.
          env: {
            ...buildSdkEnv({ disableAutoCompact: true, model, subscriptionProfile }),
            CLAUDE_CODE_DISABLE_TERMINAL_TITLE: "1",
            CLAUDE_CODE_MAX_RETRIES: "2",
          },
        },
      });
      let text = "";
      for await (const msg of q) {
        if (msg.type === "result") {
          try {
            opts.onUsage?.(sdkCallUsage(msg as unknown as SdkResultLike, model));
          } catch (err) {
            log.warn({ err: errorMessage(err) }, "Forced compaction: could not record the summary call's usage");
          }
          if (msg.subtype !== "success" || msg.is_error) {
            const detail = msg.subtype === "success" ? msg.result : (msg as { errors?: string[] }).errors?.join("; ");
            throw new Error(`summary call failed (${msg.subtype}): ${detail ?? "no detail"}`);
          }
          text = msg.result ?? "";
        }
      }
      return text;
    } catch (err) {
      log.warn({ err: errorMessage(err), model }, "Forced compaction: the summary call failed");
      throw err;
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
    }
  };
}

/**
 * What one fresh CLI call cost, from its result message: for the usage
 * ledger (a forced compaction's summary, the nightly memory check).
 */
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
 * The call per model for the ledger. The result's `modelUsage` when its
 * costs add up to the call's total (a fresh CLI, so its counters are this
 * call's own); a single model whose cost is missing gets the total; when
 * there is no `modelUsage`, the whole call goes under the model asked for.
 * A split that does not add up and cannot be mended is left out (undefined):
 * the row's cost then shows as unsplit, never as missing from "By model".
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
  if (entries.length === 1) return { [entries[0][0]]: { ...entries[0][1], costUsd } };
  return undefined;
}
