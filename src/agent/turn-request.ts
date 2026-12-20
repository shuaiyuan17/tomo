import type { SDKMessageOrigin, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { UsageAttribution } from "../usage/ledger.js";

/**
 * What a caller hands a Claude live session with a turn, and what rides with
 * it until the turn ends: the request (`TurnRequest`, `MessageRequest`), its
 * per-turn facts (`ReplyContext`: never a flag on the session) and the
 * arguments of `LiveSession.send()` / `steer()`. Types only, so the runtime
 * seam (runtime/session.ts) and the session's callers need not import the
 * session itself.
 */

export interface ReplyContext { turnId: string; channel: string; requestId?: string; webJoined?: boolean; interactive?: boolean;
  /** Who started this turn, for the usage ledger. Absent: an SDK-initiated turn. */
  usage?: UsageAttribution;
  /**
   * Set when this request's turn ended because the owner pressed Stop. The
   * turn resolves like a finished one (what it had said, or NO_REPLY) so
   * nothing is reported as an error, but a caller that records outcomes
   * (cron) must know it did not finish. On the request's own context, never
   * the session: completion bookkeeping can replace the session (a compact
   * reload) before the caller looks.
   */
  stopped?: boolean;
  /**
   * Voice in, voice out: the latest message this turn answers was spoken.
   * A steered message that joins the turn overwrites it with its own, so the
   * combined answer is spoken exactly when the last message it answers was.
   */
  voice?: boolean;
  /**
   * Set when this steered request merged into a turn that then failed: it
   * still resolves STEER_MERGED, but nothing answered it. `shown`: the failed
   * turn was answering a chat message, so its own error reached the chat, or
   * another message that joined it says it.
   */
  joinedFailure?: { error: Error; shown: boolean };
  /**
   * Set when this turn's own Bash call ran `tomo restart` and the restart
   * helper it asked for has launched (RestartCoordinator). The shutdown still
   * interrupts the turn (work after the restart call may be unfinished), but
   * the durable inbox words its note as a restart the turn asked for. On the
   * request's context for the same reason as `stopped`.
   */
  initiatedRestart?: { reason?: string } }
/** How owner web input joins a running turn (see LiveSession.steer). */
export interface SteerJoin {
  replyContext?: ReplyContext;
  onJoined?: TurnRequest["onJoined"];
  /** Re-checked synchronously right before injection. */
  canJoin?: () => boolean;
  /** Called synchronously once the input is in the SDK's input queue: from
   *  then on it may run even with no echo, so it must never be re-sent. */
  onHandedOff?: () => void;
  /** See MessageRequest.onPromptHandedOff (any steered input, not only web). */
  onPromptHandedOff?: () => void;
}
/** The input fields send() and steer() share. */
export interface TurnInputOptions {
  text: string;
  images?: Array<{ data: string; mediaType: string }>;
  documents?: Array<{ data: string; mediaType: string; filename?: string }>;
  onBlock?: (block: string, outgoing?: string) => void | Promise<void>;
  onBlockAbandoned?: () => void;
  /** See TurnRequest.onBlockRetract. */
  onBlockRetract?: (block: string, outgoing: string, seq: number) => void | Promise<void>;
  origin?: SDKMessageOrigin;
}
/** Arguments to LiveSession.send(). */
export interface SendOptions extends TurnInputOptions {
  /** This turn's reply text will not be delivered (see TurnRequest). */
  silentDelivery?: boolean;
  replyContext?: ReplyContext;
  /** See MessageRequest.onPromptHandedOff. */
  onPromptHandedOff?: () => void;
}
/** Arguments to LiveSession.steer(). */
export interface SteerOptions extends TurnInputOptions {
  /** Where this message must be answered when the turn it joins is silent:
   *  the group key for a summoned-group message, whose turn runs on the
   *  owner's dm: session. One entry per item, in the batch's own numbering
   *  order, for a coalesced batch. Defaults to this session's own key. */
  audience?: string[];
  /** Defaults to `{}`. */
  join?: SteerJoin;
}
export interface TurnRequest {
  replyContext?: ReplyContext;
  /** True opts this joined request into the existing block-delivery pipeline.
   *  `echoed`: the CLI echoed this message's own text into the turn (proof the
   *  model has it); false when it was assumed batched behind a promoted steer. */
  onJoined?: (parent: ReplyContext | undefined, echoed: boolean) => boolean;
  mirrorJoined?: boolean;
  resolve: (response: string) => void | Promise<void>;
  reject: (err: Error) => void | Promise<void>;
  /**
   * Out-channel for one completed delivery unit, called the moment the SDK
   * closes that content block, while the turn is still running: a turn that
   * spends twenty minutes in a subagent still delivers the text it produced
   * first. It does not promise the block lands before the tool the model just
   * announced starts running (usually it does not; see handleEvent).
   *
   * Awaited, so the event loop backpressures on delivery and blocks reach the
   * channel in the order the model produced them. Never rejects: a failed
   * send is logged by the sink, not allowed to kill the turn.
   *
   * `block` is the model's words, verbatim: sinks classify (agent error,
   * silent reply) and transcribe from it, so neither the transcript nor the
   * silence policy sees harness commentary. `outgoing` is what goes on the
   * wire: the same text, possibly with the fabricated-inbound-marker advisory
   * prepended (./inbound-markers.ts); omitted when the two are identical.
   */
  onBlock?: (block: string, outgoing?: string) => void | Promise<void>;
  /**
   * The block most recently handed to `onBlock` has been given up on: its
   * delivery blew the budget (or the sink threw), the turn is moving on, and
   * the still-running promise is no longer this block's outcome.
   *
   * Called synchronously, before the next block is handed over, so a sink that
   * keeps ordered transcript slots can close this one out in order. The
   * abandoned send may still complete (a channel cannot be cancelled), but its
   * slot is closed by then and it changes nothing.
   *
   * Unambiguous because delivery is serialized: `handleEvent` does not pull the
   * next SDK event until the current `shipBlock` has returned, so exactly one
   * block is outstanding when this fires.
   */
  onBlockAbandoned?: () => void;
  /**
   * A block this turn already handed to `onBlock` was taken back by the SDK
   * (`supersedes` on a later assistant message: a refusal fallback, or a
   * response the CLI dropped). Same `block` / `outgoing` pair as was handed
   * over; `seq` is which call to this request's `onBlock` it was (0-based),
   * so two blocks with the same text are told apart. A sink takes it back
   * where its channel can (the web view); on iMessage and Telegram it stays.
   */
  onBlockRetract?: (block: string, outgoing: string, seq: number) => void | Promise<void>;
  /**
   * This turn's own reply text never reaches a chat (the host ran it with
   * `suppressDelivery`: a heartbeat, an LCM rollup, a context nudge).
   *
   * Read by `steer()`: a user message injected into such a turn would be
   * answered in reply text that is dropped, so the injected text carries a
   * note telling the model to answer with `send_message` instead. Nothing else
   * in the session behaves differently.
   */
  silentDelivery?: boolean;
}

export interface MessageRequest extends TurnRequest {
  message: SDKUserMessage;
  /** Called when the SDK takes the prompt from the input generator: the
   *  first moment the model can act on it. Not called for a prompt still
   *  queued when the session dies. */
  onPromptHandedOff?: () => void;
}

export type UnownedTurnFactory = () => TurnRequest | undefined;
