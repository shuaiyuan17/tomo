/**
 * One conversation on the embedded OpenCode host, as the manager holds it: a
 * `RuntimeSession` (runtime/session.ts) and nothing more. `OpencodeRuntime`
 * (runtime.ts) builds it, after the session exists on the host, is bound to
 * Tomo's plugin and has its shell environment registered.
 *
 * A TURN. `send()` claims the session, hands the prompt to the host
 * (`sessions.prompt` resolves when the prompt is admitted, not when the turn
 * ends) and waits for the execution's end in the session's events. Each
 * `session.text.ended` is one reply block: prepared by the same rules as a
 * Claude block (`prepareBlock`, given by the caller) and handed to `onBlock`,
 * awaited, one at a time. That wait is behind the pump's queue (event-pump.ts),
 * so a slow channel holds up this session's events and nobody else's.
 *
 * A BLOCK IS HELD UNTIL ITS MODEL CALL IS KNOWN TO STAND. OpenCode emits
 * `session.text.ended` for a model call whose stream then drops and which it
 * makes again: the text of the failed try is not part of the conversation,
 * and the next try says it again. In 2.5.1 a dropped stream reads
 * `text.ended, step.streamed, [tool.failed,] step.failed, retry.scheduled`,
 * and one that stands reads `text.ended, step.streamed` and then either
 * `step.ended` at once (no tool) or the tools' events (`tool.progress`,
 * `tool.success`, `tool.failed`) and `step.ended` only when the last tool is
 * done. `step.streamed` itself says nothing either way. So a step's blocks
 * are handed on at the first of: `tool.progress` or `tool.success` after
 * `step.streamed` (a tool is running or ran, so the stream stood: the text
 * written before a tool call does not wait for the tool), or `step.ended`.
 * They are dropped at a `step.failed` that no Stop of the owner's was asked
 * before, at `retry.scheduled`, and when the execution fails. When the
 * owner's Stop ends the execution (the step it cut fails too) they are handed
 * on: OpenCode keeps what was said in the conversation. A step's tool calls
 * are counted into the usage row by the same rule.
 *
 * When Tomo itself gives up on the turn (the timeout, a lost stream, a close)
 * after `step.streamed` and with no `step.failed` seen, the held blocks are
 * handed on first, in order, and the turn rejects only when those deliveries
 * have settled or `LATE_DELIVERY_MS` is over (what is still out then is given
 * up on, and nothing of the turn is delivered after it has rejected). That is
 * for a tool that reports no progress (one of Tomo's own) and hangs with the
 * text before it still held.
 * THE SINK OWNS A DELIVERY ONCE IT HAS IT. The session cannot cancel a
 * delivery it has handed to `onBlock`: there is no cancellation to hand a
 * channel. After a bound (`DELIVERY_TIMEOUT_MS` in a turn, `LATE_DELIVERY_MS`
 * for a turn given up on) it stops handing over further blocks of a turn that
 * has ended and reports the one in flight as abandoned, once; what an
 * already-started delivery still sends (the rest of a block's attachments,
 * say) is the sink's. The Claude session has the same contract
 * (agent/live-session.ts, `shipBlock` and `abandonDelivery`).
 * ACCEPTED TRADE-OFF: `step.streamed` is also what a dropped stream emits,
 * with its `step.failed` right behind. If Tomo gives up exactly between the
 * two (the event stream is lost there, or the session is closed before the
 * second is read), the partial text of a failed model call is delivered, in
 * a turn that ends in an error anyway. The other choice loses real text
 * whenever a silent tool hangs, which is the worse failure. On the real host
 * the two events arrive together, and the timeout cannot fall between them:
 * it does not run while events are waiting to be read.
 *
 * NOTHING RUNS WITHOUT A TURN. OpenCode can start an execution by itself (a
 * background command that ended wakes its session). This session has no
 * background work: while no turn of Tomo's is in flight the binding bars
 * every tool (runtime.ts), an execution that starts then is interrupted, and
 * its events are logged and dropped, never delivered.
 *
 * A TURN TAKES ONLY ITS OWN EXECUTION. Every prompt goes through the host's
 * inbox (`session.inbox.enqueued`, with the id `sessions.prompt` returns),
 * and each execution begins `execution.started`, then `inbox.delivered` with
 * the id of the item it runs first. The execution events carry no id of
 * their own. So a turn takes an execution as its own unless the item it
 * delivers first is known not to be one of the turn's prompts: an item that
 * is not a user prompt (a compaction), one enqueued while no turn was in
 * flight, or any other once the turn's prompts are all back with their ids.
 * An execution that is not the turn's is FOREIGN: its events and its end go
 * to no turn, and do not count as the turn's activity. Without this, a turn
 * that claims the session while such an execution is still ending (asked for
 * a compaction, say, refused by the plugin's tripwire) took that execution's
 * end as its own and failed; its prompt then ran as an execution of nobody's
 * and was interrupted. Never a wait without a bound: the id of a prompt not
 * back yet is waited for `OWN_ID_WAIT_MS` at most (and a quarter of the
 * inactivity timeout, which that wait would hold up), and what cannot be told
 * apart is the turn's, as before. A foreign execution whose end is not seen
 * ends at the next `execution.started` (the host runs one at a time), and a
 * turn's own item delivered into a foreign execution makes it the turn's
 * (its id waited for the same way). An execution that becomes known
 * as the turn's own after the owner's Stop is interrupted too, whatever the
 * Stop's own interrupt hit (another execution, none yet, or this one while
 * it was still being told). A prompt call
 * that rejects while its item is being told fails the turn at once, as a
 * prompt the host did not take. Until the host is seen to report its inbox,
 * executions are not told apart at all, as before.
 *
 * NO COMMAND HAS A TIMEOUT OF ITS OWN (plugin.ts, SHELL TIMEOUT). What bounds
 * a command that hangs is this session's inactivity timeout: it fails the
 * turn AND closes the session, and closing interrupts the execution, which
 * kills the command. `stop()` and `interrupt()` kill it the same way.
 *
 * NO PLUGIN, NO REPLY (plugin.ts, NO GATE, NO TOOL). OpenCode can take
 * Tomo's plugin out of a location and go on without it: then the model gets
 * OpenCode's own prompt, not Tomo's. Three checks, each ends the turn with an
 * error and closes the session:
 * - before every prompt, the plugin must say its hooks are in place
 *   (`live`). If not, the prompt is not sent;
 * - the plugin's context hook must have run for every model call of the turn
 *   by the time the model answers it (`plugin.consulted`, counted against
 *   the steps). `live` alone is not enough: it stays true when OpenCode takes
 *   the hooks out without telling the plugin. This is checked before the
 *   step's first block is handed on, so nothing of such a call is delivered;
 * - a permission question nobody answered (`unguarded` from the pump, which
 *   rejects it): a tool call got past where the plugin should have decided.
 *
 * WHEN TOMO GIVES UP ON A TURN, THE SESSION GOES WITH IT (timeout, a lost
 * event stream, a command left in the background, the plugin not in place).
 * The execution may still be running on the host, and its late events must
 * not be taken for the next turn's: the next turn gets a new session object
 * on the same conversation, after this one's execution was seen to end
 * (`whenClosed`). A turn OpenCode itself reports as failed leaves the session
 * as it is.
 *
 * NOT HERE: background tasks and live MCP/skills control (`tasks`, `tooling`
 * are left out), merging a message into a running turn (`steer` declines
 * while busy), taking a block back (`onBlockRetract` is never called).
 *
 * COMPACTION. OpenCode's own compaction is off (host.ts): Tomo manages the
 * context (context.ts), and the plugin refuses a compaction request.
 *
 * OVERFLOW. With its compaction off, a request the provider refuses as too
 * long fails the execution (`provider.invalid-request`, with the provider's
 * words). With `recoverOverflow` given, the turn does not fail there: the
 * context is force-compacted, and the session is prompted again with a short
 * note in place of the message, which is stored and unanswered, so the model
 * is not sent it twice. The turn then ends with that execution. Once per
 * turn: a second refusal or a compaction that changed nothing fails it as
 * before. The compaction is on the turn's inactivity clock, restarted after
 * each stretch it writes (a timeout fails the turn and aborts it); the
 * owner's Stop aborts it and the turn ends as stopped.
 */
