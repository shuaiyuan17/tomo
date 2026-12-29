import { config } from "../config.js";
import { log } from "../logger.js";
import type { OpencodeContext } from "../runtime/opencode/index.js";
import { isSpaceSessionKey, isTaskSessionKey } from "../sessions/keys.js";
import { formatTomoEvent } from "../tomo-event.js";
import type { CronTurnOptions } from "./agent-turn-types.js";
import { COMPACT_NUDGE_PCT, decideContextNudge, PRUNE_NUDGE_MIN_FRAC, type ContextNudgeLatch } from "./context-nudge.js";
import type { QueryResult } from "./sdk-result.js";

/**
 * The Claude session's nudge ladder (`decideContextNudge`, same thresholds and
 * latch) for an OpenCode session, read off Tomo's own record and asking for
 * `lcm_prune`, a daily `lcm_rollup`, then rollups of the oldest raw days (no
 * CLI fallback, no compact skill). Not for tasks (no lcm tools; overflow
 * compacts them). The reading is the provider's last measure, else Tomo's
 * estimate; with neither the turn is skipped, latch unchanged.
 */
export class OpencodeContextNudger {
  private readonly latches = new Map<string, ContextNudgeLatch>();

  constructor(private readonly deps: {
    context: (key: string) => OpencodeContext | undefined;
    handleCronMessage: (message: string, sessionKey: string, options: CronTurnOptions) => Promise<boolean>;
  }) {}

  /** After a turn of `key` on OpenCode. Never throws; the nudge itself runs later, on the session's queue. */
  maybeNudge(key: string, reading: QueryResult | null): void {
    // A space has none of the tools a nudge asks for (usesLcmCompact says the same of Claude's).
    if (isTaskSessionKey(key) || isSpaceSessionKey(key)) return;
    void this.decide(key, reading).catch((err) => log.warn({ err, key }, "OpenCode context nudge failed"));
  }

  private async decide(key: string, reading: QueryResult | null): Promise<void> {
    const context = this.deps.context(key);
    if (!context) return;
    const window = reading && reading.contextMax > 0 ? reading.contextMax : 0;
    const used = reading && !reading.contextEstimated && reading.contextUsed > 0 ? reading.contextUsed : context.viewTokens();
    if (!window || !used) {
      log.debug({ key }, "OpenCode context nudge skipped (no reading this turn)");
      return;
    }
    const usedFrac = used / window;
    const latch = this.latches.get(key);
    const compactFrac = Math.max(COMPACT_NUDGE_PCT, config.lcm.nudgeAtPct) / 100;
    const precheck = usedFrac >= config.lcm.nudgeAtPct / 100 && usedFrac < compactFrac && (!latch || latch === "prune");
    let prunableTokens = 0;
    let prunableSufficient = false;
    let dailyRangeAvailable = true;
    if (precheck) {
      if (!latch) {
        prunableTokens = context.prunableTokens();
        prunableSufficient = prunableTokens >= PRUNE_NUDGE_MIN_FRAC * window;
      }
      if (latch === "prune" || !prunableSufficient) dailyRangeAvailable = await context.rangeAvailable("daily");
    }
    const decision = decideContextNudge({
      usedFrac,
      latchState: latch,
      prunableSufficient,
      dailyRangeAvailable,
      thresholds: { nudgeAtPct: config.lcm.nudgeAtPct, nudgeResetPct: config.lcm.nudgeResetPct, compactNudgePct: COMPACT_NUDGE_PCT },
    });
    if (decision.kind === "none") {
      if (decision.newLatch === null && latch) this.latches.delete(key);
      return;
    }
    const pct = Math.round(usedFrac * 100);
    let text: string;
    if (decision.kind === "prune") {
      text = `Context usage is at ${pct}% (${used}/${window} tokens). Bulky tool results are holding roughly ${prunableTokens} reclaimable tokens. Call the \`lcm_prune\` tool to replace them with placeholders. The conversation itself stays, but the next model call writes all the remaining context to the prompt cache again. If you are about to run a rollup anyway, run only that.`;
    } else if (decision.kind === "daily") {
      text = `Context usage is at ${pct}% of the window. Please call the \`lcm_rollup\` tool with level "daily" and a summary of today so far to roll up today's activity. Two things to know: (1) the daily rollup OVERRIDES today's existing daily block — it does not append; write a fresh summary covering the whole day. (2) The rollup keeps the last ${config.lcm.dailyFreshTail} conversational turns as they are.`;
    } else {
      const due = (await context.duePromotions()).filter((promotion) => promotion.level === "daily").map((promotion) => promotion.period);
      const which = due.length > 0
        ? `the days still raw, oldest first: ${due.join(", ")}; then today`
        : "today";
      text = `Context usage is at ${pct}% (${used}/${window} tokens). Free up space before the next user message: call the \`lcm_rollup\` tool with level "daily" for ${which}, one call per day, each with a summary of that day. A daily rollup OVERRIDES that day's existing block; write a fresh summary of the whole day. Run \`lcm_prune\` too if large tool results are still in view.`;
    }
    const body = `${text} After it finishes, reply NO_REPLY so we don't send a user-facing message for this housekeeping turn.`;
    // Latched before dispatch (the nudge turn must not re-trigger itself), rolled back if it never ran.
    this.latches.set(key, decision.newLatch);
    log.info({ key, usedPct: `${pct}%`, kind: decision.kind }, "Context nudge (OpenCode)");
    const rollBack = (why: string): void => {
      if (this.latches.get(key) !== decision.newLatch) return;
      this.latches.delete(key);
      log.warn({ key, latch: decision.newLatch }, why);
    };
    // Always silent: housekeeping has nothing to say to anyone (see ContextNudger).
    this.deps.handleCronMessage(formatTomoEvent("context-nudge", body, { name: decision.kind }), key, { showTyping: false, suppressDelivery: true })
      .then((ok) => { if (!ok) rollBack("Context nudge turn failed; latch cleared for a retry"); })
      .catch((err) => { log.warn({ err, key }, "Context nudge failed"); rollBack("Context nudge turn threw; latch cleared for a retry"); });
  }
}
