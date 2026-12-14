import { config } from "../config.js";
import { log } from "../logger.js";
import type { OpencodeContext } from "../runtime/opencode/index.js";
import { isTaskSessionKey } from "../sessions/keys.js";
import { formatTomoEvent } from "../tomo-event.js";
import type { CronTurnOptions } from "./agent-turn-types.js";
import { decideContextNudge, type ContextNudgeLatch } from "./context-nudge.js";
import type { QueryResult } from "./live-session.js";

// The same rungs as the Claude session's ladder (context-nudger.ts).
const COMPACT_NUDGE_PCT = 80;
const PRUNE_NUDGE_MIN_FRAC = 0.10;

/**
 * The context nudges of a session on OpenCode: the ladder of the Claude
 * session's (`decideContextNudge`, the same thresholds and latch), read off
 * Tomo's record of the conversation (runtime/opencode/context.ts) instead of
 * the SDK's transcript, and asking for the tools as that session has them:
 * `lcm_prune`, then a daily `lcm_rollup`, then rollups of the oldest days
 * still raw. There is no CLI fallback (the CLI works on SDK transcripts) and
 * no compact skill (it is a CLI recipe).
 *
 * Not for an owner's task (`task:` key): it has no lcm tools to answer a
 * nudge with, and its context is compacted for it when the window
 * overflows (runtime/opencode/session.ts, OVERFLOW).
 *
 * The reading is the provider's measure of the last request (the view); when
 * the provider reported none, Tomo's own estimate of the view. A turn with
 * neither is skipped, the latch left where it is.
 */
export class OpencodeContextNudger {
  private readonly latches = new Map<string, ContextNudgeLatch>();

  constructor(private readonly deps: {
    context: (key: string) => OpencodeContext | undefined;
    handleCronMessage: (message: string, sessionKey: string, options: CronTurnOptions) => Promise<boolean>;
  }) {}

  /** After a turn of `key` on OpenCode. Never throws; the nudge itself runs later, on the session's queue. */
  maybeNudge(key: string, reading: QueryResult | null): void {
    if (isTaskSessionKey(key)) return;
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
