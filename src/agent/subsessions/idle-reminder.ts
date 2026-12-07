/**
 * The idle reminder (`subsessions.idleCompact`): tells a task's owning session
 * that the task sits idle with a large context and its prompt cache is about
 * to expire, so it can decide on a task_compact. Its own state is the one
 * timer; which stretch was told is on the task's record (`idleNotifiedFor`).
 */
import { DEFAULT_IDLE_COMPACT, type IdleCompactConfig } from "../../config.js";
import { log } from "../../logger.js";
import { formatTomoEvent } from "../../tomo-event.js";
import { formatIdleNote, idleNoteName, messageNoteNameOf, parseIdleNoteName } from "./notes.js";
import { idleStatus, truncate } from "./record-helpers.js";
import type { SubsessionServiceDeps } from "./service-types.js";
import type { SubsessionStore } from "./store.js";
import { TERMINAL_STATUSES, type SubsessionRecord } from "./types.js";

/**
 * How long a task's prompt cache lasts after its last turn. The idle
 * reminder (`subsessions.idleCompact`) is given only inside it: past it, a
 * compact reads the whole conversation at the full price, like the turn it
 * would save.
 */
export const PROMPT_CACHE_TTL_MS = 60 * 60_000;
/** A task whose idle reminder is due but could not be given yet (it was busy) is looked at again this soon. */
export const IDLE_RECHECK_MS = 60_000;
/** How much of a task's checkpoint (or last step) the idle reminder quotes. */
const IDLE_NOTE_EXCERPT = 600;

/** What the idle reminder needs from the service. All read at call time. */
export interface IdleReminderHost {
  deps(): Pick<SubsessionServiceDeps, "config" | "store" | "queuePendingNote" | "queuePendingNoteWith" | "messageWake" | "wakeScope">;
  /** The service clock (ms epoch). */
  now(): number;
  /** Dispatch is open, sub-sessions are usable, and Tomo is not stopping. */
  ready(): boolean;
  /** Is the task idle, with nothing running or owed (SubsessionService.isIdle)? */
  isIdle(record: SubsessionRecord): boolean;
  /** Was a task_compact asked for this task, and has not run yet? */
  compactRequested(id: string): boolean;
  /** Run an outward effect now, or once the service is live (SubsessionService.outward). */
  outward(effect: () => void): void;
  /** A task's record, undefined when it has none or the table cannot be read. */
  safeGet(id: string): SubsessionRecord | undefined;
  /** Run `fn`; a throw is logged, never passed on. */
  safely(fn: () => void, what: string): void;
  /** Take back one unread note on `parentKey` that `match` accepts; false when there is none. */
  withdrawMessageNote(parentKey: string, match: (note: string) => boolean): boolean;
  wakeForMessages(parentKey: string): void;
}

export class IdleReminder {
  /** The one timer, armed for the earliest task due (`arm`). */
  private timer?: NodeJS.Timeout;
  /** When `timer` fires (ms epoch on the service clock), for tests and logs. */
  private timerAt?: number;

  constructor(private readonly host: IdleReminderHost) {}

  private get deps() { return this.host.deps(); }
  private get store(): SubsessionStore { return this.deps.store; }

