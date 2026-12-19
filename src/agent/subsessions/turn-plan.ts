/**
 * A task's turn as the service plans and tracks it: what is planned
 * (PlannedTurn), what the turn in flight carries (TurnInFlight), and what the
 * task did since its turn began (TurnTally). Per-turn state lives on these,
 * never in a new collection keyed by task.
 */
import {
  compactInstructions,
  formatContinueEvent,
  formatLostAnswerNote,
  formatPostCompactReminder,
  formatNewInputNote,
  formatRedeliveryNote,
  formatResumeEvent,
  formatStartEvent,
} from "./prompt.js";
import { isOwnerInput, isOwnerMessageInput } from "./record-helpers.js";
import { lastInputSeq, TERMINAL_STATUSES, type SubsessionRecord } from "./types.js";

/** A turn whose result could not be written: how soon the task gets its next turn. */
export const SETTLE_RETRY_MS = 60_000;

/**
 * What the service keeps about a task's turn in flight. One object per turn,
 * set when the driver starts the turn and dropped in its `finally`: nothing
 * of a turn outlives it (invariant S8). A call that arrives with no driver
 * turn running (a background turn) finds none.
 */
export interface TurnInFlight {
  /** Which turn it is: two turns that carry the same seq still differ. */
  serial: number;
  /** The highest input seq the turn carries (0: none). */
  through: number;
  /** The turn is a retry (PlannedTurn.retry). */
  retry: boolean;
  /** An interrupt may stop it (not a compact). */
  interruptible: boolean;
  /** An interrupt stopped it, or is stopping it (see TaskTurnOutcome.interrupted). */
  interrupted: boolean;
  /** The message notes the turn already wrote or matched (see handToMain). */
  notesUsed: Set<string>;
  /** The panel answers the turn has already matched as repeats, by their time (see keepInPanel). */
  panelRepeatsUsed: Set<number>;
}

/**
 * What a task did since its turn began, read when the turn is settled
 * (afterTurn). Dropped when the driver starts a turn and when it settles
 * one. Unlike TurnInFlight it is kept by task, not by turn: the task's tools
 * also add to it in a background turn, and the next driver turn starts clean.
 */
export interface TurnTally {
  /** Tool calls seen. */
  tools: number;
  /** The plan, the checkpoint or an update changed. */
  progressChanged: boolean;
  /** It spoke outward (reply / notify / ask / finish). */
  spoke: boolean;
  /**
   * Messages it sent that could not be delivered, by their text: the turn's
   * result keeps the inputs it carried (a completed turn whose answer was
   * lost is not an answered turn). Only a later send of the SAME text clears
   * one: a send of anything else answers something else, and leaves the lost
   * one lost.
   */
  undelivered: Set<string>;
}

export interface PlannedTurn {
  kind: "compact" | "wake" | "continue";
  prompt: string;
  /**
   * The highest input seq this turn carries (0: none). Held in memory only:
   * the inputs stay on the record until the write that records this turn's
   * result removes them.
   */
  throughSeq: number;
  /** Carries the post-compact reminder: does not count as progress or as no progress. */
  afterCompact: boolean;
  /** The task's count of SDK auto-compactions in this process when it was planned (autoCompacts). */
  autoCompactsSeen?: number;
  /**
   * Carries the owner's own words (a message to the task, or theirs attached
   * to a relay), by each input's stored origin: text the task wrote but did
   * not send goes to them as its answer (fallback send).
   */
  fromOwner: boolean;
  /**
   * Carries a message the owner wrote to the task itself (/s, a reply, the
   * panel): a turn that says nothing at all keeps it for the next turn. Words
   * of theirs passed on in a relay ("keep going") may need no answer.
   */
  ownerMessage: boolean;
  resume: boolean;
  /**
   * Runs again what an earlier turn may have done (inputs that may have been
   * seen, or a resume after a cut-short turn): what it hands the main
   * session may repeat what that turn handed over.
   */
  retry?: boolean;
  start: boolean;
  /**
   * A cloud task's turn with nothing new to send (what it carries already
   * reached the remote session): the backend picks the remote work up and
   * sends nothing.
   */
  resumeOnly?: boolean;
  /** A cloud task: the newest owner input seq that approves a budget raise in this turn. */
  approvalSeq?: number;
}

