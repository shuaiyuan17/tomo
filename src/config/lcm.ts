import { z } from "zod";
import { boolLike, validated } from "./validate.js";
import { isRetiredGatewayModel, retireGateway } from "./retired.js";

export interface LcmConfig {
  /** Context-usage % at which the harness nudges the agent to run `tomo lcm daily`. */
  nudgeAtPct: number;
  /** Context-usage % below which the "already nudged" flag resets (hysteresis). */
  nudgeResetPct: number;
  /** Compaction strategy for group sessions. "lcm" runs the same hierarchical
   *  LCM nudges as DMs (default); "sdk" leaves SDK auto-compact on instead. */
  groupCompactStyle: "sdk" | "lcm";
  /** Number of most-recent raw user/assistant events kept outside today's daily
   *  rollup so mid-day compacts don't wipe warm short-term texture. Counts SDK
   *  events (one tool round = multiple events), not user-typed messages. */
  dailyFreshTail: number;
  /** When true, the fresh tail is the newest N conversational turns across all
   *  days instead of only today's, so a new day does not start from summaries
   *  only. N is `dailyFreshTail`. Default false. */
  globalFreshTail: boolean;
  /** Context-usage % at or above which a new background subagent (Agent tool)
   *  is refused, so running ones can drain and a deferred compact can run.
   *  0 or 100 turns it off. When set, must be >= nudgeAtPct. Default 80. */
  blockSpawnAtPct: number;
  /** At or above it the harness compacts the session itself (lcm/force-compact.ts); "Prompt is too long" triggers it anyway. 0 or 100: off. At least blockSpawnAtPct. Default 95. */
  forceCompactAtPct: number;
  /** Default "sonnet". */
  forceCompactModel: string;
  /** Days after a compaction archive's last write before the daily sweep strips its image bytes. 0: off. Default 14. */
  archiveImageStripDays: number;
}

const DEFAULT_LCM: LcmConfig = {
  nudgeAtPct: 70,
  nudgeResetPct: 60,
  groupCompactStyle: "lcm",
  dailyFreshTail: 32,
  globalFreshTail: false,
  blockSpawnAtPct: 80,
  forceCompactAtPct: 95,
  forceCompactModel: "sonnet",
  archiveImageStripDays: 14,
};

const lcmSchema = z.object({
  nudgeAtPct: z.coerce.number().positive().max(100, "expected a percentage in (0, 100]").default(DEFAULT_LCM.nudgeAtPct),
  nudgeResetPct: z.coerce.number().min(0).optional(),
  groupCompactStyle: z.enum(["sdk", "lcm"]).default(DEFAULT_LCM.groupCompactStyle),
  dailyFreshTail: z.coerce.number().int().min(0, "expected a non-negative integer").default(DEFAULT_LCM.dailyFreshTail),
  globalFreshTail: boolLike.default(DEFAULT_LCM.globalFreshTail),
  blockSpawnAtPct: z.coerce.number().min(0).max(100, "expected a percentage in [0, 100]").optional(),
  forceCompactAtPct: z.coerce.number().min(0).max(100, "expected a percentage in [0, 100]").optional(),
  forceCompactModel: z.string().min(1, "expected a model alias or id").default(DEFAULT_LCM.forceCompactModel),
  archiveImageStripDays: z.coerce.number().int().min(0, "expected a non-negative integer (0 = off)").default(DEFAULT_LCM.archiveImageStripDays),
}).transform((lcm, ctx) => {
  // An omitted reset derives from the (possibly custom) nudge threshold: the
  // stock 60 when that sits below it, else 10 points under the threshold.
  // Only an explicit reset can conflict.
  const nudgeResetPct = lcm.nudgeResetPct
    ?? (DEFAULT_LCM.nudgeResetPct < lcm.nudgeAtPct ? DEFAULT_LCM.nudgeResetPct : Math.max(0, lcm.nudgeAtPct - 10));
  if (nudgeResetPct >= lcm.nudgeAtPct) {
    ctx.addIssue({ code: "custom", path: ["nudgeResetPct"], message: "nudgeResetPct must be below nudgeAtPct" });
    return z.NEVER;
  }
  // The gate never shuts before the first nudge: an omitted value follows a
  // higher custom nudge threshold; an explicit lower one is an error.
  const blockSpawnAtPct = lcm.blockSpawnAtPct ?? Math.max(DEFAULT_LCM.blockSpawnAtPct, lcm.nudgeAtPct);
  if (blockSpawnAtPct > 0 && blockSpawnAtPct < 100 && blockSpawnAtPct < lcm.nudgeAtPct) {
    ctx.addIssue({ code: "custom", path: ["blockSpawnAtPct"], message: "blockSpawnAtPct must be at least nudgeAtPct (or 0/100 to turn it off)" });
    return z.NEVER;
  }
  // Forced compaction is the last line: it never fires below the point where
  // new background launches are already refused. 0 and 100 mean off.
  const gate = blockSpawnAtPct > 0 && blockSpawnAtPct < 100 ? blockSpawnAtPct : lcm.nudgeAtPct;
  const forceCompactAtPct = lcm.forceCompactAtPct ?? Math.max(DEFAULT_LCM.forceCompactAtPct, gate);
  if (forceCompactAtPct > 0 && forceCompactAtPct < 100 && forceCompactAtPct < gate) {
    ctx.addIssue({ code: "custom", path: ["forceCompactAtPct"], message: "forceCompactAtPct must be at least blockSpawnAtPct (or 0/100 to turn it off)" });
    return z.NEVER;
  }
  return { ...lcm, nudgeResetPct, blockSpawnAtPct, forceCompactAtPct };
});

/** The whole block falls back together: its thresholds only make sense as a set. A LiteLLM-only compact model is retired. */
export function parseLcmConfig(raw: unknown): LcmConfig {
  const configured = validated("lcm", lcmSchema, raw, DEFAULT_LCM);
  if (!isRetiredGatewayModel(configured.forceCompactModel)) return configured;
  retireGateway(`lcm.forceCompactModel "${configured.forceCompactModel}" (using ${DEFAULT_LCM.forceCompactModel})`);
  return { ...configured, forceCompactModel: DEFAULT_LCM.forceCompactModel };
}
