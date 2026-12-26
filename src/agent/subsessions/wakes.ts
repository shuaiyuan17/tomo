import { ownerT, type OwnerText } from "../../i18n/index.js";
import { log } from "../../logger.js";
import { isTaskSessionKey } from "../../sessions/keys.js";
import { formatTomoEvent } from "../../tomo-event.js";
import { CoalescedWake } from "../coalesced-wake.js";
import { KeyedBackoff } from "../keyed-backoff.js";
import type { MirrorTicket } from "../turn-runner.js";
import type { WaitingTask } from "../push-bell.js";
import type { SubsessionService } from "./service.js";

/**
 * Retry base for a task-message wake whose turn left its note unread,
 * doubling to MESSAGE_WAKE_RETRY_CAP_MS, no attempt limit: gentle on an API
 * that just failed, while a quiet session still reads the note within the cap.
 */
export const MESSAGE_WAKE_RETRY_BASE_MS = 10_000;
export const MESSAGE_WAKE_RETRY_CAP_MS = 5 * 60_000;

/** What the wakes need from the Agent; every call is made when a wake needs it, never cached. */
export interface SubsessionWakesDeps {
  /** The session's turn queue (SessionQueue.enqueue). */
  enqueue(key: string, task: () => Promise<void>): Promise<unknown>;
  /** The sub-session service; undefined while `subsessions.enabled` is off. */
  subsessions(): SubsessionService | undefined;
  /** The Agent is shutting down. */
  isStopping(): boolean;
  /** A turn on `key` is of the session's own audience. */
  isOwnAudienceTurn(key: string): boolean;
  /** The registry's active entries (SessionStore.listActiveEntries). */
  listActiveEntries(): Array<{ channelKey: string }>;
  /** A silent `task-relay` continuity turn on `key` (BackgroundTurns.processContinuity). `waiting`: the task it is to tell the owner about. */
  runRelayTurn(prompt: string, key: string, turnKind: OwnerText, waiting?: WaitingTask): Promise<void>;
  /**
   * The session's context is full and could not be compacted: its automated
   * turns are held (agent/context-block.ts). A wake there runs no turn and
   * arms no retry; the notes stay on disk, and `reopened` wakes for them.
   */
  contextBlocked?(key: string): boolean;
}

/** The owning session's side of task notes: the mirror note and the silent wakes (with their retry backoff). */
export class SubsessionWakes {
  /** Sessions with a sub-session mirror note in flight: one at a time (see takeMirrorNote). */
  private readonly mirrorInFlight = new Set<string>();
  /** Sessions with a mirror wake turn queued: later rounds ride on it. */
  private readonly mirrorWakes: CoalescedWake;
  /** Sessions with a task-message wake turn queued. */
  private readonly messageWakes: CoalescedWake;
  /** Message wake retries per session, after turns that left the note unread: one timer per session. */
  private readonly retry: KeyedBackoff;

  constructor(private readonly deps: SubsessionWakesDeps) {
    this.mirrorWakes = new CoalescedWake((key, task) => this.deps.enqueue(key, task));
    this.messageWakes = new CoalescedWake((key, task) => this.deps.enqueue(key, task));
    this.retry = new KeyedBackoff(MESSAGE_WAKE_RETRY_BASE_MS, MESSAGE_WAKE_RETRY_CAP_MS, (key) => this.message(key));
  }

  private get subsessions(): SubsessionService | undefined {
    return this.deps.subsessions();
  }

  /** The mirror note for a turn on `key`: only the session's own audience, one at a time so two turns never claim the same lines. */
  takeMirrorNote(key: string): MirrorTicket | undefined {
    if (!this.subsessions || this.mirrorInFlight.has(key) || !this.deps.isOwnAudienceTurn(key)) return undefined;
    const note = this.subsessions.mirrorNote(key);
    if (!note) return undefined;
    this.mirrorInFlight.add(key);
    return { key, prefix: `${note.text}\n\n`, upTo: note.upTo };
  }

  /** Mirror "turn": one queued per session, carrying all unseen rounds, skipped if another turn showed them. */
  mirror(parentKey: string): void {
    if (this.mirrorWakes.isQueued(parentKey)) return;
    const prompt = formatTomoEvent("subsession-activity",
      "A sub-session conversation is shown above. Take it in; nothing you write here is sent. If nothing needs doing, end with NO_REPLY.",
      { name: "check" });
    this.mirrorWakes.schedule(parentKey, async () => {
      // Only for words the owner wrote (another turn may have shown them meanwhile).
      if (this.deps.isStopping() || !this.subsessions?.hasUnseenOwnerWords(parentKey)) return;
      if (this.heldForContext(parentKey, "sub-session mirror wake")) return;
      // Asked again here: the quota window can fill while the wake waits.
      if (!this.subsessions.mirrorTurnAllowed()) return;
      await this.deps.runRelayTurn(prompt, parentKey, ownerT("notices")("suppressed.turn.subsessionMirror"));
    }, (err) => {
      log.error({ err, sessionKey: parentKey }, "Sub-session mirror turn failed in queue");
    });
  }

