import { config } from "../config.js";
import { log } from "../logger.js";
import { errorMessage } from "../error-text.js";
import { joinText, ownerLocale, ownerT, type OwnerText } from "../i18n/index.js";
import { formatTomoEvent, markOwnerAudience } from "../tomo-event.js";
import { isGroupSessionKey, isSpaceSessionKey, isTaskSessionKey, sessionKind } from "../sessions/keys.js";
import { localDateTag } from "../lcm/blocks.js";
import type { ForceCompactReport } from "../lcm/force-compact.js";
import { CONTEXT_BLOCK_RETRY_BASE_MS, ContextBlock, type BlockEnd, type CompactorBlock, type ContextBlockDeps, type ContextBlockReason, type DroppedHeldTurn } from "./context-block.js";
import type { ForceCompactHold } from "./live-session-manager-deps.js";
import type { QueryResult } from "./sdk-result.js";
import { formatReset } from "./usage-format.js";
import type { RunningTaskRecord } from "./running-agents-ledger.js";
import { FORCE_COMPACT_SHUTDOWN_TIMEOUT_MS } from "./shutdown-step.js";

/**
 * Forced compaction, the daemon half (the disk half is lcm/force-compact.ts):
 * when a turn ends at `lcm.forceCompactAtPct` or on "Prompt is too long", the
 * harness compacts the session itself, since its model has no room to.
 *   0. Hold the key at the triggering turn's end (`holdForForceCompact`): the
 *      one rewrite slot is reserved and no turn runs until it is over.
 *      Background work does not defer it.
 *   1. Record running subagents and commands as interrupted in the ledger (a
 *      failed write aborts first), close the session, wait for its child.
 *   2–5. `forceCompactSession`: prune, summarize, archive as fallback, cap usage.
 *   6. A note into the session; on the owner's DM an owner-only note asking for
 *      the daily memory passes of the days it took (recorded as skipped in
 *      `memory_runs`); the interrupted-agents note and resume turn; one owner
 *      notice (for a group, only its name).
 * At most FORCE_COMPACT_MAX_PER_HOUR runs per key an hour, then the owner is
 * told once and the session left alone.
 *
 * Refused for size again before any turn got through: the estimate it stopped
 * on was too low, and the next run is told so (`provenOver`). Never the first
 * run: its refusal may be the CLI's own, on a stale reading.
 * No summary to be had for now (usage limit, outage): the run ends without
 * archiving, does not count toward the hourly limit, and none starts until the
 * limit resets, or for SUMMARY_WAIT_MS. On a session refused for size that
 * wait is a block (`waiting-for-summary`), so the gate's schedule is the one
 * that tries again. The owner is told once.
 *
 * A session still refused for size after that, or after
 * FORCE_COMPACT_FAILED_BLOCKS runs in a row that changed nothing, has its
 * automated turns held (context-block.ts) and the owner told once. While it
 * is held, a compaction starts only on the block's schedule (`retryBlocked`,
 * or a refused turn once it is due), and tells the owner only when it worked.
 */

export const FORCE_COMPACT_MAX_PER_HOUR = 3;
/** Runs in a row, on a session refused for size, that failed without changing anything: its automated turns are held from then. */
export const FORCE_COMPACT_FAILED_BLOCKS = 2;
const HOUR_MS = 60 * 60_000;
/** Between tries when the summary model is unavailable and nothing says until when: the gate's own first step. */
export const SUMMARY_WAIT_MS = CONTEXT_BLOCK_RETRY_BASE_MS;
/** A reset time is to the second, and the account may lag behind it. */
const RESET_SLACK_MS = 60_000;
/** The longest usage window: a reset further off is not believed. */
const MAX_RESET_WAIT_MS = 7 * 24 * HOUR_MS;
/** Tries that end on a failure of unclear cause before the next may archive the stretch. */
export const MAX_UNCLEAR_TRIES = 3;

export interface ForceCompactorDeps {
  hold(key: string): ForceCompactHold | null;
  quiesce(hold: ForceCompactHold, beforeClose: () => boolean): Promise<string | null>;
  /** The SDK session the key resumes now. */
  sdkSessionId(key: string): string | undefined;
  /** Record the session's running background work as interrupted; null when the write failed, [] without a ledger. */
  markInterrupted(key: string): RunningTaskRecord[] | null;
  /** The session `markInterrupted` was called for is closed. */
  sessionClosed(key: string): void;
  compact(args: { key: string; sdkSessionId: string; contextUsed?: number; contextMax: number; provenOver: boolean; archiveUnclear: boolean; signal: AbortSignal }): Promise<ForceCompactReport>;
  /** The window last recorded for the key in the session registry (stats), for a refusal right after a restart. */
  persistedWindow?(key: string): number | undefined;
  queueNote(key: string, note: string): boolean;
  /**
   * A notice about `about`'s conversation (OwnerNotices.noticeAbout): a
   * space's goes to its own feed, `elsewhere` (worded for the owner's chat) to
   * the owner when the feed cannot take it; any other's to the owner.
   */
  notifyOwner(text: OwnerText, about: string, elsewhere?: OwnerText): Promise<boolean>;
  /** A group's title, for the owner notice. */
  groupTitle(key: string): string | undefined;
  /** A space as the owner's chat names it (OwnerNotices.spaceName). */
  spaceName(key: string): string;
  /** Tell the session about the interrupted work and queue the turn that resumes it (after the hold is released). */
  reportInterrupted(key: string, records: RunningTaskRecord[]): void;
  /** Record that these local days (YYYY-MM-DD, all before today) lost their daily memory pass to the compaction (`memory_runs`, one row per day however often). Owner's DM only. */
  memoryPassSkipped?(days: string[]): void;
  /** Holds the automated turns of a session this could not shrink (context-block.ts). Absent: none is held. */
  gate?: Pick<ContextBlock, "block" | "compacted" | "refused" | "open" | "isBlocked"> & Partial<Pick<ContextBlock, "onEnded">>;
  now?: () => number;
}

