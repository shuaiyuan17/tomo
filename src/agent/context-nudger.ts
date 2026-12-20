import { config } from "../config.js";
import { log } from "../logger.js";
import type { SessionStore } from "../sessions/index.js";
import { isGroupSessionKey } from "../sessions/keys.js";
import { resolveBlockRange } from "../lcm/blocks.js";
import { pruneTools } from "../lcm/index.js";
import { formatTomoEvent } from "../tomo-event.js";
import { COMPACT_NUDGE_PCT, decideContextNudge, PRUNE_NUDGE_MIN_FRAC, type ContextNudgeLatch } from "./context-nudge.js";
import type { QueryResult } from "./live-session.js";
import { usesLcmCompact } from "./sdk-options.js";
import type { CronTurnOptions } from "./agent-turn-types.js";

/** How an owner-requested compact ended, as far as the harness can tell. */
export type CompactOutcome = "done" | "unverified" | "failed";
/** Done only when the recorded context clearly dropped (below 85% of before). */
export function compactOutcome(usedBefore: number, usedAfter: number): "done" | "unverified" {
  return usedBefore > 0 && usedAfter > 0 && usedAfter < usedBefore * 0.85 ? "done" : "unverified";
}

/**
 * Dispatches the context-usage nudge turns (prune → daily → compact) and owns
 * their per-session hysteresis latch. The decision itself is
 * `decideContextNudge`; this is the side that reads the session and queues
 * the housekeeping turn through the Agent's cron path.
 */
export class ContextNudger {
  // The highest nudge level already fired in the current over-threshold
  // episode; cleared when usage drops below config.lcm.nudgeResetPct.
  private contextNudged = new Map<string, ContextNudgeLatch>();
  /** Sessions with an owner-requested compact still queued or running. */
  private manualCompacts = new Map<string, { compacted: boolean }>();

  constructor(
    private readonly sessions: SessionStore,
    private readonly handleCronMessage: (message: string, sessionKey: string, options: CronTurnOptions) => Promise<boolean>,
  ) {}

