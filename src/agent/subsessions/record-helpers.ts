/** Pure helpers over a task record and its inputs; each edits only the record it is given, where it says so. */
import { MAIN_RELEASABLE_PAUSES, OWNER_MESSAGE_MARKER, PAST_REPORTS_KEEP, PAST_REPORT_MAX, PENDING_INPUT_MAX, QUOTA_PASS_FALLBACK_MS, appendInput, isTimestamp, lastInputSeq, needsOwner, type InputOrigin, type SubsessionAttachment, type SubsessionConversationEntry, type SubsessionInput, type SubsessionPlanStep, type SubsessionRecord } from "./types.js";
import { truncate } from "../../truncate.js";

/** Is the question standing after a transition the same one (same note) as before it? */
export function sameQuestion(before: NonNullable<SubsessionRecord["askViaMain"]>, after: SubsessionRecord["askViaMain"]): boolean {
  if (!after) return false;
  return before.note !== undefined || after.note !== undefined ? before.note === after.note : before.at === after.at;
}

/** A task's status in a few words, for the idle reminder. */
export function idleStatus(record: SubsessionRecord): string {
  if (record.status === "waiting") {
    const on = record.askViaMain ? "waiting for your answer to its question"
      : record.waitingOn === "external" ? "waiting on something outside (a check-back or its own background work)" : "waiting for the owner";
    return record.waitingReason ? `${on}: ${truncate(record.waitingReason, 200)}` : on;
  }
  const ask = needsOwner(record);
  return ask ? `finished; needs the owner to: ${truncate(ask, 200)}` : record.status;
}

/** The owner wrote to a finished task with an ask: it is answered (as by task_done) and returned; older words do not count. */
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

/** At the limit, new input is refused; `reserve` keeps room so the owner's waking message always fits. */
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

/** Waiting for the owner, and only their own word wakes it: not on its question, not in a pause the owning session lifts. */
export function waitsForOwnerWord(r: SubsessionRecord): boolean {
  return r.status === "waiting" && r.waitingOn === "owner" && !r.askViaMain && !mainMayRelease(r);
}

/** Hold input for a waiting task until the owner's wake, only when nothing else is owed (so a crash still resumes an in-flight turn). */
export function holdInput(r: SubsessionRecord, text: string, origin: InputOrigin): void {
  const owed = lastInputSeq(r) > (r.heldThrough ?? 0) || (!r.startDelivered && r.heldThrough === undefined);
  appendInput(r, text, origin);
  if (!owed) r.heldThrough = lastInputSeq(r);
}

/** An input's text with its event times taken out: the same check-back fired again compares equal. */
export function withoutTimes(text: string): string {
  return text.replace(/ ts="[^"]*"/g, "");
}

/** The owner's own words: only input created as theirs, whatever an input's text says. */
export function isOwnerInput(input: SubsessionInput): boolean {
  return input.from === "owner";
}

/** A message the owner wrote to the task itself: owner origin and the harness event opening its text (not a relay). */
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

/** One file a report carries, for the owning session: what it is called and where it is. */
export function attachmentLine(a: SubsessionAttachment): string {
  return `- ${a.title ? `${a.title} (${a.name})` : a.name}: ${a.path}`;
}

/** The newest task_progress decisions and plan reasons, for the report note. */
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

/** Does `after` drop, reword or reorder a step still ahead? Done steps, status changes and steps added after the kept ones are free. */
export function planNeedsReason(before: readonly SubsessionPlanStep[], after: readonly SubsessionPlanStep[], done: readonly string[]): boolean {
  const finished = new Set(done);
  const kept = before.map((s) => s.text).filter((text) => !finished.has(text));
  // The steps that stayed must open the new plan, in their order; anything after them is an addition.
  return kept.some((text, i) => after[i]?.text !== text);
}

/** When the current report was made; `ago` finishes before the last one in the log. */
export function reportTime(r: Pick<SubsessionRecord, "reportAt" | "transitions">, ago = 0): number | undefined {
  if (r.reportAt !== undefined) return r.reportAt;
  // Read as the table holds it: an entry not shaped like a transition is skipped.
  const at = r.transitions.filter((t) => t?.event === "finish" && t.to === "finished").at(-1 - ago)?.at;
  return isTimestamp(at) ? at : undefined;
}

/** The seq of the last conversation entry there was when the current report was made (0: none); `at`, its time, places one from an older record. */
export function reportPlace(r: Pick<SubsessionRecord, "reportAfter" | "conversation">, at: number | undefined): number | undefined {
  if (r.reportAfter !== undefined || at === undefined) return r.reportAfter;
  return r.conversation.filter((e) => e.at <= at).at(-1)?.seq ?? 0;
}

/** In a finish's patch, before the new report is written (its transition is already in the log): the report `seq` it replaces. */
export function keepPastReport(r: SubsessionRecord, seq: number): void {
  if (r.report === undefined || seq < 1) return;
  const at = reportTime(r, 1);
  const after = reportPlace(r, at);
  const chars = Array.from(r.report);
  const cut = chars.length > PAST_REPORT_MAX;
  r.pastReports = [...(r.pastReports ?? []).filter((p) => p.seq !== seq),
    { seq, ...(at !== undefined ? { at } : {}), ...(after !== undefined ? { after } : {}), text: cut ? chars.slice(0, PAST_REPORT_MAX).join("") : r.report, ...(cut ? { cut: true as const } : {}),
      ...(r.attachments?.length ? { attachments: r.attachments } : {}) }].slice(-PAST_REPORTS_KEEP);
}

/** Finished, with a word of the owner's its report does not answer (nor one kept for their next message) in the turn that carries inputs up to `through`. */
export function answersOwner(r: Pick<SubsessionRecord, "status" | "reportThrough" | "heldThrough" | "pendingInput">, through: number): boolean {
  const seen = Math.max(r.reportThrough ?? 0, r.heldThrough ?? 0);
  return r.status === "finished" && r.pendingInput.some((i) => i.seq > seen && i.seq <= through && isOwnerInput(i));
}
