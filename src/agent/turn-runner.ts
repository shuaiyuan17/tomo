import { randomUUID } from "node:crypto";
import type { ReplyContext, SendOptions, TurnRequest } from "./turn-request.js";
import type { HandoffTicket } from "./session-links.js";
import type { PromptContextTicket } from "./live-session-manager-deps.js";
import type { SentPrompt } from "./context-view.js";
import type { Channel, IncomingMessage, StopTyping } from "../channels/types.js";
import { log } from "../logger.js";
import { shortErrorMessage } from "../error-text.js";
import { watchBus } from "../watch/bus.js";
import type { TurnSource } from "../watch/protocol.js";
import type { UsageAttribution } from "../usage/ledger.js";
import { usageAttributionFor } from "./turn-usage.js";
import { isTaskSessionKey } from "../sessions/keys.js";
import type { MessageOrigin } from "../runtime/session.js";
import { EMPTY_REPLY, STEER_MERGED, SdkResultError, SharedPromptUnavailableError, SteerDeclinedError, TurnInterruptedError, typedApiErrorOf } from "./sdk-result.js";
import type { SuppressedErrorFacts } from "./owner-error-notice.js";
import { defuseAttachmentTags, endsWithTrailingNoReply, extractAttachments, hasAttachmentTag, judgeResponse, type JoinedResponse, quoteBareTags, UNSEEN } from "./text-utils.js";
import { replyPushText, type BlockSink } from "./block-sink.js";
import { prepareReplyBlock } from "./block-render.js";
import { type BlockSender, DeliveryPipeline, attachableIn, attachmentBar, PartialDeliveryError, isAgentErrorResponse, deliveredEntry, failedDeliveryEntry } from "./delivery-pipeline.js";
import { DEFAULT_BLOCK_RETRY_DELAY_MS, blockRetryDelay, retryableBlockFailure } from "./block-resend.js";
import { recordBlocks, saidBlocks } from "../sessions/said-blocks.js";
import type { SaidBlock } from "../sessions/types.js";
import { type BlockTranscriptSlot, createOrderedBlockTranscript, DELIVERY_FAILED_MARKER, NOT_DELIVERED_MARKER, SHUTDOWN_NOT_PROCESSED } from "./block-transcript.js";
import { formatInboundStamp } from "./inbound-markers.js";
import { suppressedAttachmentsNote, undeliveredBlockNote, unansweredNote, withheldAttachmentsNote } from "./turn-notes.js";
import { Doorbell } from "./doorbell.js";
import { quotesOwnerMessage } from "./inbound-replay.js";
import type { OwnerText } from "../i18n/index.js";
import { formatVisibleError, isSafeguardError, type VisibleErrorKind } from "./api-errors.js";
import type { UsageLimitHook } from "./usage-limit-reset.js";
import { tellUsageLimit } from "./usage-limit-wakes.js";
import { sleep } from "../sleep.js";
import { turnRan, type TurnEndKind, type TurnOutcome } from "./turn-outcome.js";
import { DELIVERY_TIMEOUT_MS, withDeliveryTimeout } from "./turn-timeouts.js";
import { speaksWhole, VOICE_BLOCK_SYNTH_TIMEOUT_MS, type VoiceReplyOptions } from "../voice/reply.js";

/** A sub-session mirror note in flight (Agent: SubsessionService.mirrorNote). */
export interface MirrorTicket {
  readonly key: string;
  /** What goes ahead of the notes: the note and a blank line. */
  readonly prefix: string;
  /** Task id → newest conversation seq the note shows. */
  readonly upTo: Readonly<Record<string, number>>;
}

/** Request shape for the host's runWithRetry (LiveSession send/steer + retry). */
export interface RunWithRetryRequest {
  /** The memory-change note at the head of `prompt`, if any: dropped from the
   *  prompt if the turn lands on another session than it was written for. */
  contextNote?: PromptContextTicket;
  /** The manager put a hand-off ahead of the prompt (SessionLinks.handoffPrompt):
   *  the caller settles it with `told` when the turn ends. Absent: none is put. */
  onHandoff?: (ticket: HandoffTicket) => void;
  /** The transcript seqs of this turn's own input records: a hand-off does not tell them again. Sent only with `onHandoff`. */
  transcriptSeqs?: readonly number[];
  replyContext?: ReplyContext;
  onJoined?: TurnRequest["onJoined"];
  /** See SteerJoin.onHandedOff. */
  onHandedOff?: () => void;
  /** Called as the CLI folds this steer into another request's turn (TurnRequest.onFolded). Observers only. */
  onFolded?: () => void;
  /** See MessageRequest.onPromptHandedOff. May fire once per attempt. */
  onPromptHandedOff?: (sent?: SentPrompt) => void;
  /** See TurnInputOptions.onModelHolds. May start and end once per attempt. */
  onModelHolds?: SendOptions["onModelHolds"];
  /** The owner's /rewind stopped this turn (not another interrupt). */
  onRewound?: () => void;
  key: string;
  prompt: string;
  images?: Array<{ data: string; mediaType: string }>;
  documents?: Array<{ data: string; mediaType: string; filename?: string }>;
  steer?: boolean;
  /** Audience for the silent-turn note on a steered message (see
   *  ReplyTurnDelivery.steerAudience). */
  steerAudience?: string[];
  /** Provenance stamped on the SDK user message (see `originForSource`). */
  origin?: MessageOrigin;
  /** This turn's own reply text never reaches the chat (`suppressDelivery`; see TurnRequest.silentDelivery). */
  silentDelivery?: boolean;
  /** One completed delivery unit, while the turn is still running (see
   *  TurnRequest.onBlock). */
  onBlock?: (block: string, outgoing?: string, at?: number) => Promise<void>;
  /** The block last handed to `onBlock` was given up on (LiveSession's
   *  TurnRequest.onBlockAbandoned). Closes that block's transcript slot in
   *  order, so a late-settling send cannot reorder the transcript. */
  onBlockAbandoned?: () => void;
  /** A block handed to `onBlock` was superseded by the SDK: take it back where
   *  the channel can (LiveSession's TurnRequest.onBlockRetract). */
  onBlockRetract?: (block: string, outgoing: string, seq: number) => Promise<void>;
  /** True once `onBlock` attempted a send, or a web steer reached the SDK: never re-run on a session error. */
  hasShipped?: () => boolean;
  /**
   * Shutdown is about to turn this turn's "Session is closed" into a bare
   * `NO_REPLY`, skipping the rejection path that appends its per-block slots.
   * Appends filled slots in order and closes open ones with the failure
   * marker; true if anything was recorded.
   */
  flushOnShutdown?: () => boolean;
  /** Shutdown closed the session mid-turn and its NO_REPLY is not a real silence. */
  onShutdownInterrupted?: () => void;
}

/** How graceful shutdown ended a turn: see `TurnSpec.onShutdown`. */
export type ShutdownTurnEnd = "refused" | "interrupted";


/** A turn whose own text never reaches the chat; its errors still follow its error policy. */
interface SuppressedOutput {
  /**
   * The turn still runs (housekeeping tools complete) but its model output
   * never reaches the chat. On a reply: a strict-delivery group
   * (`groupStrictDelivery`), which speaks through `send_message` alone.
   */
  suppressDelivery?: boolean;
  /** log.info message when suppressed output is dropped. */
  suppressedLog?: string;
  /** The text a suppressed turn ended with (not for silence or an error): a task sends it when its tools did not answer. */
  onSuppressedResponse?(response: string): void;
}

/**
 * Delivery back to the chat the turn came from (user turns). Carries the
 * turn's inbound attachments and its reply-threading target.
 */
interface ReplyTurnDelivery extends SuppressedOutput {
  kind: "reply";
  channel: Channel;
  chatId: string;
  replyToMessageId?: string;
  images?: IncomingMessage["images"];
  documents?: IncomingMessage["documents"];
  /** Steer into the session's in-flight turn instead of queueing one. */
  steer?: boolean;
  /** Where each steered message is answered if the turn is silent (SteerOptions.audience), in batch order. */
  steerAudience?: string[];
  /**
   * Voice in, voice out (src/voice/reply.ts). `spoken`: the message answered
   * was a voice note, so the reply is spoken: block by block in place of text
   * in a private chat, else after the text at turn end; a steered message takes
   * that over (ReplyContext.voice). `group`: the reply lands in a group (false
   * for a summoned group's turn), which picks the gate and the shorter cap.
   */
  voiceReply?: { group: boolean; spoken: boolean };
  /** See ReplyContext.fromApp. */
  fromApp?: boolean;
}

/** Delivery to a target resolved before the turn (cron turns). */
interface SendTurnDelivery extends SuppressedOutput {
  kind: "send";
  channel: Channel;
  chatId: string;
}

/** Delivery whose target is resolved only after a non-silent, non-error
 *  response (continuity turns). */
interface DeferredSendTurnDelivery extends SuppressedOutput {
  kind: "deferred-send";
  resolveTarget(): { channel: Channel; chatId: string } | undefined;
}

