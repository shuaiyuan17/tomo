import type { Channel } from "../channels/types.js";
import { config } from "../config.js";
import { ownerT, type OwnerText } from "../i18n/index.js";
import { log } from "../logger.js";
import type { OwnerRouter } from "../router.js";
import type { PauseStore } from "../sessions/pause-store.js";
import { isGroupSessionKey } from "../sessions/keys.js";
import { formatTomoEvent } from "../tomo-event.js";
import type { DurableInbox, WakeMark } from "./durable-inbox.js";
import { hasChatToWake, isInterruptedNote, SUMMONED_GROUP_IN_NOTE, type ReplayOutcome } from "./inbound-replay.js";
import { INTERRUPTED_NOTE_MARKER, type PendingNotesQueue } from "./pending-notes-queue.js";

/** What waking sessions about messages a restart cut short needs. All read at call time. */
export interface InterruptedWakesDeps {
  inbox(): DurableInbox | undefined;
  router: Pick<OwnerRouter, "isAllowed" | "ownerSessionKey">;
  pauses: Pick<PauseStore, "state">;
  pendingNotesQueue: Pick<PendingNotesQueue, "peekNotes">;
  getChannel(name: string): Channel | undefined;
  /** The owner's session a group is summoned into now, if any (its own session's turns go there). */
  summonedDmKeyForGroupSession(key: string): string | undefined;
  enqueueForSession(key: string, task: () => Promise<void>): Promise<void>;
  /** The wake turn itself (BackgroundTurns.runInterruptedWake). */
  runWakeTurn(key: string, prompt: string, target: { channel: Channel; chatId: string }): Promise<boolean>;
  notifyOwner(text: OwnerText): Promise<boolean>;
  isStopping(): boolean;
}

/**
 * Starts after an unclean stop that may dispatch one session's wake. Counted
 * before the dispatch, like a replay: a note whose turn takes Tomo down is
 * tried twice, then left to ride the session's next turn. Two, not one, so a
 * crash that had nothing to do with it does not cost the message its answer.
 */
const WAKE_MAX_ATTEMPTS = 2;

/** The wake turn's own prompt; the interrupted note drained ahead of it carries the messages. */
const wakePrompt = (): string => formatTomoEvent("inbox",
  "Tomo has just started again. The interrupted note above lists what a turn was answering when Tomo stopped, "
  + "and what the record shows was sent after each message. Check the conversation: if the sender has not had "
  + "the answer, answer now, without repeating what they already have. If your own conversation shows a reply you "
  + "wrote to a message, take it that it arrived unless the note says it was not delivered (a reply can reach them "
  + "before Tomo's record of it is written). In a group where you only listen, nothing "
  + "is owed unless you were addressed. If it was answered, or nothing is owed, reply NO_REPLY.", { name: "wake" });


/**
 * What the session's pending interrupted notes leave a wake to do. "group": one
 * quotes a summoned group's message on the owner's session, which the
 * owner's own turn must not answer unprompted, so none of them is woken.
 * "tried": a turn took each and did not finish (Tomo stopped under it, or it
 * failed): answering again would be a second reading, so the session's next
 * turn reads them instead.
 */
type Owed = "none" | "group" | "tried" | "fresh";

/**
 * After a start's replay, one turn per session that the inbox's interrupted
 * note is owed to (`DurableInbox.wakes`), so the person hears back without
 * writing again. Queued last on the session: a turn already queued there at
 * start (a replayed message of its own audience, a restart notice, the
 * interrupted-subagents check) reads the note first, and then the wake finds
 * nothing to do and runs no model call. Holds no state: the marks do.
 */
export class InterruptedWakes {
  constructor(private readonly deps: InterruptedWakesDeps) {}

