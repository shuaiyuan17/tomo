import { log } from "../logger.js";
import type { UsageBaseline } from "../sessions/types.js";
import { USAGE_LEDGER_VERSION, type UsageRecorder } from "../usage/ledger.js";
import type { QueryResult, SdkResultLike } from "./sdk-result.js";
import type { ReplyContext } from "./turn-request.js";
import { initialUsageCounters, stepUsage, type UsageCounters, type UsageStep } from "./usage-counters.js";

/**
 * Consecutive failed context readings before a warning: a few in a row mean
 * the pressure nudges are off for this session, which nothing else shows.
 */
export const ESTIMATED_READING_WARN_AFTER = 3;

/** What the SDK's `getContextUsage()` answers with, as far as the meter reads it. */
interface ContextReading {
  percentage: number;
  totalTokens: number;
  maxTokens: number;
  categories: Array<{ name: string; tokens: number }>;
}

export interface SessionUsageMeterDeps {
  sessionKey: string | undefined;
  /** One row per SDK result for the usage ledger. Must not throw (it is caught anyway). */
  recordUsage: UsageRecorder | undefined;
  /** Set when the session resumes an SDK session: per-turn deltas start from its baseline. */
  resumeFrom: { sdkSessionId: string; baseline?: UsageBaseline } | undefined;
  /** The SDK's own context reading; rejects when it cannot say. */
  readContext: () => Promise<ContextReading>;
  /** The session's current result, read when the context reading arrives: its context fields are filled in here. */
  lastResult: () => QueryResult | null;
}

/**
 * One live session's cost, token and context accounting: the SDK's cumulative
 * counters as last seen and as last committed to the usage ledger, the tool
 * calls since the last result, and the last context window the SDK reported.
 * The session tells it about each result; nothing here ends or fails a turn.
 */
export class SessionUsageMeter {
  /**
   * The last context window the SDK actually reported, carried across turns so
   * a transient `getContextUsage()` failure reports the real window rather
   * than a guess. 0 until the first successful reading.
   */
  private lastContextMax = 0;
  /** Consecutive turns whose context reading failed. Reset by any real one. */
  private estimatedReadingStreak = 0;
  /**
   * The SDK's cumulative counters as of the previous result, for the per-turn
   * figures in QueryResult (session stats). Advanced by every result.
   */
  private seenUsage: UsageCounters = initialUsageCounters();
  /** The same counters as of the last result whose ledger row is on disk (see UsageCounters). */
  private committedUsage: UsageCounters = initialUsageCounters();
  /** Root tool calls since the last result: the usage row's `tools`. */
  private toolUsesSinceResult = 0;

  constructor(private readonly deps: SessionUsageMeterDeps) {
    this.seenUsage = initialUsageCounters(deps.resumeFrom);
    this.committedUsage = initialUsageCounters(deps.resumeFrom);
  }

  /** A root tool call was seen: counted into the next usage row. */
  noteToolUse(): void {
    this.toolUsesSinceResult++;
  }

  /**
   * Per-turn cost and tokens for this result (session stats), plus the
   * cumulative baseline the next resume must start from. See stepUsage.
   */
  turnUsage(result: SdkResultLike, sessionId: string | null): UsageStep {
    const step = stepUsage(this.seenUsage, result, sessionId);
    if (step.noBaseline) {
      log.info(
        {
          session: this.deps.sessionKey,
          carriedTotalUsd: step.totalCost,
          baselineUsd: this.seenUsage.resume === "baseline" ? this.seenUsage.totalCost : undefined,
        },
        "First result after resume without a usable usage baseline; recording 0 cost for this turn",
      );
    }
    this.seenUsage = step.next;
    return step;
  }