  /**
   * Single context-pressure nudge path, evaluated once per completed turn:
   * runWithRetry covers owned turns (user, cron, continuity); unowned SDK
   * background turns call it from their resolve handler. Skips when SDK
   * auto-compact owns this session.
   *
   * The prune → daily → compact ladder shares one hysteresis latch, so a turn
   * queues exactly one housekeeping turn: first try deterministic
   * `lcm_prune` when enough bulky tool output is reclaimable, then a daily
   * `lcm_rollup`, then the lcm compact skill at COMPACT_NUDGE_PCT. The
   * latch re-arms when usage drops back below nudgeResetPct.
   *
   * The nudge goes through handleCronMessage so it runs in the per-session
   * queue: calling runWithRetry directly would overlap the next user
   * message's send() and overwrite LiveSession's single currentRequest slot,
   * silently swallowing one of the two responses.
   *
   * Callers that hold the turn's session pass its lastResult explicitly: the
   * compact-trigger reload may already have dropped the session from
   * liveSessions, and the latch must still see the result.
   */
  maybeNudgeCompact(key: string, ctx: QueryResult | null): void {
    if (!usesLcmCompact(key)) return;
    if (!ctx || ctx.contextMax <= 0) return;
    // A failed context reading carries an approximation of the turn's own
    // tokens, a small fraction of a full session. Acting on it would clear the
    // latch and re-issue housekeeping that already ran. Unknown is not low:
    // skip, and leave the latch where it is.
    if (ctx.contextEstimated) {
      log.debug({ key }, "Context nudge skipped (usage reading unavailable this turn)");
      return;
    }

    const usedFrac = ctx.contextUsed / ctx.contextMax;
    const nudged = this.contextNudged.get(key);
    const thresholds = {
      nudgeAtPct: config.lcm.nudgeAtPct,
      nudgeResetPct: config.lcm.nudgeResetPct,
      compactNudgePct: COMPACT_NUDGE_PCT,
    };
    const compactFrac = Math.max(COMPACT_NUDGE_PCT, config.lcm.nudgeAtPct) / 100;
    const shouldPrecheckContextNudge = usedFrac >= config.lcm.nudgeAtPct / 100 &&
      usedFrac < compactFrac &&
      (!nudged || nudged === "prune");
    let sid: string | undefined;
    let prunableTokens = 0;
    let prunableSufficient = false;
    let dailyRangeAvailable = true;

    if (shouldPrecheckContextNudge) {
      sid = this.sessions.getSdkSessionId(key);
      if (!sid) return;
      if (!nudged) {
        const dry = pruneTools({ sdkSessionId: sid, sdkSessionsDir: config.sdkSessionsDir, dryRun: true });
        prunableTokens = dry.success ? Math.ceil(dry.totalCharsRemoved / 4) : 0;
        prunableSufficient = prunableTokens >= PRUNE_NUDGE_MIN_FRAC * ctx.contextMax;
      }
      if (nudged === "prune" || !prunableSufficient) {
        dailyRangeAvailable = resolveBlockRange(sid, "daily", undefined, config.sdkSessionsDir) !== null;
      }
    }

    const decision = decideContextNudge({
      usedFrac,
      latchState: nudged,
      prunableSufficient,
      dailyRangeAvailable,
      thresholds,
    });

    if (decision.kind === "none") {
      if (decision.newLatch === null && nudged) {
        this.contextNudged.delete(key);
      }
      return;
    }

    // Latched before dispatch (the nudge turn must not re-trigger itself), and
    // rolled back if the turn never happened.
    const latch = decision.newLatch;
    if (latch) {
      this.contextNudged.set(key, latch);
    }
    // Only if the latch is still ours: a later turn may have escalated it while
    // this nudge was in flight, and clearing that would re-issue a rung the
    // session has already moved past.
    const rollBackLatch = (why: string): void => {
      if (!latch || this.contextNudged.get(key) !== latch) return;
      this.contextNudged.delete(key);
      log.warn({ key, latch }, why);
    };

    const pct = Math.round(usedFrac * 100);
    const groupNote = isGroupSessionKey(key)
      ? " This is a group session — scope the rollup to this group's conversation (threads, decisions, group dynamics); don't mix in personal/DM context from elsewhere."
      : "";
    const compactNudgeText = () => formatTomoEvent(
      "context-nudge",
      `Context usage is at ${pct}% (${ctx.contextUsed}/${ctx.contextMax} tokens). Use the lcm compact skill to free up space before the next user message.${groupNote} After the compact finishes, reply NO_REPLY so we don't send a user-facing message for this housekeeping turn.`,
      { name: "compact" },
    );

    let nudge: string;
    if (decision.kind === "compact") {
      nudge = compactNudgeText();
      if (decision.reason === "daily-empty") {
        log.info({ key, usedPct: `${pct}%` }, "Context nudge (daily rollup empty; escalating to lcm compact)");
      } else {
        log.info({ key, usedPct: `${pct}%` }, "Context nudge (agent should run lcm compact)");
      }
    } else if (decision.kind === "daily") {
      nudge = formatTomoEvent(
        "context-nudge",
        `Context usage is at ${pct}% of the window. Please call the \`lcm_rollup\` tool with level "daily" and a summary of today so far to roll up today's activity (if the tool is unavailable: \`tomo lcm daily --session-id ${sid} --summary "<today-so-far>"\`). Two things to know: (1) the daily compact OVERRIDES today's existing daily block — it does not append; write a fresh summary covering the whole day. (2) The rollup preserves the last ${config.lcm.dailyFreshTail} raw events as fresh tail.${groupNote} After the compact finishes, reply NO_REPLY so we don't send a user-facing message for this housekeeping turn.`,
        { name: "daily" },
      );
      log.info({ key, usedPct: `${pct}%` }, "Context nudge (agent should run lcm daily)");
    } else if (decision.kind === "prune") {
      nudge = formatTomoEvent(
        "context-nudge",
        `Context usage is at ${pct}% (${ctx.contextUsed}/${ctx.contextMax} tokens). Bulky tool results are holding roughly ${prunableTokens} reclaimable tokens. Call the \`lcm_prune\` tool to stub them out (if it is unavailable: \`tomo lcm prune-tools --session-id ${sid}\`). The conversation itself stays, but as with a rollup, the next turn writes all the remaining context to the prompt cache again. If you are about to run a rollup anyway, run only that.${groupNote} After it finishes, reply NO_REPLY so we don't send a user-facing message for this housekeeping turn.`,
        { name: "prune" },
      );
      log.info({ key, usedPct: `${pct}%`, prunableTokens }, "Context nudge (agent should run lcm_prune)");
    } else {
      return;
    }

    // Always suppressed, in every session type: a context nudge is internal
    // housekeeping with nothing to say to anyone. The prompt's closing "reply
    // NO_REPLY" is not enough: per-block delivery ships an early narration
    // block ("Compacting context…") before the NO_REPLY, and a sent message
    // cannot be recalled.
    this.handleCronMessage(nudge, key, {
      showTyping: false,
      suppressDelivery: true,
    }).then((ok) => {
      if (ok) return;
      // handleCronMessage resolves false on failure (no deliverable target, an
      // error result, a swallowed queue error). A latch left set would mean the
      // housekeeping never ran and is not asked for again until usage falls
      // below nudgeResetPct, which it cannot do with the rollup unwritten.
      rollBackLatch("Context nudge turn failed; latch cleared for a retry");
    }).catch((err) => {
      // handleCronMessage does not reject today (a terminal `.catch`), but a
      // latch stuck for the session's life should not rest on that.
      log.warn({ err, key }, "Compact nudge failed");
      rollBackLatch("Context nudge turn threw; latch cleared for a retry");
    });
  }

