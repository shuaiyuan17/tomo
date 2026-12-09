import { ownerT, type OwnerText } from "../../i18n/index.js";
import { log } from "../../logger.js";
import { isTaskSessionKey } from "../../sessions/keys.js";
import { appendToTomoEventBody, formatTomoEvent } from "../../tomo-event.js";
import { CONTINUITY_DELIVERY_NOTE } from "../../continuity-defaults.js";
import { CoalescedWake } from "../coalesced-wake.js";
import { KeyedBackoff } from "../keyed-backoff.js";
import type { MirrorTicket } from "../turn-runner.js";
import { REPORT_WAKE_TEXT } from "./report-delivery.js";
import type { SubsessionService } from "./service.js";

/**
 * A note wake (task messages and reports) whose turn left a note unread is tried again after
 * MESSAGE_WAKE_RETRY_BASE_MS, doubling per attempt up to
 * MESSAGE_WAKE_RETRY_CAP_MS, with no attempt limit (see retryMessage).
 * The base is long enough not to hammer an API that just failed and short
 * enough that a blip costs seconds; the first five retries span about the
 * five minutes the old fixed retries did, and past that a quiet session
 * still reads the note within the cap.
 */
export const MESSAGE_WAKE_RETRY_BASE_MS = 10_000;
export const MESSAGE_WAKE_RETRY_CAP_MS = 5 * 60_000;

/**
 * A report's owed wake turn whose note another turn has already read is
 * tried at most this many times when its turns fail: the note is gone, so
 * nothing on disk asks for it any more, and the old one-shot wake tried
 * once. While a note is unread the wake retries without limit.
 */
export const REPORT_OWED_MAX_ATTEMPTS = 3;

/** What the silent turn for task messages is asked to do. */
const MESSAGE_WAKE_TEXT = "A sub-session (or the harness, about one) handed you something for the owner; it is in a note above. Pass it on as that note says (send_message), hold it for a better moment, or fold it into other news. A question waits for the owner's answer: put it to them, and pass their answer back with task_message and attach_owner_message, in the turn of their answer. A task the harness paused at a limit goes on with a task_message of your own once the owner says so (the note says which kind it is). A note that a sub-session is idle is for you alone: decide whether to compact it (task_compact). If nothing needs doing, end with NO_REPLY.";

/** What the wakes need from the Agent; every call is made when a wake needs it, never cached. */
export interface SubsessionWakesDeps {
  /** The session's turn queue (Agent.enqueueForSession). */
  enqueue(key: string, task: () => Promise<void>): Promise<unknown>;
  /** The sub-session service; undefined while `subsessions.enabled` is off. */
  subsessions(): SubsessionService | undefined;
  /** The Agent is shutting down. */
  isStopping(): boolean;
  /** A turn on `key` is of the session's own audience. */
  isOwnAudienceTurn(key: string): boolean;
  /** The registry's active entries (SessionStore.listActiveEntries). */
  listActiveEntries(): Array<{ channelKey: string }>;
  /**
   * A silent `task-relay` continuity turn on `key` (Agent.processContinuity);
   * `taskId`: the one task it is for, when there is one. Resolves false when
   * the turn failed (handled, not thrown); a turn the owner stopped is not a failure.
   */
  runRelayTurn(prompt: string, key: string, turnKind: OwnerText, taskId?: string): Promise<boolean | void>;
}

/**
 * The owning session's side of sub-session notes: the mirror note a turn
 * carries, and the silent turns that wake a session for a mirror round or
 * for the messages and reports its tasks handed it (with their retry backoff).
 */
export class SubsessionWakes {
  /** Sessions with a sub-session mirror note in flight: one at a time (see takeMirrorNote). */
  private readonly mirrorInFlight = new Set<string>();
  /** Sessions with a mirror wake turn queued: later rounds ride on it. */
  private readonly mirrorWakes: CoalescedWake;
  /** Sessions with a note wake turn queued (task messages and reports share it: one at a time per session). */
  private readonly noteWakes: CoalescedWake;
  /**
   * Reports whose wake turn has not run yet, per session (task ids). A report
   * wake runs its turn at least once even when another turn (the owner's, a
   * mirror round, a heartbeat) took the note first: that turn was not asked
   * to check the report and tell the owner. In memory: at start, an unread
   * note is what brings the wake back. Per task, a count of the wakes asked
   * for, so a turn clears only what was owed when it started (a later report
   * of the same task asked for during it stays owed).
   */
  private readonly reportOwed = new Map<string, Map<string, number>>();
  /** Failed owed-only turns per session and task (no note unread after them): bounded by REPORT_OWED_MAX_ATTEMPTS. */
  private readonly owedFailures = new Map<string, Map<string, number>>();
  /** Note wake retries per session, after turns that left a note unread: one timer per session. */
  private readonly retry: KeyedBackoff;

