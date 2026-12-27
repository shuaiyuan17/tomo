import type { TaskBackend } from "./backend.js";
import { classifyFailure, failureDetail } from "./failure.js";
import type { TaskTurnOutcome } from "./service-types.js";
import type { PlannedTurn, TurnTally } from "./turn-plan.js";
import type { SubsessionCompaction, SubsessionRecord } from "./types.js";

export const MAX_FAIL_STREAK = 2;

/** A completed turn can acknowledge the brief and still owe the owner an answer. */
export function turnResult(
  turn: Readonly<PlannedTurn>,
  outcome: Readonly<TaskTurnOutcome>,
  failedTexts: readonly string[],
  autoCompacts: number | undefined,
) {
  const lost = outcome.answerUndelivered === true || (failedTexts.length > 0 && turn.throughSeq > 0);
  const compactedAgain = autoCompacts !== undefined && autoCompacts !== turn.autoCompactsSeen;
  return {
    turn,
    outcome,
    lost,
    keep: !outcome.ok || lost,
    autoCompacts,
    reminderAnswered: outcome.ok && turn.afterCompact && !compactedAgain,
  };
}

export type TurnResult = ReturnType<typeof turnResult>;

/** Read the record inside store.update. New input may have arrived since planning. */
export function settleTurn(record: Readonly<SubsessionRecord>, result: TurnResult, now: number) {
  const { turn, outcome, keep, reminderAnswered, autoCompacts } = result;
  const { throughSeq } = turn;
  let { pendingInput, seenThrough, heldThrough, failStreak, lastFailure } = record;
  let held: string[] = [];

  if (!keep) {
    pendingInput = pendingInput.filter((i) => i.seq > throughSeq);
    failStreak = 0;
    lastFailure = undefined;
  } else {
    seenThrough = Math.max(seenThrough, throughSeq);
    // An interrupt to take newer input replays the old input without counting a failure.
    if (!outcome.interrupted) {
      failStreak++;
      if (outcome.ok) {
        lastFailure = { at: now, category: "answer_undelivered", detail: "its answer to the owner could not be delivered" };
      } else if (!outcome.stopped) {
        const failure = classifyFailure(outcome.failure);
        const detail = failureDetail(outcome.failure);
        lastFailure = { at: now, ...failure, ...(detail ? { detail } : {}) };
        // Retrying a refused conversation would bill the owner again.
        if (failure.refused) failStreak = Math.max(failStreak, MAX_FAIL_STREAK);
      }
      if (record.status === "finished" && (outcome.stopped || failStreak >= MAX_FAIL_STREAK)) {
        // Hand over only the failed batch. Newer input still gets its own turn.
        held = pendingInput.filter((i) => i.seq <= throughSeq).map((i) => (i.words ?? i.text).trim());
        heldThrough = Math.max(heldThrough ?? 0, throughSeq);
        failStreak = 0;
      }
    }
  }

  // A completed wait holds even later notes. Recovery must not wake it before the owner answers.
  if (record.status === "waiting" && record.waitingOn === "owner" && (keep || pendingInput.length > 0)) {
    heldThrough = Math.max(heldThrough ?? 0, pendingInput.at(-1)?.seq ?? 0);
  }
  const changes = {
    pendingInput, seenThrough, heldThrough, failStreak, lastFailure,
    interruptStreak: outcome.ok ? 0 : record.interruptStreak,
    // Any completed turn, not only one planned as the start: a finished task's
    // answer turn after a first turn cut short completes on a conversation that
    // holds the brief, and recovery reads an unset mark as a wait cut short.
    startDelivered: record.startDelivered || outcome.ok,
    resumeNeeded: record.resumeNeeded && !(outcome.ok && turn.resume),
    postCompactReminder: !reminderAnswered && (record.postCompactReminder || autoCompacts !== undefined),
  };
  return { changes, held };
}

/** A turn carrying the post-compact reminder neither advances nor resets the streak. */
export function turnProgress(turn: Readonly<PlannedTurn>, tally: Readonly<TurnTally> | undefined): boolean | undefined {
  if (turn.afterCompact) return undefined;
  return (tally?.tools ?? 0) > 0 || tally?.progressChanged === true;
}

export function compactResult(
  at: number,
  ok: boolean,
  lastContextTokens: number | undefined,
  usage: ReturnType<TaskBackend["contextUsage"]>,
  asked: { before?: number; reason?: string } | undefined,
): SubsessionCompaction {
  const before = asked ? asked.before : lastContextTokens;
  // An unchanged reading is still the previous turn's. Estimates cannot confirm a reduction.
  const after = ok && usage && !usage.estimated && (before === undefined || usage.used < before) ? usage.used : undefined;
  return {
    at, by: asked ? "main" : "limit", ok,
    ...(before !== undefined ? { before } : {}),
    ...(after !== undefined ? { after } : {}),
    ...(asked?.reason ? { reason: asked.reason } : {}),
  };
}
