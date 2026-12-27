import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { vi } from "vitest";

/**
 * A scripted stand-in for the Agent SDK's `query()`, for running the REAL
 * `LiveSession` and `LiveSessionManager` (tests/helpers/turn-harness.ts) with
 * every turn declared by the test and every boundary a named gate.
 *
 * Loaded from a `vi.mock` factory with a dynamic import, so it imports nothing
 * a test file mocks (the SDK, config, the logger):
 *
 *   vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/scripted-sdk.js")).scriptedSdkModuleMock());
 *
 * Deterministic by construction: no timers, no randomness (ids are counters;
 * a new conversation's id is the manager's), and the only I/O is the
 * transcript line each turn appends under `sessionsDir`. Everything moves on
 * promises the test resolves.
 *
 * What the fake does, as the CLI does:
 * - pulls input from the prompt generator eagerly (the pull is the hand-off:
 *   `onPromptHandedOff` fires), unless the `sdk.pull` gate is held;
 * - a message pulled while no turn runs starts one, on the next queued script;
 *   one pulled while a turn runs waits in the CLI's queue, is echoed into the
 *   turn by an `{ echo: true }` step (a tool boundary), and otherwise starts
 *   the next turn after the result, all queued messages in one batch, each
 *   echoed first;
 * - stamps each result with the uuids of the messages its turn took, and only
 *   the first assistant frame after the turn took a message (observed: a later
 *   frame of the same turn is unstamped), but not the one after a fold into a
 *   turn a message of ours started (observed once: unstamped);
 * - opens every turn with a `system/init` frame carrying its session id (the
 *   resumed id, `options.resume`, else the planned one, `options.sessionId`,
 *   else a new id per CLI process) and the uuids of the messages that started
 *   it (`user_message_uuids`; none for a turn the CLI started itself, `cliTurn`),
 *   after creating the transcript (`<sessionsDir>/<id>.jsonl`) with a
 *   bookkeeping line (`api-request-route`). With `CLAUDE_CODE_EAGER_FLUSH` in
 *   its env, as Tomo sets it (sdk-options.ts), the turn's message is written
 *   there before init; without it, at the turn's next model frame, as the
 *   real CLI writes it on a flush timer after the request: a CLI killed before
 *   that leaves a file with no conversation in it (both observed on the CLI
 *   of SDK 0.3.358, tests/cli-fake-parity.test.ts);
 * - refuses to resume a conversation whose file is missing or holds only
 *   the CLI's bookkeeping (`api-request-route` and its like; an `attachment`
 *   alone is resumed): its first message gets no init and no
 *   lifecycle frame, only an unstamped `error_during_execution` result with
 *   zero turns, "No conversation found with session ID: <id>" and
 *   `startup_failure_reason: "resume_target_not_found"`, under a new session
 *   id; then the child exits with code 1 and the stream fails "Claude Code
 *   returned an error result" (observed, tests/cli-probe-session.test.ts). A
 *   file it cannot read is refused too (not observed);
 * - sends `command_lifecycle` for each message: `queued` at the pull,
 *   `started` before the init of the turn it starts or after the echo that
 *   folds it into a running one, `completed` after a successful result (one
 *   folded in: just before it), `cancelled` after an interrupted turn's
 *   result or for a dropped message;
 * - writes a message folded in by an `{ echo: true }` step to the transcript
 *   as a `queued_command` attachment (`source_uuid`: its uuid) only at the
 *   turn's next model frame (text, thinking, a tool call, an API error, the
 *   result): a CLI killed between the echo and that frame leaves no line for
 *   it (both observed on the CLI of SDK 0.3.357, R3); a batch that starts a
 *   turn is written one user line per message (not observed);
 * - echoes queued messages only when the session asked for replays
 *   (`extraArgs["replay-user-messages"]`, set with `steering` on);
 * - `interrupt()` ends the running turn with a "[Request interrupted by user]"
 *   user frame and a stamped `error_during_execution` result (the SDK stamps
 *   every turn that ran) and answers with the queued messages, which survive it
 *   (`still_queued`; a turn the CLI started itself is ended the same way,
 *   observed, F9); a second interrupt the turn's script has not yet moved past
 *   ends nothing more (one result per turn, observed with two and three
 *   interrupts in one turn on the CLI of SDK 0.3.358, F16), and one answered
 *   once the next turn started ends that one; before the CLI's first turn
 *   it is latched instead: that turn starts already aborted, its message
 *   echoed, no output, the same result (latched also with no message pulled
 *   yet, which a real CLI does not do, observed: Tomo sends no interrupt
 *   before a hand-off, and the fake records a pulled message a few
 *   microtasks after the session counts it handed off);
 * - `cancelAsyncMessage(uuid)` takes a queued message out (true; it never
 *   runs, no result), and is false for one a turn took; before the CLI's first
 *   turn it is false and drops the message when its turn would start, with no
 *   turn and no result. These two observed on the CLI of SDK 0.3.357
 *   (docs/turn-dispatch-invariants.md, F8, F9), as is the `command_lifecycle`
 *   `cancelled` frame each drop sends; with `cancelDropsSilently`
 *   a queued message is dropped but the answer is false (observed for a
 *   message the CLI had just dequeued, there with an interrupt between the
 *   answer and the frame; sdk.d.ts says the same of a cancel-pending mark);
 *   `close()` ends the stream (or,
 *   with `closeSignal`, rejects it as a child killed by that signal) and, once
 *   `sdk.childExit` passes, the child process;
 * - a control request (an interrupt, a cancel) still unanswered when the
 *   query ends is rejected, as `Query.cleanup` in the bundled sdk.mjs does
 *   (read, not observed): as the stream's error is read, or at the crash
 *   itself with `cleanupAtCrash`, or once `sdk.cleanup` passes when armed;
 *   one sent once the child exited, before Tomo read its stream's error, is
 *   rejected at once, as the transport's write throws (`process_not_ready`);
 *   a child's death carries the `errorClass` the SDK gives it;
 *   `sdk.read`, armed, holds frames already sent until Tomo may read them.
 *
 * Where it is not the CLI (docs/turn-dispatch-invariants.md, "The harness"):
 * the pull is taken as the hand-off, though the SDK's sendStream may pull a
 * message it never writes; a script plays in one burst of microtasks unless a
 * gate holds it; there are no background tasks, only what a script says (a
 * turn the CLI starts itself is `cliTurn`, with none of the `task_*` frames
 * that precede it). Invented, not observed: a turn started by several queued
 * messages names them all on its init; `cancelled` after an interrupted
 * turn's result for a message folded into it.
 */

type ApiErrorKind =
  | "authentication_failed" | "rate_limit" | "overloaded" | "invalid_request"
  | "server_error" | "max_output_tokens" | "billing_error" | "unknown";

