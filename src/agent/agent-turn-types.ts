import type { Channel, IncomingMessage } from "../channels/types.js";
import type { ReplyTarget } from "../sessions/types.js";
import type { InboundItem } from "./inbound-batcher.js";
import type { OwnerNoticeTarget, ShutdownTurnEnd } from "./turn-runner.js";
import type { UsageSource } from "../usage/ledger.js";
import type { TurnOrigin, TurnSender } from "./audience.js";
import type { UsageLimitHook } from "./usage-limit-reset.js";

// Request and option shapes passed between the Agent's turn entry points.

export interface UserTurnRequest {
  webRequestId?: string;
  key: string;
  promptText: string;
  sourceChannelName: string;
  /** What the turn's stamp names as the source, when not the channel (`stampSource`). */
  stampSource?: string;
  /** The sender's IANA time zone for this turn's stamp (InboundTurns.senderTimeZone).
   *  Undefined for a batch whose senders disagree. */
  senderTimeZone?: string;
  replyChannel: Channel;
  replyChatId: string;
  replyToMessageId?: string;
  images?: IncomingMessage["images"];
  documents?: IncomingMessage["documents"];
  suppressErrors: boolean;
  errorLogMessage: string;
  /** Steer this turn into the session's in-flight turn (config `steering`)
   *  instead of running through the per-session queue. */
  steer?: boolean;
  /**
   * Where each message is answered if the turn it steers into is silent: the
   * summoned group's key or the session's own, one per message in batch order.
   */
  steerAudience: string[];
  /** True for turns where most inputs are expected to resolve to NO_REPLY. */
  passiveListen?: boolean;
  /** Voice in, voice out (ReplyTurnDelivery.voiceReply). */
  voiceReply?: { group: boolean; spoken: boolean };
  /** The owner sent it from Tomo for iOS (ReplyContext.fromApp). */
  fromApp?: boolean;
  /** Durable-inbox progress for the messages behind this turn. */
  inboxHooks?: InboxTurnHooks;
  /** The turn was refused for the shared prompt (TurnSpec.onSharedPromptUnavailable): its messages wait or are queued again. */
  onSharedPromptUnavailable: () => void;
  /** The transcript seqs of the turn's own input records (TurnSpec.transcriptSeqs). */
  transcriptSeqs?: readonly number[];
  /** Who sent each of the turn's messages, when every one has a sender id (TurnAudienceRegistry.soleSender). */
  senders?: TurnSender[];
  /** One of the turn's messages is the owner's, by its sender id or their web login (TurnAudienceRegistry.noteOwnerMessage). */
  fromOwner?: boolean;
  /** The transcript seqs of those messages. */
  ownerSeqs?: readonly number[];
  /** One of its messages is both: the owner's own words, and written outside any group. */
  ownerOutsideGroups?: boolean;
  /** Owner DM notice for an error `suppressErrors` keeps out of the chat. */
  ownerNotice?: OwnerNoticeTarget;
  /** Told when the turn fails on a usage limit (a group's own session: agent/usage-limit-wakes.ts). */
  onUsageLimit?: UsageLimitHook;
  /** This turn's inbound audiences, in order ("dm" or a summoned group's key); session-scoped tools resolve against these. */
  audiences?: string[];
  /**
   * The group has strict delivery (agent/strict-delivery.ts): the turn's text is
   * not delivered. `addressed`: one of its messages spoke to Tomo.
   */
  strictDelivery?: { addressed: boolean };
  /** The chat each of this turn's messages came in on, in order. Credential
   *  requests are asked there (`TurnAudienceRegistry.turnOrigin`). */
  origins?: TurnOrigin[];
}

