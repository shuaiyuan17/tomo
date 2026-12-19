/**
 * The gate a turn the task gives itself passes before it runs: the cap on
 * time active on its own (`maxActiveHours`) and the quota windows
 * (`quotaPauseAtPct`). The owner's word passes it. Its own state: the tasks
 * the owner started themselves whose first turn has not run, and, per task
 * paused for usage, the timer that lets it go on once that window resets.
 */
import { log } from "../../logger.js";
import { ownerT, type OwnerText } from "../../i18n/index.js";
import { formatTomoEvent } from "../../tomo-event.js";
import type { QuotaGateReading } from "../../usage/limits-log.js";
import { type SubsessionStore, type TransitionOptions, type TransitionOutcome } from "./store.js";
import type { SubsessionEvent } from "./state-machine.js";
import { type BackendTraits } from "./backend.js";
import { type PauseKind, activeTotalMs, appendInput, HARNESS, type SubsessionRecord } from "./types.js";
import { NOT_RELEASABLE, hasNewOwnerInput, inputQueueFull, newOwnerInputPending } from "./record-helpers.js";
import type { ServiceHost, TaskRef } from "./service-host.js";
import { SETTLE_RETRY_MS } from "./turn-plan.js";

/** How long past its window's reset a usage pause is let go (armQuotaResume). */
const QUOTA_RESUME_SLACK_MS = 60_000;
/** The longest delay setTimeout takes. */
const MAX_TIMER_MS = 2 ** 31 - 1;
/** Default of `subsessions.quotaPauseAtPct`: at this share of the fuller quota window, a task's own turns pause for the owner. */
export const QUOTA_PAUSE_PERCENT = 85;

/** What the gate needs from the service. All read at call time. */
export interface OwnTurnGateHost extends ServiceHost {
  /** Dispatch is open (start() ran). */
  open(): boolean;
  schedule(): void;
  transition(id: string, event: SubsessionEvent, opts?: TransitionOptions): TransitionOutcome;
  traitsOf(record: TaskRef): BackendTraits;
  /** active → waiting(owner), with its notice; returns whether it paused (SubsessionService.pause). */
  pause(
    record: SubsessionRecord,
    why: { kind: PauseKind; reason: string; failure?: boolean; resetsAt?: number },
    notice: OwnerText,
    guard?: (r: SubsessionRecord) => string | undefined,
    told?: () => void,
  ): boolean;
}

export class OwnTurnGate {
  constructor(private readonly host: OwnTurnGateHost) {}

  // The service's members under the names the methods below were written with.
  private get deps() { return this.host.deps(); }
  private get store(): SubsessionStore { return this.deps.store; }

  /** Drops every resume timer (the service is stopping). */
  stop(): void {
    for (const timer of this.quotaResumeTimers.values()) clearTimeout(timer);
    this.quotaResumeTimers.clear();
  }

  /** Per task paused for usage: the timer that lets it go on once that window resets (see armQuotaResume). */
  readonly quotaResumeTimers = new Map<string, NodeJS.Timeout>();

  /** The quota samples could not be read last time: logged once per failing stretch. */
  private quotaReadFailing = false;

  /**
   * Tasks the owner started themselves (`/s <id> start`) whose first turn has
   * not run yet: that turn is the owner's word, so it passes the cap and the
   * quota gate like a turn carrying their message.
   */
  readonly ownerStarted = new Set<string>();

  /**
   * A task paused for usage (`pausedBy.kind` "quota") with its window's reset
   * time known goes on by itself once that window resets: a timer releases
   * the pause (→ queued, through the scheduler like any release), and the
   * gate looks at the usage again before its turn. Armed at the pause and,
   * for pauses made before a restart, at start(). A task no longer in that
   * same pause when the timer fires (lifted, cancelled, paused anew) is left
   * alone. Without a reset time it waits for a word, as before.
   */
  armQuotaResume(record: SubsessionRecord): void {
    const resetsAt = record.pausedBy?.kind === "quota" ? record.pausedBy.resetsAt : undefined;
    if (!this.host.open() || resetsAt === undefined || record.status !== "waiting" || record.waitingOn !== "owner") return;
    const id = record.id;
    this.clearQuotaResume(id);
    // A little past the reset, so the provider's window has rolled over; capped at what setTimeout takes (re-armed then).
    this.setQuotaResumeTimer(id, resetsAt, Math.min(Math.max(0, resetsAt - this.host.now()) + QUOTA_RESUME_SLACK_MS, MAX_TIMER_MS));
  }

  private setQuotaResumeTimer(id: string, resetsAt: number, delay: number): void {
    const timer = setTimeout(() => {
      this.quotaResumeTimers.delete(id);
      try {
        this.resumeAfterQuotaReset(id, resetsAt);
      } catch (err) {
        // The table could not be read or written just now: asked again by a
        // timer (never at once), or the task would wait for a word after all.
        log.error({ err, id }, "Sub-session resume after a usage reset failed; trying again");
        if (this.host.open() && !this.deps.isStopping()) this.setQuotaResumeTimer(id, resetsAt, SETTLE_RETRY_MS);
      }
    }, delay);
    timer.unref?.();
    this.quotaResumeTimers.set(id, timer);
  }

  clearQuotaResume(id: string): void {
    const timer = this.quotaResumeTimers.get(id);
    if (!timer) return;
    clearTimeout(timer);
    this.quotaResumeTimers.delete(id);
  }