export type TurnDelivery = ReplyTurnDelivery | SendTurnDelivery | DeferredSendTurnDelivery;

/** The longest cut-off reply plus error sent as one message: under every channel's text limit, so never split. */
const CUT_OFF_JOIN_MAX_CHARS = 3000;
/** Error text already sent under a cut-off reply, per turn: joined requests share the error object. */
const cutOffErrorShown = new WeakMap<SdkResultError, Map<string, string>>();

/** How one block's send went, for the post-turn `always` append (makeBlockSink). */
interface BlockOutcome {
  failed: boolean;
  withheld: boolean;
  /** A later message superseded it: out of the response and the held entries. */
  superseded: boolean;
}

/**
 * Must this turn stay silent whatever the model writes? Per-block delivery
 * cannot honour a trailing NO_REPLY after earlier blocks shipped.
 */
function isSuppressed(delivery: TurnDelivery): boolean {
  return delivery.suppressDelivery === true;
}

interface TurnErrorPolicy {
  /** Which wording pending error notes and user-visible error messages get
   *  (`formatVisibleError`: a reply's, a cron job's, a continuity turn's, or
   *  `bare` with no prefix). */
  visibleError: VisibleErrorKind;
  /** Agent-error response handling. "deliver" sends the visible error to the
   *  chat; "note-only" only queues the pending error note. */
  response: "deliver" | "note-only";
  /** log.warn message when a response error is kept out of the chat. */
  responseSuppressedLog?: string;
  /** Thrown-error handling. "deliver": queue a pending error note and send
   *  the visible error. "note-only": queue the note, nothing user-visible.
   *  "ignore": logged only. */
  thrown: "deliver" | "note-only" | "ignore";
  /** log.warn message when a thrown error is kept out of the chat. */
  thrownSuppressedLog?: string;
  /** log.error message for thrown errors. */
  thrownLogMessage: string;
  /**
   * Who to tell when this policy keeps an error out of the chat, on any
   * session; visibly delivered errors and interruptions are not reported
   * (owner-error-notice.ts).
   */
  ownerNotice?: OwnerNoticeTarget;
  /**
   * Told the short error text of a failure this policy kept out of the chat
   * (the same detail an owner notice would carry). Must not throw.
   */
  onSuppressedError?: (detail: string, facts?: SuppressedErrorFacts) => void;
  /**
   * Told when the turn failed on a usage limit or transient trouble, whatever the policy then does
   * with the error (agent/usage-limit-wakes.ts). True: a wake is armed for it. Must not throw.
   */
  onUsageLimit?: UsageLimitHook;
}

/** The parts of an owner notice the spec builder knows (see SuppressedErrorReport). */
export interface OwnerNoticeTarget {
  noticeKey: string;
  /** Where it failed, and what kind of turn it was: both read by the owner. */
  label: OwnerText;
  /** A space's label in the owner's chat, should its feed not take the notice. */
  labelElsewhere?: OwnerText;
  turnKind: OwnerText;
  rewindable?: boolean;
  /** The session whose own conversation receives the notice: a dm: session
   *  (its chat) or a space (its feed); absent → the owner's default
   *  notification target. */
  deliverTo?: string;
}

export interface TurnSpec {
  replyContext?: ReplyContext;
  /** The transcript seqs of this turn's own input records (RunWithRetryRequest.transcriptSeqs). */
  transcriptSeqs?: readonly number[];
  joined?: boolean;
  /** Owner web input reached the SDK's input queue (steer). From then on it
   *  may have run, echo or not: never retried, and a failure is reported as
   *  "outcome unknown", not as a definite failure. */
  handedOff?: boolean;
  /** Graceful shutdown converted this turn into NO_REPLY mid-flight. */
  shutdownInterrupted?: boolean;
  /** The prompt reached the SDK's input queue (see MessageRequest.onPromptHandedOff). */
  onPromptHandedOff?: () => void;
  /** The model run that holds the prompt, start and end (agent/model-holds.ts). */
  onModelHolds?: SendOptions["onModelHolds"];
  /** The owner's /rewind stopped this turn (not another interrupt). */
  onRewound?: () => void;
  /** Set once the SDK has taken this turn's prompt (notes included). */
  promptTaken?: boolean;
  /** How the transcript names the prompt the SDK last took for this turn (the retry's, when there was one). */
  sentPrompt?: SentPrompt;
  /** Set when runWithRetry returned normally (the turn reached its result). */
  completed?: boolean;
  requestId?: string;
  key: string;
  /** Ingress path label for observability (watch feed turn events). */
  source: TurnSource;
  /**
   * Usage-ledger attribution. Fields left out are derived: `source` from the
   * ingress path (see turn-usage.ts), `trigger` from `prompt`.
   */
  usage?: Partial<UsageAttribution>;
  /** Prompt body; pending notes are always drained in front of it. */
  prompt: string;
  /** Channel label for the timestamp stamp. When undefined the prompt is sent
   *  unstamped (continuity turns). */
  stampChannelName?: string;
  /** The sender's IANA time zone, when they resolve to a person record that
   *  has one. Adds their local clock to the stamp; ignored when the prompt is
   *  unstamped, and dropped by the formatter when it matches the host's. */
  stampSenderTimeZone?: string;
  /** Typing indicator for the turn; absent → no indicator. */
  typing?: { channel: Channel; chatId: string; passiveListen?: boolean };
  delivery: TurnDelivery;
  /** How a response counts as silent (see the exported matchers). */
  silentMatcher: (response: string) => boolean;
  /** log.info message when a silent response skips delivery (send turns). */
  silentLog?: string;
  /** Transcript policy: "always" appends any response, even silent or error
   *  text (user turns); "on-delivery" appends only responses actually sent to
   *  the chat (cron and continuity turns). Every delivered message must be
   *  recorded: an unrecorded delivery is invisible to recall_conversation. */
  transcript: "always" | "on-delivery";
  errors: TurnErrorPolicy;
  /** A restatement of a reply dropped as a thinking block: it never requests another. */
  restate?: boolean;
  /**
   * Graceful shutdown ended this turn, so its result is no outcome: `refused`
   * (the prompt never reached the model) or `interrupted` (resolved as a bare
   * NO_REPLY). Cron records neither as a finished run. `selfRestart`: the
   * turn's own Bash ran the `tomo restart` behind it.
   */
  onShutdown?: (kind: ShutdownTurnEnd, selfRestart?: { reason?: string }) => void;
  /** No reply text anywhere, not by choice (EMPTY_REPLY): cron records "empty". */
  onEmpty?: () => void;
  /**
   * The owner stopped this turn: settled like a finished one, but cron records
   * an interruption. `notRun`: it ended before anything ran (ReplyContext.notRun).
   */
  onStopped?: (notRun?: boolean) => void;
  /**
   * Refused before reaching the model (SharedPromptUnavailableError): takes the
   * place of the thrown-error policy, and the caller keeps the turn
   * (deferred-group-turns.ts). The turn returns false.
   */
  onSharedPromptUnavailable?: () => void;
  /** Send `prompt` as given (no notes, no stamp): an SDK slash command works only when it leads. */
  bare?: boolean;
}

