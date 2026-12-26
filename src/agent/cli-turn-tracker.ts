import type { StopOutcome } from "../runtime/session.js";
import type { MessageRequest, TurnRequest } from "./turn-request.js";
import { cliDied } from "./sdk-result.js";

/**
 * What one Claude CLI is doing with which of our messages, as its frames
 * tell (docs/turn-dispatch-invariants.md, F8 and F9; observed on the CLI of
 * SDK 0.3.357), and what the owner's Stop does about it. Pure: no I/O, no
 * timers, no awaits. LiveSession keeps the query, the event loop and
 * delivery: it feeds this the frames, asks it, and acts on the answers.
 *
 * Two views of the same frames, which lag each other:
 * - read ahead (`arrived*`), as frames arrive, while the event loop may
 *   still be delivering an earlier turn's blocks;
 * - the event loop (`handled*`), as it reaches each frame.
 * A message's facts are kept per view and read per view. They are not one
 * state per message: the CLI's frames for a message are not
 * ordered across the views (a `started` read ahead can follow a `cancelled`
 * the loop has handled), and the decisions read them separately: may the CLI
 * be running it (read ahead), did the CLI drop it (the loop).
 *
 * Levels. The session: one CLI process, everything here but the marks; a
 * slot that names a request (`stopRequestedFor`, the result's) is the
 * session's, at most one at a time. One attempt: a `TurnRequest` is one
 * attempt of the manager's request (a retry is a new one, on a new session),
 * and Stop's marks (`StopMark`) are per attempt. One send: a message uuid; a
 * resend gets a new one. Nothing here spans attempts: that is the manager's
 * (turn-attempts.ts).
 */

/** Uuids remembered per fact: far more than the turns one Stop can race. Uuids are never reused, so an old one is only forgotten, never wrong. */
const MESSAGE_FACTS_KEPT = 64;

/** A set that keeps its newest entries, by first insertion. */
class BoundedSet {
  private readonly items = new Set<string>();
  constructor(private readonly max: number) {}
  add(item: string): void {
    this.items.add(item);
    while (this.items.size > this.max) this.items.delete(this.items.values().next().value!);
  }
  has(item: string): boolean { return this.items.has(item); }
}

/**
 * The CLI turn running: opened by its `system/init`, which names the
 * messages it was started with (`user_message_uuids`, none for a turn the
 * CLI started itself), closed by its result. `took`: the messages of ours it
 * has, from that init, an echo, a `command_lifecycle` `started` or a stamped
 * frame.
 */
export interface CliTurn { readonly selfStarted: boolean; readonly took: ReadonlySet<string> }

/**
 * Stop's mark on one attempt; none until Stop asks about it. Marked: Stop
 * asked the CLI to cancel or interrupt its message (kept when Stop answered
 * false, as the CLI may drop it later), or it is a steer promoted behind one
 * Stop took back (the CLI may drop a batch together), so the CLI's drop ends
 * it. `cancelInFlight`: Stop's cancel of it awaits an answer, which decides
 * first. `dropped`: settled because the CLI dropped it, so Stop's later steps
 * leave it be. A drop no Stop asked about is not the owner's: such a turn is
 * left to the inactivity timeout. The two flags are independent: a steer
 * settled as dropped down the batch may have a cancel of its own in flight.
 *
 * `asks`: the Stops asking the CLI about the attempt, each from its first
 * question (`asking`) to its answer (`answered`). Stops overlap, and one
 * Stop's answer says nothing of another's. A Stop is pending on the attempt
 * (`stopPending`) while one is asking, or once one answered `stopped`
 * (`saidStopped`), which nothing takes back: the owner was told it stopped.
 * Should the CLI die then, the attempt ends stopped, never sent again
 * (`diedWith`), whatever ran or shipped after the answer: a block the event
 * loop ships after it may have been produced before it, or be the cut-off
 * reply the interrupt itself causes. A rejection that the CLI went (the SDK
 * rejecting what was asked as the query ended) is not an answer: that Stop
 * stays asking until it settles on `outlived`. `outlived`: the CLI died with
 * a Stop pending, so every Stop still asking answers `stopped`. `asks`,
 * `saidStopped` and `outlived` are absent on a mark no Stop asked the CLI
 * about (a steer promoted behind a withdrawn one).
 */
