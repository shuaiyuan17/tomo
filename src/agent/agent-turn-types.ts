import type { Channel, IncomingMessage } from "../channels/types.js";
import type { ReplyTarget } from "../sessions/types.js";
import type { InboundItem } from "./inbound-batcher.js";
import type { OwnerNoticeTarget, ShutdownTurnEnd } from "./turn-runner.js";
import type { UsageSource } from "../usage/ledger.js";
import type { OwnerTurnMessage, TurnOrigin, TurnSender } from "./audience.js";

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
  /** Where each message must be answered if the turn it steers into is silent:
   *  the summoned group key for a group message on a dm: session, the session's
   *  own key otherwise. One entry per message in the batch's numbering order: a
   *  coalesced batch can mix the owner's DM with summoned groups, and the note
   *  pairs targets with those ordinals. */
  steerAudience: string[];
  /** True for turns where most inputs are expected to resolve to NO_REPLY. */
  passiveListen?: boolean;
  /** Voice in, voice out (ReplyTurnDelivery.voiceReply). */
  voiceReply?: { group: boolean; spoken: boolean };
  /** Durable-inbox progress for the messages behind this turn. */
  inboxHooks?: InboxTurnHooks;
  /** The turn was refused for the shared prompt (TurnSpec.onSharedPromptUnavailable): its messages wait or are queued again. */
  onSharedPromptUnavailable: () => void;
  /** The transcript seqs of the turn's own input records (TurnSpec.transcriptSeqs). */
  transcriptSeqs?: readonly number[];
  /** The owner's own messages in this turn (their private DM ones), for
   *  task_message to attach. See TurnAudienceRegistry.ownerMessages. */
  ownerMessages?: OwnerTurnMessage[];
  /** Who sent each of the turn's messages, when every one has a sender id (TurnAudienceRegistry.soleSender). */
  senders?: TurnSender[];
  /** Owner DM notice for an error `suppressErrors` keeps out of the chat. */
  ownerNotice?: OwnerNoticeTarget;
  /** This turn's inbound audiences, in order (see agent/audience.ts): "dm",
   *  or a raw group key for a summoned group's messages. Session-scoped MCP
   *  tools resolve against these, not against the session key. */
  audiences?: string[];
  /** The chat each of this turn's messages came in on, in order. Credential
   *  requests are asked there (`TurnAudienceRegistry.turnOrigin`). */
  origins?: TurnOrigin[];
}

export interface CronTurnOptions {
  /** False for silent housekeeping turns such as LCM rollups. */
  showTyping?: boolean;
  /**
   * Asked when the turn is about to run (after it waited its place in the
   * queue): true drops it, and the call resolves false. For a prompt built
   * for a state that may have changed while it waited: a rollup nudge with
   * private memory lines in it, and a group summoned into the session since.
   */
  dropIf?: () => boolean;
  /** This turn restates a reply that was dropped as a thinking block; it
   *  must not request another restate whatever it ends on. */
  restate?: boolean;
  /** Never deliver this turn's model output to the chat. The turn still runs
   *  so housekeeping tools can complete. */
  suppressDelivery?: boolean;
  /** Deliver to this exact channel/chat instead of the session's reply target:
   *  a delegate to a raw channel:chatId target canonicalized to a dm key. */
  deliveryTarget?: ReplyTarget;
  /** When this turn is handed to an active summoned dm session, resolve once
   *  that turn has run, not once it is queued. Callers that record a completion
   *  (CronScheduler.markRun) must set this. Off by default because the delegate
   *  path calls this from inside a session turn the handoff target may be
   *  waiting on (BackgroundTurns.processCronMessage). */
  waitForHandoff?: boolean;
  /** Graceful shutdown ended the turn without a real outcome (see
   *  TurnSpec.onShutdown). Carried through every handoff. */
  onShutdown?: (kind: ShutdownTurnEnd) => void;
  /**
   * A scheduled group job that has to wait for the owner's session
   * (agent/deferred-group-turns.ts): `release` when it starts to wait (nothing
   * has run, so the job is due again on disk), `claim` before each attempt
   * (false: the job is gone, stopped or moved, do not run it).
   */
  whileWaiting?: { release(): void; claim(): boolean };
  /** The turn ended with no reply text and not by the model's choice (see
   *  TurnSpec.onEmpty). Carried through every handoff. */
  onEmpty?: () => void;
  /** The owner stopped the turn before it finished (see TurnSpec.onStopped).
   *  Carried through every handoff. */
  onStopped?: () => void;
  /** The cron job's name, for the owner notice when its failure is kept out
   *  of a group (see agent/owner-error-notice.ts), and for the usage ledger. */
  jobName?: string;
  /** The cron job's id, for the usage ledger. Set only by the scheduler. */
  jobId?: string;
  /** Usage-ledger source for a turn with no `jobId` (default "system"). */
  usageSource?: UsageSource;
  /** The audience this turn carries from the session that asked for it
   *  (`send_message(mode: "delegate")`, or a group's background turn handed to
   *  the summoning dm: session). Registered in the TurnAudienceRegistry for the
   *  turn, so its session-scoped MCP tools resolve against the origin, not the
   *  session it runs on. Undefined for harness turns (cron, LCM nudges), which
   *  the owner owns. */
  audiences?: string[];
  /** Called with the turn's registered id when it begins (only when `audiences`
   *  registers it). A permission answer binds its Allow once to that id. */
  onTurnBegin?: (turnId: number) => void;
  /** This turn runs a memory job (`pass:<day>`, `upkeep:<week>`; memory/origin.ts):
   *  the memory tools' writes while it runs are recorded under it in the
   *  ledger. Set by the rollup runner on a nudge that carries the memory step. */
  memoryOrigin?: string;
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
 * How a user turn reports progress to the durable inbox. `notConsumed`: the
 * messages are being held back (a turn was set up, or /restore deferred
 * them) and are not consumed unless `onPromptHandedOff` follows (the SDK took
 * the prompt, see MessageRequest.onPromptHandedOff). Neither called: the
 * messages were deliberately dropped (allowlist, unmentioned group), which
 * is a consumption.
 */
export interface InboxTurnHooks {
  notConsumed(): void;
  /**
   * Graceful shutdown stopped the turn mid-flight (TurnSpec.onShutdown
   * "interrupted"). `selfRestart`: the shutdown is the `tomo restart` this
   * turn ran itself.
   */
  cutShort(selfRestart?: { reason?: string }): void;
  onPromptHandedOff(): void;
  /**
   * The owner's /rewind stopped the turn, perhaps before its prompt reached
   * the model. A deliberate drop: the messages must not come back after a
   * restart.
   */
  rewound(): void;
  /**
   * The turn could not run yet (a group's turn with no shared-prompt session)
   * and its messages are kept for a later one: their records stay open, and
   * whoever has them now closes them.
   */
  requeued(): void;
}
