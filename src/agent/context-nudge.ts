// The ladder's rungs, shared by the Claude session's nudger (context-nudger.ts)
// and the OpenCode one (opencode-context-nudger.ts).

/** Context-usage percentage at which the nudge escalates from a daily rollup
 *  (config.lcm.nudgeAtPct) to a full lcm compact. */
export const COMPACT_NUDGE_PCT = 80;

/** Prune first only when the dry run shows this fraction of the window
 *  reclaimable, enough to plausibly drop usage below the reset threshold;
 *  otherwise go straight to the daily rollup. chars/4 is fine here: tool
 *  output is mostly ASCII (JSON, logs, file contents). */
export const PRUNE_NUDGE_MIN_FRAC = 0.10;

export type ContextNudgeLatch = "prune" | "daily" | "compact";

export type ContextNudgeDecision =
  | {
      kind: "none";
      newLatch: ContextNudgeLatch | null;
    }
  | {
      kind: "prune";
      newLatch: "prune";
    }
  | {
      kind: "daily";
      newLatch: "daily";
    }
  | {
      kind: "compact";
      newLatch: "compact";
      reason: "threshold" | "daily-empty";
    };

interface DecideContextNudgeInput {
  usedFrac: number;
  latchState: ContextNudgeLatch | undefined;
  prunableSufficient: boolean;
  dailyRangeAvailable: boolean;
  thresholds: {
    nudgeAtPct: number;
    nudgeResetPct: number;
    compactNudgePct: number;
  };
}

export function decideContextNudge(input: DecideContextNudgeInput): ContextNudgeDecision {
  const { usedFrac, latchState, prunableSufficient, dailyRangeAvailable, thresholds } = input;

  if (usedFrac < thresholds.nudgeResetPct / 100) {
    return { kind: "none", newLatch: null };
  }

  const compactFrac = Math.max(thresholds.compactNudgePct, thresholds.nudgeAtPct) / 100;
  if (usedFrac >= compactFrac) {
    if (latchState !== "compact") {
      return { kind: "compact", newLatch: "compact", reason: "threshold" };
    }
    return { kind: "none", newLatch: latchState };
  }

  if (usedFrac >= thresholds.nudgeAtPct / 100) {
    if (!latchState && prunableSufficient) {
      return { kind: "prune", newLatch: "prune" };
    }

    if (!latchState || latchState === "prune") {
      if (dailyRangeAvailable) {
        return { kind: "daily", newLatch: "daily" };
      }
      return { kind: "compact", newLatch: "compact", reason: "daily-empty" };
    }

    if (latchState === "daily" || latchState === "compact") {
      return { kind: "none", newLatch: latchState };
    }
  }

  return { kind: "none", newLatch: latchState ?? null };
}

/**
 * What became of handing a context nudge to the rollup runner
 * (RollupRunner.rollUpDueDaily). `landed`: a past day's rollup was written.
 * `busy`: a rollup nudge of that session is in flight. `none`: nothing was
 * due, or it did not run or land.
 */
export type DueRollupOutcome = "landed" | "busy" | "none";