export interface ResultStep {
  result: "success" | "error_during_execution" | "error_max_turns" | "error_max_budget_usd";
  isError?: boolean;
  errors?: string[];
  numTurns?: number;
  /** The result's own text (`result`), shipped by LiveSession only when no frame carried text. */
  text?: string;
  /** Stamp other uuids than the turn's own ("none": unstamped, as an older CLI or a CLI-started turn). */
  uuids?: "none" | string[];
  /**
   * A zeroed result, as the SDK reports a session-scoped failure with no
   * triggering send (a crashed worker): no uuids, no turns, no usage.
   */
  zeroed?: true;
  origin?: { kind: string; runId?: string };
}

/** One step of a turn's script. */
export type ScriptStep =
  | { text: string; aborted?: boolean; uuid?: string; supersedes?: string[] }
  | { thinking: string }
  | { tool: string; id?: string; input?: Record<string, unknown> }
  /**
   * A tool's result frame, for `id` (default: the turn's latest call still
   * unanswered). `unrecorded`: with `recordsTools`, the CLI died before
   * writing it down, though the frame went out (observed on the CLI of SDK
   * 0.3.358: the line is written a few ms after the frame).
   */
  | { toolResult: string | Array<Record<string, unknown>>; id?: string; isError?: boolean; unrecorded?: true }
  | { apiError: ApiErrorKind; text?: string }
  /**
   * A tool boundary: every message waiting in the CLI's queue is taken into
   * this turn and echoed. `silent`: taken with no echo (a lost replay frame);
   * `text`: echoed with other text than was sent; `origin`: the echo carries
   * one (the CLI folding a queued message into a task-notification turn);
   * `of`: only the queued messages with these texts are taken (the rest wait).
   */
  | { echo: true; silent?: true; text?: string; origin?: { kind: string; runId?: string }; of?: string[] }
  /** Wait here until the test releases the gate (armed when the script is queued). */
  | { gate: string }
  | ResultStep
  /** The event stream rejects with this message (an SDK or transport error). */
  | { throws: string }
  /** The event stream ends with no result. */
  | { end: true }
  /** The CLI process exits with this code: the stream rejects as the SDK's transport does. */
  | { exit: number }
  /** The CLI process is killed by this signal: the SDK's message is "terminated by signal <name>". */
  | { signal: string }
  /** The turn never ends on its own (an interrupt, close or crash ends it). */
  | { hang: true }
  | { event: Record<string, unknown> };

/** A turn's script, or a function of the text the turn was started with. */
export type TurnScript = ScriptStep[] | ((prompt: string) => ScriptStep[]);

const TERMINAL = (s: ScriptStep): boolean =>
  "result" in s || "throws" in s || "end" in s || "exit" in s || "signal" in s || "hang" in s;

/** The SDK transport's error for a child that died (`getProcessExitError` in the bundled sdk.mjs), with the `errorClass` it carries. */
/** The record kinds the real CLI refuses to resume a file of (tests/cli-probe-session.test.ts): kept apart from Tomo's own list on purpose. */
const REFUSED_KINDS = new Set(["api-request-route", "api-request", "api-request-shape", "api-request-blob", "queue-operation", "atis-latch", "last-prompt"]);
const exitMessage = (code: number): string => `Claude Code process exited with code ${code}`;
export const signalMessage = (signal: string): string => `Claude Code process terminated by signal ${signal}`;
const childDied = (code: number | null, signal?: string): Error => signal
  ? Object.assign(new Error(signalMessage(signal)), { errorClass: "process_killed_by_signal", signal })
  : Object.assign(new Error(exitMessage(code ?? 1)), { errorClass: "process_exited_nonzero", exitCode: code });
/** What the SDK's transport throws on a write once its child exited (`write` in sdk.mjs: the exit cleared `ready`). */
const notReady = (): Error => Object.assign(new Error("ProcessTransport is not ready for writing"), { transportError: "process_not_ready" });
/** What the real SDK's `Query.cleanup` rejects a pending control request with when no stream error is given (`qF` in sdk.mjs). */
const queryClosed = (): Error => Object.assign(new Error("Query closed before response received"), { transportError: "query_closed" });

/** How the fake's CLI answers an interrupt (`ScriptedSdk.interruptAnswer`). */
export type InterruptAnswerKind = "answer" | "reject" | "receipt-only" | "keeps";

/** What the fake answers for a turn no script was queued for. */
export const replyTo = (prompt: string): string => `re:${prompt}`;

/** The default turn: one text block answering the prompt, then success. */
const defaultScript = (prompt: string): ScriptStep[] => [{ text: replyTo(prompt) }, { result: "success" }];

interface Deferred { promise: Promise<void>; resolve: () => void }
function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

/**
 * Named gates. `pass(name)` waits while the gate is armed; `release(name)`
 * opens it (for every waiter, and for later passes until it is armed again).
 * `reached(name)` resolves once something waits at, or has passed, the gate.
 */
class Gates {
  private armed = new Set<string>();
  private waiters = new Map<string, Deferred[]>();
  private seen = new Map<string, Deferred>();
  /** Every pass in order, for a failing test's trace. */
  readonly log: string[] = [];

  arm(name: string): void { this.armed.add(name); }
  isArmed(name: string): boolean { return this.armed.has(name); }

  release(name: string): void {
    this.armed.delete(name);
    for (const w of this.waiters.get(name)?.splice(0) ?? []) w.resolve();
  }

  /** Lets the oldest waiter through; the gate stays armed for the rest. */
  releaseOne(name: string): void {
    this.waiters.get(name)?.shift()?.resolve();
  }

  /** Is something waiting at the gate now? */
  isWaiting(name: string): boolean { return (this.waiters.get(name)?.length ?? 0) > 0; }

  reached(name: string): Promise<void> { return this.seenOf(name).promise; }

  async pass(name: string, cancel?: Promise<void>): Promise<void> {
    this.log.push(name);
    this.seenOf(name).resolve();
    if (!this.armed.has(name)) return;
    const w = deferred();
    const list = this.waiters.get(name) ?? [];
    list.push(w);
    this.waiters.set(name, list);
    await (cancel ? Promise.race([w.promise, cancel]) : w.promise);
  }

  private seenOf(name: string): Deferred {
    let d = this.seen.get(name);
    if (!d) this.seen.set(name, d = deferred());
    return d;
  }
}

interface UserMessage { uuid?: string; message?: { content?: unknown }; priority?: string }

/** The query options the fake reads. */
interface QueryOptions {
  env?: Record<string, string>;
  resume?: string;
  sessionId?: string;
  extraArgs?: Record<string, string | null>;
}

/** The text of a user message as the test sees it: a retry note left out (`splitRetryNote`). */
function messageText(msg: UserMessage): string {
  return splitRetryNote(rawText(msg)).text;
}

