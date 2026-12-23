/**
 * How one turn ended, as `TurnRunner.runTurn` tells whoever started it.
 *
 * `end` is the one way out the turn took. The three facts beside it are true
 * or false whatever that way was: a turn the owner stopped can still have
 * said something, and one cut short by shutdown can have failed first.
 */
export type TurnEndKind =
  /** Reached its result and its reply is in the chat (block by block, or in one send). */
  | "delivered"
  /** Reached its result and had nothing to say (NO_REPLY, or an empty reply: see `empty`). */
  | "silent"
  /** Reached its result; this turn's delivery keeps its text out of the chat on purpose. */
  | "suppressed"
  /** Went into a turn already running, which answers for it. */
  | "merged"
  /** Never reached the model, shutdown having begun: its input is owed a turn after the restart. */
  | "refused-shutdown"
  /** Never reached the model, no session with the shared prompt being free in time: its input waits. */
  | "refused-shared-prompt"
  /** Ended on purpose by /rewind or /new, whose own reply tells the owner. */
  | "interrupted"
  /** The model's result was an error, or the turn threw. */
  | "failed";

export interface TurnOutcome {
  end: TurnEndKind;
  /** The model returned nothing at all: silent like a NO_REPLY, but not a success (cron records "empty"). */
  empty: boolean;
  /** The owner's Stop ended it early, on a clean result: not finished, and never `ok` to a scheduler. */
  stopped: boolean;
  /** Shutdown cut it short after the model had the prompt: it may or may not have acted, and is never re-run. */
  cutShort: boolean;
}

/** Did the turn reach the model's result, and was that result not an error? What `runTurn` used to return as `true`. */
export function turnRan(outcome: TurnOutcome): boolean {
  switch (outcome.end) {
    case "delivered": case "silent": case "suppressed": case "merged": return true;
    case "refused-shutdown": case "refused-shared-prompt": case "interrupted": case "failed": return false;
  }
}