  constructor(private readonly deps: SubsessionWakesDeps) {
    this.mirrorWakes = new CoalescedWake((key, task) => this.deps.enqueue(key, task));
    this.noteWakes = new CoalescedWake((key, task) => this.deps.enqueue(key, task));
    this.retry = new KeyedBackoff(MESSAGE_WAKE_RETRY_BASE_MS, MESSAGE_WAKE_RETRY_CAP_MS, (key) => this.notes(key));
  }

  private get subsessions(): SubsessionService | undefined {
    return this.deps.subsessions();
  }

  /**
   * The sub-session mirror note for a turn on `key`: only a turn of the
   * session's own audience (a summoned group's turn on the owner's session
   * gets none), and one at a time per session, so two overlapping turns never
   * both claim the same lines.
   */
  takeMirrorNote(key: string): MirrorTicket | undefined {
    if (!this.subsessions || this.mirrorInFlight.has(key) || !this.deps.isOwnAudienceTurn(key)) return undefined;
    const note = this.subsessions.mirrorNote(key);
    if (!note) return undefined;
    this.mirrorInFlight.add(key);
    return { key, prefix: `${note.text}\n\n`, upTo: note.upTo };
  }

  /**
   * mirror "turn": a silent turn on the owning session so it sees a round of
   * a task's conversation with the owner. One queued at a time; when it runs
   * it carries everything unseen by then (rounds merge), and it does not run
   * at all if another turn has already shown it.
   */
  mirror(parentKey: string): void {
    if (this.mirrorWakes.isQueued(parentKey)) return;
    const prompt = appendToTomoEventBody(formatTomoEvent("subsession-activity",
      "A sub-session conversation is shown above. Take it in; nothing you write here is sent. If nothing needs doing, end with NO_REPLY.",
      { name: "check" }), CONTINUITY_DELIVERY_NOTE);
    this.mirrorWakes.schedule(parentKey, async () => {
      // Only for words the owner wrote (another turn may have shown them meanwhile).
      if (this.deps.isStopping() || !this.subsessions?.hasUnseenOwnerWords(parentKey)) return;
      // Asked again here: the quota window can fill while the wake waits.
      if (!this.subsessions.mirrorTurnAllowed()) return;
      await this.deps.runRelayTurn(prompt, parentKey, ownerT("notices")("suppressed.turn.subsessionMirror"));
    }, (err) => {
      log.error({ err, sessionKey: parentKey }, "Sub-session mirror turn failed in queue");
    });
  }

  /**
   * A silent turn on the owning session for the messages its tasks handed it
   * (`subsession-message` notes: task_reply / task_ask). The notes ride in as
   * the turn's pending-notes prefix; the turn decides whether and how the
   * owner hears them. Unlike the mirror wake, not held back at the quota
   * pause: these are messages for the owner, not a look-along. Shares one
   * queued wake and one retry with report wakes (see notes).
   */
  message(parentKey: string): void {
    this.notes(parentKey);
  }

  /**
   * A silent turn on the owning session for a finished task's report (its
   * `subsession-report` note): it runs once even if another turn took the
   * note first, and is retried like a message wake while the note stays
   * unread. Not held back at the quota pause either.
   */
  report(parentKey: string, taskId?: string): void {
    if (!this.subsessions) return;
    if (taskId !== undefined) {
      const owed = this.reportOwed.get(parentKey) ?? new Map<string, number>();
      owed.set(taskId, (owed.get(taskId) ?? 0) + 1);
      this.reportOwed.set(parentKey, owed);
    }
    this.notes(parentKey);
  }

