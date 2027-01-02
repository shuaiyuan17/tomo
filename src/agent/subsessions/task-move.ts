/**
 * Moving a task between the owner's main conversation and a project
 * (`task_move`). One write changes who the task answers to and carries its
 * unread notes along, so the owner is told each thing by one conversation.
 */
import { log } from "../../logger.js";
import { formatTomoEvent, neutralizeTomoEventTags } from "../../tomo-event.js";
import { truncate } from "../../truncate.js";
import { askNoteName, formatMessageNote, messageNoteName, messageNoteNameOf, reportNoteNameOf } from "./notes.js";
import { holdInput, inputQueueFull } from "./record-helpers.js";
import { REPORT_NOTE_EXCERPT, formatReportNote } from "./report-delivery.js";
import { scopeTools } from "./scope-tools.js";
import type { ServiceHost } from "./service-host.js";
import { OPEN_STATUSES, TERMINAL_STATUSES, appendInput, HARNESS, lastInputSeq, reportNumber, type SubsessionRecord } from "./types.js";

export type TaskMoveResult =
  | { ok: true; record: SubsessionRecord; from: string; notes: number; report?: number; ask?: string }
  | { ok: false; error: string };

/** What a move needs from the service. All read at call time. */
export interface TaskMoveHost extends ServiceHost {
  /** A turn of the task runs, or is being started. */
  busy(record: SubsessionRecord): boolean;
  /** Why `parentKey` may not hold this open task too (SpawnAdmission.slotProblem, the task itself not counted). */
  slotProblem(parentKey: string, except: string): string | undefined;
  /** The task's live session goes, so its next turn is built for the new owner. */
  close(record: SubsessionRecord): void;
  /** The held wake for the task's unprompted messages follows it (NotifyWakeLimiter.moved). */
  moveHeldWake(id: string, to: string): void;
  wakeForMessages(parentKey: string): void;
  localFiles(record: SubsessionRecord): boolean;
}

/** The record as the conversation it goes to is told of it: a note names that one's tools, and only a project's task is told of as one. */
function asReadFrom(record: SubsessionRecord, to: string, ownersMain: boolean): SubsessionRecord {
  const there: SubsessionRecord = { ...record, parentKey: to };
  if (ownersMain) delete there.projectTask;
  return there;
}

/** Its latest report's note, written again for where it goes; any other note as it is. */
const reportFor = (there: SubsessionRecord, note: string): string =>
  there.report !== undefined && reportNoteNameOf(note) === `${there.id}#${reportNumber(there)}` ? formatReportNote(there) : note;

export class TaskMove {
  constructor(private readonly host: TaskMoveHost) {}

  private get deps() { return this.host.deps(); }

  /** How a conversation is named to another one. */
  private named(key: string, ownerKey: string): string {
    if (key === ownerKey) return "the owner's main conversation";
    const title = this.deps.projectOf?.(key)?.title;
    return title === undefined ? "a project" : `the project "${title}"`;
  }