export interface StopMark { cancelInFlight: boolean; dropped: boolean; asks?: Set<StopAsk>; saidStopped?: boolean; outlived?: boolean }

/**
 * One Stop asking the CLI about an attempt. `interruptOut`: its interrupt is
 * out (it set Stop's slot, `stopInterrupting`). Its answer and this record's
 * end are one synchronous step (`answered`), so no other Stop's step reads it
 * half-settled.
 */
export interface StopAsk { interruptOut: boolean }

export class CliTurnTracker {
  // ----- The session, read ahead of the event loop -----

  /** Messages the CLI echoed or reported `started`. */
  private readonly takenAhead = new BoundedSet(MESSAGE_FACTS_KEPT);
  /** Messages main-thread results named as they arrived. */
  private readonly resultNamed = new BoundedSet(MESSAGE_FACTS_KEPT);
  /** Main-thread results arrived; more than settled means the CLI turn the loop is still on has ended. */
  private resultsArrived = 0;

  // ----- The session, as the event loop handled its frames -----

  /** Main-thread results the loop has settled. */
  private resultsSettled = 0;
  /**
   * The CLI has started a turn (a `system/init` the loop handled, sent as
   * each turn starts). Before that, a Stop is in the CLI's first-command
   * window: an interrupt is latched onto the turn carrying the message, and a
   * cancel answers false and drops the message with no result.
   */
  private firstTurnStarted = false;
  private readonly started = new BoundedSet(MESSAGE_FACTS_KEPT);
  private readonly cancelled = new BoundedSet(MESSAGE_FACTS_KEPT);
  private running: { selfStarted: boolean; took: Set<string> } | null = null;
  /** This CLI has named a turn's messages on its `system/init`: one that names none is then a turn it started itself. */
  private namesAtInit = false;
  /** Messages the CLI reported `started` while no turn ran: the next init's turn is theirs, whatever it names. */
  private readonly startedBetweenTurns = new Set<string>();

  /** This CLI names the messages a turn started with on its `system/init`: what a turn of ours took at its start is known, never to be assumed. */
  get initsNameMessages(): boolean { return this.namesAtInit; }

  // ----- The session's slots for one request -----

  /** The request whose turn the owner asked to stop (the interrupt went to it); its result is a clean end, not a failure. */
  private stopFor: TurnRequest | null = null;
  /** `resultsArrived` when Stop's interrupt went out: for a Stop on the parked request, a result past it is a later turn's. Set with every interrupt, as a request current then may be parked before its turn's result (the loop handles a turn the CLI started itself after reading it). */
  private stopPastResults = 0;
  /** The request whose result has arrived naming no uuid (read ahead), or is being settled (the loop's awaits on it). */
  private resultFor: TurnRequest | null = null;

  // ----- One attempt -----

  private readonly marks = new WeakMap<TurnRequest, StopMark>();

  // ----- Read ahead -----

  /** A frame arrived that says the CLI took this message (an echo, a `started`). */
  arrivedTaken(uuid: string): void {
    this.takenAhead.add(uuid);
  }

  /**
   * A main-thread result arrived: the turns of the messages it names are
   * over. `unstampedFor`, for one naming none: the request attributeResult
   * would give it. Read before the frames ahead of it, that can only take an
   * own result for foreign, never the reverse, so it never marks a turn that
   * is still running.
   */
  arrivedResult(named: readonly string[], unstampedFor: TurnRequest | null): void {
    this.resultsArrived++;
    if (named.length === 0) {
      if (unstampedFor) this.resultFor = unstampedFor;
      return;
    }
    for (const uuid of named) this.resultNamed.add(uuid);
  }

  // ----- The event loop -----

  /**
   * A `system/init`. With no turn running it opens one (true): its messages
   * the ones it names and any reported `started` since the last turn's end
   * (observed before its init). Read only on a CLI that names them: an older
   * one naming none would make every turn look like its own. One before the
   * running turn's result opens none (read, not observed: a CLI may send one
   * again mid-turn) and adds what it names to that turn (false).
   */
  handledInit(named: readonly string[]): boolean {
    if (this.running) {
      for (const uuid of named) this.running.took.add(uuid);
      return false;
    }
    const took = new Set([...named, ...this.startedBetweenTurns]);
    this.startedBetweenTurns.clear();
    this.running = { selfStarted: took.size === 0 && this.namesAtInit, took };
    if (named.length > 0) this.namesAtInit = true;
    return true;
  }