  /**
   * The note wake: one queued at a time per session, for whatever task
   * messages and reports are unread when it starts (a report and a message
   * pending together get one turn, with both instructions). It does not run
   * when another turn has already read them all and no report's wake is
   * owed. Retried with backoff while any of them stays unread, or a report's
   * wake is still owed because its turn failed (see retryNotes), at most
   * REPORT_OWED_MAX_ATTEMPTS failed turns once no note is unread. A turn
   * that read the notes ends the wake whatever its outcome (one the owner
   * stopped included): the notes decide, and the owed turn only makes sure
   * the report's instruction was given once.
   */
  private notes(parentKey: string): void {
    if (this.noteWakes.isQueued(parentKey)) return;
    let ran = false;
    this.noteWakes.schedule(parentKey, async () => {
      ran = true;
      if (this.deps.isStopping()) return;
      const turn = this.noteTurn(parentKey);
      if (!turn) {
        // Another turn read them: the next failure starts from the base again.
        this.retry.reset(parentKey);
        return;
      }
      // What is owed as the turn starts: a report asked for during it stays owed.
      const owedAtStart = new Map(this.reportOwed.get(parentKey) ?? []);
      let failed = true;
      try {
        failed = (await this.deps.runRelayTurn(turn.prompt, parentKey, turn.kind, turn.taskId)) === false;
        if (!failed) this.clearOwed(parentKey, owedAtStart);
      } finally {
        if (failed) this.countOwedFailure(parentKey, owedAtStart);
        this.retryNotes(parentKey);
      }
    }, (err) => {
      log.error({ err, sessionKey: parentKey }, "Sub-session note turn failed in queue");
      // Retried by the turn's own finally when it ran. A queue that rejects counts against an owed turn too.
      if (!ran) {
        this.countOwedFailure(parentKey, new Map(this.reportOwed.get(parentKey) ?? []));
        this.retryNotes(parentKey);
      }
    });
  }

  /** Clears the owed wakes a turn started with (a later one, asked for during it, stays). */
  private clearOwed(parentKey: string, owedAtStart: Map<string, number>): void {
    const owed = this.reportOwed.get(parentKey);
    const failures = this.owedFailures.get(parentKey);
    for (const [id, count] of owedAtStart) {
      if (owed?.get(id) !== count) continue;
      owed.delete(id);
      failures?.delete(id);
    }
    if (owed?.size === 0) this.reportOwed.delete(parentKey);
    if (failures?.size === 0) this.owedFailures.delete(parentKey);
  }

  /**
   * A wake turn failed. While a note is unread it is retried without limit
   * (the note decides). With only owed turns left, each report's is
   * dropped after REPORT_OWED_MAX_ATTEMPTS failures of its own, logged once.
   */
  private countOwedFailure(parentKey: string, owedAtStart: Map<string, number>): void {
    if (owedAtStart.size === 0) return;
    if (this.hasUnreadNote(parentKey)) {
      this.owedFailures.delete(parentKey);
      return;
    }
    const failures = this.owedFailures.get(parentKey) ?? new Map<string, number>();
    const done = new Map<string, number>();
    for (const [id, count] of owedAtStart) {
      const attempts = (failures.get(id) ?? 0) + 1;
      if (attempts >= REPORT_OWED_MAX_ATTEMPTS) done.set(id, count);
      else failures.set(id, attempts);
    }
    this.owedFailures.set(parentKey, failures);
    if (done.size === 0) return;
    this.clearOwed(parentKey, done);
    for (const id of done.keys()) failures.delete(id);
    if (failures.size === 0) this.owedFailures.delete(parentKey);
    log.warn({ sessionKey: parentKey, attempts: REPORT_OWED_MAX_ATTEMPTS, tasks: [...done.keys()] },
      "Sub-session report turns keep failing and another turn already read the report note; giving up on the report's own turn");
  }

  /** The turn the unread notes (and owed report wakes) on `parentKey` call for, or undefined when there is nothing. */
  private noteTurn(parentKey: string): { prompt: string; kind: OwnerText; taskId?: string } | undefined {
    const subsessions = this.subsessions;
    if (!subsessions) return undefined;
    const messages = subsessions.hasMessageNote(parentKey);
    const reports = [...new Set([...subsessions.unreadReportTasks(parentKey), ...(this.reportOwed.get(parentKey)?.keys() ?? [])])];
    if (!messages && reports.length === 0) return undefined;
    if (reports.length === 0) {
      return { prompt: appendToTomoEventBody(formatTomoEvent("subsession-message", MESSAGE_WAKE_TEXT, { name: "check" }), CONTINUITY_DELIVERY_NOTE), kind: ownerT("notices")("suppressed.turn.subsessionMessage") };
    }
    const text = messages ? `${REPORT_WAKE_TEXT}\n\nThere are also messages from sub-sessions in notes above. ${MESSAGE_WAKE_TEXT}` : REPORT_WAKE_TEXT;
    return {
      prompt: appendToTomoEventBody(formatTomoEvent("subsession-report", text, { name: "check" }), CONTINUITY_DELIVERY_NOTE),
      kind: ownerT("notices")("suppressed.turn.subsessionReport"),
      // The usage row names the task only when the turn is for one task's report alone.
      ...(reports.length === 1 && !messages ? { taskId: reports[0] } : {}),
    };
  }