import { renderResponseBlocks, type ResponseBlock } from "../../agent/block-render.js";
import { EMPTY_REPLY, EXECUTION_ERROR_RESPONSE, SdkResultError, SteerDeclinedError, type QueryResult } from "../../agent/sdk-result.js";
import { DELIVERY_TIMEOUT_MS, formatTimeout, normalizeTimeoutMs, queryTimeoutError } from "../../agent/turn-timeouts.js";
import type { ReplyContext } from "../../agent/live-session.js";
import { log } from "../../logger.js";
import { isTaskSessionKey } from "../../sessions/keys.js";
import { USAGE_LEDGER_VERSION, type UsageLedgerRow, type UsageRecorder } from "../../usage/ledger.js";
import { formatTomoEvent } from "../../tomo-event.js";
import type { ForceCompactOutcome } from "./context.js";
import type { RuntimeSendOptions, RuntimeSession, RuntimeSteerOptions, ShellCall } from "../session.js";
import type { PumpItem, SessionEvents } from "./event-pump.js";
import type { OpencodeHost, PromptFile, RawEvent } from "./host.js";

/** What one block puts on the wire, or null when it ships nothing: `prepareReplyBlock` of agent/block-render.ts, with the session's settings applied. */
export type PrepareBlock = (block: ResponseBlock) => { text: string; outgoing: string } | null;

export const SESSION_CLOSED = "Session is closed";
/** How long a closed session waits to see its execution end before it stops listening. */
export const CLOSE_SETTLE_MS = 10_000;
/** How long a turn that is being given up on waits for the delivery of what its last step said, all blocks together. */
export const LATE_DELIVERY_MS = 10_000;
/** How long the end of a turn waits for the host's context reading. */
const CONTEXT_READ_MS = 3_000;
/** The name the manager knows a shell tool by (`RestartCoordinator` recognises a restart by it). */
const SHELL_TOOL_AS = "Bash";

export interface OpencodeSessionDeps {
  /** Tomo's session key. */
  key: string;
  /** OpenCode's id of the conversation (`ses_…`). */
  sessionID: string;
  /** The model the session was opened on, as `provider/model`: the usage row's model unless a step names another. */
  model: string;
  host: Pick<OpencodeHost, "sessions" | "experimental">;
  /** This session's events, already open: nothing of a turn is lost between here and the first prompt. */
  events: SessionEvents;
  /** Resolves once the pump is attached to the stream; a prompt sent before that can lose the start of its turn. */
  whenAttached: () => Promise<void>;
  prepareBlock: PrepareBlock;
  timeoutMs: number;
  /** Ship `session.reasoning.ended` as a thinking block. Otherwise reasoning is dropped. */
  showThinking: boolean;
  /** Whether the plugin's hooks are in place in the session's location right now (`TomoPlugin.live`). Asked before every prompt. */
  live: () => boolean;
  /**
   * How often Tomo's plugin was asked for this session's prompt since
   * `arm()`. It is, before every model call. If the model answered a call
   * and it was not, the plugin is not in the host and the session has no
   * gate.
   */
  plugin: { arm(): void; consulted(): number };
  /** Take the session's binding off the plugin: from then on it has no tool, no prompt and no shell. */
  unbind: () => void;
  /** Called once, when the session closes. */
  onClosed?: (session: OpencodeSession) => void;
  /** As `LiveSessionSettings.onToolResult`. A `shell` result is reported under the name "Bash", with the running turn's context. */
  onToolResult?: (toolName: string, content: unknown, isError: boolean, turn?: ReplyContext, call?: ShellCall) => void;
  /** One row per execution for the usage ledger. */
  recordUsage?: UsageRecorder;
  /** The turn's prompt was stored, under `id` when the host said (`sessions.prompt`'s answer); undefined first, as the prompt is sent. */
  onPromptStored?: (id: string | undefined) => void;
  /**
   * Force-compact the context after the provider refused a request as too long (`window`: its size, when known). See OVERFLOW.
   * `onRound`: a stretch was written (the inactivity clock restarts).
   */
  recoverOverflow?: (window: number | undefined, signal: AbortSignal, onRound: () => void) => Promise<ForceCompactOutcome | null>;
}

interface Turn {
  options: RuntimeSendOptions;
  resolve: (response: string) => void;
  reject: (err: Error) => void;
  /** The blocks of the reply so far, as the model wrote them. */
  parts: ResponseBlock[];
  /** The blocks of the step that is running: part of the reply only once its model call is known to stand. */
  held: ResponseBlock[];
  /** `session.step.streamed` was seen for the step that is running: its stream ended, well or not. */
  streamed: boolean;
  /** `session.step.failed` was seen for the step that is running. */
  stepFailed: boolean;
  /**
   * Tool calls of the running step not yet counted into `tools`, by call id.
   * A call is a tool call of the turn only once its step is known to stand
   * (`stood`): one a dropped stream cut off is not, whatever ends the step.
   */
  pendingCalls: Set<string>;
  /** The calls counted into `tools`, by call id: each counts once, however many events name it. */
  countedCalls: Set<string>;
  /** The running step's model call is known to stand: a tool of it ran or is running, or the step ended. */
  stood: boolean;
  /** The usage row was written. One per execution, whatever ends the turn. */
  recorded: boolean;
  /** Set once the execution's end was read: settles the turn as it ended. From then on nothing fails it. */
  settle: ((result: QueryResult) => void) | undefined;
  /** `sessions.prompt` was called and has not rejected: the host may have the prompt. */
  promptSent: boolean;
  /** `onPromptHandedOff` was called. */
  handedOff: boolean;
  /** The owner pressed Stop on this turn. */
  stopRequested: boolean;
  /** The plugin was seen to be in place for the step that is running. */
  pluginChecked: boolean;
  /** `session.step.started` events seen: the model calls of this turn. */
  stepsStarted: number;
  /** `session.execution.started` was seen: the host has the prompt, whatever its prompt call says. */
  executionSeen: boolean;
  /** An execution started and the item it delivers first has not been seen: whose it is is not known yet (A TURN TAKES ONLY ITS OWN EXECUTION). */
  identifying: boolean;
  /** The inbox ids of this turn's prompts, as `sessions.prompt` returned them. */
  ownInboxIds: Set<string>;
  /** This turn's prompt calls that have not returned yet. */
  admitting: Set<Promise<unknown>>;
  /** A prompt call of this turn returned no id: its items cannot be told apart. */
  ownIdUnknown: boolean;
  /** A prompt call of this turn rejected: what it said. */
  promptFailed: unknown;
  startedAt: number;
  steps: number;
  tools: number;
  costUsd: number;
  tokens: { input: number; output: number; cacheRead: number; cacheCreated: number };
  /** The last step's prompt size: the crude context figure when the host gives none. */
  lastStepPrompt: number;
  /** The model the steps named, as `provider/model`. */
  model: string | undefined;
  /** Tool names by call id. */
  toolNames: Map<string, string>;
  /** The command of each `shell` call under way, by call id. */
  shellCalls: Map<string, ShellCall>;
  /** The context was force-compacted for an overflow in this turn (see OVERFLOW). */
  overflowRecovered: boolean;
  /** Aborts the forced compaction running for this turn, if one is. */
  recovery: AbortController | undefined;
}

interface OutstandingDelivery {
  turn: Turn;
  abandoned: boolean;
}

/** Events that mean the model answered a request: by then the plugin's context hook has run for the turn. */
const MODEL_ANSWERED = /^session\.(?:step\.(?:first-token|streamed|ended)|text\.|reasoning\.|tool\.)/;

export class OpencodeSession implements RuntimeSession {
  lastResult: QueryResult | null = null;
  compactedSinceLastResult = false;

  private alive = true;
  private current: Turn | null = null;
  /** An execution of this session may be running on the host: a prompt was sent, and no end was seen. */
  private executing = false;
  /** The execution running is no turn's (A TURN TAKES ONLY ITS OWN EXECUTION): its events and its end are dropped. */
  private foreignExecution = false;
  /** Inbox items known not to be a prompt of Tomo's: enqueued while no turn was in flight, or not a user prompt. */
  private readonly foreignItems = new Set<string>();
  /** The host was seen to report its inbox. Until then executions are told apart as they always were: not at all. */
  private inboxSeen = false;
  private lastActivity = Date.now();
  private lastContextMax = 0;
  private readonly timeoutMs: number;
  private activityTimer: ReturnType<typeof setTimeout> | null = null;
  private deliverySuspensions = 0;
  private outstanding: OutstandingDelivery | null = null;
  private idleWaiters: Array<() => void> = [];
  /** Turns sent that do not have the session yet, in order. */
  private waiting: Turn[] = [];
  private turnStartWaiters: Array<() => void> = [];
  private claimLock: Promise<void> = Promise.resolve();
  /** Ends the wait of the delivery in flight, at close(). One delivery at a time. */
  private deliveryClosed: (() => void) | undefined;
  private signalExecutionEnded: (() => void) | undefined;
  /** The last `sessions.prompt` call, settled either way; undefined once it has returned. */
  private promptOut: Promise<void> | undefined;
  private promptLingers = false;
  private promptReturned: Promise<void> = Promise.resolve();
  private readonly eventLoopDone: Promise<void>;
  private closedSettled: Promise<void> | undefined;