/** What the turn pipeline needs from the agent's collaborators; target resolution and steering stay in the spec builders. */
export interface TurnRunnerDeps {
  drainPendingNotes(sessionKey: string): string;
  /** Put drained notes back: the turn they were drained for never ran. */
  restorePendingNotes?(sessionKey: string, drained: string): void;
  /** The turn the notes were drained for has ended: drop them from the durable
   *  store (a crash until now re-delivers them). `sent`: their prompt. */
  settlePendingNotes?(sessionKey: string, drained: string, sent?: SentPrompt): void;
  /** Their prompt reached the model but the turn did not finish normally: put them back, marked as possibly partly answered. */
  restoreInterruptedPendingNotes?(sessionKey: string, drained: string, sent?: SentPrompt): void;
  /** A memory-change note for the key's live session (never durable: see
   *  PromptContextNotes.take), put ahead of the notes. */
  takePromptContextNote?(sessionKey: string): PromptContextTicket | undefined;
  /** The turn that carried the note ended: `told` when it ran to its normal
   *  result, else the session goes back to its earlier snapshot. */
  settlePromptContextNote?(ticket: PromptContextTicket, told: boolean): void;
  /** The turn that carried a hand-off from another runtime ended (see
   *  RunWithRetryRequest.onHandoff): `told` as for the memory note. Absent:
   *  no turn is handed one. */
  settleHandoff?(ticket: HandoffTicket, told: boolean): void;
  /** The owning session's view of its sub-sessions' conversations with the
   *  owner (never durable: read from the task table each time), put after the
   *  memory note and ahead of the notes. */
  takeMirrorNote?(sessionKey: string): MirrorTicket | undefined;
  /**
   * An unsent turn (cron, heartbeat, a task's) starts; the result ends it.
   * Meanwhile no turn on the session has a sole sender (TurnAudienceRegistry.beginUnsent).
   */
  beginUnsentTurn?(sessionKey: string): () => void;
  /** The turn starting on this session was handed the owner's own words in a note (TurnScope.messageWordsHandedTo). */
  messageWordsHandedTo?(sessionKey: string): void;
  /** `told` exactly as for the memory note: the turn ran to its normal result. */
  settleMirrorNote?(ticket: MirrorTicket, told: boolean): void;
  runWithRetry(req: RunWithRetryRequest): Promise<string>;
  /** Append an assistant response to the session transcript. */
  appendAssistantTranscript(sessionKey: string, content: string, channelName: string, correlation?: { requestId?: string; turnId?: string; mediaRef?: string; said?: SaidBlock[] }): void;
  /** File an attachment this session delivered on a non-web channel for the web view, under `ref` (Channel.mirrorMedia). */
  mirrorMedia?(sessionKey: string, ref: string, path: string, opts?: { harnessMade?: boolean }): void;
  queuePendingErrorNote(sessionKey: string, visibleError: string): void;
  /** Typing indicator with per-channel start delay (DeliveryRouting.startTurnTyping). */
  startTurnTyping(channel: Channel, chatId: string, passiveListen?: boolean): StopTyping;
  /** Is `memory/private/` closed to the turn in flight (SessionAccess.isPrivateMemoryBarred)? Read at send
   *  time: it changes turn to turn while a group is summoned. Drops private `MEDIA:` attachments. */
  isPrivateMemoryBarred(sessionKey: string): boolean;
  /** On a barred turn, must this attachment be dropped? (SessionAccess.isAttachmentBarred.) */
  isAttachmentBarred(sessionKey: string, path: string): boolean;
  /** Speak a reply into the chat as a voice message (src/voice/reply.ts). Never throws. */
  voiceReply?(target: { channel: Channel; chatId: string; isGroup: boolean }, response: string, options?: VoiceReplyOptions): Promise<string | null>;
  /** Does a voice reply into `target` go in place of the text (`VoiceReplier.aloneIn`)? Unset: never. */
  voiceReplyAlone?(target: { channel: Channel; chatId: string; isGroup: boolean }): boolean;
  delivery: DeliveryPipeline;
  /**
   * Pause before the one re-send of a block whose send put nothing on the
   * wire (see `retryableBlockFailure`). Undefined ⇒ the default; tests pass 0.
   */
  blockRetryDelayMs?: number;
  /**
   * Queue a durable note for the next turn about blocks that did not (fully)
   * arrive. `ownerOnly`: it quotes the session's own chat, so on the owner's
   * session it waits for the owner's turn.
   */
  queueDeliveryFailureNote?(sessionKey: string, note: string, ownerOnly?: boolean): void;
  /** A reply is about to be sent on the session (DurableInbox.markReplyGoingOut): before each send, the transcript entry coming only after. Must not throw. */
  noteReplyGoingOut?(sessionKey: string): void;
  /**
   * A reply block the channel refused twice, nothing sent either time: once per
   * turn, for the owner to hear of it elsewhere (OwnerNotices.tellReplyUndelivered).
   * Fire-and-forget; must not throw.
   */
  tellReplyUndelivered?(sessionKey: string, channelName: string): void;
  /** Read-and-clear: did the session drop a thinking block no text followed (the turn's last words never left)? */
  undeliveredReplyAtTurnEnd?(sessionKey: string): boolean;
  /** Ask for a follow-up turn restating the dropped reply as text, to `target`. Fire-and-forget. */
  requestRestate?(sessionKey: string, target: { channel: Channel; chatId: string } | undefined): void;
  /**
   * An error this turn's policy kept out of the chat, for an owner DM notice
   * (spec.errors.ownerNotice). Fire-and-forget; must not throw.
   */
  reportSuppressedError?(sessionKey: string, target: OwnerNoticeTarget, detail: string, facts?: SuppressedErrorFacts): void;
  /** The reply to a message from Tomo for iOS is in the conversation (`text` without its attachment tags): tell the phone. */
  pushReply?(sessionKey: string, text: string): void;
  /** Every turn's outcome, after it ends (as returned by runTurn). */
  recordTurnOutcome?(sessionKey: string, outcome: TurnOutcome, source: TurnSource): void;
}

/**
 * SDK provenance for a turn's ingress. A person's message is `human` (the SDK
 * fails closed without an origin); harness turns fit none of the SDK's other
 * kinds, so they go `unclassified`, and the prompt says whose words an
 * envelope holds. Why not `isSynthetic` or a scheduled run's origin:
 * docs/turn-dispatch-invariants.md, "Observed for the origin of harness turns".
 */
export function originForSource(source: TurnSource): MessageOrigin {
  return source === "user" ? { kind: "human" } : { kind: "unclassified" };
}

/**
 * Prefix the inbound stamp (`formatInboundStamp`, which the fabricated-marker
 * guard tests against, inbound-markers.ts) onto a prompt.
 */
export function injectTimestamp(text: string, channelName?: string, senderTimeZone?: string): string {
  return `${formatInboundStamp(channelName, new Date(), senderTimeZone)} ${text}`;
}

/** The reply context a turn starts with: its id, where it answers, and what it was asked in. */
function newReplyContext(spec: TurnSpec): ReplyContext {
  const delivery = spec.delivery;
  const reply = delivery.kind === "reply" ? delivery : undefined;
  const channel = delivery.kind === "deferred-send" ? "" : delivery.channel.name;
  return { turnId: spec.requestId ?? randomUUID(), channel, requestId: spec.requestId,
    interactive: spec.source === "user" && delivery.kind === "reply", usage: usageAttributionFor(spec),
    ...(reply?.voiceReply ? { voice: reply.voiceReply.spoken } : {}), ...(reply?.fromApp ? { fromApp: true } : {}) };
}

/** A steered web request's hooks: it joined a running turn, or its input reached the SDK. */
function steerJoinHooks(spec: TurnSpec): Pick<RunWithRetryRequest, "onJoined" | "onHandedOff"> {
  return {
    onJoined: (parent: ReplyContext | undefined, echoed: boolean) => {
      spec.joined = true;
      watchBus.publish({ type: "turn.join", sessionKey: spec.key, requestId: spec.requestId!, turnId: parent?.turnId ?? spec.replyContext!.turnId,
        ...(echoed ? { echoed: true } : {}) });
      return parent?.channel !== "web";
    },
    onHandedOff: () => {
      spec.handedOff = true;
      watchBus.publish({ type: "turn.handoff", sessionKey: spec.key, requestId: spec.requestId! });
    },
  };
}

/**
 * The turn pipeline for every owned-turn ingress: drain notes, stamp, run via
 * runWithRetry, classify, record, deliver, handle errors. Differences live in
 * the TurnSpec.
 */
export class TurnRunner {
  /** The turns in flight on each session key (more than one while a message steers into a running turn). */
  private readonly running = new Map<string, Set<TurnSpec>>();

  constructor(private readonly deps: TurnRunnerDeps) {}

  /** Is a turn a person's message started (`source: "user"`) in flight on `key` right now? `answeredOn`: one whose reply goes to that channel. */
  hasUserTurnInFlight(key: string, answeredOn?: string): boolean {
    return [...this.running.get(key) ?? []].some(({ source, delivery }) => source === "user"
      && (answeredOn === undefined || (delivery.kind === "reply" && delivery.channel.name === answeredOn)));
  }