  /** The loop's system-frame step reached a `system/init`: the first-command window is over. */
  handledInitFrame(): void {
    this.firstTurnStarted = true;
  }

  /**
   * A `command_lifecycle` frame while no turn runs. Only a waiting request's
   * message counts (`waiting`): a command started and ended between turns
   * opens none.
   */
  handledBetweenTurns(uuid: string, state: string | undefined, waiting: ReadonlyArray<string | undefined>): void {
    if (state === "started" && waiting.includes(uuid)) this.startedBetweenTurns.add(uuid);
    else if (state === "completed" || state === "cancelled") this.startedBetweenTurns.delete(uuid);
  }

  /** The running turn took these messages. No-op when none runs. */
  turnTook(uuids: readonly string[]): void {
    if (!this.running) return;
    for (const uuid of uuids) this.running.took.add(uuid);
  }

  /** The CLI turn running, if any. */
  get turn(): CliTurn | null { return this.running; }

  /** A main-thread result reached the loop, or the turn failed: no CLI turn runs. */
  endTurn(): void {
    this.running = null;
  }

  /** The loop settled a main-thread result. */
  handledResult(): void {
    this.resultsSettled++;
  }

  /** A `command_lifecycle` frame the loop handled. True for `started` and `cancelled`, the states kept. */
  handledLifecycle(uuid: string, state: string | undefined): boolean {
    const seen = state === "started" ? this.started : state === "cancelled" ? this.cancelled : undefined;
    if (!seen) return false;
    seen.add(uuid);
    return true;
  }

  // ----- What the views say -----

  /** Before the first-command window ends, Stop never asks a cancel, and an interrupt is latched. */
  get cliTurnStarted(): boolean { return this.firstTurnStarted; }

  /**
   * The request's CLI turn is over: its result arrived or is being settled.
   * Stop then has nothing to end, and the CLI may already be running the next
   * turn (a queued steer's), which an interrupt would end instead.
   */
  resultArrived(request: TurnRequest): boolean {
    if (this.resultFor === request) return true;
    const uuid = uuidOf(request);
    return uuid !== undefined && this.resultNamed.has(uuid);
  }

  /** The loop is settling this request's result. */
  settlingResult(request: TurnRequest | null): void {
    this.resultFor = request;
  }

  /** The current turn is over, failed, or resent: a result arrived for it says nothing of what runs next. */
  clearResultArrived(): void {
    this.resultFor = null;
  }

  /** The CLI reported the request's message cancelled, never started, and no result for it arrived. */
  droppedByCli(request: TurnRequest): boolean {
    const uuid = uuidOf(request);
    return uuid !== undefined && this.cancelled.has(uuid) && !this.started.has(uuid) && !this.resultArrived(request);
  }

  /**
   * The CLI may be running a parked request's turn, which only an
   * interrupt stops: read ahead, the CLI's turn ahead of it has ended, or the
   * CLI took the message (folded in, or its own turn).
   */
  parkedMayRun(request: TurnRequest): boolean {
    const uuid = uuidOf(request);
    return this.resultsArrived > this.resultsSettled || (uuid !== undefined && this.takenAhead.has(uuid));
  }

  // ----- Stop's marks and slot -----

  markOf(request: TurnRequest): Readonly<StopMark> | undefined { return this.marks.get(request); }

  /** Stop asked about this attempt, or it is a steer promoted behind one Stop took back. */
  cover(request: TurnRequest): void {
    if (!this.marks.has(request)) this.marks.set(request, { cancelInFlight: false, dropped: false });
  }

  /** Stop's cancel of it is in flight (true) or answered (false). */
  cancelling(request: TurnRequest, inFlight: boolean): void {
    this.cover(request);
    this.marks.get(request)!.cancelInFlight = inFlight;
  }

  /** A Stop asks the CLI to end this attempt (its cancel or interrupt goes out); `answered` ends what this returns, once. */
  asking(request: TurnRequest): StopAsk {
    this.cover(request);
    const mark = this.marks.get(request)!;
    const ask: StopAsk = { interruptOut: false };
    (mark.asks ??= new Set()).add(ask);
    return ask;
  }

