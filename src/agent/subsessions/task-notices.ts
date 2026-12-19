/**
 * What the harness itself says about a task (a pause, a failure, input it
 * could not take) or about the task list as a whole: a pinned note on the
 * owning session with a wake, and straight to that scope's chat only when the
 * note cannot be saved. A group's task is told to that group, never to the
 * owner's DM. Its own state is the counter that labels a task's notices.
 */
import { log } from "../../logger.js";
import { ownerT, type OwnerText } from "../../i18n/index.js";
import { formatTomoEvent } from "../../tomo-event.js";
import { type SubsessionStore } from "./store.js";
import { formatNoticeNote, messageNoteNameOf, noticeNoteName, type NoticeCause } from "./notes.js";
import { type SubsessionRecord } from "./types.js";
import { isOwnerInput, truncate } from "./record-helpers.js";
import type { ServiceHost } from "./service-host.js";

/** How much of each unanswered message a failure notice quotes. */
const UNANSWERED_EXCERPT = 300;
const UNANSWERED_MAX = 5;
const ACTIVITY_NOTE_EXCERPT = 1500;

/** What the notices need from the service. All read at call time. */
export interface TaskNoticesHost extends ServiceHost {
  /** A silent turn on the owning session for its unread notes (TaskSpeech.wakeForMessages). */
  wakeForMessages(parentKey: string): void;
  withdrawMessageNote(parentKey: string, match: (note: string) => boolean): boolean;
}

export class TaskNotices {
  constructor(private readonly host: TaskNoticesHost) {}

  // The service's members under the names the methods below were written with.
  private get deps() { return this.host.deps(); }
  private get store(): SubsessionStore { return this.deps.store; }

  /**
   * A finished task could not answer what it was sent (stopped, or its
   * turns kept failing). The messages stay on the task, held for the
   * owner's next message to it; the owning session gets a copy in a note
   * and is woken, so it can tell the owner or answer them itself.
   */
  handOverUnanswered(record: SubsessionRecord, texts: string[]): void {
    const notice = ownerT("subsessions")("finishedUnanswered", { id: record.id, title: record.title });
    const cause: NoticeCause = { kind: "finished_unanswered", reason: "it is finished and could not answer what it was sent (it was stopped, or its turns kept failing)", finished: true,
      detail: `The task keeps these messages and gets them again with the owner's next message to it. Answer the owner yourself if you can, or tell them the task will get them when they next write to it. What it was sent:\n\n${texts.join("\n\n")}` };
    // One pinned note carries the notice and the messages (and its wake).
    // Only when it cannot be saved: the messages in a plain note with a wake,
    // and the notice straight to the chat, so neither is lost.
    if (this.noticeToMain(record.parentKey, notice, cause, record)) return;
    this.deps.queuePendingNote(record.parentKey, formatTomoEvent("subsession-unanswered",
      `Sub-session ${record.id} ("${record.title}") is finished and could not answer what it was sent (it was stopped, or its turns kept failing). The task keeps these messages and gets them again with the owner's next message to it. What it was sent:\n\n${texts.join("\n\n")}`,
      { name: record.id }));
    this.host.outward(() => this.deps.wakeScope(record.parentKey, formatTomoEvent("subsession-unanswered",
      "A finished sub-session could not answer what it was sent; the messages are in a note above. Answer the owner yourself if you can, or tell them the task will get the messages again when they next write to it.",
      { name: "check" }), record.id));
    this.tellDirect(record, notice);
  }

  /**
   * A task that failed may still hold what the owner said to it and it never
   * answered: the notice hands that back (the record, and those inputs with
   * it, is forgotten 30 days on).
   */
  reportFailure(record: SubsessionRecord, notice: OwnerText, cause: NoticeCause): void {
    const unanswered = record.pendingInput.filter(isOwnerInput);
    if (unanswered.length === 0) {
      this.tellScope(record, notice, cause);
      return;
    }
    const list = unanswered.slice(0, UNANSWERED_MAX).map((i) => `• ${truncate((i.words ?? i.text).trim(), UNANSWERED_EXCERPT)}`).join("\n");
    this.tellScope(record, ownerT("subsessions")("withUnanswered", { notice, count: unanswered.length, list }), cause);
    this.handBack(record);
  }

  /**
   * The owner's unanswered input, in full, to the owning session as a pinned
   * note: the one copy that outlives the record. Marked on the record once the
   * note is on disk; until then the sweep keeps the record and tries again.
   */
  handBack(record: SubsessionRecord): boolean {
    const unanswered = record.pendingInput.filter(isOwnerInput);
    const note = formatTomoEvent("subsession-handback", [
      `Sub-session ${record.id} ("${record.title}") failed before it answered ${unanswered.length === 1 ? "this message" : `these ${unanswered.length} messages`} passed on for the owner. Here in full; decide with the owner whether ${unanswered.length === 1 ? "it still needs" : "they still need"} doing:`,
      ...unanswered.map((i, n) => `${n + 1}. ${(i.words ?? i.text).trim()}`),
    ].join("\n\n"), { name: record.id });
    if (!this.deps.queuePendingNote(record.parentKey, note)) {
      log.warn({ id: record.id }, "Could not write a failed sub-session's handback note; the record is kept and it is tried again");
      return false;
    }
    try {
      this.store.update(record.id, (r) => { r.handedBack = true; });
    } catch (err) {
      log.error({ err, id: record.id }, "Could not mark a sub-session's input handed back");
      return false;
    }
    return true;
  }