  /** Run one turn end to end and say how it ended (`turnRan`: cleanly). Errors are handled here; only a declined steer rejects. */
  async runTurn(spec: TurnSpec): Promise<TurnOutcome> {
    const stopTyping: StopTyping = spec.typing
      ? this.deps.startTurnTyping(spec.typing.channel, spec.typing.chatId, spec.typing.passiveListen ?? false)
      : async () => {};

    const startedAt = Date.now();
    const inFlight = this.running.get(spec.key) ?? new Set<TurnSpec>();
    inFlight.add(spec);
    this.running.set(spec.key, inFlight);
    const endUnsent = spec.source === "user" ? undefined : this.deps.beginUnsentTurn?.(spec.key);
    watchBus.publish({ type: "turn.start", sessionKey: spec.key, source: spec.source, ...(spec.requestId ? { requestId: spec.requestId } : {}) });
    // `failed` is what `finally` records when something below throws past its own handling.
    let end: TurnEndKind = "failed";
    // Noted by runDelivery as it learns them, so a throw after one keeps it.
    const facts = { empty: false, stopped: false };
    const outcome = (): TurnOutcome => ({ end, ...facts, cutShort: spec.shutdownInterrupted === true });
    let declined = false;
    let notes = "";
    let contextNote: PromptContextTicket | undefined;
    let mirrorNote: MirrorTicket | undefined;
    // Filled by the manager when it puts a hand-off ahead of the prompt.
    const handoff: { ticket?: HandoffTicket } = {};
    try {
      notes = spec.bare ? "" : this.deps.drainPendingNotes(spec.key);
      contextNote = spec.bare ? undefined : this.deps.takePromptContextNote?.(spec.key);
      mirrorNote = spec.bare ? undefined : this.deps.takeMirrorNote?.(spec.key);
      // The owner's own words ride in: a message a restart cut short, or what they said to a sub-session.
      if (quotesOwnerMessage(notes) || mirrorNote) this.deps.messageWordsHandedTo?.(spec.key);
      // The memory note stays first: a replaced session strips it by prefix.
      const prompt = spec.bare ? spec.prompt : (contextNote?.prefix ?? "") + (mirrorNote?.prefix ?? "") + notes
        + (spec.stampChannelName !== undefined
          ? injectTimestamp(spec.prompt, spec.stampChannelName, spec.stampSenderTimeZone)
          : spec.prompt);

      end = await this.runDelivery(spec, prompt, stopTyping, facts, contextNote, spec.bare ? undefined : handoff);
      return outcome();
    } catch (err) {
      // A steer declined before injection never became a turn: the caller
      // hands it back to the session queue. Nothing to deliver or record.
      if (err instanceof SteerDeclinedError) {
        declined = true;
        // Nothing reached the model: the notes drained for it go back.
        if (notes) this.deps.restorePendingNotes?.(spec.key, notes);
        if (contextNote) this.deps.settlePromptContextNote?.(contextNote, false);
        if (mirrorNote) this.deps.settleMirrorNote?.(mirrorNote, false);
        if (handoff.ticket) this.deps.settleHandoff?.(handoff.ticket, false);
        await stopTyping({ clear: true });
        if (spec.requestId) watchBus.publish({ type: "turn.requeue", sessionKey: spec.key, requestId: spec.requestId });
        throw err;
      }
      if (err instanceof SharedPromptUnavailableError && spec.onSharedPromptUnavailable) {
        log.warn({ sessionKey: spec.key, source: spec.source, blocker: err.blocker }, "Turn refused: no session with the shared prompt in time");
        await stopTyping({ clear: true });
        spec.onSharedPromptUnavailable();
        end = "refused-shared-prompt";
        return outcome();
      }
      end = await this.handleThrownError(spec, err, stopTyping);
      return outcome();
    } finally {
      endUnsent?.();
      inFlight.delete(spec);
      if (inFlight.size === 0 && this.running.get(spec.key) === inFlight) this.running.delete(spec.key);
      if (!declined) {
        // Notes are consumed only by a turn that took them and reached its
        // normal result; otherwise back, marked possibly answered if taken
        // (they may be the only copy of a message). A stopped turn settles them:
        // Stop says it needs no further answer. Not one Stop took back before
        // it ran (`notRun`), the SDK's pull notwithstanding: nothing read them.
        if (notes) {
          if (!spec.promptTaken || spec.replyContext?.notRun) this.deps.restorePendingNotes?.(spec.key, notes);
          else if (spec.completed && !spec.shutdownInterrupted) this.deps.settlePendingNotes?.(spec.key, notes, spec.sentPrompt);
          else this.deps.restoreInterruptedPendingNotes?.(spec.key, notes, spec.sentPrompt);
        }
        // Unlike the notes above, a stopped turn does not count as told: Stop
        // says this turn needs no further answer, not that the model took in
        // the memory change it carried. Rolled back, it is told again.
        const told = spec.promptTaken === true && spec.completed === true && !spec.shutdownInterrupted
          && !spec.replyContext?.stopped;
        if (contextNote) this.deps.settlePromptContextNote?.(contextNote, told);
        if (mirrorNote) this.deps.settleMirrorNote?.(mirrorNote, told);
        if (handoff.ticket) this.deps.settleHandoff?.(handoff.ticket, told);
        const ok = turnRan(outcome());
        this.deps.recordTurnOutcome?.(spec.key, outcome(), spec.source);
        watchBus.publish({
          type: "turn.end",
          ...(spec.requestId ? { requestId: spec.requestId } : {}),
          sessionKey: spec.key,
          source: spec.source,
          ok,
          // Handed to the SDK, then the turn failed or was cut short: it may
          // or may not have run. Never retried; the browser says so.
          ...(spec.handedOff && (!ok || spec.shutdownInterrupted) ? { uncertain: true } : {}),
          durationMs: Date.now() - startedAt,
        });
      }
    }
  }

  private appendTranscript(spec: TurnSpec, content: string, channel: string, blocks: ReadonlyArray<{ text: string; at: number }> = []): void {
    if (spec.joined) return; // The original turn writes the shared reply once.
    const said = saidBlocks(content, blocks), when = said ? { said } : {};
    if (spec.requestId || spec.replyContext?.webJoined) this.deps.appendAssistantTranscript(spec.key, content, channel,
      { requestId: spec.requestId, turnId: spec.replyContext!.turnId, ...when });
    // A non-web turn's attachments were filed for the web view under its turn
    // id (mirrorMedia): the record names it, so the history can find them.
    // Not a turnId: that would make the web group this turn's blocks as one reply.
    else if (spec.replyContext && /MEDIA:|STICKER:/i.test(content)) this.deps.appendAssistantTranscript(spec.key, content, channel, { mediaRef: spec.replyContext.turnId, ...when });
    else this.deps.appendAssistantTranscript(spec.key, content, channel, ...(said ? [when] : []));
  }

  /**
   * Run the turn, shipping each completed block as it arrives; every ingress
   * uses the same sink. After it: only transcript, log, silence and errors.
   */
  private async runDelivery(
    spec: TurnSpec,
    prompt: string,
    stopTyping: StopTyping,
    facts: Pick<TurnOutcome, "empty" | "stopped">,
    contextNote?: PromptContextTicket,
    handoff?: { ticket?: HandoffTicket },
  ): Promise<TurnEndKind> {
    const delivery = spec.delivery;
    const reply = delivery.kind === "reply" ? delivery : undefined;

    spec.replyContext = newReplyContext(spec);
    const sink = this.makeBlockSink(spec);
    let rawResponse: string;
    try {
      rawResponse = await this.deps.runWithRetry(this.runRequest(spec, reply, prompt, sink, contextNote, handoff));
    } catch (err) {
      // The turn died, maybe with blocks shipped: `always` would record
      // nothing on this path, so the sink's blocks are flushed in dispatch
      // order ahead of the `[error]` entry.
      await this.deliverCutOffReply(spec, sink, err);
      sink.flushBlockTranscript();
      this.recordSpokenBlocks(spec, sink.spokenAudio());
      throw err;
    } finally {
      // The turn is over (finished, died, /rewind-interrupted, shut down).
      // A send still in flight past this point belongs to a turn that has
      // moved on, and must never be re-sent.
      sink.end();
    }

    // An error-shaped response (`API Error: 429`) returns normally, but the
    // model never handled the turn: its notes go back, not consumed.
    spec.completed = !isAgentErrorResponse(rawResponse);

    if (reply?.steer && rawResponse === STEER_MERGED) return this.endMerged(spec, reply, stopTyping);

    // An empty reply is silent but not a success (EMPTY_REPLY): handled as a
    // NO_REPLY from here on, and the caller is told so cron does not record "ok".
    const empty = rawResponse === EMPTY_REPLY;
    this.noteEmptyOrStopped(spec, facts, empty);

    // The scaffold-leak filter already ran per block in renderBlock; running it
    // over the joined response would cut every later block at the first leaked
    // marker.
    const response = empty ? "NO_REPLY" : rawResponse;
    // One response log per turn, whatever the ingress and whether or not the
    // response ships. The channel label comes from the delivery spec, never
    // from resolveTarget: a deferred-send turn must not resolve a target for a
    // response about to be suppressed.
    const logChannel = delivery.kind === "deferred-send" ? undefined : delivery.channel.name;
    log.info({ channel: logChannel, session: spec.key }, "Tomo: %s", response);

    const joined = judgeResponse(response, spec.silentMatcher);
    // "always" records the literal output, shipped or not; "on-delivery" only
    // what reached the chat. Not when the sink already recorded (shutdown):
    // `response` would be the manager's fabricated NO_REPLY.
    if (spec.transcript === "always" && reply && !sink.recordedAny()) this.recordWholeResponse(spec, reply, sink, joined);
    // The blocks that went out as voice (makeBlockSink): their audio, after the text.
    this.recordSpokenBlocks(spec, sink.spokenAudio());

    // Refused for shutdown: the marker above keeps the message from reading as
    // declined after the restart. Nothing delivered; false: it did not run.
    if (response === SHUTDOWN_NOT_PROCESSED) {
      spec.onShutdown?.("refused");
      await stopTyping({ clear: true });
      return "refused-shutdown";
    }

    if (isAgentErrorResponse(response)) return this.endOnErrorResponse(spec, response, stopTyping);

    if (isSuppressed(delivery)) return this.endSuppressed(spec, joined, stopTyping);

    if (joined.silent) return this.endSilent(spec, joined, sink, stopTyping);

    return this.endSaid(spec, reply, joined, sink, stopTyping);
  }

