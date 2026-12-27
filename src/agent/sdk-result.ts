/** SDK result classification for one LiveSession turn: fabricated replies, result errors, token totals. */

import type { ModelCounters, UsageBaseline } from "../sessions/types.js";
import type { TypedApiError } from "./api-errors.js";

/**
 * A steered message merged into the in-flight turn, whose owner request
 * delivers the combined response. Safe as "" because a textless turn resolves
 * EMPTY_REPLY.
 */
export const STEER_MERGED = "";
/**
 * A turn that ended with no reply text and no literal NO_REPLY: silent like
 * NO_REPLY but reported (TurnSpec.onEmpty, cron's "empty"); swapped for
 * NO_REPLY before delivery or recording.
 */
export const EMPTY_REPLY = "[empty reply]";
export const QUERY_TIMEOUT_ERROR_PREFIX = "Query timed out after";

/** Fabricated reply for a turn the CLI cut short at the per-query budget. */
const MAX_BUDGET_RESPONSE = "I hit the spending limit for this turn before finishing.";
/** Fabricated reply for a turn that died inside the CLI (`error_during_execution` and friends). */
export const EXECUTION_ERROR_RESPONSE = "Something went wrong while I was working on that and the turn stopped early.";

/** The slice of `SDKResultMessage` read here, typed by hand so a new subtype still compiles (it reads as an execution error). */
export interface SdkResultLike {
  subtype: string;
  is_error?: boolean;
  /** Error subtypes: why the turn stopped. */
  errors?: string[];
  /** `success` subtype: the final assistant text, or with `is_error` the API error text. */
  result?: string;
  num_turns?: number;
  /** The client uuid of the last user message this turn consumed; absent on CLI-started turns and older CLIs. */
  user_message_uuid?: string;
  user_message_uuids?: string[];
  /** Set when the CLI started the turn itself, e.g. `{ kind: "task-notification" }`. */
  origin?: { kind?: string };
  duration_ms?: number;
  duration_api_ms?: number;
  total_cost_usd?: number;
  usage?: Record<string, unknown>;
  modelUsage?: Record<string, {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadInputTokens?: number;
    cacheCreationInputTokens?: number;
    cacheCreationEphemeral5mInputTokens?: number;
    cacheCreationEphemeral1hInputTokens?: number;
    thinkingTokens?: number;
    webSearchRequests?: number;
    costUSD?: number;
    costBasis?: string;
  }>;
  session_id?: string;
}

export interface TokenTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheCreated: number;
}

/** Cumulative `modelUsage` summed across models; null when the result has none. */
export function cumulativeModelTokens(result: SdkResultLike): TokenTotals | null {
  const models = result.modelUsage ? Object.values(result.modelUsage) : [];
  if (models.length === 0) return null;
  return models.reduce<TokenTotals>((acc, m) => ({
    input: acc.input + (m.inputTokens ?? 0),
    output: acc.output + (m.outputTokens ?? 0),
    cacheRead: acc.cacheRead + (m.cacheReadInputTokens ?? 0),
    cacheCreated: acc.cacheCreated + (m.cacheCreationInputTokens ?? 0),
  }), { input: 0, output: 0, cacheRead: 0, cacheCreated: 0 });
}

/** Cumulative `modelUsage` per model; null when the result has none. */
export function cumulativeModelCounters(result: SdkResultLike): Record<string, ModelCounters> | null {
  const entries = result.modelUsage ? Object.entries(result.modelUsage) : [];
  if (entries.length === 0) return null;
  const out: Record<string, ModelCounters> = {};
  for (const [model, m] of entries) {
    out[model] = {
      input: m.inputTokens ?? 0,
      output: m.outputTokens ?? 0,
      cacheRead: m.cacheReadInputTokens ?? 0,
      cacheCreated: m.cacheCreationInputTokens ?? 0,
      ...(m.cacheCreationEphemeral5mInputTokens !== undefined ? { cacheCreated5m: m.cacheCreationEphemeral5mInputTokens } : {}),
      ...(m.cacheCreationEphemeral1hInputTokens !== undefined ? { cacheCreated1h: m.cacheCreationEphemeral1hInputTokens } : {}),
      ...(m.thinkingTokens !== undefined ? { thinking: m.thinkingTokens } : {}),
      webSearch: m.webSearchRequests ?? 0,
      costUsd: m.costUSD ?? 0,
    };
  }
  return out;
}

/** One model's share of one turn: its counter deltas plus the price table used. */
export type ModelTurnUsage = ModelCounters & { costBasis?: string };

const COUNTER_KEYS = ["input", "output", "cacheRead", "cacheCreated", "cacheCreated5m", "cacheCreated1h", "thinking", "webSearch", "costUsd"] as const;

