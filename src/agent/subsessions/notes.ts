/**
 * The notes a sub-session hands its owning session: the task's own words
 * (task_reply / task_ask, or the fallback answer) and the harness's notices,
 * with the names that identify them in the pending-notes queue. Pure: no
 * state, no I/O. The service decides when a note is queued; this file only
 * says what it reads like and what it is called.
 */
import { createHash } from "node:crypto";
import { INTERRUPTED_NOTE_MARKER } from "../pending-notes-queue.js";
import { formatTomoEvent } from "../../tomo-event.js";
import { failureHint } from "./failure.js";
import { MAIN_RELEASABLE_PAUSES, type SubsessionRecord } from "./types.js";

/** Which task tool the words came from (`fallback`: the turn's own text, when it sent no task_reply). */
export type SpeakKind = "notify" | "reply" | "ask" | "fallback";

/** A message note's name: the task, the tool, the highest input seq its turn answers, and a digest of the words. */
export function messageNoteName(id: string, kind: SpeakKind, body: string, through: number): string {
  return `${id}:${kind}:${through}:${createHash("sha256").update(body).digest("hex").slice(0, 16)}`;
}

/** A message note name's parts (see messageNoteName); undefined for any other name. */
export function parseMessageNoteName(name: string): { id: string; kind: string; through: number; digest: string } | undefined {
  const m = /^([^:]+):([a-z]+):(\d+):([0-9a-f]+)$/.exec(name);
  return m ? { id: m[1], kind: m[2], through: Number(m[3]), digest: m[4] } : undefined;
}

/** The name of a task_ask note, or undefined for any other note. */
export function askNoteName(note: string): string | undefined {
  const name = messageNoteNameOf(note);
  return name && /^[^:]+:ask:/.test(name) ? name : undefined;
}

/**
 * The name of a `subsession-message` note, read from its OUTER envelope only
 * (after an interrupted-note marker, if any): the body may quote a tag.
 * Undefined for any other note.
 */
export function messageNoteNameOf(note: string): string | undefined {
  const head = note.startsWith(INTERRUPTED_NOTE_MARKER) ? note.slice(INTERRUPTED_NOTE_MARKER.length).replace(/^\n/, "") : note;
  const tag = /^<tomo-event\b[^>]*>/.exec(head)?.[0];
  if (!tag || !tag.startsWith(MESSAGE_NOTE_MARKER)) return undefined;
  return /\bname="([^"]*)"/.exec(tag)?.[1] ?? "";
}

/**
 * The task a `subsession-report` note is about (its name is `<task id>#<report seq>`,
 * see reportNoteName), read from its OUTER envelope only, like
 * messageNoteNameOf. Undefined for any other note.
 */
export function reportNoteTaskOf(note: string): string | undefined {
  const head = note.startsWith(INTERRUPTED_NOTE_MARKER) ? note.slice(INTERRUPTED_NOTE_MARKER.length).replace(/^\n/, "") : note;
  const tag = /^<tomo-event\b[^>]*>/.exec(head)?.[0];
  if (!tag || !tag.startsWith(REPORT_NOTE_MARKER)) return undefined;
  const name = /\bname="([^"]*)"/.exec(tag)?.[1] ?? "";
  return name.split("#")[0];
}

/** Every `subsession-report` note starts its opening tag with this. */
export const REPORT_NOTE_MARKER = '<tomo-event type="subsession-report"';

/** Every `subsession-message` note starts its opening tag with this. */
export const MESSAGE_NOTE_MARKER = '<tomo-event type="subsession-message"';

/**
 * A task's task_reply / task_ask (or the fallback answer) for
 * the owning session: labeled with the task, quoting the words in full,
 * with what is expected of the session.
 */