  /**
   * What one Stop returned: `stopped` keeps a Stop pending for good; any
   * other answer (none: it threw) ends only its own ask. Once per ask: a
   * second call is a no-op.
   */
  answered(request: TurnRequest, ask: StopAsk, outcome: StopOutcome | undefined): void {
    const mark = this.marks.get(request);
    if (!mark?.asks?.delete(ask)) return;
    if (outcome === "stopped") mark.saidStopped = true;
  }

  /**
   * The tracker's part of what Stop `by` decided (`stopStep`) and, unless it
   * is to send the interrupt, its answer recorded: one synchronous step, so
   * no other Stop's step and no failure of the session reads it half done.
   * What Stop returns, or "interrupt" to send it; the session does the rest
   * (logs, the drop's settlement, the hard stop).
   */
  settleStop(request: TurnRequest, by: StopAsk, action: StopAction): StopOutcome | "interrupt" {
    let outcome: StopOutcome;
    switch (action.do) {
      case "interrupt":
        this.stopInterrupting(request, by);
        return "interrupt";
      case "answer":
        outcome = action.outcome;
        break;
      case "kept":
        this.stopKept(request, by);
        outcome = action.outcome !== "as-settled" ? action.outcome : this.stopFor === request ? "stopped" : "nothing-running";
        break;
      case "settle-dropped":
        if (action.parked) this.markDropped(request);
        else this.stopInterrupting(request);
        outcome = "stopped";
        break;
      case "hard-stop":
        outcome = "stopped";
        break;
      case "outlived":
        this.stopInterrupting(request);
        outcome = "stopped";
        break;
      default: {
        const unplaced: never = action;
        throw new Error(`unplaced stop action ${JSON.stringify(unplaced)}`);
      }
    }
    this.answered(request, by, outcome);
    return outcome;
  }

  /** A Stop is pending on this attempt: one asking, or one answered `stopped`. */
  stopPending(request: TurnRequest): boolean {
    const mark = this.marks.get(request);
    return (mark?.asks?.size ?? 0) > 0 || mark?.saidStopped === true;
  }

  /** The CLI died under this attempt: true when a Stop was pending on it, which it then outlived. */
  diedWith(request: TurnRequest): boolean {
    if (!this.stopPending(request)) return false;
    this.marks.get(request)!.outlived = true;
    return true;
  }

  /** Settled because the CLI dropped it. */
  markDropped(request: TurnRequest): void {
    this.cover(request);
    this.marks.get(request)!.dropped = true;
  }

  /** A drop the CLI reported ends this attempt: Stop asked about it, no cancel of it awaits an answer, and the CLI dropped it. */
  dropEndsIt(request: TurnRequest): boolean {
    const mark = this.marks.get(request);
    return mark !== undefined && !mark.cancelInFlight && this.droppedByCli(request);
  }

  /** The request Stop's interrupt went to, until its turn's result or Stop finding it kept. */
  get stopRequestedFor(): TurnRequest | null { return this.stopFor; }

  /**
   * Stop's interrupt goes to this request (`by`'s, out until its answer);
   * should it be parked at a result, one past those arrived so far is a later
   * turn's.
   */
  stopInterrupting(request: TurnRequest, by?: StopAsk): void {
    if (by) by.interruptOut = true;
    this.stopFor = request;
    this.stopPastResults = this.resultsArrived;
  }

  /** The request's turn ended (settled not run): no Stop is left for it. */
  clearStop(request: TurnRequest): void {
    if (this.stopFor === request) this.stopFor = null;
  }

  /**
   * Stop `by` found the request kept: the slot clears, unless another Stop
   * still asking has its interrupt out (it set the slot, and its answer is to
   * come) or one answered `stopped`. A Stop with only its cancel out has set
   * no slot, and keeps none.
   */
  stopKept(request: TurnRequest, by: StopAsk): void {
    const mark = this.marks.get(request);
    if (mark?.saidStopped === true) return;
    for (const ask of mark?.asks ?? []) if (ask !== by && ask.interruptOut) return;
    this.clearStop(request);
  }