  /** Drops the timer (the service is stopping, or it is armed again). */
  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.timerAt = undefined;
  }

  private config(): IdleCompactConfig {
    return { ...DEFAULT_IDLE_COMPACT, ...this.deps.config().idleCompact };
  }

  /**
   * When the task's idle reminder is due (ms epoch), or undefined when it
   * gets none for this stretch: told already, compacted since its last turn,
   * too small (or its size not known), or a cloud or ended task. Whether it
   * is running is asked when it is due (`isIdle`).
   */
  private dueAt(record: SubsessionRecord, cfg: IdleCompactConfig): number | undefined {
    if (record.backend === "managed" || TERMINAL_STATUSES.has(record.status)) return undefined;
    const turnAt = record.lastTurnAt;
    if (turnAt === undefined || record.idleNotifiedFor === turnAt) return undefined;
    if (record.lastContextTokens === undefined || record.lastContextTokens < cfg.minTokens) return undefined;
    if (compactedSince(record, turnAt)) return undefined;
    return turnAt + cfg.idleMinutes * 60_000;
  }

  /**
   * The idle reminder's one pass: every task whose reminder is due and whose
   * prompt cache is still warm (less than PROMPT_CACHE_TTL_MS since its last
   * turn: after a restart, nothing is said about stretches already past it),
   * and that is idle now, gets one note on its owning session. Unread
   * reminders that no longer hold (the task ran, was compacted, or its cache
   * expired) are taken back. Then the timer is armed for the next one due.
   * The timer and the service's five-minute recheck call it.
   */
  check(): void {
    if (!this.host.ready()) return;
    const cfg = this.config();
    const tasks = this.store.list();
    for (const parentKey of new Set(tasks.map((t) => t.parentKey))) this.host.safely(() => this.withdrawStale(parentKey), "take back stale idle reminders");
    if (cfg.enabled) {
      const now = this.host.now();
      for (const task of tasks) {
        const due = this.dueAt(task, cfg);
        if (due === undefined || now < due || now - task.lastTurnAt! >= PROMPT_CACHE_TTL_MS) continue;
        if (!this.host.isIdle(task)) continue;
        this.host.safely(() => this.remind(task, now), "idle reminder");
      }
    }
    this.arm();
  }

  /**
   * One timer for the idle reminder, armed for the earliest reminder still
   * ahead (a task that was busy when its came up is looked at again by the
   * five-minute recheck, and a new turn starts its stretch again).
   */
  arm(): void {
    this.stop();
    if (!this.host.ready()) return;
    const cfg = this.config();
    if (!cfg.enabled) return;
    const now = this.host.now();
    let next: number | undefined;
    for (const task of this.store.list()) {
      const turnAt = task.lastTurnAt;
      if (turnAt === undefined || now - turnAt >= PROMPT_CACHE_TTL_MS) continue;
      const expiresAt = turnAt + PROMPT_CACHE_TTL_MS;
      const due = this.dueAt(task, cfg);
      let at: number | undefined;
      if (due !== undefined) {
        // Due already but not told (it was busy, or its note could not be
        // saved): looked at again every IDLE_RECHECK_MS from when it came
        // due (a fixed grid, so other tasks re-arming never push it back).
        at = due > now ? due : due + (Math.floor((now - due) / IDLE_RECHECK_MS) + 1) * IDLE_RECHECK_MS;
        if (at >= expiresAt) at = undefined;
      } else if (task.idleNotifiedFor === turnAt) {
        // Told: its note is taken back the moment its cache expires, if still unread.
        at = expiresAt;
      }
      if (at !== undefined && (next === undefined || at < next)) next = at;
    }
    if (next === undefined) return;
    this.timerAt = next;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.timerAt = undefined;
      this.host.safely(() => this.check(), "idle reminder check");
    }, Math.max(0, next - now));
    this.timer.unref?.();
  }

  /** When the idle reminder's timer fires next (ms epoch), if it is armed. */
  get nextCheckAt(): number | undefined {
    return this.timerAt;
  }

  /** The note for an idle task, on its owning session (a group's task: that group), and the wake for it. */
  private remind(record: SubsessionRecord, now: number): void {
    const turnAt = record.lastTurnAt!;
    const idleMinutes = Math.floor((now - turnAt) / 60_000);
    const expiresAt = turnAt + PROMPT_CACHE_TTL_MS;
    const lastStep = record.doneSteps?.at(-1);
    const lastWork = record.checkpoint
      ? { label: "Its last checkpoint", text: truncate(record.checkpoint.trim(), IDLE_NOTE_EXCERPT) }
      : lastStep ? { label: "Its last step done", text: truncate(`${lastStep.text}${lastStep.result ? ` — ${lastStep.result}` : ""}`, IDLE_NOTE_EXCERPT) } : undefined;
    const facts = {
      status: idleStatus(record),
      contextTokens: record.lastContextTokens!,
      idleMinutes,
      cacheMinutesLeft: Math.max(1, Math.floor((expiresAt - now) / 60_000)),
      cacheExpiresAt: expiresAt,
      ...(lastWork ? { lastWork } : {}),
    };
    const name = idleNoteName(record.id, turnAt, JSON.stringify(facts));
    const note = formatIdleNote(record, facts, name);
    // The mark and the note together where they can be: told exactly once
    // per stretch. A mark that could not be written takes the note back.
    const mark = () => {
      this.store.update(record.id, (r) => { if (r.lastTurnAt === turnAt) r.idleNotifiedFor = turnAt; });
    };
    let saved = false;
    if (this.deps.queuePendingNoteWith) {
      saved = this.deps.queuePendingNoteWith(record.parentKey, note, mark);
    } else if (this.deps.queuePendingNote(record.parentKey, note)) {
      try { mark(); saved = true; } catch (err) {
        this.host.withdrawMessageNote(record.parentKey, (n) => messageNoteNameOf(n) === name);
        throw err;
      }
    }
    if (!saved) {
      log.warn({ id: record.id }, "Could not hand the idle reminder to the owning session; trying again at the next check");
      this.host.withdrawMessageNote(record.parentKey, (n) => messageNoteNameOf(n) === name);
      return;
    }
    log.info({ id: record.id, idleMinutes, contextTokens: record.lastContextTokens }, "Sub-session idle with a warm cache; asked its owning session whether to compact it");
    if (this.deps.messageWake) this.host.wakeForMessages(record.parentKey);
    else this.host.outward(() => this.deps.wakeScope(record.parentKey, formatTomoEvent("subsession-message",
      "A note above says a sub-session is idle with its prompt cache about to expire. Decide whether to task_compact it; there is nothing to tell the owner. If you leave it, end with NO_REPLY.",
      { name: "check" }), record.id));
  }

  /**
   * Take back unread idle reminders on `parentKey` that no longer hold: the
   * task is gone, ran again (another `lastTurnAt`), was compacted since, is
   * running, or its cache has expired (a compact then saves nothing).
   */
  withdrawStale(parentKey: string): void {
    const now = this.host.now();
    // Taken back only because it is busy for now, in the same warm stretch:
    // it may be told again once idle (the work may end with no turn).
    const busy = new Map<string, number>();
    const stale = (n: string): boolean => {
      const idle = parseIdleNoteName(messageNoteNameOf(n));
      if (!idle) return false;
      const record = this.host.safeGet(idle.id);
      if (!record || record.parentKey !== parentKey || record.lastTurnAt !== idle.turnAt) return true;
      if (now - idle.turnAt >= PROMPT_CACHE_TTL_MS) return true;
      if (compactedSince(record, idle.turnAt)) return true;
      if (TERMINAL_STATUSES.has(record.status)) return true;
      // Busy again (a turn, its own background work, a turn owed): compacting
      // it is refused now.
      if (this.host.isIdle(record)) return false;
      if (!this.host.compactRequested(record.id)) busy.set(record.id, idle.turnAt);
      return true;
    };
    while (this.host.withdrawMessageNote(parentKey, stale)) { /* next */ }
    for (const [id, turnAt] of busy) {
      this.host.safely(() => this.store.update(id, (r) => { if (r.idleNotifiedFor === turnAt && r.lastTurnAt === turnAt) delete r.idleNotifiedFor; }), "let an idle reminder be given again");
    }
  }
}

/**
 * A `/compact` ran on the task since its turn that ended at `turnAt`. Never
 * the SDK's own compaction: that one happens in the middle of a turn, so it
 * is part of the turn (whose reading is taken after it), even when the two
 * carry the same millisecond.
 */
function compactedSince(record: SubsessionRecord, turnAt: number): boolean {
  return (record.compactions ?? []).some((c) => c.ok && c.by !== "auto" && c.at >= turnAt);
}