  /**
   * This result's usage-ledger row. It carries both the turn's delta and the
   * cumulative snapshot it ends on, and the ledger is where a resume looks for
   * its baseline first, so one append records both and they cannot disagree.
   *
   * The delta is measured against the last row that landed (`committedUsage`),
   * computed only when this row's turn in the session's write queue comes
   * (`build`), after every earlier row has landed or failed. A row that fails
   * leaves the counters where they were: the next row carries its turn too.
   *
   * Every result goes through here, turns the CLI starts itself included.
   * Attribution is captured now from the request that owns the turn; a turn
   * the CLI started has none ("background"). Whatever goes wrong here, the
   * turn goes on.
   */
  recordResult(result: SdkResultLike, sessionId: string | null, ctx: ReplyContext | undefined): void {
    const tools = this.toolUsesSinceResult;
    this.toolUsesSinceResult = 0;
    const record = this.deps.recordUsage;
    const sessionKey = this.deps.sessionKey;
    if (!record || !sessionKey) return;
    const usage = ctx?.usage ?? { source: "background" as const };
    const ts = Date.now();
    let step: UsageStep | undefined;
    try {
      record(() => {
        step = stepUsage(this.committedUsage, result, sessionId);
        return {
          v: USAGE_LEDGER_VERSION,
          ts,
          sessionKey,
          ...(sessionId ? { sdkSessionId: sessionId } : {}),
          source: usage.source,
          ...(usage.jobId ? { jobId: usage.jobId } : {}),
          ...(usage.jobName ? { jobName: usage.jobName } : {}),
          ...(usage.taskId ? { taskId: usage.taskId } : {}),
          ...(ctx?.requestId ? { requestId: ctx.requestId } : {}),
          ...(usage.trigger ? { trigger: usage.trigger } : {}),
          ...(result.subtype !== "success" ? { subtype: result.subtype } : {}),
          // Unrounded: rounding is for display, never for the record.
          costUsd: step.costUsd,
          tokens: { ...step.tokens },
          ...(result.duration_ms !== undefined ? { durationMs: result.duration_ms } : {}),
          ...(result.duration_api_ms !== undefined ? { durationApiMs: result.duration_api_ms } : {}),
          ...(result.num_turns !== undefined ? { numTurns: result.num_turns } : {}),
          tools,
          ...(step.noBaseline ? { noBaseline: true as const } : {}),
          ...(step.models ? { models: step.models } : {}),
          ...(step.baseline ? { snapshot: step.baseline } : {}),
        };
      }, () => {
        if (step) this.committedUsage = step.next;
      });
    } catch (err) {
      log.warn({ err, session: sessionKey }, "Usage ledger row failed; turn unaffected");
    }
  }

  async logContextUsage(
    result: { subtype: string; num_turns?: number; duration_ms?: number },
    turnCost: number, totalCost: number,
    input: number, output: number, cacheRead: number, cacheCreated: number,
  ): Promise<void> {
    const contextInfo = await (async () => {
      try {
        const ctx = await this.deps.readContext();
        const pct = Math.round(ctx.percentage);
        this.lastContextMax = ctx.maxTokens;
        if (this.estimatedReadingStreak >= ESTIMATED_READING_WARN_AFTER) {
          log.info(
            { session: this.deps.sessionKey, afterTurns: this.estimatedReadingStreak },
            "Context usage readings recovered",
          );
        }
        this.estimatedReadingStreak = 0;
        const lastResult = this.deps.lastResult();
        if (lastResult) {
          lastResult.contextUsed = ctx.totalTokens;
          lastResult.contextMax = ctx.maxTokens;
          lastResult.contextBreakdown = ctx.categories
            .filter((c) => c.tokens > 0)
            .map((c) => ({ name: c.name, tokens: c.tokens }));
        }
        if (pct >= 80) {
          log.warn({ used: ctx.totalTokens, max: ctx.maxTokens, pct: `${pct}%` }, "Context nearing compaction");
        }
        return `${ctx.totalTokens}/${ctx.maxTokens} (${pct}%)`;
      } catch {
        // The SDK could not say. `approx` counts only this turn's own tokens,
        // far below the real total; read as real, it looks like a session just
        // emptied, the nudge ladder's latch clears, and the next real reading
        // re-issues housekeeping already done. Keep the last window seen (0 if
        // none) and mark the reading estimated, so consumers can tell "low"
        // from "unknown".
        const approx = input + cacheRead + cacheCreated;
        const lastResult = this.deps.lastResult();
        if (lastResult) {
          lastResult.contextUsed = approx;
          lastResult.contextMax = this.lastContextMax;
          lastResult.contextEstimated = true;
        }
        // An estimated reading skips the nudge ladder. A getContextUsage() that
        // stopped working for good would disable the prune / daily / compact
        // nudges with no sign but a plausible, low `tomo status` percentage,
        // so warn once the failure is clearly not transient.
        this.estimatedReadingStreak++;
        if (this.estimatedReadingStreak === ESTIMATED_READING_WARN_AFTER) {
          log.warn(
            { session: this.deps.sessionKey, turns: this.estimatedReadingStreak },
            "Context usage unreadable for %d turns running — context-pressure nudges are suspended for this session",
            this.estimatedReadingStreak,
          );
        }
        return `~${approx}/${this.lastContextMax || "unknown"} (estimated)`;
      }
    })();

    log.info(
      {
        session: this.deps.sessionKey,
        turns: result.num_turns,
        duration: `${result.duration_ms}ms`,
        cost: `$${turnCost.toFixed(4)}`,
        totalCost: `$${totalCost.toFixed(4)}`,
        tokens: `in:${input} out:${output}`,
        cache: `read:${cacheRead} created:${cacheCreated}`,
        context: contextInfo,
      },
      "Run completed (%s)", result.subtype,
    );
  }
}
