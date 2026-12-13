import {
  query,
  type McpServerConfig,
  type McpSetServersResult,
  type Query,
  type SDKUserMessage,
  type SDKInformationalMessage,
  type SDKMessage,
  type SDKMessageOrigin,
} from "@anthropic-ai/claude-agent-sdk";
import { randomUUID } from "node:crypto";
import { log } from "../logger.js";
import { McpLiveStatus, sanitizeMcpConnections, type McpConnection } from "../mcp/live-status.js";
import { sanitizeSkillList, type SkillList } from "../workspace/skills-dir.js";
import { shortErrorMessage } from "../error-text.js";
import { watchBus } from "../watch/bus.js";
import { clip, TOOL_DETAIL_LIMIT } from "../watch/protocol.js";
import type { sdkOptions } from "./sdk-options.js";
import {
  markFabricatedText,
  recordFabricatedMarkers,
} from "./inbound-markers.js";
import { silentTurnSteerNote } from "../continuity-defaults.js";
import type { UsageBaseline } from "../sessions/types.js";
import { USAGE_LEDGER_VERSION, type UsageAttribution, type UsageRecorder } from "../usage/ledger.js";
import { initialUsageCounters, stepUsage, type UsageCounters, type UsageStep } from "./usage-counters.js";
import {
  STEER_MERGED,
  EMPTY_REPLY,
  SteerDeclinedError,
  describeResultFailure,
  type QueryResult,
  type SdkResultLike,
} from "./sdk-result.js";
import { DELIVERY_TIMEOUT_MS, formatTimeout, normalizeTimeoutMs, queryTimeoutError, withDeliveryTimeout } from "./turn-timeouts.js";
import { McpAuthRefresher, type McpAuthRefreshOutcome } from "./mcp-auth-refresh.js";
import { isAgentErrorResponse } from "./delivery-pipeline.js";
import { renderBlock, renderResponseBlocks, type ResponseBlock } from "./block-render.js";
import { summarizeToolInput, summarizeToolResult } from "./tool-summary.js";
import { buildContentBlocks, isTextBlock, isThinkingBlock, isToolUseBlock } from "./content-blocks.js";
import { isTaskSystemMessage, TaskTracker, type TaskChange, type TaskSystemMessage } from "./task-tracker.js";
import { sdkSignalOf, type SdkErrorKind, type SdkSignal } from "./sdk-signals.js";
import { logInformational } from "./sdk-informational.js";
import { ReadReceiptTracker } from "./read-receipts.js";

// Re-exported so existing `./live-session.js` imports keep working.
export {
  EXECUTION_ERROR_RESPONSE,
  MAX_BUDGET_RESPONSE,
  QUERY_TIMEOUT_ERROR_PREFIX,
  STEER_MERGED,
  EMPTY_REPLY,
  SdkResultError,
  SteerDeclinedError,
  TurnInterruptedError,
  describeResultFailure,
  type QueryResult,
} from "./sdk-result.js";
export { DELIVERY_TIMEOUT_MS } from "./turn-timeouts.js";
export {
  MAX_MCP_AUTH_REFRESHES_PER_WINDOW,
  MCP_AUTH_REFRESH_WINDOW_MS,
  isMcpAuthErrorText,
  mcpServerFromToolName,
  type McpAuthRefreshOutcome,
} from "./mcp-auth-refresh.js";
export {
  THINKING_MARKER,
  renderBlock,
  renderResponseBlocks,
  type BlockRender,
  type RenderedTurn,
  type ResponseBlock,
} from "./block-render.js";
export { summarizeToolInput } from "./tool-summary.js";

export interface ReplyContext { turnId: string; channel: string; requestId?: string; webJoined?: boolean; interactive?: boolean;
  /** Who started this turn, for the usage ledger. Absent: an SDK-initiated turn. */
  usage?: UsageAttribution;
  /**
   * Set when THIS request's turn ended because the owner pressed Stop. The
   * turn resolves like a finished one (what it had said, or NO_REPLY) so
   * nothing is reported as an error, but it is not a finished run, and a
   * caller that records outcomes (cron) must be told. It rides on the
   * request's own context, never on the session: completion bookkeeping can
   * close and replace the session (a compact reload) before the caller looks.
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
   * Set when THIS turn's own Bash call ran `tomo restart` and the restart
   * helper it asked for has launched (RestartCoordinator). The shutdown that
   * follows still interrupts the turn — work after the restart call may be
   * unfinished — but the durable inbox words its note as a restart the turn
   * asked for itself. Rides on the request's context for the same reason as
   * `stopped`.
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
interface TurnInputOptions {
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
  /** Where this message must be ANSWERED when the turn it joins is silent —
   *  the GROUP key for a summoned-group message, whose turn runs on the
   *  owner's dm: session. One entry per item, in the batch's own numbering
   *  order, for a coalesced batch. Defaults to this session's own key. */
  audience?: string[];
  /** Defaults to `{}`. */
  join?: SteerJoin;
}
export interface TurnRequest {
  replyContext?: ReplyContext;
  /** True opts this joined request into the existing block-delivery pipeline.
   *  `echoed`: the CLI echoed THIS message's own text into the turn (proof the
   *  model has it); false when it was assumed batched behind a promoted steer. */
  onJoined?: (parent: ReplyContext | undefined, echoed: boolean) => boolean;
  mirrorJoined?: boolean;
  resolve: (response: string) => void | Promise<void>;
  reject: (err: Error) => void | Promise<void>;
  /**
   * Out-channel for ONE completed delivery unit, called the moment the SDK
   * closes that content block — WHILE THE TURN IS STILL RUNNING, not after it
   * ends. That is the whole point: a turn that spends twenty minutes in a
   * subagent still answers the owner with the text it produced first, twenty
   * minutes before the turn resolves.
   *
   * What this does NOT promise is that the block lands before the tool the
   * model just announced starts running. It usually does not. See handleEvent.
   *
   * Awaited, so the event loop backpressures on delivery and blocks reach the
   * channel in the order the model produced them. Never rejects — a failed
   * send is logged by the sink, not allowed to kill the turn.
   *
   * TWO ARGUMENTS, TWO JOBS. `block` is the model's words, verbatim — sinks
   * classify (agent error, silent reply) and TRANSCRIBE from it, so neither
   * the transcript nor the silence policy ever sees harness commentary.
   * `outgoing` is what must actually go on the wire: the same text, possibly
   * with the fabricated-inbound-marker advisory prepended (see
   * ./inbound-markers.ts). It is omitted when the two are identical, which is
   * the overwhelmingly common case.
   */
  onBlock?: (block: string, outgoing?: string) => void | Promise<void>;
  /**
   * The block most recently handed to `onBlock` has been GIVEN UP ON: its
   * delivery blew the budget (or the sink threw), the turn is moving on, and
   * the still-running promise must no longer be treated as this block's
   * outcome.
   *
   * Called synchronously, before the next block is handed over, so a sink that
   * keeps ordered transcript slots can close this one out IN ORDER. The
   * abandoned send may still complete — there is no cancellation to hand a
   * channel — but by then its slot is closed and it changes nothing.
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
   * `suppressDelivery` — a heartbeat, an LCM rollup, a context nudge).
   *
   * Read by `steer()`: a user message injected into a turn like this is
   * answered in reply text that is about to be dropped, so the injected text
   * carries a note telling the model to answer with `send_message` instead.
   * Nothing else in the session behaves differently.
   */
  silentDelivery?: boolean;
}

export interface MessageRequest extends TurnRequest {
  message: SDKUserMessage;
  /** Called when the SDK takes the prompt from the input generator — the
   *  first moment the model can act on it. Not called for a prompt still
   *  queued when the session dies. */
  onPromptHandedOff?: () => void;
}

/**
 * One block's in-flight delivery. `abandoned` is the latch that keeps
 * `onBlockAbandoned` to exactly one call per block, whoever gives up first —
 * the delivery budget expiring, the sink throwing, or the session closing.
 */
/** A block handed to one request's `onBlock`, kept so `supersedes` can take it back. */
interface ShippedBlock {
  req: TurnRequest;
  text: string;
  outgoing: string;
  /** Which call to `req.onBlock` this was in the turn (0-based). */
  seq: number;
}

interface OutstandingDelivery {
  req: TurnRequest;
  abandoned: boolean;
}

export type UnownedTurnFactory = () => TurnRequest | undefined;

/**
 * Consecutive failed context readings before we say so out loud. One or two
 * is a blip worth ignoring; three in a row means the pressure nudges are off
 * for this session and nobody would otherwise find out.
 */
export const ESTIMATED_READING_WARN_AFTER = 3;

export interface LiveSessionSettings {
  /** Explicit hard subscription-window rejections from this particular CLI process. */
  onSubscriptionLimit?: (window: "five_hour" | "seven_day", resetsAt?: number) => void;
  timeoutMs?: number;
  /** Include `thinking` content blocks in the turn response (config.showThinking). */
  showThinking?: boolean;
  /**
   * A tool from mounted external MCP server `serverName` failed with an
   * authorization error. The host refreshes that server's OAuth token and
   * re-mounts it, so the NEXT call in this same session works without the
   * owner re-running `/mcp login`.
   *
   * The reported outcome drives this session's retry budget: only an actually
   * attempted exchange (`refreshed` / `failed`) is charged against it. A
   * `skipped` result — nothing to refresh, or an interactive `/mcp login`
   * already owns the credential — costs nothing, so a 401 arriving mid-login
   * does not burn the session's ability to recover afterwards.
   */
  onMcpAuthError?: (serverName: string) => Promise<McpAuthRefreshOutcome> | McpAuthRefreshOutcome;
  /** Clock for the MCP auth-refresh rate window. Injected by tests. */
  now?: () => number;
  /**
   * `turn`: the running turn's reply context, ONLY for a main-thread `Bash`
   * result whose tool_use was issued by that same, still-running turn.
   * Anything that cannot be tied to the turn (background output, subagent
   * calls, a result arriving after its turn ended) carries none.
   */
  onToolResult?: (toolName: string, content: unknown, isError: boolean, turn?: ReplyContext) => void;
  /**
   * Set when this session RESUMES an existing SDK session: its id and the
   * usage baseline persisted for it, if any. The SDK's first result on a
   * resume already carries the totals the transcript saved, so per-turn
   * deltas start from `baseline` instead of 0. See `turnUsage`.
   */
  resumeFrom?: { sdkSessionId: string; baseline?: UsageBaseline };
  /** One row per SDK result for the usage ledger. Must not throw (it is caught anyway). */
  recordUsage?: UsageRecorder;
  /**
   * The SDK reported this session's MCP connection state on its own: the
   * `mcp_servers` of a system/init message (sanitized: name and state only).
   * Must not throw (it is caught anyway).
   */
  onMcpStatus?: (connections: McpConnection[]) => void;
  /** The SDK's `init` event arrived: a turn has started and the CLI has written the conversation's transcript. */
  onInit?: () => void;
  /**
   * The SDK sent a `system/informational` line (already logged by the
   * session). Must not throw (it is caught anyway).
   */
  onInformational?: (message: SDKInformationalMessage) => void;
}

/**
 * What whenClosed() needs of the CLI child: the SDK's SpawnedProcess wrapper
 * (no pid; its "exit" fires once the child has exited and its stderr closed).
 */
interface CliChild {
  exitCode: number | null;
  signalCode?: string | null;
  once(event: "exit" | "error", listener: () => void): unknown;
}

/** Resolves when the child has exited (or failed to start). Never rejects. */
function childExited(child: CliChild): Promise<void> {
  if (child.exitCode !== null || (child.signalCode ?? null) !== null) return Promise.resolve();
  return new Promise<void>((resolve) => {
    child.once("exit", resolve);
    child.once("error", resolve);
  });
}

