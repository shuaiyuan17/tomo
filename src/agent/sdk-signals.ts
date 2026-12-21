/**
 * What the SDK says about a running turn (or the account) besides its content:
 * retries, rate-limit changes, refusals, tool progress, typed API errors,
 * prompt suggestions. Read here in one pure function and published on the
 * watch bus for the web UI.
 *
 * Read by shape, never imported from the SDK's types: an SDK release that
 * renames a field must degrade to "no signal", not fail the event loop.
 */

export type SdkErrorKind =
  | "authentication_failed" | "oauth_org_not_allowed" | "account_on_hold" | "verification_required"
  | "billing_error" | "rate_limit" | "overloaded" | "invalid_request" | "model_not_found"
  | "server_error" | "max_output_tokens" | "cloud_credential_error" | "unknown";

const ERROR_KINDS: ReadonlySet<string> = new Set<SdkErrorKind>([
  "authentication_failed", "oauth_org_not_allowed", "account_on_hold", "verification_required", "billing_error",
  "rate_limit", "overloaded", "invalid_request", "model_not_found", "server_error", "max_output_tokens",
  "cloud_credential_error", "unknown",
]);

type RateLimitStatus = "allowed" | "allowed_warning" | "rejected";

export type SdkSignal =
  /** The API call failed and the CLI is waiting to try again. */
  | { kind: "retry"; attempt: number; maxRetries: number; delayMs: number; error: SdkErrorKind; status?: number }
  /**
   * The subscription's rate-limit state changed. `resetsAt`: ms epoch. `utilization`: 0–100, rounded for display;
   * `rawUtilization`: the SDK's own number, unrounded (a 0–1 fraction, or 0–100 on some shapes) for the quota history.
   */
  | { kind: "rate_limit"; status: RateLimitStatus; limit?: string; resetsAt?: number; utilization?: number; rawUtilization?: number; overage?: boolean }
  /** The model declined; `fallbackModel` when the turn was retried on another one. */
  | { kind: "refusal"; model: string; fallbackModel?: string; category?: string }
  /** A tool call is still running. */
  | { kind: "tool_progress"; toolUseId: string; tool: string; elapsedSeconds: number }
  /** An assistant message ended on a typed API error. */
  | { kind: "error"; error: SdkErrorKind }
  /** The SDK's predicted next owner message (promptSuggestions). */
  | { kind: "suggestion"; text: string }
  /** The owner stopped the running turn. */
  | { kind: "stopped" }
  /** The SDK started (true) or finished (false) compacting the session's context (`system`/`status`). */
  | { kind: "compacting"; active: boolean };

const SUGGESTION_LIMIT = 300;
const MODEL_LIMIT = 128;

function errorKind(value: unknown): SdkErrorKind {
  return typeof value === "string" && ERROR_KINDS.has(value) ? value as SdkErrorKind : "unknown";
}
function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
function text(value: unknown, limit: number): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, limit) : undefined;
}
/** The SDK reports reset times in epoch seconds; anything already in ms is kept. */
function epochMs(value: unknown): number | undefined {
  const n = finite(value);
  if (n === undefined || n <= 0) return undefined;
  return n < 1e11 ? Math.round(n * 1000) : Math.round(n);
}
/** 0–1 fractions and 0–100 percentages both occur; the UI gets a percentage. */
function percent(value: unknown): number | undefined {
  const n = finite(value);
  if (n === undefined || n < 0) return undefined;
  return Math.min(100, Math.round(n <= 1 ? n * 100 : n));
}

/**
 * A predicted prompt can imitate the harness stamp every inbound message
 * carries (`[web · Wed 09/02 20:50 PDT] …`), because that is what the model
 * sees the owner "type". The chip must offer only what he would write.
 */
export function cleanSuggestion(value: unknown): string | undefined {
  const raw = text(value, SUGGESTION_LIMIT * 2);
  if (!raw) return undefined;
  const cleaned = raw.replace(/^(?:\[[^\]\n]{1,200}\]\s*)+/, "").replace(/\s+/g, " ").trim();
  if (!cleaned || isMetaSuggestion(cleaned)) return undefined;
  return cleaned.slice(0, SUGGESTION_LIMIT);
}

/**
 * The CLI asks the predictor for the owner's next words "or nothing", and
 * drops a few ways of saying "nothing" itself ("no obvious next", "stay
 * silent"). Others get through ("Not sure there's an obvious next step to
 * suggest here."): a hedge or refusal about the suggestion itself, never
 * something the owner would send.
 */