  /** A compact ran on `key` (LiveSessionManager, at the turn's end): an owner's request waiting on it is done. */
  noteCompacted(key: string): void {
    const request = this.manualCompacts.get(key);
    if (request) request.compacted = true;
  }

  /**
   * The owner asked for a compact from the web UI. Queues the same
   * housekeeping turn as the automatic compact nudge (a "context-nudge" event
   * named "compact", delivery suppressed): the web never compacts anything
   * itself. At most one request per session is outstanding; a second one
   * answers "already_requested".
   */
  requestCompact(key: string, onSettled?: (outcome: CompactOutcome) => void): "queued" | "already_requested" {
    if (this.manualCompacts.has(key)) return "already_requested";
    const request = { compacted: false };
    this.manualCompacts.set(key, request);
    const stats = this.sessions.getEntry(key)?.stats;
    const usedBefore = stats?.contextUsed ?? 0;
    const usage = stats?.contextMax
      ? ` Context usage is at ${Math.round((stats.contextUsed / stats.contextMax) * 100)}% (${stats.contextUsed}/${stats.contextMax} tokens).`
      : "";
    const groupNote = isGroupSessionKey(key)
      ? " This is a group session — scope the rollup to this group's conversation; don't mix in personal/DM context from elsewhere."
      : "";
    const text = formatTomoEvent(
      "context-nudge",
      `The owner requested a compact from the web UI.${usage} Before compacting, check that no subagent or background task is running; if any is, do not compact — reply NO_REPLY and the owner can retry. Otherwise use the lcm compact skill to compact this session now.${groupNote} After the compact finishes, reply NO_REPLY so we don't send a user-facing message for this housekeeping turn.`,
      { name: "compact" },
    );
    log.info({ key }, "Compact requested from the web UI");
    // Same path and the same silence as the automatic nudge (see maybeNudgeCompact).
    void this.handleCronMessage(text, key, { showTyping: false, suppressDelivery: true })
      .then((ok) => {
        this.manualCompacts.delete(key);
        // The turn finishing is not proof of a compact: Tomo may have skipped
        // it (tasks running) and replied NO_REPLY. Done when the session file
        // was compacted since the request (noteCompacted), or the recorded
        // context clearly dropped. The drop alone misses most compacts: the
        // turn that runs one is still measured on the old context.
        const usedAfter = this.sessions.getEntry(key)?.stats?.contextUsed ?? 0;
        onSettled?.(!ok ? "failed" : request.compacted ? "done" : compactOutcome(usedBefore, usedAfter));
      }, (err) => { this.manualCompacts.delete(key); log.warn({ err, key }, "Web compact request failed"); onSettled?.("failed"); });
    return "queued";
  }
}