export class LiveSession {
  private q: Query;
  // Input messages waiting for the SDK to pull them through messageGenerator.
  // The SDK pumps this eagerly (writes to the CLI as soon as we yield), which
  // is what lets steer() inject a message while a turn is in flight.
  private inputQueue: SDKUserMessage[] = [];
  /** Called as the SDK takes a message off inputQueue (see messageGenerator). */
  private readonly onInputTaken = new WeakMap<SDKUserMessage, () => void>();
  private inputWaiter: (() => void) | null = null;
  // The request that owns the in-flight turn: its callbacks receive the
  // turn's collected blocks and it resolves with the turn's full response.
  private currentRequest: TurnRequest | null = null;
  /** Whether the turn now in flight has produced any top-level assistant frame. */
  private turnSawAssistant = false;
  /**
   * The CLI's API error message, while it is the last top-level assistant
   * frame of the turn in flight (a later frame of the model's own clears it:
   * the turn went on). Its text is never a reply; see handleEvent.
   */
  private turnApiError: { kind: SdkErrorKind; text: string } | null = null;
  /** Whether the turn in flight has a top-level frame of the model's own (text, thinking or a tool call). */
  private turnHadModelFrame = false;
  // Steered requests confirmed merged into the in-flight turn (we saw the CLI
  // echo their message back mid-turn). Resolved with STEER_MERGED at result.
  private mergedRequests: MessageRequest[] = [];
  // Steered requests injected but not yet seen in the event stream. If they
  // miss the in-flight turn's tool boundaries, the CLI queues them and runs
  // them as the next turn (promoted at result time).
  private pendingSteers: Array<{ req: MessageRequest; text: string }> = [];
  // Text of the steered request promoted to own the current turn, if any.
  // Used to detect the CLI batching the remaining queued steers into that
  // turn (see matchSteerEchoes).
  private promotedSteerText: string | null = null;
  // send() callers waiting for the session to go idle (steered messages can
  // keep the session busy past the turn the agent-level queue saw finish).
  private idleWaiters: Array<() => void> = [];
  /** Messages pushed to the SDK not yet seen consumed (see read-receipts.ts). */
  private readReceipts = new ReadReceiptTracker();
  /**
   * Live, non-ambient background tasks (subagents, background shells,
   * workflows) as last reported by the SDK's `background_tasks_changed`
   * message, which carries the full set with REPLACE semantics. A turn can
   * end while these keep running; closing the session then kills them.
   */
  private backgroundTaskIds = new Set<string>();
  /**
   * Live AMBIENT tasks (watchers the model left running on purpose). They do
   * not hold a compact or a prompt retirement, but closing the session kills
   * them too, so the idle reaper must not (see LiveSessionManager).
   */
  private ambientTaskIds = new Set<string>();
  /**
   * Last time anything happened on this session: created, handed out for a
   * turn (`noteActivity`), or an SDK event arrived. What the idle reaper
   * measures from.
   */
  private lastActivity = Date.now();
  /** Full task records for the web "working now" panel (see task-tracker.ts). */
  private taskTracker = new TaskTracker();
  private backgroundIdleWaiters: Array<() => void> = [];
  /**
   * Set when the background set drains and cleared when the next turn is
   * claimed: the CLI reports a finished task in a follow-up turn, but that
   * turn only counts as busy from its first event, so there is a gap in which
   * the session looks idle while the task's result is still on its way.
   */
  private awaitingTaskReport = false;
  /** When the background set last drained into `awaitingTaskReport` (ms epoch). */
  private awaitingTaskReportSince = 0;
  private turnStartWaiters: Array<() => void> = [];
  private parts: ResponseBlock[] = [];
  /**
   * This turn's main-thread assistant messages, by the SDK's uuid: the blocks
   * each put in `parts` and where each was handed over, so a later message's
   * `supersedes` can take them back. Reset with `parts`.
   */
  private turnMessages = new Map<string, { blocks: ResponseBlock[]; shipped: ShippedBlock[] }>();
  /**
   * A reply the SDK marked `aborted` (cut by an interrupt or a broken stream,
   * possibly mid-word), held until the turn shows how it goes on: a later
   * frame or a clean end ships it with the cut-off mark; a failed end hands
   * it to the failure (SdkResultError.partialReply), so the owner gets the
   * text and the error as one message. Already in `parts`, marked `partial`.
   */
  private heldPartial: { uuid?: string; block: ResponseBlock } | null = null;
  /** Calls to each request's `onBlock` this turn (ShippedBlock.seq). Reset with `parts`. */
  private blockCalls = new Map<TurnRequest, number>();
  private sessionId: string | null = null;
  private alive = true;
  lastResult: QueryResult | null = null;
  /**
   * The SDK compacted this session (`compact_boundary`) after `lastResult`'s
   * context reading was taken, so that reading overstates what is in context
   * now. Set by the PostCompact hook (ordered before any later tool call's
   * hook) and, as a backstop, by the stream event. Cleared when the next
   * turn's result replaces the reading. Read by the spawn gate
   * (spawn-gate.ts), which treats such a reading as unknown.
   */
  compactedSinceLastResult = false;
  /**
   * The last context window the SDK actually reported, carried across turns so
   * a transient `getContextUsage()` failure reports the real window rather
   * than a guess. 0 until the first successful reading.
   */
  private lastContextMax = 0;
  /** Consecutive turns whose context reading failed. Reset by any real one. */
  private estimatedReadingStreak = 0;
  /**
   * The SDK's cumulative counters as of the previous result, for the per-turn
   * figures in QueryResult (session stats). Advanced by every result.
   */
  private seenUsage: UsageCounters = initialUsageCounters();
  /**
   * The same counters as of the last result whose usage-ledger row is ON
   * DISK. Advanced only when the row lands, so a row that failed to land
   * leaves its turn to be counted by the next row.
   */
  private committedUsage: UsageCounters = initialUsageCounters();
  /** Root tool calls since the last result: the usage row's `tools`. */
  private toolUsesSinceResult = 0;
  private recordUsage: UsageRecorder | undefined;
  private eventLoopDone: Promise<void>;
  private sessionKey: string | undefined;
  private unownedTurnDropLogged = false;
  /** A non-empty thinking block was dropped this turn (showThinking off). */
  private droppedThinkingThisTurn = false;
  /**
   * A non-empty thinking block was dropped and no text block has shipped
   * since. Read (and cleared) by the PostToolBatch hook in sdk-options, which
   * tells the model its last message never left the process so it can say it
   * again as text. Cleared by the next text block that ships, because a
   * shipped text block is the model having said it.
   */
  private undeliveredReplyPending = false;

  /** True once per dropped-thinking episode: the hook's read-and-clear. */
  takeUndeliveredReply(): boolean {
    const pending = this.undeliveredReplyPending;
    this.undeliveredReplyPending = false;
    return pending;
  }
  private unownedTurnFactory: UnownedTurnFactory | undefined;
  private timeoutMs: number;
  private showThinking: boolean;
  private mcpAuthRefresher: McpAuthRefresher;
  private onToolResult: LiveSessionSettings["onToolResult"];
  private onMcpStatus: LiveSessionSettings["onMcpStatus"];
  private onInit: LiveSessionSettings["onInit"];
  private readonly onSubscriptionLimit: LiveSessionSettings["onSubscriptionLimit"];
  private onInformational: LiveSessionSettings["onInformational"];
  // Maps tool_use_id → tool name so we can label tool_result log lines
  // (the result event only carries the use id, not the original name).
  private pendingToolNames = new Map<string, string>();
  /** Main-thread tool_use id → the reply context of the turn that issued it. */
  private pendingToolTurns = new Map<string, ReplyContext>();
  /** tool_use_id → start time, for tool.end durations on the watch bus. */
  private pendingToolStarts = new Map<string, number>();
  /** Agent tool_use id → subagent_type, so a subagent's tool logs can name which agent ran them. */
  private subagentTypeById = new Map<string, string>();
  private activityTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * Depth of in-flight `onBlock` delivery. While > 0 the inactivity timer is
   * DISARMED and refreshes are ignored — see shipBlock for why.
   */
  private deliverySuspensions = 0;
  /**
   * The block whose `onBlock` is currently being awaited, if any. Published so
   * `close()` can give up on it SYNCHRONOUSLY — a session that is being torn
   * down must not leave a transcript slot open while the sink waits out the
   * delivery budget. At most one exists at any instant, because delivery is
   * serialized (handleEvent does not pull the next event until shipBlock has
   * returned).
   */
  private outstandingDelivery: OutstandingDelivery | null = null;

  constructor(
    options: ReturnType<typeof sdkOptions>,
    sessionKey?: string,
    unownedTurnFactory?: UnownedTurnFactory,
    settings: LiveSessionSettings = {},
  ) {
    this.sessionKey = sessionKey;
    this.unownedTurnFactory = unownedTurnFactory;
    this.timeoutMs = normalizeTimeoutMs(settings.timeoutMs);
    this.showThinking = settings.showThinking ?? false;
    this.mcpAuthRefresher = new McpAuthRefresher(settings.onMcpAuthError, settings.now ?? Date.now);
    this.onToolResult = settings.onToolResult;
    this.onMcpStatus = settings.onMcpStatus;
    this.onInit = settings.onInit;
    this.onInformational = settings.onInformational;
    this.onSubscriptionLimit = settings.onSubscriptionLimit;
    this.recordUsage = settings.recordUsage;
    this.seenUsage = initialUsageCounters(settings.resumeFrom);
    this.committedUsage = initialUsageCounters(settings.resumeFrom);
    // External MCP configs (OAuth bearer tokens and stdio env among them)
    // reach the CLI over stdin in the initialize request, never on its argv
    // (sdk-options.ts sets mcpServersDelivery: "initialize").
    this.q = query({ prompt: this.messageGenerator(), options: { ...options, mcpServersDelivery: "initialize" } });
    this.eventLoopDone = this.consumeEvents();
  }

  private async *messageGenerator(): AsyncGenerator<SDKUserMessage> {
    while (this.alive) {
      while (this.inputQueue.length === 0) {
        if (!this.alive) return;
        await new Promise<void>((resolve) => { this.inputWaiter = resolve; });
        this.inputWaiter = null;
      }
      const msg = this.inputQueue.shift()!;
      // The SDK pulled this message (it awaits next() and writes what it gets
      // to the CLI straight away). Sitting in inputQueue it was still ours:
      // a crash there never reached the model. Only now is it handed off.
      const taken = this.onInputTaken.get(msg);
      this.onInputTaken.delete(msg);
      try { taken?.(); } catch (err) { log.warn({ err, session: this.sessionKey }, "input hand-off callback threw"); }
      yield msg;
    }
  }

  private pushInput(msg: SDKUserMessage, requestId?: string, onTaken?: () => void): void {
    // A client uuid on every send: the CLI stamps it back on the assistant
    // frames and the result of the turn that consumed it
    // (`user_message_uuids`), which is how attributeResult tells this
    // request's result from one the CLI produced for something else, and how
    // the web UI learns the message was read.
    msg.uuid ??= randomUUID();
    this.readReceipts.track(msg.uuid, requestId);
    if (onTaken) this.onInputTaken.set(msg, onTaken);
    this.inputQueue.push(msg);
    this.inputWaiter?.();
  }

  private async consumeEvents(): Promise<void> {
    try {
      for await (const event of this.q) {
        await this.handleEvent(event);
      }
      await this.shipHeldBeforeFailing();
    } catch (err) {
      await this.shipHeldBeforeFailing();
      if (!(err instanceof Error)) {
        // The wrapper below keeps only a message; log the value itself so its
        // other fields (stderr, data) are not lost.
        log.warn({ thrown: err }, "SDK event loop threw a non-Error value");
      }
      this.failTurn(err instanceof Error ? err : new Error(shortErrorMessage(err), { cause: err }));
    }
    this.alive = false;
    this.publishTasks(this.taskTracker.reset());
    this.notifyBackgroundIdle();
    this.onTurnClaimed();
    this.inputWaiter?.();
    // Reject anything still in flight so callers fail fast instead of
    // hanging until their timeout, and wake idle waiters so a queued send()
    // can observe the dead session.
    this.failTurn(new Error("Session is closed"));
  }

  /**
   * The stream ended or threw with a cut-off reply still held and no result
   * to hand it to: it goes out, with its mark, before the turn fails, rather
   * than being lost. (An interrupt or close is deliberate and ships nothing.)
   */
  private async shipHeldBeforeFailing(): Promise<void> {
    if (!this.alive || !this.heldPartial) return;
    try {
      await this.flushHeldPartial();
    } catch (err) {
      log.warn({ err, session: this.sessionKey }, "Could not ship a cut-off reply before the turn failed");
    }
  }

  /**
   * Reject the in-flight turn's owner plus any merged/pending steered
   * requests, clear turn state, and wake idle waiters. No-op when idle.
   */
  private failTurn(err: Error): void {
    const requests: TurnRequest[] = [];
    if (this.currentRequest) requests.push(this.currentRequest);
    requests.push(...this.mergedRequests, ...this.pendingSteers.map((e) => e.req));
    this.currentRequest = null;
    this.mergedRequests = [];
    this.pendingSteers = [];
    this.promotedSteerText = null;
    this.clearActivityTimeout();
    for (const r of requests) r.reject(err);
    this.notifyIdle();
  }