/** The text of a user message as the CLI received it. */
function rawText(msg: UserMessage): string {
  const content = msg.message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((b: { type?: string; text?: string }) => (b?.type === "text" ? b.text ?? "" : "")).join("");
}

/**
 * One input the fake took from a session, and what became of it. `behindCliTurn`: pulled while a turn the CLI started itself ran.
 * `text` is the message without a leading retry note (`<tomo-event type="retry" …>`, retry-note.ts), which is kept apart
 * as `note`: the fake scripts, answers and matches a retried message as the message it repeats.
 */
export interface TakenInput {
  uuid: string; text: string; steered: boolean; turn?: number; cancelled?: true; behindCliTurn?: true; note?: string;
  /** The content blocks' types, in order, when the message came as blocks (attachments ahead of the text). */
  blocks?: string[];
}

/** A leading retry note, as the manager puts it ahead of a retried prompt: the envelope, then a blank line. */
const RETRY_NOTE_RE = /^(<tomo-event type="retry"[^>]*>\n[\s\S]*?\n<\/tomo-event>)\n\n/;

/** The message's text without a leading retry note, and the note. */
function splitRetryNote(text: string): { text: string; note?: string } {
  const m = RETRY_NOTE_RE.exec(text);
  return m ? { text: text.slice(m[0].length), note: m[1]! } : { text };
}

/**
 * A tool call a fake turn started: its id and name, whether its result frame went out, and the message whose turn it was
 * then (the turn's first message; none in a turn the CLI started itself before a message of ours was folded in).
 */
interface FakeToolCall { id: string; name: string; answered: boolean; owner?: string }

/** One turn the fake ran on a session. */
export interface FakeTurn {
  n: number;
  inputs: string[];
  /** Started by the CLI itself (a background task's report): no message of ours started it. */
  selfStarted: boolean;
  /** How it ended. */
  end?: "result" | "error-result" | "interrupted" | "throws" | "end" | "exit" | "closed";
  echoed: string[];
  /** Folded in with no echo, or with another text (`{ echo, silent | text }`). */
  unechoed: string[];
  /** API error frames and result errors it reported. */
  errors: string[];
  /** Results it sent: at most one, as a real CLI turn sends (F16). */
  results?: number;
  /** Tool calls it started (`tool` steps), in order. */
  tools?: FakeToolCall[];
}

/**
 * A text block a CLI turn produced: which turn of which CLI, and the uuid of
 * the message whose turn it was then (its first message; for a turn the CLI
 * started itself, the first message folded into it so far, else none).
 */
export interface ProducedBlock { text: string; query: number; turn: number; owner?: string }

type Sentinel = { __throw: Error } | { __end: true };

/** One fake `Query` (one LiveSession's CLI). */
export class FakeQuery {
  readonly key: string;
  readonly inputs: TakenInput[] = [];
  readonly turns: FakeTurn[] = [];
  readonly interrupts: number[] = [];
  /** Per interrupt (same index as `interrupts`), the turn it ended once answered (0: none); unset until answered. */
  readonly interruptsEnded: number[] = [];
  /** The uuids `cancelAsyncMessage` was asked for, in order. */
  readonly cancels: string[] = [];
  /** Control requests (an interrupt, a cancel) rejected unanswered because the query ended. */
  lostControls = 0;
  /** The session id this CLI reports (system/init, results). */
  readonly sessionId: string;
  /** What the session asked for: `resume`, `sessionId`, replays. */
  readonly options: { resume?: string; sessionId?: string; replays: boolean };
  closed = false;
  /** What the stream rejects with once closed (`ScriptedSdk.closeSignal`), delivered once. */
  private closeError: Error | undefined;
  private events: Array<Record<string, unknown> | Sentinel> = [];
  private wake: (() => void) | null = null;
  private queued: UserMessage[] = [];
  private running: { turn: FakeTurn; abort: Deferred; aborted: boolean; origin?: { kind: string; runId?: string } } | null = null;
  /** What `transport.process` answers: LiveSession waits on it in whenClosed(). */
  readonly transport: { process: { exitCode: number | null; signalCode: string | null; once(ev: string, fn: () => void): void } };
  private exitListeners: Array<() => void> = [];
  /** The child is gone: nothing more is pulled, run or emitted. */
  private dead = false;
  /** The process that owns this CLI died (`freeze()`): nothing more is pulled, run, emitted or written, and nothing waiting on it resumes. */
  private frozen = false;
  /** `CLAUDE_CODE_EAGER_FLUSH` in its env: a turn's message is written before its init, not at its next model frame. */
  private readonly eagerFlush: boolean;
  /** Transcript lines the CLI holds until the turn's next model frame (folded messages; without eager flush, a turn's messages too). */
  private unflushed: string[] = [];
  /** An interrupt came before the first turn: that turn starts aborted. */
  private latched = false;
  /** The messages of the turn the latch aborted, which its receipt lists. */
  private doomed: string[] = [];
  /** Cancelled before the first turn: dropped when its turn would start. */
  private readonly cancelPending = new Set<string>();
  readonly n: number;

  constructor(private readonly sdk: ScriptedSdk, private readonly prompt: AsyncGenerator<UserMessage>, key: string, options: QueryOptions) {
    this.key = key;
    this.n = sdk.queries.length;
    this.options = {
      ...(options.resume ? { resume: options.resume } : {}),
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      replays: options.extraArgs !== undefined && "replay-user-messages" in options.extraArgs,
    };
    this.sessionId = options.resume ?? options.sessionId ?? `sdk-${key}-${sdk.nextId()}`;
    this.eagerFlush = options.env?.CLAUDE_CODE_EAGER_FLUSH === "1";
    this.transport = {
      process: {
        exitCode: null,
        signalCode: null,
        once: (_ev: string, fn: () => void) => { this.exitListeners.push(fn); },
      },
    };
    void this.pump();
  }

  /** The CLI drops a queued message on its own account: out of the queue, its `cancelled` frame, no turn, no result. */
  dropQueued(uuid: string): void {
    const at = this.queued.findIndex((m) => m.uuid === uuid);
    if (at < 0) return;
    this.queued.splice(at, 1);
    const taken = this.inputs.find((i) => i.uuid === uuid);
    if (taken) taken.cancelled = true;
    this.lifecycle(uuid, "cancelled");
  }

  /** A `command_lifecycle` frame for a message, as the CLI sends them. */
  lifecycle(commandUuid: string, state: "queued" | "started" | "completed" | "cancelled"): void {
    if (this.sdk.noLifecycle && state !== "cancelled") return;
    this.push({ type: "command_lifecycle", command_uuid: commandUuid, state, uuid: `lc${this.sdk.nextId()}`, session_id: this.sessionId });
  }

