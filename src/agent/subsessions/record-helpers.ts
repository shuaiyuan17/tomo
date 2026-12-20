/**
 * Small pure helpers over a task record and its inputs, used by the
 * sub-session service. No state, no I/O: each reads (or, where it says so,
 * edits) the record it is given.
 */
import { MAIN_RELEASABLE_PAUSES, OWNER_MESSAGE_MARKER, PENDING_INPUT_MAX, QUOTA_PASS_FALLBACK_MS, appendInput, lastInputSeq, needsOwner, type InputOrigin, type SubsessionConversationEntry, type SubsessionInput, type SubsessionPlanStep, type SubsessionRecord } from "./types.js";

/** Is the question standing after a transition the same one (same note) as before it? */
export function sameQuestion(before: NonNullable<SubsessionRecord["askViaMain"]>, after: SubsessionRecord["askViaMain"]): boolean {
  if (!after) return false;
  return before.note !== undefined || after.note !== undefined ? before.note === after.note : before.at === after.at;
}

/** A task's status in a few words, for the idle reminder. */
export function idleStatus(record: SubsessionRecord): string {
  if (record.status === "waiting") {
    const on = record.waitingOn === "external" ? "waiting on something outside (a check-back or its own background work)" : "waiting for the owner";
    return record.waitingReason ? `${on}: ${truncate(record.waitingReason, 200)}` : on;
  }
  const ask = needsOwner(record);
  return ask ? `finished; needs the owner to: ${truncate(ask, 200)}` : record.status;
}

/**
 * The owner wrote to a finished task whose report asks something of them:
 * the ask is answered, as by task_done, and is returned. Not by words they
 * wrote before it was asked (a relay can carry older ones).
 */
export function takeAnsweredAsk(r: SubsessionRecord, saidAt: number | undefined): string | undefined {
  const ask = needsOwner(r);
  if (!ask) return undefined;
  const askedAt = r.ownerActionAt ?? r.endedAt;
  if (saidAt !== undefined && askedAt !== undefined && saidAt < askedAt) return undefined;
  delete r.ownerAction;
  delete r.ownerActionAt;
  return ask;
}

/** What an owner message keeps in the conversation log. */
export const CONVERSATION_TEXT_MAX = 4000;

export function pushConversation(record: SubsessionRecord, entry: Omit<SubsessionConversationEntry, "seq">): void {
  record.conversationSeq += 1;
  record.conversation.push({ seq: record.conversationSeq, ...entry });
}

/**
 * At the limit, new input is refused. `reserve`: input kept for a task
 * waiting on the owner (a main-session note, a check-back) stops that many
 * short, so the owner's message that wakes it always fits.
 */
export function inputQueueFull(record: SubsessionRecord, reserve = 0): string | undefined {
  const limit = PENDING_INPUT_MAX - reserve;
  return record.pendingInput.length >= limit ? `${record.pendingInput.length} inputs already waiting (limit ${limit})` : undefined;
}

/** What the owner wrote to a task, as a handback would quote it (files by path). */
export function ownerWords(text: string, files: string[] = []): string {
  return files.length > 0 ? `${text}\n(files: ${files.join(", ")})` : text;
}

/** The guard's answer when the task is no longer in a pause the main session may lift. */
export const NOT_RELEASABLE = "not in a pause the main session may lift";

/** Waking a task from a quota pause: it is not paused for usage again until the window that paused it resets. Called under the lock, before the store drops `pausedBy`. */
export function grantQuotaPass(r: SubsessionRecord, now: number): void {
  if (r.pausedBy?.kind !== "quota") return;
  // Until the pausing window resets; an hour from this go-ahead when that
  // is not known or already past (short rather than far into a new window,
  // and never nothing: the task would pause again before it read the note).
  const resetsAt = r.pausedBy.resetsAt;
  r.quotaPass = { until: resetsAt !== undefined && resetsAt > now ? resetsAt : now + QUOTA_PASS_FALLBACK_MS };
}

/** Is the task in a pause the owning session's own note lifts? Never while it waits on a question. */
export function mainMayRelease(r: SubsessionRecord): boolean {
  return r.status === "waiting" && r.waitingOn === "owner" && !r.askViaMain && !!r.pausedBy && MAIN_RELEASABLE_PAUSES.has(r.pausedBy.kind);
}

