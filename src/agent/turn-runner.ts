import { randomUUID } from "node:crypto";
import type { ReplyContext, TurnRequest } from "./live-session.js";
import type { HandoffTicket, PromptContextTicket } from "./live-session-manager.js";
import type { Channel, IncomingMessage, StopTyping } from "../channels/types.js";
import { log } from "../logger.js";
import { shortErrorMessage } from "../error-text.js";
import { watchBus } from "../watch/bus.js";
import type { TurnSource } from "../watch/protocol.js";
import { triggerSnippet, type UsageAttribution, type UsageSource } from "../usage/ledger.js";
import { isGroupSessionKey, isTaskSessionKey } from "../sessions/keys.js";
import type { MessageOrigin } from "../runtime/session.js";
import { EMPTY_REPLY, STEER_MERGED, TurnInterruptedError } from "./live-session.js";
import { SdkResultError, SharedPromptUnavailableError, SteerDeclinedError } from "./sdk-result.js";
import { defuseAttachmentTags, endsWithTrailingNoReply, extractAttachments, hasAttachmentTag, stripTrailingNoReply } from "./text-utils.js";
import { type BlockSender, DeliveryPipeline, PartialDeliveryError, isAgentErrorResponse, deliveredEntry, failedDeliveryEntry } from "./delivery-pipeline.js";
import { isNothingSent, markNothingSent, partsSent } from "../channels/types.js";
import { type BlockTranscriptSlot, createOrderedBlockTranscript, DELIVERY_FAILED_MARKER, SHUTDOWN_NOT_PROCESSED } from "./block-transcript.js";
import { formatInboundStamp } from "./inbound-markers.js";
import type { OwnerText } from "../i18n/index.js";
import { formatVisibleError, isSafeguardError, type VisibleErrorKind } from "./api-errors.js";
import { sleep } from "../sleep.js";
import { DELIVERY_TIMEOUT_MS, withDeliveryTimeout } from "./turn-timeouts.js";
import { speaksWhole } from "../voice/reply.js";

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
  /** The manager put a hand-off ahead of the prompt (LiveSessionManager.handoffPrompt):
   *  the caller settles it with `told` when the turn ends. Absent: none is put. */
  onHandoff?: (ticket: HandoffTicket) => void;
  /** The transcript seqs of this turn's own input records: a hand-off does not tell them again. Sent only with `onHandoff`. */
  transcriptSeqs?: readonly number[];
  replyContext?: ReplyContext;
  onJoined?: TurnRequest["onJoined"];
  /** See SteerJoin.onHandedOff. */
  onHandedOff?: () => void;
  /** See MessageRequest.onPromptHandedOff. May fire once per attempt. */
  onPromptHandedOff?: () => void;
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
  /**
   * This turn's own reply text will never reach the chat (`suppressDelivery`).
   * Carried down to the LiveSession so a user message steered INTO this turn
   * can be told that answering in reply text delivers nothing — see
   * LiveSession.steer.
   */
  silentDelivery?: boolean;
  /** Receives ONE completed delivery unit the moment the SDK closes it —
   *  while the turn is still running, not after it ends (LiveSession's
   *  TurnRequest.onBlock). Awaited, so blocks ship in model order. */
  onBlock?: (block: string, outgoing?: string) => Promise<void>;
  /** The block last handed to `onBlock` was given up on (LiveSession's
   *  TurnRequest.onBlockAbandoned). Closes that block's transcript slot in
   *  order, so a late-settling send cannot reorder the transcript. */
  onBlockAbandoned?: () => void;
  /** A block handed to `onBlock` was superseded by the SDK: take it back where
   *  the channel can (LiveSession's TurnRequest.onBlockRetract). */
  onBlockRetract?: (block: string, outgoing: string, seq: number) => Promise<void>;
  /**
   * True once `onBlock` has ATTEMPTED a send. Delivery is irreversible: there
   * is no unsend, so a turn that has already put a block on the owner's phone
   * must not be re-run from the top on a recoverable session error. The host's
   * retry consults this before resuming (see LiveSessionManager.runWithRetry).
   */
  hasShipped?: () => boolean;
  /**
   * SHUTDOWN IS ABOUT TO SWALLOW THIS TURN'S REJECTION.
   *
   * LiveSessionManager converts an in-flight "Session is closed" into a
   * SUCCESSFUL `NO_REPLY` while stopping, to keep the SDK session link across
   * a restart. That resolution skips the rejection path in `runDelivery`, so
   * the per-block transcript slots this turn is holding would never be
   * appended — a block the owner is already reading would be missing from the
   * transcript entirely, and the success path would record `NO_REPLY` over the
   * top of it. The manager calls this BEFORE converting: filled slots are
   * appended in order, still-open ones are closed with the failure marker.
   * Returns true if anything was recorded.
   */
  flushOnShutdown?: () => boolean;
  /**
   * Shutdown closed the session under this turn mid-flight and its rejection
   * is being converted into a bare NO_REPLY (see LiveSessionManager). Lets the
   * caller tell that apart from a turn that really ended silently.
   */
  onShutdownInterrupted?: () => void;
}

/** How graceful shutdown ended a turn — see `TurnSpec.onShutdown`. */
export type ShutdownTurnEnd = "refused" | "interrupted";

export { DELIVERY_FAILED_MARKER, SHUTDOWN_NOT_PROCESSED } from "./block-transcript.js";

/**
 * Delivery back to the chat the turn came from (user turns). Carries the
 * turn's inbound attachments and its reply-threading target.
 */
export interface ReplyTurnDelivery {
  kind: "reply";
  channel: Channel;
  chatId: string;
  replyToMessageId?: string;
  images?: IncomingMessage["images"];
  documents?: IncomingMessage["documents"];
  /** Steer into the session's in-flight turn instead of queueing one. */
  steer?: boolean;
  /**
   * Where the steered message(s) must be ANSWERED if the turn they join turns
   * out to be silent — the GROUP key for a summoned-group message (which runs
   * on the owner's dm: session), this session's key otherwise. ONE ENTRY PER
   * MESSAGE, in the same order the batch numbers them, because the note refers
   * to them by ordinal. Steer-only; nothing else reads it. See
   * LiveSession.steer.
   */
  steerAudience?: string[];
  /**
   * Voice in, voice out (src/voice/reply.ts). `spoken`: the message this turn
   * answers was a voice note, so the reply is also sent as a voice message:
   * after the text, or in its place in a private chat (`voiceReplyAlone`,
   * runDelivery). A message steered into the turn takes that
   * over (ReplyContext.voice): the combined answer is spoken when the latest
   * message it answers was. `group`: where the reply lands is a group (false
   * for a summoned group's turn, which answers in the owner's DM). It picks
   * the gate (`voice.replyInGroups` for a group, `voice.reply` otherwise;
   * `voiceReplyAllowed`) and the shorter spoken cap.
   */
  voiceReply?: { group: boolean; spoken: boolean };
}

/** Delivery to a target resolved before the turn (cron turns). */
export interface SendTurnDelivery {
  kind: "send";
  channel: Channel;
  chatId: string;
  /** The turn still runs (housekeeping tools complete) but its model output
   *  never reaches the chat. */
  suppressDelivery?: boolean;
  /** log.info message when suppressed output is dropped. */
  suppressedLog?: string;
}

/** Delivery whose target is resolved only after a non-silent, non-error
 *  response (continuity turns). */
export interface DeferredSendTurnDelivery {
  kind: "deferred-send";
  resolveTarget(): { channel: Channel; chatId: string } | undefined;
  /** The turn still runs but its model output never reaches the chat. */
  suppressDelivery?: boolean;
  /** log.info message when suppressed output is dropped. */
  suppressedLog?: string;
  /**
   * The text a suppressed turn ended with (not called for a silent reply or
   * an error response). A sub-session sends it when the owner's message got
   * no answer through its tools.
   */
  onSuppressedResponse?(response: string): void;
}

export type TurnDelivery = ReplyTurnDelivery | SendTurnDelivery | DeferredSendTurnDelivery;

/**
 * The longest cut-off reply plus error sent as one message: well under the
 * smallest channel text limit (iMessage's 4000-character chunks, Telegram's
 * 4096 after formatting), so the joined text is never split.
 */
const CUT_OFF_JOIN_MAX_CHARS = 3000;
/**
 * A failed turn's error text already sent under its cut-off reply
 * (deliverCutOffReply), with the turn it was sent for: joined requests are
 * rejected with the same error object and still send their own.
 */
const cutOffErrorShown = new WeakMap<SdkResultError, Map<string, string>>();

/** Default pause before re-sending a block the channel says never went out. */
const DEFAULT_BLOCK_RETRY_DELAY_MS = 1_000;
/** Ceiling on a provider-requested back-off (Telegram 429 `retry_after`). The
 *  re-send runs inside the block's 60s delivery budget. */
const MAX_BLOCK_RETRY_DELAY_MS = 10_000;