  /** Is a turn running on this CLI now? */
  get busy(): boolean { return this.running !== null; }

  /** The turn running now, if any. */
  get runningTurn(): FakeTurn | null { return this.running?.turn ?? null; }

  /** Frames sent and not yet read: what a step sends, it sends at once, so a reader can see that nothing else follows. */
  get unreadFrames(): number { return this.events.length; }

  private push(event: Record<string, unknown> | Sentinel): void {
    if (this.frozen || (this.dead && !("__throw" in event))) return;
    this.events.push(event);
    const w = this.wake;
    this.wake = null;
    w?.();
  }

  private async pump(): Promise<void> {
    try {
      for (;;) {
        await this.sdk.gates.pass("sdk.pull");
        if (this.closed || this.frozen) return;
        const next = await this.prompt.next();
        if (next.done || this.closed || this.frozen) return;
        const msg = next.value;
        const uuid = msg.uuid ?? `u${this.sdk.nextId()}`;
        msg.uuid = uuid;
        const steered = this.running !== null || this.queued.length > 0;
        const { note } = splitRetryNote(rawText(msg));
        const content = msg.message?.content;
        const blocks = Array.isArray(content) ? content.map((b: { type?: string }) => String(b?.type)) : undefined;
        this.inputs.push({ uuid, text: messageText(msg), steered, ...(this.running?.turn.selfStarted ? { behindCliTurn: true as const } : {}), ...(note !== undefined ? { note } : {}), ...(blocks ? { blocks } : {}) });
        this.sdk.event(`sdk${this.n}:pull:${messageText(msg)}${note !== undefined ? ":noted" : ""}`);
        // Pulled after the child died: the SDK's write fails, no turn takes it.
        if (this.dead) return;
        // Refused at its first message, before any frame of a turn.
        if (this.turns.length === 0 && !this.running && this.queued.length === 0 && this.refusesResume()) {
          this.refuseResume();
          return;
        }
        this.lifecycle(uuid, "queued");
        if (this.running || this.queued.length > 0) { this.queued.push(msg); continue; }
        void this.runTurn([msg], false);
      }
    } catch {
      // The generator was closed under the pull: the session is gone.
    }
  }

  private async runTurn(taken: UserMessage[], echoFirst: boolean, own?: ScriptStep[]): Promise<void> {
    const messages = taken.filter((m) => !this.cancelPending.has(m.uuid!));
    for (const m of taken) if (this.cancelPending.has(m.uuid!)) this.lifecycle(m.uuid!, "cancelled");
    if (messages.length === 0 && taken.length > 0) return;
    const turn: FakeTurn = { n: this.sdk.nextTurnNumber(), inputs: messages.map((m) => m.uuid!), selfStarted: messages.length === 0, echoed: [], unechoed: [], errors: [] };
    this.unstamped.set(turn, [...turn.inputs]);
    this.turns.push(turn);
    this.sdk.event(`sdk${this.n}:turn${turn.n}`);
    for (const m of messages) {
      const taken = this.inputs.find((i) => i.uuid === m.uuid);
      if (taken) taken.turn = turn.n;
    }
    // A turn the CLI started says why (its result's origin), also when interrupted.
    const origin = own?.flatMap((step) => "result" in step && step.origin ? [step.origin] : [])[0];
    const running = { turn, abort: deferred(), aborted: false, ...(origin ? { origin } : {}) };
    this.running = running;
    this.sdk.turnStarted(this.key);
    try {
      if (messages.length > 0) this.writeTranscript({ type: "api-request-route", sessionId: this.sessionId });
      for (const m of messages) {
        const line = { type: "user", uuid: m.uuid, sessionId: this.sessionId };
        if (this.eagerFlush) this.writeTranscript(line);
        else this.unflushed.push(`${JSON.stringify(line)}\n`);
      }
      for (const m of messages) this.lifecycle(m.uuid!, "started");
      // Every turn opens with init, naming the messages it was started with (none for one the CLI started).
      this.push({
        type: "system", subtype: "init", session_id: this.sessionId, model: "test-model", tools: [], mcp_servers: [],
        ...(turn.inputs.length && this.sdk.initNamesMessages && !messages.some((m) => this.sdk.initOmits.has(messageText(m))) ? { user_message_uuids: [...turn.inputs] } : {}),
      });
      if (this.latched && messages.length > 0) {
        this.latched = false;
        this.doomed = messages.map((m) => m.uuid!);
        for (const m of messages) this.echo(turn, m);
        turn.end = "interrupted";
        this.pushInterrupted(turn, { result: "error_during_execution", isError: true });
        return;
      }
      if (echoFirst) for (const m of messages) this.echo(turn, m);
      const prompt = messages.map(messageText).join("\n");
      const steps = own ? [...own] : this.sdk.takeScript(prompt);
      for (const step of own ?? []) if ("gate" in step) this.sdk.gates.arm(step.gate);
      if (!steps.some(TERMINAL)) steps.push({ result: "success" });
      for (const step of steps) {
        if (running.aborted || this.closed || this.frozen) break;
        const done = await this.play(step, turn, running);
        if (done) break;
      }
    } finally {
      if (this.running === running) this.running = null;
      this.sdk.turnEnded(this.key);
    }
    if (!this.closed && !this.dead && !this.frozen && this.queued.length > 0 && turn.end !== "throws" && turn.end !== "exit" && turn.end !== "end") {
      // Without replays the next batch is taken silently, as an echo step's would be.
      void this.runTurn(this.queued.splice(0), true);
    }
  }

  private echo(turn: FakeTurn, m: UserMessage, how: { silent?: true; text?: string; origin?: { kind: string; runId?: string } } = {}): void {
    const taken = this.inputs.find((i) => i.uuid === m.uuid);
    if (taken) taken.turn = turn.n;
    if (how.silent || !this.options.replays) { turn.unechoed.push(m.uuid!); return; }
    if (how.text !== undefined) turn.unechoed.push(m.uuid!);
    else turn.echoed.push(m.uuid!);
    this.push({
      type: "user", isReplay: true, uuid: m.uuid,
      ...(how.origin ? { origin: how.origin } : {}),
      message: { role: "user", content: how.text ?? m.message?.content ?? "" },
    });
  }

  private writeTranscript(line: Record<string, unknown>): void {
    if (this.sdk.sessionsDir && !this.frozen) appendFileSync(join(this.sdk.sessionsDir, `${this.sessionId}.jsonl`), `${JSON.stringify(line)}\n`);
  }