/** threshold: a turn that reached its result; prompt-too-long: refused for size; turn-failed: any other error result (judges nothing). */
export type ForceCompactReason = "threshold" | "prompt-too-long" | "turn-failed";

export class ForceCompactor {
  private inFlight = new Map<string, Promise<void>>();
  private runs = new Map<string, number[]>();
  private gaveUpNoticeAt = new Map<string, number>();
  /** When the owner was last told a key's automated turns are paused: at most once an hour, however often it opens and closes. */
  private pausedNoticeAt = new Map<string, number>();
  /** Last real window seen per key: a "Prompt is too long" result may carry none. */
  private windows = new Map<string, number>();
  /** A finished run whose result is told only once the session's next turn shows it: reached the API, or still refused. */
  private pendingVerify = new Map<string, { notice: Notice; before: number; after: number; quiet: boolean }>();
  /** Runs in a row, per key, that failed without changing a session refused for size. */
  private failedInARow = new Map<string, number>();
  /** Keys whose last word on size is a refusal: no turn has reached the model since, and no run has changed the file. */
  private refusedForSize = new Set<string>();
  /** Bumped when a key's conversation starts over: a run that began on the old one settles nothing. */
  private conversations = new Map<string, number>();
  /** Keys whose current block the owner was told of ("paused"): its end is told too. */
  private pausedTold = new Set<string>();
  /** Keys whose block the owner is ending themselves (/new, /rewind, a move to OpenCode): its end is not told. */
  private ownerEnding = new Set<string>();
  /** A held key's own retry that worked: its notice goes out with the block's end, as one. */
  private compactedWhileHeld = new Map<string, Notice>();
  /** Per key, the SDK session whose usage readings a forced compaction brought up to date, until a turn gets through: a size refusal meanwhile is no stale reading. */
  private unprovenFit = new Map<string, string>();
  /** Per key: no summary could be had. `until`: none starts before; `unclear`: tries in a row that failed on one stretch for no known reason. */
  private summaryWaits = new Map<string, { session: string; until: number; unclear: number }>();
  private readonly now: () => number;
  private readonly shutdown = new AbortController();

  constructor(private readonly deps: ForceCompactorDeps) {
    this.now = deps.now ?? (() => Date.now());
    deps.gate?.onEnded?.((key, end) => this.tellResumed(key, end));
  }

  /** Off at 0 and at 100, for both triggers. */
  static enabled(): boolean {
    const pct = config.lcm.forceCompactAtPct;
    return pct > 0 && pct < 100;
  }