  /**
   * The loop settles a result owned by `current`: whether it ends a turn Stop
   * was pressed on. A Stop on the request parked behind it, pressed once this
   * turn's result had arrived, is for that request's own turn, next, and
   * stays; but a result past those it was pressed after is a later turn's,
   * one the CLI started itself ahead of that request (the interrupt hit it),
   * so the request, when it runs, is not stopped.
   */
  stoppedAtResult(current: TurnRequest | null, parked: TurnRequest | undefined): boolean {
    const stopped = this.stopFor !== null && this.stopFor === current;
    const forParked = this.stopFor !== null && this.stopFor === parked;
    if (!forParked || this.resultsSettled >= this.stopPastResults) this.stopFor = null;
    return stopped;
  }
}

/** A request's message uuid; none for a turn no send started (the unowned-turn target). */
export function uuidOf(request: TurnRequest | null | undefined): string | undefined {
  return (request as Partial<MessageRequest> | null | undefined)?.message?.uuid;
}

/**
 * A turn the owner's Stop is about while it waits behind a turn the CLI
 * started itself: the owner's own message, or a task's turn (a task is
 * stopped on the owner's behalf), by `ReplyContext.usage.source`. Every other
 * source on the owner's key (a cron job's run, a harness turn, a heartbeat, a
 * delegate's, task-relay, restart or background turn, a summoned group's
 * message) is not the owner's to stop.
 */
export function stoppedByOwner(request: TurnRequest): boolean {
  const source = request.replyContext?.usage?.source;
  return source === "owner" || source === "task";
}

// ----- Stop, as a function of where its request stands -----

/** What the session holds when Stop is pressed. */
export interface StopEntry {
  alive: boolean;
  /** A request is parked behind a turn the CLI started itself, and it is the owner's to stop (`stoppedByOwner`). */
  ownersParked: boolean;
  /** The current turn: none, the unowned-turn target's (no send started it), or a message's. */
  current: "none" | "unowned" | "message";
  /** The current turn's result has arrived. */
  currentResultArrived: boolean;
  /** A send waits in acquireTurn for the session, and it is the owner's to stop. */
  ownersClaim: boolean;
}

/**
 * The turn Stop is about. The owner's message parked behind a turn the CLI
 * started itself (F9): Stop is about that message, and the CLI's turn is left
 * to run. Another turn parked there (a cron run, a heartbeat, a group's
 * message) is not the owner's to stop, so Stop is about the CLI's turn. The
 * owner's send waiting for the session behind an unowned turn is taken back
 * (`withdraw-claim`). Parked with no unowned-turn target for the CLI's turn,
 * or a turn whose result arrived: nothing of the owner's runs.
 */
export function stopTarget(entry: StopEntry): "nothing" | "parked" | "withdraw-claim" | "current" {
  if (!entry.alive) return "nothing";
  if (entry.ownersParked) return "parked";
  if (entry.current === "unowned" && entry.ownersClaim) return "withdraw-claim";
  if (entry.current === "none" || entry.currentResultArrived) return "nothing";
  return "current";
}

/**
 * What Stop's cancel came to: taken out of the CLI's queue, not (or never
 * asked), no answer within Stop's budget, or `lost`: the CLI went before it
 * answered (`cliWentBeforeAnswering`).
 */
export type CancelAnswer = "cancelled" | "kept" | "unanswered" | "lost";

/**
 * Each `transportError` the SDK's control requests fail with when the CLI is
 * gone, read in the bundled sdk.mjs of 0.3.357 (not observed): `query_closed`,
 * a request still pending as the query ended (`Query.cleanup`), or sent after
 * it did; `process_gone`, written to a child that was killed or had exited
 * ("Cannot write to terminated process", "Cannot write to process that exited
 * with error", "Failed to write to process stdin"); `process_not_ready`,
 * written once the child's exit (or a failed write to its stdin) cleared the
 * transport's `ready`.
 */
const QUERY_ENDING = new Set(["query_closed", "process_gone", "process_not_ready"]);

/**
 * A rejection that is the query ending, not the CLI's answer: a `transportError`
 * above, or the stream's error, the child's death (`cliDied`), that
 * `Query.cleanup` rejects every pending control request with. The CLI's own
 * refusal carries `errorClass` `control_request_failed`. An error with none
 * of these fields reads as a refusal, the side that keeps the turn running.
 */