  /** Resuming a conversation whose file holds only bookkeeping (or cannot be read): the CLI refuses it at its first message. */
  private refusesResume(): boolean {
    const id = this.options.resume;
    if (id === undefined || this.sdk.sessionsDir === undefined) return false;
    let text: string;
    try { text = readFileSync(join(this.sdk.sessionsDir, `${id}.jsonl`), "utf8"); } catch { return true; }
    return !text.split("\n").some((line) => {
      try { return !REFUSED_KINDS.has(String((JSON.parse(line) as { type?: unknown }).type)); } catch { return false; }
    });
  }

  /** The refusal as observed: one unstamped result, under a new id, then the child's exit and the SDK's error. */
  private refuseResume(): void {
    this.sdk.event(`sdk${this.n}:refused:${this.options.resume}`);
    this.push({
      type: "result", subtype: "error_during_execution", is_error: true, num_turns: 0,
      errors: [`No conversation found with session ID: ${this.options.resume}`],
      startup_failure_reason: "resume_target_not_found",
      session_id: `sdk-${this.key}-${this.sdk.nextId()}`, total_cost_usd: 0, duration_ms: 0,
      usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    });
    this.exitChild(1);
    this.push({ __throw: Object.assign(new Error("Claude Code returned an error result"), { errorClass: "error_result", startupFailureReason: "resume_target_not_found" }) });
  }

  private flushTranscript(): void {
    if (!this.sdk.sessionsDir || this.frozen || this.unflushed.length === 0) return;
    appendFileSync(join(this.sdk.sessionsDir, `${this.sessionId}.jsonl`), this.unflushed.splice(0).join(""));
  }

  private stamp(turn: FakeTurn): Record<string, unknown> {
    const uuids = [...turn.inputs, ...turn.echoed];
    return uuids.length ? { user_message_uuids: uuids, user_message_uuid: uuids.at(-1) } : {};
  }

  /** Messages an echo step folded into a turn already running. */
  private readonly folded = new WeakMap<FakeTurn, Set<string>>();
  /** Messages a turn took that no assistant frame has named yet. */
  private readonly unstamped = new WeakMap<FakeTurn, string[]>();

  /** An assistant frame names the messages taken since the last one that did: the first frame of a turn, the first after a fold into a turn the CLI started itself (observed); the rest are unstamped. */
  private frameStamp(turn: FakeTurn): Record<string, unknown> {
    const uuids = this.unstamped.get(turn)?.splice(0) ?? [];
    if (this.sdk.noFrameStamps) return {};
    return uuids.length ? { user_message_uuids: uuids, user_message_uuid: uuids.at(-1) } : {};
  }

