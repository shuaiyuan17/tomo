import { config } from "../config.js";
import { log } from "../logger.js";
import { errorMessage } from "../error-text.js";
import { joinText, ownerLocale, ownerT, type OwnerText } from "../i18n/index.js";
import { formatTomoEvent, markOwnerAudience } from "../tomo-event.js";
import { isGroupSessionKey, isSpaceSessionKey, isTaskSessionKey, sessionKind, spaceIdFromSessionKey } from "../sessions/keys.js";
import { localDateTag } from "../lcm/blocks.js";
import type { ForceCompactReport } from "../lcm/force-compact.js";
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
 * Refused for size again before any turn got through: the estimate it stopped
 * on was too low, and the next run is told so (`provenOver`). Never the first
 * run: its refusal may be the CLI's own, on a stale reading.
 * No summary to be had for now (usage limit, outage): the run ends without
 * archiving, does not count toward the hourly limit, and no other starts until
 * the limit resets, or for SUMMARY_WAIT_MS. The owner is told once.
 * At most FORCE_COMPACT_MAX_PER_HOUR runs per key an hour, then the owner is
 * told once and the session left alone.
 */

export const FORCE_COMPACT_MAX_PER_HOUR = 3;
const HOUR_MS = 60 * 60_000;
/** Between tries when the summary model is unavailable and nothing says until when. */
export const SUMMARY_WAIT_MS = 30 * 60_000;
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
  notifyOwner(text: OwnerText): Promise<boolean>;
  /** A group's title, for the owner notice. */
  groupTitle(key: string): string | undefined;
  /** Tell the session about the interrupted work and queue the turn that resumes it (after the hold is released). */
  reportInterrupted(key: string, records: RunningTaskRecord[]): void;
  /** Record that these local days (YYYY-MM-DD, all before today) lost their daily memory pass to the compaction (`memory_runs`, one row per day however often). Owner's DM only. */
  memoryPassSkipped?(days: string[]): void;
  now?: () => number;
}

/** Why a session that is refused for size is not being compacted, and when (ms epoch) the next refused turn starts a run again. */
export interface CompactorBlock {
  /** waiting-for-summary: no summary can be had for now; gave-up: the hour's runs are used up. */
  reason: "waiting-for-summary" | "gave-up";
  until?: number;
}

/** threshold: a turn that reached its result; prompt-too-long: refused for size; turn-failed: any other error result (judges nothing). */
export type ForceCompactReason = "threshold" | "prompt-too-long" | "turn-failed";

export class ForceCompactor {
  private inFlight = new Map<string, Promise<void>>();
  private runs = new Map<string, number[]>();
  private gaveUpNoticeAt = new Map<string, number>();
  /** Last real window seen per key: a "Prompt is too long" result may carry none. */
  private windows = new Map<string, number>();
  /** A finished run whose result is told only once the session's next turn shows it: reached the API, or still refused. */
  private pendingVerify = new Map<string, { notice: OwnerText; session: string; before: number; after: number }>();
  /** Per key, the SDK session whose usage readings a forced compaction brought up to date, until a turn gets through: a size refusal meanwhile is no stale reading. */
  private unprovenFit = new Map<string, string>();
  /** Per key: no summary could be had. `until`: when to try again; `unclear`: tries in a row that failed on one stretch for no known reason. */
  private summaryWaits = new Map<string, { session: string; until: number; unclear: number }>();
  /** Per key, what `blocked` answers: set where a refused session is left uncompacted. */
  private blocks = new Map<string, Required<CompactorBlock> & { session: string | undefined }>();
  private readonly now: () => number;
  private readonly shutdown = new AbortController();