export function cliWentBeforeAnswering(err: unknown): boolean {
  const fields = err as { transportError?: unknown } | null;
  return QUERY_ENDING.has(String(fields?.transportError)) || cliDied(err);
}

/** What Stop's interrupt came to. */
export interface InterruptAnswer {
  /** Within Stop's budget. */
  answered: boolean;
  /** Refused (rejected). */
  failed: boolean;
  /** Rejected because the CLI went before it answered (`cliWentBeforeAnswering`): not a refusal. */
  lost?: boolean;
  /** The messages the receipt says will still run (`SDKControlInterruptResponse.still_queued`). */
  stillQueued?: readonly string[];
  /** Sent in the first-command window, where a listed message's turn starts already aborted. */
  latchable: boolean;
}

/** Where the request Stop is about stands, read afresh at each step. */
export interface StopView {
  alive: boolean;
  place: "current" | "parked" | "elsewhere";
  resultArrived: boolean;
  droppedByCli: boolean;
  /** For a parked one, the CLI may be running it (`parkedMayRun`). */
  mayRun: boolean;
  /** Its mark says it was settled as dropped. */
  dropped: boolean;
  /** Its mark says the CLI died with a Stop pending (`diedWith`): the dispatch ends it stopped, and every Stop still asked answers so. */
  outlived?: boolean;
  /** Its turn already ended stopped (`ReplyContext.stopped`: its result settled so, or Stop ended it not run). */
  endedStopped?: boolean;
  uuid: string | undefined;
}

/** Stop's steps after the hand-off, each read when its answer is in. */
export type StopStep =
  | { at: "cancel-answered"; answer: CancelAnswer }
  | { at: "interrupt-answered"; answer: InterruptAnswer };

/**
 * What Stop does at a step.
 * - `answer`: Stop returns `outcome`; `log` names the line said, if any.
 * - `settle-dropped`: the CLI dropped the message, which ends the turn
 *   stopped and not run. `parked`: marked dropped first, and no interrupt was
 *   asked. Otherwise the interrupt's slot is set first (`stopInterrupting`)
 *   and the settlement clears it.
 * - `hard-stop`: the CLI did not answer in Stop's budget: the turn ends the
 *   hard way, and Stop returns `stopped`.
 * - `interrupt`: set the interrupt's slot (`stopInterrupting`), then send the
 *   soft interrupt.
 * - `kept`: the turn runs on: Stop's slot is cleared (`stopKept`: not while another Stop asking has its interrupt out, or one said `stopped`) and Stop returns `outcome`; `as-settled`, for a turn whose result has arrived: `stopped` when the slot still names the request after that (its result settles stopped), else `nothing-running`.
 * - `outlived`: the CLI went, or is going, before it answered: the
 *   interrupt's slot is set (a result already on its way settles stopped);
 *   Stop returns `stopped`, which keeps the mark pending, so the session's
 *   failure ends the turn stopped (`diedWith`), in whichever order the two
 *   reach Tomo.
 * Whatever Stop returns ends its ask on the mark (`settleStop`), in the same
 * synchronous step as the action.
 */
export type StopAction =
  | { do: "answer"; outcome: StopOutcome; log?: "kept-parked" | "interrupted" }
  | { do: "settle-dropped"; parked: boolean }
  | { do: "hard-stop" }
  | { do: "interrupt" }
  | { do: "kept"; outcome: StopOutcome | "as-settled"; why: "refused" | "survived" | "lost" }
  | { do: "outlived" };

/** An interrupt is asked once, after the cancel. */
export type StopActionAfterInterrupt = Exclude<StopAction, { do: "interrupt" }>;

/**
 * The CLI went before answering a Stop pending on this request: the request
 * ends stopped when its session's failure reaches it (`StopView.outlived`
 * says it already did), or still will: the session reads it as alive, the
 * request is still in its place, and no result for it came first. A session
 * Tomo closed reads as not alive before its query ends.
 */
function outlives(view: StopView): boolean {
  return view.outlived === true || (view.alive && view.place !== "elsewhere" && !view.resultArrived);
}

