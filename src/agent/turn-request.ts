import type { SDKMessageOrigin, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { UsageAttribution } from "../usage/ledger.js";
import type { SentPrompt } from "./context-view.js";
import type { OnModelHolds } from "./model-holds.js";

/**
 * What a caller hands a Claude live session with a turn: the request, its
 * per-turn facts (`ReplyContext`, never a flag on the session) and the
 * `send()`/`steer()` arguments. Types only, so callers need not import the session.
 */

export interface ReplyContext { turnId: string; channel: string; requestId?: string; webJoined?: boolean; interactive?: boolean;
  /** Who started this turn, for the usage ledger. Absent: an SDK-initiated turn. */
  usage?: UsageAttribution;
  /**
   * The owner pressed Stop: resolves like a finished turn, but recorders (cron)
   * must know. On the request, since a compact reload can replace the session.
   */
  stopped?: boolean;
  /**
   * With `stopped`: no CLI did any work on this request. Stop ended its last
   * send unrun (taken back before the SDK pulled it, or dropped from the CLI's
   * queue), and no earlier dispatch attempt (one a session error ended before
   * the R1 retry) had been handed off. A send the CLI refused before any work
   * and LiveSession resent (a refused login) is the same attempt: handed off,
   * yet nothing read it. What its prompt carried was not read. Set by the
   * dispatch, which knows the request's hand-offs (see `onNotRun` for one attempt).
   */
  notRun?: boolean;
  /** Voice in, voice out: the last message answered was spoken (a joining steer overwrites it). */
  voice?: boolean;
  /** Answers a message from Tomo for iOS: on the web channel, a push says the reply is there (a joining steer sets it too). */
  fromApp?: boolean;
  /**
   * A steered request merged into a turn that then failed: resolves
   * STEER_MERGED, unanswered. `shown`: the error already reached the chat.
   */
  joinedFailure?: { error: Error; shown: boolean };
  /**
   * This turn's own `tomo restart` launched its helper: still interrupted, but
   * the inbox note says the turn asked for it. On the request, like `stopped`.
   */
  initiatedRestart?: { reason?: string } }
/** How owner web input joins a running turn (see LiveSession.steer). */
interface SteerJoin {
  replyContext?: ReplyContext;
  onJoined?: TurnRequest["onJoined"];
  /** Re-checked synchronously right before injection. */
  canJoin?: () => boolean;
  /** Called synchronously once the input is in the SDK's input queue: from
   *  then on it may run even with no echo, so it must never be re-sent. */
  onHandedOff?: () => void;
  /** See MessageRequest.onPromptHandedOff (any steered input, not only web). */
  onPromptHandedOff?: (sent?: SentPrompt) => void;
  /** See TurnRequest.onFolded (any steered input, not only web). */
  onFolded?: TurnRequest["onFolded"];
  /** See TurnRequest.onNotRun. */
  onNotRun?: () => void;
}
/**
 * How an attempt at a turn ended, for the steers the CLI folded into it:
 * `retried` when the manager runs the turn again on a session that resumes the
 * same conversation, `stopped` when it ended stopped as its CLI died with the
 * owner's Stop pending (P2), `other` for any other end.
 */
export type TurnAttemptEnd = "retried" | "stopped" | "other";

/** One attempt at a turn, as steers the CLI folds into it see it. */
export interface TurnAttempt {
  readonly ended: Promise<TurnAttemptEnd>;
  /** Once retried: the retry's error if it died too, else undefined when it ended. */
  readonly retryFailed: Promise<Error | undefined>;
  /**
   * For a steer merged into a retry that died: whether that error already
   * reaches the chat (ReplyContext.joinedFailure's `shown`). The first asking
   * gets whether the owner's own error is shown; the rest true, so one says it.
   */
  claimFailureShown(): boolean;
}
/**
 * Where a session reports the tool calls of the turn a request owns, as its
 * own stream shows them: each top-level `tool_use` as it arrives, each
 * top-level `tool_result` by its `tool_use_id`. A report only: the session
 * never reads it back. Calls a subagent makes (frames with a
 * `parent_tool_use_id`) are never reported.
 */
export interface ToolCallReport {
  started(call: { id: string | undefined; name: string; input: unknown }): void;
  answered(result: { id: string; isError: boolean; content: unknown }): void;
}
/** The input fields send() and steer() share. */
interface TurnInputOptions {
  text: string;
  images?: Array<{ data: string; mediaType: string }>;
  documents?: Array<{ data: string; mediaType: string; filename?: string }>;
  onBlock?: (block: string, outgoing?: string, at?: number) => void | Promise<void>;
  onBlockAbandoned?: () => void;
  /** See TurnRequest.onBlockRetract. */
  onBlockRetract?: (block: string, outgoing: string, seq: number) => void | Promise<void>;
  origin?: SDKMessageOrigin;
  /**
   * The model run that holds this message, start and end (agent/model-holds.ts).
   * Starts for a turn of its own as it is handed off, for a steered message
   * when the CLI echoes it (no echo: never); over at that run's result or
   * failure, not when the reply is delivered.
   */
  onModelHolds?: OnModelHolds;
  /** This attempt, handed to steers folded into its turn (TurnRequest.onFolded). */
  attempt?: TurnAttempt;
  /** See TurnRequest.toolCalls. */
  toolCalls?: ToolCallReport;
}
/** Arguments to LiveSession.send(). */
export interface SendOptions extends TurnInputOptions {
  /** This turn's reply text will not be delivered (see TurnRequest). */
  silentDelivery?: boolean;
  replyContext?: ReplyContext;
  /** See MessageRequest.onPromptHandedOff. */
  onPromptHandedOff?: (sent?: SentPrompt) => void;
  /** See TurnRequest.onNotRun. */
  onNotRun?: () => void;
  /**
   * The dispatch ended this turn while it waited for the session (its token):
   * asked before the claim, true rejects with TurnInterruptedError, so it never runs.
   */
  abandoned?: () => boolean;
}
/** Arguments to LiveSession.steer(). */
export interface SteerOptions extends TurnInputOptions {
  /** Where to answer if the joined turn is silent: per batch item, a summoned group's key; defaults to the session's. */
  audience?: string[];
  /** Defaults to `{}`. */
  join?: SteerJoin;
}
export interface TurnRequest {
  replyContext?: ReplyContext;
  /** True opts the joined request into block delivery. `echoed`: the CLI named it as taken (its echo, its `started`, a frame or result naming it): the model has it, not assumed from a batch. */
  onJoined?: (parent: ReplyContext | undefined, echoed: boolean) => boolean;
  /**
   * The CLI folded this steered message into the turn running for another
   * request (echoed, or batched into a promoted steer's turn): it is part of
   * that turn now. Called as it joins, with that turn's attempt (none for a
   * turn no send started) and this message's uuid, which the CLI's transcript
   * carries once it wrote the message down.
   */
  onFolded?: (fold: { into: TurnAttempt | undefined; uuid: string | undefined }) => void;
  /** See TurnInputOptions.attempt. */
  attempt?: TurnAttempt;
  /**
   * This attempt's tool calls, reported while this request owns the CLI turn
   * (a steer merged into another request's turn reports none: that turn's
   * calls are its owner's).
   */
  toolCalls?: ToolCallReport;
  /**
   * This attempt ended stopped with nothing run (taken back before the hand-off,
   * or dropped in the CLI's queue), as it ends. Whether the request ran at all
   * is the caller's (ReplyContext.notRun): an earlier attempt may have.
   */
  onNotRun?: () => void;
  mirrorJoined?: boolean;
  resolve: (response: string) => void | Promise<void>;
  reject: (err: Error) => void | Promise<void>;
  /**
   * One completed block, the moment the SDK closes it, mid-turn. Awaited, so
   * blocks reach the channel in model order; never rejects. `block` is the
   * model's words verbatim (sinks classify and transcribe from it); `outgoing`,
   * the wire text when it differs (the inbound-marker advisory); `at`, when the
   * model finished writing it, on the clock the SDK stamps its tool calls with.
   */
  onBlock?: (block: string, outgoing?: string, at?: number) => void | Promise<void>;
  /**
   * The last block handed to `onBlock` was given up on (over budget or the sink
   * threw). Called synchronously before the next block, so an ordered sink can
   * close its slot; exactly one block is outstanding since delivery is serialized.
   */
  onBlockAbandoned?: () => void;
  /**
   * The SDK took back a block already handed to `onBlock` (`supersedes`). `seq`:
   * which `onBlock` call it was, so equal texts are told apart. Retracted where
   * the channel can (the web view).
   */
  onBlockRetract?: (block: string, outgoing: string, seq: number) => void | Promise<void>;
  /**
   * This turn's reply never reaches a chat (`suppressDelivery`). Read by
   * `steer()`: injected text then tells the model to answer with `send_message`.
   */
  silentDelivery?: boolean;
}

export interface MessageRequest extends TurnRequest {
  message: SDKUserMessage;
  /** The SDK took the prompt: the first moment the model can act on it. Not called if the session dies first. `sent`: how its transcript names it (none: not a Claude session). */
  onPromptHandedOff?: (sent?: SentPrompt) => void;
  /** See TurnInputOptions.onModelHolds. */
  onModelHolds?: OnModelHolds;
}

export type UnownedTurnFactory = () => TurnRequest | undefined;