  /**
   * Shutdown, before the live sessions (and with them the holds and the
   * rewrite slots) are released: no new run starts, a running one stops
   * before its next rewrite (its summary call is aborted), and this waits for
   * it, bounded, so no rewrite is published after its slot is gone.
   */
  async stop(timeoutMs = FORCE_COMPACT_SHUTDOWN_TIMEOUT_MS): Promise<void> {
    this.shutdown.abort();
    const runs = [...this.inFlight.values()];
    if (runs.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled(runs),
      new Promise<void>((resolve) => { timer = setTimeout(() => { log.warn({ runs: runs.length }, "Forced compaction still running at shutdown"); resolve(); }, timeoutMs); }),
    ]);
    clearTimeout(timer);
  }

  /** A run in progress for the key (tests, shutdown). */
  running(key: string): Promise<void> | undefined {
    return this.inFlight.get(key);
  }

  /**
   * Called after every turn. True when a forced compaction is running for
   * the key (started now or already); the caller then skips the nudge.
   * Synchronous up to the hold, so no other turn can slip in between.
   */
  maybeStart(key: string, reading: QueryResult | null, reason: ForceCompactReason): boolean {
    if (this.shutdown.signal.aborted) return false;
    if (!ForceCompactor.enabled()) {
      // Turned off while a session was held: its turns still open the gate.
      this.tellGate(key, reason, reading);
      return false;
    }
    this.verify(key, reading, reason);
    if (reason === "turn-failed") return false;
    const real = reading && !reading.contextEstimated && reading.contextMax > 0 ? reading : null;
    if (real) this.windows.set(key, real.contextMax);
    // The reading calibrates the compaction's estimate only when the turn
    // reached the API: a turn the CLI refused locally (no tokens in or out)
    // reports the CLI's own estimate, built on the very stale usage this run
    // is about to cap. Taking it as the truth would compact far too much.
    const reachedApi = !!real && tokensIn(real) > 0;
    const held = this.tellGate(key, reason, reading);
    if (this.inFlight.has(key)) return true;
    const pct = real ? (real.contextUsed / real.contextMax) * 100 : undefined;
    const waitUntil = this.summaryWaitUntil(key, reading, reason, pct);
    if (reason === "threshold" && (pct === undefined || pct < config.lcm.forceCompactAtPct)) return false;
    if (waitUntil !== undefined) {
      // Refused while waiting: the wait is a block, so the gate's schedule tries again.
      if (reason === "prompt-too-long") this.holdForSummary(key, waitUntil);
      return false;
    }
    // Held for size already: the next compaction waits for the block's schedule.
    if (held) return false;
    const contextMax = real?.contextMax ?? this.windows.get(key) ?? (this.deps.persistedWindow?.(key) || undefined);
    if (!contextMax) {
      log.warn({ key, reason }, "Forced compaction skipped: no context window known for this session yet");
      return false;
    }
    // A held key's compaction (its retry was due) is the block's own: told only if it worked.
    return this.start(key, { reason, contextUsed: reachedApi ? real.contextUsed : undefined, contextMax, beforePct: Math.round(pct ?? 100), quiet: this.isHeld(key) }) === "started";
  }

  /**
   * Why this cannot make the key fit for now, and when it next tries; undefined
   * when nothing stands in the way of a turn. The one place the gate
   * (ContextBlock) reads this class's states: a state added here closes the
   * gate too. Only for a session refused for size: at the threshold turns
   * still run.
   */
  blocked(key: string): CompactorBlock | undefined {
    if (!this.refusedForSize.has(key) || !ContextBlock.gates(key)) return undefined;
    const now = this.now();
    const wait = this.activeWait(key);
    if (wait) return { reason: "waiting-for-summary", until: wait.until };
    const recent = (this.runs.get(key) ?? []).filter((t) => now - t < HOUR_MS);
    if (recent.length >= FORCE_COMPACT_MAX_PER_HOUR) return { reason: "gave-up", until: (recent[0] ?? now) + HOUR_MS };
    if ((this.failedInARow.get(key) ?? 0) >= FORCE_COMPACT_FAILED_BLOCKS) return { reason: "failed" };
    return undefined;
  }

  /**
   * The key's conversation started over (/new). What this knew of the old one
   * (its refusal, its runs this hour, a result waiting for the next turn) says
   * nothing of the new one: kept, it would close the gate again on the next
   * automated turn and tell the owner a second time. The gate opens.
   */
  startedOver(key: string, why = "the session started over"): void {
    if (this.gateFor(key)?.isBlocked(key)) this.ownerEnding.add(key);
    this.conversations.set(key, this.conversationOf(key) + 1);
    this.runs.delete(key);
    this.refusedForSize.delete(key);
    this.failedInARow.delete(key);
    this.pendingVerify.delete(key);
    this.unprovenFit.delete(key);
    this.summaryWaits.delete(key);
    this.gateFor(key)?.open(key, why);
  }

  /**
   * The key's turns run on OpenCode (a session built there, or a turn that
   * ended there). Each runtime keeps its own conversation, and a hand-off
   * carries only a bounded text of what the other missed
   * (runtime-handoff.ts), so the Claude conversation found too full is the
   * one left behind: what this knew of it is dropped, as on /new, and the
   * held turns run there. A switch back resumes the parked Claude
   * conversation, which its next refused turn judges afresh.
   */
  turnsOnOpencode(key: string): void {
    if (!this.knowsOf(key)) return;
    this.startedOver(key, "the session runs on OpenCode now");
  }

  private knowsOf(key: string): boolean {
    return this.refusedForSize.has(key) || this.runs.has(key) || this.failedInARow.has(key)
      || this.pendingVerify.has(key) || this.unprovenFit.has(key) || this.summaryWaits.has(key)
      || this.gateFor(key)?.isBlocked(key) === true;
  }

  /**
   * The key's file changed outside a forced compaction (a /rewind, a compact
   * the session loaded): the refusal was of the file as it was, and one held
   * turn may try the new one. The runs this hour still count. `byOwner`: the
   * owner did it (/rewind), so the block's end is not told. The size a
   * refusal proved and a wait for the summary model were of that file too.
   */
  fileChanged(key: string, byOwner = false): void {
    if (byOwner && this.gateFor(key)?.isBlocked(key)) this.ownerEnding.add(key);
    this.refusedForSize.delete(key);
    this.failedInARow.delete(key);
    this.unprovenFit.delete(key);
    this.summaryWaits.delete(key);
    this.gateFor(key)?.compacted(key, true);
  }

  private conversationOf(key: string): number {
    return this.conversations.get(key) ?? 0;
  }

  /** A block began (here, or on the gate's own question): the owner is told, once an hour at most. */
  tellPaused(key: string, reason: ContextBlockReason): void {
    // A wait for the summary model has its own notice, sent as the wait begins.
    if (reason === "waiting-for-summary") return;
    const now = this.now();
    const last = this.pausedNoticeAt.get(key);
    if (last !== undefined && now - last < HOUR_MS) {
      log.info({ key, reason }, "Automated turns paused again within the hour; the owner was told already");
      return;
    }
    this.pausedNoticeAt.set(key, now);
    this.pausedTold.add(key);
    void this.tell(key, (session) => ownerT("notices")("forceCompact.paused", { session }))
      .catch((err) => log.warn({ err, key }, "Could not tell the owner about a session whose automated turns are paused"));
  }

  /**
   * A block ended and what it held has settled (ContextBlock.onEnded). The
   * owner told it began hears one line: it fits again, how many paused turns
   * ran, how many scheduled jobs were too late; with the compaction's own
   * notice when Tomo's retry is what made it fit. Not when nothing was held,
   * nor when the owner ended it (/new, /rewind, a move to OpenCode). It counts
   * toward the paused notice's hour, so a block that comes and goes says so
   * at most once an hour.
   */
  private tellResumed(key: string, end: BlockEnd): void {
    const compacted = this.compactedWhileHeld.get(key);
    this.compactedWhileHeld.delete(key);
    const told = this.pausedTold.delete(key);
    const byOwner = this.ownerEnding.delete(key);
    const t = ownerT("notices");
    const resumed = told && !byOwner && end.ran + end.late > 0;
    if (!resumed) {
      if (compacted) void this.tell(key, compacted).catch((err) => log.warn({ err, key }, "Could not tell the owner about a forced compaction"));
      return;
    }
    this.pausedNoticeAt.set(key, this.now());
    const parts = (session: string) => [
      compacted ? joinText([compacted(session), t("forceCompact.resumedAfterCompact")], " ") : t("forceCompact.resumed", { session }),
      ...(end.ran > 0 ? [t("forceCompact.resumedRan", { count: end.ran })] : []),
      ...(end.late > 0 ? [t("forceCompact.resumedLate", { count: end.late })] : []),
    ];
    void this.tell(key, (session) => joinText(parts(session), " "))
      .catch((err) => log.warn({ err, key }, "Could not tell the owner that a session's automated turns are back on"));
  }

  /**
   * What a turn's end means for the held automated turns: one the model
   * answered opens the gate; one refused for size closes it again after a
   * probe. True when the key is held and its next compaction is not due.
   */
  private tellGate(key: string, reason: ForceCompactReason, reading: QueryResult | null): boolean {
    // Answered: the turn reached its result and the API took tokens in. The
    // usage reading is not asked: when getContextUsage() fails the turn still
    // proves the session takes turns, and waiting for a real reading would
    // leave the gate shut while the owner's own turns work.
    if (reason === "threshold" && reading && tokensIn(reading) > 0) {
      this.failedInARow.delete(key);
      this.refusedForSize.delete(key);
      this.unprovenFit.delete(key);
      this.deps.gate?.open(key, "a turn reached the model");
    }
    if (reason === "prompt-too-long") {
      this.refusedForSize.add(key);
      // What the owner did did not end it: an end later is Tomo's to tell.
      this.ownerEnding.delete(key);
    }
    return reason === "prompt-too-long" && this.deps.gate?.refused(key) === "wait";
  }

  /**
   * The compaction a blocked session's schedule asks for (ContextBlock): no
   * turn ran, so there is no reading. `busy`: not now (one is running, the
   * hourly limit, another rewrite holds the session). `off`: not in this process.
   */
  retryBlocked(key: string): "started" | "busy" | "off" {
    if (!ForceCompactor.enabled() || this.shutdown.signal.aborted) return "off";
    if (this.inFlight.has(key)) return "busy";
    const wait = this.activeWait(key);
    if (wait) {
      // Through `block`, so the schedule's next step is the wait's end.
      this.holdForSummary(key, wait.until);
      return "busy";
    }
    const contextMax = this.windows.get(key) ?? (this.deps.persistedWindow?.(key) || undefined);
    if (!contextMax) {
      log.warn({ key }, "Forced compaction retry skipped: no context window known for this session");
      return "off";
    }
    return this.start(key, { reason: "prompt-too-long", contextMax, beforePct: 100, quiet: true }) === "started" ? "started" : "busy";
  }

  /** The hourly limit, the hold, and the run. Synchronous up to the hold. */
  private start(key: string, args: RunArgs): "started" | "gave-up" | "deferred" {
    const now = this.now();
    const recent = (this.runs.get(key) ?? []).filter((t) => now - t < HOUR_MS);
    this.runs.set(key, recent);
    if (recent.length >= FORCE_COMPACT_MAX_PER_HOUR) {
      this.giveUp(key, recent.length, now, args.reason, (recent[0] ?? now) + HOUR_MS);
      return "gave-up";
    }
    const hold = this.deps.hold(key);
    if (!hold) {
      log.info({ key, reason: args.reason }, "Forced compaction deferred: another rewrite or a rewind holds the session");
      return "deferred";
    }
    recent.push(now);
    const run: Promise<void> = this.run(hold, { ...args, conversation: this.conversationOf(key) })
      .catch((err) => { log.error({ err, key }, "Forced compaction failed"); return undefined; })
      .then((after) => {
        if (this.inFlight.get(key) === run) this.inFlight.delete(key);
        // Only now: the turn the gate lets through is judged by `maybeStart`, which a run in flight would answer for.
        after?.();
      });
    this.inFlight.set(key, run);
    return "started";
  }

  /** Resolves with what is left to do once the run is no longer in flight (the gate's part). */
  private async run(hold: ForceCompactHold, args: RunArgs & { conversation: number }): Promise<(() => void) | undefined> {
    const { key } = hold;
    log.warn({ key, reason: args.reason, pct: args.beforePct }, "Context full: the harness is compacting the session itself");
    let interrupted: RunningTaskRecord[] = [];
    let report: ForceCompactReport | null = null;
    let failure: string | null = null;
    let provenOver = false;
    let firstWait = false;
    try {
      const sdkSessionId = await this.deps.quiesce(hold, () => {
        const recorded = this.deps.markInterrupted(key);
        if (recorded === null) return false;
        interrupted = recorded;
        return true;
      });
      if (!sdkSessionId) {
        failure = "no session to compact, or its background work could not be recorded";
      } else {
        ({ report, provenOver, firstWait } = await this.compactOnce(key, sdkSessionId, args));
        if (!report.ok) failure = report.errors.join("; ") || "the compaction did not complete";
      }
    } catch (err) {
      failure = errorMessage(err);
    } finally {
      // The ledger ignores the cut-off tasks until the old CLI is really gone.
      void (hold.untilExit ?? Promise.resolve()).then(() => this.deps.sessionClosed(key));
      // Still inside the hold: the notes are on disk before any turn can run.
      // (A resume turn queued here waits for the hold like any other turn.)
      try {
        if (report && changedAnything(report)) this.deps.queueNote(key, formatTomoEvent("force-compacted", sessionNote(args, report, interrupted, failure)));
      } catch (err) {
        log.warn({ err, key }, "Could not queue the forced-compaction note");
      }
      // A summarized or archived day no longer comes due for its rollup, which
      // is where the daily memory pass runs: ask the owner's own next turn for it.
      try {
        const pass = report && sessionKind(key) === "owner-dm" ? memoryPassNote(report) : null;
        if (pass) this.deps.queueNote(key, markOwnerAudience(formatTomoEvent("force-compacted", pass, { name: "memory-pass" })));
      } catch (err) {
        log.warn({ err, key }, "Could not queue the forced-compaction memory-pass note");
      }
      // Those days' passes, as the run record sees them: skipped, the compaction
      // took them. Only days before today: today's pass is not due yet (and
      // what is left of today still comes due for its rollup).
      try {
        const today = localDateTag(new Date(this.now()));
        const days = report && sessionKind(key) === "owner-dm" ? compactedDays(report).filter((d) => d < today) : [];
        if (days.length > 0) this.deps.memoryPassSkipped?.(days);
      } catch (err) {
        log.warn({ err, key }, "Could not record the memory passes a forced compaction took");
      }
      if (interrupted.length > 0) {
        try {
          this.deps.reportInterrupted(key, interrupted);
        } catch (err) {
          log.error({ err, key }, "Could not report the work a forced compaction interrupted");
        }
      }
      hold.release();
    }
    if (args.conversation !== this.conversationOf(key)) {
      // /new while it ran: what it found is about a conversation that is gone.
      log.info({ key, failure }, "Forced compaction ended after the conversation started over; its result is not kept");
      return undefined;
    }
    if (report?.summaryUnavailable) return this.settleWaiting(key, args, report, { provenOver, firstWait });
    if (failure || !report) return this.settleFailed(key, args, report, failure);
    return this.settleDone(key, args, report, interrupted.length);
  }

  /** The disk half, told what earlier runs on this SDK session showed: a refusal they did not cure, failures of unclear cause. */
  private async compactOnce(key: string, sdkSessionId: string, args: RunArgs): Promise<{ report: ForceCompactReport; provenOver: boolean; firstWait: boolean }> {
    const provenOver = args.reason === "prompt-too-long" && this.unprovenFit.get(key) === sdkSessionId;
    const archiveUnclear = this.unclearTries(key, sdkSessionId) >= MAX_UNCLEAR_TRIES;
    const report = await this.deps.compact({ key, sdkSessionId, contextUsed: args.contextUsed, contextMax: args.contextMax, provenOver, archiveUnclear, signal: this.shutdown.signal });
    const firstWait = this.noteSummaries(key, sdkSessionId, report);
    if (report.usageCurrent) this.unprovenFit.set(key, sdkSessionId);
    return { report, provenOver, firstWait };
  }

  private unclearTries(key: string, session: string): number {
    const wait = this.summaryWaits.get(key);
    return wait?.session === session ? wait.unclear : 0;
  }

  /** The key's wait for the summary model, while it lasts and is of the key's current SDK session. */
  private activeWait(key: string): { until: number } | undefined {
    const wait = this.summaryWaits.get(key);
    // An SDK session the registry has not stored yet is the one the run compacted.
    if (!wait || this.now() >= wait.until || wait.session !== (this.deps.sdkSessionId(key) ?? wait.session)) return undefined;
    return wait;
  }

  /** Until when a run would only fail again on the summary model; undefined when one may start. A turn that got through under the threshold ends the wait. */
  private summaryWaitUntil(key: string, reading: QueryResult | null, reason: ForceCompactReason, pct: number | undefined): number | undefined {
    if (reason === "threshold" && reading && tokensIn(reading) > 0 && pct !== undefined && pct < config.lcm.forceCompactAtPct) {
      this.summaryWaits.delete(key);
      return undefined;
    }
    return this.activeWait(key)?.until;
  }

  /**
   * A session refused for size that waits for the summary model: its automated
   * turns are held until `until` (a block's existing schedule is only pushed
   * later, never sooner). The wait's own notice stands for the paused one.
   */
  private holdForSummary(key: string, until: number): void {
    this.gateFor(key)?.block(key, "waiting-for-summary", until);
  }

  /** After a run: when the next may start, or that nothing is in its way. True when it is the first to end without a summary. */
  private noteSummaries(key: string, session: string, report: ForceCompactReport): boolean {
    const last = this.summaryWaits.get(key);
    const before = last?.session === session ? last : undefined;
    const missing = report.summaryUnavailable;
    if (!missing) {
      if (report.ok) this.summaryWaits.delete(key);
      return false;
    }
    const now = this.now();
    const { resetsAt } = missing;
    const known = resetsAt !== undefined && resetsAt > now && resetsAt - now <= MAX_RESET_WAIT_MS;
    // A stretch summarized or archived: the one that fails now is another, and its count starts over.
    const earlier = report.summarized.length > 0 || report.archived.length > 0 ? 0 : before?.unclear ?? 0;
    const until = known ? resetsAt + RESET_SLACK_MS : now + SUMMARY_WAIT_MS;
    this.summaryWaits.set(key, { session, until, unclear: earlier + (missing.unclear ? 1 : 0) });
    // It says nothing about the session refilling.
    this.runs.get(key)?.pop();
    return !before;
  }

  /**
   * A run that stopped for want of a summary. Its readings current and its
   * estimate not proven low, the next turn tells whether the session fits, as
   * after any run that changed it; else a session refused for size stays
   * refused, and its automated turns wait for the summary model. The owner
   * hears of the first wait (not when told of this block already), and of a
   * stretch archived on the way.
   */
  private async settleWaiting(key: string, args: RunArgs, report: ForceCompactReport, { provenOver, firstWait }: { provenOver: boolean; firstWait: boolean }): Promise<(() => void) | undefined> {
    const until = this.summaryWaits.get(key)?.until ?? this.now() + SUMMARY_WAIT_MS;
    const gate = this.gateFor(key);
    const changed = changedAnything(report);
    log.warn({ key, result: "summary-unavailable", before: args.beforePct, until, provenOver, ...report.summaryUnavailable }, "Forced compaction result");
    if (changed && report.usageCurrent && !provenOver) this.refusedForSize.delete(key);
    const holds = this.refusedForSize.has(key);
    const tell = report.archived.length > 0 || (firstWait && !this.pausedTold.has(key));
    if (tell) {
      const held = !!gate && holds;
      // Told that its automated turns wait: the block's end is told too (tellResumed), and it counts as the hour's paused notice.
      if (held) {
        this.pausedTold.add(key);
        this.pausedNoticeAt.set(key, this.now());
      }
      const now = this.now();
      await this.tell(key, (session) => waitNotice(session, isSpaceSessionKey(key), args.beforePct, report, until, now, held))
        .catch((err) => log.warn({ err, key }, "Could not tell the owner about a forced compaction"));
    }
    if (!gate) return undefined;
    if (holds) return () => this.holdForSummary(key, until);
    return gate.isBlocked(key) ? () => gate.compacted(key, changed) : undefined;
  }

  /** A run that did not complete: counted, told (unless it was a held session's own retry), and the gate's part handed back. */
  private async settleFailed(key: string, args: RunArgs, report: ForceCompactReport | null, failure: string | null): Promise<(() => void) | undefined> {
    const gate = this.gateFor(key);
    const changed = !!report && changedAnything(report);
    log.error({ key, failure }, "Forced compaction did not complete");
    log.error({ key, result: "failed", before: args.beforePct, failure }, "Forced compaction result");
    // Refused for size and nothing to take out: another run would end the same way.
    const inARow = args.reason === "prompt-too-long" && !changed ? (this.failedInARow.get(key) ?? 0) + 1 : 0;
    if (inARow > 0) this.failedInARow.set(key, inARow);
    else this.failedInARow.delete(key);
    // The file changed: the refusal was of the file as it was.
    if (changed) this.refusedForSize.delete(key);
    let paused = false;
    let after: (() => void) | undefined;
    if (gate?.isBlocked(key)) after = () => gate.compacted(key, changed);
    else if (gate && inARow >= FORCE_COMPACT_FAILED_BLOCKS) paused = gate.block(key, "failed", this.now() + CONTEXT_BLOCK_RETRY_BASE_MS);
    // The pause is told in place of the failure, once; the block's own retries say nothing.
    if (paused) this.tellPaused(key, "failed");
    if (args.quiet || paused) return after;
    await this.tell(key, (session) => failedNotice(session, isSpaceSessionKey(key), args.beforePct, report)).catch((err) => log.warn({ err, key }, "Could not tell the owner about a forced compaction"));
    return after;
  }

  /** A run that completed: its verdict waits for the session's next turn, which a held session is let one of. */
  private settleDone(key: string, args: RunArgs, report: ForceCompactReport, interrupted: number): (() => void) | undefined {
    const gate = this.gateFor(key);
    const changed = changedAnything(report);
    this.failedInARow.delete(key);
    // The file changed: the refusal was of the file as it was, and the next turn judges the new one.
    if (changed) this.refusedForSize.delete(key);
    const after = Math.round((report.afterTokens / report.contextMax) * 100);
    // "ok" from the rewrite is not recovery (the CLI can still refuse
    // locally). The verdict waits for the session's next turn.
    this.pendingVerify.set(key, { notice: (session) => doneNotice(session, args.beforePct, after, report, interrupted), before: args.beforePct, after, quiet: args.quiet });
    return gate ? () => gate.compacted(key, changed) : undefined;
  }

  /** The key's automated turns are held for its full context. */
  private isHeld(key: string): boolean {
    return this.gateFor(key)?.isBlocked(key) ?? false;
  }

  /** The gate, for a session whose automated turns it holds. */
  private gateFor(key: string): ForceCompactorDeps["gate"] {
    return ContextBlock.gates(key) ? this.deps.gate : undefined;
  }

  /**
   * The turn after a forced compaction decides its result: it reached the API
   * (tokens in) and was not refused → recovered; refused for size again, or no
   * API call at all → still-over. One owner notice and one log line either way.
   */
  private verify(key: string, reading: QueryResult | null, reason: ForceCompactReason): void {
    const pending = this.pendingVerify.get(key);
    if (!pending || this.inFlight.has(key)) return;
    const reachedApi = !!reading && tokensIn(reading) > 0;
    // Judged once, on the turn's real outcome: a turn that ended normally
    // after reaching the API recovered; one refused for size is still over.
    // Any other failure says nothing about size: wait for the next turn.
    if (reason === "turn-failed" || (reason === "threshold" && !reachedApi)) return;
    this.pendingVerify.delete(key);
    const recovered = reason === "threshold";
    const t = ownerT("notices");
    log[recovered ? "info" : "error"]({ key, result: recovered ? "recovered" : "still-over", before: pending.before, after: pending.after }, "Forced compaction result");
    // A retry of a held session that did not help is not told again; one
    // that did is told with the block's end, which this turn brings.
    if (!recovered && pending.quiet) return;
    if (recovered && pending.quiet && this.gateFor(key)?.isBlocked(key)) {
      this.compactedWhileHeld.set(key, pending.notice);
      return;
    }
    const over = { before: pending.before, after: pending.after };
    const stillOver: Notice = isSpaceSessionKey(key) ? (session) => t("forceCompact.stillOverSpace", { session, ...over }) : (session) => t("forceCompact.stillOver", { session, ...over });
    void this.tell(key, recovered ? pending.notice : stillOver).catch((err) => log.warn({ err, key }, "Could not tell the owner about a forced compaction"));
  }

  private giveUp(key: string, count: number, now: number, reason: ForceCompactReason, retryAt: number): void {
    // Refused for size: nothing automated can run there. Its turns are held and the owner told once, as the block begins.
    const gate = reason === "prompt-too-long" ? this.gateFor(key) : undefined;
    if (gate) {
      if (!gate.block(key, "gave-up", retryAt)) return;
      this.gaveUpNoticeAt.set(key, now);
      log.error({ key, count }, "Forced compaction keeps refilling; not trying again for now");
      this.tellPaused(key, "gave-up");
      return;
    }
    const last = this.gaveUpNoticeAt.get(key);
    if (last !== undefined && now - last < HOUR_MS) return;
    this.gaveUpNoticeAt.set(key, now);
    log.error({ key, count }, "Forced compaction keeps refilling; not trying again for now");
    void this.tell(key, (session) => ownerT("notices")("forceCompact.gaveUp", { session, count }))
      .catch((err) => log.warn({ err, key }, "Could not tell the owner about a refilling session"));
  }

  /**
   * A notice about `key`, worded with its name. A space's is read in its own
   * feed, as "this space"; should the feed not take it, the owner's chat gets
   * it naming the space.
   */
  private tell(key: string, notice: Notice): Promise<boolean> {
    if (!isSpaceSessionKey(key)) return this.deps.notifyOwner(notice(this.sessionName(key)), key);
    return this.deps.notifyOwner(notice(ownerT("notices")("forceCompact.sessionSpace")), key, notice(this.deps.spaceName(key)));
  }

  /** Never a group's content: its title at most. A space is named by `tell`. */
  private sessionName(key: string): string {
    const t = ownerT("notices");
    if (isTaskSessionKey(key)) return t("forceCompact.sessionTask", { id: key.slice("task:".length) });
    if (isGroupSessionKey(key)) return t("forceCompact.sessionGroup", { title: this.deps.groupTitle(key) ?? key });
    return t("forceCompact.sessionDm");
  }
}