/**
 * Stop on a request whose message left Tomo's own queue. After the cancel: a
 * request parked behind a CLI turn still running gets no interrupt, which
 * would end that turn and leave the message to run (observed, F9); once that
 * turn's result has arrived, the CLI may be running the request's own turn,
 * and the interrupt goes to it as to any turn of its own. After the
 * interrupt: a message its receipt lists survives it, outside the
 * first-command window.
 */
export function stopStep(view: StopView, step: Extract<StopStep, { at: "cancel-answered" }>): StopAction;
export function stopStep(view: StopView, step: Extract<StopStep, { at: "interrupt-answered" }>): StopActionAfterInterrupt;
export function stopStep(view: StopView, step: StopStep): StopAction {
  switch (step.at) {
    case "cancel-answered": return afterCancel(view, step.answer);
    case "interrupt-answered": return afterInterrupt(view, step.answer);
    default: {
      const unplaced: never = step;
      throw new Error(`unplaced stop step ${JSON.stringify(unplaced)}`);
    }
  }
}

function afterCancel(view: StopView, answer: CancelAnswer): StopAction {
  if (answer === "cancelled") return { do: "answer", outcome: "stopped" };
  if (view.outlived) return { do: "outlived" };
  if (answer === "lost") return outlives(view) ? { do: "outlived" } : { do: "answer", outcome: "nothing-running" };
  if (view.alive && view.place === "parked" && !view.mayRun) {
    if (view.droppedByCli) return { do: "settle-dropped", parked: true };
    if (answer === "unanswered") return { do: "hard-stop" };
    return { do: "answer", outcome: "still-running", log: "kept-parked" };
  }
  // The cancel's answer may have come after the turn ended.
  if (!view.alive || view.place === "elsewhere" || view.resultArrived) return { do: "answer", outcome: "nothing-running" };
  // The CLI may have said it dropped the message before the cancel answered false, or before Stop was pressed.
  if (view.droppedByCli) return { do: "settle-dropped", parked: false };
  return { do: "interrupt" };
}

function afterInterrupt(view: StopView, answer: InterruptAnswer): StopActionAfterInterrupt {
  if (view.dropped) return { do: "answer", outcome: "stopped" };
  // Whatever its answer says, read after the death: the attempt already ended stopped.
  if (view.outlived) return { do: "outlived" };
  if (!answer.answered) {
    // A result that arrived meanwhile ended the turn, settled as stopped:
    // failing it now, and closing the session, would throw away a finished reply.
    return view.place !== "elsewhere" && !view.resultArrived ? { do: "hard-stop" } : { do: "answer", outcome: "stopped" };
  }
  if (answer.lost) {
    if (outlives(view)) return { do: "outlived" };
    // The turn ended while the interrupt was asked, its result settled
    // stopped (Stop's slot), and the CLI then went before it answered: so
    // it is, as the owner is told. Otherwise, alive, the same reading;
    // gone, Tomo closed the session (its own close ends the query, and fails
    // the turn first): nothing is left to stop.
    if (view.endedStopped || view.alive) return { do: "answer", outcome: "stopped" };
    return { do: "kept", outcome: "nothing-running", why: "lost" };
  }
  // The turn already ended stopped, by whatever path (its result settled
  // under Stop's slot, Stop ended it not run, the dispatch ended it
  // stopped), and consumers have read that: a refusal or a receipt listing
  // the message, read after, cannot take it back, and nothing of the turn
  // will still run. Stop says what was recorded.
  if (view.endedStopped) return { do: "answer", outcome: "stopped" };
  const listed = view.uuid !== undefined && answer.stillQueued?.includes(view.uuid) === true;
  const survived = !answer.latchable && listed;
  // Its result has arrived, so the turn is over whatever the CLI says of the
  // interrupt: it ends as the result settles, which the slot decides once
  // this Stop's part is taken out of it (`as-settled`), never `still-running`.
  if (view.resultArrived && (answer.failed || survived)) return { do: "kept", outcome: "as-settled", why: answer.failed ? "refused" : "survived" };
  // Refused, and the CLI keeps running the turn; nothing is left once the session is gone.
  if (answer.failed) return { do: "kept", outcome: view.alive ? "still-running" : "nothing-running", why: "refused" };
  if (survived) return { do: "kept", outcome: "still-running", why: "survived" };
  return { do: "answer", outcome: "stopped", log: "interrupted" };
}
