import {
  QUERY_TIMEOUT_ERROR_PREFIX, SdkResultError, SharedPromptUnavailableError, SteerDeclinedError, StopOutlivedError, TurnInterruptedError, saysCliGone,
} from "./sdk-result.js";
import { createTurnAttempt, type SettledTurnAttempt } from "./folded-steer.js";
import { AttemptToolCalls, retryNote } from "./retry-note.js";
import type { SentPrompt } from "./context-view.js";
import type { RunWithRetryRequest } from "./turn-runner.js";
import type { TurnRequest } from "./turn-request.js";
import type { RuntimeSession } from "../runtime/session.js";

/**
 * The attempts of one dispatched turn (LiveSessionManager.dispatchTurn):
 * the first, and at most one R1 retry (docs/turn-dispatch-invariants.md).
 * Three levels of state, each declared where it lives: the dispatch's token
 * (why the turn was ended on purpose), the request across its attempts
 * (`RequestDispatch`), and one attempt (`Attempt`). An attempt ends in one
 * `AttemptOutcome`; the manager decides what it means in one place.
 */

/**
 * One dispatched turn's mark, read at its next step: why it was ended on
 * purpose, never to be retried. `rewound`: /rewind or /new (`onRewound`);
 * `stopped`: stopTurnsForGood (the turn ends stopped).
 */
export type DispatchToken = { interrupted: false | "rewound" | "stopped" };

/**
 * Lifecycle failures a reset-and-retry can fix ("No conversation found", the
 * child gone). Narrow: a retry sends the whole turn again, and its tools may
 * run twice; the retry's note (retry-note.ts) tells the model which calls the
 * dead attempt started and which finished, and cannot do more.
 * The child is gone however it died (`saysCliGone`). A
 * close Tomo makes itself fails the turn first, with its own error
 * (`LiveSession.close`, `interrupt`, `timeoutTurn`), so the child's death that
 * follows reaches no request.
 */
function isRecoverableSessionError(errMsg: string): boolean {
  return errMsg.includes("No conversation found") || saysCliGone(errMsg);
}

/**
 * How one attempt ended. The first three are answers (the send or steer
 * resolved); the rest are what its failure was. Closed: a new ending is added
 * here, where the manager's switch has to place it.
 */
export type AttemptOutcome =
  /** The turn ran and answered: its bookkeeping is done. */
  | { kind: "replied"; response: string }
  /** A steer merged into another request's turn, which answers for it. */
  | { kind: "merged"; response: string }
  /** Stop took it back before any of it ran (P1): nothing recorded. */
  | { kind: "not-run"; response: string }
  /** Its session was built after shutdown began, before it sent anything (X1). */
  | { kind: "shutdown-at-build" }
  /** The retry's session cannot take the request: another account the monitor would not keep it on, or a group's turn on the full prompt. `error`: the first attempt's, raised. */
  | { kind: "not-retried"; error: unknown; why: "account-not-moved" | "full-prompt" }
  /** A steer the session must not take (ST3): the caller re-queues it. */
  | { kind: "declined"; error: SteerDeclinedError }
  /** Refused before anything reached the model: the caller answers it. */
  | { kind: "shared-prompt-unavailable"; error: SharedPromptUnavailableError }
  /** Ended on purpose (I1, I2): by its token's mark, or a TurnInterruptedError. `raised`: what the dispatch throws. */
  | { kind: "interrupted"; error: unknown; raised: TurnInterruptedError }
  /** Its CLI died with the owner's Stop pending on it (`StopOutlivedError`, P2): ended stopped, never retried. */
  | { kind: "stop-outlived"; error: StopOutlivedError }
  /** The turn ended on its own with an error result (R2): never retried. */
  | { kind: "error-result"; error: SdkResultError }
  /** Its session closed by stop() (X1). */
  | { kind: "closed-by-shutdown"; error: unknown }
  /** The inactivity timeout (R4). */
  | { kind: "timed-out"; error: unknown }
  /** A session error R1 may retry; `quota`: an exhausted account with another to move to. */
  | { kind: "session-error"; error: unknown; message: string; quota: boolean }
  /** Anything else: rethrown as is. */
  | { kind: "thrown"; error: unknown };

/** The outcome R1 may retry. */
export type SessionErrorOutcome = Extract<AttemptOutcome, { kind: "session-error" }>;

/**
 * What a retry that was sent died of, for the steers merged into it (R3):
 * they are told it failed, with this. None for an answer, for the two
 * endings that come before anything is sent, and for a retry that ended
 * stopped (P2): the steers merged into it went with it, as with any turn the
 * owner's Stop reached.
 */
