/** The notes a sub-session hands its owning session, and their queue names. Pure: the service decides when one is queued. */
import { createHash } from "node:crypto";
import { INTERRUPTED_NOTE_MARKER } from "../pending-notes-queue.js";
import { formatTomoEvent, neutralizeTomoEventTags, parseTomoEvent } from "../../tomo-event.js";
import { failureHint } from "./failure.js";
import { scopeTools } from "./scope-tools.js";
import { MAIN_RELEASABLE_PAUSES, type SubsessionRecord } from "./types.js";

/** Which task tool the words came from (`fallback`: the turn's own text, when it sent no task_reply). */
export type SpeakKind = "notify" | "reply" | "ask" | "fallback";

/** What a note says the words are: how they were said, or `update`, a project task's news that it did not mark as progress. */
export type NoteKind = SpeakKind | "update";

/** A message note's name: the task, the tool, the highest input seq its turn answers, and a digest of the words. */
export function messageNoteName(id: string, kind: NoteKind, body: string, through: number): string {
  return `${id}:${kind}:${through}:${createHash("sha256").update(body).digest("hex").slice(0, 16)}`;
}

/** A message note name's parts (see messageNoteName); undefined for any other name. */
export function parseMessageNoteName(name: string): { id: string; kind: string; through: number; digest: string } | undefined {
  const [, id, kind, through, digest] = /^([^:]+):([a-z]+):(\d+):([0-9a-f]+)$/.exec(name) ?? [];
  return id && kind && through && digest ? { id, kind, through: Number(through), digest } : undefined;
}

/** The name of a task_ask note, or undefined for any other note. */
export function askNoteName(note: string): string | undefined {
  const name = messageNoteNameOf(note);
  return name && /^[^:]+:ask:/.test(name) ? name : undefined;
}

/** A `subsession-message` note's name from its outer envelope only (the body may quote a tag); undefined otherwise. */
export function messageNoteNameOf(note: string): string | undefined {
  const head = note.startsWith(INTERRUPTED_NOTE_MARKER) ? note.slice(INTERRUPTED_NOTE_MARKER.length).replace(/^\n/, "") : note;
  const tag = /^<tomo-event\b[^>]*>/.exec(head)?.[0];
  if (!tag || !tag.startsWith(MESSAGE_NOTE_MARKER)) return undefined;
  return /\bname="([^"]*)"/.exec(tag)?.[1] ?? "";
}

/** A note's own text, past the mark a cut-short turn left on it. */
function noteHead(note: string): string {
  return note.startsWith(INTERRUPTED_NOTE_MARKER) ? note.slice(INTERRUPTED_NOTE_MARKER.length).replace(/^\n/, "") : note;
}

/** A message the owner's main conversation left a project (`send_message` to it). */
export function isProjectMessageNote(note: string): boolean {
  return noteHead(note).startsWith('<tomo-event type="project-message"');
}

/** The main conversation's one answer to a note a project left it (`send_message` with `reply_to`). */
export function isProjectReplyNote(note: string): boolean {
  return noteHead(note).startsWith('<tomo-event type="project-reply"');
}

/** A note a project left the main conversation that asks something of it (ProjectNotes.toMain with `wake`): one that only informs wakes nobody. */
export function isProjectAskNote(note: string): boolean {
  const tag = /^<tomo-event\b[^>]*>/.exec(noteHead(note))?.[0];
  return tag !== undefined && tag.startsWith('<tomo-event type="project-note"') && /\bname="[^":]+:ask:\d+"/.test(tag);
}

/** A message another project's coordinator left that woke this one (ProjectPeers.send with `wake`): any other waits for the next turn. */
export function isPeerWakeNote(note: string): boolean {
  const tag = /^<tomo-event\b[^>]*>/.exec(noteHead(note))?.[0];
  return tag !== undefined && tag.startsWith('<tomo-event type="project-peer"') && /\bname="[^":]+:ask:\d+"/.test(tag);
}

/** The main conversation's word that a task a project started for it has ended. */
export function isTaskEndedNote(note: string): boolean {
  return noteHead(note).startsWith('<tomo-event type="project-task-ended"');
}