  /** An interrupted turn's end, as observed: the CLI's "[Request interrupted by user]" line, the result, then `cancelled` for its messages. */
  private pushInterrupted(turn: FakeTurn, step: ResultStep): void {
    this.push({ type: "user", uuid: `i${this.sdk.nextId()}`, message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } });
    turn.results = (turn.results ?? 0) + 1;
    this.push(this.resultEvent(turn, step));
    for (const uuid of new Set(turn.inputs)) this.lifecycle(uuid, "cancelled");
  }

  /** One step; true when the turn is over. */
  private async play(step: ScriptStep, turn: FakeTurn, running: { abort: Deferred; aborted: boolean }): Promise<boolean> {
    const id = () => `${this.sdk.nextId()}`;
    if ("gate" in step) {
      await this.sdk.gates.pass(step.gate, running.abort.promise);
      return false;
    }
    if ("hang" in step) {
      await running.abort.promise;
      return true;
    }
    if ("echo" in step) {
      const take = step.of ? this.queued.filter((m) => step.of!.includes(messageText(m))) : this.queued.splice(0);
      if (step.of) this.queued = this.queued.filter((m) => !take.includes(m));
      for (const m of take) {
        turn.inputs.push(m.uuid!);
        // The next frame is stamped with it only in a turn the CLI started
        // itself; in one a message of ours started, unstamped (each observed once).
        if (turn.selfStarted) this.unstamped.get(turn)?.push(m.uuid!);
        if (!this.folded.has(turn)) this.folded.set(turn, new Set());
        this.folded.get(turn)!.add(m.uuid!);
        this.echo(turn, m, step);
        // After its echo, as observed for a message folded into a turn the CLI started itself.
        this.lifecycle(m.uuid!, "started");
        this.unflushed.push(`${JSON.stringify({ type: "attachment", uuid: `q${id()}`, sessionId: this.sessionId, attachment: { type: "queued_command", prompt: messageText(m), source_uuid: m.uuid } })}\n`);
      }
      return false;
    }
    if ("result" in step || "apiError" in step || "text" in step || "thinking" in step || "tool" in step) this.flushTranscript();
    // Before `text`: these steps carry a `text` too.
    if ("result" in step) {
      const failed = step.result !== "success" || step.isError === true;
      turn.end = failed ? "error-result" : "result";
      turn.errors.push(...step.errors ?? []);
      // As observed: a message folded in is reported completed before the result, one that started the turn after it.
      const folded = this.folded.get(turn) ?? new Set<string>();
      if (!failed) for (const uuid of folded) this.lifecycle(uuid, "completed");
      turn.results = (turn.results ?? 0) + 1;
      this.push(this.resultEvent(turn, step));
      if (!failed) for (const uuid of new Set(turn.inputs)) if (!folded.has(uuid)) this.lifecycle(uuid, "completed");
      return true;
    }
    if ("apiError" in step) {
      turn.errors.push(step.apiError);
      this.push({ type: "assistant", uuid: `a${id()}`, error: step.apiError, ...this.frameStamp(turn), message: { id: `m${id()}`, role: "assistant", content: [{ type: "text", text: step.text ?? `API Error: ${step.apiError}` }] } });
      return false;
    }
    if ("text" in step) {
      this.sdk.produced(step.text, this.n, turn.n, turn.inputs[0]);
      this.push({
        type: "assistant", uuid: step.uuid ?? `a${id()}`, ...this.frameStamp(turn),
        ...(step.aborted ? { aborted: true } : {}),
        ...(step.supersedes ? { supersedes: step.supersedes } : {}),
        message: { id: `m${id()}`, role: "assistant", content: [{ type: "text", text: step.text }] },
      });
      return false;
    }
    if ("thinking" in step) {
      this.push({ type: "assistant", uuid: `a${id()}`, ...this.frameStamp(turn), message: { id: `m${id()}`, role: "assistant", content: [{ type: "thinking", thinking: step.thinking, signature: "s" }] } });
      return false;
    }
    if ("tool" in step) {
      const toolId = step.id ?? `t${id()}`;
      (turn.tools ??= []).push({ id: toolId, name: step.tool, answered: false, ...(turn.inputs[0] !== undefined ? { owner: turn.inputs[0] } : {}) });
      this.push({ type: "assistant", uuid: `a${id()}`, ...this.frameStamp(turn), message: { id: `m${id()}`, role: "assistant", content: [{ type: "tool_use", id: toolId, name: step.tool, input: step.input ?? {} }] } });
      if (this.sdk.recordsTools) this.writeTranscript({ type: "assistant", uuid: `ta${id()}`, sessionId: this.sessionId, message: { content: [{ type: "tool_use", id: toolId, name: step.tool }] } });
      return false;
    }
    if ("toolResult" in step) {
      const call = step.id !== undefined ? turn.tools?.find((t) => t.id === step.id) : turn.tools?.filter((t) => !t.answered).at(-1);
      const toolUseId = step.id ?? call?.id ?? "t";
      if (call) call.answered = true;
      this.push({ type: "user", uuid: `r${id()}`, message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseId, content: step.toolResult, is_error: step.isError === true }] } });
      if (this.sdk.recordsTools && !step.unrecorded) this.writeTranscript({ type: "user", uuid: `tr${id()}`, sessionId: this.sessionId, message: { content: [{ type: "tool_result", tool_use_id: toolUseId }] } });
      return false;
    }
    if ("event" in step) {
      this.push(step.event);
      return false;
    }
    if ("throws" in step) {
      turn.end = "throws";
      this.push({ __throw: new Error(step.throws) });
      return true;
    }
    if ("end" in step) {
      turn.end = "end";
      this.push({ __end: true });
      return true;
    }
    if ("signal" in step) {
      turn.end = "exit";
      this.exitChild(null, step.signal);
      this.push({ __throw: childDied(null, step.signal) });
      return true;
    }
    turn.end = "exit";
    this.exitChild(step.exit);
    this.push({ __throw: childDied(step.exit) });
    return true;
  }

  private resultEvent(turn: FakeTurn, step: ResultStep): Record<string, unknown> {
    const stamp = step.zeroed || step.uuids === "none" ? {} : Array.isArray(step.uuids) ? { user_message_uuids: step.uuids } : this.stamp(turn);
    if (step.text !== undefined) this.sdk.produced(step.text, this.n, turn.n, turn.inputs[0]);
    return {
      type: "result",
      subtype: step.result,
      is_error: step.isError ?? step.result !== "success",
      ...(step.errors ? { errors: step.errors } : {}),
      num_turns: step.zeroed ? 0 : step.numTurns ?? 1,
      ...(step.text !== undefined ? { result: step.text } : {}),
      ...(step.origin ? { origin: step.origin } : {}),
      session_id: this.sessionId,
      total_cost_usd: 0,
      duration_ms: step.zeroed ? 0 : 1,
      usage: step.zeroed
        ? { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
        : { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      ...stamp,
    };
  }

  private exitChild(code: number | null, signal?: string): void {
    this.dead = true;
    if (this.transport.process.exitCode !== null || this.transport.process.signalCode !== null) return;
    this.transport.process.exitCode = code;
    this.transport.process.signalCode = signal ?? null;
    for (const fn of this.exitListeners.splice(0)) fn();
  }

  /**
   * A turn the CLI starts on its own (a background task's report): no input,
   * no uuid, run now on `steps`. Ignored while a turn runs, as the CLI would
   * queue it.
   */
  cliTurn(steps: ScriptStep[]): void {
    if (this.running || this.closed || this.dead) return;
    void this.runTurn([], false, steps);
  }

  /**
   * The daemon that owns this CLI died with it (tests/helpers/ingress-harness.ts):
   * unlike `crash()`, Tomo reads no error, since no Tomo is left to read it.
   * The stream never yields again, and a turn in progress stops where it is.
   */
  freeze(): void {
    this.frozen = true;
    this.dead = true;
    this.wake = null;
    if (this.running) { this.running.aborted = true; this.running.abort.resolve(); }
  }

  /** Crash the CLI now, whatever it is doing: the child exits (or is killed by `signal`) and the stream rejects. */
  crash(code = 1, signal?: string): void {
    if (this.closed || this.dead) return;
    if (this.running) { this.running.turn.end = "exit"; this.running.aborted = true; this.running.abort.resolve(); }
    this.exitChild(signal ? null : code, signal);
    const err = childDied(code, signal);
    // The real SDK's cleanup runs as the transport fails, while frames before the error may still wait to be read.
    if (this.sdk.cleanupAtCrash) this.failPendingControl(err);
    this.push({ __throw: err });
  }

  // --- the Query surface LiveSession uses ---

  [Symbol.asyncIterator](): AsyncIterator<Record<string, unknown>> {
    return {
      next: async () => {
        for (;;) {
          if (this.closed) {
            const err = this.closeError;
            this.closeError = undefined;
            if (err) throw err;
            return { done: true, value: undefined };
          }
          // Armed, frames already sent wait here: Tomo has not read them yet.
          if (this.events.length > 0 && this.sdk.gates.isArmed("sdk.read")) await this.sdk.gates.pass("sdk.read");
          const event = this.events.shift();
          if (event === undefined) {
            await new Promise<void>((r) => { this.wake = r; });
            continue;
          }
          if ("__throw" in event) {
            const err = event.__throw as Error;
            this.failPendingControl(err);
            throw err;
          }
          if ("__end" in event) { this.failPendingControl(queryClosed()); return { done: true, value: undefined }; }
          return { done: false, value: event };
        }
      },
      return: async () => { this.close(); return { done: true, value: undefined }; },
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.sdk.event(`sdk${this.n}:close`);
    this.failPendingControl(queryClosed());
    if (this.running) {
      this.running.turn.end ??= "closed";
      this.running.aborted = true;
      this.running.abort.resolve();
    }
    const signal = this.sdk.closeSignal;
    // The SDK ends a closed child with SIGTERM, on which the CLI writes out what it held (observed); a SIGKILL writes nothing.
    if (!this.dead && signal !== "SIGKILL") this.flushTranscript();
    if (signal && !this.dead) this.closeError = childDied(null, signal);
    const w = this.wake;
    this.wake = null;
    w?.();
    void this.sdk.gates.pass("sdk.childExit").then(() => signal ? this.exitChild(null, signal) : this.exitChild(0));
  }

  /**
   * A control request still unanswered when the query ends (its stream threw
   * or ended, or it was closed) rejects, as the real SDK's `Query.cleanup`
   * rejects every pending control response: with the stream's error, else
   * "Query closed before response received".
   */
  private readonly controlWaiters = new Set<(err: Error) => void>();
  private pendingControl(answered: Promise<void>): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.controlWaiters.add(reject);
      void answered.then(() => { this.controlWaiters.delete(reject); resolve(); });
    });
  }
  private failPendingControl(err: Error): void {
    const waiters = [...this.controlWaiters];
    this.controlWaiters.clear();
    this.lostControls += waiters.length;
    const rejectAll = () => { for (const reject of waiters) reject(err); };
    // Armed, the rejections wait for the gate: the real SDK's cleanup and the
    // stream's error reach Tomo in no order its code fixes.
    if (waiters.length > 0 && this.sdk.gates.isArmed("sdk.cleanup")) void this.sdk.gates.pass("sdk.cleanup").then(rejectAll);
    else rejectAll();
  }

  async interrupt(): Promise<{ still_queued: string[] }> {
    const at = this.interrupts.push(this.running?.turn.n ?? 0) - 1;
    this.sdk.event(`sdk${this.n}:interrupt:${this.running?.turn.n ?? 0}`);
    if (this.dead && !this.closed) throw notReady();
    // The SDK writes it behind the message it pulled, so the CLI reads the
    // two in order: sent before the first turn started, it is latched. Also
    // with no message recorded yet, unlike a real CLI with none sent (F16's
    // probes): the session counts a message handed off a few microtasks
    // before this pump records it, and Stop is sent in between.
    if (this.turns.length === 0 && !this.closed) this.latched = true;
    await this.pendingControl(this.sdk.gates.pass("sdk.interrupt"));
    const answer = this.sdk.interruptAnswers.shift() ?? this.sdk.interruptAnswer;
    this.interruptsEnded[at] = 0;
    if (answer === "reject") throw new Error("interrupt refused");
    if (answer === "receipt-only") return { still_queued: [] };
    if (answer === "keeps") return { still_queued: [...(this.running?.turn.inputs ?? [])] };
    // A message the CLI holds but no turn took survives (SDKControlInterruptResponse.still_queued);
    // a latched one is listed too, though its turn starts aborted.
    const stillQueued = [...this.doomed.splice(0), ...this.queued.map((m) => m.uuid!)];
    const running = this.running;
    // An earlier interrupt already ended this turn: it ends once, with one result
    // (observed with two and three interrupts in one turn, docs/turn-dispatch-invariants.md F16).
    if (!running || running.aborted || this.closed) return { still_queued: stillQueued };
    running.aborted = true;
    running.turn.end = "interrupted";
    running.abort.resolve();
    this.interruptsEnded[at] = running.turn.n;
    this.pushInterrupted(running.turn, { result: "error_during_execution", isError: true, ...(running.origin ? { origin: running.origin } : {}) });
    return { still_queued: stillQueued };
  }

  /** Offered unless `ScriptedSdk.cancelsQueued` is off (an SDK without it); answers once `sdk.cancel` passes. */
  get cancelAsyncMessage(): ((uuid: string) => Promise<boolean>) | undefined {
    if (!this.sdk.cancelsQueued) return undefined;
    return async (uuid: string) => {
      this.cancels.push(uuid);
      this.sdk.event(`sdk${this.n}:cancel`);
      if (this.dead && !this.closed) throw notReady();
      await this.pendingControl(this.sdk.gates.pass("sdk.cancel"));
      if (this.closed || this.dead) throw queryClosed();
      const taken = this.inputs.find((i) => i.uuid === uuid);
      const at = this.queued.findIndex((m) => m.uuid === uuid);
      if (at >= 0) {
        this.queued.splice(at, 1);
        if (taken) taken.cancelled = true;
        this.lifecycle(uuid, "cancelled");
        return !this.sdk.cancelDropsSilently;
      }
      if (this.turns.length === 0) {
        this.cancelPending.add(uuid);
        if (taken) taken.cancelled = true;
      }
      return false;
    };
  }

  async getContextUsage(): Promise<{ totalTokens: number; maxTokens: number; percentage: number; categories: Array<{ name: string; tokens: number }> }> {
    await this.sdk.gates.pass("sdk.contextUsage");
    return { totalTokens: 1000, maxTokens: 200_000, percentage: 0.5, categories: [{ name: "conversation", tokens: 1000 }] };
  }

  get mcpServerStatus(): (() => Promise<unknown[]>) | undefined {
    if (!this.sdk.answersMcpStatus) return undefined;
    return async () => { await this.sdk.gates.pass("sdk.mcpStatus"); return []; };
  }

  async stopTask(): Promise<void> {}
  async backgroundTasks(): Promise<boolean> { return false; }
  async setMcpServers(servers: Record<string, unknown>): Promise<{ added: string[]; removed: string[]; errors: Record<string, string> }> {
    return { added: Object.keys(servers), removed: [], errors: {} };
  }
}