/**
 * Is a failed block safe to send again, once? Only when the channel reports
 * that the failed send put NOTHING on the wire (`isNothingSent`). "Definite"
 * is not enough: a long text goes out as several chunks, and a refusal on
 * chunk 2 is definite while chunk 1 is already on the phone — re-sending the
 * block would repeat it. Ambiguous failures (timeout, dead bridge) and partial
 * deliveries are never re-sent; they are recorded as they are.
 */
function retryableBlockFailure(err: unknown): boolean {
  return !(err instanceof PartialDeliveryError) && isNothingSent(err);
}

/** The provider's own back-off when it gave one (grammY `parameters.retry_after`, seconds). */
function blockRetryDelay(err: unknown, base: number): number {
  const retryAfter = (err as { parameters?: { retry_after?: unknown } } | null)?.parameters?.retry_after;
  if (typeof retryAfter === "number" && Number.isFinite(retryAfter) && retryAfter > 0) {
    return Math.min(Math.max(base, retryAfter * 1000), MAX_BLOCK_RETRY_DELAY_MS);
  }
  return base;
}

function excerptOf(text: string, max = 160): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `"${line.slice(0, max)}…"` : `"${line}"`;
}

/** The note for attachments named in a turn whose output is never delivered (a heartbeat, a sub-session report). */
export function suppressedAttachmentsNote(paths: readonly string[]): string {
  const shown = paths.slice(0, 5).map((path) => excerptOf(path, 120)).join(", ") + (paths.length > 5 ? `, and ${paths.length - 5} more` : "");
  return `[not delivered] A background turn's reply named ${paths.length === 1 ? "an attachment" : `${paths.length} attachments`} (${shown}), `
    + `but that turn's text is never delivered, so nobody received ${paths.length === 1 ? "it" : "them"}. To show ${paths.length === 1 ? "it" : "them"}, send with send_message.`;
}

/** How one block's send went, for the post-turn `always` append (makeBlockSink). */
interface BlockOutcome {
  failed: boolean;
  withheld: boolean;
  /** A later message superseded it: out of the response and the held entries. */
  superseded: boolean;
}

/**
 * The note the NEXT turn sees for a block that did not (fully) arrive. Three
 * different facts, three different wordings — the model must not be told
 * "not delivered" about text that may be on the phone, nor "unknown" about
 * pieces known to have landed:
 *
 * - NOT DELIVERED: the channel vouched nothing went out (`isNothingSent`);
 * - PARTIALLY DELIVERED: some pieces are known to have arrived — named;
 * - UNKNOWN: a timeout, a dead bridge, an abandoned send — it may or may not
 *   have arrived.
 */
export function undeliveredBlockNote(channelName: string | undefined, block: string, err: unknown): string {
  const where = channelName ? ` to ${channelName}` : "";
  const why = err === undefined ? "the send timed out and was abandoned" : shortErrorMessage(err);
  if (err instanceof PartialDeliveryError && err.segments.some((seg) => seg.delivered)) {
    const arrived = err.segments.filter((seg) => seg.delivered).map((seg) => excerptOf(seg.text, 80));
    const missing = err.segments.filter((seg) => !seg.delivered).map((seg) => excerptOf(seg.text, 80));
    return `[delivery failed — PARTIALLY delivered] A reply block${where} only partly reached the chat (${why}). `
      + `Arrived: ${arrived.join(", ")}. Not known to have arrived: ${missing.join(", ")}.`;
  }
  const parts = partsSent(err);
  if (parts && parts.sent > 0) {
    return `[delivery failed — PARTIALLY delivered] A reply block${where} was sent in ${parts.total} parts and only the first ${parts.sent} arrived (${why}). `
      + `The rest of ${excerptOf(block)} did NOT arrive.`;
  }
  if (err !== undefined && isNothingSent(err)) {
    return `[delivery failed — NOT delivered] A reply block${where} definitely did not reach the chat (${why}). `
      + `The recipient did NOT receive ${excerptOf(block)}. Do not assume it was seen.`;
  }
  return `[delivery failed — UNKNOWN whether delivered] A reply block${where} may or may not have reached the chat (${why}). `
    + `Not confirmed: ${excerptOf(block)}. Do not assume it was seen, and do not blindly resend it.`;
}

/**
 * Does this turn's own model output reach the chat at all?
 *
 * Independent of the model's cooperation, and of which target shape the turn
 * uses — a turn that must stay silent whatever the model writes says so here,
 * rather than relying on a trailing NO_REPLY that per-block delivery can no
 * longer honour retroactively (earlier blocks have already shipped).
 */
function isSuppressed(delivery: TurnDelivery): delivery is SendTurnDelivery | DeferredSendTurnDelivery {
  return (delivery.kind === "send" || delivery.kind === "deferred-send")
    && delivery.suppressDelivery === true;
}

export interface TurnErrorPolicy {
  /** Which wording pending error notes and user-visible error messages get
   *  (`formatVisibleError`: a reply's, a cron job's, a continuity turn's, or
   *  `bare` with no prefix). */
  visibleError: VisibleErrorKind;
  /** Agent-error RESPONSE handling. "deliver" sends the visible error to the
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
   * Who to tell when an error is kept out of the chat by this policy
   * (`response: "note-only"`, `thrown: "note-only" | "ignore"`) — on any
   * session, the owner's DM included. Errors a policy delivers visibly are
   * never reported, and interrupted turns are not errors. See
   * agent/owner-error-notice.ts.
   */
  ownerNotice?: OwnerNoticeTarget;
  /**
   * Told the short error text of a failure this policy kept out of the chat
   * (the same detail an owner notice would carry). Must not throw.
   */
  onSuppressedError?: (detail: string) => void;
}

/** The parts of an owner notice the spec builder knows (see SuppressedErrorReport). */
export interface OwnerNoticeTarget {
  noticeKey: string;
  /** Where it failed, and what kind of turn it was: both read by the owner. */
  label: OwnerText;
  turnKind: OwnerText;
  rewindable?: boolean;
  /** dm: session whose own chat receives the notice; absent → the owner's
   *  default notification target. */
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
  /** The owner's /rewind stopped this turn (not another interrupt). */
  onRewound?: () => void;
  /** Set once the SDK has taken this turn's prompt (notes included). */
  promptTaken?: boolean;
  /** Set when runWithRetry returned normally (the turn reached its result). */
  completed?: boolean;
  requestId?: string;
  key: string;
  /** Ingress path label for observability (watch feed turn events). */
  source: TurnSource;
  /**
   * Usage-ledger attribution. Fields left out are derived: `source` from the
   * ingress path (see defaultUsageSource), `trigger` from `prompt`.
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
   *  recorded — an unrecorded delivery is invisible to recall_conversation
   *  (#203). */
  transcript: "always" | "on-delivery";
  errors: TurnErrorPolicy;
  /**
   * This turn IS the restatement of a reply that was dropped as a thinking
   * block (see `undeliveredReplyAtTurnEnd`). A restate turn never requests
   * another one, whatever it ends on — one repair per episode, no chain.
   */
  restate?: boolean;
  /**
   * Graceful shutdown ended this turn, and its result is not a real outcome:
   *
   * - `"refused"`: the prompt never reached the model (`SHUTDOWN_NOT_PROCESSED`);
   * - `"interrupted"`: the turn was mid-flight when its live session closed,
   *   and LiveSessionManager resolved it as a bare NO_REPLY — which otherwise
   *   reads as a successful silent turn.
   *
   * The cron scheduler uses it to avoid recording either as a finished run.
   *
   * `selfRestart`: an `"interrupted"` turn whose own Bash call ran the
   * `tomo restart` behind this shutdown (ReplyContext.initiatedRestart).
   */
  onShutdown?: (kind: ShutdownTurnEnd, selfRestart?: { reason?: string }) => void;
  /**
   * The turn ended with no reply text anywhere, and not by the model's choice
   * (EMPTY_REPLY). Nothing was delivered; the turn still returns true, so a
   * caller that records outcomes (cron) uses this to record "empty", not "ok".
   */
  onEmpty?: () => void;
  /**
   * The owner stopped this turn (web Stop → the SDK's interrupt). It settles
   * like a finished turn — what it had already said is delivered and
   * recorded, nothing is reported as an error — and still returns true. But
   * it did NOT finish, so a caller that records outcomes (cron) uses this to
   * record an interruption, never "ok".
   */
  onStopped?: () => void;
  /**
   * The turn was refused before anything reached the model: a group is
   * steering it, and the dm: session could not be reloaded with the shared
   * prompt in time (SharedPromptUnavailableError). When set, this takes the
   * refused turn INSTEAD of the thrown-error policy: the caller keeps it
   * until it can run (agent/deferred-group-turns.ts). The turn returns false.
   */
  onSharedPromptUnavailable?: () => void;
  /**
   * Send `prompt` exactly as given: no pending notes, no memory-change note,
   * no stamp in front of it. For an SDK slash command (a sub-session's
   * `/compact <instructions>`), which only works when it leads the message.
   */
  bare?: boolean;
}

/**
 * The narrow surface the turn pipeline needs from the Agent. Session/router
 * specifics (target resolution, group detection, steering promotion) stay in
 * the spec builders; this interface is only the shared plumbing.
 */