  constructor(private readonly deps: OpencodeSessionDeps) {
    this.timeoutMs = normalizeTimeoutMs(deps.timeoutMs);
    this.eventLoopDone = this.consume();
  }

  // ---- turns ----

  async send(options: RuntimeSendOptions): Promise<string> {
    if (!this.alive) throw new Error(SESSION_CLOSED);
    return new Promise<string>((resolve, reject) => {
      const turn: Turn = {
        options, resolve, reject,
        parts: [], held: [], streamed: false, stepFailed: false, pendingCalls: new Set(), countedCalls: new Set(), stood: false, recorded: false, settle: undefined, promptSent: false, handedOff: false, stopRequested: false, pluginChecked: false, stepsStarted: 0, executionSeen: false,
        identifying: false, ownInboxIds: new Set(), admitting: new Set(), ownIdUnknown: false, promptFailed: undefined,
        startedAt: Date.now(), steps: 0, tools: 0, costUsd: 0,
        tokens: { input: 0, output: 0, cacheRead: 0, cacheCreated: 0 },
        lastStepPrompt: 0, model: undefined, toolNames: new Map(), shellCalls: new Map(), overflowRecovered: false, recovery: undefined,
      };
      this.waiting.push(turn);
      // Rejects only if the session dies before the claim; once claimed, the turn settles this promise.
      this.acquire(turn).catch(reject).finally(() => this.unwait(turn));
    });
  }

  /**
   * No message joins a running turn here: OpenCode gives no link from a reply
   * block to the message it answers. Busy: declined, and TurnRunner hands the
   * message back to the session's queue as its own turn. The owner's browser
   * input is declined when idle too, as on the Claude path: it goes through
   * the queue, never around it.
   */
  async steer(options: RuntimeSteerOptions): Promise<string> {
    const { text, images, documents, onBlock, onBlockAbandoned, onBlockRetract, origin, join = {} } = options;
    if (!this.alive) throw new Error(SESSION_CLOSED);
    if (this.isBusy() || join.replyContext?.channel === "web") throw new SteerDeclinedError();
    return this.send({ text, images, documents, onBlock, onBlockAbandoned, onBlockRetract, origin, silentDelivery: false, replyContext: join.replyContext, onPromptHandedOff: join.onPromptHandedOff });
  }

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

  /** Wait for the session to be idle and claim it, in one step with no await between the check and the claim; waiters keep their order. */
  private async acquire(turn: Turn): Promise<void> {
    await this.withClaimLock(async () => {
      for (;;) {
        if (!this.alive) throw new Error(SESSION_CLOSED);
        if (!this.current) {
          this.unwait(turn);
          if (turn.stopRequested) {
            // Stopped before it had the session: it never runs.
            if (turn.options.replyContext) turn.options.replyContext.stopped = true;
            turn.resolve("NO_REPLY");
            return;
          }
          this.current = turn;
          this.lastActivity = Date.now();
          this.deps.plugin.arm();
          for (const wake of this.turnStartWaiters.splice(0)) wake();
          this.refreshActivityTimeout();
          void this.dispatch(turn);
          return;
        }
        await new Promise<void>((resolve) => this.idleWaiters.push(resolve));
      }
    });
  }

  private unwait(turn: Turn): void {
    const at = this.waiting.indexOf(turn);
    if (at >= 0) this.waiting.splice(at, 1);
  }

  /** Hand the prompt to the host. The turn's end comes from the events. */
  private async dispatch(turn: Turn): Promise<void> {
    try {
      const files = promptFiles(turn.options);
      await this.deps.whenAttached();
      if (this.current !== turn) return;
      if (!this.deps.live()) {
        // Nothing was sent, so the message may run again on a new session: the caller opens one, which waits for the plugin.
        log.error({ session: this.deps.key }, "OpenCode: Tomo's plugin is not in place; the prompt is not sent and the session closes");
        this.interrupt(new Error(SESSION_CLOSED));
        return;
      }
      this.executing = true;
      turn.promptSent = true;
      // The last turn's prompt id is not this turn's boundary: until this one's is known, the context's fallback rule applies.
      this.deps.onPromptStored?.(undefined);
      const admitted = this.sendPrompt(turn, turn.options.text, files);
      // The id the prompt is stored under: where the turn in flight starts, for a forced compaction (context.ts).
      void admitted.then((stored) => {
        const id = (stored as { id?: unknown } | null)?.id;
        if (this.current === turn) this.deps.onPromptStored?.(typeof id === "string" ? id : undefined);
      }, () => {});
      await admitted;
      // A Stop that came before the host had the prompt interrupted nothing: now there is something to interrupt.
      if (this.current === turn && turn.stopRequested) void this.fireInterrupt();
    } catch (err) {
      if (this.current !== turn) return;
      if (turn.executionSeen) {
        // The execution started all the same: the turn goes on, and ends with it.
        log.warn({ err, session: this.deps.key }, "OpenCode: the prompt call failed after its execution had started; the turn goes on");
        this.handOff(turn);
        if (turn.stopRequested) void this.fireInterrupt();
        return;
      }
      this.promptNotTaken(err);
      return;
    }
    this.handOff(turn);
  }

  /**
   * Tell the caller the host has the prompt: from then on the message may
   * run, so it must never be sent again. Said when `sessions.prompt` returns,
   * at the start of an execution known to be the turn's (or any once its
   * prompt was sent), and when the turn is given up on
   * while that call is still out (its outcome is not known then, and saying
   * "not handed over" for a prompt that was would run the message twice).
   */
  private handOff(turn: Turn): void {
    if (turn.handedOff) return;
    turn.handedOff = true;
    try {
      turn.options.onPromptHandedOff?.();
    } catch (err) {
      log.warn({ err, session: this.deps.key }, "onPromptHandedOff threw");
    }
  }

  /** The turn is no longer the session's: timers off, waiters woken. The caller settles its promise. */
  private endTurn(turn: Turn): void {
    if (this.current !== turn) return;
    this.current = null;
    turn.recovery?.abort();
    this.clearActivityTimeout();
    for (const wake of this.idleWaiters.splice(0)) wake();
  }

  /**
   * Reject the turn in flight, if any. With `sayHeld`, what its running step
   * said is handed on first when the step's stream was not seen to fail: for
   * the ways Tomo gives up on a turn that say nothing against the model call.
   */
  private failTurn(err: Error, sayHeld = false): void {
    const turn = this.current;
    if (!turn) return;
    this.endTurn(turn);
    if (turn.settle) {
      // Its execution ended and was recorded; only the context reading was still out. It ends as it ended.
      turn.settle(this.estimate(turn));
      return;
    }
    if (turn.promptSent) this.handOff(turn);
    // Given up on with a stream that ended and was not seen to fail: its calls were started (one may be what hangs).
    if (turn.streamed && !turn.stepFailed) countCalls(turn);
    // Steps that ran were paid for, whatever ended the turn.
    if (turn.steps > 0) this.recordUsage(turn, "error_during_execution");
    const held = sayHeld && turn.streamed && !turn.stepFailed ? turn.held : [];
    turn.held = [];
    if (held.length > 0 && turn.options.onBlock) {
      // The turn rejects when what it said is with the channel, not before: nothing of it arrives after its error.
      void this.sayThenReject(turn, held, err);
      return;
    }
    turn.reject(err);
  }

  // ---- events ----

  private async consume(): Promise<void> {
    try {
      for await (const item of this.deps.events) {
        try {
          await this.handle(item);
        } catch (err) {
          log.error({ err, session: this.deps.key }, "OpenCode: handling a session event failed");
        }
      }
    } finally {
      // The queue ended under a live session (the pump stopped, or another reader took the session): nothing more will arrive.
      if (this.alive) {
        const turn = this.current;
        // A turn the host may have is not one to run again: "Session is closed" alone would say it could be.
        if (turn?.promptSent) this.giveUp(new SdkResultError("I lost track of that turn (its events stopped), so I stopped it.", "error_during_execution", ["the session's event queue ended during the turn"], turn.steps));
        else this.close();
      }
    }
  }