/** A report note's name (`s3#1`), or undefined for any other note. */
export function reportNoteNameOf(note: string): string | undefined {
  if (!isReportNote(note)) return undefined;
  const tag = /^<tomo-event\b[^>]*>/.exec(noteHead(note))?.[0];
  return tag === undefined ? undefined : /\bname="([^"]*)"/.exec(tag)?.[1];
}

/**
 * What a project's task note is about: `progress` is the one kind that can
 * wait until the owner is back, so whatever else a task says is named apart
 * from it (`answer`: its words to the owner's own message; `update`: words it
 * did not mark while its work goes on, which may hold a question).
 */
export type TaskActivity = "progress" | "update" | "answer" | "needs_you" | "ready" | "result";

/** The body of a project's task note. */
export function taskActivityBody(taskId: string, activity: TaskActivity, fields: Record<string, unknown>): string {
  return JSON.stringify({ event: "task-activity", task_id: taskId, activity, ...fields });
}

/** Only a task's progress, by the note's own fields; a note that cannot be read as one is not. */
export function isProgressNote(note: string): boolean {
  const event = parseTomoEvent(noteHead(note));
  if (event?.type !== "subsession-message") return false;
  try {
    const body = JSON.parse(event.body) as { event?: unknown; activity?: unknown } | null;
    return body?.event === "task-activity" && body.activity === ("progress" satisfies TaskActivity);
  } catch {
    return false;
  }
}

const SPOKEN: Record<NoteKind, TaskActivity> = { ask: "needs_you", notify: "progress", update: "update", reply: "answer", fallback: "answer" };

/** Every `subsession-message` note starts its opening tag with this. */
export const MESSAGE_NOTE_MARKER = '<tomo-event type="subsession-message"';
/** Is this a `subsession-report` note, by its outer envelope only (as messageNoteNameOf: the body may quote a tag)? */
export function isReportNote(note: string): boolean {
  const head = note.startsWith(INTERRUPTED_NOTE_MARKER) ? note.slice(INTERRUPTED_NOTE_MARKER.length).replace(/^\n/, "") : note;
  return head.startsWith('<tomo-event type="subsession-report"');
}

/** A task's words (or fallback answer) for the owning session: labeled, quoted in full, with what is expected. `askableAsIs`: a question whose options ask_owner can show. */
export function formatMessageNote(record: SubsessionRecord, kind: NoteKind, body: string, name: string, retry = false, localFiles = true, askableAsIs = false): string {
  if (record.projectTask) return formatTomoEvent("subsession-message", neutralizeTomoEventTags(taskActivityBody(record.id, SPOKEN[kind], { text: body })), { name });
  const tools = scopeTools(record.parentKey);
  const who = `Sub-session ${record.id} ("${record.title}")`;
  const head = kind === "ask"
    ? `${who} asks you (task_ask):`
    : kind === "notify" || kind === "update"
      ? `${who} has news for the owner:`
      : `${who} answers the owner's message to it${kind === "fallback" ? " (its turn's text; it sent no task_reply)" : ""}:`;
  // A task whose files are not on this machine (a cloud task) has none to send (its words hold no MEDIA: lines, see speak()).
  const files = localFiles;
  const tail = askableAsIs
    ? `Answer it with ${tools.message} ${record.id}. If the call is the owner's, put it to them first (ask_owner with task "${record.id}" asks it as it stands), then pass on what they decided.`
    : kind === "ask"
    ? `Answer it with ${tools.message} ${record.id}. If the call is the owner's, ask them first (keep its options; ${tools.tell}${files ? ", and its MEDIA: lines if any" : ""}), then pass on what they decided.`
    : `Decide whether, when and how the owner hears it (${tools.tell}, in your own words or as is${files ? "; its MEDIA: lines if a file should go with it" : ""}). Nothing else delivers it.`;
  // The harness never hands the same words over twice while a note is
  // unread; past that, the session that tells the owner is where a repeat
  // from a retried turn is caught.
  const repeat = retry
    ? ["", "Its previous turn did not complete and this one runs again: this may repeat something it already handed you. Don't tell the owner the same thing twice."]
    : [];
  return formatTomoEvent("subsession-message", neutralizeTomoEventTags([head, body, "", tail, ...repeat].join("\n")), { name });
}