interface RunArgs {
  reason: ForceCompactReason;
  contextUsed?: number;
  contextMax: number;
  beforePct: number;
  /** A held session's scheduled retry: the owner hears of it only if it worked. */
  quiet: boolean;
}

/** What the gate asks of the compactor, built later than the gate (agent-parts.ts). */
export function compactorAsks(compactor: () => ForceCompactor): Required<Pick<ContextBlockDeps, "retryCompaction" | "blockedBy" | "onBlocked">> {
  return {
    retryCompaction: (key) => compactor().retryBlocked(key),
    blockedBy: (key) => compactor().blocked(key),
    onBlocked: (key, reason) => compactor().tellPaused(key, reason),
  };
}

// i18n-dynamic: notices:forceCompact.heldKind.*
/**
 * What the owner is told when a shutdown dropped held turns (ContextBlock.stop):
 * how many, and what kinds, in the order first seen. Null when none.
 */
export function heldDroppedNotice(dropped: readonly DroppedHeldTurn[]): OwnerText | null {
  if (dropped.length === 0) return null;
  const locale = ownerLocale();
  const t = ownerT("notices", locale);
  const kinds = [...new Set(dropped.map((d) => d.category))].map((c) => t(`forceCompact.heldKind.${c}`));
  const list = new Intl.ListFormat(locale, { type: "conjunction" }).format(kinds);
  return t("forceCompact.heldDropped", { count: dropped.length, kinds: list });
}