  private async handle(item: PumpItem): Promise<void> {
    if (item.kind === "lost") {
      if (!this.alive || !this.current) return;
      // Nothing of this turn is at the host: it waits for the stream to come back (`dispatch`), and the pump says `lost`
      // again for every try that fails meanwhile.
      if (!this.current.promptSent) return;
      log.error({ err: item.error, session: this.deps.key }, "OpenCode: the event stream was lost during a turn; the turn fails and the session closes");
      this.giveUp(new SdkResultError("I lost track of that turn (the event stream was lost), so I stopped it.", "error_during_execution", [item.error.message], this.current.steps));
      return;
    }
    if (item.kind === "unguarded") {
      if (!this.alive) return;
      // The pump has rejected the question, so the call does not run. Whatever else this execution does, it does without the plugin.
      log.error({ session: this.deps.key, action: item.action }, "OpenCode asked for a permission Tomo's plugin did not decide; the turn fails and the session closes");
      this.interrupt(new SdkResultError(EXECUTION_ERROR_RESPONSE, "error_during_execution", [`Tomo's plugin did not decide a tool call (${item.action}): the session has no tool gate`], this.current?.steps ?? 0));
      return;
    }
    const event = item.event;
    // The end of an execution that is not the turn's, with the turn's prompt sent and its own execution still to come,
    // is not the end of what may run: a close from here on still interrupts and settles (settleClose).
    if (isExecutionEnd(event.type) && !(this.foreignExecution && this.current?.promptSent === true)) {
      this.executing = false;
      this.signalExecutionEnded?.();
    }
    if (event.type.startsWith("session.compaction.")) this.compactedSinceLastResult = true;
    // A retired session handles nothing: it only watched for its execution's end, above.
    if (!this.alive) return;

    const turn = this.current;
    if (event.type.startsWith("session.inbox.")) this.inboxSeen = true;
    if (event.type === "session.inbox.enqueued") this.noteEnqueued(event.data, turn);
    if (this.foreignExecution) {
      if (isExecutionEnd(event.type)) {
        // Its end is no turn's.
        this.foreignExecution = false;
        log.warn({ session: this.deps.key, type: event.type }, "OpenCode: an execution that was not the turn's ended; the turn goes on");
        return;
      }
      if (event.type === "session.execution.started") {
        // The host runs one execution at a time: the foreign one's end was missed. This one is told apart below.
        this.foreignExecution = false;
      } else if (turn && event.type === "session.inbox.delivered" && typeof event.data?.inboxID === "string") {
        // The turn's prompt delivered into it makes it the turn's from here on. Its id may not be back yet: the same bounded wait.
        if (!(await this.isOwnItem(turn, event.data.inboxID)) || this.current !== turn || !this.alive || !this.foreignExecution) return;
        this.foreignExecution = false;
        this.lastActivity = Date.now();
        this.refreshActivityTimeout();
        turn.identifying = false;
        turn.executionSeen = true;
        this.handOff(turn);
        this.ownExecutionRunning(turn);
        return;
      } else {
        if (!turn) this.dropUnowned(event);
        return;
      }
    }
    this.lastActivity = Date.now();
    if (!turn) {
      this.dropUnowned(event);
      return;
    }
    this.refreshActivityTimeout();
    if (event.type === "session.execution.started") {
      this.executing = true;
      turn.executionSeen = true;
      // Whose it is, the item it delivers first says; with no inbox reported, it is the turn's, as it always was.
      turn.identifying = this.inboxSeen;
      // Handed over now only if it is the turn's, or the host may have the turn's prompt: one that turns out to be
      // another's, started before the prompt was sent, must leave a turn refused before sending free to run again.
      if (!turn.identifying || turn.promptSent) this.handOff(turn);
    }
    if (turn.identifying && event.type === "session.inbox.delivered") {
      turn.identifying = false;
      const own = await this.isOwnItem(turn, event.data?.inboxID);
      if (!this.alive) return;
      if (own && this.current === turn) {
        this.handOff(turn);
        this.ownExecutionRunning(turn);
        return;
      }
      // Not this turn's, or the turn ended while that was being told: either way its end is no turn's.
      this.foreignExecution = true;
      log.warn({ session: this.deps.key }, "OpenCode started an execution that is not the turn's; its events go to no turn");
      if (this.current !== turn) return;
      turn.executionSeen = false;
      if (turn.promptFailed !== undefined && turn.admitting.size === 0 && turn.ownInboxIds.size === 0) {
        // Its prompt call rejected while that was being told, and nothing of the turn's runs: it fails now, as a prompt the host did not take.
        this.promptNotTaken(turn.promptFailed);
      }
      return;
    }
    if (turn.identifying && EXECUTION_CONTENT.test(event.type)) {
      turn.identifying = false;
      this.handOff(turn);
      this.ownExecutionRunning(turn);
    }
    if (event.type === "session.step.started") {
      // A new model call: the plugin must have been asked for this one too.
      turn.stepsStarted += 1;
      turn.pluginChecked = false;
      // What a failed call before it said is gone: this is that call made again. (Anything else was handed on at its step's end.)
      if (turn.stepFailed) this.dropHeld(turn);
      else await this.shipHeld(turn);
      turn.streamed = false;
      turn.stepFailed = false;
      // The calls of a step that never stood were never run: they go uncounted.
      turn.pendingCalls.clear();
      turn.stood = false;
    }
    if (!turn.pluginChecked && MODEL_ANSWERED.test(event.type)) {
      if (this.deps.plugin.consulted() < Math.max(1, turn.stepsStarted)) {
        log.error({ session: this.deps.key }, "OpenCode: the model answered a turn Tomo's plugin was not asked about; the plugin is not in the host. The turn fails and the session closes");
        this.interrupt(new SdkResultError(EXECUTION_ERROR_RESPONSE, "error_during_execution", ["Tomo's plugin is not active in the OpenCode host: the session has no tool gate"], turn.steps));
        return;
      }
      turn.pluginChecked = true;
    }
    const data = event.data ?? {};
    switch (event.type) {
      case "session.text.ended":
        turn.held.push({ type: "text", text: typeof data.text === "string" ? data.text : "" });
        return;
      case "session.reasoning.ended":
        if (this.deps.showThinking) turn.held.push({ type: "thinking", text: typeof data.text === "string" ? data.text : "" });
        return;
      case "session.step.started": {
        const model = data.model as { providerID?: unknown; id?: unknown } | undefined;
        if (typeof model?.providerID === "string" && typeof model.id === "string") turn.model = `${model.providerID}/${model.id}`;
        return;
      }
      case "session.step.ended":
        addStep(turn, data);
        turn.stood = true;
        countCalls(turn);
        await this.shipHeld(turn);
        return;
      case "session.step.streamed":
        turn.streamed = true;
        return;
      case "session.step.failed":
        addStep(turn, data);
        turn.stepFailed = true;
        // Failed by the owner's Stop: what it said and the calls it started stay, for the end of the execution to hand on
        // and count. Failed with no Stop asked for: the step is known not to stand, whatever comes next.
        if (!turn.stopRequested) this.forgetStep(turn);
        return;
      case "session.retry.scheduled":
        // What a failed model call said is not in the conversation: it is made again, and says it again.
        this.forgetStep(turn);
        return;
      case "session.tool.called":
        this.noteShellCall(turn, data);
        this.callSeen(turn, data.id);
        return;
      case "session.tool.progress":
        // A tool of this step is running: its stream stood, and what it said before the call does not wait for the tool.
        if (turn.streamed && !turn.stepFailed) turn.stood = true;
        this.callSeen(turn, data.id);
        if (turn.stood) await this.shipHeld(turn);
        return;
      case "session.tool.input.started":
        if (typeof data.id === "string" && typeof data.name === "string") {
          turn.toolNames.set(data.id, data.name);
          log.info({ session: this.deps.key, tool: data.name }, "OpenCode tool call");
        }
        return;
      case "session.tool.success":
        this.reportToolResult(turn, data, false);
        if (turn.streamed && !turn.stepFailed) turn.stood = true;
        this.callSeen(turn, data.id);
        if (turn.stood) await this.shipHeld(turn);
        return;
      case "session.tool.failed":
        // Not a sign either way: a refused call fails in a step that stands, and so does a call cut off by a dropped stream.
        this.reportToolResult(turn, data, true);
        this.callSeen(turn, data.id);
        return;
      case "session.execution.succeeded":
        await this.finish(turn, { kind: "succeeded" });
        return;
      case "session.execution.failed":
        if (await this.recoverFromOverflow(turn, data.error)) return;
        await this.finish(turn, { kind: "failed", detail: errorDetail(data.error) });
        return;
      case "session.execution.interrupted":
        await this.finish(turn, { kind: "interrupted", detail: `interrupted: ${typeof data.reason === "string" ? data.reason : "unknown"}` });
        return;
      default:
        return;
    }
  }

