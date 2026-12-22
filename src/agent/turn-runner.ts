import { randomUUID } from "node:crypto";
import type { ReplyContext, SendOptions, TurnRequest } from "./turn-request.js";
import type { HandoffTicket } from "./session-links.js";
import type { PromptContextTicket } from "./live-session-manager-deps.js";
import type { Channel, IncomingMessage, StopTyping } from "../channels/types.js";
import { log } from "../logger.js";
import { shortErrorMessage } from "../error-text.js";
import { watchBus } from "../watch/bus.js";
import type { TurnSource } from "../watch/protocol.js";
import { triggerSnippet, type UsageAttribution, type UsageSource } from "../usage/ledger.js";
import { isGroupSessionKey, isTaskSessionKey } from "../sessions/keys.js";
import type { MessageOrigin } from "../runtime/session.js";
import { EMPTY_REPLY, STEER_MERGED, TurnInterruptedError } from "./sdk-result.js";
import { SdkResultError, SharedPromptUnavailableError, SteerDeclinedError } from "./sdk-result.js";
import { defuseAttachmentTags, endsWithTrailingNoReply, extractAttachments, hasAttachmentTag, stripTrailingNoReply } from "./text-utils.js";
import { attachmentRefusalReason } from "./private-memory-guard.js";
import { type BlockSender, DeliveryPipeline, PartialDeliveryError, isAgentErrorResponse, deliveredEntry, failedDeliveryEntry } from "./delivery-pipeline.js";
import { isNothingSent, partsSent } from "../channels/types.js";
import { type BlockTranscriptSlot, createOrderedBlockTranscript, DELIVERY_FAILED_MARKER, NOT_DELIVERED_MARKER, SHUTDOWN_NOT_PROCESSED } from "./block-transcript.js";
import { formatInboundStamp } from "./inbound-markers.js";
import { Doorbell } from "./doorbell.js";
import type { OwnerText } from "../i18n/index.js";
import { formatVisibleError, isSafeguardError, type VisibleErrorKind } from "./api-errors.js";
import { sleep } from "../sleep.js";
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
  /** See MessageRequest.onPromptHandedOff. May fire once per attempt. */
  onPromptHandedOff?: () => void;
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
  onBlock?: (block: string, outgoing?: string) => Promise<void>;
  /** The block last handed to `onBlock` was given up on (LiveSession's
   *  TurnRequest.onBlockAbandoned). Closes that block's transcript slot in
   *  order, so a late-settling send cannot reorder the transcript. */
  onBlockAbandoned?: () => void;
  /** A block handed to `onBlock` was superseded by the SDK: take it back where
   *  the channel can (LiveSession's TurnRequest.onBlockRetract). */
  onBlockRetract?: (block: string, outgoing: string, seq: number) => Promise<void>;
  /** True once `onBlock` attempted a send: a turn that shipped is never re-run on a session error. */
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

/** Default pause before re-sending a block the channel says never went out. */
const DEFAULT_BLOCK_RETRY_DELAY_MS = 1_000;
/** Ceiling on a provider-requested back-off (Telegram 429 `retry_after`). The
 *  re-send runs inside the block's 60s delivery budget. */
const MAX_BLOCK_RETRY_DELAY_MS = 10_000;

/**
 * Is a failed block safe to send once more? Only when the channel says nothing
 * went out (`isNothingSent`): "definite" is not enough, chunk 1 of a long text
 * may be on the phone when chunk 2 is refused.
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

/** The note for attachments named in a turn whose output is never delivered (a heartbeat, a sub-session report; `strict`: a strict-delivery group's reply). */
function suppressedAttachmentsNote(paths: readonly string[], strict = false): string {
  const shown = paths.slice(0, 5).map((path) => excerptOf(path, 120)).join(", ") + (paths.length > 5 ? `, and ${paths.length - 5} more` : "");
  return `[not delivered] ${strict ? "Your reply in a strict-delivery chat" : "A background turn's reply"} named ${paths.length === 1 ? "an attachment" : `${paths.length} attachments`} (${shown}), `
    + `but that turn's text is never delivered, so nobody received ${paths.length === 1 ? "it" : "them"}. To show ${paths.length === 1 ? "it" : "them"}, send with send_message.`;
}