  /**
   * A turn with something to say. Its blocks already shipped, or the sink
   * sent none of them (no target when they arrived, every block shaped like
   * the CLI's error line while the whole is not, or never handed to onBlock):
   * then the whole response goes out in one send, prepared as a block is (the
   * scaffold cut, the marker advisory; docs/outlets.md, the reply row).
   */
  private async endSaid(spec: TurnSpec, reply: ReplyTurnDelivery | undefined, joined: JoinedResponse, sink: BlockSink, stopTyping: StopTyping): Promise<TurnEndKind> {
    const delivery = spec.delivery;
    const target = sink.handledAny() ? undefined : this.resolveSendTarget(delivery);
    const prepared = target ? prepareReplyBlock({ type: "text", text: joined.deliverText }, { showThinking: false, sessionKey: spec.key }) : undefined;
    // The cut left nothing to send: silent, as such a block is.
    if (prepared === null) return this.endSilent(spec, joined, sink, stopTyping);
    const whole = prepared && { text: sink.quoted(prepared.text), outgoing: sink.quoted(prepared.outgoing) };
    // True when the whole response went out in the one send below.
    const wholeDelivered = target && whole ? await this.deliverWholeResponse(spec, reply, target, whole) : false;
    await stopTyping({ clear: true });
    this.pushReply(spec, replyPushText(sink, joined, whole?.outgoing));
    // The spoken reply follows the text, made from what the chat shows (not
    // raw model text). Inside the turn, holding the queue: detached, the voice
    // and its record could land after the next turn's.
    const speak = reply ? this.voiceAfterText(spec, reply, sink) : undefined;
    if (speak) {
      const spoken = sink.handledAny() ? sink.shownText() : (wholeDelivered && whole ? whole.outgoing : null);
      const audio = spoken ? await speak(spoken) : null;
      if (audio) this.recordSpokenBlocks(spec, [audio]);
    }
    this.maybeRequestRestate(spec, delivery);
    return "delivered";
  }

  /** What the turn hands the session: its prompt, and the hooks through which the session reports back to this turn. */
  private runRequest(
    spec: TurnSpec,
    reply: ReplyTurnDelivery | undefined,
    prompt: string,
    sink: BlockSink,
    contextNote: PromptContextTicket | undefined,
    handoff: { ticket?: HandoffTicket } | undefined,
  ): RunWithRetryRequest {
    return {
      key: spec.key,
      prompt,
      ...(contextNote ? { contextNote } : {}),
      ...(handoff && this.deps.settleHandoff ? {
        onHandoff: (ticket: HandoffTicket) => { handoff.ticket = ticket; },
        ...(spec.transcriptSeqs && spec.transcriptSeqs.length > 0 ? { transcriptSeqs: spec.transcriptSeqs } : {}),
      } : {}),
      origin: originForSource(spec.source),
      silentDelivery: isSuppressed(spec.delivery),
      onBlock: sink.onBlock,
      onBlockAbandoned: sink.onBlockAbandoned,
      onBlockRetract: sink.onBlockRetract,
      // Never re-run on a session error: a turn whose blocks went out, and a
      // web steer once it is in the SDK's input queue. A prompt the SDK pulled
      // but whose turn shipped nothing is not counted: R1 sends it again,
      // with a note of the tool calls the dead attempt started (retry-note.ts;
      // docs/turn-dispatch-invariants.md, Q2). A chat steer the CLI folded
      // into another request's turn is the manager's to settle (R3).
      hasShipped: () => spec.joined === true || spec.handedOff === true || sink.hasShipped(),
      replyContext: spec.replyContext,
      ...(spec.requestId && reply?.steer ? steerJoinHooks(spec) : {}),
      onPromptHandedOff: (sent) => { spec.promptTaken = true; spec.sentPrompt = sent; spec.onPromptHandedOff?.(); }, onModelHolds: spec.onModelHolds,
      ...(spec.onRewound ? { onRewound: spec.onRewound } : {}),
      flushOnShutdown: sink.flushBlockTranscript,
      onShutdownInterrupted: () => {
        spec.shutdownInterrupted = true;
        spec.onShutdown?.("interrupted", spec.replyContext?.initiatedRestart);
      },
      ...(reply
        ? {
          images: reply.images,
          documents: reply.documents,
          steer: reply.steer,
          steerAudience: reply.steerAudience,
        }
        : {}),
    };
  }

  /** A steer merged into the in-flight turn, whose owner records and delivers the combined reply. */
  private async endMerged(spec: TurnSpec, reply: ReplyTurnDelivery, stopTyping: StopTyping): Promise<TurnEndKind> {
    const failed = spec.replyContext?.joinedFailure;
    if (failed) {
      // That turn failed, so this message has no answer. Its notes go back,
      // and the next turn is told. The owning turn's error reaches the chat
      // only when it was itself answering one; otherwise this turn says it.
      spec.completed = false;
      // Not after a safeguard refusal: quoting the message could bring it on again.
      if (!isSafeguardError(failed.error.message)) {
        this.deps.queueDeliveryFailureNote?.(spec.key, unansweredNote(spec.prompt), reply.steerAudience?.includes(spec.key) ?? true);
      }
      if (!failed.shown) throw failed.error;
      tellUsageLimit(spec.errors.onUsageLimit, shortErrorMessage(failed.error), failed.error);
    }
    await stopTyping({ clear: true });
    return failed ? "failed" : "merged";
  }

  /** Mark the turn's facts (and tell its spec) when the reply was empty, or the owner stopped it. */
  private noteEmptyOrStopped(spec: TurnSpec, facts: Pick<TurnOutcome, "empty" | "stopped">, empty: boolean): void {
    if (empty) { facts.empty = true; spec.onEmpty?.(); }
    // Stopped by the owner is not a finished run (see ReplyContext.stopped).
    if (spec.replyContext?.stopped) {
      log.info({ key: spec.key, source: spec.source }, "turn was stopped by the owner before it finished");
      facts.stopped = true;
      spec.onStopped?.(spec.replyContext.notRun === true);
    }
  }

  /** The `always` transcript's one entry for the joined response, or the sink's marked per-block entries. */
  private recordWholeResponse(spec: TurnSpec, reply: ReplyTurnDelivery, sink: BlockSink, joined: JoinedResponse): void {
    const { response, deliverText, hadTrailingNoReply } = joined;
    // A withheld or failed piece makes the clean joined response a false
    // record: the marked per-block entries go in instead, unless none is left.
    const recordedPerBlock = (sink.withheldAny() || sink.deliveryFailed()) && sink.flushBlockTranscript();
    // A trailing NO_REPLY block shipped nothing; recording it after blocks
    // that did would show the token as text in the web history.
    const recorded = hadTrailingNoReply && deliverText && sink.handledAny() ? deliverText : response;
    // Text a strict-delivery turn wrote was never sent: recorded as such, its
    // tags defused so no history takes them for attachments that went out.
    // Whatever the turn ended on: notes before a NO_REPLY were not said either.
    const unsentText = isSuppressed(reply) && deliverText.length > 0 && !spec.silentMatcher(deliverText)
      && response !== SHUTDOWN_NOT_PROCESSED && !isAgentErrorResponse(response);
    if (!recordedPerBlock) this.appendTranscript(spec, unsentText ? `${NOT_DELIVERED_MARKER}${defuseAttachmentTags(deliverText)}` : sink.quoted(recorded), reply.channel.name, sink.said());
  }

  /** An error-shaped response: noted for the next turn, then shown or kept out of the chat by the spec's error policy. */
  private async endOnErrorResponse(spec: TurnSpec, response: string, stopTyping: StopTyping): Promise<TurnEndKind> {
    const visibleError = formatVisibleError(spec.errors.visibleError, response);
    const wakeArmed = tellUsageLimit(spec.errors.onUsageLimit, response);
    if (!isSafeguardError(response)) this.deps.queuePendingErrorNote(spec.key, formatVisibleError(spec.errors.visibleError, response, "en"));
    if (spec.errors.response === "note-only") {
      if (spec.errors.responseSuppressedLog) log.warn({ sessionKey: spec.key }, spec.errors.responseSuppressedLog);
      this.reportSuppressed(spec, response, { wakeArmed });
      await stopTyping({ clear: true });
      return "failed";
    }
    const target = this.resolveSendTarget(spec.delivery);
    // Routed to the app (agent/doorbell.ts), the error is seen only once it
    // is recorded there, so it is recorded; a chat shows it once sent.
    if (target && await this.sendError(spec, target, visibleError)) {
      if (Doorbell.isRouted(target.channel)) this.appendTranscript(spec, visibleError, target.channel.name);
      this.pushReply(spec, visibleError);
    }
    await stopTyping({ clear: true });
    return "failed";
  }