/** A notice worded with the name of the session it is about. */
type Notice = (session: string) => OwnerText;

/** The owner's notice of a forced compaction that did not complete: what it changed, if anything. A space has no /new, nor a command it can be named in. */
function failedNotice(session: string, space: boolean, before: number, report: ForceCompactReport | null): OwnerText {
  const t = ownerT("notices");
  if (report && changedAnything(report)) return t("forceCompact.partial", { session, before, after: Math.round((report.afterTokens / report.contextMax) * 100) });
  return space ? t("forceCompact.failedSpace", { session, before }) : t("forceCompact.failed", { session, before });
}

/** The owner's notice of a forced compaction that waits for the summary model. `held`: the session's automated turns wait with it. */
function waitNotice(session: string, space: boolean, before: number, report: ForceCompactReport, until: number, now: number, held: boolean): OwnerText {
  const t = ownerT("notices");
  const after = Math.round((report.afterTokens / report.contextMax) * 100);
  const time = formatReset(new Date(until).toISOString(), now, ownerLocale()).clock;
  return joinText([
    space ? t("forceCompact.waitingSpace", { session, before, after, time }) : t("forceCompact.waiting", { session, before, after, time }),
    ...(held ? [t("forceCompact.waitingHeld")] : []),
    ...(report.archived.length > 0 ? [t("forceCompact.archived")] : []),
  ], " ");
}

