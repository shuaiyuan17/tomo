import { ownerT, type OwnerText } from "../../i18n/index.js";
import { log } from "../../logger.js";
import { isSpaceSessionKey, isTaskSessionKey } from "../../sessions/keys.js";
import { formatTomoEvent } from "../../tomo-event.js";
import { CoalescedWake } from "../coalesced-wake.js";
import { KeyedBackoff } from "../keyed-backoff.js";
import { currentSessionModel } from "../model-switch.js";
import { GUESS_DELAYS_MS, isAccountWideLimit, usageLimitResetOf, usageLimitRetryAt, type UsageLimitHit, type UsageLimitHook } from "../usage-limit-reset.js";
import { watchBus } from "../../watch/bus.js";
import type { WatchEvent } from "../../watch/protocol.js";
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
/**
 * The short tries (10 s doubling to the cap: about ten minutes of them)
 * before the wake slows down. Every try that fails leaves its prompt in the
 * conversation, so trouble that lasts must not get a try every few minutes:
 * at the cap, a day of it would add some 280 prompts.
 */
const MESSAGE_WAKE_SHORT_TRIES = 6;
/** Then: the usage limit's guesses (15, 30, 60, 120 minutes), then hourly while the note stays unread. */
const MESSAGE_WAKE_SLOW_DELAYS_MS: readonly number[] = [...GUESS_DELAYS_MS, 60 * 60_000];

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
  /** The session's conversation is on Claude: a turn that worked there says the account takes calls. */
  onClaude(key: string): boolean;
  /** The sessions' model choices (currentSessionModel), for the model a session runs on now. */
  modelOverrides: ReadonlyMap<string, string>;
  /**
   * A silent `task-relay` turn on `key` (BackgroundTurns.runTaskRelay).
   * `waiting`: the task it is to tell the owner about. `onUsageLimit`: told,
   * before the promise settles, when the turn failed on a usage limit or
   * transient trouble.
   */
  runRelayTurn(prompt: string, key: string, turnKind: OwnerText, opts?: { waiting?: WaitingTask | undefined; onUsageLimit?: UsageLimitHook; quiet?: boolean }): Promise<void>;
  /** The owner's projects' keys: a message left for one is woken for at start though it never had a turn. Absent: none. */
  projectKeys?(): string[];
  presence?: Pick<import("../../push/presence.js").WebPresence, "away" | "onReturn">;
  /**
   * The session's context is full and could not be compacted: its automated
   * turns are held (agent/context-block.ts). A wake there runs no turn and
   * arms no retry; the notes stay on disk, and `reopened` wakes for them.
   */
  contextBlocked?(key: string): boolean;
}

/** A session whose message wake waits for the usage limit to reset. */
interface LimitWait {
  /** When the turn that hit the limit had ended. */
  since: number;
  resetsAt: number | undefined;
  /** The window it is of, when the SDK named it. */
  window: string | undefined;
}

/** The owning session's side of task notes: the mirror note and the silent wakes (with their retry backoff). */
/** The message wake's prompt for a space (a project's coordinator, mostly), which speaks on its own page and to no chat. */
const SPACE_CHECK = "Something was left for you; it is in a note above (from the owner's main conversation, from another project, from a sub-session of yours, or from the harness about one). Act on it as that note says. What the owner should hear of it, say in your reply: a message for them, what came of a report. For task-activity, skip progress; an update may hold a question. Use message_task to answer a question or pass a decision with its context_message_ids. When several results are here, tell them in one reply. If there is nothing to surface, end with NO_REPLY.";

export class SubsessionWakes {
  /** Sessions with a sub-session mirror note in flight: one at a time (see takeMirrorNote). */
  private readonly mirrorInFlight = new Set<string>();
  /** Deferred project keys only. The activity notes themselves stay in the durable queue. */
  private readonly deferredProjects = new Set<string>();

  private catchUp(): void {
    for (const key of [...this.deferredProjects]) {
      this.deferredProjects.delete(key);
      this.message(key);
    }
  }