  /** A turn that closed on NO_REPLY (or said nothing): no whole-response send, and a push only for blocks that went out. */
  private async endSilent(spec: TurnSpec, joined: JoinedResponse, sink: BlockSink, stopTyping: StopTyping): Promise<TurnEndKind> {
    log.info(spec.silentLog ?? "Silent reply (no message sent)");
    await stopTyping({ clear: true });
    // Closed on NO_REPLY after blocks went out: the owner was told something
    // all the same, and the phone rings with it. Not a turn shutdown cut
    // short: its response is the manager's NO_REPLY, which carries no text.
    if (sink.deliveredAny() && !spec.shutdownInterrupted) this.pushReply(spec, replyPushText(sink, joined, undefined));
    // A turn whose only content was a dropped thinking block resolves as a
    // bare NO_REPLY (live-session.ts) and exits here, so this is the path
    // the turn-end repair most often runs from.
    this.maybeRequestRestate(spec, spec.delivery);
    return "silent";
  }

  /** A turn whose own text never reaches the chat: what it said goes to the spec's hook instead. */
  private async endSuppressed(spec: TurnSpec, joined: JoinedResponse, stopTyping: StopTyping): Promise<TurnEndKind> {
    const delivery = spec.delivery;
    if (delivery.suppressedLog) log.info({ sessionKey: spec.key }, delivery.suppressedLog);
    if (!joined.silent) delivery.onSuppressedResponse?.(joined.deliverText);
    await stopTyping({ clear: true });
    return "suppressed";
  }

  /**
   * Send the whole response as one message, for a turn the sink sent nothing
   * for; true when every piece went out. `whole` is it as prepareReplyBlock
   * left it: `outgoing` goes on the wire, `text` (the model's words, the cut
   * made) is the record.
   */
  private async deliverWholeResponse(spec: TurnSpec, reply: ReplyTurnDelivery | undefined, target: { channel: Channel; chatId: string }, whole: { text: string; outgoing: string }): Promise<boolean> {
    // Recorded after the send, never before (the per-block sink's rule):
    // recorded first, a channel throw would leave a clean transcript entry
    // for a message that never arrived, which recall would read back as
    // something the owner was told. The error still propagates.
    try {
      this.deps.noteReplyGoingOut?.(spec.key);
      const receipt = await this.deps.delivery.deliverResponse(spec.key, target.channel, target.chatId, whole.outgoing, spec.silentMatcher,
        { ...(reply?.replyToMessageId ? { replyTo: reply.replyToMessageId } : {}), ...attachmentBar(this.deps, spec.key) });
      if (spec.transcript === "on-delivery") {
        this.appendTranscript(spec, deliveredEntry(whole.text, receipt), target.channel.name);
      }
      return !receipt;
    } catch (err) {
      if (spec.transcript === "on-delivery") this.appendTranscript(spec, `${DELIVERY_FAILED_MARKER}${whole.text}`, target.channel.name);
      throw err;
    }
  }

  /**
   * How the reply is spoken after its text, or undefined when it is not: not
   * for a stopped turn or a failed or withheld send, nor where voice replaced
   * the text block by block.
   */
  private voiceAfterText(spec: TurnSpec, reply: ReplyTurnDelivery, sink: BlockSink): ((spoken: string) => Promise<string | null>) | undefined {
    const voice = reply.voiceReply;
    const voiceReply = this.deps.voiceReply;
    if (!voice || spec.replyContext?.voice !== true || !voiceReply || spec.replyContext.stopped || sink.deliveryFailed()) return undefined;
    if (sink.spokenAudio().length) return undefined;
    if (!voice.group && this.deps.voiceReplyAlone?.({ channel: reply.channel, chatId: reply.chatId, isGroup: false })) return undefined;
    return (spoken) => voiceReply.call(this.deps, { channel: reply.channel, chatId: reply.chatId, isGroup: voice.group }, spoken);
  }

  /** Once per turn, by the turn that owns the reply; not one the owner stopped. */
  private pushReply(spec: TurnSpec, text: string | null): void {
    const answered = spec.replyContext;
    if (text === null || !answered?.fromApp || answered.channel !== "web" || answered.stopped || spec.joined) return;
    this.deps.pushReply?.(spec.key, extractAttachments(text, UNSEEN).cleanText);
  }

  /** Record a voice reply's audio like any attachment, so the web history keeps it. */
  private recordSpokenBlocks(spec: TurnSpec, audio: readonly string[]): void {
    const delivery = spec.delivery;
    if (delivery.kind !== "reply") return;
    for (const path of audio) {
      // Tomo's own file under data/: filed as harness-made, past the private-path refusal.
      if (delivery.channel.name !== "web" && spec.replyContext) this.deps.mirrorMedia?.(spec.key, spec.replyContext.turnId, path, { harnessMade: true });
      this.appendTranscript(spec, /\s/.test(path) ? `MEDIA:"${path}"` : `MEDIA:${path}`, delivery.channel.name);
    }
  }