  /** True while the SDK reports live, non-ambient background tasks. */
  hasActiveBackgroundTasks(): boolean {
    return this.backgroundTaskIds.size > 0;
  }

  /** True while the SDK reports ANY live background task, ambient ones included. */
  hasAnyLiveTasks(): boolean {
    return this.backgroundTaskIds.size > 0 || this.ambientTaskIds.size > 0;
  }

  /** Record that the session is in use (a turn is about to run on it). */
  noteActivity(): void {
    this.lastActivity = Date.now();
  }

  /** Epoch ms of the last activity — see `lastActivity`. */
  lastActivityAt(): number {
    return this.lastActivity;
  }

  /** How many live, non-ambient background tasks the SDK last reported. */
  activeBackgroundTaskCount(): number {
    return this.backgroundTaskIds.size;
  }

  /**
   * True while a drained task's report turn is still due, but only for
   * `maxAgeMs` after the drain: the result may instead have been folded into a
   * turn already running, and then the flag is never cleared by a claim.
   */
  isAwaitingTaskReportWithin(maxAgeMs: number): boolean {
    return this.awaitingTaskReport && Date.now() - this.awaitingTaskReportSince < maxAgeMs;
  }

  /**
   * Resolves true once no background task is live (or the session dies),
   * false if `timeoutMs` elapses first.
   */
  async waitForBackgroundIdle(timeoutMs: number): Promise<boolean> {
    if (!this.alive || this.backgroundTaskIds.size === 0) return true;
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.backgroundIdleWaiters = this.backgroundIdleWaiters.filter((w) => w !== done);
        resolve(false);
      }, timeoutMs);
      const done = () => {
        clearTimeout(timer);
        resolve(true);
      };
      this.backgroundIdleWaiters.push(done);
    });
  }

  /** True between a background drain and the next SDK-initiated turn. */
  isAwaitingTaskReport(): boolean {
    return this.awaitingTaskReport;
  }

  /**
   * Resolves true once a turn is claimed (or the session dies), false if
   * `timeoutMs` elapses first.
   */
  async waitForTurnStart(timeoutMs: number): Promise<boolean> {
    if (!this.alive || this.isBusy()) return true;
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.turnStartWaiters = this.turnStartWaiters.filter((w) => w !== done);
        resolve(false);
      }, timeoutMs);
      const done = () => {
        clearTimeout(timer);
        resolve(true);
      };
      this.turnStartWaiters.push(done);
    });
  }

  /**
   * Wakes turn-start waiters on any claim (so the retire loop re-checks
   * isBusy), but only an SDK-initiated turn counts as the task report: a user
   * message claiming the session first doesn't deliver the pending result.
   */
  private onTurnClaimed(sdkInitiated = false): void {
    if (sdkInitiated) this.awaitingTaskReport = false;
    const waiters = this.turnStartWaiters;
    this.turnStartWaiters = [];
    for (const w of waiters) w();
  }

  private notifyBackgroundIdle(): void {
    const waiters = this.backgroundIdleWaiters;
    this.backgroundIdleWaiters = [];
    for (const w of waiters) w();
  }

  /** Resolves when no turn is in flight (or the session dies). */
  async waitForIdle(): Promise<void> {
    while (this.alive && this.isBusy()) {
      await new Promise<void>((resolve) => this.idleWaiters.push(resolve));
    }
  }

  private notifyIdle(): void {
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    for (const w of waiters) w();
  }

  private clearActivityTimeout(): void {
    if (!this.activityTimer) return;
    clearTimeout(this.activityTimer);
    this.activityTimer = null;
  }

  private refreshActivityTimeout(): void {
    // Inactivity accounting is SUSPENDED while a block is being delivered.
    // Guarded here as well as at the suspend site because send()/steer() can
    // refresh from another task while the event loop sits in `await onBlock`,
    // which would silently re-arm the timer we just disarmed.
    if (this.deliverySuspensions > 0) return;
    if (!this.alive || !this.isBusy()) {
      this.clearActivityTimeout();
      return;
    }
    this.clearActivityTimeout();
    this.activityTimer = setTimeout(() => {
      this.activityTimer = null;
      if (this.alive && this.isBusy()) {
        this.timeoutTurn(new Error(queryTimeoutError(this.timeoutMs)));
      }
    }, this.timeoutMs);
  }

  /**
   * A local timeout means the SDK child may still be working on input we have
   * already yielded. Close the live child instead of merely clearing request
   * bookkeeping; otherwise later sends can be pushed into a stale in-flight
   * conversation that this wrapper now believes is idle. Closing kills the
   * child only: the conversation itself stays linked, and the next turn
   * resumes it (LiveSessionManager's timeout branch).
   */
  private timeoutTurn(err: Error): void {
    // FAIL FIRST, THEN CLOSE. close() now rejects the in-flight turn itself,
    // with a generic "Session is closed" — running it first would hand the
    // caller that instead of this specific timeout, and LiveSessionManager
    // keys on the timeout prefix to keep the conversation and wait out the
    // child's exit before resuming.
    this.failTurn(err);
    this.close();
  }

  /**
   * True while a turn is in flight — including steered messages the CLI may
   * still run as a follow-up turn after the current one resolves.
   */
  isBusy(): boolean {
    return this.currentRequest !== null || this.mergedRequests.length > 0 || this.pendingSteers.length > 0;
  }

  /** The actual current turn, not a user request queued/merged behind system work. */
  isInteractiveTurn(): boolean {
    return this.currentRequest?.replyContext?.interactive === true && !this.currentRequest.silentDelivery;
  }

  /**
   * Claim an SDK-initiated (unowned) turn for the session's default delivery
   * target, synchronously.
   *
   * SYNCHRONOUS IS THE POINT. The check and the assignment happen in one step
   * with no await between them, so this can never interleave with the
   * check-and-claim in `acquireTurn` — whichever runs first wins and the other
   * observes a busy session. That is half of "wait for idle then claim is
   * atomic"; the other half is the loop in `acquireTurn`.
   *
   * Called on the FIRST event of an unowned turn whatever that event carries —
   * a root `tool_use` claims exactly like text does. It used to claim only on
   * `text`/`thinking`, which left a tool-first autonomous turn invisible to
   * `isBusy()`: a heartbeat, cron or user `send()` sailed through
   * `waitForIdle()`, took `currentRequest` for itself and cleared `parts`, and
   * the unowned turn's later text then flowed out through the WRONG turn's
   * sink.
   */
  private claimUnownedTurn(reason: string): TurnRequest | null {
    if (this.currentRequest) return this.currentRequest;
    const req = this.unownedTurnFactory?.();
    if (!req) return null;
    this.currentRequest = req;
    this.onTurnClaimed(true);
    this.unownedTurnDropLogged = false;
    this.refreshActivityTimeout();
    log.info({ session: this.sessionKey, reason }, "Routing unowned SDK turn to default delivery target");
    return req;
  }

  /**
   * WHOSE RESULT IS THIS. Results are matched to requests by position, so one
   * extra result shifts every later reply onto the next request: on
   * 2026-11-14 a web message got "I'm not sure how to respond to that." and
   * its real reply went to a context nudge that arrived next, whose output is
   * suppressed, so the reply reached nobody.
   *
   * The extra result came from the CLI itself. On resume it re-delivers the
   * notification of a background task the previous process left running
   * (`task_notification`, status "stopped") and closes it with a result of
   * its own: success, `num_turns: 0`, empty text, no `user_message_uuids`,
   * `origin: { kind: "task-notification" }` (reproduced against the real CLI).
   *
   * Ignored ("foreign": the caller drops it and the current turn goes on):
   * 1. a result the CLI started for a task notification, when the current
   *    request is one we sent (has a client uuid) and the result does not
   *    name it (nor one merged into it) in `user_message_uuids`;
   * 2. backstop for anything unstamped: a success with zero turns, no text
   *    and no assistant frame this turn is nobody's answer.
   *
   * A stamped result that does not name the current request (nor one merged
   * into it) is only REPORTED: it still ends the current request as before.
   * Re-aligning on it would need delivery itself to be owned by uuid (blocks
   * ship before the result arrives), which is a larger change.
   */
  private attributeResult(result: SdkResultLike): "ours" | "foreign" {
    const current = this.currentRequest;
    const mine = (current as Partial<MessageRequest> | null)?.message?.uuid;
    if (!current || !mine) return "ours"; // idle, or a turn the CLI started (claimed unowned)
    const ignore = (why: string): "foreign" => {
      log.warn(
        { session: this.sessionKey, why, turns: result.num_turns, origin: result.origin?.kind, uuids: result.user_message_uuids },
        "SDK result does not belong to the current request; ignoring it",
      );
      return "foreign";
    };
    const stamped = result.user_message_uuids ?? (result.user_message_uuid ? [result.user_message_uuid] : []);
    const merged = this.mergedRequests.map((m): string | undefined => (m as Partial<MessageRequest>).message?.uuid).filter((id): id is string => !!id);
    const namesOurs = stamped.includes(mine) || merged.some((id) => stamped.includes(id));
    // A result that NAMES our message is ours whatever its origin. The CLI
    // folds a queued message into the turn it runs for a background task's
    // notification and stamps that result `origin: task-notification` with
    // OUR uuid. Dropping it on origin alone left the request open after the
    // CLI went idle, and 10 minutes later the inactivity timeout fired on a
    // turn that had long ended (s58 2026-11-28, s62 2026-11-29: both
    // sub-sessions were simply waiting on a background job).
    if (result.origin?.kind === "task-notification" && !namesOurs) return ignore("task-notification turn");

    if (stamped.length === 0) {
      const empty = result.subtype === "success" && !result.is_error && result.num_turns === 0 && !result.result;
      return empty && !this.turnSawAssistant ? ignore("empty zero-turn result") : "ours";
    }
    if (!namesOurs) {
      log.error(
        { session: this.sessionKey, current: mine, merged, resultUuids: stamped },
        "SDK result names a different request than the current one; results may be out of step (ending the current request anyway)",
      );
    }
    return "ours";
  }

  private publishRead(event: SDKMessage): void {
    const read = this.readReceipts.consume(event);
    if (!read || !this.sessionKey) return;
    watchBus.publish({ type: "read", sessionKey: this.sessionKey, uuids: read.uuids, requestIds: read.requestIds });
  }

  /**
   * Claim an unowned turn from its first assistant event, labelling the claim
   * with the kind of block that opened it.
   *
   * The label is not decoration. On 2026-08-28 a DM reply the owner never
   * received was traced to `reason: "assistant_thinking"` in the log: the model
   * had written its answer inside a `thinking` block, and with `showThinking`
   * off that block was dropped. Nothing was broken and nothing was logged above
   * info — the reply simply did not exist as far as delivery was concerned, and
   * it took a log forensics pass to establish that. So an unowned turn that
   * opens with a thinking block the flag would hide is a warn, with the length
   * that made it worth noticing.
   *
   * A NON-EMPTY such block is dropped by renderBlock too, so this is still a
   * shape worth seeing in the log. Nothing about the claim
   * itself depends on the block's content — `shipBlock` decides delivery, as
   * it does for every other block.
   */
  private claimFirstUnownedEvent(content: unknown[]): void {
    let reason = "assistant_event";
    let openedWithHiddenThinking = false;
    let chars = 0;
    for (const block of content) {
      if (isTextBlock(block)) { reason = "assistant_text"; break; }
      if (isThinkingBlock(block)) {
        reason = "assistant_thinking";
        openedWithHiddenThinking = !this.showThinking;
        // TRIMMED, because that is the length the delivery rule reads: a
        // whitespace-only block is the `omitted` residue and delivers nothing,
        // and the warn must not claim otherwise.
        chars = block.thinking.trim().length;
        break;
      }
      if (isToolUseBlock(block)) { reason = "assistant_tool_use"; break; }
    }

    this.claimUnownedTurn(reason);

    if (openedWithHiddenThinking) {
      log.warn(
        { session: this.sessionKey, chars },
        chars > 0
          ? "Unowned SDK turn opened with a thinking block (showThinking off); dropping it, not delivered"
          : "Unowned SDK turn opened with an empty thinking block (showThinking off); nothing to route",
      );
    }
  }

  /**
   * Hand one completed content block to the turn's delivery sink.
   *
   * Awaited by the event loop, which is what keeps blocks in model order: the
   * next SDK event is not pulled until this one has shipped. A send that fails
   * is logged and swallowed — a dead channel must not abort a turn that is
   * still doing useful work.
   *
   * INACTIVITY ACCOUNTING IS SUSPENDED FOR THE DURATION OF THE SEND.
   *
   * The inactivity timer exists to notice a MODEL that has stopped producing.
   * A slow channel is not that, but it used to look exactly like it: the timer
   * was refreshed on the event that carried this block and then we sat in
   * `await onBlock`, unable to refresh again, because refreshes only happen
   * when we consume an SDK event and we are no longer consuming any. Real
   * events kept arriving and piling up in the SDK's own queue, invisible to
   * the timer. A wedged iMessage send therefore ran the clock down on a
   * perfectly healthy turn and killed the session — the owner got his late
   * block AND a spurious timeout error.
   *
   * So the timer is disarmed before the await and re-armed after, and delivery
   * gets its own, much shorter budget instead. A block that blows that budget
   * is abandoned: logged, reported to the sink as abandoned, turn continues.
   * The turn is never killed for it.
   *
   * ABANDONMENT IS DECIDED HERE, NOT DEFERRED TO THE LATE PROMISE. The promise
   * is left running because there is no cancellation to hand a channel, but the
   * block's OUTCOME OF RECORD is settled the moment we give up on it — the sink
   * is told (`onBlockAbandoned`) before the next block is handed over. Letting
   * the late promise write the outcome instead is what let block B's transcript
   * entry overtake block A's, or made A's vanish entirely when its send never
   * settled at all.
   */
  private async shipBlock(block: ResponseBlock, shippedTo?: ShippedBlock[]): Promise<void> {
    if (block.type === "thinking" && !this.showThinking) {
      // DROPPED, with a warn that records the length. Under `omitted` a
      // non-empty thinking block is a summary of what the model wrote, not
      // the words themselves (see the header), and a summary delivered as a
      // reply puts words in the model's mouth. Empty thinking blocks are the
      // normal case and stay silent, so this cannot flood the log; the rate
      // of these warns is the signal that the model is still composing
      // replies in thinking blocks. Remembered for the end of the turn: a
      // turn whose only content was a dropped thinking block must resolve
      // silent, without the "no reply text" warn an empty turn gets.
      const chars = block.text.trim().length;
      if (chars > 0) {
        this.droppedThinkingThisTurn = true;
        this.undeliveredReplyPending = true;
        log.warn(
          { session: this.sessionKey, chars },
          "non-empty thinking block dropped (showThinking off)",
        );
      }
      return;
    }
    const rendered = this.prepareBlock(block);
    if (!rendered) return;
    const outgoing = rendered.outgoing;

    const req = this.currentRequest;
    const onBlock = req?.onBlock;
    if (!req || !onBlock) {
      if (!this.unownedTurnDropLogged) {
        this.unownedTurnDropLogged = true;
        // ERROR, not warn: this is the one path on which a block the model
        // actually wrote reaches nobody and is never retried. Silent loss of
        // the owner's reply is the worst failure this subsystem has, so it must
        // not sit at a level that routine log reading skips. Latched to once
        // per turn so a chatty orphan turn cannot flood the log. Logged HERE,
        // at the drop, rather than at claim time: a turn that claims nothing
        // because it opened with a tool call has lost no content yet.
        log.error(
          { session: this.sessionKey },
          "Unowned SDK turn has no default delivery target; DROPPING the content block",
        );
      }
      return;
    }

    // A text block reaching the sink is the model having said its piece; any
    // earlier dropped-thinking episode is moot from here.
    if (block.type === "text") this.undeliveredReplyPending = false;
    // Counted for every call, tracked or not: `seq` must match the sink's count.
    const seq = this.nextBlockCall(req);
    shippedTo?.push({ req, text: rendered.text, outgoing, seq });
    await this.deliverCompletedBlock(req, rendered.text, outgoing);
    // Browser clients share the same owner session: one web outlet per block,
    // even when several requests joined. Provider delivery remains unchanged.
    const seen = new Set([req.replyContext?.channel]);
    for (const joined of this.mergedRequests) {
      if (!joined.mirrorJoined || !joined.onBlock || seen.has(joined.replyContext?.channel)) continue;
      seen.add(joined.replyContext?.channel);
      const joinedSeq = this.nextBlockCall(joined);
      shippedTo?.push({ req: joined, text: rendered.text, outgoing, seq: joinedSeq });
      await this.deliverCompletedBlock(joined, rendered.text, outgoing);
    }
  }

  /**
   * What one block would put on the wire, or null when it ships nothing:
   * `text` the model's words as rendered (renderBlock), `outgoing` the same
   * with the fabricated-marker advisory when one is due. The outlet rules
   * every model-text outlet runs (src/agent/CLAUDE.md "Markers").
   */
  private prepareBlock(block: ResponseBlock): { text: string; outgoing: string } | null {
    if (block.type === "thinking" && !this.showThinking) return null;
    // A scaffold leak is reported once per turn at `result`, over the same
    // per-block filter — not logged again here.
    const rendered = renderBlock(block, this.showThinking);
    if (rendered.kind !== "ship") return null;

    // MARK, DON'T TRUNCATE. The model wrote a line shaped like a fresh inbound
    // message (`[imessage · …]`, `[group "X"] Sender:`, `<tomo-event …>`,
    // `System: …`) and, left alone, tends to answer it as if a person had.
    // The surrounding words are usually a real reply, so the block ships whole
    // with an advisory on top. Applied HERE and not in renderBlock because
    // renderBlock also builds the transcript, which must stay verbatim.
    //
    // COUNTED AT DETECTION, WHICH IS WHY IT IS RECORDED HERE. This block may
    // still never reach anybody: there may be no delivery sink (the unowned
    // -turn drop below), the sink may refuse it as agent-error/silent/NO_REPLY
    // text, or a suppressed turn may throw it away. The question the counter
    // answers is "how often does the model fabricate a marker", not "how often
    // did a marked message land", so it fires on the model's output and the
    // log line says "detected", not "delivered".
    recordFabricatedMarkers(this.sessionKey, rendered.fabricatedMarkers);
    const outgoing = rendered.fabricatedMarkers.length > 0
      ? markFabricatedText(rendered.text)
      : rendered.text;
    return { text: rendered.text, outgoing };
  }

  /** This turn's record of the main-thread message `uuid` (turnMessages), started if new. */
  private messageRecord(uuid: string | undefined): { blocks: ResponseBlock[]; shipped: ShippedBlock[] } | undefined {
    if (!uuid) return undefined;
    let record = this.turnMessages.get(uuid);
    if (!record) {
      record = { blocks: [], shipped: [] };
      this.turnMessages.set(uuid, record);
    }
    return record;
  }

  /** A new turn (or the end of one): its blocks, messages and held cut-off reply start over. */
  private resetTurnBlocks(): void {
    this.parts = [];
    this.turnMessages.clear();
    this.heldPartial = null;
    this.blockCalls.clear();
  }

  /** The index of the call to `req.onBlock` about to be made (counted whether or not it is tracked). */
  private nextBlockCall(req: TurnRequest): number {
    const seq = this.blockCalls.get(req) ?? 0;
    this.blockCalls.set(req, seq + 1);
    return seq;
  }

  /** Ship the reply held as cut off (heldPartial): the turn went on past it. */
  private async flushHeldPartial(): Promise<void> {
    const held = this.heldPartial;
    if (!held) return;
    this.heldPartial = null;
    await this.shipBlock(held.block, this.messageRecord(held.uuid)?.shipped);
  }

  /**
   * A later message `supersedes` these: their blocks leave `parts` (so the
   * turn's response no longer carries them) and each one shipped is taken
   * back through its request's `onBlockRetract`. A held cut-off reply among
   * them is never sent. Unknown uuids (a user message, an earlier turn) are
   * left alone.
   *
   * Decided (owner, 12/12): a superseded block is not part of the turn's
   * answer, so it leaves the response, and with it an `always` transcript,
   * even where the channel could not take it back (iMessage, Telegram). An
   * `on-delivery` entry already written for a block the web view then drops
   * stays. Both are rare: the SDK supersedes only after a refusal fallback or
   * a response it dropped.
   */
  private async dropSuperseded(uuids: readonly unknown[]): Promise<void> {
    let dropped = 0;
    for (const uuid of uuids) {
      if (typeof uuid !== "string") continue;
      const record = this.turnMessages.get(uuid);
      if (!record) continue;
      this.turnMessages.delete(uuid);
      if (this.heldPartial?.uuid === uuid) this.heldPartial = null;
      const gone = new Set(record.blocks);
      this.parts = this.parts.filter((part) => !gone.has(part));
      dropped += record.blocks.length;
      for (const shipped of record.shipped) {
        try {
          await shipped.req.onBlockRetract?.(shipped.text, shipped.outgoing, shipped.seq);
        } catch (err) {
          log.warn({ err, session: this.sessionKey }, "Could not take back a superseded block");
        }
      }
    }
    if (dropped > 0) log.info({ session: this.sessionKey, blocks: dropped }, "Dropped blocks a later assistant message supersedes");
  }

  private async deliverCompletedBlock(req: TurnRequest, text: string, outgoing: string): Promise<void> {
    const outstanding: OutstandingDelivery = { req, abandoned: false };
    this.outstandingDelivery = outstanding;
    this.deliverySuspensions++;
    this.clearActivityTimeout();
    try {
      await withDeliveryTimeout(
        Promise.resolve(req.onBlock!(text, outgoing)),
        DELIVERY_TIMEOUT_MS,
        `Block delivery timed out after ${formatTimeout(DELIVERY_TIMEOUT_MS)}`,
      );
    } catch (err) {
      log.error({ err, session: this.sessionKey }, "Per-block delivery failed");
      this.abandonDelivery(outstanding);
    } finally {
      if (this.outstandingDelivery === outstanding) this.outstandingDelivery = null;
      this.deliverySuspensions--;
      // Back on the clock, with a FULL window: the turn has been making
      // progress the whole time, it was only our accounting that was paused.
      this.refreshActivityTimeout();
    }
  }

  /**
   * Report this block to the sink as given up on, exactly once. The send
   * itself keeps running — there is no cancellation to hand a channel — but
   * its OUTCOME OF RECORD is settled here, in order, at the moment we stop
   * treating it as pending.
   */
  private abandonDelivery(outstanding: OutstandingDelivery): void {
    if (outstanding.abandoned) return;
    outstanding.abandoned = true;
    outstanding.req.onBlockAbandoned?.();
  }

  private async handleEvent(event: SDKMessage): Promise<void> {
    this.lastActivity = Date.now();
    // A RETIRED SESSION HANDLES NOTHING. close() rejected every request, but
    // the SDK can still hand over events it had already buffered — and the
    // event loop may have been parked in `await onBlock` when close() ran.
    // With no current request, the next assistant event would be claimed as
    // an unowned turn and shipped to the default target: text from a turn
    // the owner just stopped with /rewind, arriving after the rewind reply.
    if (!this.alive) return;
    this.refreshActivityTimeout();

    // Everything the SDK says ABOUT the turn (retry, rate limit, refusal, tool
    // progress, typed error, model, suggestion) goes to the watch bus for the
    // web UI. Observability only: it never touches turn state.
    const signal = sdkSignalOf(event);
    if (signal) this.publishSignal(signal);

    // Events originating inside a subagent (Agent tool) carry
    // parent_tool_use_id. They must never reach the channel-facing callbacks:
    // the subagent's interim narration would ship to the user as Tomo's own
    // words mid-turn, and its text would pollute `parts` (so it could also
    // surface in the final response — or be silently dropped, depending on
    // whether a request happened to be in flight when the block arrived).
    // The subagent's outcome reaches the user when the main agent folds the
    // Agent tool result into its own reply.
    const parentToolUseId = (event as { parent_tool_use_id?: string | null }).parent_tool_use_id ?? null;
    if (parentToolUseId) {
      this.logSubagentEvent(event, this.subagentTypeById.get(parentToolUseId) ?? "subagent");
      return;
    }

    // Which of our messages this turn has consumed so far: each is reported
    // once, the first frame that names it. Observability only.
    if (event.type === "assistant") this.publishRead(event);

    // An `assistant` event carries COMPLETE content blocks. There are no
    // deltas to reassemble (#292 removed streaming), so this is the earliest
    // moment a block is finished and can ship. Waiting for `result` instead is
    // what left the owner unanswered for the length of a turn.
    //
    // WHAT AWAITING shipBlock DOES AND DOES NOT BUY US. It orders our own
    // sends: the next SDK event is not handled until this block has reached
    // the channel, so blocks arrive in model order. It does NOT hold back the
    // CLI. `Query.readMessages()` (SDK 0.3.246) drains the transport into an
    // internal queue on its own schedule, independent of how fast we consume
    // it — so by the time block A is on the owner's phone the CLI has very
    // likely already started, and may already have finished, the tool_use that
    // A precedes. Blocking the CLI is not something this layer can do and is
    // not what the feature needs: the requirement is "my text reaches him
    // while the turn is still running", which is exactly what awaiting here
    // delivers.
    if (event.type === "assistant" && event.message?.content) {
      this.turnSawAssistant = true;
      // CLAIM ON THE FIRST EVENT OF THE TURN, WHATEVER IT CARRIES.
      //
      // An assistant event with no owner is an SDK-initiated (autonomous /
      // task-notification) turn, and it is in flight from this instant — even
      // when its first event is only a root `tool_use` and the text comes
      // minutes later. Claiming here is what makes `isBusy()` true for the
      // whole of such a turn, so a heartbeat, cron or user `send()` queues
      // behind it instead of stealing `currentRequest` (and clearing `parts`)
      // out from under it and receiving its text in the wrong sink.
      if (!this.currentRequest) this.claimFirstUnownedEvent(event.message.content);

      // AN API ERROR MESSAGE IS NOT A REPLY. When a request fails, the CLI
      // writes the failure as a synthetic assistant message: `error` names the
      // kind and the text is its own error line ("Not logged in · Please run
      // /login", "API Error: 529 …"). Shipping that text put a raw CLI error in
      // the owner's chat as if the model had said it, and kept it in `parts`
      // as the turn's answer. It is held here instead and becomes the turn's
      // failure at the result (handleResult), unless the turn goes on.
      const apiError = signal?.kind === "error" ? signal.error : undefined;
      if (apiError) {
        const lines: string[] = [];
        for (const block of event.message.content) if (isTextBlock(block)) lines.push(block.text);
        this.turnApiError = { kind: apiError, text: lines.join("\n").trim() };
      } else {
        this.turnApiError = null;
        this.turnHadModelFrame = true;
      }

      // `supersedes`: earlier messages of this turn the SDK takes back (a
      // refusal fallback, a response the CLI dropped). Out of `parts`, and
      // taken back where they were shipped, before this one goes out. Then a
      // reply held as cut off (`aborted`) that was not taken back goes out:
      // the turn went on past it.
      const frame = event as { uuid?: string; aborted?: boolean; supersedes?: unknown };
      if (Array.isArray(frame.supersedes) && frame.supersedes.length > 0) await this.dropSuperseded(frame.supersedes);
      // Not on the CLI's synthetic API-error message: that is the failure
      // arriving, not the turn going on, and the held reply goes out with the
      // error as one message (handleResult). A real frame after it flushes it.
      if (this.heldPartial && !apiError) await this.flushHeldPartial();
      const record = this.messageRecord(frame.uuid);

      for (const block of event.message.content) {
        if (apiError && (isTextBlock(block) || isThinkingBlock(block))) continue;
        // A tool call is work whatever frame announced it: never "nothing ran".
        if (apiError && isToolUseBlock(block)) this.turnHadModelFrame = true;
        if (isTextBlock(block) && frame.aborted === true) {
          // Cut short, possibly mid-word: held (see heldPartial), with the
          // mark, and kept in `parts` as a partial reply, not a finished one.
          if (!block.text.trim()) continue;
          if (this.heldPartial) await this.flushHeldPartial();
          const partial: ResponseBlock = { type: "text", text: block.text, partial: true };
          this.parts.push(partial);
          record?.blocks.push(partial);
          this.heldPartial = { ...(frame.uuid ? { uuid: frame.uuid } : {}), block: partial };
          log.info({ session: this.sessionKey, chars: block.text.length }, "Assistant message cut short (aborted); holding it until the turn ends");
        } else if (isTextBlock(block)) {
          const text: ResponseBlock = { type: "text", text: block.text };
          this.parts.push(text);
          record?.blocks.push(text);
          await this.shipBlock(text, record?.shipped);
        } else if (isThinkingBlock(block)) {
          // Kept as a typed block; whether it reaches the channel is decided
          // by renderBlock from the TYPE, never from the text.
          // `redacted_thinking` carries no readable text and never gets here.
          const thinking: ResponseBlock = { type: "thinking", text: block.thinking };
          this.parts.push(thinking);
          record?.blocks.push(thinking);
          await this.shipBlock(thinking, record?.shipped);
        } else if (isToolUseBlock(block)) {
          this.toolUsesSinceResult++;
          if (block.id) this.pendingToolNames.set(block.id, block.name);
          const issuer = this.currentRequest?.replyContext;
          if (block.id && issuer) this.pendingToolTurns.set(block.id, issuer);
          if (block.id && (block.name === "Agent" || block.name === "Task")) {
            const subType = (block.input as { subagent_type?: string } | undefined)?.subagent_type;
            if (subType) this.subagentTypeById.set(block.id, subType);
          }
          log.info({ tool: block.name }, summarizeToolInput(block.name, block.input));
          this.publishToolStart(block);
        }
      }
    }

    if (event.type === "user" && event.message?.content && (event as { isReplay?: boolean }).isReplay === true) {
      this.matchSteerEchoes(event.message.content);
    }

    if (event.type === "user" && event.message?.content && Array.isArray(event.message.content)) {
      this.logToolResults(event.message.content);
    }

    this.handleSystemEvent(event);

    if (event.type === "tool_use_summary") {
      log.debug((event as { summary: string }).summary);
    }

    if (event.type === "result") {
      await this.handleResult(event as unknown as SdkResultLike);
    }
  }

  /**
   * The `system` events handleEvent reacts to: task tracking, background
   * task changes, MCP init status, informational notices, compaction.
   * Synchronous, in the order handleEvent has always run them.
   */
  private handleSystemEvent(event: SDKMessage): void {
    if (isTaskSystemMessage(event as { type?: string; subtype?: string })) {
      this.publishTasks(this.taskTracker.apply(event as unknown as TaskSystemMessage));
    }

    if (event.type === "system" && (event as { subtype?: string }).subtype === "background_tasks_changed") {
      const tasks = (event as { tasks?: Array<{ task_id: string; ambient?: boolean }> }).tasks ?? [];
      const hadTasks = this.backgroundTaskIds.size > 0;
      this.backgroundTaskIds = new Set(tasks.filter((t) => !t.ambient).map((t) => t.task_id));
      this.ambientTaskIds = new Set(tasks.filter((t) => t.ambient).map((t) => t.task_id));
      if (this.backgroundTaskIds.size === 0) {
        if (hadTasks) {
          this.awaitingTaskReport = true;
          this.awaitingTaskReportSince = Date.now();
        }
        this.notifyBackgroundIdle();
      }
    }

    if (event.type === "system" && (event as { subtype?: string }).subtype === "init" && this.onInit) {
      try { this.onInit(); } catch (err) { log.warn({ err, session: this.sessionKey }, "Init callback threw"); }
    }

    if (event.type === "system" && (event as { subtype?: string }).subtype === "init" && this.onMcpStatus) {
      const connections = sanitizeMcpConnections((event as { mcp_servers?: unknown }).mcp_servers);
      if (connections) {
        try { this.onMcpStatus(connections); } catch (err) { log.warn({ err, session: this.sessionKey }, "MCP status callback threw"); }
      }
    }

    if (event.type === "system" && event.subtype === "informational") {
      logInformational(event, this.sessionKey);
      try { this.onInformational?.(event); } catch (err) { log.warn({ err, session: this.sessionKey }, "Informational callback threw"); }
    }

    if (event.type === "system" && (event as { subtype?: string }).subtype === "compact_boundary") {
      this.compactedSinceLastResult = true;
      const compact = event as { compact_metadata?: { pre_tokens?: number; post_tokens?: number; trigger?: unknown } };
      const trigger = compact.compact_metadata?.trigger;
      log.info(
        { pre: compact.compact_metadata?.pre_tokens, post: compact.compact_metadata?.post_tokens },
        "Context compacted",
      );
      watchBus.publish({
        type: "compact",
        ...(this.sessionKey ? { sessionKey: this.sessionKey } : {}),
        preTokens: compact.compact_metadata?.pre_tokens,
        postTokens: compact.compact_metadata?.post_tokens,
        ...(trigger === "auto" || trigger === "manual" ? { trigger } : {}),
      });
    }
  }

  /** The end of a turn: a `result` event that belongs to this session's current turn. */
  private async handleResult(result: SdkResultLike): Promise<void> {
    if (this.attributeResult(result) === "foreign") return;
    this.turnSawAssistant = false;
    this.publishTasks(this.taskTracker.endTurn());

    if (result.session_id) {
      this.sessionId = result.session_id;
    }

    const {
      costUsd: turnCost,
      totalCost,
      tokens: { input, output, cacheRead, cacheCreated },
      baseline,
    } = this.turnUsage(result);
    this.recordResultUsage(result);

    // A NON-SUCCESS RESULT IS STILL THE END OF THE TURN — but not a
    // successful one. `subtype` names why the CLI stopped early (budget, an
    // execution error; a max-turns result is an ordinary end now, see
    // describeResultFailure); `is_error` on a `success` result marks a
    // turn that ended on an API error, with the error text in `result`.
    // Neither throws: the SDK yields these like any other result, so
    // without this branch they resolved as ordinary turns — the owner got
    // partial text or the generic "I'm not sure how to respond to that.",
    // cron recorded a clean run, and nothing was logged.
    // A turn the owner stopped ends on an error-shaped result (the CLI was
    // interrupted). That is what he asked for: no failure, no error notice.
    const stopped = this.stopRequestedFor !== null && this.stopRequestedFor === this.currentRequest;
    this.stopRequestedFor = null;
    if (stopped) {
      this.publishSignal({ kind: "stopped" });
      if (this.currentRequest?.replyContext) this.currentRequest.replyContext.stopped = true;
    }
    const apiError = this.turnApiError;
    const nothingRan = !this.turnHadModelFrame && this.mergedRequests.length === 0 && this.pendingSteers.length === 0;
    this.turnApiError = null;
    this.turnHadModelFrame = false;
    const failure = stopped ? null : describeResultFailure(result, apiError ? { ...apiError, nothingRan } : undefined);
    if (failure) {
      log.warn(
        { session: this.sessionKey, subtype: result.subtype, errors: result.errors, turns: result.num_turns },
        "SDK turn ended on an error result",
      );
    }

    // Store result stats, get context usage, then resolve
    this.compactedSinceLastResult = false;
    this.lastResult = {
      costUsd: turnCost,
      inputTokens: input,
      outputTokens: output,
      cacheReadTokens: cacheRead,
      cacheCreationTokens: cacheCreated,
      contextUsed: 0,
      contextMax: 0,
      usageBaseline: baseline,
    };

    // Await context usage before resolving so stats are complete
    await this.logContextUsage(result, turnCost, totalCost, input, output, cacheRead, cacheCreated);

    // The turn is over. Its blocks have ALREADY shipped, one by one, as they
    // completed; what is assembled here is only the response string — the
    // transcript, the log line, and the value send()/steer() resolve with.
    // TEXT ONLY IN THE RESULT. When no assistant frame carried text but the
    // result has some (it is the turn's final text), it becomes the turn's
    // closing text block and goes through the same path as any other:
    // rendered (scaffold filter, fabricated-marker advisory), shipped to the
    // sink, and joined into the response below. Never when frames did carry
    // text: the result repeats it.
    // A reply cut short: shipped now with its mark, or, when the turn failed,
    // handed to the failure so the owner gets the text and the error as one
    // message (TurnRunner). Only for the request it belongs to: a joined
    // request rejected with the same error must not send it again.
    const held = this.heldPartial;
    this.heldPartial = null;
    if (held) {
      const turnId = this.currentRequest?.replyContext?.turnId;
      // Without a TurnRunner request behind it (an autonomous turn), it ships here.
      // Prepared only on the hand-off path: shipBlock prepares its own, and
      // preparing twice counts a fabricated marker twice.
      const prepared = failure && this.currentRequest?.onBlock && turnId ? this.prepareBlock(held.block) : undefined;
      if (prepared === null) {
        // Nothing to put on the wire (renderBlock refused it): nothing to hand over either.
      } else if (failure && prepared && turnId) {
        // The same requests shipBlock mirrors a block to.
        const turnIds = [turnId];
        const seen = new Set([this.currentRequest?.replyContext?.channel]);
        for (const joined of this.mergedRequests) {
          const id = joined.replyContext?.turnId;
          if (!joined.mirrorJoined || !joined.onBlock || !id || seen.has(joined.replyContext?.channel)) continue;
          seen.add(joined.replyContext?.channel);
          turnIds.push(id);
        }
        failure.partialReply = { ...prepared, turnIds };
        // Handed to the sink as shipBlock would have: the model said its piece.
        this.undeliveredReplyPending = false;
      }
      else await this.shipBlock(held.block, this.messageRecord(held.uuid)?.shipped);
    }
    if (!failure && !stopped && !this.parts.some((part) => part.type === "text")) {
      const finalText = result.result?.trim();
      if (finalText) {
        this.parts.push({ type: "text", text: finalText });
        await this.shipBlock({ type: "text", text: finalText });
      }
    }
    const rendered = renderResponseBlocks(this.parts, this.showThinking);
    if (rendered.scaffoldFiltered) {
      log.warn({ sessionKey: this.sessionKey }, "model scaffold leak filtered");
    }
    // A turn whose only content was a dropped thinking block resolves as a
    // bare NO_REPLY — silent to the channel, honest in the transcript —
    // rather than the generic fallback, which the runner WOULD deliver.
    // A turn that ended with NO text at all used to resolve as "I'm not
    // sure how to respond to that.", which the runner delivered. Every time
    // that line reached a channel it was a symptom (a result that belonged
    // to another turn, 2026-11-14), never an answer. Now it resolves
    // EMPTY_REPLY: silent to the channel, reported as not-a-success.
    // A turn the model ended on purpose (literal NO_REPLY, or a dropped
    // thinking block) stays an ordinary silent NO_REPLY.
    if (!rendered.text && !failure && !stopped && !this.droppedThinkingThisTurn) {
      log.warn(
        { session: this.sessionKey, turns: result.num_turns, subtype: result.subtype },
        "Turn ended with no reply text; resolving as an empty reply",
      );
    }
    const response = rendered.text || (this.droppedThinkingThisTurn || stopped ? "NO_REPLY" : EMPTY_REPLY);
    this.droppedThinkingThisTurn = false;
    this.resetTurnBlocks();
    this.unownedTurnDropLogged = false;
    const req = this.currentRequest;
    if (failure?.isAuthFailureBeforeAnyWork && this.resendAfterAuthFailure(req)) return;
    if (this.pendingSteers.length === 0) this.clearActivityTimeout();
    // A failed turn REJECTS its owner (blocks already shipped stay shipped;
    // the sink flushes their transcript slots on the rejection path) rather
    // than resolving with a note the block sink would deliver as if the
    // model had said it — bypassing the turn's error policy and reporting
    // a clean run to cron.
    let shown = this.isInteractiveTurn();
    if (failure) await req?.reject(failure);
    else await req?.resolve(response);
    const joinedError = failure ?? (!stopped && isAgentErrorResponse(response) ? new Error(response) : null);
    for (const m of this.mergedRequests) {
      if (failure && m.onJoined) await m.reject(failure);
      else {
        if (joinedError && m.replyContext) {
          m.replyContext.joinedFailure = { error: joinedError, shown };
          shown = true; // One of them says it, not each.
        }
        await m.resolve(STEER_MERGED);
      }
    }
    this.mergedRequests = [];
    this.currentRequest = null;
    this.promotedSteerText = null;

    if (this.pendingSteers.length > 0) {
      // Steered messages that missed this turn's tool boundaries were
      // queued by the CLI and run next. Promote only the FIRST as the
      // next turn's owner (it resolves with that turn's response); the rest
      // stay pending — if the CLI batches them into the promoted turn we
      // detect it via replay echoes (see matchSteerEchoes), otherwise
      // they're promoted in order by subsequent results.
      const [first, ...rest] = this.pendingSteers;
      this.pendingSteers = rest;
      this.currentRequest = first.req;
      this.onTurnClaimed();
      this.promotedSteerText = first.text;
    } else {
      this.clearActivityTimeout();
      this.notifyIdle();
    }
  }

  /**
   * ONE MORE TRY FOR A LOGIN REFUSED BEFORE ANY WORK.
   *
   * The first request of a freshly started CLI child (after a compact reload,
   * a restart) has been seen to fail with "Not logged in" and the next one,
   * moments later, to go through. Failing the turn there dropped the owner's
   * message for a state that had already passed. So the same message is put
   * on the input queue once more, and only when a second run cannot repeat
   * anything: the failed turn made no tool call and produced nothing of the
   * model's own (so no block of it shipped), no steered message is merged or
   * waiting, and nobody asked to stop it. A second failure (the account
   * really is logged out) fails the turn like any other.
   *
   * THE REQUEST NEVER LETS GO OF THE SESSION. It stays `currentRequest`
   * across the resend, so the session is busy throughout: nothing else can
   * claim it in between, and the retried turn can be steered into and stopped
   * like the first. True when the message was resent (the caller returns
   * without settling the request).
   */
  private resendAfterAuthFailure(req: TurnRequest | null): boolean {
    const owner = req as MessageRequest | null;
    if (!owner?.message || !this.alive || this.resentAfterAuthFailure.has(owner)) return false;
    if (this.mergedRequests.length > 0 || this.pendingSteers.length > 0 || this.stopRequestedFor === owner) return false;
    this.resentAfterAuthFailure.add(owner);
    log.warn({ session: this.sessionKey }, "Login refused before the turn did anything; sending the message once more");
    // A new client uuid: the result of the second run must name this send,
    // not the one that already ended (attributeResult).
    owner.message = { ...owner.message, uuid: randomUUID() };
    this.pushInput(owner.message, owner.replyContext?.requestId, owner.onPromptHandedOff);
    this.refreshActivityTimeout();
    return true;
  }
  /** Requests whose message was already resent once after a refused login. */
  private readonly resentAfterAuthFailure = new WeakSet<TurnRequest>();

  /**
   * Observability-only path for subagent events (parent_tool_use_id set):
   * log tool activity so subagent work shows up in the logs, but never touch
   * turn state (parts) or the owning request.
   */
  private logSubagentEvent(event: SDKMessage, agentName: string): void {
    if (event.type === "assistant" && event.message?.content) {
      for (const block of event.message.content) {
        if (isToolUseBlock(block)) {
          if (block.id) this.pendingToolNames.set(block.id, block.name);
          // A subagent can itself spawn a subagent — track the nested
          // Agent/Task id so its descendants log the right agent name too.
          if (block.id && (block.name === "Agent" || block.name === "Task")) {
            const subType = (block.input as { subagent_type?: string } | undefined)?.subagent_type;
            if (subType) this.subagentTypeById.set(block.id, subType);
          }
          log.info({ tool: block.name, agent: agentName }, summarizeToolInput(block.name, block.input));
          this.publishToolStart(block, agentName);
        }
      }
    }
    if (event.type === "user" && event.message?.content && Array.isArray(event.message.content)) {
      this.logToolResults(event.message.content, agentName);
    }
  }

  private publishSignal(signal: SdkSignal): void {
    if (signal.kind === "rate_limit" && signal.status === "rejected"
      && (signal.limit === "five_hour" || signal.limit === "seven_day")) {
      this.onSubscriptionLimit?.(signal.limit, signal.resetsAt);
    }
    if (signal.kind === "retry") {
      log.warn({ session: this.sessionKey, attempt: signal.attempt, max: signal.maxRetries, error: signal.error, status: signal.status },
        "SDK is retrying the API call");
    } else if (signal.kind === "refusal") {
      log.warn({ session: this.sessionKey, model: signal.model, fallback: signal.fallbackModel, category: signal.category }, "Model refused the request");
    } else if (signal.kind === "error") {
      log.warn({ session: this.sessionKey, error: signal.error }, "Assistant message ended on an API error");
    }
    watchBus.publish({ type: "sdk", ...(this.sessionKey ? { sessionKey: this.sessionKey } : {}), signal });
  }

  /** The request whose turn the owner asked to stop; its result is a clean end, not a failure. */
  private stopRequestedFor: TurnRequest | null = null;
  /**
   * SOFT STOP (the SDK's `interrupt()`): the CLI ends the running turn at its
   * next checkpoint and still yields a `result`, so the session, its SDK
   * child and its background tasks all stay. Unlike `interrupt(err)` below,
   * which fails the turn and closes the session. False when nothing is running.
   */
  async stop(): Promise<boolean> {
    const request = this.currentRequest;
    if (!this.alive || !request) return false;
    this.stopRequestedFor = request;
    try {
      await this.q.interrupt();
    } catch (err) {
      if (this.stopRequestedFor === request) this.stopRequestedFor = null;
      log.warn({ err, session: this.sessionKey }, "Could not stop the running turn");
      return false;
    }
    log.info({ session: this.sessionKey }, "Running turn stopped at the owner's request");
    return true;
  }

  /**
   * Stop ONE task (a subagent, a shell command) at the owner's request; the turn and the
   * session carry on, and the SDK reports the task as `stopped`. False when it could not be asked.
   */
  async stopTask(taskId: string): Promise<boolean> {
    if (!this.alive) return false;
    try { await this.q.stopTask(taskId); }
    catch (err) { log.warn({ err, session: this.sessionKey, taskId }, "Could not stop the task"); return false; }
    log.info({ session: this.sessionKey, taskId }, "Task stopped at the owner's request");
    return true;
  }

  /**
   * Move the foreground task a tool call started to the background: the blocking call returns
   * at once ("running in the background"), the turn continues, and the task reports back when
   * it settles. False when no foreground task matched, or the SDK refused.
   */
  async backgroundTask(toolUseId: string): Promise<boolean> {
    if (!this.alive) return false;
    try {
      const moved = await this.q.backgroundTasks(toolUseId);
      if (moved) log.info({ session: this.sessionKey, toolUseId }, "Task moved to the background at the owner's request");
      return moved;
    } catch (err) { log.warn({ err, session: this.sessionKey, toolUseId }, "Could not move the task to the background"); return false; }
  }

  /** Recent Bash commands by tool_use id (bounded), for the web task view's full command. */
  private toolCommands = new Map<string, string>();
  private rememberCommand(block: { id?: string; name: string; input?: Record<string, unknown> }): void {
    const command = block.input?.command;
    if (!block.id || block.name !== "Bash" || typeof command !== "string") return;
    this.toolCommands.set(block.id, command.slice(0, 64 * 1024));
    if (this.toolCommands.size > 256) this.toolCommands.delete(this.toolCommands.keys().next().value!);
  }
  /** The full command of a Bash tool call seen in this session, if remembered. */
  getToolCommand(toolUseId: string): string | undefined { return this.toolCommands.get(toolUseId); }

  private publishTasks(change: TaskChange | undefined): void {
    if (!change || !this.sessionKey) return;
    watchBus.publish({
      type: "tasks", sessionKey: this.sessionKey, tasks: change.tasks,
      ...(change.ended.length ? { ended: change.ended } : {}),
    });
  }

  private publishToolStart(
    block: { id?: string; name: string; input?: Record<string, unknown> },
    agent?: string,
  ): void {
    this.rememberCommand(block);
    if (block.id) this.pendingToolStarts.set(block.id, Date.now());
    watchBus.publish({
      type: "tool.start",
      ...(this.sessionKey ? { sessionKey: this.sessionKey } : {}),
      tool: block.name,
      ...(agent ? { agent } : {}),
      detail: clip(summarizeToolInput(block.name, block.input), TOOL_DETAIL_LIMIT),
    });
  }

  private logToolResults(content: unknown[], agent?: string): void {
    for (const block of content) {
      if (block && typeof block === "object" && "type" in block && block.type === "tool_result") {
        const tr = block as { tool_use_id?: string; content?: unknown; is_error?: boolean };
        const name = tr.tool_use_id ? this.pendingToolNames.get(tr.tool_use_id) : undefined;
        const startedAt = tr.tool_use_id ? this.pendingToolStarts.get(tr.tool_use_id) : undefined;
        const issuer = tr.tool_use_id ? this.pendingToolTurns.get(tr.tool_use_id) : undefined;
        if (tr.tool_use_id) {
          this.pendingToolTurns.delete(tr.tool_use_id);
          this.pendingToolNames.delete(tr.tool_use_id);
          this.pendingToolStarts.delete(tr.tool_use_id);
          this.subagentTypeById.delete(tr.tool_use_id);
        }
        const summary = summarizeToolResult(tr.content);
        log.info(
          { tool: name ?? "?", ...(tr.is_error ? { is_error: true } : {}), ...(agent ? { agent } : {}) },
          `${tr.is_error ? "[ERR] " : ""}${name ?? "?"} result: ${summary}`,
        );
        if (tr.is_error) this.mcpAuthRefresher.report(name, summary);
        watchBus.publish({
          type: "tool.end",
          ...(this.sessionKey ? { sessionKey: this.sessionKey } : {}),
          tool: name ?? "?",
          ok: !tr.is_error,
          ...(startedAt !== undefined ? { durationMs: Date.now() - startedAt } : {}),
          ...(agent ? { agent } : {}),
        });
        // Attributed to a turn only when that turn's own Bash call produced
        // it and the turn is still the one running.
        const turn = !agent && name === "Bash" && issuer !== undefined && issuer === this.currentRequest?.replyContext
          ? issuer : undefined;
        this.onToolResult?.(name ?? "?", tr.content, tr.is_error === true, turn);
      }
    }
  }

  /**
   * Steered-message bookkeeping from the CLI's replay events (requires the
   * --replay-user-messages flag, passed via extraArgs when config.steering
   * is on; non-replay user events never carry steered text verbatim, so
   * matching is restricted to isReplay events to avoid false positives).
   * Two shapes appear:
   *   - A pending steer's text echoed mid-turn → the CLI injected it into
   *     the in-flight turn at a tool boundary; fold it into this turn.
   *   - The promoted steer's own text echoed at its turn's start → the CLI
   *     batched the remaining queued steers into that promoted turn.
   */
  private joinRequest(req: MessageRequest, echoed: boolean): void {
    req.mirrorJoined = req.onJoined?.(this.currentRequest?.replyContext, echoed) ?? false;
    if (req.onJoined && this.currentRequest?.replyContext) this.currentRequest.replyContext.webJoined = true;
    // The joined message is now the latest one this turn answers.
    if (this.currentRequest?.replyContext && req.replyContext?.voice !== undefined) this.currentRequest.replyContext.voice = req.replyContext.voice;
    this.mergedRequests.push(req);
  }
  private matchSteerEchoes(content: unknown): void {
    if (this.pendingSteers.length === 0) return;

    const texts: string[] = [];
    if (typeof content === "string") {
      texts.push(content);
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (isTextBlock(block)) texts.push(block.text);
      }
    }

    for (const text of texts) {
      if (this.promotedSteerText !== null && text === this.promotedSteerText) {
        log.info(
          { session: this.sessionKey, count: this.pendingSteers.length },
          "Queued steered messages batched into the promoted turn",
        );
        // Assumed, not seen: a steer pushed after the promoted turn started
        // is still in this list, though the CLI may not have taken it.
        for (const entry of this.pendingSteers) this.joinRequest(entry.req, false);
        this.pendingSteers = [];
        return;
      }
      const idx = this.pendingSteers.findIndex((e) => e.text === text);
      if (idx !== -1) {
        const [entry] = this.pendingSteers.splice(idx, 1);
        this.joinRequest(entry.req, true);
        log.info({ session: this.sessionKey }, "Steered message joined the in-flight turn");
      }
    }
  }

  /**
   * Per-turn cost and tokens for this result (session stats), plus the
   * cumulative baseline the next resume must start from. See stepUsage.
   */
  private turnUsage(result: SdkResultLike): UsageStep {
    const step = stepUsage(this.seenUsage, result, this.sessionId);
    if (step.noBaseline) {
      log.info(
        {
          session: this.sessionKey,
          carriedTotalUsd: step.totalCost,
          baselineUsd: this.seenUsage.resume === "baseline" ? this.seenUsage.totalCost : undefined,
        },
        "First result after resume without a usable usage baseline; recording 0 cost for this turn",
      );
    }
    this.seenUsage = step.next;
    return step;
  }

  /**
   * This result's usage-ledger row. The row carries both the turn's delta and
   * the cumulative snapshot it ends on, and the ledger is where a resume
   * looks for its baseline first — so one append records both, and they
   * cannot disagree.
   *
   * The delta is measured against the last row that LANDED (`committedUsage`),
   * not the last result seen, and is computed only when this row's turn in
   * the session's write queue comes (`build`), after every earlier row of
   * this session has landed or failed. A row that fails to land leaves the
   * counters where they were: the next row carries its turn too.
   *
   * Every result goes through here, turns the CLI starts itself included.
   * Attribution is captured now, from the request that owns the turn; a turn
   * the CLI started itself has none ("background"). Bookkeeping: whatever
   * goes wrong here, the turn goes on.
   */
  private recordResultUsage(result: SdkResultLike): void {
    const tools = this.toolUsesSinceResult;
    this.toolUsesSinceResult = 0;
    const record = this.recordUsage;
    const sessionKey = this.sessionKey;
    if (!record || !sessionKey) return;
    const ctx = this.currentRequest?.replyContext;
    const usage = ctx?.usage ?? { source: "background" as const };
    const ts = Date.now();
    const sessionId = this.sessionId;
    let step: UsageStep | undefined;
    try {
      record(() => {
        step = stepUsage(this.committedUsage, result, sessionId);
        return {
          v: USAGE_LEDGER_VERSION,
          ts,
          sessionKey,
          ...(sessionId ? { sdkSessionId: sessionId } : {}),
          source: usage.source,
          ...(usage.jobId ? { jobId: usage.jobId } : {}),
          ...(usage.jobName ? { jobName: usage.jobName } : {}),
          ...(usage.taskId ? { taskId: usage.taskId } : {}),
          ...(ctx?.requestId ? { requestId: ctx.requestId } : {}),
          ...(usage.trigger ? { trigger: usage.trigger } : {}),
          ...(result.subtype !== "success" ? { subtype: result.subtype } : {}),
          // Unrounded: rounding is for display, never for the record.
          costUsd: step.costUsd,
          tokens: { ...step.tokens },
          ...(result.duration_ms !== undefined ? { durationMs: result.duration_ms } : {}),
          ...(result.duration_api_ms !== undefined ? { durationApiMs: result.duration_api_ms } : {}),
          ...(result.num_turns !== undefined ? { numTurns: result.num_turns } : {}),
          tools,
          ...(step.noBaseline ? { noBaseline: true as const } : {}),
          ...(step.models ? { models: step.models } : {}),
          ...(step.baseline ? { snapshot: step.baseline } : {}),
        };
      }, () => {
        if (step) this.committedUsage = step.next;
      });
    } catch (err) {
      log.warn({ err, session: sessionKey }, "Usage ledger row failed; turn unaffected");
    }
  }

  private async logContextUsage(
    result: { subtype: string; num_turns?: number; duration_ms?: number },
    turnCost: number, totalCost: number,
    input: number, output: number, cacheRead: number, cacheCreated: number,
  ): Promise<void> {
    const contextInfo = await (async () => {
      try {
        const ctx = await this.q.getContextUsage();
        const pct = Math.round(ctx.percentage);
        this.lastContextMax = ctx.maxTokens;
        if (this.estimatedReadingStreak >= ESTIMATED_READING_WARN_AFTER) {
          log.info(
            { session: this.sessionKey, afterTurns: this.estimatedReadingStreak },
            "Context usage readings recovered",
          );
        }
        this.estimatedReadingStreak = 0;
        if (this.lastResult) {
          this.lastResult.contextUsed = ctx.totalTokens;
          this.lastResult.contextMax = ctx.maxTokens;
          this.lastResult.contextBreakdown = ctx.categories
            .filter((c) => c.tokens > 0)
            .map((c) => ({ name: c.name, tokens: c.tokens }));
        }
        if (pct >= 80) {
          log.warn({ used: ctx.totalTokens, max: ctx.maxTokens, pct: `${pct}%` }, "Context nearing compaction");
        }
        return `${ctx.totalTokens}/${ctx.maxTokens} (${pct}%)`;
      } catch {
        // The SDK could not tell us. `approx` counts only this turn's own
        // tokens, so it is far below the real total — and the window it is
        // divided by used to be a hard-coded 1M. On a 200k model that reads as
        // a session that has just been emptied: the nudge ladder's latch
        // clears, and the next real reading re-issues housekeeping that has
        // already been done. Keep the last window we actually saw (0 if we
        // never saw one) and mark the reading estimated, so consumers can tell
        // "low" from "unknown".
        const approx = input + cacheRead + cacheCreated;
        if (this.lastResult) {
          this.lastResult.contextUsed = approx;
          this.lastResult.contextMax = this.lastContextMax;
          this.lastResult.contextEstimated = true;
        }
        // Skipping the nudge ladder on an estimated reading is the right call
        // per turn and the wrong thing to do in silence forever: a
        // getContextUsage() that has stopped working for good disables the
        // prune / daily / compact pressure nudges entirely, and the only
        // outward sign is a `tomo status` percentage that looks plausible and
        // low. Say so once the failure is clearly not transient.
        this.estimatedReadingStreak++;
        if (this.estimatedReadingStreak === ESTIMATED_READING_WARN_AFTER) {
          log.warn(
            { session: this.sessionKey, turns: this.estimatedReadingStreak },
            "Context usage unreadable for %d turns running — context-pressure nudges are suspended for this session",
            this.estimatedReadingStreak,
          );
        }
        return `~${approx}/${this.lastContextMax || "unknown"} (estimated)`;
      }
    })();

    log.info(
      {
        session: this.sessionKey,
        turns: result.num_turns,
        duration: `${result.duration_ms}ms`,
        cost: `$${turnCost.toFixed(4)}`,
        totalCost: `$${totalCost.toFixed(4)}`,
        tokens: `in:${input} out:${output}`,
        cache: `read:${cacheRead} created:${cacheCreated}`,
        context: contextInfo,
      },
      "Run completed (%s)", result.subtype,
    );
  }

  /**
   * Serialize the whole "wait for idle, then claim" sequence.
   *
   * Held only until the claim is made, never for the length of the turn, so a
   * second caller enters the section and starts its own wait as soon as the
   * first has dispatched. Nothing on the event-loop side takes this lock —
   * `claimUnownedTurn` is synchronous — so the section can never be waiting on
   * a turn that is waiting on it.
   */
  private claimLock: Promise<void> = Promise.resolve();

  private async withClaimLock<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.claimLock;
    let release!: () => void;
    this.claimLock = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /**
   * Take ownership of the next turn for `req` and dispatch it.
   *
   * ATOMIC CHECK-AND-CLAIM. `await waitForIdle(); this.currentRequest = req;`
   * was not: two woken waiters both observed an idle session and both claimed
   * (the second silently clearing the first's `parts`), and an unowned turn
   * could claim in the window between the wait resolving and the assignment,
   * after which the turn's text left through the wrong sink. Here the busy
   * check and the assignment are in ONE synchronous step with no await between
   * them, re-tested after every wake, so exactly one claimant can win — against
   * another `send()` and against `claimUnownedTurn` alike. The lock around it
   * keeps waiters in arrival order rather than letting them race on wake.
   */
  private async acquireTurn(req: MessageRequest): Promise<void> {
    await this.withClaimLock(async () => {
      for (;;) {
        if (!this.alive) throw new Error("Session is closed");
        if (!this.isBusy()) {
          this.currentRequest = req;
          this.onTurnClaimed();
          this.resetTurnBlocks();
          this.turnSawAssistant = false;
          this.turnApiError = null;
          this.turnHadModelFrame = false;
          this.refreshActivityTimeout();
          this.pushInput(req.message, req.replyContext?.requestId, req.onPromptHandedOff);
          return;
        }
        // Steered messages can keep the session busy past the turn that the
        // agent-level queue serialized against (they may run as a follow-up
        // turn), so wait for true idleness before dispatching.
        await new Promise<void>((resolve) => this.idleWaiters.push(resolve));
      }
    });
  }

  async send(options: SendOptions): Promise<string> {
    const { text, images, documents, onBlock, onBlockAbandoned, onBlockRetract, origin, silentDelivery, replyContext, onPromptHandedOff } = options;
    if (!this.alive) throw new Error("Session is closed");

    const content = buildContentBlocks(text, images, documents);

    return new Promise<string>((resolve, reject) => {
      const req: MessageRequest = {
        message: {
          type: "user",
          message: { role: "user", content: content as never },
          parent_tool_use_id: null,
          // Provenance. The SDK treats an absent origin as unattributed and
          // fails closed at its strict isHuman() gates, so a host relaying a
          // person's message must stamp {kind:"human"} explicitly; harness
          // turns (cron, continuity) carry their own kind. Omitted when the
          // caller gives none, which keeps the unattributed behaviour.
          ...(origin ? { origin } : {}),
        },
        resolve,
        reject,
        ...(onBlock ? { onBlock } : {}),
        ...(onBlockAbandoned ? { onBlockAbandoned } : {}),
        ...(onBlockRetract ? { onBlockRetract } : {}),
        ...(silentDelivery ? { silentDelivery } : {}),
        ...(onPromptHandedOff ? { onPromptHandedOff } : {}),
        replyContext,
      };
      // Rejects only if the session dies before the claim; once claimed, the
      // turn's own resolve/reject settle this promise.
      this.acquireTurn(req).catch(reject);
    });
  }

  /**
   * Inject a message into the in-flight turn instead of waiting behind it
   * (config `steering`). The CLI delivers it at the next tool-call boundary;
   * if the turn has no boundary left, the CLI queues it and runs it as the
   * next turn. Resolution:
   *   - merged into the in-flight turn → resolves with STEER_MERGED; the
   *     turn's owner request resolves with the combined response.
   *   - ran as its own follow-up turn → resolves with that turn's response.
   * Falls back to a plain send() when no turn is in flight.
   */
  async steer(options: SteerOptions): Promise<string> {
    const { text, images, documents, onBlock, onBlockAbandoned, onBlockRetract, origin, audience, join = {} } = options;
    const { replyContext, onJoined, canJoin, onHandedOff, onPromptHandedOff } = join;
    if (!this.alive) throw new Error("Session is closed");
    // Ingress may have observed a different turn before asynchronous prompt /
    // session preparation. Check at injection, with no await before enqueue.
    // Missing audience evidence fails closed for the owner's browser input,
    // which then goes back to the session's FIFO queue (SteerDeclinedError)
    // rather than around it through send().
    if (replyContext?.channel === "web" && (!this.isBusy() || !this.isInteractiveTurn() || canJoin?.() !== true)) {
      throw new SteerDeclinedError();
    }
    if (!this.isBusy()) return this.send({ text, images, documents, onBlock, onBlockAbandoned, onBlockRetract, origin, silentDelivery: false, replyContext, onPromptHandedOff });

    // THE TURN THIS IS JOINING MAY BE SILENT. A steered message is answered in
    // the in-flight turn's reply text, and a turn started with
    // `suppressDelivery` (heartbeat, LCM rollup, context nudge) never puts its
    // reply text on the owner's phone — so the answer to a question asked
    // mid-heartbeat used to vanish, with only "Cron output suppressed from
    // chat delivery" in the log. The note travels with the message because
    // that is the only place the model reliably reads it (owner's suggestion,
    // 2026-08-28).
    //
    // Best-effort by construction: if the CLI finds no tool boundary left it
    // queues this message and runs it as its OWN turn instead, whose reply
    // text does ship. The note is then merely redundant — the model answers
    // via send_message and stays silent in reply text — which is the cheap
    // side of the trade against an answer nobody ever sees.
    //
    // WHOSE QUESTION IT IS decides the target, not whose session is running:
    // a summoned-group message runs on the owner's dm: session behind a summon
    // reminder that says "reply in the group", and this note lands after it.
    // Naming the session key here would win by position and answer the group
    // privately to the owner, leaving the asker with nothing — the same
    // silence as above, one audience over.
    const targets = audience?.length ? audience : (this.sessionKey ? [this.sessionKey] : []);
    const injected = this.currentRequest?.silentDelivery === true && targets.length > 0
      ? `${text}\n${silentTurnSteerNote(targets)}`
      : text;

    const content = buildContentBlocks(injected, images, documents);

    return new Promise<string>((resolve, reject) => {
      const req: MessageRequest = {
        replyContext, onJoined,
        // priority "next" is the CLI's default for queued commands; set it
        // explicitly so mid-turn injection (drained at tool boundaries via
        // getCommandsByMaxPriority("next")) doesn't depend on the default.
        message: {
          type: "user",
          message: { role: "user", content: content as never },
          parent_tool_use_id: null,
          priority: "next",
          ...(origin ? { origin } : {}),
        },
        resolve,
        reject,
        ...(onBlock ? { onBlock } : {}),
        ...(onBlockAbandoned ? { onBlockAbandoned } : {}),
        ...(onBlockRetract ? { onBlockRetract } : {}),
      };
      // Keyed on the text the CLI actually received (note included) — that is
      // what it echoes back, and matchSteerEchoes compares verbatim.
      this.pendingSteers.push({ req, text: injected });
      this.pushInput(req.message, replyContext?.requestId, onPromptHandedOff);
      onHandedOff?.();
    });
  }

  getSessionId(): string | null {
    return this.sessionId;
  }

  /** Steered messages riding on the in-flight turn (merged or still pending). */
  steeredRequestCount(): number {
    return this.mergedRequests.length + this.pendingSteers.length;
  }

  /**
   * Stop the in-flight turn and retire the session: every request it holds
   * (owner, merged and pending steers) rejects with `err` rather than the
   * generic "Session is closed", so the manager can tell a deliberate stop
   * from a crash and never retries it. Same order as timeoutTurn.
   */
  interrupt(err: Error): void {
    this.failTurn(err);
    this.close();
  }

  /**
   * Resolves once the SDK event loop has ended — after close(), no further
   * event will be handled. Note the CLI child may still be exiting (and
   * appending its exit-time metadata to the transcript) after this resolves.
   */
  whenEventLoopDone(): Promise<void> {
    return this.eventLoopDone;
  }

  /**
   * Resolves once a CLOSED session is fully gone: its event loop has ended
   * AND the CLI child has exited, so it can no longer append exit-time
   * records to the transcript. Never rejects. Call it after close(); on a
   * live session it resolves at once (there is nothing to wait for).
   *
   * WAITS ON THE CHILD ITSELF, UNBOUNDED. The SDK's cleanup (asyncDispose)
   * stops waiting for the exit after about 2s, so on its own it can resolve
   * while the child is still writing. The child is read off the runtime
   * Query (`transport.process`, not in the SDK's types, so probed at
   * runtime); without it, the SDK's bounded wait is all there is.
   * Callers bound the whole wait (IDLE_REAP_CLOSE_WAIT_MS).
   */
  whenClosed(): Promise<void> {
    return this.closedSettled ?? Promise.resolve();
  }

  private closedSettled: Promise<void> | undefined;

  private async settleClose(child: CliChild | undefined): Promise<void> {
    const dispose = (this.q as unknown as { [Symbol.asyncDispose]?: () => Promise<void> })[Symbol.asyncDispose];
    await Promise.allSettled([
      typeof dispose === "function" ? dispose.call(this.q) : undefined,
      this.eventLoopDone,
      child ? childExited(child) : undefined,
    ]);
  }

  /** The CLI child process the runtime Query holds, when it exposes one. */
  private cliChild(): CliChild | undefined {
    const child = (this.q as unknown as { transport?: { process?: unknown } }).transport?.process as Partial<CliChild> | undefined;
    return child && typeof child.once === "function" && "exitCode" in child ? child as CliChild : undefined;
  }

  isAlive(): boolean {
    return this.alive;
  }

  private mcpLiveStatus?: McpLiveStatus;
  /** SDK-reported MCP connection state (bounded, one request in flight); null when unknown. */
  readMcpStatus(): Promise<McpConnection[] | null> {
    if (!this.alive) return Promise.resolve(null);
    return (this.mcpLiveStatus ??= new McpLiveStatus(this.q, () => this.alive)).read();
  }

  private skillsRead?: Promise<SkillList | null>;
  /**
   * The skills this session has loaded (the SDK's `supportedCommands()`,
   * sanitized: Claude Code's own commands left out). Bounded like the MCP
   * read: one request in flight, null when it does not answer in time, the
   * session is closed, or the Query lacks the method. The SDK declares it;
   * the runtime check is for an older SDK and for test fakes that leave it out.
   */
  async readSkills(timeoutMs = 1000): Promise<SkillList | null> {
    const runtimeQuery = this.q;
    if (!this.alive || typeof runtimeQuery.supportedCommands !== "function") return null;
    this.skillsRead ??= Promise.resolve().then(() => this.alive ? runtimeQuery.supportedCommands.call(this.q) : null).then(sanitizeSkillList)
      .catch(() => null).finally(() => { this.skillsRead = undefined; });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { return await Promise.race([this.skillsRead, new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); })]); }
    finally { clearTimeout(timer); }
  }

  /**
   * Ask the CLI to read the skills folder again (the SDK's `reloadSkills()`).
   * False when the Query lacks the method (an older SDK, a test fake);
   * rejects when the reload fails.
   * Only between turns: the caller holds the session (live-session-manager).
   */
  async reloadSkills(): Promise<boolean> {
    const runtimeQuery = this.q;
    if (!this.alive) throw new Error("Session is closed");
    if (typeof runtimeQuery.reloadSkills !== "function") return false;
    await runtimeQuery.reloadSkills.call(this.q);
    return true;
  }

  /**
   * Reconnect one MCP server of this session (the SDK's `reconnectMcpServer`).
   * Rejects when the SDK refuses or the reconnect fails, and when the Query
   * lacks the method (an older SDK, a test fake).
   */
  async reconnectMcpServer(serverName: string): Promise<void> {
    const runtimeQuery = this.q;
    if (!this.alive) throw new Error("Session is closed");
    if (typeof runtimeQuery.reconnectMcpServer !== "function") throw new Error("this SDK cannot reconnect an MCP server");
    await runtimeQuery.reconnectMcpServer.call(this.q, serverName);
  }

  /** Replace the live query's complete dynamic MCP set; null when the Query
   *  lacks the method (an older SDK, a test fake). */
  async setMcpServers(servers: Record<string, McpServerConfig>): Promise<McpSetServersResult | null> {
    const runtimeQuery = this.q;
    if (typeof runtimeQuery.setMcpServers !== "function") return null;
    return runtimeQuery.setMcpServers.call(this.q, servers);
  }

  /**
   * The end of a shell or Monitor task's output (the SDK's `get_task_output`
   * control request: at most the last 8 KiB, read-only, no model turn). The
   * method is present on the runtime Query but not in its type declarations,
   * so it is probed at runtime. Undefined when unavailable.
   */
  async getTaskOutput(taskId: string): Promise<{ output: string; size: number } | undefined> {
    if (!this.alive) return undefined;
    const runtimeQuery = this.q as unknown as { getTaskOutput?: (id: string) => Promise<{ output?: unknown; size?: unknown }> };
    if (typeof runtimeQuery.getTaskOutput !== "function") return undefined;
    const value = await runtimeQuery.getTaskOutput.call(this.q, taskId);
    if (!value || typeof value.output !== "string") return undefined;
    return { output: value.output, size: typeof value.size === "number" ? value.size : Buffer.byteLength(value.output) };
  }

  /**
   * Retire the session. Everything here is SYNCHRONOUS on purpose: shutdown
   * has a few seconds at most, and both of the things that used to be left
   * asynchronous cost the owner transcript entries.
   *
   * OPEN DELIVERY, ABANDONED HERE. A block whose send is still outstanding
   * holds an open transcript slot, and every slot behind it. Waiting for the
   * 60s delivery budget to expire (it is the only other thing that closes the
   * slot) means the flush that follows shutdown finds it still dangling. So we
   * give up on it now, in order, before anything else can be dispatched.
   *
   * IN-FLIGHT TURN, REJECTED HERE. `consumeEvents` also rejects it, but only
   * once the SDK's async iterator has actually ended — and it cannot end while
   * the event loop is parked in `await onBlock` on a wedged send. That left
   * the owner's turn pending for a full delivery budget after the daemon had
   * decided to exit, which is exactly the window shutdown does not have.
   */
  close(): void {
    // Read before q.close(): the transport is the SDK's, and closing may drop it.
    const child = this.closedSettled ? undefined : this.cliChild();
    this.alive = false;
    this.publishTasks(this.taskTracker.reset());
    this.notifyBackgroundIdle();
    this.onTurnClaimed();
    if (this.outstandingDelivery) this.abandonDelivery(this.outstandingDelivery);
    this.inputWaiter?.();
    this.q.close();
    this.failTurn(new Error("Session is closed"));
    this.closedSettled ??= this.settleClose(child);
  }
}