  /**
   * `countAttempts`: the previous run did not stop cleanly (see
   * WAKE_MAX_ATTEMPTS; a clean stop that cut a wake short neither counts nor
   * gives up, as for replays).
   */
  wakeAfterStart(replay: ReplayOutcome, opts: { countAttempts: boolean }): void {
    const inbox = this.deps.inbox();
    if (!inbox) return;
    for (const [key, mark] of inbox.wakes()) {
      const why = this.notNow(key, mark, replay);
      const target = why === undefined ? this.target(key, mark) : undefined;
      if (!target) {
        log.info({ sessionKey: key, why: why ?? "no channel to answer on" }, "Interrupted note left for the session's next turn");
        inbox.clearWake(key);
        continue;
      }
      if (isGroupSessionKey(key) && this.deps.pauses.state(key) === "unknown") {
        // pauses.json could not be read: the mark stays for a start that can read it.
        log.info({ sessionKey: key }, "Interrupted-message wake held: whether the group is paused is unknown (pauses.json could not be read)");
        continue;
      }
      if (target.channel.reachable?.() === false) {
        // Still retrying: an answer sent now would fail and use the note up. The
        // mark stays for a later start; the session's next turn reads the note meanwhile.
        log.info({ sessionKey: key, channel: target.channel.name }, "Interrupted-message wake held: its channel is not reachable yet");
        continue;
      }
      const owed = this.owed(key);
      if (owed === "none" || owed === "group") {
        inbox.clearWake(key);
        continue;
      }
      // Given up: the mark stays, spent, while an interrupted note is left on
      // the session, so a note cut short behind the one given up on (which a
      // wake would read with it) is not woken either.
      if (mark.attempts > WAKE_MAX_ATTEMPTS) continue;
      if (owed === "tried" || (opts.countAttempts && mark.attempts >= WAKE_MAX_ATTEMPTS)) {
        // Told once: only once the mark is spent.
        if (!inbox.countWake(key, WAKE_MAX_ATTEMPTS + 1)) continue;
        log.error({ sessionKey: key, attempts: mark.attempts, owed }, "An interrupted message's wake is given up on; left for the session's next turn");
        // A clean stop that cut the wake short is not Tomo stopping again.
        if (opts.countAttempts && key === this.deps.router.ownerSessionKey() && !replay.toldGivenUp) {
          void this.deps.notifyOwner(ownerT("notices")("inbox.wakeGivenUp"))
            .catch((err) => log.warn({ err }, "Could not tell the owner about an interrupted message left unanswered"));
        }
        continue;
      }
      if (opts.countAttempts && !inbox.countWake(key)) continue;
      this.deps.enqueueForSession(key, () => this.run(key, target))
        .catch((err) => log.error({ err, sessionKey: key }, "Interrupted-message wake failed in queue"));
    }
  }

  /** Why `key` cannot have this wake now, the way it could not have a turn for a message now. */
  private notNow(key: string, mark: WakeMark, replay: ReplayOutcome): string | undefined {
    if (this.deps.isStopping()) return "stopping";
    if (!hasChatToWake(key, this.deps.router.ownerSessionKey())) return "no chat of its own";
    if (replay.replayedOn.has(key)) return "a replayed message's turn reads it";
    const maxAgeMs = config.inboxReplayMaxAgeMinutes * 60_000;
    if (maxAgeMs <= 0 || Date.now() - mark.receivedAt > maxAgeMs) return "too old to answer";
    if (!isGroupSessionKey(key)) return undefined;
    // A passive-listen group's chatter: the cut turn was most likely to stay silent.
    if (!mark.mentioned) return "Tomo was not addressed";
    if (!this.deps.router.isAllowed(mark.inbound.channel, mark.inbound.chatId)) return "group not allowlisted";
    if (this.deps.pauses.state(key) === "paused") return "group paused";
    if (this.deps.summonedDmKeyForGroupSession(key)) return "group summoned into the owner's session";
    return undefined;
  }

  private owed(key: string): Owed {
    const notes = this.deps.pendingNotesQueue.peekNotes(key).filter(isInterruptedNote);
    if (notes.length === 0) return "none";
    if (notes.some((n) => n.includes(SUMMONED_GROUP_IN_NOTE))) return "group";
    return notes.every((n) => n.startsWith(INTERRUPTED_NOTE_MARKER)) ? "tried" : "fresh";
  }

  /** Where a reply to the message would go: its reply target, else, for a private chat, the chat it came from (as `resolveReplyDestination`). */
  private target(key: string, mark: WakeMark): { channel: Channel; chatId: string } | undefined {
    const channel = this.deps.getChannel(mark.replyTarget.channelName);
    if (channel) return { channel, chatId: mark.replyTarget.chatId };
    if (isGroupSessionKey(key) || mark.inbound.isGroup) return undefined;
    const inbound = this.deps.getChannel(mark.inbound.channel);
    return inbound ? { channel: inbound, chatId: mark.inbound.chatId } : undefined;
  }

  /**
   * On the session's queue. The mark is cleared once the wake is over in a
   * live process, however it ended (its notes go back by the turn runner's
   * own rules): never tried again here. A stop that cuts it short keeps the
   * mark; the next start finds its note taken by a turn that did not finish
   * and leaves it for the session's next turn.
   */
  private async run(key: string, target: { channel: Channel; chatId: string }): Promise<void> {
    let keep = false;
    try {
      if (this.deps.isStopping()) {
        keep = true;
        return;
      }
      const owed = this.owed(key);
      if (owed !== "fresh") {
        log.info({ sessionKey: key, owed }, "No interrupted note for a wake to read; none run");
        return;
      }
      log.info({ sessionKey: key, channel: target.channel.name }, "Waking the session to answer a message a restart cut short");
      await this.deps.runWakeTurn(key, wakePrompt(), target);
      keep = this.deps.isStopping();
    } finally {
      if (!keep) this.deps.inbox()?.clearWake(key);
    }
  }
}