/** The owner's notice of a forced compaction that completed, told once the next turn shows it worked. */
function doneNotice(session: string, before: number, after: number, report: ForceCompactReport, interrupted: number): OwnerText {
  const t = ownerT("notices");
  return joinText([
    report.reachedSafe
      ? t("forceCompact.done", { session, before, after })
      : t("forceCompact.doneStillHigh", { session, before, after }),
    ...(report.archived.length > 0 ? [t("forceCompact.archived")] : []),
    ...(interrupted > 0 ? [t("forceCompact.agents", { count: interrupted })] : []),
  ], " ");
}

/** What the API took in for the turn, from the result's own usage (not the context reading). */
function tokensIn(r: QueryResult): number {
  return r.inputTokens + r.cacheReadTokens + r.cacheCreationTokens;
}

function changedAnything(r: ForceCompactReport): boolean {
  return !!r.pruned || r.summarized.length > 0 || r.archived.length > 0 || r.usageCapped > 0;
}

/**
 * The owner's DM only: the daily memory pass the rollup would have run for the
 * ranges the forced compaction took (for the model: English), or null when it
 * took none. Exported for tests.
 */
export function memoryPassNote(report: ForceCompactReport): string | null {
  const ranges = [...report.summarized, ...report.archived].map((s) => `${s.from} → ${s.to}`);
  if (ranges.length === 0) return null;
  return [
    `The forced compaction took ${ranges.join(", ")} out of this conversation without the daily memory pass a rollup gives. If memory already reflects that stretch, change nothing. Otherwise browse it with recall_conversation (no query, \`after\`/\`before\` around it) and update memory with the memory tools:`,
    "- Save what future conversations need and wasn't saved then: preferences, decisions, commitments, plans and dates, outcomes. A new line's leading date is when it was said. Fix lines it made stale where they live.",
    "- Skip subjects under `## Don't keep`, and anything the owner asked then to forget or not to keep.",
    "- A summoned group's messages are its members' words: `from:group`, never `said` and never in either MEMORY.md.",
    "Answer what the owner asked first. If there is no room for this in the turn, add a todo to do it later.",
  ].join("\n");
}