  private resumeAfterQuotaReset(id: string, resetsAt: number): void {
    if (!this.host.open() || this.deps.isStopping()) return;
    const record = this.store.get(id);
    const samePause = (r: SubsessionRecord) => r.status === "waiting" && r.waitingOn === "owner" && r.pausedBy?.kind === "quota" && r.pausedBy.resetsAt === resetsAt;
    if (!record || !samePause(record)) return;
    if (this.host.now() < resetsAt) {
      this.armQuotaResume(record);
      return;
    }
    const outcome = this.host.transition(id, "release", {
      reason: "its usage window reset",
      expectFrom: ["waiting"],
      guard: (r) => (samePause(r) ? undefined : NOT_RELEASABLE),
      patch: (r) => {
        // A full queue goes on with what it holds: the line is left out, never the release.
        if (!inputQueueFull(r)) appendInput(r, formatTomoEvent("subsession-continue", "The usage window that paused you has reset. Continue with the task."), HARNESS);
        (r.updates ??= []).push({ at: this.host.now(), text: ownerT("subsessions")("resumedAfterQuotaReset"), kind: "release" });
      },
    });
    if (!outcome.ok) {
      if (outcome.refused !== NOT_RELEASABLE) log.warn({ id, refused: outcome.refused }, "Could not resume a sub-session after its usage window reset; it waits for a word");
      return;
    }
    log.info({ id }, "A sub-session's usage window reset; it goes on");
    this.host.schedule();
  }

  /**
   * A turn the task gives itself (no owner input in it) is held when it has
   * been active on its own past `maxActiveHours`, or when the 5-hour or the
   * weekly window is at `quotaPauseAtPct` or more: it pauses for the owner (one notice).
   * The owner's word wakes it, or the owning session's note (`releaseByMain`);
   * after either, a time cap counts from there and a usage pause is not made
   * again until the window that made it resets (`quotaPass`). "again": the
   * pause was refused (the owner's input just landed): plan the turn afresh.
   */
  gateOwnTurn(record: SubsessionRecord, compact: boolean): "run" | "paused" | "again" {
    // The owner started it (/s start): its first turn is theirs, and a
    // /compact before that turn does not use the pass up.
    const startedByOwner = compact ? this.ownerStarted.has(record.id) : this.ownerStarted.delete(record.id);
    if (record.status !== "active") return "run";
    const reading = this.quotaReading();
    const threshold = this.quotaPausePercent();
    // The owner's words a pause kept (a failed or stopped turn carried them)
    // are not a new word of theirs: a release by the owning session brings
    // them back, and must not pass the gate on them.
    if (startedByOwner || hasNewOwnerInput(record)) return "run";
    const capHours = this.deps.config().maxActiveHours;
    if (capHours > 0) {
      const ownMs = activeTotalMs(record, this.host.now()) - (record.activeAtOwnerInputMs ?? 0);
      if (ownMs >= capHours * 3_600_000) {
        log.info({ id: record.id, ownMs, capHours }, "Sub-session over its wall-clock cap; pausing for the owner");
        return this.host.pause(record, { kind: "active_hours_cap", reason: `active ${capHours}h on its own (subsessions.maxActiveHours)` },
          ownerT("subsessions")("activeCap", { id: record.id, title: record.title, hours: capHours }), newOwnerInputPending) ? "paused" : "again";
      }
    }
    // Only a task whose turns spend the Claude subscription's quota is held
    // for it (a cloud task's own spend cap stands in).
    if (reading && reading.percent >= threshold && this.host.traitsOf(record).claudeQuota) {
      // A go-ahead after a quota pause stands until the window that made the
      // pause resets, whichever window is the fuller one now (a time, so a
      // reset nobody was running to see ends it all the same).
      if (record.quotaPass && this.host.now() < record.quotaPass.until) {
        log.debug({ id: record.id, window: reading.window, percent: reading.percent }, "Quota window nearly used, but the task was told to go on; not pausing it again");
        return "run";
      }
      const percent = Math.round(reading.percent);
      log.info({ id: record.id, window: reading.window, percent: reading.percent, threshold }, "Quota window nearly used; pausing a sub-session for the owner");
      const windowName = reading.window === "weekly" ? "weekly (all models)" : "5-hour";
      const vars = { id: record.id, title: record.title, percent };
      // With the reset time known it goes on by itself then (armQuotaResume).
      const t = ownerT("subsessions");
      const notice = reading.resetsAt !== undefined
        ? (reading.window === "weekly" ? t("quotaHighWeeklyResumes", vars) : t("quotaHighResumes", vars))
        : (reading.window === "weekly" ? t("quotaHighWeekly", vars) : t("quotaHigh", vars));
      // Kept with the pause: a go-ahead is good until this window resets.
      return this.host.pause(record, { kind: "quota", ...(reading.resetsAt !== undefined ? { resetsAt: reading.resetsAt } : {}), reason: `the ${windowName} quota window is at ${percent}% (pauses at ${threshold}%, subsessions.quotaPauseAtPct)` },
        notice, newOwnerInputPending) ? "paused" : "again";
    }
    return "run";
  }

  private quotaPausePercent(): number {
    return this.deps.config().quotaPauseAtPct ?? QUOTA_PAUSE_PERCENT;
  }

  /** The quota reading when it is at the pause threshold or over; undefined below it, unknown or unreadable. */
  quotaAtPause(): QuotaGateReading | undefined {
    const reading = this.quotaReading();
    return reading && reading.percent >= this.quotaPausePercent() ? reading : undefined;
  }

  /** The fuller quota window's share used, or undefined: none known, or unreadable (fail open, logged). */
  private quotaReading(): QuotaGateReading | undefined {
    if (!this.deps.quotaReading) return undefined;
    try {
      const reading = this.deps.quotaReading();
      this.quotaReadFailing = false;
      return reading;
    } catch (err) {
      if (!this.quotaReadFailing) log.warn({ err }, "Could not read the quota samples; sub-session turns are not held for quota");
      else log.debug({ err }, "Quota samples still unreadable");
      this.quotaReadFailing = true;
      return undefined;
    }
  }
}