/** The `/compact` turn: the prompt goes as is, carries no input and wakes nothing. */
function compactTurn(record: Readonly<SubsessionRecord>): PlannedTurn {
  return { kind: "compact", prompt: `/compact ${compactInstructions(record)}`, throughSeq: 0, afterCompact: false, fromOwner: false, ownerMessage: false, resume: false, start: false };
}

interface PlanningContext {
  now: Date;
  compactRequested: boolean;
  autoCompactsSeen?: number;
  continueOwed: boolean;
  unsavedSeen?: number;
  lostAnswer?: readonly string[];
  lastTurnFailed: boolean;
}

export function planNextTurn(record: Readonly<SubsessionRecord>, context: Readonly<PlanningContext>): PlannedTurn | undefined {
  if (record.status === "queued" || TERMINAL_STATUSES.has(record.status)) return;
  // An explicit compact can run alone, even while waiting. An automatic one
  // only precedes a turn the task already has.
  if (context.compactRequested) return compactTurn(record);
  if (record.status === "waiting") return;

  const inputs = record.pendingInput;
  const throughSeq = lastInputSeq(record);
  const active = record.status === "active";
  const held = record.heldThrough ?? 0;
  if (!active && throughSeq <= held) return;
  const start = active && !record.startDelivered;
  const resume = active && record.resumeNeeded;
  const kind = start || resume || inputs.length > 0 ? "wake" : "continue";
  if (kind === "continue" && !(active && context.continueOwed)) return;
  if (record.compactPending) return compactTurn(record);

  const { now, autoCompactsSeen, lostAnswer } = context;
  const afterCompact = record.postCompactReminder || autoCompactsSeen !== undefined;
  const parts: string[] = [];
  if (afterCompact) parts.push(formatPostCompactReminder(record, now));
  const common = {
    kind, throughSeq, start, resume, afterCompact,
    ...(autoCompactsSeen !== undefined ? { autoCompactsSeen } : {}),
  } as const;
  const retry = resume || context.lastTurnFailed;

  if (record.backend === "managed") {
    // A restart picks up the remote session. Only send what it has not received.
    const remote = record.remote;
    const fresh = inputs.filter((i) => i.seq > (remote?.deliveredThrough ?? 0));
    if (start && !remote?.startSent) parts.push(formatStartEvent(record, now));
    parts.push(...fresh.map((i) => i.text));
    if (lostAnswer && fresh.length < inputs.length) parts.push(formatLostAnswerNote(lostAnswer, now));
    if (kind === "continue") parts.push(formatContinueEvent(now));

    // An earlier go-ahead cannot raise the cap twice. A delayed relay can
    // arrive after the budget notice even though the owner spoke before it.
    const ownerInputs = fresh.filter((i) => i.seq > held && isOwnerInput(i));
    const toldAt = remote?.budgetToldAt;
    const approval = toldAt === undefined ? undefined : ownerInputs.filter((i) => (i.saidAt ?? toldAt) >= toldAt).at(-1);
    return {
      ...common, prompt: parts.join("\n\n"), retry,
      fromOwner: ownerInputs.length > 0, ownerMessage: ownerInputs.some(isOwnerMessageInput),
      ...(approval ? { approvalSeq: approval.seq } : {}),
      resumeOnly: kind === "wake" && parts.length === 0,
    };
  }

  // A first turn cut short needs both the original brief and the resume warning.
  if (start) parts.push(formatStartEvent(record, now));
  if (resume) parts.push(formatResumeEvent(record, now));
  const seenThrough = Math.max(record.seenThrough, context.unsavedSeen ?? 0);
  const seen = inputs.filter((i) => i.seq <= seenThrough).length;
  if (seen) parts.push(formatRedeliveryNote(seen, now));
  for (const [index, input] of inputs.entries()) {
    if (seen && index === seen) parts.push(formatNewInputNote(now));
    parts.push(input.text);
  }
  if (lostAnswer && seen) parts.push(formatLostAnswerNote(lostAnswer, now));
  if (kind === "continue") parts.push(formatContinueEvent(now));
  return {
    ...common, prompt: parts.join("\n\n"), retry: retry || seen > 0,
    fromOwner: inputs.some(isOwnerInput), ownerMessage: inputs.some(isOwnerMessageInput),
  };
}
