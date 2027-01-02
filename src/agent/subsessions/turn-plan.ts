/** A task's turn as planned (PlannedTurn), in flight (TurnInFlight) and tallied (TurnTally); per-turn state lives here, never in a new per-task map. */
import {
  compactInstructions,
  formatContinueEvent,
  formatLostAnswerNote,
  formatMidTurnInputNote,
  formatPostCompactReminder,
  formatNewInputNote,
  formatRedeliveryNote,
  formatResumeEvent,
  formatStartEvent,
} from "./prompt.js";
import { isOwnerInput, isOwnerMessageInput } from "./record-helpers.js";
import { lastInputSeq, TERMINAL_STATUSES, type SubsessionRecord } from "./types.js";
import { markNonce } from "../../tomo-event.js";

/** A turn whose result could not be written: how soon the task gets its next turn. */
export const SETTLE_RETRY_MS = 60_000;

/** The task's turn in flight: set when the driver starts it, dropped in its `finally` (invariant S8); background turns find none. */
export interface TurnInFlight {
  /** Which turn it is: two turns that carry the same seq still differ. */
  serial: number;
  /** The highest input seq the turn carries (0: none); raised when input joins it mid-turn (takeMidTurnInput). */
  through: number;
  /** Input that joined mid-turn carries the owner's own words / a message they wrote to the task (PlannedTurn.fromOwner, .ownerMessage). */
  joinedFromOwner?: boolean;
  joinedOwnerMessage?: boolean;
  /** The first seq that must not join (an answer to the task's question: it is an approval, which only a turn's own prompt carries). */
  joinsBefore?: number;
  /** Its backend turn returned and what it carries is settled: nothing joins it any more, though it stays in flight until settled. */
  closed?: boolean;
  /** The task was finished when the turn began (answering a message sent after its report). */
  startedFinished?: boolean;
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
 * What a task did since its turn began, read at afterTurn and reset at each
 * start and settle. Kept by task, not turn: its tools add to it in background turns too.
 */
export interface TurnTally {
  /** Tool calls seen. */
  tools: number;
  /** The plan, the checkpoint or an update changed. */
  progressChanged: boolean;
  /** It spoke outward (reply / notify / ask / finish). */
  spoke: boolean;
  /** Undelivered sends by text: the turn keeps its inputs. Only a later send of the same text clears one. */
  undelivered: Set<string>;
}

export interface PlannedTurn {
  kind: "compact" | "wake" | "continue";
  prompt: string;
  /** The highest input seq carried (0: none), in memory only until the result write removes them. */
  throughSeq: number;
  /** Carries the post-compact reminder: does not count as progress or as no progress. */
  afterCompact: boolean;
  /** The task's count of SDK auto-compactions in this process when it was planned (autoCompacts). */
  autoCompactsSeen?: number;
  /** Carries the owner's own words (by stored origin): unsent text goes to them as the fallback answer. */
  fromOwner: boolean;
  /** Carries a message the owner wrote to the task itself: a silent turn keeps it for the next (a relayed word may need no answer). */
  ownerMessage: boolean;
  resume: boolean;
  /** Repeats what an earlier turn may have done: what it hands over may repeat that turn's. */
  retry?: boolean;
  start: boolean;
  /** A cloud turn with nothing new to send: the backend picks up the remote work. */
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
  /** The title of the project that owns the task, for its start message. */
  project?: string;
}

/** What every planned turn says whatever its backend: what it is, what it carries, whether it follows a compaction. */
type TurnBasics = Pick<PlannedTurn, "kind" | "throughSeq" | "start" | "resume" | "afterCompact" | "autoCompactsSeen">;

export function planNextTurn(record: Readonly<SubsessionRecord>, context: Readonly<PlanningContext>): PlannedTurn | undefined {
  if (record.status === "queued" || TERMINAL_STATUSES.has(record.status)) return;
  // An explicit compact can run alone, even while waiting. An automatic one
  // only precedes a turn the task already has.
  if (context.compactRequested) return compactTurn(record);
  if (record.status === "waiting") return;

  const throughSeq = lastInputSeq(record);
  const active = record.status === "active";
  const held = record.heldThrough ?? 0;
  if (!active && throughSeq <= held) return;
  const start = active && !record.startDelivered;
  const resume = active && record.resumeNeeded;
  const kind = start || resume || record.pendingInput.length > 0 ? "wake" : "continue";
  if (kind === "continue" && !(active && context.continueOwed)) return;
  if (record.compactPending) return compactTurn(record);

  const { now, autoCompactsSeen } = context;
  const afterCompact = record.postCompactReminder || autoCompactsSeen !== undefined;
  const basics: TurnBasics = {
    kind, throughSeq, start, resume, afterCompact,
    ...(autoCompactsSeen !== undefined ? { autoCompactsSeen } : {}),
  };
  const lead = afterCompact ? [formatPostCompactReminder(record, now)] : [];
  const retry = resume || context.lastTurnFailed;
  return record.backend === "managed" ? remoteTurn(record, context, basics, lead, retry) : localTurn(record, context, basics, lead, retry);
}

/** A cloud task's turn: a restart picks up the remote session, so only what it has not received is sent. */
function remoteTurn(
  record: Readonly<SubsessionRecord>, context: Readonly<PlanningContext>, basics: TurnBasics, lead: readonly string[], retry: boolean,
): PlannedTurn {
  const { now, lostAnswer } = context;
  const inputs = record.pendingInput;
  const held = record.heldThrough ?? 0;
  const remote = record.remote;
  const parts = [...lead];
  const fresh = inputs.filter((i) => i.seq > (remote?.deliveredThrough ?? 0));
  if (basics.start && !remote?.startSent) parts.push(formatStartEvent(record, now));
  parts.push(...fresh.map((i) => i.text));
  if (lostAnswer && fresh.length < inputs.length) parts.push(formatLostAnswerNote(lostAnswer, now));
  if (basics.kind === "continue") parts.push(formatContinueEvent(now, !!record.projectTask));

  // An earlier go-ahead cannot raise the cap twice. A delayed relay can
  // arrive after the budget notice even though the owner spoke before it.
  const ownerInputs = fresh.filter((i) => i.seq > held && isOwnerInput(i));
  const toldAt = remote?.budgetToldAt;
  const approval = toldAt === undefined ? undefined : ownerInputs.filter((i) => (i.saidAt ?? toldAt) >= toldAt).at(-1);
  return {
    ...basics, prompt: parts.join("\n\n"), retry,
    fromOwner: ownerInputs.length > 0, ownerMessage: ownerInputs.some(isOwnerMessageInput),
    ...(approval ? { approvalSeq: approval.seq } : {}),
    resumeOnly: basics.kind === "wake" && parts.length === 0,
  };
}

/** A local task's turn: the brief, the resume warning and every pending input, those it may have seen marked as such. */
function localTurn(
  record: Readonly<SubsessionRecord>, context: Readonly<PlanningContext>, basics: TurnBasics, lead: readonly string[], retry: boolean,
): PlannedTurn {
  const { now, lostAnswer } = context;
  const inputs = record.pendingInput;
  const parts = [...lead];
  // A first turn cut short needs both the original brief and the resume warning.
  if (basics.start) parts.push(formatStartEvent(record, now, context.project));
  if (basics.resume) parts.push(formatResumeEvent(record, now));
  const seenThrough = Math.max(record.seenThrough, context.unsavedSeen ?? 0);
  const seen = inputs.filter((i) => i.seq <= seenThrough).length;
  if (seen) parts.push(formatRedeliveryNote(seen, now));
  for (const [index, input] of inputs.entries()) {
    if (seen && index === seen) parts.push(formatNewInputNote(now));
    parts.push(input.text);
  }
  if (lostAnswer && seen) parts.push(formatLostAnswerNote(lostAnswer, now));
  if (basics.kind === "continue") parts.push(formatContinueEvent(now));
  return {
    ...basics, prompt: parts.join("\n\n"), retry: retry || seen > 0,
    fromOwner: inputs.some(isOwnerInput), ownerMessage: inputs.some(isOwnerMessageInput),
  };
}

/** What joins a turn in flight: every input it does not carry yet, in seq order, so `through` still covers a contiguous run. */
export interface MidTurnInput {
  text: string;
  through: number;
  fromOwner: boolean;
  ownerMessage: boolean;
}

/** The turn in flight takes input at its next tool boundary: an active task's, or a finished one's answering a message. A task that asked or finished in this turn reads it with its next one. */
export function joinsMidTurn(record: Readonly<SubsessionRecord>, turn: Readonly<TurnInFlight> | undefined): turn is TurnInFlight {
  if (!turn || !turn.interruptible || turn.interrupted || turn.closed) return false;
  return record.status === "active" || (record.status === "finished" && turn.startedFinished === true);
}

/** Input sent to a task while its own turn runs, handed to that turn at a tool boundary (see joinsMidTurn). */
export function takeMidTurnInput(record: Readonly<SubsessionRecord>, turn: Readonly<TurnInFlight> | undefined, now: Date, nonce: string): MidTurnInput | undefined {
  if (!joinsMidTurn(record, turn)) return undefined;
  const fresh = record.pendingInput.filter((i) => i.seq > turn.through && i.seq < (turn.joinsBefore ?? Infinity));
  if (fresh.length === 0) return undefined;
  return {
    text: [formatMidTurnInputNote(fresh.length, now, !!record.projectTask), ...fresh.map((i) => i.text)].map((t) => markNonce(t, nonce)).join("\n\n"),
    through: fresh[fresh.length - 1]!.seq,
    fromOwner: fresh.some(isOwnerInput),
    ownerMessage: fresh.some(isOwnerMessageInput),
  };
}