export function formatMessageNote(record: SubsessionRecord, kind: SpeakKind, body: string, name: string, retry = false): string {
  const who = `Sub-session ${record.id} ("${record.title}")`;
  const head = kind === "ask"
    ? `${who} asks the owner (task_ask) and waits for their answer:`
    : kind === "notify"
      ? `${who} has news for the owner:`
      : `${who} answers the owner's message to it${kind === "fallback" ? " (its turn's text; it sent no task_reply)" : ""}:`;
  // A cloud task has no file on this machine to send (its words hold no MEDIA: lines, see speak()).
  const files = record.backend !== "managed";
  const tail = kind === "ask"
    ? `Put this question to the owner (keep its options; send_message${files ? ", and its MEDIA: lines if any" : ""}); don't answer it for them, even if you think you know. When they answer, pass it on with task_message ${record.id} and attach_owner_message, in the turn of their answer, so the task gets their own words: that ends the wait. task_status ${record.id} shows the question while it waits.`
    : `Decide whether, when and how the owner hears it (send_message, in your own words or as is${files ? "; its MEDIA: lines if a file should go with it" : ""}). Nothing else delivers it.`;
  // The harness never hands the same words over twice while a note is
  // unread; past that, the session that tells the owner is where a repeat
  // from a retried turn is caught.
  const repeat = retry
    ? ["", "Its previous turn did not complete and this one runs again: this may repeat something it already handed you. Don't tell the owner the same thing twice."]
    : [];
  return formatTomoEvent("subsession-message", [head, body, "", tail, ...repeat].join("\n"), { name });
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
export const INPUT_FULL_CAUSE: NoticeCause = { kind: "input_full", reason: "a scheduled check-back was dropped: too many messages are already waiting for it" };

/**
 * A notice note's name: the task (or "subsessions"), the kind "notice", the
 * occurrence, and a digest of its words. A task's notice is one event each
 * time (two check-backs dropped are two notes): it is always queued, and
 * `occurrence` only labels it. A notice about the list itself, said again at
 * each start while it holds, is 0 and matched by name: the same one still
 * unread is not handed over twice.
 */
export function noticeNoteName(id: string | undefined, notice: string, cause: NoticeCause, occurrence: number): string {
  return `${id ?? "subsessions"}:notice:${occurrence}:${createHash("sha256").update(`${notice}\n${JSON.stringify(cause)}`).digest("hex").slice(0, 16)}`;
}

/** A harness notice, handed to the owning session instead of the owner's chat. */
export function formatNoticeNote(notice: string, cause: NoticeCause, name: string, record?: SubsessionRecord): string {
  const lines: string[] = [];
  if (record) {
    const id = record.id;
    lines.push(`The harness has news about sub-session ${id} ("${record.title}") and hands it to you instead of the owner's chat:`, notice, "");
    lines.push(`Why: ${cause.reason} (kind: ${cause.kind}).`);
    if (cause.failure) {
      const category = cause.failure.category;
      lines.push(`Failure category: ${category ?? "unknown"}${cause.failure.detail ? ` (last error: ${cause.failure.detail})` : ""}.`, failureHint(category, cause.failure.refused === true));
    }
    if (cause.detail) lines.push("", cause.detail);
    lines.push("");
    if (cause.ended) lines.push(`It has ended; nothing resumes it. If the work is still needed, start it again with task_spawn. task_status ${id} shows what it did.`);
    else if (cause.finished) lines.push(`task_message ${id} reopens it with what you write (the owner can also write /s ${id} …). task_status ${id} shows its record.`);
    else if ((MAIN_RELEASABLE_PAUSES as ReadonlySet<string>).has(cause.kind)) lines.push(`It is paused so that the owner knows, not to keep you out. task_message ${id} with what it should do lifts the pause (your own note is enough, no attach_owner_message needed; it is recorded as lifted by you): do that when the owner says it should go on, in whatever words and whichever turn, or when they already told you how to handle this; otherwise tell them first.${cause.kind === "quota" ? ` Once lifted, it is not paused for usage again until the window that paused it resets.${record.pausedBy?.kind === "quota" && record.pausedBy.resetsAt !== undefined ? " Left alone, it goes on by itself when that window resets." : ""}` : ""} The owner can also write /s ${id} …. To end it: task_cancel ${id}. task_status ${id} shows its plan and steps.`);
    else if (cause.kind === "budget") lines.push(`It runs in the cloud on the API account and stopped at its spend cap. Only the owner's own word lets it go on, and each go-ahead raises the cap by one more step: they write /s ${id} …, or tell you and you pass it with task_message ${id} and attach_owner_message in the turn of their message. A note of your own does not raise it, and neither does anything they wrote before this stop. To end it: task_cancel ${id}. task_status ${id} shows its plan and steps.`);
    else if (cause.kind === "stopped_by_owner" || cause.kind === "self_restart") lines.push(`Only the owner's own word lets it go on: they write /s ${id} …, or tell you and you pass it with task_message ${id} and attach_owner_message in the turn of their message. A note of your own is kept for it until then. To end it: task_cancel ${id}. task_status ${id} shows its plan and steps.`);
    else lines.push(`To go on: task_message ${id} with what it should do (the owner can also write /s ${id} …). To end it: task_cancel ${id}. task_status ${id} shows its plan and steps.`);
  } else {
    lines.push("The harness has news about the sub-sessions and hands it to you instead of the owner's chat:", notice, "", `Why: ${cause.reason}.`, "Any /s command it names is the owner's to send.");
  }
  lines.push("Decide whether, when and how the owner hears it (send_message, in your own words). Nothing else tells them.");
  return formatTomoEvent("subsession-message", lines.join("\n"), { name });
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

/**
 * The idle reminder (`subsessions.idleCompact`): a task with a large
 * conversation has been idle long enough that its prompt cache is about to
 * expire. For the owning session alone, which decides whether to compact it
 * (task_compact). A `subsession-message` note, so it is pinned and wakes
 * the session like the task's own messages.
 */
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
    `If it is likely to run again (it waits on a check-back or on the owner, or the owner may follow up on its report), task_compact ${id} now: while the cache is warm the compact costs little, and every later turn reads a much smaller context. If its work is over for good, leave it. task_compact only compacts: it does not wake the task or send it anything. task_status ${id} shows its record.`,
    "This note is for you: there is nothing to tell the owner. If you leave it, end with NO_REPLY.",
  );
  return formatTomoEvent("subsession-message", lines.join("\n"), { name });
}