export function retryDiedWith(outcome: AttemptOutcome): Error | undefined {
  switch (outcome.kind) {
    case "replied":
    case "merged":
    case "not-run":
    case "shutdown-at-build":
    case "not-retried":
    case "stop-outlived":
      return undefined;
    case "declined":
    case "shared-prompt-unavailable":
    case "interrupted":
    case "error-result":
    case "closed-by-shutdown":
    case "timed-out":
    case "session-error":
    case "thrown":
      return outcome.error instanceof Error ? outcome.error : new Error(String(outcome.error));
    default: {
      const unplaced: never = outcome;
      throw new Error(`unplaced attempt outcome ${JSON.stringify(unplaced)}`);
    }
  }
}

/**
 * Whether a first attempt's session error gets a retry at all, decided before
 * any is built (R1, R2, R3): a steer the CLI folded into a turn whose retry
 * holds it is answered there (`merge-into-retry`), and one folded into a turn
 * that ended stopped as its CLI died (P2) is merged into it, as into any
 * turn the owner stopped (`merge-into-stopped`); a folded steer whose turn
 * went neither way, once shutdown began, ends as X1 ends a session error
 * (`shutdown`): it follows its turn first, as that turn's ending decides
 * between the two; nothing is retried once a block shipped (`shipped`); else
 * `retry`. The retry's own endings, from its
 * build on, are attempt outcomes.
 */
export type RetryDecision = "merge-into-retry" | "merge-into-stopped" | "shutdown" | "shipped" | "retry";

/** What classifying a failed attempt reads besides the error. */
export interface ClassifyFacts {
  /** Which attempt: the retry keeps a few rules of its own (below). */
  retry: boolean;
  /** The dispatch's token was marked (/rewind, /new, a stopped task). */
  interrupted: boolean;
  /** The manager's stop() began. */
  stopping: boolean;
  /** The first attempt failed on an exhausted account another can take (only a first attempt asks). */
  quotaRetry: boolean;
}

/**
 * A failed attempt's outcome, in the order its checks apply. The retry's own
 * rules: a token's mark always raises a fresh TurnInterruptedError; an error
 * result is a session error for no reason (a resume finding no conversation
 * there is rethrown), except its timeout text, read on any error.
 */
export function classifyAttemptError(err: unknown, facts: ClassifyFacts): AttemptOutcome {
  if (err instanceof SteerDeclinedError) return { kind: "declined", error: err };
  // Ended on purpose: whatever it failed with ("Session is closed" from a
  // send that had not yet claimed the session included), it is interrupted.
  if (err instanceof TurnInterruptedError && !(facts.retry && facts.interrupted)) return { kind: "interrupted", error: err, raised: err };
  if (facts.interrupted) return { kind: "interrupted", error: err, raised: new TurnInterruptedError() };
  if (err instanceof SharedPromptUnavailableError) return { kind: "shared-prompt-unavailable", error: err };
  // Before shutdown's rules, as a stopped task's turn is (I2): the owner asked for this ending.
  if (err instanceof StopOutlivedError) return { kind: "stop-outlived", error: err };
  const resumeMissing = !facts.retry && err instanceof SdkResultError && err.isResumeMissing;
  if (err instanceof SdkResultError && !resumeMissing && !facts.quotaRetry) {
    return facts.retry && err.message.includes(QUERY_TIMEOUT_ERROR_PREFIX) ? { kind: "timed-out", error: err } : { kind: "error-result", error: err };
  }
  // A missing-conversation result reaches here only with every error saying
  // so (isResumeMissing); it gets the phrase the retry path matches on.
  const message = resumeMissing ? "No conversation found" : err instanceof Error ? err.message : "";
  if (facts.stopping && message.includes("closed")) return { kind: "closed-by-shutdown", error: err };
  if (message.includes(QUERY_TIMEOUT_ERROR_PREFIX)) return { kind: "timed-out", error: err };
  if (facts.quotaRetry || isRecoverableSessionError(message)) return { kind: "session-error", error: err, message, quota: facts.quotaRetry };
  return { kind: "thrown", error: err };
}

/** A fold the CLI reported for a steered request (TurnRequest.onFolded): the turn it joined, and its uuid. */
export type FoldInto = Parameters<NonNullable<TurnRequest["onFolded"]>>[0];

/**
 * One request's dispatch across its attempts: what is true of the request
 * whichever attempt runs (hand-offs counted, sink calls counted, a fold).
 * Per-attempt facts live on `Attempt`, never here.
 */
export class RequestDispatch {
  /** Attempts in which the SDK took the prompt. */
  handOffs = 0;
  /**
   * Calls to the sink's onBlock over the whole request: onBlockRetract's
   * `seq` counts them, while each session counts its own from zero.
   */
  blockCalls = 0;
  /** The CLI folded this steer into another request's turn (R3). */
  fold: FoldInto | undefined;
  /** Told to steers the CLI folds into this turn: whether its failure reaches the chat (as LiveSession decides it for merged steers). */
  readonly ownerShowsFailure: boolean;
  /** The sink, counting its calls. */
  readonly onBlock: RunWithRetryRequest["onBlock"];
  private readonly attempts: Attempt[] = [];