/** The fake SDK's state for one test: scripts, gates, every query and what ran on it. */
export class ScriptedSdk {
  gates = new Gates();
  readonly queries: FakeQuery[] = [];
  private scripts: TurnScript[] = [];
  private keyed = new Map<string, ScriptStep[]>();
  private ids = 0;
  private turnNumbers = 0;
  private active = new Map<string, number>();
  /** Most turns running at once on one key, across every CLI of that key. */
  maxConcurrentTurnsPerKey = 0;
  /** `crash()` rejects pending control requests at once, before the frames ahead of its error are read (see `sdk.read`). */
  cleanupAtCrash = false;
  /**
   * What an interrupt does once `sdk.interrupt` passes: end the turn (the
   * CLI's answer), reject, or answer with an empty receipt while the turn
   * goes on to its end (`receipt-only`: the CLI acknowledged it, its result
   * not yet out), or answer with a receipt listing the running turn's
   * messages as still to run, the turn going on (`keeps`).
   */
  interruptAnswer: InterruptAnswerKind = "answer";
  /** One answer per interrupt, oldest first, before `interruptAnswer` (`answerOneInterrupt`). */
  readonly interruptAnswers: InterruptAnswerKind[] = [];

  /** The oldest interrupt held at `sdk.interrupt` gets `answer`; the others stay held. False when none is held. */
  answerOneInterrupt(answer: InterruptAnswerKind): boolean {
    if (!this.gates.isWaiting("sdk.interrupt")) return false;
    this.interruptAnswers.push(answer);
    this.gates.releaseOne("sdk.interrupt");
    return true;
  }
  /** Offer `mcpServerStatus()` (behind the `sdk.mcpStatus` gate): the manager's pre-turn MCP read. */
  answersMcpStatus = false;
  /** Offer `cancelAsyncMessage()` (behind the `sdk.cancel` gate), as the SDK does; off for an SDK without it. */
  cancelsQueued = true;
  /** A cancel that takes a queued message out answers false all the same. */
  cancelDropsSilently = false;
  /** `system/init` names the messages that started its turn (observed); off: never (an older CLI, assumed). */
  initNamesMessages = true;
  /** Turns started by messages with these texts open with an init naming none (not observed: a guard's test). */
  initOmits = new Set<string>();
  /** Assistant frames are never stamped (an older producer; not observed). Results still are. */
  noFrameStamps = false;
  /** No `command_lifecycle` but `cancelled` (not observed: replays off sends them, F9). */
  noLifecycle = false;
  /** Write each tool call and result to the transcript after its frame, as the CLI does (observed, SDK 0.3.358); off, they are left out. */
  recordsTools = false;
  /**
   * A CLI Tomo closes dies by this signal, and its stream rejects with the
   * SDK's "terminated by signal" (the SDK ends a closed child with SIGTERM,
   * then SIGKILL). Unset: the stream just ends.
   */
  closeSignal: string | undefined;
  /** Every text block a CLI turn produced, in order (texts are unique per test, or retried as a whole). */
  readonly blocks: ProducedBlock[] = [];
  /** Where each CLI appends its transcript (the harness sets it to the test's SDK sessions dir). */
  sessionsDir: string | undefined;
  /** Called first thing in `reset()`: what this run recorded is still there (turn-trace.ts writes it out). */
  beforeReset: (() => void) | undefined;
  /**
   * What the fake and the harness saw, in the one order it happened: pulls,
   * turns, interrupts, cancels and closes here, the requests' callbacks, links,
   * stats and Stop's answers from the turn harness. For a differential check.
   */
  readonly events: string[] = [];