export interface CronTurnOptions {
  /** False for silent housekeeping turns such as LCM rollups. */
  showTyping?: boolean;
  /** Asked when the turn is about to run: true drops it (resolves false), for a prompt whose state may have changed. */
  dropIf?: () => boolean;
  /** This turn restates a reply that was dropped as a thinking block; it
   *  must not request another restate whatever it ends on. */
  restate?: boolean;
  /** Never deliver this turn's model output to the chat. The turn still runs
   *  so housekeeping tools can complete. */
  suppressDelivery?: boolean;
  /**
   * With `suppressDelivery`: told the text the turn ended on (not silence, not
   * an error) when `watch`, started as the turn starts, says it was left
   * unsaid (strict-delivery.ts). Lives only in this process: a turn stored for
   * later loses it.
   */
  unsentText?: { watch(): { stop(): { leftUnsaid: boolean } }; report(text: string): void };
  /** Deliver to this exact channel/chat instead of the session's reply target:
   *  a delegate to a raw channel:chatId target canonicalized to a dm key. */
  deliveryTarget?: ReplyTarget;
  /**
   * Handed to a summoned dm session, resolve once the turn ran, not queued;
   * set by callers that record completion (CronStore.markRun). Off by default:
   * the delegate path calls from inside a turn the target may be waiting on.
   */
  waitForHandoff?: boolean;
  /** Graceful shutdown ended the turn without a real outcome (see
   *  TurnSpec.onShutdown). Carried through every handoff. */
  onShutdown?: (kind: ShutdownTurnEnd) => void;
  /**
   * A scheduled job waiting for a busy session or a full context: `release`
   * when it starts waiting (due again on disk), `claim` before each attempt
   * (false: do not run). `skipIfStale` after a hold for a full context, which
   * can last hours: a run then past its window is skipped as the scheduler's
   * scan skips it, not run late, and `onLate` is told.
   */
  whileWaiting?: { release(): void; claim(opts?: { skipIfStale?: boolean; onLate?: () => void }): boolean };
  /** The turn ended with no reply text and not by the model's choice (see
   *  TurnSpec.onEmpty). Carried through every handoff. */
  onEmpty?: () => void;
  /** The owner stopped the turn before it finished (see TurnSpec.onStopped).
   *  Carried through every handoff. */
  onStopped?: (notRun?: boolean) => void;
  /** The cron job's name, for the owner notice when its failure is kept out
   *  of a group (see agent/owner-error-notice.ts), and for the usage ledger. */
  jobName?: string;
  /** The cron job's id, for the usage ledger. Set only by the scheduler. */
  jobId?: string;
  /** Usage-ledger source for a turn with no `jobId` (default "system"). */
  usageSource?: UsageSource;
  /**
   * The audience carried from the asking session (delegate, a group's handed-off
   * background turn), registered for the turn so its tools resolve against the
   * origin. Undefined for harness turns, which the owner owns.
   */
  audiences?: string[];
  /** Called with the turn's registered id when it begins (only when `audiences`
   *  registers it). A permission answer binds its Allow once to that id. */
  onTurnBegin?: (turnId: number) => void;
  /** What the memory tools' writes in this turn are ledgered under: the memory job it runs (`pass:<day>`, `upkeep:<week>`), or `UNSENT_ORIGIN` for a scheduled job. Unset: a message's turn. */
  memoryOrigin?: string;
  /**
   * On a session whose context is full and could not be compacted
   * (agent/context-block.ts). Default: the turn waits there, with no model
   * call, and runs when the session takes turns again. `skip`: resolves false
   * at once, for a producer that asks again by itself. `run`: runs anyway, for
   * a turn the owner asked for.
   */
  whenContextFull?: "skip" | "run";
}

export interface QueuedInboundWork {
  sessionKey: string;
  items: InboundItem[];
  steer: boolean;
}

/** What a /rewind did (ChatCommandDeps.rewindSession). */
export type RewindOutcome = {
  count: number;
  preview: string;
  stoppedTurn: boolean;
  droppedMessages: number;
  /** A stuck first turn was stopped; there was no earlier history to fork. */
  nothingToRewind?: boolean;
};

/**
 * How a user turn reports progress to the durable inbox. `notConsumed`: held
 * back, consumed only if `onPromptHandedOff` follows. Neither called: the
 * messages were deliberately dropped, which counts as consumed.
 */
export interface InboxTurnHooks {
  notConsumed(): void;
  /** Graceful shutdown cut the turn short; `selfRestart`: the turn's own `tomo restart`. */
  cutShort(selfRestart?: { reason?: string }): void;
  onPromptHandedOff(): void;
  /** /rewind stopped the turn: a deliberate drop, never replayed after a restart. */
  rewound(): void;
  /** The owner stopped the turn, also before the model had its prompt: a deliberate drop, never replayed after a restart. */
  stopped(): void;
  /** The turn could not run yet (no shared-prompt session): its records stay open for whoever holds them now. */
  requeued(): void;
}