/**
 * This turn's per-model usage: `current` minus `previous` (null: all of it
 * is this turn's). Idle models are left out; unreported counters stay absent.
 */
export function modelUsageDelta(
  result: SdkResultLike,
  current: Record<string, ModelCounters>,
  previous: Record<string, ModelCounters> | null,
): Record<string, ModelTurnUsage> {
  const out: Record<string, ModelTurnUsage> = {};
  for (const [model, cur] of Object.entries(current)) {
    const prev = previous?.[model];
    const delta: Record<string, number> = {};
    let active = false;
    for (const key of COUNTER_KEYS) {
      const now = cur[key];
      if (now === undefined) continue;
      const value = now - (prev?.[key] ?? 0);
      delta[key] = value;
      if (value !== 0) active = true;
    }
    if (!active) continue;
    const basis = result.modelUsage?.[model]?.costBasis;
    out[model] = { ...(delta as unknown as ModelCounters), ...(basis ? { costBasis: basis } : {}) };
  }
  return out;
}

export function tokenSum(t: TokenTotals): number {
  return t.input + t.output + t.cacheRead + t.cacheCreated;
}

/** `usage`: main agent loop only, but already per-turn. */
export function mainLoopUsage(result: SdkResultLike): TokenTotals {
  const u = result.usage as Record<string, number> | undefined;
  return {
    input: u?.input_tokens ?? 0,
    output: u?.output_tokens ?? 0,
    cacheRead: u?.cache_read_input_tokens ?? 0,
    cacheCreated: u?.cache_creation_input_tokens ?? 0,
  };
}

/** The CLI's own API error, when it was the turn's last assistant message (`error` names the kind). */
export interface TurnApiError extends TypedApiError {
  /** The error line, as the CLI wrote it. */
  text: string;
  /** Before it, the turn made no tool call, produced no block of the model's own, and took in no steered message. */
  nothingRan: boolean;
}

/**
 * A turn the CLI ended on a non-success result, rejected through the normal
 * turn-error path (TurnErrorPolicy, cron's failed run). `message` is
 * owner-facing, or the API error text for an API-error result.
 */
export class SdkResultError extends Error {
  constructor(
    message: string,
    readonly subtype: string,
    readonly errors: string[] = [],
    /** `num_turns` from the result, when the SDK reported it. 0 = nothing ran. */
    readonly numTurns?: number,
    /** The typed API error the turn's last assistant message carried, if it ended on one. */
    readonly apiError?: Pick<TurnApiError, "kind" | "nothingRan" | "planLimit">,
  ) {
    super(message);
    this.name = "SdkResultError";
  }

  /**
   * The reply the model was cut short in (`aborted`), unshipped: TurnRunner
   * sends it with the error to each request in `turnIds` (owner and mirrored).
   */
  partialReply?: { text: string; outgoing: string; turnIds: string[] };

  /**
   * When the usage limit the turn failed on resets (ms epoch), from the SDK's
   * rate_limit event; absent when the turn ended before one arrived.
   */
  limitResetsAt?: number;
  /** The window that event named (`five_hour`, `seven_day_opus`, …), with `limitResetsAt`. */
  limitWindow?: string;

  /**
   * The login was refused before any work (a passing state on a fresh CLI's
   * first request): safe to send once more (resendAfterAuthFailure). A really
   * logged-out account fails again.
   */
  get isAuthFailureBeforeAnyWork(): boolean {
    return this.apiError?.kind === "authentication_failed" && this.apiError.nothingRan;
  }

  /** A resume that found no conversation (error result, zero turns, only that reason): safe to re-run fresh. */
  get isResumeMissing(): boolean {
    return this.subtype === "error_during_execution"
      && this.numTurns === 0
      && this.errors.length > 0
      && this.errors.every((e) => e.includes("No conversation found"));
  }
}

/**
 * The typed API error a thrown turn error carries, if it is a result error
 * that ended on one. A reset time the SDK's rejected rate_limit event named,
 * still ahead (`limitResetsAt`), marks the plan's limit too: a short rate
 * limit comes with none.
 */
export function typedApiErrorOf(err: unknown): TypedApiError | undefined {
  if (!(err instanceof SdkResultError) || !err.apiError) return undefined;
  const planLimit = err.apiError.planLimit === true || err.limitResetsAt !== undefined;
  return { kind: err.apiError.kind, ...(planLimit ? { planLimit } : {}) };
}

/**
 * Owner input that was to join a running turn which stopped being eligible
 * before injection: it goes back to the FIFO queue as its own turn. Not a failure.
 */
export class SteerDeclinedError extends Error {
  constructor() {
    super("Steer declined: the running turn is no longer eligible");
    this.name = "SteerDeclinedError";
  }
}