  /**
   * The turn's sink: one completed block in, at most one message out, at once.
   * A bare-NO_REPLY block suppresses only itself (attachments included): the
   * earlier ones are already out, and holding the last back would delay every
   * turn. Turns that must stay silent use `suppressDelivery`.
   */
  private makeBlockSink(spec: TurnSpec): BlockSink {
    const delivery = spec.delivery;
    const reply = delivery.kind === "reply" ? delivery : undefined;
    const suppressed = isSuppressed(delivery);
    const attachable = attachableIn(attachmentBar(this.deps, spec.key));
    const quoted = (text: string) => quoteBareTags(text, attachable);

    // "This turn's output was the sink's job", not "bytes left the machine":
    // a block whose MEDIA: path is missing legitimately sends nothing. Set
    // before the send so a channel failure cannot make the post-turn fallback
    // re-deliver the whole response on top of blocks that already landed.
    let handledAny = false;
    // "A send was attempted against the channel": the irreversible bit. Once
    // true the turn is never retried from the top, which would regenerate and
    // re-send blocks the owner may already be holding.
    let shipped = false;
    // Resolved lazily, on the first block that actually ships. Continuity
    // turns resolve their target only for a response that speaks, and an
    // unresolvable target must not be reported for a turn that stays silent.
    let sender: BlockSender | undefined;
    let channelName: string | undefined;
    let sendTarget: { channel: Channel; chatId: string } | undefined;
    // Set once runWithRetry has settled (runDelivery).
    let ended = false;
    // The block whose send is in flight. Delivery is serialized, so there is
    // at most one; named in the note if it is abandoned.
    let inFlightBlock: string | undefined;

    // Entries go in dispatch order: a block takes its slot before its send and
    // fills it when the send settles (block-transcript.ts); `always` turns hold
    // them back. `recordedAny`: a per-block entry reached the transcript.
    let recordedAny = false;
    // Per slotted block: withheld, failed for good, or abandoned, so the
    // `always` append records per-block entries. Superseded blocks do not count.
    const outcomes: BlockOutcome[] = [];
    let inFlightOutcome: BlockOutcome | undefined;
    // The owner is told of a reply refused twice once per turn, not per block.
    let toldUndelivered = false;
    const counts = (pick: (o: BlockOutcome) => boolean): boolean => outcomes.some((o) => !o.superseded && pick(o));
    const transcript = createOrderedBlockTranscript(
      (entry, at) => {
        if (!channelName) return;
        this.appendTranscript(spec, entry, channelName, [{ text: entry, at }]);
        recordedAny = true;
      },
      { defer: spec.transcript !== "on-delivery" },
    );

    // The audio of each block that went out as voice, in order.
    const spoken: string[] = [];
    // Does this block go out as voice (see deliverBlock)? Asked per block:
    // a message steered in can change what the turn answers (ReplyContext.voice).
    const speakAlone = (outgoing: string): boolean => {
      if (!reply?.voiceReply || reply.voiceReply.group || spec.replyContext?.voice !== true || !this.deps.voiceReply) return false;
      if (!this.deps.voiceReplyAlone?.({ channel: reply.channel, chatId: reply.chatId, isGroup: false })) return false;
      return speaksWhole(outgoing);
    };
    // `block` is the model's words and drives every decision; `outgoing` may
    // carry the outlet guard's advisory and only reaches `sender.deliver`.
    // Resolves true when the text went out. `onSlot` gets the reserved slot.
    const deliverBlock = async (
      block: string,
      outgoing: string = block,
      onSlot?: (slot: BlockTranscriptSlot, outcome: BlockOutcome) => void,
      // A reply block (onBlock), not a cut-off reply: may go out as voice.
      maySpeak = false,
      at = Date.now(),
    ): Promise<boolean> => {
      if (suppressed) {
        // A silent turn's MEDIA: goes nowhere either; noted once per block so
        // the next turn does not claim a delivery (not for a task).
        if (!isTaskSessionKey(spec.key)) {
          const { mediaPaths, stickerIds } = extractAttachments(block, attachable);
          const named = [...mediaPaths, ...stickerIds.filter((id) => /^[/~]/.test(id))];
          if (named.length) this.queueDeliveryNote(spec.key, suppressedAttachmentsNote(named, reply !== undefined));
        }
        return false;
      }
      // Classified on the model's literal words, then handled once, after the
      // turn, by the spec's error policy, never shipped as if it were a reply.
      if (isAgentErrorResponse(block)) return false;
      // The trailing-NO_REPLY rule, per block: text and attachments together.
      if (endsWithTrailingNoReply(block)) return false;
      if (spec.silentMatcher(block)) return false;

      if (!sender) {
        const target = this.resolveSendTarget(delivery);
        if (!target) return false;
        sendTarget = target;
        channelName = target.channel.name;
        const mirror = target.channel.name !== "web" ? this.deps.mirrorMedia?.bind(this.deps) : undefined;
        const mediaRef = spec.replyContext?.turnId;
        sender = this.deps.delivery.createBlockSender(
          target.channel,
          target.chatId,
          {
            ...(reply?.replyToMessageId ? { replyTo: reply.replyToMessageId } : {}),
            ...attachmentBar(this.deps, spec.key),
            // The web outlet files its own; another channel's delivery is mirrored for the web view.
            ...(mirror && mediaRef ? { onMediaShipped: (p: string) => mirror(spec.key, mediaRef, p) } : {}),
          },
        );
      }

      handledAny = true;
      // Set before the await: an ambiguous send failure (timeout, bridge child
      // death) may already have put this block on the owner's phone, and
      // LiveSessionManager's no-retry-after-ship rule would send a duplicate.
      shipped = true;
      this.deps.noteReplyGoingOut?.(spec.key);
      // The slot is taken here, before the send: the only moment guaranteed to
      // be in model order. Taken when the send settles, a fast block B could
      // overtake a wedged block A in the transcript.
      const slot = transcript.reserve(block, at);
      const outcome: BlockOutcome = { failed: false, withheld: false, superseded: false };
      outcomes.push(outcome);
      onSlot?.(slot, outcome);
      inFlightBlock = block;
      inFlightOutcome = outcome;
      const saidAt = channelName === "web" ? at : undefined;
      // Voice in place of text on a private chat's voice turn, inside this
      // block's delivery budget and slot; the text is the entry. No voice in
      // time: the text, unless the block was given up on.
      if (maySpeak && speakAlone(outgoing)) {
        // Not once the block is given up on (its budget, the turn's end:
        // a /rewind, /new, shutdown): neither the voice nor, below, the text.
        const wanted = (): boolean => !ended && slot.isOpen();
        const audio = await this.deps.voiceReply!(
          { channel: reply!.channel, chatId: reply!.chatId, isGroup: false }, outgoing, { synthTimeoutMs: VOICE_BLOCK_SYNTH_TIMEOUT_MS, shouldSend: wanted });
        if (!wanted()) return false;
        if (audio) {
          spoken.push(audio);
          slot.settle(deliveredEntry(block, undefined));
          return true;
        }
      }
      let delivered = false;
      try {
        const receipt = await sender.deliver(outgoing, saidAt);
        if (receipt) outcome.withheld = true;
        if (receipt?.withheld?.length) this.queueDeliveryNote(spec.key, withheldAttachmentsNote(receipt.withheld));
        // Sent, even with a piece withheld by policy (a private attachment):
        // its text went out.
        delivered = true;
        // Recorded after the send resolves, never on intent, or recall would
        // remember a block the owner never got. A withheld piece is recorded marked.
        slot.settle(deliveredEntry(block, receipt));
      } catch (err) {
        // A throw is swallowed so one dead send cannot abort the turn; an
        // ambiguous iMessage failure may still have sent, so blocks can reorder
        // (only an idempotent channel send could fix that). One re-send, only
        // when nothing went out, and never for a block given up on (abandoned,
        // turn ended, rewound): checked before and after the back-off.
        const givenUp = (): boolean => ended || !slot.isOpen();
        let failure: unknown = err;
        // Both sends refused with nothing on the wire: the reply did not arrive.
        let refusedTwice = false;
        if (givenUp()) {
          log.warn({ err, sessionKey: spec.key }, "Late failure for a block already given up on; not re-sending");
        } else if (retryableBlockFailure(err)) {
          const delay = blockRetryDelay(err, this.deps.blockRetryDelayMs ?? DEFAULT_BLOCK_RETRY_DELAY_MS);
          log.warn({ err, sessionKey: spec.key, delayMs: delay }, "Block delivery refused before anything went out; re-sending once");
          if (delay > 0) await sleep(delay);
          if (givenUp()) {
            log.warn({ sessionKey: spec.key }, "Block given up on during the re-send back-off; not re-sending");
          } else {
            try {
              const retryReceipt = await sender.deliver(outgoing, saidAt);
              if (retryReceipt) outcome.withheld = true;
              if (retryReceipt?.withheld?.length) this.queueDeliveryNote(spec.key, withheldAttachmentsNote(retryReceipt.withheld));
              slot.settle(deliveredEntry(block, retryReceipt));
              return true;
            } catch (retryErr) {
              failure = retryErr;
              refusedTwice = retryableBlockFailure(retryErr);
            }
          }
        }
        // An abandoned block already has its entry and its note.
        if (!slot.isOpen()) return false;
        log.error({ err: failure, sessionKey: spec.key }, "Block delivery failed");
        outcome.failed = true;
        // The next turn must know, or the model carries on as if the owner had
        // read the block. Durable: it must survive a restart before that turn.
        this.queueDeliveryNote(spec.key, undeliveredBlockNote(channelName, block, failure));
        // Recorded marked: dropping it loses that the turn wrote it, recording
        // it clean asserts a delivery. Withheld stays withheld across a failure.
        if (failure instanceof PartialDeliveryError && failure.withheld) outcome.withheld = true;
        if (failure instanceof PartialDeliveryError && failure.withheldPaths.length > 0) this.queueDeliveryNote(spec.key, withheldAttachmentsNote(failure.withheldPaths));
        slot.settle(failedDeliveryEntry(block, failure));
        if (refusedTwice && reply && channelName && !toldUndelivered) { toldUndelivered = true; this.deps.tellReplyUndelivered?.(spec.key, channelName); }
        // Its text went out even though another piece (a picture, a sticker) failed.
        if (failure instanceof PartialDeliveryError) delivered = failure.segments.some((s) => s.delivered && s.caption === true);
      }
      return delivered;
    };
    // Every block handed over, in order (onBlockRetract's `seq`): its wire
    // text, and whether it went out whole and is still shown.
    // `slot` and `outcome` are its transcript place and send outcome, when it took one;
    // `block` and `sent` are `written` and `outgoing` with their paths quoted (quoteBareTags).
    type Handed = { written: string; block: string; at: number; superseded?: true; outgoing: string; sent: string; shown: boolean; slot?: BlockTranscriptSlot; outcome?: BlockOutcome };
    const handed: Handed[] = [];
    const onBlock = async (written: string, outgoing: string = written, at: number = Date.now()): Promise<void> => {
      const entry: Handed = { written, block: quoted(written), at, outgoing, sent: quoted(outgoing), shown: false };
      handed.push(entry);
      entry.shown = await deliverBlock(entry.block, outgoing, (slot, outcome) => { entry.slot = slot; entry.outcome = outcome; }, true, at);
      // A web client has the words now (its `block` event went out) and the turn's record comes only at
      // its end. Another channel's block shows in the conversation with its record, which says so itself.
      if (entry.shown && channelName === "web") this.deps.delivery.replyShown(spec.key, at);
    };
    // Only the web view takes a message back quietly; others keep it. The copy
    // is named by how many shown copies precede it. In an `always` transcript
    // the held entry goes too (LiveSession.dropSuperseded); an `on-delivery`
    // one is written and stays.
    const onBlockRetract = async (_block: string, outgoing: string, seq: number): Promise<void> => {
      const entry = handed[seq];
      if (!entry || entry.outgoing !== outgoing) return;
      entry.superseded = true;
      if (spec.transcript !== "on-delivery") {
        entry.slot?.drop();
        if (entry.outcome) entry.outcome.superseded = true;
      }
      if (!entry.shown || !sendTarget?.channel.retractBlock) return;
      const occurrence = handed.slice(0, seq).filter((e) => e.shown && e.outgoing === outgoing).length;
      const taken = await sendTarget.channel.retractBlock(sendTarget.chatId, outgoing, occurrence);
      if (taken) entry.shown = false;
      log.info({ sessionKey: spec.key, channel: sendTarget.channel.name, taken }, "Superseded block taken back");
    };

    return {
      onBlock,
      onBlockRetract,
      deliverBlock: (block, outgoing = block) => deliverBlock(quoted(block), outgoing),
      // An abandoned block (blew its delivery budget) is not known to have
      // landed either: same honesty rule as a send that threw.
      onBlockAbandoned: () => {
        if (inFlightOutcome) inFlightOutcome.failed = true;
        this.queueDeliveryNote(spec.key, undeliveredBlockNote(channelName, inFlightBlock ?? "", undefined));
        transcript.abandonOldest();
      },
      handledAny: () => handledAny,
      hasShipped: () => shipped,
      // A block went out (its words, or its attachment alone) and is still
      // shown: not one whose send failed, nor one taken back.
      deliveredAny: () => handed.some((e) => e.shown),
      // For both paths on which the post-turn recording never runs: the turn
      // threw, or shutdown converted its rejection into a bare NO_REPLY.
      flushBlockTranscript: () => { transcript.flushAll(); return recordedAny; },
      recordedAny: () => recordedAny,
      said: () => handed.filter((e) => !e.superseded).map(({ block, at }) => ({ text: block, at })),
      withheldAny: () => counts((o) => o.withheld),
      deliveryFailed: () => counts((o) => o.failed),
      // What the chat shows of this turn: the wire copy (advisory included) of
      // each block that went out and was not superseded or taken back, joined.
      // null when a shown block withheld or failed a piece: the chat and a
      // copy of it could disagree.
      shownText: () => {
        const shown = handed.filter((e) => e.shown && !e.outcome?.superseded);
        if (shown.some((e) => e.outcome?.failed || e.outcome?.withheld)) return null;
        return shown.length ? shown.map((e) => e.outgoing).join("\n\n") : null;
      },
      // What the chat was handed of this turn, as handed (a block's advisory
      // included), in model order: each block not superseded, whatever its
      // send came to. null when none was handed.
      handedText: () => {
        const kept = handed.filter((e) => !e.superseded);
        return kept.length ? kept.map((e) => e.sent).join("\n") : null;
      },
      spokenAudio: () => spoken,
      quoted: (text) => handledAny ? recordBlocks(text, handed.filter((e) => !e.superseded)) : quoted(text),
      end: () => { ended = true; },
    };
  }