  constructor(readonly req: RunWithRetryRequest, readonly token: DispatchToken, private readonly promptHandedOff: (sent?: SentPrompt) => void) {
    this.ownerShowsFailure = req.replyContext?.interactive === true && !req.silentDelivery;
    this.onBlock = req.onBlock && (async (block: string, outgoing?: string, at?: number): Promise<void> => {
      this.blockCalls++;
      await req.onBlock!(block, outgoing, at);
    });
  }

  /** The dispatch's token was marked: the turn ends at its next step. */
  abandoned = (): boolean => this.token.interrupted !== false;

  /** The SDK took this attempt's prompt. */
  onPromptHandedOff = (sent?: SentPrompt): void => {
    this.handOffs++;
    this.promptHandedOff(sent);
  };

  onFolded: TurnRequest["onFolded"] = (fold) => {
    this.fold = fold;
    this.req.onFolded?.();
  };

  /** The next attempt: the first (as the request was sent) or the R1 retry (always a turn of its own). */
  begin(): Attempt {
    const earlier = this.attempts.at(-1);
    const attempt = new Attempt(this, earlier, earlier ? false : this.req.steer === true);
    this.attempts.push(attempt);
    return attempt;
  }

  /** The dispatch is over: no attempt is retried after this, and a retry that ran, ended. */
  close(): void {
    for (const attempt of this.attempts) attempt.folds.close();
  }
}

/** One attempt at the request: what the first and the retry differ in is only this data. */
export class Attempt {
  /** The turn as steers the CLI folds into it see it (TurnRequest.attempt); settled by the dispatch. */
  readonly folds: SettledTurnAttempt;
  /** Hand-offs by the attempts before this one. */
  readonly handOffsBefore: number;
  /** Sink calls by the attempts before this one: this attempt's onBlockRetract `seq` is shifted past them. */
  readonly blockCallsBefore: number;
  /** The session this attempt runs on: the last one it was handed (a failure getting the next leaves the one before). */
  session: RuntimeSession | undefined;
  /** Handed to its session (runAttempt): only a retry that was sent can die with steers merged into it. */
  sent = false;
  /** Stop ended this attempt with nothing of it run (TurnRequest.onNotRun). */
  ranNothing = false;
  /** The tool calls its session's stream showed this attempt start, and the results seen for them (TurnRequest.toolCalls). */
  readonly toolCalls = new AttemptToolCalls();
  /** The first attempt's account routing: re-checks made, the account's rejections when sent, its unwritten planned id. */
  profileRechecks = 0;
  rejectionsAtSend = 0;
  firstPlannedId: string | undefined;

  constructor(private readonly dispatch: RequestDispatch, readonly earlier: Attempt | undefined, readonly steer: boolean) {
    this.folds = createTurnAttempt(dispatch.ownerShowsFailure);
    this.handOffsBefore = dispatch.handOffs;
    this.blockCallsBefore = dispatch.blockCalls;
  }

  get retry(): boolean { return this.earlier !== undefined; }

  /**
   * The note ahead of this attempt's prompt (retry-note.ts): every earlier
   * attempt of the request died before it, so the tool calls they started
   * are listed, oldest first; none for a first attempt, or when no earlier
   * attempt started one.
   */
  retryNote(): string | undefined {
    const dead: AttemptToolCalls[] = [];
    for (let a = this.earlier; a; a = a.earlier) dead.unshift(a.toolCalls);
    return retryNote(dead);
  }

  /** The attempt's sink retraction, its `seq` shifted past the attempts before it. */
  onBlockRetract(): RunWithRetryRequest["onBlockRetract"] {
    const retract = this.dispatch.req.onBlockRetract;
    const before = this.blockCallsBefore;
    if (!retract || !this.retry) return retract;
    return (block: string, outgoing: string, seq: number) => retract(block, outgoing, seq + before);
  }

  /**
   * Stop's "nothing ran" (P1): this attempt publishes no stats. The request
   * ran nothing (`ReplyContext.notRun`) only if no attempt before it was
   * handed off either: the R1 retry's prompt taken back after the first
   * attempt's tools ran is stopped, not not run, or cron would hide a partly
   * run job.
   */
  onNotRun = (): void => {
    this.ranNothing = true;
    const replyContext = this.dispatch.req.replyContext;
    if (this.handOffsBefore === 0 && replyContext) replyContext.notRun = true;
  };

  /** Whether the attempt's turn happened, for its bookkeeping: not when Stop ended it before any of it ran. */
  ran = (): boolean => !this.ranNothing && (this.dispatch.handOffs > this.handOffsBefore || this.dispatch.req.replyContext?.stopped !== true);
}