/**
 * Input for a task waiting on the owner, kept for their wake. Held only when
 * nothing else was owed: inputs a turn still in flight carried stay owed, so
 * a crash still resumes that turn (restart recovery requeues a waiting task
 * for any input it does not hold on purpose).
 */
export function holdInput(r: SubsessionRecord, text: string, origin: InputOrigin): void {
  const owed = lastInputSeq(r) > (r.heldThrough ?? 0) || (!r.startDelivered && r.heldThrough === undefined);
  appendInput(r, text, origin);
  if (!owed) r.heldThrough = lastInputSeq(r);
}

/** An input's text with its event times taken out: the same check-back fired again compares equal. */
export function withoutTimes(text: string): string {
  return text.replace(/ ts="[^"]*"/g, "");
}

/**
 * The owner's own words: only an input created as theirs (a message they
 * wrote to the task, or a relay the owning session attached their messages
 * to). An input without that origin (the main session's note, the harness's
 * own, one read without an origin) never is, whatever its text says.
 */
export function isOwnerInput(input: SubsessionInput): boolean {
  return input.from === "owner";
}

/**
 * A message the owner wrote to the task itself (/s, a reply to it, the web
 * panel): the owner's origin, and the harness's own event opens its text
 * (a relay with the owner's words attached is theirs, but not a message).
 */
export function isOwnerMessageInput(input: SubsessionInput): boolean {
  return input.from === "owner" && input.text.startsWith(OWNER_MESSAGE_MARKER);
}

/** Owner input the task holds that no pause kept for a wake (above `heldThrough`): a new word of theirs. */
export function hasNewOwnerInput(record: SubsessionRecord): boolean {
  const held = record.heldThrough ?? 0;
  return record.pendingInput.some((i) => i.seq > held && isOwnerInput(i));
}

export function newOwnerInputPending(record: SubsessionRecord): string | undefined {
  return hasNewOwnerInput(record) ? "the owner's input is pending" : undefined;
}

export function hasPendingInput(record: SubsessionRecord): string | undefined {
  return record.pendingInput.length > 0 ? "input is pending" : undefined;
}

/** How many of a task's recorded decisions its report note repeats to the owning session. */
const REPORT_NOTE_DECISIONS = 5;

/**
 * The newest decisions and updates a finished task recorded (task_update, and
 * the reasons it gave for changing its plan), for its report note: the owning
 * session otherwise sees them only if it reads task_status.
 */
export function decisionLines(record: SubsessionRecord): string[] {
  // Only what the task recorded: the harness's own lines (a release) are not its decisions.
  const recorded = (record.updates ?? []).filter((u) => u.kind !== "release");
  const updates = recorded.slice(-REPORT_NOTE_DECISIONS);
  if (updates.length === 0) return [];
  return [
    `Decisions and updates it recorded (newest last${recorded.length > updates.length ? `; the ${updates.length} newest of ${recorded.length}` : ""}):`,
    ...updates.map((u) => `- ${u.kind === "plan" ? `Plan changed: ${u.text}` : u.text}`),
  ];
}

/** A report note's name: the task id and which of its reports (`s3#2`). */
export function reportNoteName(record: SubsessionRecord): string {
  return `${record.id}#${record.reportSeq ?? 1}`;
}

/** `task:s12` → 12 (0 for anything else). */
export function taskNumber(key: string): number {
  const m = /^task:s(\d+)$/.exec(key);
  return m ? Number(m[1]) : 0;
}

export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/**
 * Whether replacing `before` with `after` drops, rewords or reorders a step
 * still ahead. A step leaving the plan as one of `done` is not dropped, a
 * status change is not a rewording, and new steps are free only after every
 * step that stayed.
 */
export function planNeedsReason(before: readonly SubsessionPlanStep[], after: readonly SubsessionPlanStep[], done: readonly string[]): boolean {
  const finished = new Set(done);
  const kept = before.map((s) => s.text).filter((text) => !finished.has(text));
  // The steps that stayed must open the new plan, in their order; anything after them is an addition.
  if (after.length < kept.length) return true;
  return kept.some((text, i) => after[i].text !== text);
}
