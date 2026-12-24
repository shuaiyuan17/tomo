import {
  query,
  type Query,
  type SDKUserMessage,
  type SDKInformationalMessage,
  type SDKMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { randomUUID } from "node:crypto";
import { log } from "../logger.js";
import { sanitizeMcpConnections, type McpConnection } from "../mcp/live-status.js";
import { ModelHolds, readAhead } from "./model-holds.js";
import { QueryTooling } from "./query-tooling.js";
import { shortErrorMessage } from "../error-text.js";
import { watchBus } from "../watch/bus.js";
import { clip, TOOL_DETAIL_LIMIT } from "../watch/protocol.js";
import type { sdkOptions } from "./sdk-options.js";
import { silentTurnSteerNote } from "../continuity-defaults.js";
import type { UsageBaseline } from "../sessions/types.js";
import { isDmSessionKey } from "../sessions/keys.js";
import type { UsageRecorder } from "../usage/ledger.js";
import { SessionUsageMeter } from "./session-usage-meter.js";
import {
  STEER_MERGED,
  EMPTY_REPLY,
  SteerDeclinedError,
  TurnInterruptedError,
  describeResultFailure,
  type QueryResult,
  type SdkResultLike,
} from "./sdk-result.js";
import { DELIVERY_TIMEOUT_MS, formatTimeout, normalizeTimeoutMs, queryTimeoutError, withDeliveryTimeout } from "./turn-timeouts.js";
import { McpAuthRefresher, type McpAuthRefreshOutcome } from "./mcp-auth-refresh.js";
import { isAgentErrorResponse } from "./delivery-pipeline.js";
import { prepareReplyBlock, renderResponseBlocks, type ResponseBlock } from "./block-render.js";
import { summarizeToolInput, summarizeToolResult } from "./tool-summary.js";
import { ownerToolTitle } from "../web/session-tools.js";
import { buildContentBlocks, isTextBlock, isThinkingBlock, isToolUseBlock } from "./content-blocks.js";
import { isTaskSystemMessage, TaskTracker, type TaskChange, type TaskSystemMessage } from "./task-tracker.js";
import { sdkSignalOf, type SdkErrorKind, type SdkSignal } from "./sdk-signals.js";
import { logInformational } from "./sdk-informational.js";
import { ReadReceiptTracker, consumedUuidsOf } from "./read-receipts.js";
import { createClaimLock } from "../runtime/session.js";
import { withTimeout } from "./with-timeout.js";
import type { RuntimeSession, SessionBackgroundTasks, SessionTooling, ShellCall, StopOutcome } from "../runtime/session.js";

/** The SDK's per-message cancel, on its Query at runtime but not in its public types (`SDKControlCancelAsyncMessageRequest`). */
interface CancelsQueuedMessages { cancelAsyncMessage(uuid: string): Promise<boolean> }
/** What Stop's cancel came to: taken out of the CLI's queue, not (or never asked), or no answer within Stop's budget. */
type CancelAnswer = "cancelled" | "kept" | "unanswered";

/**
 * How long the owner's Stop waits for the CLI to answer (its cancel, then its
 * interrupt, sharing the one budget) before the turn is ended the hard way,
 * so a Stop always returns.
 */
const STOP_ANSWER_TIMEOUT_MS = 5_000;
/** Said once per process: Stop then interrupts a message it could have taken out of the CLI's queue. */
let warnedNoCancel = false;

/** The CLI's account of a queued command (untyped in the SDK; shape as observed on the CLI of SDK 0.3.357). */
interface CommandLifecycleFrame { type: "command_lifecycle"; command_uuid?: string; state?: string }
/** Client uuids of arrived results remembered for Stop: far more than the turns one Stop can race. */
const ARRIVED_RESULTS_KEPT = 64;

import type { MessageRequest, ReplyContext, SendOptions, SteerOptions, TurnRequest, UnownedTurnFactory } from "./turn-request.js";

/** A block handed to one request's `onBlock`, kept so `supersedes` can take it back. */
interface ShippedBlock {
  req: TurnRequest;
  text: string;
  outgoing: string;
  /** Which call to `req.onBlock` this was in the turn (0-based). */
  seq: number;
}

/** One block's in-flight delivery; `abandoned` keeps `onBlockAbandoned` to one call, whoever gives up first. */
interface OutstandingDelivery {
  req: TurnRequest;
  abandoned: boolean;
}

export interface LiveSessionSettings {
  /** Explicit hard subscription-window rejections from this particular CLI process. */
  onSubscriptionLimit?: (window: "five_hour" | "seven_day", resetsAt?: number) => void;
  timeoutMs?: number;
  /** Include `thinking` content blocks in the turn response (config.showThinking). */
  showThinking?: boolean;
  /**
   * An external MCP server's tool failed authorization: the host refreshes its
   * OAuth token and re-mounts it. Only an attempted exchange counts against the
   * session's retry budget; `skipped` (nothing to refresh, a login in progress)
   * costs nothing.
   */
  onMcpAuthError?: (serverName: string) => Promise<McpAuthRefreshOutcome> | McpAuthRefreshOutcome;
  /** Clock for the MCP auth-refresh rate window. Injected by tests. */
  now?: () => number;
  /**
   * `turn`: the running turn's context, only for a main-thread `Bash` result
   * that turn issued (not background output, a subagent's, or a late one).
   * `call`: a `Bash` result's command, a subagent's included.
   */
  onToolResult?: (toolName: string, content: unknown, isError: boolean, turn?: ReplyContext, call?: ShellCall) => void;
  /** Resuming an SDK session: its id and persisted usage baseline, from which per-turn deltas start (`turnUsage`). */
  resumeFrom?: { sdkSessionId: string; baseline?: UsageBaseline };
  /** One row per SDK result for the usage ledger. Must not throw (it is caught anyway). */
  recordUsage?: UsageRecorder;
  /** The SDK reported MCP connection state itself (system/init `mcp_servers`, name and state). Must not throw. */
  onMcpStatus?: (connections: McpConnection[]) => void;
  /** The SDK's `init` event arrived: a turn has started and the CLI has written the conversation's transcript. */
  onInit?: () => void;
  /**
   * The SDK sent a `system/informational` line (already logged by the
   * session). Must not throw (it is caught anyway).
   */
  onInformational?: (message: SDKInformationalMessage) => void;
  /** The SDK reported a subagent's start or resume: the tool call it came of, and its id. */
  onAgentStarted?: (callId: string | undefined, agentId: string) => void;
  /** The stream has the result of this tool call. */
  onToolAnswered?: (callId: string, failed: boolean) => void;
  /** A main-thread call's result came. `record`: what its transcript line holds. Must return at once and not throw. */
  onToolContent?: (callId: string, content: unknown, record: readonly unknown[]) => void;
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

/**
 * A `tool_progress` frame for a call older than the inactivity window. The CLI
 * sends these on a timer whatever the tool does, so a hung tool would hold the
 * turn open forever; a silent call gets about two windows.
 */
/** When the model finished writing this message's block: the stamp the CLI also puts on its record of the turn's calls. */
function finishedAt(event: SDKMessage): number {
  const now = Date.now(), at = Date.parse((event as { timestamp?: string }).timestamp ?? "");
  return at <= now ? at : now;
}

function isOverdueToolProgress(event: SDKMessage, windowMs: number): boolean {
  return event.type === "tool_progress" && event.elapsed_time_seconds * 1000 >= windowMs;
}

/** The Claude runtime's session (see runtime/session.ts for what the manager is owed, claude-runtime.ts for how one is opened). */
export class LiveSession implements RuntimeSession {
  /** RuntimeSession's capability groups: this session has both, as its own methods. */
  get tasks(): SessionBackgroundTasks { return this; }
  readonly tooling: SessionTooling;
  private q: Query;
  // Input messages waiting for the SDK to pull them through messageGenerator.
  // The SDK pumps this eagerly (writes to the CLI as soon as we yield), which
  // is what lets steer() inject a message while a turn is in flight.
  private inputQueue: SDKUserMessage[] = [];
  /** Called as the SDK takes a message off inputQueue (see messageGenerator). */
  private readonly onInputTaken = new WeakMap<SDKUserMessage, () => void>();
  /** Which messages the model run in flight holds (`onModelHolds`). */
  private readonly modelHolds = new ModelHolds();
  private inputWaiter: (() => void) | null = null;
  // The request that owns the in-flight turn: its callbacks receive the
  // turn's collected blocks and it resolves with the turn's full response.
  private currentRequest: TurnRequest | null = null;
  /**
   * A request whose message waits in the CLI's queue behind a turn the CLI
   * started itself (parkBehindCliTurn); `text`, a promoted steer's. The CLI's
   * turn has the session meanwhile (currentRequest: the unowned-turn target,
   * or none), and this one takes it back when that turn ends, or when the CLI
   * folds the message into it (foldParked).
   */
  private parked: { req: TurnRequest; text: string | null } | null = null;
  /**
   * The CLI turn now running, as its frames tell (docs/turn-dispatch-invariants.md,
   * F9; observed on the CLI of SDK 0.3.357): opened by its `system/init`, which
   * names the messages it was started with (`user_message_uuids`, none for a
   * turn the CLI started itself), closed by its result. `took`: the messages
   * of ours it has, from that init, an echo, a `command_lifecycle` `started`
   * or a stamped frame.
   */
  private cliTurn: { selfStarted: boolean; took: Set<string> } | null = null;
  /** This CLI has named a turn's messages on its `system/init`: one that names none is a turn it started itself. */
  private initsNameMessages = false;
  /** Messages the CLI reported `started` while no turn ran: the next init's turn is theirs, whatever it names. */
  private readonly startedBetweenTurns = new Set<string>();
  /** A claimant waiting in acquireTurn for the session, and how to wake it (stop takes it back). */
  private waitingClaim: { req: MessageRequest; wake: () => void } | null = null;
  /** Claimants Stop took back while they waited: acquireTurn leaves them unclaimed. */
  private readonly withdrawnClaims = new WeakSet<TurnRequest>();
  /** Whether the turn now in flight has produced any top-level assistant frame. */
  private turnSawAssistant = false;
  /** The CLI's API error text while it is the turn's last top-level assistant frame; never a reply (handleEvent). */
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
   * Live non-ambient background tasks as the SDK last reported them (the full
   * set, replaced), by task id. They outlive a turn; closing the session kills them.
   */
  private backgroundTasks = new Map<string, { runId: string; taskType?: string }>();
  /** Live ambient tasks: they hold no compact or retirement, but closing kills them, so the reaper waits. */
  private ambientTaskIds = new Set<string>();
  /** Last activity (created, handed out, or an SDK event): what the idle reaper measures from. */
  private lastActivity = Date.now();
  /** Full task records for the web "working now" panel (see task-tracker.ts). */
  private taskTracker = new TaskTracker();
  private backgroundIdleWaiters: Array<() => void> = [];
  /**
   * Ended background runs the model has not heard of yet, with when each ended
   * (ms epoch). The CLI reports one in a turn of its own, which looks idle until
   * its first event, or folds the report into the turn already running.
   */
  private dueTaskReports = new Map<string, number>();
  private turnStartWaiters: Array<() => void> = [];
  private parts: ResponseBlock[] = [];
  /** This turn's main-thread assistant messages by uuid, with their blocks and shipments, for `supersedes`. */
  private turnMessages = new Map<string, { blocks: ResponseBlock[]; shipped: ShippedBlock[] }>();
  /**
   * A reply the SDK marked `aborted` (in `parts`, marked `partial`), held: a
   * later frame or clean end ships it with the cut-off mark; a failed end hands
   * it to the failure (SdkResultError.partialReply).
   */
  private heldPartial: { uuid?: string; block: ResponseBlock; at: number } | null = null;
  /** Calls to each request's `onBlock` this turn (ShippedBlock.seq). Reset with `parts`. */
  private blockCalls = new Map<TurnRequest, number>();
  private sessionId: string | null = null;
  private alive = true;
  lastResult: QueryResult | null = null;
  /**
   * The SDK compacted after `lastResult`'s reading, so it overstates context:
   * the spawn gate treats it as unknown. Set by the PostCompact hook (before
   * any later tool call's hook) and the stream event; cleared by the next result.
   */
  compactedSinceLastResult = false;
  /** Cost, tokens and context readings of this session (session-usage-meter.ts). */
  private readonly usage: SessionUsageMeter;
  private eventLoopDone: Promise<void>;
  private sessionKey: string | undefined;
  private unownedTurnDropLogged = false;
  /** A non-empty thinking block was dropped this turn (showThinking off). */
  private droppedThinkingThisTurn = false;
  /**
   * A non-empty thinking block was dropped and no text block shipped since.
   * Read-and-cleared by the PostToolBatch hook (sdk-options), which asks the
   * model to say it again as text.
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
  private onAgentStarted: LiveSessionSettings["onAgentStarted"];
  private onToolAnswered: LiveSessionSettings["onToolAnswered"];
  private onToolContent: LiveSessionSettings["onToolContent"];
  // tool_use_id → tool name, to label tool_result log lines (the result event
  // carries only the use id).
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
   * disarmed and refreshes are ignored (see shipBlock).
   */
  private deliverySuspensions = 0;
  /**
   * The block whose `onBlock` is awaited (at most one), so `close()` can give
   * it up synchronously instead of leaving its slot open for the budget.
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
    this.onAgentStarted = settings.onAgentStarted;
    this.onToolAnswered = settings.onToolAnswered;
    this.onToolContent = settings.onToolContent;
    this.usage = new SessionUsageMeter({
      sessionKey,
      recordUsage: settings.recordUsage,
      resumeFrom: settings.resumeFrom,
      readContext: () => this.q.getContextUsage(),
      lastResult: () => this.lastResult,
    });
    // External MCP configs (OAuth bearer tokens and stdio env among them)
    // reach the CLI over stdin in the initialize request, never on its argv
    // (sdk-options.ts sets mcpServersDelivery: "initialize").
    this.q = query({ prompt: this.messageGenerator(), options: { ...options, mcpServersDelivery: "initialize" } });
    this.tooling = new QueryTooling(this.q, () => this.alive);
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
    // A client uuid on every send: the CLI stamps it back on the turn's frames
    // and result (`user_message_uuids`), for attributeResult and read receipts.
    msg.uuid ??= randomUUID();
    this.readReceipts.track(msg.uuid, requestId);
    if (onTaken) this.onInputTaken.set(msg, onTaken);
    this.inputQueue.push(msg);
    this.inputWaiter?.();
  }

  /** Push the message of a turn of its own (not a steer). */
  private pushOwnTurn(req: MessageRequest): void {
    const { message, onModelHolds } = req;
    this.pushInput(message, req.replyContext?.requestId, () => {
      if (onModelHolds && message.uuid) this.modelHolds.handedOff(message.uuid, onModelHolds);
      req.onPromptHandedOff?.();
    });
  }

  private async consumeEvents(): Promise<void> {
    try {
      const events = readAhead(this.q, {
        arrived: (event) => { if (this.alive) { this.modelHolds.observe(event); this.noteResultArrived(event); } },
        ended: () => this.modelHolds.endAll(),
        close: () => this.q.close(),
      });
      for await (const event of events) {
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

  /** The stream ended with a cut-off reply held and no result: it ships, marked, before the turn fails. */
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
    this.modelHolds.endAll();
    const requests: TurnRequest[] = [];
    if (this.currentRequest) requests.push(this.currentRequest);
    if (this.parked) requests.push(this.parked.req);
    requests.push(...this.mergedRequests, ...this.pendingSteers.map((e) => e.req));
    this.currentRequest = null;
    this.parked = null;
    this.cliTurn = null;
    this.resultArrivedFor = null;
    this.mergedRequests = [];
    this.pendingSteers = [];
    this.promotedSteerText = null;
    this.clearActivityTimeout();
    // Not awaited: failing a turn must not wait on its owners. An async
    // handler that rejects is logged, never left unhandled.
    for (const r of requests) {
      Promise.resolve(r.reject(err)).catch((handlerErr: unknown) => log.warn({ err: handlerErr, session: this.sessionKey }, "A turn's failure handler threw"));
    }
    this.notifyIdle();
  }

  /** True while the SDK reports live, non-ambient background tasks. */
  hasActiveBackgroundTasks(): boolean {
    return this.backgroundTasks.size > 0;
  }

  /** True while the SDK reports any live background task, ambient ones included. */
  hasAnyLiveTasks(): boolean {
    return this.backgroundTasks.size > 0 || this.ambientTaskIds.size > 0;
  }

  /** Record that the session is in use (a turn is about to run on it). */
  noteActivity(): void {
    this.lastActivity = Date.now();
  }

  /** Epoch ms of the last activity; see `lastActivity`. */
  lastActivityAt(): number {
    return this.lastActivity;
  }

  /** How many live, non-ambient background tasks the SDK last reported. */
  activeBackgroundTaskCount(): number {
    return this.backgroundTasks.size;
  }

  /** A task report still due, for `maxAgeMs` after the task ended: with steering off the CLI does not say it folded one into a turn. */
  isAwaitingTaskReportWithin(maxAgeMs: number): boolean {
    const now = Date.now();
    return [...this.dueTaskReports.values()].some((endedAt) => now - endedAt < maxAgeMs);
  }

  /**
   * Resolves true once no background task is live (or the session dies),
   * false if `timeoutMs` elapses first.
   */
  async waitForBackgroundIdle(timeoutMs: number): Promise<boolean> {
    if (!this.alive || this.backgroundTasks.size === 0) return true;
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

  /** True from a background task's end until its report reaches the model. */
  isAwaitingTaskReport(): boolean {
    return this.dueTaskReports.size > 0;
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

  /** Wake turn-start waiters on any claim. */
  private onTurnClaimed(): void {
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
    // Inactivity accounting is suspended while a block is being delivered.
    // Guarded here as well as at the suspend site: send()/steer() can refresh
    // from another task while the event loop sits in `await onBlock`, which
    // would re-arm the disarmed timer.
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
   * A local timeout: the child may still work on yielded input, so it is
   * closed, not just forgotten. The conversation stays linked and resumes.
   */
  private timeoutTurn(err: Error): void {
    // Fail first, then close. close() rejects the in-flight turn itself with a
    // generic "Session is closed", which would hide this timeout, and
    // LiveSessionManager keys on the timeout prefix to keep the conversation
    // and wait out the child's exit before resuming.
    this.failTurn(err);
    this.close();
  }

  /**
   * True while a turn is in flight, including steered messages the CLI may
   * still run as a follow-up turn after the current one resolves.
   */
  isBusy(): boolean {
    return this.currentRequest !== null || this.parked !== null || this.mergedRequests.length > 0 || this.pendingSteers.length > 0;
  }

  /** The actual current turn, not a user request queued/merged behind system work. */
  isInteractiveTurn(): boolean {
    return this.currentRequest?.replyContext?.interactive === true && !this.currentRequest.silentDelivery;
  }

  /**
   * Claim an SDK-initiated turn for the default target, synchronously: with no
   * await between check and assignment it cannot interleave with `acquireTurn`.
   * Called on the first event whatever it is: a tool-first autonomous turn
   * claimed only on text would let another send take `currentRequest` and ship
   * its text through the wrong sink.
   */
  private claimUnownedTurn(reason: string): TurnRequest | null {
    if (this.currentRequest) return this.currentRequest;
    const req = this.unownedTurnFactory?.();
    if (!req) return null;
    this.currentRequest = req;
    this.onTurnClaimed();
    // The result alone names the run a turn reports. With one report due and
    // nothing live, the turn is taken to be that report, so it can compact. It
    // can also be an event a Monitor sent just before it ended.
    if (this.dueTaskReports.size === 1 && !this.hasAnyLiveTasks()) this.dueTaskReports.clear();
    this.unownedTurnDropLogged = false;
    this.refreshActivityTimeout();
    log.info({ session: this.sessionKey, reason }, "Routing unowned SDK turn to default delivery target");
    return req;
  }

  /**
   * Whose result is this? Results match requests by position, so one extra
   * shifts every later reply. On resume the CLI closes a re-delivered task
   * notification with its own result (success, zero turns, empty, origin
   * `task-notification`). Ignored: such a result not naming the current
   * request's uuid (nor a merged one), and any success with zero turns, no text
   * and no frame. A stamped result naming another request still ends the
   * current one: re-aligning would need delivery owned by uuid.
   */
  private attributeResult(result: SdkResultLike): "ours" | "foreign" {
    const verdict = this.whoseResult(result);
    if (verdict === "ours") return "ours";
    if (verdict === "names-other") {
      log.error(
        {
          session: this.sessionKey,
          current: (this.currentRequest as Partial<MessageRequest> | null)?.message?.uuid,
          merged: this.mergedRequests.map((m) => (m as Partial<MessageRequest>).message?.uuid).filter((id) => !!id),
          resultUuids: result.user_message_uuids ?? (result.user_message_uuid ? [result.user_message_uuid] : []),
        },
        "SDK result names a different request than the current one; results may be out of step (ending the current request anyway)",
      );
      return "ours";
    }
    log.warn(
      { session: this.sessionKey, why: verdict, turns: result.num_turns, origin: result.origin?.kind, uuids: result.user_message_uuids },
      "SDK result does not belong to the current request; ignoring it",
    );
    return "foreign";
  }

  /** attributeResult's decision, with no side effect: a foreign result's reason, or `names-other` (still ours). */
  private whoseResult(result: SdkResultLike): "ours" | "names-other" | "task-notification turn" | "empty zero-turn result" {
    const current = this.currentRequest;
    const mine = (current as Partial<MessageRequest> | null)?.message?.uuid;
    if (!current || !mine) return "ours"; // idle, or a turn the CLI started (claimed unowned)
    const stamped = result.user_message_uuids ?? (result.user_message_uuid ? [result.user_message_uuid] : []);
    const merged = this.mergedRequests.map((m): string | undefined => (m as Partial<MessageRequest>).message?.uuid).filter((id): id is string => !!id);
    const namesOurs = stamped.includes(mine) || merged.some((id) => stamped.includes(id));
    // Naming our uuid makes it ours whatever its origin: the CLI folds a queued
    // message into a task-notification turn.
    if (result.origin?.kind === "task-notification" && !namesOurs) return "task-notification turn";
    if (stamped.length === 0) {
      const empty = result.subtype === "success" && !result.is_error && result.num_turns === 0 && !result.result;
      return empty && !this.turnSawAssistant ? "empty zero-turn result" : "ours";
    }
    return namesOurs ? "ours" : "names-other";
  }

  private publishRead(event: SDKMessage): void {
    const read = this.readReceipts.consume(event);
    if (!read || !this.sessionKey) return;
    watchBus.publish({ type: "read", sessionKey: this.sessionKey, uuids: read.uuids, requestIds: read.requestIds });
  }

  /**
   * Claim an unowned turn from its first assistant event, labelled by the
   * opening block. A hidden thinking block opening it is a warn with its
   * length: that is how a reply written in thinking gets traced.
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
        // Trimmed, as the delivery rule reads it: a whitespace-only block is
        // the `omitted` residue and delivers nothing.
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
   * Hand one completed block to the turn's sink. Awaited, so blocks keep model
   * order; a failed send is logged and swallowed. The inactivity timer is
   * disarmed for the send (a slow channel is not a stalled model); delivery has
   * its own shorter budget, past which the block is abandoned here, so its
   * transcript outcome is settled in order even though the send runs on.
   */
  private async shipBlock(block: ResponseBlock, at: number, shippedTo?: ShippedBlock[]): Promise<void> {
    if (block.type === "thinking" && !this.showThinking) {
      // Dropped: under `omitted` a non-empty thinking block is a summary, not
      // the model's words. Empty ones are normal; the warn rate shows how often
      // replies are still composed there. A turn with only this resolves silent.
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
    const rendered = prepareReplyBlock(block, { showThinking: this.showThinking, sessionKey: this.sessionKey });
    if (!rendered) return;
    const outgoing = rendered.outgoing;

    const req = this.currentRequest;
    const onBlock = req?.onBlock;
    if (!req || !onBlock) {
      if (!this.unownedTurnDropLogged) {
        this.unownedTurnDropLogged = true;
        // Error: the one path where the model's words reach nobody. Once per turn.
        log.error(
          { session: this.sessionKey },
          "Unowned SDK turn has no default delivery target; DROPPING the content block",
        );
      }
      return;
    }

    // A text block reaching the sink is the model having said its piece; an
    // earlier dropped thinking block no longer needs repeating.
    if (block.type === "text") this.undeliveredReplyPending = false;
    // Counted for every call, tracked or not: `seq` must match the sink's count.
    const seq = this.nextBlockCall(req);
    shippedTo?.push({ req, text: rendered.text, outgoing, seq });
    await this.deliverCompletedBlock(req, rendered.text, outgoing, at);
    // Browser clients share the same owner session: one web outlet per block,
    // even when several requests joined. Provider delivery remains unchanged.
    const seen = new Set([req.replyContext?.channel]);
    for (const joined of this.mergedRequests) {
      if (!joined.mirrorJoined || !joined.onBlock || seen.has(joined.replyContext?.channel)) continue;
      seen.add(joined.replyContext?.channel);
      const joinedSeq = this.nextBlockCall(joined);
      shippedTo?.push({ req: joined, text: rendered.text, outgoing, seq: joinedSeq });
      await this.deliverCompletedBlock(joined, rendered.text, outgoing, at);
    }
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
    await this.shipBlock(held.block, held.at, this.messageRecord(held.uuid)?.shipped);
  }

  /**
   * A later message `supersedes` these: their blocks leave `parts` (and an
   * `always` transcript) and shipped ones are taken back via `onBlockRetract`;
   * a held cut-off reply among them is never sent. Unknown uuids are ignored.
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

  private async deliverCompletedBlock(req: TurnRequest, text: string, outgoing: string, at: number): Promise<void> {
    const outstanding: OutstandingDelivery = { req, abandoned: false };
    this.outstandingDelivery = outstanding;
    this.deliverySuspensions++;
    this.clearActivityTimeout();
    try {
      await withDeliveryTimeout(
        Promise.resolve(req.onBlock!(text, outgoing, at)),
        DELIVERY_TIMEOUT_MS,
        `Block delivery timed out after ${formatTimeout(DELIVERY_TIMEOUT_MS)}`,
      );
    } catch (err) {
      log.error({ err, session: this.sessionKey }, "Per-block delivery failed");
      this.abandonDelivery(outstanding);
    } finally {
      if (this.outstandingDelivery === outstanding) this.outstandingDelivery = null;
      this.deliverySuspensions--;
      // Back on the clock with a full window: only the accounting was paused.
      this.refreshActivityTimeout();
    }
  }

  /** Report this block to the sink as given up on, once, in order (see shipBlock). */
  private abandonDelivery(outstanding: OutstandingDelivery): void {
    if (outstanding.abandoned) return;
    outstanding.abandoned = true;
    // Called from a catch on the delivery path: a throw here would escape it.
    try { outstanding.req.onBlockAbandoned?.(); } catch (err) { log.warn({ err, session: this.sessionKey }, "onBlockAbandoned threw"); }
  }

  private async handleEvent(event: SDKMessage): Promise<void> {
    this.lastActivity = Date.now();
    // A closed session handles nothing: buffered events would otherwise be
    // claimed as an unowned turn (text from a turn just stopped by /rewind).
    if (!this.alive) return;
    if (!isOverdueToolProgress(event, this.timeoutMs)) this.refreshActivityTimeout();

    // Everything the SDK says about the turn (retry, rate limit, refusal, tool
    // progress, typed error, model, suggestion) goes to the watch bus for the
    // web UI. Observability only: it never touches turn state.
    const signal = sdkSignalOf(event);
    // A suggestion follows its turn's result. If another turn has started or
    // is queued by the time it lands, it predicts a message already sent.
    if (signal && !(signal.kind === "suggestion" && this.isBusy())) this.publishSignal(signal);

    // Subagent events never reach the channel callbacks or `parts`; the main
    // agent folds the result into its reply.
    const parentToolUseId = (event as { parent_tool_use_id?: string | null }).parent_tool_use_id ?? null;
    if (parentToolUseId) {
      this.logSubagentEvent(event, this.subagentTypeById.get(parentToolUseId) ?? "subagent");
      return;
    }

    // Whose CLI turn is running, before this frame is routed.
    await this.followCliTurn(event);
    if (event.type === "result") this.cliTurn = null;

    // Which of our messages this turn has consumed so far: each is reported
    // once, the first frame that names it. Observability only.
    if (event.type === "assistant") this.publishRead(event);

    // Assistant events carry complete blocks: ship each now. Awaiting keeps
    // model order without holding back the CLI, whose output is buffered.
    if (event.type === "assistant" && event.message?.content) {
      this.turnSawAssistant = true;
      // Claimed on the first event of the turn, whatever it carries (see
      // claimUnownedTurn).
      if (!this.currentRequest) this.claimFirstUnownedEvent(event.message.content);

      // An API error message is not a reply: held, it becomes the turn's
      // failure at the result unless the turn goes on.
      const apiError = signal?.kind === "error" ? signal.error : undefined;
      if (apiError) {
        const lines: string[] = [];
        for (const block of event.message.content) if (isTextBlock(block)) lines.push(block.text);
        this.turnApiError = { kind: apiError, text: lines.join("\n").trim() };
      } else {
        this.turnApiError = null;
        this.turnHadModelFrame = true;
      }

      // `supersedes` first, then a held cut-off reply not taken back goes out:
      // the turn went on past it.
      const frame = event as { uuid?: string; aborted?: boolean; supersedes?: unknown };
      if (Array.isArray(frame.supersedes) && frame.supersedes.length > 0) await this.dropSuperseded(frame.supersedes);
      // Not on the CLI's synthetic API-error message: that is the failure
      // arriving, not the turn going on, and the held reply goes out with the
      // error as one message (handleResult). A real frame after it flushes it.
      if (this.heldPartial && !apiError) await this.flushHeldPartial();
      const record = this.messageRecord(frame.uuid);
      const at = finishedAt(event);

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
          this.heldPartial = { ...(frame.uuid ? { uuid: frame.uuid } : {}), block: partial, at };
          log.info({ session: this.sessionKey, chars: block.text.length }, "Assistant message cut short (aborted); holding it until the turn ends");
        } else if (isTextBlock(block)) {
          const text: ResponseBlock = { type: "text", text: block.text };
          this.parts.push(text);
          record?.blocks.push(text);
          await this.shipBlock(text, at, record?.shipped);
        } else if (isThinkingBlock(block)) {
          // Kept as a typed block; whether it reaches the channel is decided
          // by renderBlock from the type, never from the text.
          // `redacted_thinking` carries no readable text and never gets here.
          const thinking: ResponseBlock = { type: "thinking", text: block.thinking };
          this.parts.push(thinking);
          record?.blocks.push(thinking);
          await this.shipBlock(thinking, at, record?.shipped);
        } else if (isToolUseBlock(block)) {
          this.usage.noteToolUse();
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

    // A task report names its run in `origin`: on the replayed message when it
    // was folded into a turn, on the result when it had a turn of its own. A
    // turn for a Monitor's event has no run id: it reports no task's end.
    if ((event.type === "user" || event.type === "result") && event.origin?.kind === "task-notification" && event.origin.runId) {
      this.dueTaskReports.delete(event.origin.runId);
    }

    if (event.type === "user" && event.message?.content && (event as { isReplay?: boolean }).isReplay === true) {
      this.matchSteerEchoes(event.message.content);
    }

    if (event.type === "user" && event.message?.content && Array.isArray(event.message.content)) {
      this.logToolResults(event.message.content, undefined, event.tool_use_result);
    }

    this.handleSystemEvent(event);

    if (event.type === "tool_use_summary") {
      log.debug((event as { summary: string }).summary);
    }

    if (event.type === "result") {
      await this.handleResult(event as unknown as SdkResultLike);
      this.mainResultsSettled++;
    }
    if ((event as { type?: string }).type === "command_lifecycle") this.handleCommandLifecycle(event as unknown as CommandLifecycleFrame);
  }

  /**
   * Read for one case: `cancelled` for the message of a turn Stop was pressed
   * on (stopRequestedFor), with no result yet and no `started` for it. The CLI
   * dropped it unrun: a cancel it answered false though it took effect (a
   * cancel-pending mark, a batch dequeued for the next turn), or one it
   * answered too late. No result will come, so the turn would wait out the
   * inactivity timeout; it ends stopped, nothing run (`onNotRun`), now. A `cancelled` also
   * follows an interrupted turn's own result (observed), which then decided
   * already; one after `started` is left to the result it is owed.
   */
  private handleCommandLifecycle(frame: CommandLifecycleFrame): void {
    const uuid = frame.command_uuid;
    if (!uuid) return;
    const seen = frame.state === "started" ? this.startedCommands : frame.state === "cancelled" ? this.cancelledCommands : undefined;
    if (!seen) return;
    seen.add(uuid);
    while (seen.size > ARRIVED_RESULTS_KEPT) seen.delete(seen.values().next().value!);
    for (const request of [this.parked?.req, this.currentRequest]) {
      if (request && this.stopCovered.has(request) && !this.cancelling.has(request) && this.droppedByCli(request)) {
        this.droppedRequests.add(request);
        this.settleNotRun(request, "The CLI dropped the stopped turn's message unrun; ending the turn");
      }
    }
  }

  /**
   * Which CLI turn is running, from the frames that say (observed on the CLI
   * of SDK 0.3.357, docs/turn-dispatch-invariants.md F9): every turn opens
   * with `system/init`, naming the messages that started it, none for a turn
   * the CLI started itself (a background task's report); a message the CLI
   * folds into a running turn is echoed, then reported `started`, and the
   * next frame is stamped with it. A request whose message waits behind a
   * turn the CLI started is parked (its frames are not its own); folded in,
   * it takes the turn over from there.
   */
  private async followCliTurn(event: SDKMessage): Promise<void> {
    const e = event as { type?: string; subtype?: string; isReplay?: boolean; uuid?: string; command_uuid?: string; state?: string };
    if (e.type === "system" && e.subtype === "init") {
      const named = consumedUuidsOf(event);
      // An init before the running turn's result opens no turn (read, not
      // observed: a CLI may send one again mid-turn); the CLI starts a turn
      // of its own only when idle.
      if (this.cliTurn) {
        for (const uuid of named) this.cliTurn.took.add(uuid);
        return;
      }
      // Read only on a CLI that names them: an older one naming none would make every turn look like its own.
      // A message reported `started` since the last turn's end started this one (observed before its init).
      const took = new Set([...named, ...this.startedBetweenTurns]);
      this.startedBetweenTurns.clear();
      this.cliTurn = { selfStarted: took.size === 0 && this.initsNameMessages, took };
      if (named.length > 0) this.initsNameMessages = true;
      this.parkBehindCliTurn();
      return;
    }
    const turn = this.cliTurn;
    if (!turn) {
      // Only the waiting request's message counts: a command started and ended between turns opens none.
      if (e.type === "command_lifecycle" && e.command_uuid) {
        const waiting = [this.currentRequest, this.parked?.req].map((r): string | undefined => (r as Partial<MessageRequest> | null | undefined)?.message?.uuid);
        if (e.state === "started" && waiting.includes(e.command_uuid)) this.startedBetweenTurns.add(e.command_uuid);
        else if (e.state === "completed" || e.state === "cancelled") this.startedBetweenTurns.delete(e.command_uuid);
      }
      return;
    }
    const taken = takenUuidOf(event);
    const took = taken !== undefined ? [taken]
      // The result too: it names a message folded in when no frame before it did.
      : e.type === "assistant" || e.type === "result" ? consumedUuidsOf(event) : [];
    for (const uuid of took) turn.took.add(uuid);
    const parked = (this.parked?.req as Partial<MessageRequest> | undefined)?.message?.uuid;
    if (parked !== undefined && turn.took.has(parked)) await this.foldParked();
  }

  /**
   * The current request's message waits behind a turn the CLI started itself
   * (that turn's init named none of ours, or it was claimed while one ran):
   * it is set aside until that turn ends, which has the session meanwhile.
   */
  private parkBehindCliTurn(): void {
    const turn = this.cliTurn;
    const req = this.currentRequest;
    const uuid = (req as Partial<MessageRequest> | null)?.message?.uuid;
    if (!turn?.selfStarted || !req || uuid === undefined || turn.took.has(uuid) || this.parked) return;
    this.parked = { req, text: this.promotedSteerText };
    this.currentRequest = null;
    this.promotedSteerText = null;
    log.info({ session: this.sessionKey }, "The CLI started a turn of its own ahead of the waiting message; its frames are not that message's");
  }

  /**
   * The CLI folded the parked message into its own turn: what that turn said
   * so far was the unowned target's, which ends there; the rest is the
   * parked request's, and so is the result, which names it.
   */
  private async foldParked(): Promise<void> {
    const parked = this.parked;
    if (!parked) return;
    // A cut-off reply the turn went on past goes out to the target it was written for.
    if (this.heldPartial) await this.flushHeldPartial();
    if (this.parked !== parked || !this.alive) return;
    const unowned = this.currentRequest;
    const said = renderResponseBlocks(this.parts, this.showThinking).text;
    this.parked = null;
    this.resetTurnBlocks();
    this.droppedThinkingThisTurn = false;
    this.unownedTurnDropLogged = false;
    this.currentRequest = parked.req;
    this.promotedSteerText = parked.text;
    this.onTurnClaimed();
    log.info({ session: this.sessionKey }, "The CLI folded the waiting message into its own turn; the rest of the turn is that message's");
    if (unowned) await unowned.resolve(said || "NO_REPLY");
  }

  /** The CLI reported this request's message cancelled, never started, and no result for it arrived. */
  private droppedByCli(request: TurnRequest): boolean {
    const uuid = (request as Partial<MessageRequest>).message?.uuid;
    return uuid !== undefined && this.cancelledCommands.has(uuid) && !this.startedCommands.has(uuid) && !this.resultArrived(request);
  }

  /** The `system` events handleEvent reacts to. Synchronous. */
  private handleSystemEvent(event: SDKMessage): void {
    if (isTaskSystemMessage(event as { type?: string; subtype?: string })) {
      const task = event as unknown as TaskSystemMessage;
      if (task.subtype === "task_started" && task.task_type === "local_agent") {
        try { this.onAgentStarted?.(task.tool_use_id, task.task_id); } catch (err) { log.warn({ err, session: this.sessionKey }, "Agent-started callback threw"); }
      }
      // The model hears nothing of a stopped shell (a stopped subagent does
      // report): dropped here, before the level loses it, it leaves none due.
      if (task.subtype === "task_notification" && task.status === "stopped") {
        const live = this.backgroundTasks.get(task.task_id);
        if (live?.taskType === "local_bash" && live.runId === (task.run_id ?? task.task_id)) this.backgroundTasks.delete(task.task_id);
      }
      this.publishTasks(this.taskTracker.apply(task));
    }

    if (event.type === "system" && (event as { subtype?: string }).subtype === "background_tasks_changed") {
      const tasks = (event as { tasks?: Array<{ task_id: string; run_id?: string; task_type?: string; ambient?: boolean }> }).tasks ?? [];
      const before = this.backgroundTasks;
      this.backgroundTasks = new Map(tasks.filter((t) => !t.ambient).map((t) => [t.task_id, { runId: t.run_id ?? t.task_id, taskType: t.task_type }]));
      this.ambientTaskIds = new Set(tasks.filter((t) => t.ambient).map((t) => t.task_id));
      for (const [id, { runId }] of before) if (this.backgroundTasks.get(id)?.runId !== runId) this.dueTaskReports.set(runId, Date.now());
      if (this.backgroundTasks.size === 0) {
        this.notifyBackgroundIdle();
      }
    }

    if (event.type === "system" && (event as { subtype?: string }).subtype === "init") this.cliTurnStarted = true;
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
    this.resultArrivedFor = this.currentRequest;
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
    } = this.usage.turnUsage(result, this.sessionId);
    this.usage.recordResult(result, this.sessionId, this.currentRequest?.replyContext);

    // A non-success result (or `is_error` on success) is a failure, or it
    // would resolve as an ordinary turn and a clean cron run. A turn the owner
    // stopped ends error-shaped, and that is no failure.
    const stopped = this.stopRequestedFor !== null && this.stopRequestedFor === this.currentRequest;
    // A Stop on the request parked behind this turn, pressed once this turn's
    // result had arrived, is for its own turn, next. A result past those it
    // was pressed after is a later turn's, one the CLI started itself ahead of
    // that request (the interrupt hit it): the request, when it runs, is not stopped.
    const forParked = this.stopRequestedFor !== null && this.stopRequestedFor === this.parked?.req;
    if (!forParked || this.mainResultsSettled >= this.stopPastResults) this.stopRequestedFor = null;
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

    // Awaited before resolving so the stats are complete.
    await this.usage.logContextUsage(result, turnCost, totalCost, input, output, cacheRead, cacheCreated);

    // Blocks have shipped; this assembles only the response string. A cut-off
    // reply ships now, or goes with the failure, only for its own request.
    const held = this.heldPartial;
    this.heldPartial = null;
    if (held) {
      const turnId = this.currentRequest?.replyContext?.turnId;
      // Without a TurnRunner request behind it (an autonomous turn), it ships here.
      // Prepared only on the hand-off path: shipBlock prepares its own, and
      // preparing twice counts a fabricated marker twice.
      const prepared = failure && this.currentRequest?.onBlock && turnId ? prepareReplyBlock(held.block, { showThinking: this.showThinking, sessionKey: this.sessionKey }) : undefined;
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
      else await this.shipBlock(held.block, held.at, this.messageRecord(held.uuid)?.shipped);
    }
    // Text only in the result: when no assistant frame carried text but the
    // result has some, it becomes the turn's closing text block and takes the
    // same path as any other (rendered, shipped, joined into the response).
    // Never when frames did carry text: the result repeats it.
    if (!failure && !stopped && !this.parts.some((part) => part.type === "text")) {
      const finalText = result.result?.trim();
      if (finalText) {
        this.parts.push({ type: "text", text: finalText });
        await this.shipBlock({ type: "text", text: finalText }, Date.now());
      }
    }
    const rendered = renderResponseBlocks(this.parts, this.showThinking);
    if (rendered.scaffoldFiltered) {
      log.warn({ sessionKey: this.sessionKey }, "model scaffold leak filtered");
    }
    // No text at all: EMPTY_REPLY, not a success. Silence by choice (NO_REPLY,
    // a dropped thinking block) or a stop resolves NO_REPLY.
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
    // A failed turn rejects its owner, so the error policy runs and cron sees a failure.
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
    this.advanceToNextTurn();
  }

  /**
   * The current turn is over: a request parked behind it (a turn the CLI
   * started itself) owns the CLI's next turn, else the first pending steer,
   * else the session is idle.
   */
  private advanceToNextTurn(): void {
    this.mergedRequests = [];
    this.currentRequest = null;
    this.resultArrivedFor = null;
    this.promotedSteerText = null;

    const parked = this.parked;
    if (parked) {
      this.parked = null;
      this.currentRequest = parked.req;
      this.promotedSteerText = parked.text;
      this.onTurnClaimed();
      this.refreshActivityTimeout();
      return;
    }
    const [first, ...rest] = this.pendingSteers;
    if (first !== undefined) {
      // Steers that missed this turn run next: the first owns that turn, the
      // rest wait (matchSteerEchoes tells if the CLI batched them).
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
   * One more try for a login refused before any work: a fresh CLI child can
   * fail "Not logged in" once. Only when a rerun repeats nothing (no tool call,
   * no model output, no steer, no stop). The request stays current, so nothing
   * claims the session meanwhile. True when resent.
   */
  private resendAfterAuthFailure(req: TurnRequest | null): boolean {
    const owner = req as MessageRequest | null;
    if (!owner?.message || !this.alive || this.resentAfterAuthFailure.has(owner)) return false;
    if (this.mergedRequests.length > 0 || this.pendingSteers.length > 0 || this.stopRequestedFor === owner) return false;
    this.resentAfterAuthFailure.add(owner);
    log.warn({ session: this.sessionKey }, "Login refused before the turn did anything; sending the message once more");
    // A new client uuid: the result of the second run must name this send,
    // not the one that already ended (attributeResult).
    if (owner.message.uuid) this.modelHolds.forget(owner.message.uuid);
    owner.message = { ...owner.message, uuid: randomUUID() };
    // Its second run is one Stop can end.
    this.resultArrivedFor = null;
    this.pushOwnTurn(owner);
    this.refreshActivityTimeout();
    return true;
  }
  /** Requests whose message was already resent once after a refused login. */
  private readonly resentAfterAuthFailure = new WeakSet<TurnRequest>();

  /** Subagent events: logged, never touching turn state. */
  private logSubagentEvent(event: SDKMessage, agentName: string): void {
    if (event.type === "assistant" && event.message?.content) {
      for (const block of event.message.content) {
        if (isToolUseBlock(block)) {
          if (block.id) this.pendingToolNames.set(block.id, block.name);
          // A subagent can spawn a subagent: track the nested Agent/Task id so
          // its descendants log the right agent name too.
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
   * The request whose result has arrived (noteResultArrived, for one naming
   * no uuid) or is being settled (handleResult's awaits: the context read,
   * the held reply).
   */
  private resultArrivedFor: TurnRequest | null = null;
  /**
   * The client uuids main-thread results named as they arrived, before the
   * event loop reaches them (it may be waiting on a block's delivery). Uuids
   * are never reused, so an old one is only kept, never wrong; bounded.
   */
  private readonly arrivedResultUuids = new Set<string>();
  /**
   * The CLI has started a turn (a `system/init` frame, which it sends as each
   * turn starts). Before that, a Stop is in the CLI's first-command window,
   * where an interrupt is latched onto the turn it was pressed on and a cancel
   * is not safe (stop). Set as the event loop handles the frame.
   */
  private cliTurnStarted = false;
  /** Commands the CLI reported started, and dropped (`command_lifecycle`): see handleCommandLifecycle. Bounded. */
  private readonly startedCommands = new Set<string>();
  private readonly cancelledCommands = new Set<string>();
  /** Requests settled because the CLI dropped their message: Stop's later steps leave them be. */
  private readonly droppedRequests = new WeakSet<TurnRequest>();
  /**
   * Requests whose message Stop asked the CLI to cancel or interrupt (kept when
   * Stop answered false, as the CLI may drop it later), and steers promoted
   * behind one it took back (the CLI may drop a batch together): the CLI's
   * drop ends them (handleCommandLifecycle). A drop no Stop asked for is not
   * the owner's: such a turn is left to the inactivity timeout.
   */
  private readonly stopCovered = new WeakSet<TurnRequest>();
  /** Requests whose cancel is in flight: its answer decides first (stop). */
  private readonly cancelling = new WeakSet<TurnRequest>();
  /**
   * Main-thread results read ahead of the event loop, and those it has
   * settled: more arrived than settled means the CLI turn the loop is still
   * on has ended (parkedMayRun).
   */
  private mainResultsArrived = 0;
  private mainResultsSettled = 0;
  /** Messages the CLI reported `started` or echoed, read ahead of the event loop. Bounded. */
  private readonly takenAhead = new Set<string>();
  /** mainResultsArrived when Stop interrupted a parked request's turn: a result past it is a later turn's (handleResult). */
  private stopPastResults = 0;

  /**
   * A main-thread result, as it arrives: the turns of the messages it names
   * are over. One that names none is the current request's when
   * attributeResult would say so: read here, before the events ahead of it,
   * it can only take an own result for foreign (a frame not yet seen), never
   * the reverse, so it never marks a turn that is still running.
   */
  private noteResultArrived(event: SDKMessage): void {
    const taken = takenUuidOf(event);
    if (taken !== undefined) {
      this.takenAhead.add(taken);
      while (this.takenAhead.size > ARRIVED_RESULTS_KEPT) this.takenAhead.delete(this.takenAhead.values().next().value!);
    }
    if (event.type !== "result" || (event as { parent_tool_use_id?: string | null }).parent_tool_use_id) return;
    this.mainResultsArrived++;
    const uuids = consumedUuidsOf(event);
    if (uuids.length === 0) {
      if (this.currentRequest && this.whoseResult(event as unknown as SdkResultLike) === "ours") this.resultArrivedFor = this.currentRequest;
      return;
    }
    for (const uuid of uuids) this.arrivedResultUuids.add(uuid);
    while (this.arrivedResultUuids.size > ARRIVED_RESULTS_KEPT) this.arrivedResultUuids.delete(this.arrivedResultUuids.values().next().value!);
  }

  /**
   * The request's CLI turn is over: its result arrived or is being settled.
   * Stop then has nothing to end, and the CLI may already be running the next
   * turn (a queued steer's), which an interrupt would end instead.
   */
  private resultArrived(request: TurnRequest): boolean {
    if (this.resultArrivedFor === request) return true;
    const uuid = (request as Partial<MessageRequest>).message?.uuid;
    return uuid !== undefined && this.arrivedResultUuids.has(uuid);
  }

  /**
   * The CLI may be running the parked request's turn now, which only an
   * interrupt stops (stopTurnOf): read ahead of the event loop, the CLI's turn
   * ahead has ended, or the CLI took the message (folded in, or its own turn).
   */
  private parkedMayRun(request: TurnRequest): boolean {
    if (this.parked?.req !== request) return false;
    const uuid = (request as Partial<MessageRequest>).message?.uuid;
    return this.mainResultsArrived > this.mainResultsSettled || (uuid !== undefined && this.takenAhead.has(uuid));
  }
  /**
   * Soft stop (the SDK's `interrupt()`): the CLI ends the turn with a `result`,
   * and the session and its tasks stay. A turn whose message the SDK has not
   * pulled is taken back instead (withdrawUnsentTurn), and one whose message
   * waits in the CLI's queue is cancelled there (cancelQueuedTurn).
   * `nothing-running` when nothing runs, also once the turn's result has
   * arrived (resultArrived); `still-running` when the interrupt fails or the
   * CLI says the message survives it; a CLI that does not answer the cancel
   * and the interrupt within one budget gets `interrupt(err)` (`stopped`).
   * A message the CLI reports dropped (`command_lifecycle`) ends the turn
   * stopped, not run (handleCommandLifecycle).
   *
   * Observed on the CLI of SDK 0.3.357 (docs/turn-dispatch-invariants.md, F8):
   * a message queued behind a turn the CLI is running survives a plain
   * interrupt, which ends that other turn instead; `cancelAsyncMessage` takes
   * it out of the queue and leaves the other turn running. Before the CLI's
   * first turn starts, an interrupt is latched: the turn carrying the message
   * starts already aborted, with a result. A cancel there answers false and
   * drops the message with no result, so it is never sent then.
   */
  async stop(): Promise<StopOutcome> {
    if (!this.alive) return "nothing-running";
    // The owner's message waits behind a turn the CLI started itself (F9):
    // Stop is about that message, and the CLI's turn is left to run. Another
    // turn waiting there (a cron run, a heartbeat, a group's message) is not
    // the owner's to stop: Stop ends the CLI's turn, and that one runs.
    if (this.parked && stoppedByOwner(this.parked.req)) return this.stopTurnOf(this.parked.req);
    const request = this.currentRequest;
    const unowned = request !== null && !(request as Partial<MessageRequest>).message;
    if (unowned && this.waitingClaim && stoppedByOwner(this.waitingClaim.req)) return this.withdrawWaitingClaim();
    // Parked with no unowned-turn target for the CLI's turn: nothing of the owner's runs.
    if (!request || this.resultArrived(request)) return "nothing-running";
    return this.stopTurnOf(request);
  }

  private async stopTurnOf(request: TurnRequest): Promise<StopOutcome> {
    if (this.withdrawUnsentTurn(request)) return "stopped";
    this.stopCovered.add(request);
    // One budget for the CLI's answers: the cancel's wait counts against the interrupt's.
    const deadline = Date.now() + STOP_ANSWER_TIMEOUT_MS;
    // A drop the CLI reports meanwhile is read once the cancel answered (below).
    this.cancelling.add(request);
    let cancel: CancelAnswer;
    try { cancel = await this.cancelQueuedTurn(request, deadline); } finally { this.cancelling.delete(request); }
    if (cancel === "cancelled") return "stopped";
    // Parked behind a CLI turn still running: no interrupt, which would end
    // that turn. Once that turn's result has arrived, the CLI may be running
    // this request's own turn: the interrupt, as for any turn of its own.
    const parked = this.alive && this.parked?.req === request;
    if (parked && !this.parkedMayRun(request)) return this.parkedNotCancelled(request, cancel);
    // The cancel's answer may have come after the turn ended.
    if (!this.alive || (this.currentRequest !== request && !parked) || this.resultArrived(request)) return "nothing-running";
    this.stopRequestedFor = request;
    if (parked) this.stopPastResults = this.mainResultsArrived;
    // The CLI may have said it dropped the message before the cancel answered false, or before Stop was pressed.
    if (this.droppedByCli(request)) {
      this.settleNotRun(request, "The CLI dropped the stopped turn's message unrun; ending the turn");
      return "stopped";
    }
    // Read as it is sent: the latched turn's own `system/init` may come before the receipt.
    const latchable = !this.cliTurnStarted;
    const outcome: { failed: boolean; err?: unknown; stillQueued?: readonly string[] } = { failed: false };
    const answered = await withTimeout(this.q.interrupt().then(
      (receipt) => { outcome.stillQueued = receipt?.still_queued; },
      (err: unknown) => { outcome.failed = true; outcome.err = err; },
    ), Math.max(0, deadline - Date.now()));
    if (this.droppedRequests.has(request)) return "stopped";
    if (!answered) {
      // A result that arrived meanwhile ended the turn, settled as stopped
      // (stopRequestedFor): failing it now, and closing the session, would
      // throw away a finished reply.
      if ((this.currentRequest === request || this.parked?.req === request) && !this.resultArrived(request)) {
        log.warn({ session: this.sessionKey, waitedMs: STOP_ANSWER_TIMEOUT_MS }, "The CLI did not answer the stop in time; ending the turn and closing the session");
        this.interrupt(new TurnInterruptedError("Turn stopped by the owner."));
      }
      return "stopped";
    }
    if (outcome.failed) {
      if (this.stopRequestedFor === request) this.stopRequestedFor = null;
      log.warn({ err: outcome.err, session: this.sessionKey }, "Could not stop the running turn");
      // Refused by a CLI that has since gone (the SDK rejects a pending request
      // when its query ends): whether the message runs again is the manager's to say.
      return this.alive ? "still-running" : "nothing-running";
    }
    if (!latchable && this.survivesInterrupt(request, outcome.stillQueued)) {
      if (this.stopRequestedFor === request) this.stopRequestedFor = null;
      log.warn({ session: this.sessionKey }, "The CLI kept the turn's message through the stop; it will run");
      return "still-running";
    }
    log.info({ session: this.sessionKey }, "Running turn stopped at the owner's request");
    return "stopped";
  }

  /**
   * The interrupt's receipt lists the message as one that will still run
   * (`SDKControlInterruptResponse.still_queued`): the interrupt did not stop
   * it. Asked only of an interrupt sent outside the first-command window,
   * where the listed message's turn is latched to start aborted.
   */
  private survivesInterrupt(request: TurnRequest, stillQueued: readonly string[] | undefined): boolean {
    const uuid = (request as Partial<MessageRequest>).message?.uuid;
    return uuid !== undefined && stillQueued?.includes(uuid) === true;
  }

  /**
   * Stop pressed after the hand-off, while the message may wait in the CLI's
   * queue: `cancelAsyncMessage` takes it out if it is still there (true), and
   * is a no-op once a turn took it (false: the interrupt then stops that
   * turn). Asked only once the CLI has started a turn (cliTurnStarted), and
   * only of an SDK that offers it. Taken out, the message never runs: the turn
   * ends stopped having run nothing, as withdrawUnsentTurn's does.
   */
  private async cancelQueuedTurn(request: TurnRequest, deadline: number): Promise<CancelAnswer> {
    const uuid = (request as Partial<MessageRequest>).message?.uuid;
    const cancel = (this.q as Partial<CancelsQueuedMessages>).cancelAsyncMessage;
    if (!this.cliTurnStarted || uuid === undefined) return "kept";
    if (typeof cancel !== "function") {
      if (!warnedNoCancel) log.warn({ session: this.sessionKey }, "The SDK has no cancelAsyncMessage: Stop interrupts instead, which a message waiting behind another turn survives");
      warnedNoCancel = true;
      return "kept";
    }
    const answer: { cancelled?: unknown; err?: unknown } = {};
    const answered = await withTimeout(cancel.call(this.q, uuid).then((cancelled) => { answer.cancelled = cancelled; }, (err: unknown) => { answer.err = err; }), Math.max(0, deadline - Date.now()));
    if (!answered) return "unanswered";
    if (answer.err !== undefined) log.warn({ err: answer.err, session: this.sessionKey }, "Could not cancel the turn's queued message");
    if (answer.cancelled !== true) return "kept";
    // The CLI dropped it: no turn and no result will come for it, whatever
    // Tomo's state now says.
    if (this.currentRequest !== request && this.parked?.req !== request) {
      log.warn({ session: this.sessionKey }, "Cancelled a queued message whose turn had already moved on");
      return "cancelled";
    }
    this.settleNotRun(request, "Turn stopped at the owner's request while its prompt waited in the CLI's queue");
    return "cancelled";
  }

  /**
   * Stop on a message parked behind a turn the CLI started itself, which the
   * cancel did not take out. An interrupt would end the CLI's turn and leave
   * the message to run (observed, F9), so none is sent: the CLI dropping the
   * message (its `cancelled` frame) still ends it; a CLI that did not answer
   * gets the hard stop, as an unanswered interrupt does; else it will run.
   */
  private parkedNotCancelled(request: TurnRequest, cancel: CancelAnswer): StopOutcome {
    if (this.droppedByCli(request)) {
      this.droppedRequests.add(request);
      this.settleNotRun(request, "The CLI dropped the stopped turn's message unrun; ending the turn");
      return "stopped";
    }
    if (cancel === "unanswered") {
      log.warn({ session: this.sessionKey, waitedMs: STOP_ANSWER_TIMEOUT_MS }, "The CLI did not answer the stop in time; ending the turn and closing the session");
      this.interrupt(new TurnInterruptedError("Turn stopped by the owner."));
      return "stopped";
    }
    log.warn({ session: this.sessionKey }, "The CLI did not take the waiting message out of its queue; it will run");
    return "still-running";
  }

  /**
   * Stop while a turn the CLI started itself has the session and a send waits
   * in acquireTurn behind it: the send is taken back, never run (as
   * withdrawUnsentTurn's), and the CLI's turn runs on. An interrupt would end
   * that turn and leave the send to run whole.
   */
  private withdrawWaitingClaim(): StopOutcome {
    const claim = this.waitingClaim!;
    this.waitingClaim = null;
    this.withdrawnClaims.add(claim.req);
    this.publishSignal({ kind: "stopped" });
    markStoppedNotRun(claim.req);
    log.info({ session: this.sessionKey }, "Turn stopped at the owner's request while it waited behind a turn the CLI started itself");
    void claim.req.resolve("NO_REPLY");
    claim.wake();
    return "stopped";
  }

  /**
   * Stop pressed before the SDK pulled the turn's message: it is still Tomo's
   * (messageGenerator), and an interrupt would not stop it, since the SDK has
   * not seen it (and a message the CLI holds unrun survives an interrupt:
   * `SDKControlInterruptResponse.still_queued`). Taken out of the queue, the
   * CLI never receives it, and the turn ends stopped having run nothing.
   * Decided on the hand-off itself, in one synchronous step with it: a
   * message is handed off exactly when it leaves the queue. True when taken back.
   */
  private withdrawUnsentTurn(request: TurnRequest): boolean {
    const { message } = request as MessageRequest;
    const at = message ? this.inputQueue.indexOf(message) : -1;
    if (at < 0) return false;
    this.inputQueue.splice(at, 1);
    this.onInputTaken.delete(message);
    this.settleNotRun(request, "Turn stopped at the owner's request before the CLI took its prompt");
    return true;
  }

  /**
   * The owner's Stop took the turn back before any of it ran: it ends stopped,
   * having run nothing (`onNotRun`), and the next turn may start. A steer joined to it meanwhile was
   * folded into a turn the CLI did run (one it started itself, with this
   * message queued behind it): the model has it, so it resolves merged, not
   * failed or run again.
   */
  private settleNotRun(request: TurnRequest, why: string): void {
    this.publishSignal({ kind: "stopped" });
    markStoppedNotRun(request);
    if (this.stopRequestedFor === request) this.stopRequestedFor = null;
    log.info({ session: this.sessionKey }, why);
    let next: TurnRequest | null;
    if (this.parked?.req === request) {
      // The CLI's own turn runs on, steers joined to it included; the first
      // steer queued behind this message now waits behind that turn.
      const [first, ...rest] = this.pendingSteers;
      this.parked = first ? { req: first.req, text: first.text } : null;
      if (first) this.pendingSteers = rest;
      if (!this.isBusy()) {
        this.clearActivityTimeout();
        this.notifyIdle();
      }
      void request.resolve("NO_REPLY");
      next = this.parked?.req ?? null;
    } else {
      const merged = this.mergedRequests;
      this.advanceToNextTurn();
      void request.resolve("NO_REPLY");
      for (const m of merged) void m.resolve(STEER_MERGED);
      next = this.parked?.req ?? this.currentRequest;
    }
    // A steer promoted behind it may have been dropped with it, in one batch
    // (read, not observed): its own `cancelled` frame ends it too, before or
    // after this, and so on down the steers waiting behind it.
    if (!next || next === request) return;
    this.stopCovered.add(next);
    if (this.droppedByCli(next)) {
      this.droppedRequests.add(next);
      this.settleNotRun(next, "The CLI dropped a steer batched with the stopped message; ending its turn too");
    }
  }

  /**
   * Stop one task (a subagent, a shell command) at the owner's request; the turn and the
   * session carry on, and the SDK reports the task as `stopped`. False when it could not be asked.
   */
  async stopTask(taskId: string): Promise<boolean> {
    if (!this.alive) return false;
    try { await this.q.stopTask(taskId); }
    catch (err) { log.warn({ err, session: this.sessionKey, taskId }, "Could not stop the task"); return false; }
    log.info({ session: this.sessionKey, taskId }, "Task stopped at the owner's request");
    return true;
  }

  /** Move a tool call's foreground task to the background; false when none matched or the SDK refused. */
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
    const title = this.sessionKey && isDmSessionKey(this.sessionKey) ? ownerToolTitle(block.name, block.input) : undefined;
    watchBus.publish({
      type: "tool.start",
      ...(this.sessionKey ? { sessionKey: this.sessionKey } : {}),
      tool: block.name,
      ...(block.id ? { toolUseId: block.id } : {}),
      ...(agent ? { agent } : {}),
      ...(title ? { title } : {}),
      detail: clip(summarizeToolInput(block.name, block.input), TOOL_DETAIL_LIMIT),
    });
  }

  private logToolResults(content: unknown[], agent?: string, structured?: unknown): void {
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
          try { this.onToolAnswered?.(tr.tool_use_id, tr.is_error === true); } catch (err) { log.warn({ err, session: this.sessionKey }, "Tool-answered callback threw"); }
          if (!agent) this.onToolContent?.(tr.tool_use_id, tr.content, [content, structured]);
        }
        const summary = summarizeToolResult(tr.content, name);
        log.info(
          { tool: name ?? "?", ...(tr.is_error ? { is_error: true } : {}), ...(agent ? { agent } : {}) },
          `${tr.is_error ? "[ERR] " : ""}${name ?? "?"} result: ${summary}`,
        );
        if (tr.is_error) this.mcpAuthRefresher.report(name, summary);
        watchBus.publish({
          type: "tool.end",
          ...(this.sessionKey ? { sessionKey: this.sessionKey } : {}),
          tool: name ?? "?",
          ...(tr.tool_use_id ? { toolUseId: tr.tool_use_id } : {}),
          ok: !tr.is_error,
          ...(startedAt !== undefined ? { durationMs: Date.now() - startedAt } : {}),
          ...(agent ? { agent } : {}),
        });
        // Attributed to a turn only when that turn's own Bash call produced
        // it and the turn is still the one running.
        const turn = !agent && name === "Bash" && issuer !== undefined && issuer === this.currentRequest?.replyContext
          ? issuer : undefined;
        const command = name === "Bash" && tr.tool_use_id ? this.toolCommands.get(tr.tool_use_id) : undefined;
        this.onToolResult?.(name ?? "?", tr.content, tr.is_error === true, turn, ...(command !== undefined && startedAt !== undefined ? [{ command, startedAt }] : []));
      }
    }
  }

  private joinRequest(req: MessageRequest, echoed: boolean): void {
    req.onFolded?.({ into: this.currentRequest?.attempt, uuid: req.message.uuid });
    req.mirrorJoined = req.onJoined?.(this.currentRequest?.replyContext, echoed) ?? false;
    if (req.onJoined && this.currentRequest?.replyContext) this.currentRequest.replyContext.webJoined = true;
    // The joined message is now the latest one this turn answers.
    if (this.currentRequest?.replyContext && req.replyContext?.voice !== undefined) this.currentRequest.replyContext.voice = req.replyContext.voice;
    if (this.currentRequest?.replyContext && req.replyContext?.fromApp) this.currentRequest.replyContext.fromApp = true;
    this.mergedRequests.push(req);
  }
  /**
   * Steer bookkeeping from the CLI's replay events (`--replay-user-messages`):
   * a pending steer echoed mid-turn was injected, fold it in; the promoted
   * steer echoed at its turn's start means the rest were batched into it.
   */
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
        // is still in this list, though the CLI may not have taken it. It
        // then settles with this turn, and `modelHolds` forgets it before
        // its own run: errs to the safe side, as a message not held never
        // counts as the owner's (one more approval asked, none skipped).
        for (const entry of this.pendingSteers) this.joinRequest(entry.req, false);
        this.pendingSteers = [];
        return;
      }
      const idx = this.pendingSteers.findIndex((e) => e.text === text);
      const entry = this.pendingSteers[idx];
      if (entry !== undefined) {
        this.pendingSteers.splice(idx, 1);
        this.joinRequest(entry.req, true);
        log.info({ session: this.sessionKey }, "Steered message joined the in-flight turn");
      }
    }
  }

  /**
   * Serialize "wait for idle, then claim", held only until the claim. Nothing
   * on the event-loop side takes it, so it cannot deadlock on a turn.
   */
  private readonly withClaimLock = createClaimLock();

  /**
   * Take the next turn for `req`: the busy check and assignment are one
   * synchronous step, re-tested after every wake, so exactly one claimant
   * wins; the lock keeps waiters in order.
   */
  private async acquireTurn(req: MessageRequest, abandoned?: () => boolean): Promise<void> {
    await this.withClaimLock(async () => {
      for (;;) {
        if (!this.alive) throw new Error("Session is closed");
        if (abandoned?.()) throw new TurnInterruptedError("Turn ended before it took the session.");
        // Stop took it back while it waited (withdrawWaitingClaim): settled there.
        if (this.withdrawnClaims.has(req)) return;
        if (!this.isBusy()) {
          this.currentRequest = req;
          this.onTurnClaimed();
          this.resetTurnBlocks();
          this.turnSawAssistant = false;
          this.turnApiError = null;
          this.turnHadModelFrame = false;
          this.refreshActivityTimeout();
          this.pushOwnTurn(req);
          // Claimed while a turn the CLI started itself runs, before its first block: it waits behind it.
          this.parkBehindCliTurn();
          return;
        }
        // Steered messages can keep the session busy past the turn the
        // agent-level queue serialized against (they may run as a follow-up
        // turn).
        await new Promise<void>((resolve) => {
          this.idleWaiters.push(resolve);
          this.waitingClaim = { req, wake: resolve };
        });
        if (this.waitingClaim?.req === req) this.waitingClaim = null;
      }
    });
  }

  async send(options: SendOptions): Promise<string> {
    const { text, images, documents, onBlock, onBlockAbandoned, onBlockRetract, origin, silentDelivery, replyContext, onPromptHandedOff, onModelHolds, attempt, onNotRun, abandoned } = options;
    if (!this.alive) throw new Error("Session is closed");

    const content = buildContentBlocks(text, images, documents);
    let sent: MessageRequest | undefined;

    return new Promise<string>((resolve, reject) => {
      const req: MessageRequest = sent = {
        message: {
          type: "user",
          message: { role: "user", content: content as never },
          parent_tool_use_id: null,
          // The SDK fails closed without an origin (isHuman gates).
          ...(origin ? { origin } : {}),
        },
        resolve,
        reject,
        ...(onBlock ? { onBlock } : {}),
        ...(onBlockAbandoned ? { onBlockAbandoned } : {}),
        ...(onBlockRetract ? { onBlockRetract } : {}),
        ...(silentDelivery ? { silentDelivery } : {}),
        ...(onPromptHandedOff ? { onPromptHandedOff } : {}),
        ...(onModelHolds ? { onModelHolds } : {}),
        ...(attempt ? { attempt } : {}),
        ...(onNotRun ? { onNotRun } : {}),
        replyContext,
      };
      // Rejects only if the session dies before the claim; once claimed, the
      // turn's own resolve/reject settle this promise.
      this.acquireTurn(req, abandoned).catch(reject);
    }).finally(() => { if (sent?.message.uuid) this.modelHolds.forget(sent.message.uuid); });
  }

  /**
   * Inject a message into the in-flight turn (config `steering`) at its next
   * tool boundary, or as the next turn if none is left: resolves STEER_MERGED
   * when merged, else with that turn's response. A plain send() when idle.
   */
  async steer(options: SteerOptions): Promise<string> {
    const { text, images, documents, onBlock, onBlockAbandoned, onBlockRetract, origin, onModelHolds, audience, attempt, join = {} } = options;
    const { replyContext, onJoined, canJoin, onHandedOff, onPromptHandedOff, onFolded, onNotRun } = join;
    if (!this.alive) throw new Error("Session is closed");
    // Re-checked at injection with no await: missing audience evidence fails
    // closed, back to the queue (SteerDeclinedError).
    if (replyContext?.channel === "web" && (!this.isBusy() || !this.isInteractiveTurn() || canJoin?.() !== true)) {
      throw new SteerDeclinedError();
    }
    if (!this.isBusy()) return this.send({ text, images, documents, onBlock, onBlockAbandoned, onBlockRetract, origin, silentDelivery: false, replyContext, onPromptHandedOff, ...(onModelHolds ? { onModelHolds } : {}), ...(attempt ? { attempt } : {}), ...(onNotRun ? { onNotRun } : {}) });

    // A suppressed turn never delivers its reply text, so the note travels with
    // the message saying where to answer: the asker's chat (a summoned group's
    // message names the group), not the session key. Redundant if it runs as
    // its own turn.
    const targets = audience?.length ? audience : (this.sessionKey ? [this.sessionKey] : []);
    const injected = this.currentRequest?.silentDelivery === true && targets.length > 0
      ? `${text}\n${silentTurnSteerNote(targets)}`
      : text;

    const content = buildContentBlocks(injected, images, documents);
    const uuid = randomUUID();
    if (onModelHolds) this.modelHolds.steered(uuid, onModelHolds);

    return new Promise<string>((resolve, reject) => {
      const req: MessageRequest = {
        replyContext, onJoined,
        // "next" is the CLI's default priority for queued commands; set
        // explicitly so mid-turn injection (drained at tool boundaries via
        // getCommandsByMaxPriority("next")) does not depend on the default.
        message: {
          type: "user",
          uuid,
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
        ...(onFolded ? { onFolded } : {}),
        ...(attempt ? { attempt } : {}),
        ...(onNotRun ? { onNotRun } : {}),
      };
      // Keyed on the text the CLI received (note included): that is what it
      // echoes back, and matchSteerEchoes compares verbatim.
      this.pendingSteers.push({ req, text: injected });
      this.pushInput(req.message, replyContext?.requestId, onPromptHandedOff);
      onHandedOff?.();
    }).finally(() => { this.modelHolds.forget(uuid); });
  }

  getSessionId(): string | null {
    return this.sessionId;
  }

  /** Steered messages riding on the in-flight turn (merged or still pending). */
  steeredRequestCount(): number {
    return this.mergedRequests.length + this.pendingSteers.length;
  }

  /** Stop the turn and retire the session: every request rejects with `err`, so the manager never retries it. */
  interrupt(err: Error): void {
    this.failTurn(err);
    this.close();
  }

  /** Resolves when the SDK event loop ended; the child may still be exiting. */
  whenEventLoopDone(): Promise<void> {
    return this.eventLoopDone;
  }

  /**
   * Resolves once a closed session is gone: loop ended and child exited (it
   * can append to the transcript until then). Never rejects. Waits on the child
   * itself (`transport.process`, probed: not in the SDK's types), since the
   * SDK stops waiting after ~2s. Callers bound it.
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

  /** The last 8 KiB of a shell or Monitor task's output (`get_task_output`, probed: untyped). Undefined when unavailable. */
  async getTaskOutput(taskId: string): Promise<{ output: string; size: number } | undefined> {
    if (!this.alive) return undefined;
    const runtimeQuery = this.q as unknown as { getTaskOutput?: (id: string) => Promise<{ output?: unknown; size?: unknown }> };
    if (typeof runtimeQuery.getTaskOutput !== "function") return undefined;
    const value = await runtimeQuery.getTaskOutput.call(this.q, taskId);
    if (!value || typeof value.output !== "string") return undefined;
    return { output: value.output, size: typeof value.size === "number" ? value.size : Buffer.byteLength(value.output) };
  }

  /**
   * Retire the session, synchronously: shutdown has seconds. An open delivery
   * is abandoned and the in-flight turn rejected here, since the event loop
   * may be parked on a wedged send and neither would happen in time.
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

/** The message a frame says the CLI took: its echo, or `command_lifecycle` `started`. */
function takenUuidOf(event: SDKMessage): string | undefined {
  const e = event as { type?: string; isReplay?: boolean; uuid?: string; command_uuid?: string; state?: string };
  if (e.type === "user" && e.isReplay === true && e.uuid) return e.uuid;
  if (e.type === "command_lifecycle" && e.state === "started" && e.command_uuid) return e.command_uuid;
  return undefined;
}

/**
 * A turn the owner's Stop is about while it waits behind a turn the CLI
 * started itself: the owner's own message, or a task's turn (a task is
 * stopped on the owner's behalf), by `ReplyContext.usage.source`. Every other
 * source on the owner's key (a cron job's run, a harness turn, a heartbeat, a
 * delegate's, task-relay, restart or background turn, a summoned group's
 * message) is not the owner's to stop.
 */
function stoppedByOwner(request: TurnRequest): boolean {
  const source = request.replyContext?.usage?.source;
  return source === "owner" || source === "task";
}

/** Stop ended this request with nothing of its attempt run (TurnRequest.onNotRun). */
function markStoppedNotRun(request: TurnRequest): void {
  if (request.replyContext) request.replyContext.stopped = true;
  request.onNotRun?.();
}