const META_SUGGESTION: readonly RegExp[] = [
  /^\W*(?:none|nothing|n\/a|no suggestion|empty|silence|\.\.\.|…)\W*$/i,
  /\bas an ai\b/i,
  /\bstay(?:s|ing)? silent\b|\bsilence\b/i,
  /\b(?:obvious|clear) next step\b/i,
  /\b(?:not sure|unsure|unclear|no|nothing|none|isn't|is not|don't|do not|can't|cannot|hard to)\b[^.!?]{0,40}\b(?:suggest\w*|predict\w*|next step|follow[- ]?up)\b/i,
  /(?:不确定|不太确定|没有|暂无|无法|想不到|不清楚|不好说).{0,12}(?:建议|下一步|后续)/u,
  /作为\s*(?:一个)?\s*AI|保持沉默/iu,
];

function isMetaSuggestion(suggestion: string): boolean {
  const s = suggestion.replace(/[\u2018\u2019]/g, "'");
  return META_SUGGESTION.some((re) => re.test(s));
}

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const LATIN_WORD = /[A-Za-z]+(?:'[A-Za-z]+)?/g;

/** True for text with CJK in it, false for text with letters and none, undefined for neither (an emoji, a number). */
export function writtenInCjk(value: string): boolean | undefined {
  if (CJK.test(value)) return true;
  return /\p{L}/u.test(value) ? false : undefined;
}

/**
 * A predicted message must be in the owner's language. `recentCjk`: whether
 * each of his last few messages (oldest first) was written in CJK. When most
 * were, an English sentence (three words or more, no CJK) is not his; a short
 * "ok" or "go ahead" still is.
 */
export function suggestionFitsLanguage(suggestion: string, recentCjk: readonly boolean[]): boolean {
  if (recentCjk.length === 0) return true;
  const cjk = recentCjk.filter(Boolean).length;
  if (cjk * 2 <= recentCjk.length) return true;
  if (CJK.test(suggestion)) return true;
  return (suggestion.match(LATIN_WORD)?.length ?? 0) < 3;
}

/** The signal an SDK event carries, if any. Subagent events (parent_tool_use_id) carry none. */
export function sdkSignalOf(event: unknown): SdkSignal | undefined {
  if (!event || typeof event !== "object") return undefined;
  const e = event as Record<string, unknown>;
  if (e.parent_tool_use_id) return undefined;

  if (e.type === "system") {
    if (e.subtype === "api_retry") {
      const attempt = finite(e.attempt);
      if (attempt === undefined) return undefined;
      const status = finite(e.error_status);
      return { kind: "retry", attempt, maxRetries: finite(e.max_retries) ?? attempt, delayMs: Math.max(0, finite(e.retry_delay_ms) ?? 0),
        error: errorKind(e.error), ...(status !== undefined ? { status } : {}) };
    }
    if (e.subtype === "status" && (e.status === "compacting" || e.status === null)) {
      // `compacting` while the SDK compacts, null once done. `requesting` (every
      // API call) would only flood the bus. The compact_boundary that follows a
      // compaction also ends it (status-reducer.ts).
      return { kind: "compacting", active: e.status === "compacting" };
    }
    if (e.subtype === "model_refusal_fallback" || e.subtype === "model_refusal_no_fallback") {
      // A subagent's or side question's fallback leaves the session model alone: not the owner's turn.
      if (e.scope === "local") return undefined;
      const model = text(e.original_model, MODEL_LIMIT);
      if (!model) return undefined;
      const fallbackModel = e.subtype === "model_refusal_fallback" ? text(e.fallback_model, MODEL_LIMIT) : undefined;
      const category = text(e.api_refusal_category, 64);
      return { kind: "refusal", model, ...(fallbackModel ? { fallbackModel } : {}), ...(category ? { category } : {}) };
    }
    return undefined;
  }

  if (e.type === "rate_limit_event") {
    const info = e.rate_limit_info as Record<string, unknown> | undefined;
    const status = info?.status;
    if (!info || (status !== "allowed" && status !== "allowed_warning" && status !== "rejected")) return undefined;
    const limit = text(info.rateLimitType, 64);
    const resetsAt = epochMs(info.resetsAt);
    const utilization = percent(info.utilization);
    const rawUtilization = utilization !== undefined ? finite(info.utilization) : undefined;
    return { kind: "rate_limit", status, ...(limit ? { limit } : {}), ...(resetsAt !== undefined ? { resetsAt } : {}),
      ...(utilization !== undefined ? { utilization } : {}), ...(rawUtilization !== undefined ? { rawUtilization } : {}), ...(info.isUsingOverage === true ? { overage: true } : {}) };
  }

  if (e.type === "tool_progress") {
    const toolUseId = text(e.tool_use_id, 128);
    const tool = text(e.tool_name, 128);
    const elapsedSeconds = finite(e.elapsed_time_seconds);
    if (!toolUseId || !tool || elapsedSeconds === undefined) return undefined;
    return { kind: "tool_progress", toolUseId, tool, elapsedSeconds: Math.max(0, Math.round(elapsedSeconds)) };
  }

  if (e.type === "assistant" && typeof e.error === "string") return { kind: "error", error: errorKind(e.error) };

  if (e.type === "prompt_suggestion") {
    const suggestion = cleanSuggestion(e.suggestion);
    return suggestion ? { kind: "suggestion", text: suggestion } : undefined;
  }
  return undefined;
}