  event(what: string): void {
    this.events.push(what);
  }

  reset(): void {
    this.beforeReset?.();
    this.events.length = 0;
    this.gates = new Gates();
    this.queries.length = 0;
    this.scripts = [];
    this.keyed.clear();
    this.ids = 0;
    this.turnNumbers = 0;
    this.active.clear();
    this.maxConcurrentTurnsPerKey = 0;
    this.interruptAnswer = "answer";
    this.interruptAnswers.length = 0;
    this.cleanupAtCrash = false;
    this.answersMcpStatus = false;
    this.cancelsQueued = true;
    this.cancelDropsSilently = false;
    this.initNamesMessages = true;
    this.initOmits = new Set();
    this.noFrameStamps = false;
    this.noLifecycle = false;
    this.recordsTools = false;
    this.closeSignal = undefined;
    this.blocks.length = 0;
  }

  produced(text: string, query: number, turn: number, owner?: string): void { this.blocks.push({ text, query, turn, ...(owner !== undefined ? { owner } : {}) }); }

  /** Queue scripts for the next turns, in order, across every session. Their gates are armed now. */
  script(...scripts: TurnScript[]): void {
    for (const s of scripts) {
      if (Array.isArray(s)) for (const step of s) if ("gate" in step) this.gates.arm(step.gate);
      this.scripts.push(s);
    }
  }

  /**
   * The script for the first turn whose batch starts with `prompt`, ahead of
   * the queue: a test whose turns may reach the CLI out of order still gives
   * each its own. Taken once; its gates are armed now.
   */
  scriptFor(prompt: string, steps: ScriptStep[]): void {
    for (const step of steps) if ("gate" in step) this.gates.arm(step.gate);
    this.keyed.set(prompt, steps);
  }

  /** Drop the scripts no turn took; how many there were. */
  dropScripts(): number { return this.scripts.splice(0).length; }

  takeScript(prompt: string): ScriptStep[] {
    const first = prompt.split("\n")[0]!;
    const own = this.keyed.get(first);
    if (own) {
      this.keyed.delete(first);
      return [...own];
    }
    const s = this.scripts.shift();
    if (!s) return defaultScript(prompt);
    const steps = typeof s === "function" ? s(prompt) : [...s];
    for (const step of steps) if ("gate" in step && typeof s === "function") this.gates.arm(step.gate);
    return steps;
  }

  /** The newest CLI built for `key`. */
  current(key: string): FakeQuery | undefined {
    return [...this.queries].reverse().find((q) => q.key === key);
  }

  /** The session id of the newest CLI built for `key`. */
  sessionIdFor(key: string): string {
    const q = this.current(key);
    if (!q) throw new Error(`no CLI was built for ${key}`);
    return q.sessionId;
  }

  nextId(): number { return ++this.ids; }
  nextTurnNumber(): number { return ++this.turnNumbers; }

  turnStarted(key: string): void {
    const n = (this.active.get(key) ?? 0) + 1;
    this.active.set(key, n);
    this.maxConcurrentTurnsPerKey = Math.max(this.maxConcurrentTurnsPerKey, n);
  }

  turnEnded(key: string): void { this.active.set(key, (this.active.get(key) ?? 1) - 1); }

  /** Every turn run on `key`, oldest first, across its CLIs. */
  turnsOn(key: string): FakeTurn[] { return this.queries.filter((q) => q.key === key).flatMap((q) => q.turns); }

  /** Every input taken on `key`, across its CLIs. */
  inputsOn(key: string): TakenInput[] { return this.queries.filter((q) => q.key === key).flatMap((q) => q.inputs); }
}

/**
 * The modules a turn-harness test file mocks besides the SDK, for the manager
 * and the session alone (no workspace, no store):
 *
 *   vi.mock("../src/config.js", async () => (await import("./helpers/scripted-sdk.js")).turnConfigModuleMock());
 *   vi.mock("../src/logger.js", async () => (await import("./helpers/scripted-sdk.js")).turnLoggerModuleMock());
 *   vi.mock("../src/agent/sdk-options.js", async () => (await import("./helpers/scripted-sdk.js")).turnSdkOptionsModuleMock());
 *
 * The SDK sessions dir is a fresh temp dir (compact triggers are looked for
 * there); the idle reaper is off.
 */
export async function turnConfigModuleMock() {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  return {
    config: {
      sdkSessionsDir: mkdtempSync(join(tmpdir(), "tomo-turn-harness-")),
      liveSessionTimeoutMs: 10 * 60_000,
      liveSessionIdleTimeoutMs: 0,
      showThinking: false,
      lcm: { blockSpawnAtPct: 80 },
    },
  };
}

export function turnLoggerModuleMock() {
  return { log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } };
}

export function turnSdkOptionsModuleMock() {
  return { usesLcmCompact: () => true, sdkOptions: () => ({}) };
}

/** The one fake per test file (vitest isolates files); `reset()` per test. */
export const scriptedSdk = new ScriptedSdk();

export function scriptedSdkModuleMock() {
  return {
    query: vi.fn(({ prompt, options = {} }: { prompt: AsyncGenerator<UserMessage>; options?: QueryOptions }) => {
      const q = new FakeQuery(scriptedSdk, prompt, options.env?.TOMO_SESSION_KEY ?? "", options);
      scriptedSdk.queries.push(q);
      return q;
    }),
    createSdkMcpServer: vi.fn((opts: { name: string }) => ({ type: "sdk", name: opts.name, instance: {} })),
    tool: vi.fn((name: string, description: string, inputSchema: unknown, handler: unknown) => ({ name, description, inputSchema, handler })),
  };
}