  /**
   * Move task `id` to `to` (the owner's main conversation, or a project), on
   * the word of the owner's main conversation `ownerKey`. Refused for a task
   * that conversation does not reach (a group's), one that runs outside this
   * machine's own sessions, and one whose turn is running.
   */
  move(ownerKey: string, id: string, to: string): TaskMoveResult {
    if (this.deps.ownerKey?.() !== ownerKey) return { ok: false, error: "only the owner's main conversation moves a sub-session." };
    const record = this.host.safeGet(id);
    const from = record?.parentKey;
    // A group's task is not named apart from one that does not exist: it never reaches the owner's own conversation.
    if (!record || from === undefined || !(from === ownerKey || this.deps.projectOf?.(from))) return { ok: false, error: `no sub-session ${id} in the owner's main conversation or a project.` };
    const refused = this.refusal(record, from, to, ownerKey);
    if (refused) return { ok: false, error: refused };
    const open = OPEN_STATUSES.has(record.status);
    const full = open ? this.host.slotProblem(to, record.id) : undefined;
    if (full) return { ok: false, error: full };

    const ask = record.askViaMain;
    // A record from before questions were named has none: its question is taken as read, and put again under a name of its own.
    const askName = ask && (ask.note ?? messageNoteName(record.id, "ask", ask.text, lastInputSeq(record)));
    const askable = ask !== undefined && this.deps.questions?.taskHasOptions(record.id, ask.at) === true;
    const there = asReadFrom(record, to, to === ownerKey);
    const askNote = (): string => formatMessageNote(there, "ask", ask!.text, askName!, false, this.host.localFiles(record), askable);
    const mine = (note: string): boolean => {
      const name = reportNoteNameOf(note) ?? messageNoteNameOf(note);
      return name !== undefined && (name.startsWith(`${record.id}:`) || name.startsWith(`${record.id}#`));
    };
    let told: { report?: number; ask?: string } = {};
    let updated: SubsessionRecord | undefined;
    let answered = false;
    const at = this.host.now();
    // The question reads as it should where it goes: what it says of asking the owner differs between the two.
    const moved = this.deps.movePendingNotes?.(from, to, mine, (note) => (ask && askNoteName(note) === askName ? askNote() : reportFor(there, note)), (notes) => {
      // What the conversation it leaves had already read does not come along as a note: the new one is told of it here.
      const reportRead = record.status === "finished" && record.reportDelivered === true && !notes.some((n) => reportNoteNameOf(n) === `${record.id}#${reportNumber(record)}`);
      const askRead = ask !== undefined && !notes.some((n) => askNoteName(n) === askName);
      told = { ...(reportRead ? { report: reportNumber(record) } : {}), ...(askRead ? { ask: ask.text } : {}) };
      return {
        from: from === ownerKey ? [] : [this.leftNote(record, to, ownerKey, at, askRead)],
        to: [
          ...(to === ownerKey ? [] : [this.arrivedNote(record, from, to, ownerKey, at, reportRead)]),
          ...(askRead ? [askNote()] : []),
        ],
      };
    }, () => {
      // The options it put to the owner are taken back where it was, in this write: an answer that came first stands, one that comes after finds nothing to pick.
      // A pick made there is in the hands of the conversation the task is in, which alone reaches the task.
      if (ask && this.deps.questions?.taskMoved(record.id, ask.at, to) === "picked") {
        answered = true;
        throw new Error("the owner picked an option that is not passed on yet");
      }
      updated = this.deps.store.update(record.id, (r) => {
        if (r.parentKey !== from) throw new Error("the task moved meanwhile");
        r.parentKey = to;
        // A root id is meaningful only inside its original project.
        if (r.projectTask) {
          delete r.projectTask.root;
          delete r.projectTask.post;
          if (to === ownerKey) delete r.projectTask;
        }
        delete r.resolved;
        if (r.askViaMain && r.askViaMain.at === ask?.at) r.askViaMain.note = askName!;
        // Whoever asked for the move hears of its end once; back under them, their own report says it.
        if (to === ownerKey || !open) delete r.origin;
        else r.origin = ownerKey;
        if (TERMINAL_STATUSES.has(r.status) || inputQueueFull(r)) return;
        const news = formatTomoEvent("subsession-continue", `The owner's main conversation moved this task: you now answer to ${this.named(to, ownerKey)}, not ${this.named(from, ownerKey)}. Your messages, questions and report go there from now on, and what you may read and write in memory changed with it (your tools say what holds now). The task itself is unchanged.`);
        if (r.status === "active" || r.status === "queued") appendInput(r, news, HARNESS);
        else holdInput(r, news, HARNESS);
      });
      if (!updated) throw new Error("the task is gone");
    });
    if (answered) {
      const passOn = from === ownerKey
        ? `Pass the answer on first (task_message ${record.id}), then move it.`
        : `They picked it in ${this.named(from, ownerKey)}, which passes it on to the task: move it once ${record.id} is at work again. If that does not come, a message the owner writes to the task themselves takes the pick along.`;
      return { ok: false, error: `the owner picked an option as their answer to ${record.id}'s question, and it still waits for it. ${passOn} Nothing changed.` };
    }
    if (moved === undefined || !updated) return { ok: false, error: "the move could not be saved; nothing changed. Try again later." };
    log.info({ id: record.id, from, to, notes: moved.length }, "Sub-session moved");
    const done = updated;
    this.host.safely(() => this.host.close(done), "close a moved task's session");
    this.host.safely(() => this.host.moveHeldWake(done.id, to), "move a held wake");
    if (from !== ownerKey) this.host.wakeForMessages(from);
    if (to !== ownerKey || moved.length > 0 || told.ask !== undefined) this.host.wakeForMessages(to);
    return { ok: true, record: done, from, notes: moved.length, ...told };
  }

  /** Why this task does not move to `to`, when it does not. */
  private refusal(record: SubsessionRecord, from: string, to: string, ownerKey: string): string | undefined {
    if (to !== ownerKey && !this.deps.projectOf?.(to)) return `${to} is not the owner's main conversation or a project of theirs.`;
    if (to === from) return `${record.id} is already in ${this.named(to, ownerKey)}.`;
    if (record.status === "archived") return `${record.id} is archived; there is nothing to move.`;
    if (record.backend !== undefined) return `${record.id} runs ${record.backend === "managed" ? "in the cloud" : "in an agent CLI"}; only a task in one of this machine's own sessions is moved. A project holds no such task.`;
    if (this.host.busy(record)) return `${record.id} is in the middle of a turn. Try again when it is done, or stop the turn first.`;
    return undefined;
  }

  private arrivedNote(record: SubsessionRecord, from: string, to: string, ownerKey: string, at: number, reportRead: boolean): string {
    return formatTomoEvent("subsession-message", neutralizeTomoEventTags([
      `Sub-session ${record.id} ("${record.title}") was moved here from ${this.named(from, ownerKey)}, by the owner's main conversation. It is yours now: its messages, questions and report come to you, and ${scopeTools(to).record} ${record.id} shows its brief and where it stands (${record.status}).`,
      ...(reportRead ? [`It has finished already: its report #${reportNumber(record)} was read where it was before and is not handed over again. ${scopeTools(to).record} ${record.id} shows it.`] : []),
      "This is the harness telling you what changed, not a request from the owner: nothing here asks you to start anything.",
    ].join("\n")), { name: `${record.id}:moved-${at}` });
  }

  private leftNote(record: SubsessionRecord, to: string, ownerKey: string, at: number, askRead: boolean): string {
    return formatTomoEvent("subsession-message", neutralizeTomoEventTags([
      `Sub-session ${record.id} ("${record.title}") was moved to ${this.named(to, ownerKey)}, by the owner's main conversation. It is no longer yours: its messages and report go there, and the task tools here no longer reach it.`,
      ...(askRead ? ["Its question is not yours to put to the owner any more:", truncate(record.askViaMain!.text, REPORT_NOTE_EXCERPT), "If you already asked them, say that the task moved and their answer goes there."] : []),
    ].join("\n")), { name: `${record.id}:moved-${at}` });
  }
}