  /**
   * A silent turn on the owning session for its tasks' message and report
   * notes, carried as the pending-notes prefix; the turn decides what the
   * owner hears. One queued per session, skipped if another turn read them
   * all. Not held at the quota pause: these are for the owner.
   */
  message(parentKey: string): void {
    if (this.messageWakes.isQueued(parentKey)) return;
    const prompt = formatTomoEvent("subsession-message",
      "A sub-session (or the harness, about one) handed you something; it is in a note above. Act on it as that note says. A message for the owner: pass it on (send_message), hold it for a better moment, or fold it into other news. A question is for you: answer it with task_message, or ask the owner first when the call is theirs. A task the harness paused goes on with a task_message of yours once the owner says so (the note says which kind it is). A note that a sub-session is idle is for you alone: decide whether to compact it (task_compact). If nothing needs doing, end with NO_REPLY.",
      { name: "check" });
    let ran = false;
    this.messageWakes.schedule(parentKey, async () => {
      ran = true;
      if (this.deps.isStopping()) return;
      if (!this.subsessions?.hasWakeNote(parentKey)) {
        // Another turn read it: the next failure starts from the base again.
        this.retry.reset(parentKey);
        return;
      }
      // No turn and no backoff: every retry would be refused the same way.
      if (this.heldForContext(parentKey, "sub-session message wake")) {
        this.retry.reset(parentKey);
        return;
      }
      try {
        await this.deps.runRelayTurn(prompt, parentKey, ownerT("notices")("suppressed.turn.subsessionMessage"), this.subsessions.waitingReport(parentKey));
      } finally {
        this.retryMessage(parentKey);
      }
    }, (err) => {
      log.error({ err, sessionKey: parentKey }, "Sub-session message turn failed in queue");
      // Retried by the turn's own finally when it ran.
      if (!ran) this.retryMessage(parentKey);
    });
  }

  /** At start: wake every session with an unread task note (the service's wakes miss them if the table is unreadable). */
  wakeUnread(): void {
    if (!this.subsessions) return;
    try {
      for (const entry of this.deps.listActiveEntries()) {
        if (!isTaskSessionKey(entry.channelKey) && this.subsessions.hasWakeNote(entry.channelKey)) this.message(entry.channelKey);
      }
    } catch (err) {
      log.warn({ err }, "Could not wake sessions for unread sub-session notes");
    }
  }

  /**
   * After a message wake whose note went back unread, wake again with backoff,
   * then at the cap while it stays unread. One timer per session, and a firing
   * timer only asks for a merged wake; a new failure while a retry is pending
   * waits for it rather than resetting (a wake cannot tell new from repeated,
   * and resets would defeat the backoff). A quiet session resets it. In memory:
   * after a restart wakeUnread starts from the base.
   */
  private retryMessage(parentKey: string): void {
    if (!this.subsessions?.hasWakeNote(parentKey)) {
      this.retry.reset(parentKey);
      return;
    }
    if (this.deps.isStopping() || this.messageWakes.isQueued(parentKey)) return;
    const next = this.retry.schedule(parentKey);
    if (!next) return;
    const fields = { sessionKey: parentKey, attempt: next.attempt, delayMs: next.delayMs };
    if (next.attempt === 1) log.warn(fields, "Sub-session message turn left the note unread; retrying with backoff");
    else if (next.capped) log.warn(fields, "Sub-session message turns keep failing; retrying at the longest interval while the note stays unread");
    else log.debug(fields, "Sub-session message turn retry scheduled");
  }

  /** The session may take an automated turn again (ContextBlock.onMayRun): the wakes skipped meanwhile are asked for once. */
  reopened(parentKey: string): void {
    if (!this.subsessions || this.deps.isStopping()) return;
    try {
      if (this.subsessions.hasWakeNote(parentKey)) this.message(parentKey);
      if (this.subsessions.hasUnseenOwnerWords(parentKey)) this.mirror(parentKey);
    } catch (err) {
      log.warn({ err, sessionKey: parentKey }, "Could not wake a reopened session for its sub-session notes");
    }
  }

  private heldForContext(parentKey: string, turn: string): boolean {
    if (!this.deps.contextBlocked?.(parentKey)) return false;
    log.info({ sessionKey: parentKey, turn }, "Automated turn skipped without a model call (the session's context is full; its notes stay unread and are woken for when it fits again)");
    return true;
  }

  /** A turn that took a mirror note is over: the session may take the next one. */
  releaseMirror(key: string): void {
    this.mirrorInFlight.delete(key);
  }

  /** Drops the pending message-wake retry timers (Agent.stop). */
  stop(): void {
    this.retry.stop();
  }
}