  /**
   * See OVERFLOW. True when the turn goes on (a new prompt was sent, or the
   * session closed meanwhile and the turn was settled by that); false to
   * fail it as the execution failed.
   */
  private async recoverFromOverflow(turn: Turn, error: unknown): Promise<boolean> {
    const recover = this.deps.recoverOverflow;
    if (!recover || turn.overflowRecovered || turn.stopRequested || !isOverflowError(error)) return false;
    turn.overflowRecovered = true;
    this.forgetStep(turn);
    log.warn({ session: this.deps.key, error: errorDetail(error) }, "OpenCode: the provider refused the request as too long; compacting the context and going on with the turn");
    let outcome: ForceCompactOutcome | null = null;
    // On the turn's inactivity clock: a summary call that hangs times the turn out, which aborts it (endTurn).
    const recovery = new AbortController();
    turn.recovery = recovery;
    this.refreshActivityTimeout();
    try {
      // Each finished round restarts the clock; the rounds are bounded (FORCE_COMPACT_MAX_ROUNDS), so the whole is too.
      outcome = await recover(overflowWindow(error) ?? (this.lastContextMax > 0 ? this.lastContextMax : undefined), recovery.signal, () => {
        if (this.current === turn && !recovery.signal.aborted) this.refreshActivityTimeout();
      });
    } catch (err) {
      log.error({ err, session: this.deps.key }, "OpenCode: the forced compaction failed");
    } finally {
      turn.recovery = undefined;
    }
    // Closed or timed out meanwhile: that settled the turn.
    if (this.current !== turn || !this.alive) return true;
    if (turn.stopRequested) {
      await this.finish(turn, { kind: "interrupted", detail: "interrupted: stopped during the forced compaction" });
      return true;
    }
    this.refreshActivityTimeout();
    const changed = !!outcome && (outcome.pruned !== null || outcome.summarized.length > 0 || outcome.archived.length > 0);
    if (!changed) return false;
    this.executing = true;
    const admitted = this.sendPrompt(turn, overflowNote(outcome!, !isTaskSessionKey(this.deps.key)));
    try {
      await admitted;
    } catch (err) {
      if (this.current !== turn) return true;
      log.warn({ err, session: this.deps.key }, "OpenCode did not take the prompt after a forced compaction; the turn fails and the session closes");
      this.promptOut = undefined;
      this.interrupt(new SdkResultError(EXECUTION_ERROR_RESPONSE, "error_during_execution", ["the OpenCode host did not take the prompt after a forced compaction", err instanceof Error ? err.message : String(err)], turn.steps));
      return true;
    }
    if (this.current === turn && turn.stopRequested) void this.fireInterrupt();
    return true;
  }

  /**
   * One prompt call of `turn`: its inbox id is kept as the turn's own
   * (`trackOwnPrompt`), and the call is `promptOut` until it settles. The
   * call's own promise, for the caller to read its answer or failure.
   */
  private sendPrompt(turn: Turn, text: string, files: PromptFile[] = []): Promise<unknown> {
    const admitted = Promise.resolve().then(() => this.deps.host.sessions.prompt({ sessionID: this.deps.sessionID, text, ...(files.length > 0 ? { files } : {}) }));
    trackOwnPrompt(turn, admitted);
    const out: Promise<void> = admitted.then(() => {}, () => {}).then(() => { if (this.promptOut === out) this.promptOut = undefined; });
    this.promptOut = out;
    return admitted;
  }

  /**
   * The host says it did not take the turn's prompt. It may have started it all the same, with the event still on its
   * way: so the message is not one to send again (handed over, an error result), and the session goes (closing
   * interrupts), so no later turn of it can read that execution's events. The host's words are an entry of their
   * own, after Tomo's: whatever they say, the result is not one the manager reads as a resume that found nothing.
   */
  private promptNotTaken(err: unknown): void {
    log.warn({ err, session: this.deps.key }, "OpenCode did not take the prompt; the turn fails and the session closes");
    this.promptOut = undefined;
    this.interrupt(new SdkResultError(EXECUTION_ERROR_RESPONSE, "error_during_execution", ["the OpenCode host did not take the prompt", err instanceof Error ? err.message : String(err)], 0));
  }

  /**
   * An execution is now known to be the turn's own. If the owner's Stop came first (whatever it hit then: another
   * execution, none yet, or this one while it was still being told), this one is interrupted too.
   */
  private ownExecutionRunning(turn: Turn): void {
    if (turn.stopRequested) void this.fireInterrupt();
  }

  /** An inbox item the host took: known foreign when no turn is in flight, or when it is not a user prompt. */
  private noteEnqueued(data: Record<string, unknown> | undefined, turn: Turn | null): void {
    const id = data?.inboxID;
    if (typeof id !== "string") return;
    const type = (data?.item as { type?: unknown } | undefined)?.type;
    if (!turn || (typeof type === "string" && type !== "user")) {
      // Bounded: what the host has long delivered is not asked about again.
      if (this.foreignItems.size >= FOREIGN_ITEMS_KEPT) this.foreignItems.delete(this.foreignItems.values().next().value!);
      this.foreignItems.add(id);
    }
  }