  /** Durable when the host wires it (survives a restart), else in-memory. */
  private queueDeliveryNote(sessionKey: string, note: string): void {
    if (this.deps.queueDeliveryFailureNote) this.deps.queueDeliveryFailureNote(sessionKey, note);
    else this.deps.queuePendingErrorNote(sessionKey, note);
  }

  private async handleThrownError(spec: TurnSpec, err: unknown, stopTyping: StopTyping): Promise<"interrupted" | "failed"> {
    // Stopped on purpose by /rewind or /new, whose own reply tells the owner. No error
    // message, and no pending error note: the next turn runs on the rewound
    // (or a new) conversation, which must not hear about the turn it no longer contains.
    if (err instanceof TurnInterruptedError) {
      log.info({ sessionKey: spec.key, source: spec.source }, "Turn stopped on purpose; nothing further delivered for it");
      await stopTyping({ clear: true });
      return "interrupted";
    }
    log.error({ err, sessionKey: spec.key }, spec.errors.thrownLogMessage);

    // This text is shown (in the chat, a group's included, or in an owner
    // notice), so it is the short message only: never stderr or RPC payloads
    // (those are in the log line above), never "[object Object]".
    const detail = shortErrorMessage(err);
    const facts = { apiError: typedApiErrorOf(err), wakeArmed: tellUsageLimit(spec.errors.onUsageLimit, detail, err) };
    if (spec.errors.thrown === "ignore") {
      this.reportSuppressed(spec, detail, facts);
      await stopTyping({ clear: true });
      return "failed";
    }

    const visibleError = formatVisibleError(spec.errors.visibleError, detail);
    if (!isSafeguardError(detail)) this.deps.queuePendingErrorNote(spec.key, formatVisibleError(spec.errors.visibleError, detail, "en"));

    if (spec.errors.thrown === "note-only") {
      if (spec.errors.thrownSuppressedLog) {
        log.warn({ sessionKey: spec.key }, spec.errors.thrownSuppressedLog);
      }
      this.reportSuppressed(spec, detail, facts);
      await stopTyping({ clear: true });
      return "failed";
    }

    const target = this.resolveSendTarget(spec.delivery);
    // Already in the chat, under the reply it cut short (deliverCutOffReply):
    // only its transcript entry is left to write.
    const turnId = spec.replyContext?.turnId;
    const shownWith = err instanceof SdkResultError && turnId ? cutOffErrorShown.get(err)?.get(turnId) : undefined;
    try {
      if (shownWith !== undefined) {
        if (target) this.appendTranscript(spec, shownWith, target.channel.name);
        this.pushReply(spec, shownWith);
      } else if (target && await this.sendError(spec, target, visibleError)) {
        // A delivered message must be recorded, whatever it says. This
        // is also the entry that follows the turn's already-shipped blocks on a
        // turn that died mid-delivery, so recall reads back what the owner
        // actually saw: the blocks, then the failure.
        this.appendTranscript(spec, visibleError, target.channel.name);
        this.pushReply(spec, visibleError);
      }
    } finally {
      await stopTyping({ clear: true });
    }
    return "failed";
  }

  /**
   * A failed turn's cut-off reply (SdkResultError.partialReply) goes out now
   * through the sink, with the error in the same message when it is for the
   * chat; marked in `cutOffErrorShown` so it is not sent twice.
   */
  private async deliverCutOffReply(
    spec: TurnSpec,
    sink: { deliverBlock: (block: string, outgoing?: string) => Promise<boolean>; onBlockAbandoned: () => void },
    err: unknown,
  ): Promise<void> {
    if (!(err instanceof SdkResultError) || !err.partialReply) return;
    const partial = err.partialReply;
    const turnId = spec.replyContext?.turnId;
    if (!turnId || !partial.turnIds.includes(turnId)) return;
    const withError = spec.errors.thrown === "deliver" && !isSuppressed(spec.delivery);
    // The error rides the reply's own send, whose text is read for MEDIA:/
    // STICKER: tags: formatVisibleError defuses any in it.
    const visibleError = withError ? formatVisibleError(spec.errors.visibleError, shortErrorMessage(err)) : undefined;
    // Joined only for a text-only reply that fits one message on every channel
    // and does not end on a bare NO_REPLY: split, the error would be lost or doubled.
    const joined = visibleError ? `${partial.outgoing}\n\n${visibleError}` : undefined;
    const together = joined !== undefined && joined.length <= CUT_OFF_JOIN_MAX_CHARS
      && !hasAttachmentTag(partial.outgoing) && !endsWithTrailingNoReply(joined);
    const outgoing = together ? joined : partial.outgoing;
    // Bounded like any block's delivery (LiveSession): a send that never
    // settles is given up on, and the error then goes out on its own.
    let delivered = false;
    try {
      await withDeliveryTimeout(sink.deliverBlock(partial.text, outgoing).then((ok) => { delivered = ok; }), DELIVERY_TIMEOUT_MS,
        `Cut-off reply delivery timed out after ${DELIVERY_TIMEOUT_MS / 1000}s`);
    } catch (timeout) {
      log.warn({ err: timeout, sessionKey: spec.key }, "Gave up on delivering a cut-off reply");
      sink.onBlockAbandoned();
      return;
    }
    // Accepted: an ambiguous joined failure resends the error alone; the reply never.
    if (delivered && visibleError && together) {
      const shown = cutOffErrorShown.get(err) ?? new Map<string, string>();
      shown.set(turnId, visibleError);
      cutOffErrorShown.set(err, shown);
    }
  }

  /** Send a turn's error text; true once out. A failed send is only logged: the note is queued already. */
  private async sendError(spec: TurnSpec, target: { channel: Channel; chatId: string }, text: string): Promise<boolean> {
    try {
      await target.channel.send({ chatId: target.chatId, text });
      return true;
    } catch (err) {
      log.error({ err, sessionKey: spec.key }, "Could not send a turn's error to the chat");
      return false;
    }
  }

  /** Hand an error the policy kept out of the chat to the owner notifier. */
  private reportSuppressed(spec: TurnSpec, detail: string, facts: SuppressedErrorFacts = {}): void {
    try {
      spec.errors.onSuppressedError?.(detail, facts);
    } catch (err) {
      log.warn({ err, sessionKey: spec.key }, "Suppressed-error hook failed");
    }
    const target = spec.errors.ownerNotice;
    if (!target || !this.deps.reportSuppressedError) return;
    try {
      const known: SuppressedErrorFacts = { ...(facts.apiError ? { apiError: facts.apiError } : {}), ...(facts.wakeArmed ? { wakeArmed: facts.wakeArmed } : {}) };
      this.deps.reportSuppressedError(spec.key, target, detail, ...(Object.keys(known).length ? [known] as const : [] as const));
    } catch (err) {
      log.warn({ err, sessionKey: spec.key }, "Owner error notice failed");
    }
  }

  /**
   * The turn-end half of the dropped-reply repair (the mid-turn half is a
   * PostToolBatch hook in sdk-options.ts). Not from suppressed, steer-merged
   * or restate turns: one repair per episode.
   */
  private maybeRequestRestate(spec: TurnSpec, delivery: TurnDelivery): void {
    if (spec.restate) return;
    if (!this.deps.undeliveredReplyAtTurnEnd?.(spec.key)) return;
    log.info({ key: spec.key }, "turn ended on an undelivered reply: requesting a restate turn");
    this.deps.requestRestate?.(spec.key, this.resolveSendTarget(delivery));
  }

  private resolveSendTarget(delivery: TurnDelivery): { channel: Channel; chatId: string } | undefined {
    return delivery.kind === "deferred-send" ? delivery.resolveTarget() : delivery;
  }
}