export interface TurnRunnerDeps {
  drainPendingNotes(sessionKey: string): string;
  /** Put drained notes back: the turn they were drained for never ran. */
  restorePendingNotes?(sessionKey: string, drained: string): void;
  /** The turn the notes were drained for has ended: drop them from the
   *  durable store (until now a crash re-delivers them). */
  settlePendingNotes?(sessionKey: string, drained: string): void;
  /** The prompt carrying the notes reached the model but the turn did not
   *  finish normally: put them back, marked as possibly partly answered. */
  restoreInterruptedPendingNotes?(sessionKey: string, drained: string): void;
  /** A memory-change note for the key's live session (never durable: see
   *  LiveSessionManager.takePromptContextNote), put ahead of the notes. */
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
  /** `told` exactly as for the memory note: the turn ran to its normal result. */
  settleMirrorNote?(ticket: MirrorTicket, told: boolean): void;
  runWithRetry(req: RunWithRetryRequest): Promise<string>;
  /** Append an assistant response to the session transcript. */
  appendAssistantTranscript(sessionKey: string, content: string, channelName: string, correlation?: { requestId?: string; turnId?: string; mediaRef?: string }): void;
  /** File an attachment this session delivered on a non-web channel for the web view, under `ref` (Channel.mirrorMedia). */
  mirrorMedia?(sessionKey: string, ref: string, path: string, opts?: { harnessMade?: boolean }): void;
  queuePendingErrorNote(sessionKey: string, visibleError: string): void;
  /** Typing indicator with per-channel start delay (Agent.startTurnTyping). */
  startTurnTyping(channel: Channel, chatId: string, passiveListen?: boolean): StopTyping;
  /** Is `memory/private/` closed to the turn in flight on this session?
   *  (Agent.isPrivateMemoryBarred.) Resolved at send time, not turn start: the
   *  answer changes turn to turn while a group is summoned into a dm: session.
   *  Drives the drop of private `MEDIA:` attachments in the delivery pipeline —
   *  the outbound half of the fence whose inbound half is the PreToolUse guard
   *  in agent/private-memory-guard.ts. */
  isPrivateMemoryBarred(sessionKey: string): boolean;
  /** On a barred turn, must this attachment be dropped? (Agent.isAttachmentBarred.) */
  isAttachmentBarred?(sessionKey: string, path: string): boolean;
  /** Speak a reply into the chat as a voice message (src/voice/reply.ts). Never throws. */
  voiceReply?(target: { channel: Channel; chatId: string; isGroup: boolean }, response: string, options?: { cancelled?: () => boolean }): Promise<string | null>;
  /** Does a voice reply into `target` take the place of the text (`VoiceReplier.aloneIn`)? Unset: never. */
  voiceReplyAlone?(target: { channel: Channel; chatId: string; isGroup: boolean }): boolean;
  /** Is Tomo shutting down (Agent.stop began)? Unset: never. */
  isStopping?(): boolean;
  /** How many times /rewind has suspended `key` (LiveSessionManager.rewindGeneration). Unset: never. */
  rewindGeneration?(key: string): number;
  delivery: DeliveryPipeline;
  /**
   * Pause before the one re-send of a block whose send put nothing on the
   * wire (see `retryableBlockFailure`). Undefined ⇒ the default; tests pass 0.
   */
  blockRetryDelayMs?: number;
  /**
   * Queue a DURABLE note for the session's next turn — one that survives a
   * restart. Used for blocks that did not (fully) reach the chat: the next
   * turn must know, even if the daemon restarts first. Falls back to the
   * in-memory error note when unwired. `ownerOnly`: it quotes a
   * message written in the session's own chat, so on the owner's session it
   * waits for the owner's next turn.
   */
  queueDeliveryFailureNote?(sessionKey: string, note: string, ownerOnly?: boolean): void;
  /**
   * Read-and-clear: did this session drop a non-empty thinking block that no
   * text block followed? True at the end of a turn means the model's last
   * words of that turn never left the process. Undefined ⇒ not wired.
   */
  undeliveredReplyAtTurnEnd?(sessionKey: string): boolean;
  /**
   * Ask for a follow-up turn on the session that restates the dropped reply
   * as text, delivered to `target` (the turn's own delivery target, or
   * undefined when it had none). Fire-and-forget; the runner does not wait.
   */
  requestRestate?(sessionKey: string, target: { channel: Channel; chatId: string } | undefined): void;
  /**
   * An error this turn's policy kept out of the chat, for an owner DM notice
   * (spec.errors.ownerNotice). Fire-and-forget; must not throw.
   */
  reportSuppressedError?(sessionKey: string, target: OwnerNoticeTarget, detail: string): void;
  /** Every turn's outcome, after it ends (ok as returned by runTurn). */
  recordTurnOutcome?(sessionKey: string, ok: boolean): void;
}

/**
 * SDK message provenance for a turn's ingress. A person's channel message is
 * `human` — the SDK fails closed at its strict isHuman() gates when the origin
 * is absent, so a relayed message must say so explicitly. Harness-composed
 * turns (cron, continuity) are not a person typing; none of the SDK's other
 * kinds (`task-notification` is its own background-task surface, `peer` and
 * `coordinator` are session-to-session traffic) describes them, so they go
 * out `unclassified`.
 */
export function originForSource(source: TurnSource): MessageOrigin {
  return source === "user" ? { kind: "human" } : { kind: "unclassified" };
}

const UNANSWERED_EXCERPT_CHARS = 600;

function unansweredNote(prompt: string): string {
  const excerpt = prompt.length > UNANSWERED_EXCERPT_CHARS ? `${prompt.slice(0, UNANSWERED_EXCERPT_CHARS)}…` : prompt;
  return `The turn that was running when this message arrived failed, so it may not have been answered. Answer it now if it still needs one:\n${excerpt}`;
}

/** The ledger source a turn gets when its builder does not name one. */
export function defaultUsageSource(source: TurnSource, key: string): UsageSource {
  switch (source) {
    case "user": return isGroupSessionKey(key) ? "group" : "owner";
    case "cron": return "system";
    default: return "heartbeat";
  }
}

export function usageAttributionFor(spec: Pick<TurnSpec, "source" | "key" | "prompt" | "usage">): UsageAttribution {
  const trigger = spec.usage?.trigger ?? triggerSnippet(spec.prompt);
  return {
    source: spec.usage?.source ?? defaultUsageSource(spec.source, spec.key),
    ...(spec.usage?.jobId ? { jobId: spec.usage.jobId } : {}),
    ...(spec.usage?.jobName ? { jobName: spec.usage.jobName } : {}),
    ...(spec.usage?.taskId ? { taskId: spec.usage.taskId } : {}),
    ...(trigger ? { trigger } : {}),
  };
}

/**
 * Prefix `[<channel> · <weekday> <mm/dd> <hh:mm> <tz>]` onto a prompt, plus a
 * `· sender <mm/dd> <hh:mm> <tz>` segment when the sender keeps a different
 * clock from the host (see `formatInboundStamp` for when it is omitted).
 *
 * The stamp itself is built by `formatInboundStamp` — one formatter shared
 * with the outlet-side guard that spots the model FABRICATING this shape (see
 * src/agent/inbound-markers.ts), so the two cannot drift apart.
 */
export function injectTimestamp(text: string, channelName?: string, senderTimeZone?: string): string {
  return `${formatInboundStamp(channelName, new Date(), senderTimeZone)} ${text}`;
}

/**
 * Shared turn pipeline for all three owned-turn ingress paths (user, cron,
 * continuity): drain pending notes → stamp → query via runWithRetry →
 * classify response → transcript → deliver → stop typing → error handling.
 * Policy differences between the paths live in the TurnSpec, built by the
 * Agent's thin per-path entry points.
 */
export class TurnRunner {
  /**
   * Deliveries under way. A turn's delivery outlives its model run (a voice
   * reply, held blocks released after it), past where LiveSessionManager
   * waits for it: Agent.stop() waits here (`idle`) before the channels go.
   */
  private readonly delivering = new Set<Promise<boolean>>();

  constructor(private readonly deps: TurnRunnerDeps) {}

  /** Settles once every delivery under way has (none started after the call is waited for). */
  async idle(): Promise<void> {
    await Promise.allSettled([...this.delivering]);
  }