/**
 * A group-steered turn could not get a shared-prompt dm: session in time.
 * Nothing reached the model; never retried, never run on the full prompt.
 */
export class SharedPromptUnavailableError extends Error {
  constructor(readonly blocker: string) {
    super(`The session is busy (${blocker}) and could not be reloaded without the owner's private context in time; this turn was not run.`);
    this.name = "SharedPromptUnavailableError";
  }
}

/**
 * The turn was ended on purpose (/rewind, /new, a stopped task, a forced
 * compaction's interrupt): never retried (it would repeat what ran) and
 * nothing delivered. The default text names none of them, as a turn that
 * finds its dispatch's mark does not know which set it; a caller that knows
 * says so. Its message must not match the manager's "session closed" patterns.
 */
export class TurnInterruptedError extends Error {
  constructor(message = "Turn stopped.") {
    super(message);
    this.name = "TurnInterruptedError";
  }
}

/**
 * An error saying the CLI's child is gone, by its text, for R1, which reads
 * any error a session throws: it follows the SDK's wording in
 * `getProcessExitError` ("process exited with code N", "process terminated
 * by signal SIG…"), and Tomo's own for a send to a session already gone.
 */
export function saysCliGone(message: string): boolean {
  return /process (?:exited|terminated by signal)/i.test(message) || /session (?:is )?closed/i.test(message);
}

/**
 * The SDK's error for its child's death, by the `errorClass` its
 * `getProcessExitError` sets (bundled sdk.mjs of 0.3.357): it exited non-zero
 * or was killed by a signal. Not a death: an exit with code 0 (the stream just
 * ends), the SDK ending the child itself (`aborted`), a failed spawn, and the
 * "returned an error result" error it puts in place of a death after an error
 * result, which keeps no trace of what it replaced.
 */
export function cliDied(err: unknown): boolean {
  const errorClass = (err as { errorClass?: unknown } | null)?.errorClass;
  return errorClass === "process_exited_nonzero" || errorClass === "process_killed_by_signal";
}

/**
 * The CLI died under a turn with the owner's Stop pending on it
 * (`CliTurnTracker.stopPending`): what the session fails that turn with, the death as
 * its cause. The manager ends it stopped, never retried: the owner asked for
 * it to end, and a retry would run it again on a new CLI.
 */
export class StopOutlivedError extends Error {
  constructor(readonly died: Error) {
    super(died.message, { cause: died });
    this.name = "StopOutlivedError";
  }
}

/** Classify a turn-ending result: null for success, else the error to reject with (an unknown `error_*` subtype included). */
export function describeResultFailure(result: SdkResultLike, apiError?: TurnApiError): SdkResultError | null {
  const errors = result.errors ?? [];
  const typed = apiError ? { kind: apiError.kind, nothingRan: apiError.nothingRan, ...(apiError.planLimit ? { planLimit: true } : {}) } : undefined;
  switch (result.subtype) {
    case "success":
      // A turn whose last assistant message was the CLI's API error message
      // failed, whether or not the result says so: its only "answer" is that
      // error text, which must not pass for a reply.
      if (!result.is_error && !apiError) return null;
      return new SdkResultError(
        (result.is_error ? result.result?.trim() : "") || apiError?.text.trim() || "API Error: the turn ended on an API error",
        result.subtype, errors, result.num_turns, typed,
      );
    case "error_max_turns":
      // No session sets maxTurns, so the CLI has no cap to hit. A result that
      // says it hit one anyway just ended the turn: whatever it shipped stands.
      // An API error on the turn still fails it, as on a success result.
      if (!apiError) return null;
      return new SdkResultError(apiError.text.trim() || "API Error: the turn ended on an API error", result.subtype, errors, result.num_turns, typed);
    case "error_max_budget_usd":
      return new SdkResultError(MAX_BUDGET_RESPONSE, result.subtype, errors, undefined, typed);
    default:
      return result.subtype.startsWith("error") || result.is_error
        ? new SdkResultError(EXECUTION_ERROR_RESPONSE, result.subtype, errors, result.num_turns, typed)
        : null;
  }
}

export interface QueryResult {
  /** Cost of this turn only (delta of the SDK's cumulative per-process total). */
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  contextUsed: number;
  contextMax: number;
  contextBreakdown?: { name: string; tokens: number }[];
  /** No context reading from the SDK: `contextUsed` is a crude estimate, and ratio-driven actions must skip. */
  contextEstimated?: boolean;
  /**
   * The SDK's cumulative counters after this turn, the next resume's baseline;
   * null when untrustworthy (a reset, no `modelUsage` or id), sending it down
   * the no-baseline path.
   */
  usageBaseline?: UsageBaseline | null;
}