/** The next turn's note for attachments a block named that the turn's audience may not read: dropped before the send, the rest delivered. */
function withheldAttachmentsNote(paths: readonly string[]): string {
  const shown = paths.slice(0, 5).map((path) => excerptOf(path, 120)).join(", ") + (paths.length > 5 ? `, and ${paths.length - 5} more` : "");
  return `[not delivered] Your reply named ${paths.length === 1 ? "an attachment" : `${paths.length} attachments`} (${shown}) that this turn's audience may not read `
    + `(${attachmentRefusalReason(paths)}), so ${paths.length === 1 ? "it was" : "they were"} not sent; the rest of the message was.`;
}

/** How one block's send went, for the post-turn `always` append (makeBlockSink). */
interface BlockOutcome {
  failed: boolean;
  withheld: boolean;
  /** A later message superseded it: out of the response and the held entries. */
  superseded: boolean;
}

/**
 * The next turn's note for a block that did not (fully) arrive: NOT delivered
 * (the channel vouched nothing went out), PARTIALLY (the landed pieces named),
 * or UNKNOWN (timeout, dead bridge, abandoned).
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
  /** The model run that holds the prompt, start and end (agent/model-holds.ts). */
  onModelHolds?: SendOptions["onModelHolds"];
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
  /** The owner stopped this turn: settled like a finished one, but cron records an interruption. */
  onStopped?: () => void;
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
  /** The turn the notes were drained for has ended: drop them from the
   *  durable store (until now a crash re-delivers them). */
  settlePendingNotes?(sessionKey: string, drained: string): void;
  /** The prompt carrying the notes reached the model but the turn did not
   *  finish normally: put them back, marked as possibly partly answered. */
  restoreInterruptedPendingNotes?(sessionKey: string, drained: string): void;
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
  /** `told` exactly as for the memory note: the turn ran to its normal result. */
  settleMirrorNote?(ticket: MirrorTicket, told: boolean): void;
  runWithRetry(req: RunWithRetryRequest): Promise<string>;
  /** Append an assistant response to the session transcript. */
  appendAssistantTranscript(sessionKey: string, content: string, channelName: string, correlation?: { requestId?: string; turnId?: string; mediaRef?: string }): void;
  /** File an attachment this session delivered on a non-web channel for the web view, under `ref` (Channel.mirrorMedia). */
  mirrorMedia?(sessionKey: string, ref: string, path: string, opts?: { harnessMade?: boolean }): void;
  queuePendingErrorNote(sessionKey: string, visibleError: string): void;
  /** Typing indicator with per-channel start delay (DeliveryRouting.startTurnTyping). */
  startTurnTyping(channel: Channel, chatId: string, passiveListen?: boolean): StopTyping;
  /** Is `memory/private/` closed to the turn in flight (SessionAccess.isPrivateMemoryBarred)? Read at send
   *  time: it changes turn to turn while a group is summoned. Drops private `MEDIA:` attachments. */
  isPrivateMemoryBarred(sessionKey: string): boolean;
  /** On a barred turn, must this attachment be dropped? (SessionAccess.isAttachmentBarred.) */
  isAttachmentBarred?(sessionKey: string, path: string): boolean;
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
  /** Read-and-clear: did the session drop a thinking block no text followed (the turn's last words never left)? */
  undeliveredReplyAtTurnEnd?(sessionKey: string): boolean;
  /** Ask for a follow-up turn restating the dropped reply as text, to `target`. Fire-and-forget. */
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
 * SDK provenance for a turn's ingress. A person's message is `human` (the SDK
 * fails closed without an origin); harness turns fit none of the SDK's other
 * kinds, so they go `unclassified`.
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
function defaultUsageSource(source: TurnSource, key: string): UsageSource {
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
 * Prefix the inbound stamp (`formatInboundStamp`, which the fabricated-marker
 * guard tests against, inbound-markers.ts) onto a prompt.
 */
export function injectTimestamp(text: string, channelName?: string, senderTimeZone?: string): string {
  return `${formatInboundStamp(channelName, new Date(), senderTimeZone)} ${text}`;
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

  /** Is a turn a person's message started (`source: "user"`) in flight on `key` right now? */
  hasUserTurnInFlight(key: string): boolean {
    for (const spec of this.running.get(key) ?? []) if (spec.source === "user") return true;
    return false;
  }

  /** Run one turn end to end: true when it ran cleanly. Errors are handled here; never rejects. */
  async runTurn(spec: TurnSpec): Promise<boolean> {
    const stopTyping: StopTyping = spec.typing
      ? this.deps.startTurnTyping(spec.typing.channel, spec.typing.chatId, spec.typing.passiveListen ?? false)
      : async () => {};

    const startedAt = Date.now();
    const inFlight = this.running.get(spec.key) ?? new Set<TurnSpec>();
    inFlight.add(spec);
    this.running.set(spec.key, inFlight);
    const endUnsent = spec.source === "user" ? undefined : this.deps.beginUnsentTurn?.(spec.key);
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
      // The memory note stays first: a replaced session strips it by prefix.
      const prompt = spec.bare ? spec.prompt : (contextNote?.prefix ?? "") + (mirrorNote?.prefix ?? "") + notes
        + (spec.stampChannelName !== undefined
          ? injectTimestamp(spec.prompt, spec.stampChannelName, spec.stampSenderTimeZone)
          : spec.prompt);

      ok = await this.runDelivery(spec, prompt, stopTyping, contextNote, spec.bare ? undefined : handoff);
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
      endUnsent?.();
      inFlight.delete(spec);
      if (inFlight.size === 0 && this.running.get(spec.key) === inFlight) this.running.delete(spec.key);
      if (!declined) {
        // Notes are consumed only by a turn that took them and reached its
        // normal result; otherwise back, marked possibly answered if taken
        // (they may be the only copy of a message). A stopped turn settles them:
        // Stop says it needs no further answer.
        if (notes) {
          if (!spec.promptTaken) this.deps.restorePendingNotes?.(spec.key, notes);
          else if (spec.completed && !spec.shutdownInterrupted) this.deps.settlePendingNotes?.(spec.key, notes);
          else this.deps.restoreInterruptedPendingNotes?.(spec.key, notes);
        }
        // Unlike the notes above, a stopped turn does not count as told: Stop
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
   * Run the turn, shipping each completed block as it arrives; every ingress
   * uses the same sink. After it: only transcript, log, silence and errors.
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
    const sink = this.makeBlockSink(spec);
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
        onPromptHandedOff: () => { spec.promptTaken = true; spec.onPromptHandedOff?.(); }, onModelHolds: spec.onModelHolds,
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

    if (reply?.steer && rawResponse === STEER_MERGED) {
      // Merged into the in-flight turn, whose owner records and delivers the
      // combined reply.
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

    // An empty reply is silent but not a success (EMPTY_REPLY): handled as a
    // NO_REPLY from here on, and the caller is told so cron does not record "ok".
    const empty = rawResponse === EMPTY_REPLY;
    if (empty) spec.onEmpty?.();
    // Stopped by the owner is not a finished run (see ReplyContext.stopped).
    if (spec.replyContext?.stopped) {
      log.info({ key: spec.key, source: spec.source }, "turn was stopped by the owner before it finished");
      spec.onStopped?.();
    }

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

    // Trailing bare NO_REPLY lines silence the whole response (narrated
    // housekeeping); one mid-line does not. A real reply ending that way is
    // lost, accepted. `response` stays unstripped for the error checks.
    const { visible: deliverText, hadTrailingNoReply } = stripTrailingNoReply(response);
    const silent = hadTrailingNoReply || deliverText.length === 0 || spec.silentMatcher(deliverText);

    // "always" records the literal output, shipped or not; "on-delivery" only
    // what reached the chat. Not when the sink already recorded (shutdown):
    // `response` would be the manager's fabricated NO_REPLY.
    if (spec.transcript === "always" && reply && !sink.recordedAny()) {
      // A withheld or failed piece makes the clean joined response a false
      // record: the marked per-block entries go in instead, unless none is left.
      const recordedPerBlock = (sink.withheldAny() || sink.deliveryFailed()) && sink.flushBlockTranscript();
      // A trailing NO_REPLY block shipped nothing; recording it after blocks
      // that did would show the token as text in the web history.
      const recorded = hadTrailingNoReply && deliverText && sink.handledAny() ? deliverText : response;
      // Text a strict-delivery turn wrote was never sent: recorded as such, its
      // tags defused so no history takes them for attachments that went out.
      // Whatever the turn ended on: notes before a NO_REPLY were not said either.
      const unsentText = isSuppressed(delivery) && deliverText.length > 0 && !spec.silentMatcher(deliverText)
        && response !== SHUTDOWN_NOT_PROCESSED && !isAgentErrorResponse(response);
      if (!recordedPerBlock) this.appendTranscript(spec, unsentText ? `${NOT_DELIVERED_MARKER}${defuseAttachmentTags(deliverText)}` : recorded, reply.channel.name);
    }
    // The blocks that went out as voice (makeBlockSink): their audio, after the text.
    this.recordSpokenBlocks(spec, sink.spokenAudio());

    // Refused for shutdown: the marker above keeps the message from reading as
    // declined after the restart. Nothing delivered; false: it did not run.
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
      // Routed to the app (agent/doorbell.ts), the error is only seen once it
      // is recorded there; a chat shows it as sent, as before.
      if (target && await this.sendError(spec, target, visibleError) && Doorbell.isRouted(target.channel)) {
        this.appendTranscript(spec, visibleError, target.channel.name);
      }
      await stopTyping({ clear: true });
      return false;
    }

    if (isSuppressed(delivery)) {
      if (delivery.suppressedLog) log.info({ sessionKey: spec.key }, delivery.suppressedLog);
      if (!silent) delivery.onSuppressedResponse?.(deliverText);
      await stopTyping({ clear: true });
      return true;
    }

    if (silent) {
      log.info(spec.silentLog ?? "Silent reply (no message sent)");
      await stopTyping({ clear: true });
      // A turn whose only content was a dropped thinking block resolves as a
      // bare NO_REPLY (live-session.ts) and exits here, so this is the path
      // the turn-end repair most often runs from.
      this.maybeRequestRestate(spec, delivery);
      return true;
    }

    // Blocks already shipped; what lands here the sink never sent (no target
    // when they arrived, retried below, or never handed to onBlock).
    // True when the whole response went out in the one send below.
    let fallbackDelivered = false;
    if (!sink.handledAny()) {
      const target = this.resolveSendTarget(delivery);
      if (target) {
        // Recorded after the send, never before (the per-block sink's rule):
        // recorded first, a channel throw would leave a clean transcript entry
        // for a message that never arrived, which recall would read back as
        // something the owner was told. The error still propagates.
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
    // The spoken reply follows the text, made from what the chat shows (not
    // raw model text); nothing for a stopped turn or a failed or withheld send.
    // Inside the turn, holding the queue: detached, the voice and its record
    // could land after the next turn's. Not where voice replaced the text.
    if (reply?.voiceReply && spec.replyContext?.voice === true && this.deps.voiceReply && !spec.replyContext.stopped && !sink.deliveryFailed()
      && !sink.spokenAudio().length
      && !(!reply.voiceReply.group && this.deps.voiceReplyAlone?.({ channel: reply.channel, chatId: reply.chatId, isGroup: false }))) {
      const spoken = sink.handledAny() ? sink.shownText() : (fallbackDelivered ? deliverText : null);
      const audio = spoken ? await this.deps.voiceReply({ channel: reply.channel, chatId: reply.chatId, isGroup: reply.voiceReply.group }, spoken) : null;
      if (audio) this.recordSpokenBlocks(spec, [audio]);
    }
    this.maybeRequestRestate(spec, delivery);
    return true;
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
  private makeBlockSink(spec: TurnSpec): {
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
    spokenAudio: () => readonly string[];
    end: () => void;
  } {
    const delivery = spec.delivery;
    const reply = delivery.kind === "reply" ? delivery : undefined;
    const suppressed = isSuppressed(delivery);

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
    const counts = (pick: (o: BlockOutcome) => boolean): boolean => outcomes.some((o) => !o.superseded && pick(o));
    const transcript = createOrderedBlockTranscript(
      (entry) => {
        if (!channelName) return;
        this.appendTranscript(spec, entry, channelName);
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
    ): Promise<boolean> => {
      if (suppressed) {
        // A silent turn's MEDIA: goes nowhere either; noted once per block so
        // the next turn does not claim a delivery (not for a task).
        if (!isTaskSessionKey(spec.key)) {
          const { mediaPaths, stickerIds } = extractAttachments(block);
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
            blockPrivateMedia: () => this.deps.isPrivateMemoryBarred(spec.key),
            ...(this.deps.isAttachmentBarred ? { attachmentBarred: (p: string) => this.deps.isAttachmentBarred!(spec.key, p) } : {}),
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
      // The slot is taken here, before the send: the only moment guaranteed to
      // be in model order. Taken when the send settles, a fast block B could
      // overtake a wedged block A in the transcript.
      const slot = transcript.reserve(block);
      const outcome: BlockOutcome = { failed: false, withheld: false, superseded: false };
      outcomes.push(outcome);
      onSlot?.(slot, outcome);
      inFlightBlock = block;
      inFlightOutcome = outcome;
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
        const receipt = await sender.deliver(outgoing);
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
              if (retryReceipt?.withheld?.length) this.queueDeliveryNote(spec.key, withheldAttachmentsNote(retryReceipt.withheld));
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
        // The next turn must know, or the model carries on as if the owner had
        // read the block. Durable: it must survive a restart before that turn.
        this.queueDeliveryNote(spec.key, undeliveredBlockNote(channelName, block, failure));
        // Recorded marked: dropping it loses that the turn wrote it, recording
        // it clean asserts a delivery. Withheld stays withheld across a failure.
        if (failure instanceof PartialDeliveryError && failure.withheld) outcome.withheld = true;
        if (failure instanceof PartialDeliveryError && failure.withheldPaths.length > 0) this.queueDeliveryNote(spec.key, withheldAttachmentsNote(failure.withheldPaths));
        slot.settle(failedDeliveryEntry(block, failure));
        // Its text went out even though another piece (a picture, a sticker) failed.
        if (failure instanceof PartialDeliveryError) delivered = failure.segments.some((s) => s.delivered && s.caption === true);
      }
      return delivered;
    };
    // Every block handed over, in order (onBlockRetract's `seq`): its wire
    // text, and whether it went out whole and is still shown.
    // `slot` and `outcome` are its transcript place and send outcome, when it took one.
    type Handed = { outgoing: string; shown: boolean; slot?: BlockTranscriptSlot; outcome?: BlockOutcome };
    const handed: Handed[] = [];
    const onBlock = async (block: string, outgoing: string = block): Promise<void> => {
      const entry: Handed = { outgoing, shown: false };
      handed.push(entry);
      entry.shown = await deliverBlock(block, outgoing, (slot, outcome) => { entry.slot = slot; entry.outcome = outcome; }, true);
    };
    // Only the web view takes a message back quietly; others keep it. The copy
    // is named by how many shown copies precede it. In an `always` transcript
    // the held entry goes too (LiveSession.dropSuperseded); an `on-delivery`
    // one is written and stays.
    const onBlockRetract = async (_block: string, outgoing: string, seq: number): Promise<void> => {
      const entry = handed[seq];
      if (!entry || entry.outgoing !== outgoing) return;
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
      // An abandoned block (blew its delivery budget) is not known to have
      // landed either: same honesty rule as a send that threw.
      onBlockAbandoned: () => {
        if (inFlightOutcome) inFlightOutcome.failed = true;
        this.queueDeliveryNote(spec.key, undeliveredBlockNote(channelName, inFlightBlock ?? "", undefined));
        transcript.abandonOldest();
      },
      handledAny: () => handledAny,
      hasShipped: () => shipped,
      // For both paths on which the post-turn recording never runs: the turn
      // threw, or shutdown converted its rejection into a bare NO_REPLY.
      flushBlockTranscript: () => { transcript.flushAll(); return recordedAny; },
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
      spokenAudio: () => spoken,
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

    // This text is shown (in the chat, a group's included, or in an owner
    // notice), so it is the short message only: never stderr or RPC payloads
    // (those are in the log line above), never "[object Object]".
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
        // A delivered message must be recorded, whatever it says. This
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
    // STICKER: tags, so any tag in it (an API error quoting a path) is
    // defused here and never sends a file.
    const visibleError = withError ? defuseAttachmentTags(formatVisibleError(spec.errors.visibleError, shortErrorMessage(err))) : undefined;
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