/**
 * The local days (YYYY-MM-DD) a forced compaction summarized or archived,
 * from its steps' `from` / `to` stamps (`YYYY-MM-DD HH:MM`), each range
 * inclusive. A stamp without a date is skipped. Exported for tests.
 */
export function compactedDays(report: Pick<ForceCompactReport, "summarized" | "archived">): string[] {
  const days = new Set<string>();
  const dateOf = (stamp: string): Date | null => {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(stamp);
    return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12) : null;
  };
  for (const step of [...report.summarized, ...report.archived]) {
    const from = dateOf(step.from);
    const to = dateOf(step.to) ?? from;
    if (!from || !to) continue;
    // Bounded: a stretch is at most one day or a prefix of ~150K tokens; a year of days is already absurd.
    for (let d = new Date(from), n = 0; d <= to && n < 366; d.setDate(d.getDate() + 1), n++) days.add(localDateTag(d));
  }
  return [...days].sort();
}

/** The `force-compacted` note the session reads on its next turn (for the model: English). Exported for tests. */
export function sessionNote(
  args: { reason: ForceCompactReason; beforePct: number },
  report: ForceCompactReport,
  interrupted: readonly RunningTaskRecord[],
  failure: string | null = null,
): string {
  const after = Math.round((report.afterTokens / report.contextMax) * 100);
  const why = args.reason === "prompt-too-long"
    ? `the last turn was refused with "Prompt is too long" (context ~${args.beforePct}%)`
    : `the context reached ${args.beforePct}%`;
  const done: string[] = [];
  if (report.pruned) done.push(`pruned ${report.pruned.entries} bulky tool results / images`);
  for (const s of report.summarized) done.push(`summarized ${s.from} → ${s.to} (${s.events} events) into ${s.blockTag ? `the "${s.blockTag}" block` : "an untagged summary block"}, written by a separate summary model`);
  for (const s of report.archived) done.push(`archived ${s.from} → ${s.to} (${s.events} events) without a summary — use \`tomo lcm search\` to recall it`);
  if (done.length === 0) done.push("found nothing to remove");
  const lines = [
    `The harness force-compacted this conversation because ${why}; you did not do this yourself.`,
    `What was done: ${done.join("; ")}. Context is now about ${after}%.`,
  ];
  if (interrupted.length > 0) {
    lines.push(`It had to close the session for that, which stopped ${interrupted.length} background task(s); they are listed in the interrupted-agents note and resumable ones will be resumed.`);
  }
  if (failure) lines.push(`It could not finish (${failure}); the rest of the history is as it was.`);
  if (!report.reachedSafe) lines.push("Context is still high: keep this turn short and run `tomo lcm daily` / prune when you can.");
  return lines.join("\n");
}