  /**
   * Run one turn end to end. Resolves true when the turn ran cleanly, false
   * when it errored — errors are fully handled here (logged, surfaced to the
   * chat where the spec allows), so the boolean is a status report for
   * callers like CronScheduler.markRun. Never rejects.
   */
  async runTurn(spec: TurnSpec): Promise<boolean> {
    const stopTyping: StopTyping = spec.typing
      ? this.deps.startTurnTyping(spec.typing.channel, spec.typing.chatId, spec.typing.passiveListen ?? false)
      : async () => {};

    const startedAt = Date.now();
    watchBus.publish({ type: "turn.start", sessionKey: spec.key, source: spec.source, ...(spec.requestId ? { requestId: spec.requestId } : {}) });
    let ok = false;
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
      // The memory note stays FIRST: a replaced session strips it by prefix.
      const prompt = spec.bare ? spec.prompt : (contextNote?.prefix ?? "") + (mirrorNote?.prefix ?? "") + notes
        + (spec.stampChannelName !== undefined
          ? injectTimestamp(spec.prompt, spec.stampChannelName, spec.stampSenderTimeZone)
          : spec.prompt);

      const delivering = this.runDelivery(spec, prompt, stopTyping, contextNote, spec.bare ? undefined : handoff);
      this.delivering.add(delivering);
      try {
        ok = await delivering;
      } finally {
        this.delivering.delete(delivering);
      }
      return ok;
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
        return ok;
      }
      ok = await this.handleThrownError(spec, err, stopTyping);
      return ok;
    } finally {
      if (!declined) {
        // Notes are consumed only by a turn that took them AND ran to its
        // normal result. Never taken (session build failed, refused for
        // shutdown): back as they were. Taken but not finished (cut short by
        // shutdown, aborted, failed): back, marked as possibly partly
        // answered — they may be the only copy of a message whose inbox
        // record is already done.
        //
        // A turn the owner STOPPED ends with a normal result, so its notes
        // are settled (cleared) — on purpose: Stop is the owner's explicit
        // decision that this turn, recovery note included, needs no further
        // answer.
        if (notes) {
          if (!spec.promptTaken) this.deps.restorePendingNotes?.(spec.key, notes);
          else if (spec.completed && !spec.shutdownInterrupted) this.deps.settlePendingNotes?.(spec.key, notes);
          else this.deps.restoreInterruptedPendingNotes?.(spec.key, notes);
        }
        // Unlike the notes above, a STOPPED turn does not count as told: Stop
        // says this turn needs no further answer, not that the model took in
        // the memory change it carried. Rolled back, it is told again.
        const told = spec.promptTaken === true && spec.completed === true && !spec.shutdownInterrupted
          && !spec.replyContext?.stopped;
        if (contextNote) this.deps.settlePromptContextNote?.(contextNote, told);
        if (mirrorNote) this.deps.settleMirrorNote?.(mirrorNote, told);
        if (handoff.ticket) this.deps.settleHandoff?.(handoff.ticket, told);
        this.deps.recordTurnOutcome?.(spec.key, ok);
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

  private appendTranscript(spec: TurnSpec, content: string, channel: string): void {
    if (spec.joined) return; // The original turn writes the shared reply once.
    if (spec.requestId || spec.replyContext?.webJoined) this.deps.appendAssistantTranscript(spec.key, content, channel,
      { requestId: spec.requestId, turnId: spec.replyContext!.turnId });
    // A non-web turn's attachments were filed for the web view under its turn
    // id (mirrorMedia): the record names it, so the history can find them.
    // Not a turnId: that would make the web group this turn's blocks as one reply.
    else if (spec.replyContext && /MEDIA:|STICKER:/i.test(content)) this.deps.appendAssistantTranscript(spec.key, content, channel, { mediaRef: spec.replyContext.turnId });
    else this.deps.appendAssistantTranscript(spec.key, content, channel);
  }

  /**
   * Run the turn, shipping each completed block as it arrives.
   *
   * Every ingress (user, cron, continuity, background) uses the same sink, so
   * a proactive send, a cron run and an owner reply all reach the channel the
   * same way. What is left for after the turn is only what genuinely needs the
   * whole response: the transcript, the log line, silence and error policy.
   */
  private async runDelivery(
    spec: TurnSpec,
    prompt: string,
    stopTyping: StopTyping,
    contextNote?: PromptContextTicket,
    handoff?: { ticket?: HandoffTicket },
  ): Promise<boolean> {
    const delivery = spec.delivery;
    const reply = delivery.kind === "reply" ? delivery : undefined;

    const channel = delivery.kind === "deferred-send" ? "" : delivery.channel.name;
    spec.replyContext = { turnId: spec.requestId ?? randomUUID(), channel, requestId: spec.requestId,
      interactive: spec.source === "user" && delivery.kind === "reply", usage: usageAttributionFor(spec),
      ...(reply?.voiceReply ? { voice: reply.voiceReply.spoken } : {}) };
    // After the model run, what is left of the turn (a voice reply, held
    // blocks) is no longer stopped by a /rewind or shutdown: it asks this.
    // A rewind drops the held blocks (the conversation no longer has the
    // turn); shutdown records them as not delivered.
    const rewindAtStart = this.deps.rewindGeneration?.(spec.key);
    const cancelled = (): "rewound" | "stopping" | null =>
      rewindAtStart !== undefined && this.deps.rewindGeneration?.(spec.key) !== rewindAtStart ? "rewound"
        : this.deps.isStopping?.() ? "stopping" : null;
    const sink = this.makeBlockSink(spec, cancelled);
    let rawResponse: string;
    try {
      rawResponse = await this.deps.runWithRetry({
        key: spec.key,
        prompt,
        ...(contextNote ? { contextNote } : {}),
        ...(handoff && this.deps.settleHandoff ? {
          onHandoff: (ticket: HandoffTicket) => { handoff.ticket = ticket; },
          ...(spec.transcriptSeqs && spec.transcriptSeqs.length > 0 ? { transcriptSeqs: spec.transcriptSeqs } : {}),
        } : {}),
        origin: originForSource(spec.source),
        silentDelivery: isSuppressed(delivery),
        onBlock: sink.onBlock,
        onBlockAbandoned: sink.onBlockAbandoned,
        onBlockRetract: sink.onBlockRetract,
        // Handed off counts as shipped: the manager must not re-run (or
        // re-send) input the SDK may already be acting on.
        hasShipped: () => spec.joined === true || spec.handedOff === true || sink.hasShipped(),
        replyContext: spec.replyContext,
        ...(spec.requestId && reply?.steer ? { onJoined: (parent: ReplyContext | undefined, echoed: boolean) => {
          spec.joined = true;
          watchBus.publish({ type: "turn.join", sessionKey: spec.key, requestId: spec.requestId!, turnId: parent?.turnId ?? spec.replyContext!.turnId,
            ...(echoed ? { echoed: true } : {}) });
          return parent?.channel !== "web";
        }, onHandedOff: () => {
          spec.handedOff = true;
          watchBus.publish({ type: "turn.handoff", sessionKey: spec.key, requestId: spec.requestId! });
        } } : {}),
        onPromptHandedOff: () => { spec.promptTaken = true; spec.onPromptHandedOff?.(); },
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
      });
    } catch (err) {
      // THE TURN DIED WITH BLOCKS ALREADY ON THE OWNER'S PHONE.
      //
      // `transcript: "always"` records the turn's joined response, once, after
      // runWithRetry SUCCEEDS — so on this path it records nothing at all,
      // while the owner is holding text the transcript has never heard of. The
      // no-retry-after-ship guard (LiveSessionManager) makes that reachable by
      // design: it refuses to re-run a turn that already shipped, and throws.
      // Anything the sink shipped is flushed here, in dispatch order, ahead of
      // the `[error] …` entry the thrown-error path records for the failure
      // itself. ("on-delivery" turns have already recorded theirs as they
      // settled; this only closes out anything still in flight.)
      // Blocks held for a voice reply go out as text: there will be no voice.
      // Not for a turn stopped on purpose (/rewind, /new, a forced
      // compaction): the conversation no longer has it, so they are dropped,
      // neither sent nor recorded nor noted (handleThrownError).
      if (err instanceof TurnInterruptedError) sink.dropHeld();
      else await sink.releaseHeld();
      await this.deliverCutOffReply(spec, sink, err);
      sink.flushBlockTranscript();
      throw err;
    } finally {
      // The turn is over (finished, died, /rewind-interrupted, shut down).
      // A send still in flight past this point belongs to a turn that has
      // moved on, and must never be re-sent.
      sink.end();
    }

    // The turn reached its result (a shutdown cut is told apart by
    // spec.shutdownInterrupted, set during the run). An error-shaped response
    // (`API Error: 429`, overloaded, a usage limit) returns normally too, but
    // the model never handled the turn: its pending notes — a durable-inbox
    // `interrupted` note, an `interrupted-agents` list — must go back, not be
    // settled as consumed.
    spec.completed = !isAgentErrorResponse(rawResponse);

    if (reply?.steer && rawResponse === STEER_MERGED) {
      // Steered message merged into the in-flight turn — that turn's owner
      // records and delivers the combined reply; nothing to deliver here.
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
      }
      await stopTyping({ clear: true });
      return !failed;
    }

    // AN EMPTY REPLY IS SILENT BUT NOT A SUCCESS. The turn ended with no text
    // anywhere and the model did not choose NO_REPLY; from here on it is
    // handled as a NO_REPLY (nothing delivered, NO_REPLY in the transcript),
    // and the caller is told it was empty so cron does not record "ok".
    const empty = rawResponse === EMPTY_REPLY;
    if (empty) spec.onEmpty?.();
    // STOPPED BY THE OWNER IS NOT A FINISHED RUN. The outcome is on this
    // request's own context (set by the session at the result), so it does
    // not depend on that session still existing: a compact reload closes it
    // in the manager's completion bookkeeping, before control returns here.
    if (spec.replyContext?.stopped) {
      log.info({ key: spec.key, source: spec.source }, "turn was stopped by the owner before it finished");
      spec.onStopped?.();
    }

    // The scaffold-leak filter already ran PER BLOCK in renderBlock, as each
    // block shipped — running it here over the joined response would cut every
    // later block at the first leaked marker.
    const response = empty ? "NO_REPLY" : rawResponse;
    // One response log per turn, whatever the ingress and whether or not the
    // response ships (silent and suppressed turns still get a line). The
    // channel label comes from the delivery spec, never from resolveTarget —
    // deferred-send turns must not resolve a target for a response that is
    // about to be suppressed.
    const logChannel = delivery.kind === "deferred-send" ? undefined : delivery.channel.name;
    log.info({ channel: logChannel, session: spec.key }, "Tomo: %s", response);

    // Trailing bare-NO_REPLY line(s) silence the ENTIRE response by design
    // (owner decision 2026-07-08): the agent narrates housekeeping turns and
    // ends with NO_REPLY, and that narration is not for the channel. Only
    // trailing lines are inspected, so prose that merely *mentions* NO_REPLY
    // mid-line still delivers — that's all that remains of the #222
    // protection. The accepted tradeoff: a substantive reply that erroneously
    // ends with a bare NO_REPLY line is eaten whole; the agent's contract is
    // to never end a real reply with the token. `response` (unstripped) still
    // drives the error checks below so they see the model's literal output.
    const { visible: deliverText, hadTrailingNoReply } = stripTrailingNoReply(response);
    const silent = hadTrailingNoReply || deliverText.length === 0 || spec.silentMatcher(deliverText);

    // VOICE ALONE (src/voice/reply.ts): the blocks held for a voice reply are
    // spoken instead of sent when the voice says all of them (`speaksWhole`)
    // and goes out; otherwise they go out as text now, and the voice follows
    // as below. Decided before anything is recorded, so the transcript sees
    // the blocks as they went. A failed voice is not tried a second time.
    let spokenAlone: string | null = null;
    let voiceTried = false;
    if (sink.holdingAny()) {
      const target = reply ? { channel: reply.channel, chatId: reply.chatId, isGroup: false } : undefined;
      const text = target && this.deps.voiceReply && !silent && !isAgentErrorResponse(response) && !spec.replyContext?.stopped
        && spec.replyContext?.voice === true && this.deps.voiceReplyAlone?.(target) ? sink.heldText() : null;
      if (target && text && speaksWhole(text) && cancelled() === null) {
        voiceTried = true;
        spokenAlone = await this.deps.voiceReply!(target, text, { cancelled: () => cancelled() !== null });
      }
      if (spokenAlone) sink.spokeHeld();
      else await sink.releaseHeld();
      // A /rewind came after the model run: the conversation no longer has
      // this turn. Its held text was dropped; nothing more is sent. What
      // already went out (an earlier block) is recorded as it went.
      if (sink.heldCancelled() === "rewound") {
        log.info({ sessionKey: spec.key }, "Turn rewound before its held reply went out; dropped");
        sink.flushBlockTranscript();
        await stopTyping({ clear: true });
        return false;
      }
    }

    // "always" records the model's literal output even when it never ships
    // (user turns keep silent and error text in the transcript); "on-delivery"
    // records only what actually reached the chat (#203).
    //
    // NOT WHEN THE SINK HAS ALREADY RECORDED. `always` turns defer their
    // per-block entries precisely so this line can record the joined response
    // instead — the two are alternatives, never both. Shutdown is the one path
    // that reaches here with both: the sink flushed the blocks the owner
    // actually received, and `response` is the manager's FABRICATED
    // "NO_REPLY". Appending it on top would assert silence for a turn that
    // spoke. Nothing else can flush and then arrive here (the turn-died path
    // rethrows), so this guard only ever bites on shutdown.
    //
    // NOR WHEN A BLOCK FAILED TO SEND. The joined response is the CLEAN text of
    // every block — recording it would claim the failed one was delivered, and
    // recall would later read back something the owner never received. The
    // per-block entries say exactly what landed and mark what did not, so they
    // are recorded instead (the same entries the turn-died path flushes).
    if (spec.transcript === "always" && reply && !sink.recordedAny()) {
      // A block that withheld a private attachment, or failed to send, makes
      // the joined response a false record: record the per-block entries
      // (which mark those pieces) instead.
      // Should that leave nothing (every such block was superseded), the
      // response is recorded after all.
      const recordedPerBlock = (sink.withheldAny() || sink.deliveryFailed()) && sink.flushBlockTranscript();
      if (!recordedPerBlock) this.appendTranscript(spec, response, reply.channel.name);
    }

    // SHUTDOWN REFUSED THIS TURN — the prompt never reached the model.
    //
    // The transcript append above has already recorded the refusal for turns
    // whose policy is to record everything (user turns), which is the whole
    // point of refusing with this marker rather than a bare NO_REPLY: the
    // owner's message must not read back after the restart as one Tomo
    // deliberately declined to answer. Nothing may be DELIVERED for it — the
    // marker is a note to the transcript, not a reply, and the channels are
    // about to stop anyway. `false`: the turn did not run.
    if (response === SHUTDOWN_NOT_PROCESSED) {
      spec.onShutdown?.("refused");
      await stopTyping({ clear: true });
      return false;
    }

    if (isAgentErrorResponse(response)) {
      const visibleError = formatVisibleError(spec.errors.visibleError, response);
      if (!isSafeguardError(response)) this.deps.queuePendingErrorNote(spec.key, formatVisibleError(spec.errors.visibleError, response, "en"));
      if (spec.errors.response === "note-only") {
        if (spec.errors.responseSuppressedLog) {
          log.warn({ sessionKey: spec.key }, spec.errors.responseSuppressedLog);
        }
        this.reportSuppressed(spec, response);
        await stopTyping({ clear: true });
        return false;
      }
      const target = this.resolveSendTarget(delivery);
      if (target) await this.sendError(spec, target, visibleError);
      await stopTyping({ clear: true });
      return false;
    }

    if (isSuppressed(delivery)) {
      if (delivery.suppressedLog) log.info({ sessionKey: spec.key }, delivery.suppressedLog);
      if (delivery.kind === "deferred-send" && !silent) delivery.onSuppressedResponse?.(deliverText);
      await stopTyping({ clear: true });
      return true;
    }

    if (silent) {
      log.info(spec.silentLog ?? "Silent reply (no message sent)");
      await stopTyping({ clear: true });
      // A turn whose only content was a dropped thinking block resolves as a
      // bare NO_REPLY (live-session.ts) and exits HERE — so this is the path
      // the turn-end repair most often has to run from.
      this.maybeRequestRestate(spec, delivery);
      return true;
    }

    // A model turn has already shipped, block by block. What reaches here
    // unhandled is text the sink never sent: no send target resolved while
    // the blocks arrived (tried once more below), or a response that was
    // never handed to onBlock. Errors do not land here: an SDK error result
    // (budget, execution error) rejects as SdkResultError, and an
    // error-shaped response was handled above.
    // The whole response went out in one send below (no block had shipped).
    let fallbackDelivered = false;
    if (!sink.handledAny()) {
      const target = this.resolveSendTarget(delivery);
      if (target) {
        // AFTER THE SEND, NEVER BEFORE — the same rule the per-block sink
        // follows. This used to record the entry first and deliver second, so a
        // channel throw left a CLEAN transcript entry for a message that never
        // arrived, and recall would later read it back as something the owner
        // was told. The error still propagates (the thrown-error path surfaces
        // it); it just no longer leaves a lie behind it.
        try {
          const receipt = await this.deps.delivery.deliverResponse(
            spec.key,
            target.channel,
            target.chatId,
            deliverText,
            spec.silentMatcher,
            {
              ...(reply?.replyToMessageId ? { replyTo: reply.replyToMessageId } : {}),
              blockPrivateMedia: () => this.deps.isPrivateMemoryBarred(spec.key),
              ...(this.deps.isAttachmentBarred ? { attachmentBarred: (p: string) => this.deps.isAttachmentBarred!(spec.key, p) } : {}),
            },
          );
          if (spec.transcript === "on-delivery") {
            this.appendTranscript(spec, deliveredEntry(deliverText, receipt), target.channel.name);
          }
          fallbackDelivered = !receipt;
        } catch (err) {
          if (spec.transcript === "on-delivery") {
            this.appendTranscript(
              spec,
              `${DELIVERY_FAILED_MARKER}${deliverText}`,
              target.channel.name,
            );
          }
          throw err;
        }
      }
    }
    await stopTyping({ clear: true });
    // VOICE IN, VOICE OUT: the reply has shipped as text; now also spoken
    // (unless the voice already went out alone, above).
    // Spoken from what the chat SHOWS, never from the model's raw text: a
    // block refused as error/silent text is not read, a superseded one is
    // not, and the outlet guard's advisory over a fabricated inbound marker
    // is read with the block it marks. Nothing for a stopped turn, nor when a
    // send failed or withheld a piece (the voice would say what the chat
    // does not show).
    // INSIDE THE TURN, ON PURPOSE: this holds the session queue while `say`
    // and the upload run (seconds, usually), so a follow-up waits for it.
    // Detached, the voice could land after the next turn's reply, its MEDIA
    // record would follow the next turn's records in the transcript (which
    // the web history and a runtime hand-off read in order), and a web
    // turn's record and receipt are tied to the request still open here.
    let audio = spokenAlone;
    if (!audio && !voiceTried && reply?.voiceReply && spec.replyContext?.voice === true && this.deps.voiceReply && !spec.replyContext.stopped && !sink.deliveryFailed()) {
      const spoken = sink.handledAny() ? sink.shownText() : (fallbackDelivered ? deliverText : null);
      audio = spoken && cancelled() === null
        ? await this.deps.voiceReply({ channel: reply.channel, chatId: reply.chatId, isGroup: reply.voiceReply.group }, spoken, { cancelled: () => cancelled() !== null })
        : null;
    }
    // Recorded like any attachment this turn sent, so the web history keeps
    // the voice message after the turn settles and on reload (a non-web
    // channel's copy is filed for the web view under the turn first).
    if (reply && audio) {
      // Tomo's own file under data/: filed as harness-made, past the private-path refusal.
      if (reply.channel.name !== "web" && spec.replyContext) this.deps.mirrorMedia?.(spec.key, spec.replyContext.turnId, audio, { harnessMade: true });
      this.appendTranscript(spec, /\s/.test(audio) ? `MEDIA:"${audio}"` : `MEDIA:${audio}`, reply.channel.name);
    }
    this.maybeRequestRestate(spec, delivery);
    return true;
  }

  /**
   * The turn's outbound sink: one completed block in, at most one channel
   * message out, immediately.
   *
   * TRAILING NO_REPLY, DECIDED (2026-08-28). Under end-of-turn delivery a
   * trailing bare `NO_REPLY` suppressed the ENTIRE turn, earlier blocks
   * included. Mid-turn that is not expressible — those blocks are already on
   * the owner's phone, and a sent message cannot be recalled. The alternative
   * was to hold the last block back until `result` so a trailing NO_REPLY
   * could still cancel it; that was rejected because the final block is
   * precisely the one the owner is waiting for, and holding it would reinstate
   * the end-of-turn latency per-block delivery exists to remove — for every turn, to
   * salvage a rare one. It would not even have saved the reported cron repro,
   * where the narration is an EARLIER block than the token.
   *
   * So: a bare-NO_REPLY block suppresses ONLY ITSELF. The invariant that
   * matters (owner decision 2026-07-08) still holds exactly, per block — a
   * block whose trailing line is bare NO_REPLY ships nothing, its MEDIA: and
   * STICKER: attachments included. A whole turn that is only NO_REPLY still
   * sends nothing, because its one block sends nothing.
   *
   * Consequence worth naming: a cron turn that narrates in an early block and
   * ends with NO_REPLY now delivers that early block. Turns that must stay
   * silent whatever the model writes should use `suppressDelivery`, which is
   * honoured here and does not depend on the model's cooperation.
   */
  private makeBlockSink(spec: TurnSpec, cancelled: () => "rewound" | "stopping" | null = () => null): {
    onBlock: (block: string, outgoing?: string) => Promise<void>;
    onBlockAbandoned: () => void;
    onBlockRetract: (block: string, outgoing: string, seq: number) => Promise<void>;
    deliverBlock: (block: string, outgoing?: string) => Promise<boolean>;
    handledAny: () => boolean;
    hasShipped: () => boolean;
    flushBlockTranscript: () => boolean;
    recordedAny: () => boolean;
    withheldAny: () => boolean;
    deliveryFailed: () => boolean;
    shownText: () => string | null;
    holdingAny: () => boolean;
    heldText: () => string | null;
    releaseHeld: () => Promise<void>;
    dropHeld: () => void;
    heldCancelled: () => "rewound" | "stopping" | null;
    spokeHeld: () => void;
    end: () => void;
  } {
    const delivery = spec.delivery;
    const reply = delivery.kind === "reply" ? delivery : undefined;
    const suppressed = isSuppressed(delivery);
    // VOICE ALONE (src/voice/reply.ts). On a private chat's voice turn whose
    // voice reply takes the place of the text, blocks are HELD, not sent:
    // runDelivery decides at the turn's end whether the voice carries them
    // (spokeHeld) or they go out as text after all (releaseHeld), each with
    // its own delivery budget. Decided at the turn's first block: once one is
    // held the rest of the turn is held too (a message steered in that turns
    // the voice off is settled at the end, never by a release mid-turn inside
    // another block's budget), and once one went out as text nothing is held.
    // A shutdown cutting the turn records the held blocks as not delivered
    // (flushBlockTranscript).
    let textReleased = false;
    const holdForVoice = (): boolean => {
      if (textReleased) return false;
      if (handed.some((e) => e.held !== undefined)) return true;
      if (suppressed || !reply?.voiceReply || reply.voiceReply.group || spec.replyContext?.voice !== true) return false;
      return this.deps.voiceReplyAlone?.({ channel: reply.channel, chatId: reply.chatId, isGroup: false }) ?? false;
    };
    // What deliverBlock would send at all (the same checks, in the same order).
    const wouldShip = (block: string): boolean =>
      !suppressed && !isAgentErrorResponse(block) && !endsWithTrailingNoReply(block) && !spec.silentMatcher(block);

    // "This turn's output was the sink's job", not "bytes left the machine" —
    // a block whose MEDIA: path is missing legitimately sends nothing. Set
    // BEFORE the send so a channel failure cannot make the post-turn fallback
    // re-deliver the whole response on top of blocks that already landed.
    let handledAny = false;
    // "A send was ATTEMPTED against the channel" — the irreversible bit. Once
    // true the turn can never be retried from the top, because a retry would
    // regenerate and re-send blocks the owner may already be holding.
    let shipped = false;
    // Resolved lazily, on the first block that actually ships. Continuity
    // turns resolve their target only for a response that speaks, and an
    // unresolvable target must not be reported for a turn that stays silent.
    let sender: BlockSender | undefined;
    let channelName: string | undefined;
    let sendTarget: { channel: Channel; chatId: string } | undefined;
    // Set once runWithRetry has settled — see runDelivery.
    let ended = false;
    // The block whose send is in flight. Delivery is serialized, so there is
    // at most one; named in the note if it is abandoned.
    let inFlightBlock: string | undefined;

    // Entries are appended in DISPATCH order, not settle order: a block takes
    // its slot before its send is attempted and fills it when the send settles,
    // is abandoned, or the turn dies. See block-transcript.ts. `always` turns
    // hold their entries back — they record the joined response after a
    // successful turn, and want these only on the path where that never runs.
    //
    // `recordedAny` is true once a per-block entry has actually reached the
    // transcript (a slot with no resolved channel records nothing). Read by
    // the post-turn `always` append, which must not record a joined response on
    // top of blocks the sink already wrote (see runDelivery).
    let recordedAny = false;
    // Per block that took a transcript slot: a piece WITHHELD by policy, or
    // its send FAILED for good (after its one permitted re-send) or was
    // abandoned. Read by the post-turn `always` append, which must then record
    // the per-block entries instead of the clean joined response. A block a
    // later message SUPERSEDED is out of that response and of those entries,
    // so its outcome no longer counts.
    const outcomes: BlockOutcome[] = [];
    let inFlightOutcome: BlockOutcome | undefined;
    const counts = (pick: (o: BlockOutcome) => boolean): boolean => outcomes.some((o) => !o.superseded && pick(o));
    const transcript = createOrderedBlockTranscript(
      (entry) => {
        if (!channelName) return;
        this.appendTranscript(spec, entry, channelName);
        recordedAny = true;
      },
      { defer: spec.transcript !== "on-delivery" },
    );

    // `block` is the model's words and drives every decision below; `outgoing`
    // is the copy that goes on the wire, which the outlet guard may have
    // prefixed with an advisory. Only `sender.deliver` sees the difference —
    // classification, silence policy and the transcript stay verbatim.
    // True when the block's text went out (a picture or sticker withheld or
    // failed aside); false when it was not sent or failed.
    // `onSlot` is handed the block's transcript slot and outcome once it is reserved (onBlock, for supersedes).
    const deliverBlock = async (
      block: string,
      outgoing: string = block,
      onSlot?: (slot: BlockTranscriptSlot, outcome: BlockOutcome) => void,
      // A held block released after the turn ended (releaseHeld): the turn
      // being over does not make it given up on; only its own budget does.
      afterTurn = false,
    ): Promise<boolean> => {
      if (suppressed) {
        // A silent turn's text goes nowhere, and neither do the pictures and
        // files it names — the model was told to use send_message, but one
        // that wrote MEDIA: here believes it showed them (a heartbeat, a
        // sub-session report, a silent cron run). Say so, once per block, so
        // the next turn does not claim a delivery that never was.
        // (A task speaks through its task_* tools: not noted.)
        if (!isTaskSessionKey(spec.key)) {
          const { mediaPaths, stickerIds } = extractAttachments(block);
          const named = [...mediaPaths, ...stickerIds.filter((id) => /^[/~]/.test(id))];
          if (named.length) this.queueDeliveryNote(spec.key, suppressedAttachmentsNote(named));
        }
        return false;
      }
      // Classified on the model's literal words, then handled once, after the
      // turn, by the spec's error policy — never shipped as if it were a reply.
      if (isAgentErrorResponse(block)) return false;
      // The 2026-07-08 invariant, per block: text and attachments together.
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
            blockPrivateMedia: () => this.deps.isPrivateMemoryBarred(spec.key),
            ...(this.deps.isAttachmentBarred ? { attachmentBarred: (p: string) => this.deps.isAttachmentBarred!(spec.key, p) } : {}),
            // The web outlet files its own; another channel's delivery is mirrored for the web view.
            ...(mirror && mediaRef ? { onMediaShipped: (p: string) => mirror(spec.key, mediaRef, p) } : {}),
          },
        );
      }

      handledAny = true;
      // Set BEFORE the await, not after: an ambiguous send failure (timeout,
      // bridge child death) may already have put this block on the owner's
      // phone. Anything that keys off "did this turn ship" must treat an
      // attempted send as shipped — see LiveSessionManager's no-retry-after-
      // ship rule, where guessing wrong means a duplicate message.
      shipped = true;
      // The slot is taken HERE, before the send — this is the only moment
      // guaranteed to be in model order. Filling it later, whenever the send
      // happens to settle, is what let a fast block B overtake a wedged block A
      // in the transcript.
      const slot = transcript.reserve(block);
      const outcome: BlockOutcome = { failed: false, withheld: false, superseded: false };
      outcomes.push(outcome);
      onSlot?.(slot, outcome);
      inFlightBlock = block;
      inFlightOutcome = outcome;
      let delivered = false;
      try {
        const receipt = await sender.deliver(outgoing);
        if (receipt) outcome.withheld = true;
        // Sent, even with a piece withheld by policy (a private attachment):
        // its text went out.
        delivered = true;
        // Every delivered message must be recorded, or it is invisible to
        // recall_conversation (#203). "always" records the turn's literal
        // response instead, once, after the turn.
        //
        // Recorded AFTER the send resolves, never before. Writing on intent
        // made the transcript claim deliveries that never happened: in an
        // A-succeeds / B-throws turn the owner had only A on his phone while
        // the transcript showed both, so recall_conversation would later
        // "remember" telling him something he never received.
        //
        // A piece WITHHELD by policy (a private attachment on a barred turn)
        // is recorded marked, like one that failed: it did not reach anyone.
        slot.settle(deliveredEntry(block, receipt));
      } catch (err) {
        // KNOWN LIMITATION — ambiguous-failure reordering. A throw here is
        // swallowed so a dead channel cannot abort a turn that is still doing
        // useful work; the turn continues and the NEXT block ships normally.
        // But an iMessage send that fails ambiguously (timeout, bridge child
        // death — see channels/imessage-imsg.ts, the `ImsgRpcResponseError`
        // discrimination around the rich-send fallback) may ALREADY have
        // dispatched. If block A times out and block B then sends cleanly, a
        // late-arriving A can land on the phone AFTER B — the owner reads them
        // out of model order. Only the channel can fix this properly (an
        // idempotent send with a dispatch receipt); until then we prefer a
        // possibly-reordered pair over a turn that dies on one bad send.
        //
        // ONE RE-SEND, AND ONLY WHEN THE CHANNEL SAYS NOTHING WENT OUT. The
        // first provider call was refused (Telegram 429, chat briefly
        // unavailable) with nothing before it, so trying again cannot
        // duplicate. Ambiguous and partial failures are never re-sent.
        //
        // AND NEVER FOR A BLOCK THE TURN HAS GIVEN UP ON. A send that outlived
        // its delivery budget was abandoned (its slot closed out, its note
        // queued) and the turn moved on — or the turn has since ended, been
        // /rewind-ed or shut down. Re-sending then would deliver a stale reply
        // after the conversation has continued. Checked before AND after the
        // back-off, since either can happen while we wait.
        const givenUp = (): boolean => (ended && !afterTurn) || !slot.isOpen() || (afterTurn && cancelled() !== null);
        let failure: unknown = err;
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
              const retryReceipt = await sender.deliver(outgoing);
              if (retryReceipt) outcome.withheld = true;
              slot.settle(deliveredEntry(block, retryReceipt));
              return true;
            } catch (retryErr) {
              failure = retryErr;
            }
          }
        }
        // An abandoned block already has its entry and its note.
        if (!slot.isOpen()) return false;
        log.error({ err: failure, sessionKey: spec.key }, "Block delivery failed");
        outcome.failed = true;
        // The next turn must know: without this the model carries on as if the
        // owner had read the block, and nothing else tells it otherwise.
        // Durable — it must survive a restart before that next turn.
        this.queueDeliveryNote(spec.key, undeliveredBlockNote(channelName, block, failure));
        // Still recorded, but MARKED. Dropping it would lose the fact that the
        // turn composed this text at all; recording it clean would assert a
        // delivery that did not happen. The marker is also the honest answer
        // for an ambiguous failure, which may or may not have landed. A no-op
        // if the block was already abandoned for blowing its delivery budget —
        // that outcome was recorded, in order, when we gave up on it.
        // A block that withheld a private piece AND failed another still
        // withheld it: the joined response must not be recorded either way.
        if (failure instanceof PartialDeliveryError && failure.withheld) outcome.withheld = true;
        slot.settle(failedDeliveryEntry(block, failure));
        // Its text went out even though another piece (a picture, a sticker) failed.
        if (failure instanceof PartialDeliveryError) delivered = failure.segments.some((s) => s.delivered && s.caption === true);
      }
      return delivered;
    };
    // Every block handed over, in order (onBlockRetract's `seq`): its wire
    // text, and whether it went out whole and is still shown.
    // `slot` and `outcome` are its transcript place and send outcome, when it took one.
    // `held`: the model's words of a block held for a voice reply, not sent yet.
    type Handed = { outgoing: string; shown: boolean; slot?: BlockTranscriptSlot; outcome?: BlockOutcome; held?: string };
    const handed: Handed[] = [];
    // An abandoned block (blew its delivery budget) is not known to have
    // landed either: same honesty rule as a send that threw.
    const onBlockAbandoned = (): void => {
      if (inFlightOutcome) inFlightOutcome.failed = true;
      this.queueDeliveryNote(spec.key, undeliveredBlockNote(channelName, inFlightBlock ?? "", undefined));
      transcript.abandonOldest();
    };
    // The held blocks go out as text, in order, after the turn, each bounded
    // like any block's delivery (LiveSession bounds the ones it hands over
    // itself); one given up on is never re-sent (its slot is closed).
    const releaseHeld = async (): Promise<void> => {
      textReleased = true;
      for (const entry of handed) {
        const block = entry.held;
        if (block === undefined) continue;
        // Checked before each block: a rewind or shutdown can come while an
        // earlier one is being sent (or the voice was being made).
        const why = cancelled();
        if (why === "rewound") { dropHeld(); heldCancelled = why; return; }
        if (why === "stopping") { recordHeldUndelivered(); heldCancelled = why; return; }
        delete entry.held;
        try {
          await withDeliveryTimeout(
            deliverBlock(block, entry.outgoing, (slot, outcome) => { entry.slot = slot; entry.outcome = outcome; }, true).then((ok) => { entry.shown = ok; }),
            DELIVERY_TIMEOUT_MS, `Held block delivery timed out after ${DELIVERY_TIMEOUT_MS / 1000}s`);
        } catch (timeout) {
          log.warn({ err: timeout, sessionKey: spec.key }, "Gave up on delivering a held block");
          onBlockAbandoned();
        }
      }
    };
    // Shutdown cut the turn with blocks still held (the channels are going
    // down; nothing is sent now): each is recorded as NOT delivered, and the
    // next turn told, durably, so it can say it again. Never left out, which
    // would let the turn be recorded as a bare NO_REPLY.
    const recordHeldUndelivered = (): void => {
      for (const entry of handed) {
        const block = entry.held;
        if (block === undefined) continue;
        delete entry.held;
        if (!wouldShip(block)) continue;
        // The sink's job, done: the post-turn fallback must not send it whole.
        handledAny = true;
        if (!channelName) {
          const target = this.resolveSendTarget(delivery);
          if (!target) continue;
          sendTarget = target;
          channelName = target.channel.name;
        }
        const err = markNothingSent(new Error("Tomo was shutting down before it was sent"));
        const slot = transcript.reserve(block);
        const outcome: BlockOutcome = { failed: true, withheld: false, superseded: false };
        outcomes.push(outcome);
        entry.slot = slot;
        entry.outcome = outcome;
        slot.settle(failedDeliveryEntry(block, err));
        // A held block is always a private chat's reply (never a group's):
        // its note waits for the owner's own next turn, not a summoned group's.
        if (this.deps.queueDeliveryFailureNote) this.deps.queueDeliveryFailureNote(spec.key, undeliveredBlockNote(channelName, block, err), true);
        else this.deps.queuePendingErrorNote(spec.key, undeliveredBlockNote(channelName, block, err));
      }
    };
    const dropHeld = (): void => {
      for (const entry of handed) delete entry.held;
    };
    // Why releaseHeld stopped short, if it did.
    let heldCancelled: "rewound" | "stopping" | null = null;
    const onBlock = async (block: string, outgoing: string = block): Promise<void> => {
      const entry: Handed = { outgoing, shown: false };
      handed.push(entry);
      if (holdForVoice()) {
        entry.held = block;
        // One that would go out counts as shipped: a re-run of the turn would
        // hand it over again. A silent or error one never goes out.
        if (wouldShip(block)) shipped = true;
        return;
      }
      textReleased = true;
      entry.shown = await deliverBlock(block, outgoing, (slot, outcome) => { entry.slot = slot; entry.outcome = outcome; });
    };
    // Only the web view can take a message back quietly; iMessage would show
    // "unsent" and Telegram's bot messages stay as they are, so those keep it.
    // Which one: the same text may have gone out more than once, so it is
    // named by how many still-shown copies came before it.
    //
    // A superseded block also leaves an `always` transcript, whether or not the
    // channel could take it back (owner decision 12/12, LiveSession
    // dropSuperseded): its entry is held until the turn's end, and a turn
    // that then fails (or had a send fail) writes the held entries instead of
    // the joined response — which no longer has it. An `on-delivery` entry is
    // already written and stays.
    const onBlockRetract = async (_block: string, outgoing: string, seq: number): Promise<void> => {
      const entry = handed[seq];
      if (!entry || entry.outgoing !== outgoing) return;
      // Never sent: dropping it is all there is to do.
      if (entry.held !== undefined) {
        delete entry.held;
        return;
      }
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
      deliverBlock,
      onBlockAbandoned,
      handledAny: () => handledAny,
      hasShipped: () => shipped,
      // Shared by BOTH paths on which the post-turn recording never runs: the
      // turn threw, and shutdown converting its rejection into a bare
      // NO_REPLY. Filled slots are appended in order; still-open ones are
      // closed with the failure marker.
      flushBlockTranscript: () => { recordHeldUndelivered(); transcript.flushAll(); return recordedAny; },
      recordedAny: () => recordedAny,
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
      holdingAny: () => handed.some((e) => e.held !== undefined),
      // The wire copy of the held blocks that would go out, joined: what the voice says.
      heldText: () => {
        const shipping = handed.filter((e) => e.held !== undefined && wouldShip(e.held));
        return shipping.length ? shipping.map((e) => e.outgoing).join("\n\n") : null;
      },
      releaseHeld,
      dropHeld,
      heldCancelled: () => heldCancelled,
      // The voice said the held blocks: recorded as delivered (the transcript
      // and the web history keep the text), never sent as text.
      spokeHeld: () => {
        textReleased = true;
        for (const entry of handed) {
          const block = entry.held;
          if (block === undefined) continue;
          delete entry.held;
          if (!wouldShip(block)) continue;
          if (!channelName) {
            const target = this.resolveSendTarget(delivery);
            if (!target) continue;
            sendTarget = target;
            channelName = target.channel.name;
          }
          handledAny = true;
          const slot = transcript.reserve(block);
          const outcome: BlockOutcome = { failed: false, withheld: false, superseded: false };
          outcomes.push(outcome);
          entry.slot = slot;
          entry.outcome = outcome;
          slot.settle(deliveredEntry(block, undefined));
        }
      },
      end: () => { ended = true; },
    };
  }

  /** Durable when the host wires it (survives a restart), else in-memory. */
  private queueDeliveryNote(sessionKey: string, note: string): void {
    if (this.deps.queueDeliveryFailureNote) this.deps.queueDeliveryFailureNote(sessionKey, note);
    else this.deps.queuePendingErrorNote(sessionKey, note);
  }

  private async handleThrownError(spec: TurnSpec, err: unknown, stopTyping: StopTyping): Promise<boolean> {
    // Stopped on purpose by /rewind or /new, whose own reply tells the owner. No error
    // message, and no pending error note: the next turn runs on the rewound
    // (or a new) conversation, which must not hear about the turn it no longer contains.
    if (err instanceof TurnInterruptedError) {
      log.info({ sessionKey: spec.key, source: spec.source }, "Turn stopped on purpose; nothing further delivered for it");
      await stopTyping({ clear: true });
      return false;
    }
    log.error({ err, sessionKey: spec.key }, spec.errors.thrownLogMessage);

    // This text is SHOWN — in the chat (`[error] …`, a group's included) or in
    // an owner notice — so it is the short message only: never stderr or RPC
    // payloads (those are in the log line above), never "[object Object]".
    const detail = shortErrorMessage(err);
    if (spec.errors.thrown === "ignore") {
      this.reportSuppressed(spec, detail);
      await stopTyping({ clear: true });
      return false;
    }

    const visibleError = formatVisibleError(spec.errors.visibleError, detail);
    if (!isSafeguardError(detail)) this.deps.queuePendingErrorNote(spec.key, formatVisibleError(spec.errors.visibleError, detail, "en"));

    if (spec.errors.thrown === "note-only") {
      if (spec.errors.thrownSuppressedLog) {
        log.warn({ sessionKey: spec.key }, spec.errors.thrownSuppressedLog);
      }
      this.reportSuppressed(spec, detail);
      await stopTyping({ clear: true });
      return false;
    }

    const target = this.resolveSendTarget(spec.delivery);
    // Already in the chat, under the reply it cut short (deliverCutOffReply):
    // only its transcript entry is left to write.
    const turnId = spec.replyContext?.turnId;
    const shownWith = err instanceof SdkResultError && turnId ? cutOffErrorShown.get(err)?.get(turnId) : undefined;
    try {
      if (shownWith !== undefined) {
        if (target) this.appendTranscript(spec, shownWith, target.channel.name);
      } else if (target && await this.sendError(spec, target, visibleError)) {
        // A delivered message must be recorded, whatever it says (#203). This
        // is also the entry that follows the turn's already-shipped blocks on a
        // turn that died mid-delivery, so recall reads back what the owner
        // actually saw: the blocks, then the failure.
        this.appendTranscript(spec, visibleError, target.channel.name);
      }
    } finally {
      await stopTyping({ clear: true });
    }
    return false;
  }

  /**
   * A failed turn whose last reply was cut short (SdkResultError.partialReply,
   * held back by LiveSession): the reply goes out now through the turn's own
   * sink (outlet rules, attachments, transcript slot), and when the error
   * itself is for the chat it rides in the same message, so the owner gets
   * one message, not the half reply and then the error. Marked on the error
   * (`errorShownWith`) so handleThrownError does not send it again.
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
    // STICKER: tags; it went out as plain text before, so any tag in it (an
    // API error quoting a path) is defused here and never sends a file.
    const visibleError = withError ? defuseAttachmentTags(formatVisibleError(spec.errors.visibleError, shortErrorMessage(err))) : undefined;
    // Joined only where it makes ONE message: a text-only reply that fits a
    // single message on every channel. One that names a picture or sticker (or
    // holds a tag cut part-way through its path; a bare trailing tag was
    // already dropped with the mark) or one long enough to be split goes out
    // in pieces, and the error riding one of them would be lost or doubled
    // when another piece fails or hangs. Nor may the joined text end on a bare
    // NO_REPLY line, which would silence the reply too. Otherwise the error
    // goes out on its own (handleThrownError).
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
    // KNOWN LIMITATION, chosen: a joined send that fails AMBIGUOUSLY (a
    // timeout, a reset before the provider answered) may have landed, error
    // and all, yet counts as not delivered, so the error goes out again on its
    // own. A second copy of an error beats an owner who never learns the turn
    // failed; the reply itself is never re-sent.
    if (delivered && visibleError && together) {
      const shown = cutOffErrorShown.get(err) ?? new Map<string, string>();
      shown.set(turnId, visibleError);
      cutOffErrorShown.set(err, shown);
    }
  }

  /**
   * Send a turn's error text; true once it went out. A failed send is logged
   * and ends there: the error is already queued as a note for the next turn,
   * and throwing would report the send's own failure in its place.
   */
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
  private reportSuppressed(spec: TurnSpec, detail: string): void {
    try {
      spec.errors.onSuppressedError?.(detail);
    } catch (err) {
      log.warn({ err, sessionKey: spec.key }, "Suppressed-error hook failed");
    }
    const target = spec.errors.ownerNotice;
    if (!target || !this.deps.reportSuppressedError) return;
    try {
      this.deps.reportSuppressedError(spec.key, target, detail);
    } catch (err) {
      log.warn({ err, sessionKey: spec.key }, "Owner error notice failed");
    }
  }

  /**
   * The turn-end half of the dropped-reply repair. The mid-turn half is a
   * PostToolBatch hook (sdk-options): a block dropped BEFORE a tool call is
   * repaired on the next request. A block dropped with no tool call after it
   * — the turn simply ended on it — reaches the end of the turn with the
   * session's flag still set, and the only way to repair it is a new turn.
   * Called from the two completion paths a dropped block can end on (silent,
   * and delivered-then-dropped); not from suppressed or steer-merged turns,
   * whose output was never going to reach the chat from here. Never from a
   * restate turn itself: one repair per episode.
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