  private noticeSeq = 0;

  /** Strictly increasing within the process; a label only (a task's notice note is never matched by name). */
  private nextNoticeOccurrence(): number {
    this.noticeSeq = Math.max(this.noticeSeq + 1, this.host.now());
    return this.noticeSeq;
  }

  /**
   * A harness notice about a task: handed to the owning session
   * (record.parentKey: a group's task to that group, never the owner's DM)
   * as a pinned note with a wake, which decides whether and how the owner
   * hears it; only when that note cannot be saved does it go straight to
   * the chat (tellDirect), so it is never lost.
   */
  tellScope(record: SubsessionRecord, notice: OwnerText, cause: NoticeCause, told?: () => void): void {
    if (this.noticeToMain(record.parentKey, notice, cause, record)) {
      told?.();
      return;
    }
    this.tellDirect(record, notice, told);
  }

  /**
   * The notice as a PINNED `subsession-message` note on `key` (never dropped
   * by the note cap, kept across a restart, which wakes for it again), and a
   * merged silent wake there. Named by the task and the notice's words: the
   * same notice while the first is still unread adds nothing. False when it
   * could not be saved (or nothing would wake for it): the caller sends it
   * straight to the chat instead.
   */
  private noticeToMain(key: string, notice: OwnerText, cause: NoticeCause, record?: SubsessionRecord): boolean {
    if (!this.deps.messageWake) return false;
    const name = noticeNoteName(record?.id, notice, cause, record ? this.nextNoticeOccurrence() : 0);
    let saved = false;
    try {
      // Only a notice about the list itself is ever said twice (at each start
      // while it holds); a task's notice is one event each time, never matched.
      saved = (!record && this.deps.hasPendingNote(key, (n) => messageNoteNameOf(n) === name))
        || this.deps.queuePendingNote(key, formatNoticeNote(notice, cause, name, record));
    } catch (err) {
      log.error({ err, id: record?.id }, "Could not queue a sub-session notice for the main session; sending it to the chat");
    }
    if (!saved) {
      log.warn({ id: record?.id, kind: cause.kind }, "Sub-session notice could not be handed to the main session; sending it to the chat");
      this.host.withdrawMessageNote(key, (n) => messageNoteNameOf(n) === name);
      return false;
    }
    this.host.wakeForMessages(key);
    return true;
  }

  /**
   * The fallback for a notice whose note could not be saved: straight to the
   * owning scope's chat, and a note so the owning session knows it was said.
   */
  private tellDirect(record: SubsessionRecord, notice: OwnerText, told?: () => void): void {
    this.deps.queuePendingNote(record.parentKey, formatTomoEvent("subsession-activity",
      `The harness told the owner about sub-session ${record.id} ("${record.title}"): ${truncate(notice, ACTIVITY_NOTE_EXCERPT)}`,
      { name: record.id }));
    this.host.outward(() => { void this.deps.noticeToScope(record.parentKey, notice).then(told).catch((err) => log.warn({ err, id: record.id }, "Sub-session notice failed")); });
  }

  /**
   * A notice about sub-sessions as a whole (no task): to the owner's main
   * session, like a task's notice. Straight to the owner's DM when the
   * session registry cannot be read (the main session cannot load its own
   * conversation then either), when the owner's session is not known, or
   * when the note cannot be saved.
   * `sent`: called once the notice has gone out or its note is on disk (not
   * when it could not be sent, or failed).
   */
  noticeOwner(text: OwnerText, sent?: () => void): void {
    let ownerKey: string | undefined;
    try { ownerKey = this.deps.registryReadable() ? this.deps.ownerKey?.() : undefined; } catch { ownerKey = undefined; }
    if (ownerKey && this.noticeToMain(ownerKey, text, { kind: "subsessions", reason: "a problem with the sub-session list itself" })) {
      sent?.();
      return;
    }
    this.host.outward(() => {
      void this.deps.noticeOwner(text).then((ok) => { if (ok !== false) sent?.(); else log.warn("Sub-session notice not sent: no reachable owner DM"); },
        (err: unknown) => log.warn({ err }, "Sub-session notice failed"));
    });
  }

  /**
   * Why a task that has finished a turn is failed for having no
   * conversation, and the owner's notice: `reason` and failedNoSession,
   * except for a conversation on OpenCode while the switch is off, which
   * says so.
   */
  noConversation(record: SubsessionRecord, reason: string): { reason: string; notice: OwnerText } {
    let off: boolean;
    try { off = this.deps.opencode?.strandedWhileOff(record.sessionKey) === true; } catch { off = false; }
    return off
      ? { reason: "its conversation is on OpenCode, and runtimes.opencode is off", notice: ownerT("subsessions")("failedOpencodeOff", { id: record.id, title: record.title }) }
      : { reason, notice: ownerT("subsessions")("failedNoSession", { id: record.id, title: record.title }) };
  }
}