  /** A task message or report is still unread on the session. */
  private hasUnreadNote(parentKey: string): boolean {
    const subsessions = this.subsessions;
    return !!subsessions && (subsessions.hasMessageNote(parentKey) || subsessions.unreadReportTasks(parentKey).length > 0);
  }

  /** A note is unread, or a report's wake turn has not run yet (it failed). */
  private hasWakeOwed(parentKey: string): boolean {
    return this.reportOwed.has(parentKey) || this.hasUnreadNote(parentKey);
  }

  /**
   * At start: notes a task (or the harness, about one) handed a session and
   * no turn read yet, reports among them. The service wakes the scopes its
   * table names, but a table that can't be read names none, so every
   * session with one is woken here too (merged with a wake already queued;
   * a no-op once read).
   */
  wakeUnread(): void {
    if (!this.subsessions) return;
    try {
      for (const entry of this.deps.listActiveEntries()) {
        const key = entry.channelKey;
        if (isTaskSessionKey(key)) continue;
        // A report found here is owed its turn like one the task table names
        // (another turn may take the note before the wake runs).
        const reports = this.subsessions.unreadReportTasks(key);
        for (const id of reports) this.report(key, id);
        if (reports.length === 0 && this.subsessions.hasMessageNote(key)) this.notes(key);
      }
    } catch (err) {
      log.warn({ err }, "Could not wake sessions for unread sub-session notes");
    }
  }

  /**
   * After a note wake: a note it did not consume (the turn failed or was
   * cut short, and the note went back to the queue) gets another wake later,
   * with exponential backoff (MESSAGE_WAKE_RETRY_BASE_MS doubling up to
   * MESSAGE_WAKE_RETRY_CAP_MS) and no attempt limit: it keeps retrying at
   * the cap while a task message or report note stays unread. One timer per
   * session: a retry already pending covers a second failed wake, and a wake
   * already queued needs none (its own turn decides again). A firing timer
   * only asks for a wake, which merges with one queued meanwhile. So a new
   * note whose wake fails while an earlier retry is still pending waits for
   * that timer (at most the cap) instead of starting from the base: a wake
   * call alone can't tell a new note from a repeated one, and a reset there
   * would let repeated sends defeat the backoff. A turn that ran consumed
   * what it read, and a note that came in during it queued its own wake, so
   * a session that is quiet again makes no retry and its backoff resets.
   * The backoff is in memory: after a restart, wakeUnread
   * wakes every session with an unread note and a failure there starts
   * from the base again. stop() drops the pending timers.
   */
  private retryNotes(parentKey: string): void {
    if (!this.hasWakeOwed(parentKey)) {
      this.retry.reset(parentKey);
      return;
    }
    if (this.deps.isStopping() || this.noteWakes.isQueued(parentKey)) return;
    const next = this.retry.schedule(parentKey);
    if (!next) return;
    const fields = { sessionKey: parentKey, attempt: next.attempt, delayMs: next.delayMs };
    if (next.attempt === 1) log.warn(fields, "Sub-session note turn left a note unread; retrying with backoff");
    else if (next.capped) log.warn(fields, "Sub-session note turns keep failing; retrying at the longest interval while a note stays unread");
    else log.debug(fields, "Sub-session note turn retry scheduled");
  }

  /** A turn that took a mirror note is over: the session may take the next one. */
  releaseMirror(key: string): void {
    this.mirrorInFlight.delete(key);
  }

  /** Drops the pending note-wake retry timers and owed report wakes (Agent.stop). */
  stop(): void {
    this.retry.stop();
    this.reportOwed.clear();
    this.owedFailures.clear();
  }
}