  /** Whether the inbox item an execution delivers first is one of `turn`'s prompts (A TURN TAKES ONLY ITS OWN EXECUTION). */
  private async isOwnItem(turn: Turn, id: unknown): Promise<boolean> {
    if (typeof id !== "string") return true;
    if (turn.ownInboxIds.has(id)) return true;
    if (this.foreignItems.has(id)) return false;
    if (turn.admitting.size > 0) {
      // A prompt of the turn whose id is not back yet may be this one. Bounded.
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled([...turn.admitting]),
        // Never near the inactivity timeout: this wait holds up the session's events.
        new Promise<void>((resolve) => { timer = setTimeout(resolve, Math.min(OWN_ID_WAIT_MS, Math.max(1, Math.floor(this.timeoutMs / 4)))); timer.unref?.(); }),
      ]);
      clearTimeout(timer);
      if (turn.ownInboxIds.has(id)) return true;
      // Still not back: it cannot be told; the turn's, as before.
      if (turn.admitting.size > 0) return true;
    }
    return turn.ownIdUnknown;
  }

  /** An event while no turn of Tomo's is in flight. Never delivered. */
  private dropUnowned(event: RawEvent): void {
    if (event.type === "session.execution.started") {
      log.error({ session: this.deps.key, sessionID: this.deps.sessionID }, "OpenCode started an execution Tomo did not ask for; interrupting it (its tools are barred)");
      this.executing = true;
      // A turn that claims the session before it ends does not take its end (A TURN TAKES ONLY ITS OWN EXECUTION).
      // Only where the host reports its inbox: without it, the turn's own item could not be seen to make it the turn's.
      if (this.inboxSeen) this.foreignExecution = true;
      this.fireInterrupt();
      return;
    }
    if (isExecutionEnd(event.type) || event.type === "session.text.ended" || event.type.startsWith("session.tool.")) {
      log.warn({ session: this.deps.key, type: event.type }, "OpenCode: dropped an event of an execution Tomo did not ask for");
    }
  }

  private noteShellCall(turn: Turn, data: Record<string, unknown>): void {
    const command = (data.input as { command?: unknown } | undefined)?.command;
    if (typeof data.id === "string" && turn.toolNames.get(data.id) === "shell" && typeof command === "string") turn.shellCalls.set(data.id, { command, startedAt: Date.now() });
  }

  private reportToolResult(turn: Turn, data: Record<string, unknown>, isError: boolean): void {
    const name = typeof data.id === "string" ? turn.toolNames.get(data.id) : undefined;
    if (!this.deps.onToolResult || !name) return;
    const shell = name === "shell";
    const call = turn.shellCalls.get(data.id as string);
    turn.shellCalls.delete(data.id as string);
    try {
      this.deps.onToolResult(shell ? SHELL_TOOL_AS : name, isError ? errorDetail(data.error) : data.content, isError, shell ? turn.options.replyContext : undefined, ...(call ? [call] : []));
    } catch (err) {
      log.warn({ err, session: this.deps.key }, "onToolResult threw");
    }
  }

  /** A call of the running step was written in full, is running or has an outcome: counted now if the step stands, else when it does. */
  private callSeen(turn: Turn, id: unknown): void {
    if (typeof id === "string" && !turn.countedCalls.has(id)) turn.pendingCalls.add(id);
    if (turn.stood) countCalls(turn);
  }

  /** The running step is known not to stand: its text is dropped, its calls go uncounted, and its stream counts as never ended. */
  private forgetStep(turn: Turn): void {
    this.dropHeld(turn);
    turn.pendingCalls.clear();
    turn.streamed = false;
    turn.stood = false;
  }

  private dropHeld(turn: Turn): void {
    if (turn.held.length > 0) log.warn({ session: this.deps.key, blocks: turn.held.length }, "OpenCode: a model call failed after it had said something; that text is dropped");
    turn.held = [];
  }

  /**
   * Hand `blocks` on for a turn that is being given up on, in order and one
   * at a time, then reject it. All of it within `LATE_DELIVERY_MS`: a send
   * still out then is reported as given up on, the blocks behind it are not
   * sent, and the turn rejects. Nothing is sent once it has.
   */
  private async sayThenReject(turn: Turn, blocks: ResponseBlock[], err: Error): Promise<void> {
    const onBlock = turn.options.onBlock;
    let expired = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<void>((resolve) => {
      timer = setTimeout(() => { expired = true; resolve(); }, LATE_DELIVERY_MS);
      timer.unref?.();
    });
    const abandon = (): void => {
      try {
        turn.options.onBlockAbandoned?.();
      } catch (inner) {
        log.warn({ err: inner, session: this.deps.key }, "onBlockAbandoned threw");
      }
    };
    try {
      for (const block of blocks) {
        if (expired || !onBlock) break;
        let prepared: ReturnType<PrepareBlock>;
        try {
          prepared = this.deps.prepareBlock(block);
        } catch (failure) {
          log.error({ err: failure, session: this.deps.key }, "OpenCode: a reply block could not be prepared; it is not sent");
          continue;
        }
        if (!prepared) continue;
        const { text, outgoing } = prepared;
        let failed = false;
        const sent = Promise.resolve().then(() => onBlock(text, outgoing)).catch((failure: unknown) => {
          failed = true;
          log.error({ err: failure, session: this.deps.key }, "Per-block delivery failed for a turn that was given up on");
        });
        await Promise.race([sent, bound]);
        if (expired) log.error({ session: this.deps.key }, "A block of a turn that was given up on was not delivered in time; it and what follows are given up on");
        if (expired || failed) abandon();
      }
    } finally {
      clearTimeout(timer);
      turn.reject(err);
    }
  }

  /** The held blocks of the running step, in order: its model call stands. */
  private async shipHeld(turn: Turn): Promise<void> {
    const blocks = turn.held;
    turn.held = [];
    for (const block of blocks) {
      if (this.current !== turn || !this.alive) return;
      await this.ship(turn, block);
    }
  }

  /** One block of the reply: kept for the turn's response, and handed to the turn's sink when it ships anything. */
  private async ship(turn: Turn, block: ResponseBlock): Promise<void> {
    turn.parts.push(block);
    let prepared: ReturnType<PrepareBlock>;
    try {
      prepared = this.deps.prepareBlock(block);
    } catch (err) {
      log.error({ err, session: this.deps.key }, "OpenCode: a reply block could not be prepared; it is not sent");
      return;
    }
    const onBlock = turn.options.onBlock;
    if (!prepared || !onBlock) return;

    const outstanding: OutstandingDelivery = { turn, abandoned: false };
    this.outstanding = outstanding;
    this.deliverySuspensions += 1;
    this.clearActivityTimeout();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const { text, outgoing } = prepared;
    try {
      await Promise.race([
        Promise.resolve().then(() => onBlock(text, outgoing)),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Block delivery timed out after ${formatTimeout(DELIVERY_TIMEOUT_MS)}`)), DELIVERY_TIMEOUT_MS);
        }),
        // close() gave up on this delivery itself; the event loop is not held for a send nobody waits for.
        new Promise<void>((resolve) => { this.deliveryClosed = resolve; }),
      ]);
    } catch (err) {
      log.error({ err, session: this.deps.key }, "Per-block delivery failed");
      this.abandon(outstanding);
    } finally {
      clearTimeout(timer);
      this.deliveryClosed = undefined;
      if (this.outstanding === outstanding) this.outstanding = null;
      this.deliverySuspensions -= 1;
      // Back on the clock with a full window: the model was not the one being slow.
      this.refreshActivityTimeout();
    }
  }

  /** Report the block as given up on, exactly once. */
  private abandon(outstanding: OutstandingDelivery): void {
    if (outstanding.abandoned) return;
    outstanding.abandoned = true;
    try {
      outstanding.turn.options.onBlockAbandoned?.();
    } catch (err) {
      log.warn({ err, session: this.deps.key }, "onBlockAbandoned threw");
    }
  }

  /** The execution ended: usage, the context reading, then the turn's promise. */
  private async finish(turn: Turn, end: { kind: "succeeded" } | { kind: "failed" | "interrupted"; detail: string }): Promise<void> {
    // The end can be read before `sessions.prompt` returned.
    this.handOff(turn);
    const stopped = end.kind === "interrupted" && turn.stopRequested;
    const failure = end.kind === "succeeded" || stopped
      ? null
      : new SdkResultError(EXECUTION_ERROR_RESPONSE, "error_during_execution", [end.detail], turn.steps);
    // What a step said before the owner's Stop cut it short is in OpenCode's conversation, so the owner gets it. What a
    // step of a failed execution said and never saw stand is not handed on.
    if (failure) turn.held = [];
    else {
      // Stopped by the owner after the step's stream had ended: its calls were started, and the Stop is what failed them.
      if (end.kind === "succeeded" || turn.streamed) countCalls(turn);
      await this.shipHeld(turn);
    }
    // Closed meanwhile: close() settled the turn.
    if (this.current !== turn) return;
    this.recordUsage(turn, failure ? failure.subtype : undefined);
    // From here the turn ends as its execution did, whatever happens while the context is read (a close, a timeout).
    let settled = false;
    turn.settle = (result) => {
      if (settled) return;
      settled = true;
      this.lastResult = result;
      this.compactedSinceLastResult = false;
      this.endTurn(turn);
      if (failure) {
        log.warn({ session: this.deps.key, detail: failure.errors }, "OpenCode: the turn's execution did not succeed");
        turn.reject(failure);
        return;
      }
      if (stopped) {
        if (turn.options.replyContext) turn.options.replyContext.stopped = true;
        log.info({ session: this.deps.key }, "Running turn stopped at the owner's request");
      }
      const text = renderResponseBlocks(turn.parts, this.deps.showThinking).text;
      if (!text && !stopped) log.warn({ session: this.deps.key, steps: turn.steps }, "Turn ended with no reply text; resolving as an empty reply");
      turn.resolve(text || (stopped ? "NO_REPLY" : EMPTY_REPLY));
    };
    turn.settle(await this.readResult(turn));
  }

  /** The turn's own tokens and cost, with the context figure the steps give: what the result is when the host gives no reading. */
  private estimate(turn: Turn): QueryResult {
    return {
      costUsd: turn.costUsd,
      inputTokens: turn.tokens.input,
      outputTokens: turn.tokens.output,
      cacheReadTokens: turn.tokens.cacheRead,
      cacheCreationTokens: turn.tokens.cacheCreated,
      contextUsed: turn.lastStepPrompt,
      contextMax: this.lastContextMax,
      contextEstimated: true,
    };
  }

  /** The turn's result: its own tokens and cost, and the host's reading of the context (an estimate when the host gives none). */
  private async readResult(turn: Turn): Promise<QueryResult> {
    const result = this.estimate(turn);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const usage = await Promise.race([
        this.deps.host.experimental.session.contextUsage({ sessionID: this.deps.sessionID }),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("the context reading timed out")), CONTEXT_READ_MS); }),
      ]);
      const { measured, limit } = usage?.window ?? {};
      if (typeof measured !== "number" || typeof limit !== "number" || !(limit > 0)) throw new Error("the context reading has no window");
      this.lastContextMax = limit;
      result.contextMax = limit;
      // 0 is what a provider that reports no usage leaves: not known, not empty.
      if (!(measured > 0)) throw new Error("the provider reported no usage");
      result.contextUsed = measured;
      result.contextMax = limit;
      delete result.contextEstimated;
    } catch (err) {
      log.warn({ err, session: this.deps.key }, "OpenCode gave no context reading; the turn's figure is an estimate");
    } finally {
      clearTimeout(timer);
    }
    return result;
  }

  /** One ledger row for the execution. Bookkeeping: whatever goes wrong here, the turn goes on. */
  private recordUsage(turn: Turn, subtype: string | undefined): void {
    const record = this.deps.recordUsage;
    if (!record || turn.recorded) return;
    turn.recorded = true;
    const ctx = turn.options.replyContext;
    const usage = ctx?.usage ?? { source: "background" as const };
    const ts = Date.now();
    const tokens = { ...turn.tokens };
    const row: UsageLedgerRow = {
      v: USAGE_LEDGER_VERSION,
      ts,
      sessionKey: this.deps.key,
      sdkSessionId: this.deps.sessionID,
      runtime: "opencode",
      source: usage.source,
      ...(usage.jobId ? { jobId: usage.jobId } : {}),
      ...(usage.jobName ? { jobName: usage.jobName } : {}),
      ...(usage.taskId ? { taskId: usage.taskId } : {}),
      ...(ctx?.requestId ? { requestId: ctx.requestId } : {}),
      ...(usage.trigger ? { trigger: usage.trigger } : {}),
      ...(subtype ? { subtype } : {}),
      costUsd: turn.costUsd,
      tokens,
      durationMs: ts - turn.startedAt,
      numTurns: turn.steps,
      tools: turn.tools,
      models: { [turn.model ?? this.deps.model]: { ...tokens, webSearch: 0, costUsd: turn.costUsd } },
    };
    try {
      record(() => row, () => {});
    } catch (err) {
      log.warn({ err, session: this.deps.key }, "Usage ledger row failed; turn unaffected");
    }
  }

  // ---- stopping ----

  /** The owner's Stop: the execution is interrupted (a running command is killed), the turn resolves with what was said, the session stays. */
  async stop(): Promise<boolean> {
    if (!this.alive) return false;
    const turn = this.current;
    if (!turn) {
      // Sent, and not yet in possession of the session: stopped before it starts.
      const next = this.waiting[0];
      if (!next) return false;
      next.stopRequested = true;
      return true;
    }
    if (turn.settle) return false;
    if (turn.recovery) {
      // A forced compaction, with no execution to interrupt: it is aborted, and the turn ends as stopped (recoverFromOverflow).
      turn.stopRequested = true;
      turn.recovery.abort();
      return true;
    }
    if (!turn.promptSent) {
      // Still waiting to be sent: it is not sent. Nothing ran, and nothing was said.
      turn.stopRequested = true;
      if (turn.options.replyContext) turn.options.replyContext.stopped = true;
      log.info({ session: this.deps.key }, "Turn stopped at the owner's request before its prompt was sent");
      this.endTurn(turn);
      turn.resolve("NO_REPLY");
      return true;
    }
    // Set before the call: an execution known as the turn's own from here on is interrupted too (ownExecutionRunning).
    turn.stopRequested = true;
    try {
      await this.deps.host.sessions.interrupt({ sessionID: this.deps.sessionID });
    } catch (err) {
      turn.stopRequested = false;
      log.warn({ err, session: this.deps.key }, "Could not stop the running turn");
      return false;
    }
    return true;
  }

  interrupt(err: Error): void {
    // Fail first, then close: close() rejects with the generic "Session is closed".
    this.failTurn(err);
    this.close();
  }

  /** As `interrupt`, for Tomo's own giving up (the timeout, lost events): what the running step said is handed on first. */
  private giveUp(err: Error): void {
    this.failTurn(err, true);
    this.close();
  }

  /**
   * A `shell` command was left running in the background (the plugin's
   * tripwire; it should never fire). The command is cancelled, the turn fails
   * and the session closes: cancelling makes OpenCode start an execution to
   * report it, and a closed session has no binding, so that one gets no
   * prompt and no tool. Never throws: the plugin calls it from a hook.
   */
  backgroundShell(shellID: string): void {
    try {
      log.error({ session: this.deps.key, shellID }, "OpenCode left a shell command in the background; cancelling it, failing the turn and closing the session");
      void Promise.resolve().then(() => this.deps.host.experimental.job.cancel({ id: shellID }))
        .catch((err) => log.error({ err, session: this.deps.key, shellID }, "Could not cancel the background shell command"));
      this.interrupt(new SdkResultError(
        "A command was left running in the background, which this session does not allow. I stopped it and ended the turn.",
        "error_during_execution", [`background shell ${shellID}`], this.current?.steps,
      ));
    } catch (err) {
      log.error({ err, session: this.deps.key }, "OpenCode: handling a background shell command failed");
    }
  }

  close(): void {
    if (!this.alive) return;
    this.alive = false;
    const turnInFlight = this.current !== null;
    if (this.outstanding) this.abandon(this.outstanding);
    this.deliveryClosed?.();
    // Before the interrupt: whatever the execution still tries gets no tool, no prompt and no shell.
    try {
      this.deps.unbind();
    } catch (err) {
      log.warn({ err, session: this.deps.key }, "Could not unbind the OpenCode session");
    }
    this.clearActivityTimeout();
    this.failTurn(new Error(SESSION_CLOSED), true);
    for (const wake of this.turnStartWaiters.splice(0)) wake();
    for (const wake of this.idleWaiters.splice(0)) wake();
    this.closedSettled = this.settleClose(turnInFlight || this.executing);
    try {
      this.deps.onClosed?.(this);
    } catch (err) {
      log.warn({ err, session: this.deps.key }, "onClosed threw");
    }
  }

  /** Interrupt what may still run, wait (bounded) to see it end, then stop listening. */
  private async settleClose(mayRun: boolean): Promise<void> {
    if (mayRun) {
      const ended = new Promise<void>((resolve) => { this.signalExecutionEnded = resolve; });
      const interrupted = this.fireInterrupt();
      // A prompt call still out may be admitted after that interrupt: wait for its answer, and interrupt what it started.
      if (this.promptOut) {
        let settled = false;
        let wait: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([this.promptOut.then(() => { settled = true; }), new Promise<void>((resolve) => { wait = setTimeout(resolve, CLOSE_SETTLE_MS); wait.unref?.(); })]);
        clearTimeout(wait);
        if (settled) await this.fireInterrupt();
        else {
          log.warn({ session: this.deps.key, sessionID: this.deps.sessionID }, "OpenCode: the prompt call of a closed session did not return");
          // Whenever it does return: what it started has no binding, and is interrupted. Until then the conversation is not to be opened again (`lingering`).
          this.promptLingers = true;
          this.promptReturned = this.promptOut.then(() => this.fireInterrupt()).then(() => { this.promptLingers = false; });
        }
      }
      if (this.executing) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([ended, new Promise<void>((resolve) => { timer = setTimeout(resolve, CLOSE_SETTLE_MS); timer.unref?.(); })]);
        clearTimeout(timer);
        if (this.executing) log.warn({ session: this.deps.key, sessionID: this.deps.sessionID }, "OpenCode: the execution of a closed session was not seen to end");
      }
      await interrupted;
    }
    this.deps.events.close();
    await this.eventLoopDone;
  }

  private fireInterrupt(): Promise<void> {
    return Promise.resolve().then(() => this.deps.host.sessions.interrupt({ sessionID: this.deps.sessionID })).then(
      () => {},
      (err) => { log.warn({ err, session: this.deps.key }, "Could not interrupt the OpenCode execution"); },
    );
  }

  /** Closed, with its prompt call still out: the conversation must not be opened again yet, the call may still start an execution. */
  lingering(): boolean {
    return this.promptLingers;
  }

  /** Resolves once the session lingers no more. Call it after `whenClosed()` settled. */
  whenPromptReturned(): Promise<void> {
    return this.promptReturned;
  }

  whenClosed(): Promise<void> {
    return this.closedSettled ?? Promise.resolve();
  }

  whenEventLoopDone(): Promise<void> {
    return this.eventLoopDone;
  }

  // ---- bookkeeping ----

  isAlive(): boolean {
    return this.alive;
  }

  isBusy(): boolean {
    return this.current !== null;
  }

  /** A turn of Tomo's is in flight: the only time the session's tools may run (runtime.ts). */
  turnInFlight(): boolean {
    return this.alive && this.current !== null;
  }

  isInteractiveTurn(): boolean {
    return this.current?.options.replyContext?.interactive === true && !this.current.options.silentDelivery;
  }

  getSessionId(): string {
    return this.deps.sessionID;
  }

  /** Reasoning is a separate event family here and is dropped by choice, never a reply that went missing. */
  takeUndeliveredReply(): boolean {
    return false;
  }

  async waitForIdle(): Promise<void> {
    while (this.alive && this.isBusy()) {
      await new Promise<void>((resolve) => this.idleWaiters.push(resolve));
    }
  }

  async waitForTurnStart(timeoutMs: number): Promise<boolean> {
    if (!this.alive || this.isBusy()) return true;
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.turnStartWaiters = this.turnStartWaiters.filter((waiter) => waiter !== done);
        resolve(false);
      }, timeoutMs);
      const done = (): void => {
        clearTimeout(timer);
        resolve(true);
      };
      this.turnStartWaiters.push(done);
    });
  }

  noteActivity(): void {
    this.lastActivity = Date.now();
  }

  lastActivityAt(): number {
    return this.lastActivity;
  }

  steeredRequestCount(): number {
    return 0;
  }

  private clearActivityTimeout(): void {
    if (!this.activityTimer) return;
    clearTimeout(this.activityTimer);
    this.activityTimer = null;
  }

  /** The inactivity clock: any event of the turn restarts it, a block being delivered suspends it. */
  private refreshActivityTimeout(): void {
    if (this.deliverySuspensions > 0) return;
    this.clearActivityTimeout();
    if (!this.alive || !this.current) return;
    this.activityTimer = setTimeout(() => {
      this.activityTimer = null;
      if (!this.alive || !this.current) return;
      log.warn({ session: this.deps.key, sessionID: this.deps.sessionID }, "OpenCode: the turn timed out; failing it and interrupting the execution");
      // The specific error first; closing interrupts the execution, which kills a command that hangs.
      this.giveUp(new Error(queryTimeoutError(this.timeoutMs)));
    }, this.timeoutMs);
  }
}

/** How long the item an execution delivers first waits for the id of a prompt of the turn that is not back yet. */
const OWN_ID_WAIT_MS = 5_000;
/** Foreign inbox items remembered. */
const FOREIGN_ITEMS_KEPT = 64;
/** Events of an execution's work: seen before any `inbox.delivered`, the execution is the turn's, as before. */
const EXECUTION_CONTENT = /^session\.(?:step|text|reasoning|tool|compaction|retry)\.|^session\.execution\.(?:succeeded|failed|interrupted)$/;

/** Keep the id a prompt of `turn` is enqueued under, once the host returns it. */
function trackOwnPrompt(turn: Turn, admitted: Promise<unknown>): void {
  // What is waited on is this, not the call: once it settles, the id (or the failure) is recorded and it is out of `admitting`.
  const tracked: Promise<void> = admitted.then((stored) => {
    const id = (stored as { id?: unknown } | null)?.id;
    if (typeof id === "string") turn.ownInboxIds.add(id);
    else turn.ownIdUnknown = true;
  }, (err: unknown) => { turn.promptFailed = err ?? new Error("the prompt call failed"); }).finally(() => { turn.admitting.delete(tracked); });
  turn.admitting.add(tracked);
}

function isExecutionEnd(type: string): boolean {
  return type === "session.execution.succeeded" || type === "session.execution.failed" || type === "session.execution.interrupted";
}

/** The running step's calls are tool calls of the turn: each is counted once. */
function countCalls(turn: Pick<Turn, "tools" | "pendingCalls" | "countedCalls">): void {
  for (const id of turn.pendingCalls) {
    turn.countedCalls.add(id);
    turn.tools += 1;
  }
  turn.pendingCalls.clear();
}

/** A step's tokens and cost into the turn's totals. `output` and `reasoning` are separate counts in OpenCode; both are output. */
function addStep(turn: Turn, data: Record<string, unknown>): void {
  const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);
  const tokens = (data.tokens ?? {}) as { input?: unknown; output?: unknown; reasoning?: unknown; cache?: { read?: unknown; write?: unknown } };
  const input = count(tokens.input);
  const cacheRead = count(tokens.cache?.read);
  const cacheCreated = count(tokens.cache?.write);
  turn.steps += 1;
  turn.tokens.input += input;
  turn.tokens.output += count(tokens.output) + count(tokens.reasoning);
  turn.tokens.cacheRead += cacheRead;
  turn.tokens.cacheCreated += cacheCreated;
  turn.costUsd += count(data.cost);
  // A step that failed before the model answered reports no tokens: the last real figure stands.
  if (input + cacheRead + cacheCreated > 0) turn.lastStepPrompt = input + cacheRead + cacheCreated;
}

/**
 * A request the provider refused for its size. OpenCode reports it as a
 * `provider.invalid-request` with no kind of its own, so the provider's words
 * decide, in the message or the response body: the patterns of
 * `@opencode/ai`'s own overflow check.
 */
export function isOverflowError(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const { message, response } = error as { message?: unknown; response?: { body?: unknown } };
  const body = response?.body;
  const text = `${typeof message === "string" ? message : ""}\n${typeof body === "string" ? body : body === undefined ? "" : JSON.stringify(body)}`;
  return /context_length_exceeded|maximum context length|prompt is too long|exceeds? the context window|input is too long for (?:the )?requested model|context window exceeded/i.test(text);
}

/** The window an overflow error names ("maximum context length is N tokens"), if it names one. */
function overflowWindow(error: unknown): number | undefined {
  const message = (error as { message?: unknown } | null)?.message;
  const match = typeof message === "string" ? /maximum context length is (\d+) tokens/i.exec(message) : null;
  const window = match ? Number(match[1]) : NaN;
  return Number.isFinite(window) && window > 0 ? window : undefined;
}

/** What the model is told in place of the message it could not be sent. `lcmTools`: the session has `lcm_rollup` / `lcm_prune` (an owner's task does not). */
function overflowNote(outcome: ForceCompactOutcome, lcmTools: boolean): string {
  const done: string[] = [];
  if (outcome.pruned) done.push(`pruned ${outcome.pruned.results} bulky tool results`);
  for (const step of outcome.summarized) done.push(`summarized ${step.from} → ${step.to} (${step.events} messages) into ${step.blockTag ? `the "${step.blockTag}" block` : "an untagged summary block"}, written by a separate summary call`);
  for (const step of outcome.archived) done.push(`archived ${step.from} → ${step.to} (${step.events} messages) without a summary`);
  const size = outcome.window ? `about ${Math.round((outcome.afterTokens / outcome.window) * 100)}% of the window` : `about ${outcome.afterTokens} tokens`;
  return formatTomoEvent("force-compacted", [
    "The provider refused the last request as too long, so the harness compacted this conversation; you did not do this yourself.",
    `What was done: ${done.join("; ")}. Context is now ${size}.`,
    "The message before this note is still unanswered: carry on with it now, as you would have.",
    ...(outcome.reachedSafe ? [] : [lcmTools ? "Context is still high: keep this turn short, and roll up or prune when you can." : "Context is still high: keep this turn short."]),
  ].join("\n"));
}

function errorDetail(error: unknown): string {
  if (error !== null && typeof error === "object") {
    const { type, message } = error as { type?: unknown; message?: unknown };
    if (typeof message === "string") return typeof type === "string" && type !== "unknown" ? `${type}: ${message}` : message;
  }
  return typeof error === "string" ? error : "unknown error";
}

/** Images and documents as prompt files: the bytes Tomo holds, inline. Never a path or a URL for the host to read. */
function promptFiles(options: Pick<RuntimeSendOptions, "images" | "documents">): PromptFile[] {
  return [
    ...(options.images ?? []).map((image): PromptFile => ({ uri: `data:${image.mediaType};base64,${image.data}`, source: { type: "inline" } })),
    ...(options.documents ?? []).map((doc): PromptFile => ({ uri: `data:${doc.mediaType};base64,${doc.data}`, source: { type: "inline" }, ...(doc.filename ? { name: doc.filename } : {}) })),
  ];
}