/** Why the harness gives a notice, for the owning session's note. */
export interface NoticeCause {
  /** A short machine-readable kind (no_progress, turns_failing, quota, …). */
  kind: string;
  reason: string;
  /** The failed turns' cause (category, error text), when the notice is about failures. */
  failure?: { category?: string; refused?: boolean; detail?: string };
  /** The task has ended (failed): nothing resumes it. */
  ended?: boolean;
  /** The task is finished; a message to it reopens it. */
  finished?: boolean;
  /** More for the session, appended as is. */
  detail?: string;
}

export const NO_SESSION_CAUSE: NoticeCause = { kind: "conversation_lost", reason: "its conversation could not be found, and starting over could repeat what it already did", ended: true };
export const ACP_SCOPE_CAUSE: NoticeCause = { kind: "scope_revoked", reason: "an agent CLI task runs only for the owner's own conversation or a groupFullAccess group, and its group is no longer listed", ended: true };
export const INPUT_FULL_CAUSE: NoticeCause = { kind: "input_full", reason: "a scheduled check-back was dropped: too many messages are already waiting for it" };

/**
 * A notice note's name: task (or "subsessions"), "notice", occurrence, digest.
 * A task's notice is always queued (`occurrence` only labels it); a list-wide
 * notice repeated each start is 0, so an unread one is not handed over twice.
 */
export function noticeNoteName(id: string | undefined, notice: string, cause: NoticeCause, occurrence: number): string {
  return `${id ?? "subsessions"}:notice:${occurrence}:${createHash("sha256").update(`${notice}\n${JSON.stringify(cause)}`).digest("hex").slice(0, 16)}`;
}

/** A harness notice, handed to the owning session instead of the owner's chat. */
export function formatNoticeNote(notice: string, cause: NoticeCause, name: string, record?: SubsessionRecord): string {
  if (record?.projectTask) return formatTomoEvent("subsession-message", neutralizeTomoEventTags(taskActivityBody(record.id, cause.ended ? "result" : "needs_you", {
    status: record.status, text: notice, reason: cause.reason,
    ...(cause.failure ? { failure: failureHint(cause.failure.category, cause.failure.refused === true, scopeTools(record.parentKey)) } : {}),
    ...(cause.detail ? { detail: cause.detail } : {}),
  })), { name });
  const tools = record && scopeTools(record.parentKey);
  const lines: string[] = [];
  if (record && tools) {
    const id = record.id;
    lines.push(`The harness has news about sub-session ${id} ("${record.title}") and hands it to you instead of the owner's chat:`, notice, "");
    lines.push(`Why: ${cause.reason} (kind: ${cause.kind}).`);
    if (cause.failure) {
      const category = cause.failure.category;
      lines.push(`Failure category: ${category ?? "unknown"}${cause.failure.detail ? ` (last error: ${cause.failure.detail})` : ""}.`, failureHint(category, cause.failure.refused === true, tools));
    }
    if (cause.detail) lines.push("", cause.detail);
    lines.push("");
    if (cause.ended) lines.push(`It has ended; nothing resumes it. If the work is still needed, start it again with ${tools.spawn}. ${tools.record} ${id} shows what it did.`);
    else if (cause.finished) lines.push(`${tools.message} ${id} reopens it with what you write (the owner can also write /s ${id} …). ${tools.record} ${id} shows its record.`);
    else if ((MAIN_RELEASABLE_PAUSES as ReadonlySet<string>).has(cause.kind)) lines.push(`${cause.kind === "stopped_by_owner" ? "The owner stopped it." : "It is paused so that the owner knows, not to keep you out."} ${tools.message} ${id} with what it should do lifts the pause (recorded as lifted by you): do that when the owner says it should go on, or when they already told you how to handle this; otherwise tell them first.${cause.kind === "quota" ? ` Once lifted, it is not paused for usage again until the window that paused it resets.${record.pausedBy?.kind === "quota" && record.pausedBy.resetsAt !== undefined ? " Left alone, it goes on by itself when that window resets." : ""}` : ""} The owner can also write /s ${id} …. To end it: ${tools.cancel} ${id}. task_progress ${id} shows its plan and steps.`);
    else if (cause.kind === "budget") lines.push(`It runs in the cloud on the API account and stopped at its spend cap. Only the owner's own word lets it go on, and each go-ahead raises the cap by one more step: they write /s ${id} … or in the web task panel. A note of yours does not raise it. To end it: ${tools.cancel} ${id}. task_progress ${id} shows its plan and steps.`);
    else if (cause.kind === "self_restart") lines.push(`Only the owner's own word lets it go on: they write /s ${id} … or in the web task panel. A note of yours is kept for it until then. To end it: ${tools.cancel} ${id}. task_progress ${id} shows its plan and steps.`);
    else lines.push(`To go on: ${tools.message} ${id} with what it should do (the owner can also write /s ${id} …). To end it: ${tools.cancel} ${id}. task_progress ${id} shows its plan and steps.`);
  } else {
    lines.push("The harness has news about the sub-sessions and hands it to you instead of the owner's chat:", notice, "", `Why: ${cause.reason}.`, "Any /s command it names is the owner's to send.");
  }
  lines.push(`Decide whether, when and how the owner hears it (${tools?.tell ?? "send_message"}, in your own words). Nothing else tells them.`);
  return formatTomoEvent("subsession-message", neutralizeTomoEventTags(lines.join("\n")), { name });
}