  constructor(private readonly deps: ForceCompactorDeps) {
    this.now = deps.now ?? Date.now;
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

  /** Someone else compacted the session (`tomo lcm`, `lcm_rollup`): the size a refusal would be judged against is gone. */
  noteCompacted(key: string): void {
    this.unprovenFit.delete(key);
    this.summaryWaits.delete(key);
    this.blocks.delete(key);
  }

  /**
   * Whether a turn on the key would only be refused for size again: its last
   * one was, and no compaction starts before `until`. Undefined otherwise, so
   * also for a session over the threshold whose turns still get through, and
   * from `until` on: the next refused turn then starts a run. A query only:
   * it changes nothing and starts nothing.
   */
  blocked(key: string): CompactorBlock | undefined {
    const block = this.blocks.get(key);
    if (!block || !ForceCompactor.enabled() || this.now() >= block.until || block.session !== this.deps.sdkSessionId(key)) return undefined;
    return { reason: block.reason, until: block.until };
  }

  /**
   * Called after every turn. True when a forced compaction is running for
   * the key (started now or already); the caller then skips the nudge.
   * Synchronous up to the hold, so no other turn can slip in between.
   */
  maybeStart(key: string, reading: QueryResult | null, reason: ForceCompactReason): boolean {
    if (!ForceCompactor.enabled() || this.shutdown.signal.aborted) return false;
    this.verify(key, reading, reason);
    if (reason === "turn-failed") return false;
    const real = reading && !reading.contextEstimated && reading.contextMax > 0 ? reading : null;
    if (real) this.windows.set(key, real.contextMax);
    if (this.inFlight.has(key)) return true;
    const pct = real ? (real.contextUsed / real.contextMax) * 100 : undefined;
    const waitUntil = this.summaryWaitUntil(key, reading, reason, pct);
    if (waitUntil !== undefined) return this.leave(key, reason, { reason: "waiting-for-summary", until: waitUntil });
    if (reason === "threshold" && (pct === undefined || pct < config.lcm.forceCompactAtPct)) return false;
    const contextMax = real?.contextMax ?? this.lastWindow(key);
    if (!contextMax) {
      log.warn({ key, reason }, "Forced compaction skipped: no context window known for this session yet");
      return false;
    }
    const now = this.now();
    const recent = (this.runs.get(key) ?? []).filter((t) => now - t < HOUR_MS);
    this.runs.set(key, recent);
    if (recent.length >= FORCE_COMPACT_MAX_PER_HOUR) {
      this.giveUp(key, recent.length, now);
      return this.leave(key, reason, { reason: "gave-up", until: Math.min(...recent) + HOUR_MS });
    }
    const hold = this.deps.hold(key);
    if (!hold) {
      log.info({ key, reason }, "Forced compaction deferred: another rewrite or a rewind holds the session");
      return false;
    }
    recent.push(now);
    this.blocks.delete(key);
    const beforePct = Math.round(pct ?? 100);
    // The reading calibrates the compaction's estimate only when the turn
    // reached the API: a turn the CLI refused locally (no tokens in or out)
    // reports the CLI's own estimate, built on the very stale usage this run
    // is about to cap. Taking it as the truth would compact far too much.
    const reachedApi = !!real && tokensIn(real);
    const run = this.run(hold, { reason, contextUsed: reachedApi ? real.contextUsed : undefined, contextMax, beforePct })
      .catch((err) => log.error({ err, key }, "Forced compaction failed"))
      .finally(() => { if (this.inFlight.get(key) === run) this.inFlight.delete(key); });
    this.inFlight.set(key, run);
    return true;
  }

  private lastWindow(key: string): number | undefined {
    return this.windows.get(key) ?? (this.deps.persistedWindow?.(key) || undefined);
  }

  private unclearTries(key: string, session: string): number {
    const wait = this.summaryWaits.get(key);
    return wait?.session === session ? wait.unclear : 0;
  }

  /** No run for now. The session is blocked only when its turns are refused, not when one got through over the threshold. */
  private leave(key: string, reason: ForceCompactReason, block: Required<CompactorBlock>): false {
    if (reason === "prompt-too-long") this.blocks.set(key, { ...block, session: this.deps.sdkSessionId(key) });
    return false;
  }

  /** Until when a run would only fail again on the summary model; undefined when one may start. A turn that got through under the threshold ends the wait. */
  private summaryWaitUntil(key: string, reading: QueryResult | null, reason: ForceCompactReason, pct: number | undefined): number | undefined {
    const wait = this.summaryWaits.get(key);
    if (!wait || wait.session !== this.deps.sdkSessionId(key)) return undefined;
    if (reason === "threshold" && reading && tokensIn(reading) && pct !== undefined && pct < config.lcm.forceCompactAtPct) {
      this.summaryWaits.delete(key);
      return undefined;
    }
    return this.now() < wait.until ? wait.until : undefined;
  }

  /** After a run: when the next may start, or that nothing is in its way. True when it is the first to end without a summary. */
  private noteSummaries(key: string, session: string, report: ForceCompactReport, reason: ForceCompactReason, provenOver: boolean): boolean {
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
    const earlier = report.summarized.length > 0 ? 0 : before?.unclear ?? 0;
    const until = known ? resetsAt + RESET_SLACK_MS : now + SUMMARY_WAIT_MS;
    this.summaryWaits.set(key, { session, until, unclear: earlier + (missing.unclear ? 1 : 0) });
    // An unproven estimate leaves it open whether the next turn is refused: that turn tells.
    if (provenOver || !report.usageCurrent) this.leave(key, reason, { reason: "waiting-for-summary", until });
    // It says nothing about the session refilling.
    this.runs.get(key)?.pop();
    return !before;
  }

  private async run(
    hold: ForceCompactHold,
    args: { reason: ForceCompactReason; contextUsed?: number; contextMax: number; beforePct: number },
  ): Promise<void> {
    const { key } = hold;
    log.warn({ key, reason: args.reason, pct: args.beforePct }, "Context full: the harness is compacting the session itself");
    let interrupted: RunningTaskRecord[] = [];
    let report: ForceCompactReport | null = null;
    let failure: string | null = null;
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
        const provenOver = args.reason === "prompt-too-long" && this.unprovenFit.get(key) === sdkSessionId;
        report = await this.deps.compact({ key, sdkSessionId, contextUsed: args.contextUsed, contextMax: args.contextMax, provenOver, archiveUnclear: this.unclearTries(key, sdkSessionId) >= MAX_UNCLEAR_TRIES, signal: this.shutdown.signal });
        firstWait = this.noteSummaries(key, sdkSessionId, report, args.reason, provenOver);
        if (report.usageCurrent) this.unprovenFit.set(key, sdkSessionId);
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
    await this.conclude(key, args.beforePct, { report, failure, firstWait, interrupted: interrupted.length });
  }

  /** Log a run's result and tell the owner, now or (`pendingVerify`) once the next turn shows it. */
  private async conclude(
    key: string, beforePct: number,
    { report, failure, firstWait, interrupted }: { report: ForceCompactReport | null; failure: string | null; firstWait: boolean; interrupted: number },
  ): Promise<void> {
    const session = this.sessionName(key);
    if (report?.summaryUnavailable) {
      const until = this.summaryWaits.get(key)?.until;
      log.warn({ key, result: "summary-unavailable", before: beforePct, until, ...report.summaryUnavailable }, "Forced compaction result");
      // An archived stretch is news of its own.
      if (!firstWait && report.archived.length === 0) return;
      await this.deps.notifyOwner(waitNotice(session, beforePct, report, until ?? this.now(), this.now()))
        .catch((err) => log.warn({ err, key }, "Could not tell the owner about a forced compaction"));
      return;
    }
    if (failure || !report) {
      log.error({ key, failure }, "Forced compaction did not complete");
      const notice = failedNotice(session, beforePct, report);
      log.error({ key, result: "failed", before: beforePct, failure }, "Forced compaction result");
      await this.deps.notifyOwner(notice).catch((err) => log.warn({ err, key }, "Could not tell the owner about a forced compaction"));
      return;
    }
    const after = Math.round((report.afterTokens / report.contextMax) * 100);
    // "ok" from the rewrite is not recovery (the CLI can still refuse
    // locally). The verdict waits for the session's next turn.
    this.pendingVerify.set(key, { notice: doneNotice(session, beforePct, after, report, interrupted), session, before: beforePct, after });
  }

  /**
   * The turn after a forced compaction decides its result: it reached the API
   * (tokens in) and was not refused → recovered; refused for size again, or no
   * API call at all → still-over. One owner notice and one log line either way.
   */
  private verify(key: string, reading: QueryResult | null, reason: ForceCompactReason): void {
    if (this.inFlight.has(key)) return;
    const reachedApi = !!reading && tokensIn(reading);
    if (reason === "threshold" && reachedApi) {
      this.unprovenFit.delete(key);
      this.blocks.delete(key);
    }
    const pending = this.pendingVerify.get(key);
    if (!pending) return;
    // Judged once, on the turn's real outcome: a turn that ended normally
    // after reaching the API recovered; one refused for size is still over.
    // Any other failure says nothing about size: wait for the next turn.
    if (reason === "turn-failed" || (reason === "threshold" && !reachedApi)) return;
    this.pendingVerify.delete(key);
    const recovered = reason === "threshold";
    const t = ownerT("notices");
    log[recovered ? "info" : "error"]({ key, result: recovered ? "recovered" : "still-over", before: pending.before, after: pending.after }, "Forced compaction result");
    const text = recovered ? pending.notice : t("forceCompact.stillOver", { session: pending.session, before: pending.before, after: pending.after });
    void this.deps.notifyOwner(text).catch((err) => log.warn({ err, key }, "Could not tell the owner about a forced compaction"));
  }

  private giveUp(key: string, count: number, now: number): void {
    const last = this.gaveUpNoticeAt.get(key);
    if (last !== undefined && now - last < HOUR_MS) return;
    this.gaveUpNoticeAt.set(key, now);
    log.error({ key, count }, "Forced compaction keeps refilling; not trying again for now");
    void this.deps.notifyOwner(ownerT("notices")("forceCompact.gaveUp", { session: this.sessionName(key), count }))
      .catch((err) => log.warn({ err, key }, "Could not tell the owner about a refilling session"));
  }

  /** Never a group's content: its title at most. */
  private sessionName(key: string): string {
    const t = ownerT("notices");
    if (isTaskSessionKey(key)) return t("forceCompact.sessionTask", { id: key.slice("task:".length) });
    if (isSpaceSessionKey(key)) return t("forceCompact.sessionSpace", { id: spaceIdFromSessionKey(key) ?? key });
    if (isGroupSessionKey(key)) return t("forceCompact.sessionGroup", { title: this.deps.groupTitle(key) ?? key });
    return t("forceCompact.sessionDm");
  }
}

/** The turn reached the API: it was billed for input. */
function tokensIn(r: QueryResult): boolean {
  return r.inputTokens + r.cacheReadTokens + r.cacheCreationTokens > 0;
}

/** The owner's notice of a forced compaction that did not complete: what it changed, if anything. */
function failedNotice(session: string, before: number, report: ForceCompactReport | null): OwnerText {
  const t = ownerT("notices");
  return report && changedAnything(report)
    ? t("forceCompact.partial", { session, before, after: Math.round((report.afterTokens / report.contextMax) * 100) })
    : t("forceCompact.failed", { session, before });
}

/** The owner's notice of a forced compaction that waits for the summary model. */
function waitNotice(session: string, before: number, report: ForceCompactReport, until: number, now: number): OwnerText {
  const t = ownerT("notices");
  const after = Math.round((report.afterTokens / report.contextMax) * 100);
  return joinText([
    t("forceCompact.waiting", { session, before, after, time: formatReset(new Date(until).toISOString(), now, ownerLocale()).clock }),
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