  private readonly mirrorWakes: CoalescedWake;
  /** Sessions with a task-message wake turn queued. */
  private readonly messageWakes: CoalescedWake;
  /** Message wake retries per session, after turns that left the note unread: one timer per session. */
  private readonly retry: KeyedBackoff;
  /** Sessions held for a usage limit: no message wake until the retry timer fires, or a turn shows the account works. */
  private readonly limitWaits = new Map<string, LimitWait>();
  /** The reset time a session's wake was already tried ahead of, on another session's word: once for each. */
  private readonly triedEarly = new Map<string, number | undefined>();
  /** The reset time, already past, a session's wake was last tried a minute after (usageLimitRetryAt). */
  private readonly triedPast = new Map<string, number>();
  /** Tries in a row at a guess, with no reset time to go by. */
  private readonly guesses = new Map<string, number>();
  private readonly unsubscribe: () => void;

  constructor(private readonly deps: SubsessionWakesDeps) {
    if (deps.presence) deps.presence.onReturn = () => this.catchUp();
    this.mirrorWakes = new CoalescedWake((key, task) => this.deps.enqueue(key, task));
    this.messageWakes = new CoalescedWake((key, task) => this.deps.enqueue(key, task));
    this.retry = new KeyedBackoff(MESSAGE_WAKE_RETRY_BASE_MS, MESSAGE_WAKE_RETRY_CAP_MS, (key) => {
      this.limitWaits.delete(key);
      this.message(key);
    }, undefined, { attempts: MESSAGE_WAKE_SHORT_TRIES, delaysMs: MESSAGE_WAKE_SLOW_DELAYS_MS });
    this.unsubscribe = watchBus.subscribe((event) => {
      if (event.type === "turn.end" && event.ok) this.accountWorked(event);
    });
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
   * all. Not held at the quota pause: these are for the owner. Held while a
   * usage limit is known to fail it (retryMessage).
   *
   * A full context (ContextBlock) and a usage limit hold it each on its own
   * terms, and neither waits for the other: the reset's timer ends the limit
   * wait whether or not the session is blocked, and a wake that then finds it
   * blocked is skipped, to be asked again by `reopened`; a `reopened` during
   * the limit wait is left to the reset's timer.
   */
  message(parentKey: string): void {
    if (this.messageWakes.isQueued(parentKey) || this.limitWaits.has(parentKey)) return;
    if (isSpaceSessionKey(parentKey) && this.deps.presence?.away() && this.subsessions?.onlyProgress(parentKey)) {
      this.deferredProjects.add(parentKey);
      return;
    }
    const prompt = formatTomoEvent("subsession-message", isSpaceSessionKey(parentKey) ? SPACE_CHECK :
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
      let hit: UsageLimitHit | undefined;
      try {
        // Transient trouble is no limit: it keeps the backoff. Either way the
        // note is still unread, so retryMessage arms a try: the owner notice says so.
        const onUsageLimit: UsageLimitHook = (h) => {
          if (!h.transient) hit = h;
          return "task";
        };
        await this.deps.runRelayTurn(prompt, parentKey, ownerT("notices")("suppressed.turn.subsessionMessage"),
          { waiting: this.subsessions.waitingReport(parentKey), onUsageLimit, quiet: this.subsessions.wakeIsQuiet(parentKey) });
      } finally {
        this.retryMessage(parentKey, hit);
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
      const keys = new Set([...this.deps.listActiveEntries().map((entry) => entry.channelKey), ...(this.deps.projectKeys?.() ?? [])]);
      for (const key of keys) {
        if (!isTaskSessionKey(key) && this.subsessions.hasWakeNote(key)) this.message(key);
      }
    } catch (err) {
      log.warn({ err }, "Could not wake sessions for unread sub-session notes");
    }
  }

  /**
   * After a message wake whose note went back unread, wake again with backoff,
   * then at the cap, then slower (MESSAGE_WAKE_SLOW_DELAYS_MS) while it stays
   * unread. One timer per session, and a firing
   * timer only asks for a merged wake; a new failure while a retry is pending
   * waits for it rather than resetting (a wake cannot tell new from repeated,
   * and resets would defeat the backoff). A quiet session resets it. In memory:
   * after a restart wakeUnread starts from the base.
   *
   * A turn a usage limit ended is tried again once the limit resets, not
   * before: every try would fail at once and leave its prompt in the
   * conversation.
   */
  private retryMessage(parentKey: string, hit?: UsageLimitHit): void {
    if (!this.subsessions?.hasWakeNote(parentKey)) {
      this.retry.reset(parentKey);
      return;
    }
    if (this.deps.isStopping() || this.messageWakes.isQueued(parentKey)) return;
    if (hit) {
      const now = Date.now();
      const resetsAt = usageLimitResetOf(hit, now);
      const guesses = this.guesses.get(parentKey) ?? 0;
      const { at, guessed } = usageLimitRetryAt(resetsAt, now, this.triedPast.get(parentKey), guesses);
      if (guessed) this.guesses.set(parentKey, guesses + 1);
      else this.guesses.delete(parentKey);
      if (resetsAt !== undefined && resetsAt <= now) this.triedPast.set(parentKey, resetsAt);
      this.limitWaits.set(parentKey, { since: now, resetsAt, window: hit.window });
      this.retry.scheduleAt(parentKey, at);
      log.warn({ sessionKey: parentKey, retryAt: new Date(at).toISOString(), resetKnown: resetsAt !== undefined },
        "Sub-session message turn hit the usage limit; the note waits for the reset");
      return;
    }
    const next = this.retry.schedule(parentKey);
    if (!next) return;
    const fields = { sessionKey: parentKey, attempt: next.attempt, delayMs: next.delayMs };
    if (next.attempt === 1) log.warn(fields, "Sub-session message turn left the note unread; retrying with backoff");
    else if (next.capped) log.warn(fields, "Sub-session message turns keep failing; retrying at the longest short interval");
    else if (next.slowed) log.warn(fields, "Sub-session message turns keep failing; retrying less often (15 minutes, up to 2 hours, then hourly) while the note stays unread");
    else log.debug(fields, "Sub-session message turn retry scheduled");
  }

  /**
   * A turn worked: the wakes held for the limit may not have to wait for its
   * reset. At once for the session it ran on; for another only if the turn
   * began after the limit was hit, its model is held back by the same window
   * (a Sonnet turn says nothing of Opus's own week), and once per reset time,
   * since that session may be on another account.
   */
  private accountWorked(turn: Extract<WatchEvent, { type: "turn.end" }>): void {
    this.triedEarly.delete(turn.sessionKey);
    this.triedPast.delete(turn.sessionKey);
    this.guesses.delete(turn.sessionKey);
    for (const [key, wait] of [...this.limitWaits]) {
      if (key !== turn.sessionKey) {
        if (turn.ts - turn.durationMs < wait.since || !this.deps.onClaude(turn.sessionKey)) continue;
        if (!isAccountWideLimit(wait.window) && !this.sameModel(key, turn.sessionKey)) continue;
        if (this.triedEarly.has(key) && this.triedEarly.get(key) === wait.resetsAt) continue;
        this.triedEarly.set(key, wait.resetsAt);
      }
      this.limitWaits.delete(key);
      this.retry.reset(key);
      if (this.subsessions?.hasWakeNote(key)) this.message(key);
    }
  }

  private sameModel(a: string, b: string): boolean {
    const model = this.modelOf(a);
    return model !== undefined && model === this.modelOf(b);
  }

  /** The model a session runs on now; undefined when not known (a task's, with no service). */
  private modelOf(key: string): string | undefined {
    return isTaskSessionKey(key) ? this.subsessions?.modelFor(key) : currentSessionModel(this.deps.modelOverrides, key);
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
    if (this.deps.presence) delete this.deps.presence.onReturn;
    this.deferredProjects.clear();
    this.unsubscribe();
    this.limitWaits.clear();
    this.retry.stop();
  }
}