/** An idle reminder's name: the task, "idle", the `lastTurnAt` it is for, and a digest of the note. */
export function idleNoteName(id: string, turnAt: number, body: string): string {
  return `${id}:idle:${turnAt}:${createHash("sha256").update(body).digest("hex").slice(0, 16)}`;
}

/** The task and the `lastTurnAt` of an idle reminder's name; undefined for any other name. */
export function parseIdleNoteName(name: string | undefined): { id: string; turnAt: number } | undefined {
  const parsed = name ? parseMessageNoteName(name) : undefined;
  return parsed?.kind === "idle" ? { id: parsed.id, turnAt: parsed.through } : undefined;
}

/** What the idle reminder says about the task (see `formatIdleNote`). */
export interface IdleNoteFacts {
  /** Its status in a few words: "waiting for …", "finished", "finished; needs the owner to: …". */
  status: string;
  contextTokens: number;
  idleMinutes: number;
  /** Whole minutes until its prompt cache expires (at least 1). */
  cacheMinutesLeft: number;
  /** When the cache expires (ms epoch). */
  cacheExpiresAt: number;
  /** Its last checkpoint, or its last step done, already cut to length. */
  lastWork?: { label: string; text: string };
}

/** The idle reminder note, for the owning session to decide on task_compact; a pinned `subsession-message` that wakes it. */
export function formatIdleNote(record: SubsessionRecord, facts: IdleNoteFacts, name: string): string {
  const id = record.id;
  const k = Math.round(facts.contextTokens / 1000);
  const at = new Date(facts.cacheExpiresAt).toISOString().slice(11, 16);
  const lines = [
    `Sub-session ${id} ("${record.title}") has been idle for ${facts.idleMinutes} minutes, with about ${k}k tokens of context.`,
    `Status: ${facts.status}.`,
    `Its prompt cache expires in about ${facts.cacheMinutesLeft} minute${facts.cacheMinutesLeft === 1 ? "" : "s"} (${at} UTC, an hour after its last turn). After that, its next turn reads all ${k}k tokens again at the full price.`,
  ];
  if (facts.lastWork) lines.push("", `${facts.lastWork.label}:`, facts.lastWork.text);
  lines.push(
    "",
    `If it is likely to run again (it waits on a check-back or on the owner, or the owner may follow up on its report), task_compact ${id} now: while the cache is warm the compact costs little, and every later turn reads a much smaller context. If its work is over for good, leave it. task_compact only compacts: it does not wake the task or send it anything. task_progress ${id} shows its record.`,
    "This note is for you: there is nothing to tell the owner. If you leave it, end with NO_REPLY.",
  );
  return formatTomoEvent("subsession-message", neutralizeTomoEventTags(lines.join("\n")), { name });
}
