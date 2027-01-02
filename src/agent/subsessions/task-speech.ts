/**
 * What a task says: task_reply (an answer, or unprompted news), task_ask (a
 * question for the owning session) and the fallback send of a turn's plain
 * text. Its words stay in the web panel or go to the owning session as a
 * pinned note with a wake; a question's note and the wait on it are written
 * together. Its own state is the throttle on unprompted wakes; what a turn
 * already said is on the service's TurnInFlight and TurnTally.
 */
import { log } from "../../logger.js";
import { formatTomoEvent, neutralizeTomoEventTags } from "../../tomo-event.js";
import { type SubsessionStore, type TransitionOptions, type TransitionOutcome } from "./store.js";
import type { SubsessionEvent } from "./state-machine.js";
import { type BackendTraits } from "./backend.js";
import { defuseAttachmentTags, extractAttachments, hasAttachmentTag, trimBlock } from "../text-utils.js";
import { isPeerWakeNote, isProjectAskNote, isProjectMessageNote, isProjectReplyNote, isReportNote, isTaskEndedNote, formatMessageNote, messageNoteName, messageNoteNameOf, parseMessageNoteName, type NoteKind, type SpeakKind } from "./notes.js";
import { TERMINAL_STATUSES, lastInputSeq, type SubsessionInput, type SubsessionRecord } from "./types.js";
import type { SpeakResult } from "./service-types.js";
import { CONVERSATION_TEXT_MAX, isOwnerInput, pushConversation } from "./record-helpers.js";
import { truncate } from "../../truncate.js";
import { choicesForModel, type Choices } from "../../owner-questions/options.js";
import { isGroupSessionKey } from "../../sessions/keys.js";
import { REPORT_NOTE_EXCERPT } from "./report-delivery.js";
import { scopeTools } from "./scope-tools.js";
import { NotifyWakeLimiter } from "./notify-wake.js";
import type { ServiceHost, TaskRef } from "./service-host.js";
import { type TurnInFlight, type TurnTally } from "./turn-plan.js";

/** A cloud task's message named a file or a sticker. */
const NO_CLOUD_FILES = "files and stickers can't be sent from the cloud sandbox. Put what matters in the text and send it again with no \"MEDIA:\" or \"STICKER:\" in it.";

/** What the task's speech needs from the service. All read at call time. */
export interface TaskSpeechHost extends ServiceHost {
  /** Dispatch is open (start() ran). */
  open(): boolean;
  /** The service's own per-turn state (see TurnInFlight, TurnTally), read here and marked through `tallyOf`. */
  readonly inflight: Pick<ReadonlyMap<string, TurnInFlight>, "get">;
  readonly tally: Pick<ReadonlyMap<string, TurnTally>, "get">;
  tallyOf(id: string): TurnTally;
  /** Inputs a completed turn carried whose result could not be written (SubsessionService.unsavedSeen). */
  readonly unsavedSeen: Pick<ReadonlyMap<string, number>, "get">;
  /** Tasks owed a "continue": one that now waits on its question is owed none. */
  readonly continueOwed: Pick<Set<string>, "delete">;
  traitsOf(record: TaskRef): BackendTraits;
  transitionThen(id: string, event: SubsessionEvent, opts?: TransitionOptions): { outcome: TransitionOutcome; after: () => void };
  schedule(): void;
}

export class TaskSpeech {
  constructor(private readonly host: TaskSpeechHost) {}

  private get deps() { return this.host.deps(); }
  private get store(): SubsessionStore { return this.deps.store; }

  /** How often a task's unprompted messages may wake the main session (notify-wake.ts). */
  readonly notifyWakes = new NotifyWakeLimiter({
    now: () => this.host.now(),
    open: () => this.host.open(),
    hasPendingNote: (parentKey, match) => this.deps.hasPendingNote(parentKey, match),
    wakeForMessages: (parentKey) => this.wakeForMessages(parentKey),
  });

  /** A message sent as unprompted news, whatever the turn carries (no tool calls this; task_reply picks the kind). */
  async notify(key: string, text: string, news: "notify" | "update" = "notify"): Promise<SpeakResult> {
    return this.speak(key, news, text);
  }

  /**
   * task_reply: an answer when the turn carries a message the owner wrote,
   * otherwise unprompted news. That decides only the note's heading and whether
   * a panel answer stays in the panel.
   */
  async reply(key: string, text: string, news: "notify" | "update" = "notify"): Promise<SpeakResult> {
    const record = this.host.safeByKey(key);
    return this.speak(key, record && this.answersOwner(record) ? "reply" : news, text);
  }

  /** task_ask: sent first, then the task waits for the answer; a failed send leaves the status unchanged. */
  async ask(key: string, question: string, choices?: Choices): Promise<SpeakResult> {
    const record = this.store.byKey(key);
    if (!record) return { ok: false, error: "No task record for this session." };
    if (record.status !== "active" && record.status !== "waiting") {
      return { ok: false, error: `task_ask needs an active task; this one is ${record.status}. Use task_reply to answer the owner, or task_reopen first.` };
    }
    // Input this turn does not carry is pending; waiting now would strand it,
    // so the guard (judged under the lock) keeps the task as it is.
    const guard = (r: SubsessionRecord) => (r.pendingInput.some((i) => i.seq > (this.host.inflight.get(r.id)?.through ?? 0))
      ? "input is pending that this turn does not carry" : undefined);
    if (!this.host.traitsOf(record).localFiles && hasAttachmentTag(question)) return { ok: false, error: NO_CLOUD_FILES };
    return this.askViaMain(record, trimBlock(question), guard, choices);
  }

  /**
   * The question's note and the wait (`askViaMain`) commit in one transaction,
   * so neither stands without the other. A guard refusing the wait (input
   * pending) rolls the note back: the task reads that input first.
   */
  private askViaMain(record: SubsessionRecord, question: string, guard: (r: SubsessionRecord) => string | undefined, choices?: Choices): SpeakResult {
    if (TERMINAL_STATUSES.has(record.status)) return { ok: false, error: `This task is ${record.status}; nothing more is sent.` };
    if (!question) return { ok: false, error: "text is empty" };
    const asked = choices ? `${question}\n\nOptions:\n${choicesForModel(choices)}` : question;
    let waiting = false;
    // Runs inside the note's transaction (see handToMain): what the wait
    // ends (an earlier question) is taken back only once both committed.
    let after: (() => void) | undefined;
    const result = this.handToMain(record, "ask", asked, (name, at) => {
      const t = this.host.transitionThen(record.id, "ask", {
        reason: `asked the main session: ${truncate(question, 200)}`,
        guard,
        // The main session's task_message with the answer is marked as that answer.
        patch: (r) => { r.askViaMain = { at, text: asked, note: name }; },
      });
      waiting = t.outcome.ok;
      after = t.after;
      // A group's question stays words: its members can read it, and only the owner's chat takes an answer.
      if (waiting && choices && !isGroupSessionKey(record.parentKey)) this.deps.questions?.taskAsked(record.parentKey, record.id, at, question, choices);
      return t.outcome.ok;
    }, choices && !isGroupSessionKey(record.parentKey) ? question : undefined);
    if (result.ok && waiting) this.host.safely(() => after?.(), "take back the question an ask replaced");
    if (!result.ok) return result;
    if (!waiting) {
      return { ok: true, via: "main", waiting: false, withdrawn: true };
    }
    this.host.continueOwed.delete(record.id);
    this.host.schedule();
    return { ...result, waiting: true };
  }

  speak(key: string, kind: NoteKind, text: string): SpeakResult {
    const record = this.store.byKey(key);
    if (!record) return { ok: false, error: "No task record for this session." };
    if (TERMINAL_STATUSES.has(record.status)) return { ok: false, error: `This task is ${record.status}; nothing more is sent.` };
    let body = trimBlock(text);
    if (!body) return { ok: false, error: "text is empty" };
    // A cloud task's files are in its sandbox: a tag would name a file on this
    // machine. Its tools say so; a turn's plain text has nobody to tell.
    if (!this.host.traitsOf(record).localFiles && hasAttachmentTag(body)) {
      if (kind !== "fallback") return { ok: false, error: NO_CLOUD_FILES };
      body = defuseAttachmentTags(body);
    }
    // An answer to the owner's message from the web task panel stays there.
    // Not one with a file: the panel shows text only, so the main session sends it.
    if ((kind === "reply" || kind === "fallback") && !carriesAttachment(body) && this.answersPanel(record)) return this.keepInPanel(record, kind, body);
    return this.handToMain(record, kind, body);
  }

  /** Did the owner write every owner input of this turn in the panel? Only then does the answer stay there. */
  private answersPanel(record: SubsessionRecord): boolean {
    const owner = this.ownerInputsInFlight(record);
    return owner.length > 0 && owner.every((i) => i.source === "panel");
  }

  /** Does the turn carry the owner's own words? Then task_reply is an answer, not news. */
  private answersOwner(record: SubsessionRecord): boolean {
    return this.ownerInputsInFlight(record).length > 0;
  }

  /** The owner's inputs the turn in flight carries. */
  private ownerInputsInFlight(record: SubsessionRecord): SubsessionInput[] {
    const through = this.host.inflight.get(record.id)?.through;
    if (through === undefined) return [];
    let current: SubsessionRecord | undefined;
    try { current = this.store.get(record.id); } catch { current = record; }
    // From each input's stored origin only, never its text: a direct message
    // and a relay carrying the owner's own words both count; a note the main
    // session wrote itself, or the harness's own input, never does.
    return (current ?? record).pendingInput.filter((i) => i.seq <= through && isOwnerInput(i));
  }

  /**
   * An answer to a panel message: recorded in the conversation (shown in the
   * panel, mirrored to the owning session), not sent. A failed write leaves it
   * undelivered.
   */
  private keepInPanel(record: SubsessionRecord, kind: SpeakKind, body: string): SpeakResult {
    const at = this.host.now();
    const through = this.host.inflight.get(record.id)?.through ?? 0;
    let written = false;
    try {
      written = !!this.store.update(record.id, (r) => {
        // A retried turn's same answer, written by an earlier attempt carrying
        // the same inputs, is not added again (each used once per turn).
        const text = truncate(body, CONVERSATION_TEXT_MAX);
        const first = r.pendingInput.at(0)?.seq ?? Infinity;
        const seenThrough = Math.max(r.seenThrough, this.host.unsavedSeen.get(r.id) ?? 0);
        const used = this.host.inflight.get(r.id)?.panelRepeatsUsed ?? new Set<number>();
        const repeat = r.sent.find((m) => m.via === "panel" && m.kind === kind && m.text === body && m.answers !== undefined
          && m.answers >= first && m.answers <= seenThrough && !used.has(m.at));
        if (repeat) {
          used.add(repeat.at);
          return;
        }
        r.sent.push({ at, kind, text: body, via: "panel", answers: through });
        pushConversation(r, { at, from: "task", kind, text });
      });
    } catch (err) {
      log.error({ err, id: record.id }, "Could not record a sub-session's answer in the web panel");
    }
    this.markDelivery(record.id, body, written);
    if (!written) return { ok: false, error: "the answer could not be saved for the web panel; try again." };
    if (kind !== "fallback") this.host.tallyOf(record.id).spoke = true;
    // The round's end wakes the owning session to see it (mirrorAfterRound), as for any panel message.
    return { ok: true, via: "panel" };
  }

  /**
   * Hand the task's words to the owning session (its parentKey, never the
   * owner's DM for a group's task) as a pinned `subsession-message` note plus a
   * merged wake. The task is told so only once the note is on disk; a failed
   * write is taken back and the task told to retry. Named by its words, so a
   * retry while the first is unread adds nothing. `commit` (task_ask's wait)
   * runs right after the save with no await; if it declines, the note goes.
   * `bare`: the question without its options, for the task's conversation: its page shows those as rows.
   */
  private handToMain(record: SubsessionRecord, kind: NoteKind, body: string, commit?: (name: string, at: number) => boolean, bare?: string): SpeakResult {
    const at = this.host.now();
    // The inputs the turn answers name it too: the same words answering
    // another message are another message.
    const through = this.host.inflight.get(record.id)?.through ?? 0;
    const name = messageNoteName(record.id, kind, body, through);
    // An unread note of the same words from an earlier attempt of this turn
    // (named by inputs this turn carries again, the ones that may have been
    // seen) is the same message, even if newer input joined the batch.
    const current = this.host.safeGet(record.id) ?? record;
    const first = current.pendingInput.at(0)?.seq ?? Infinity;
    const seenThrough = Math.max(current.seenThrough, this.host.unsavedSeen.get(record.id) ?? 0);
    // Each unread note stands for one message per turn: the same words said
    // twice in a turn (two messages answered alike) are two.
    const used = this.host.inflight.get(record.id)?.notesUsed ?? new Set<string>();
    const exact = (n: string) => messageNoteNameOf(n) === name;
    let matched: string | undefined;
    const own = (n: string) => {
      const other = messageNoteNameOf(n);
      if (!other || used.has(other)) return false;
      const parsed = other === name ? undefined : parseMessageNoteName(other);
      const same = other === name || (!!parsed && parsed.id === record.id && parsed.kind === kind && parsed.digest === name.slice(name.lastIndexOf(":") + 1)
        && parsed.through >= first && parsed.through <= seenThrough);
      if (same) matched = other;
      return same;
    };
    const already = this.deps.hasPendingNote(record.parentKey, own);
    used.add(matched ?? name);
    // The note and task_ask's wait in one transaction (see askViaMain).
    const together = !already && !!commit;
    let refused = false;
    if (!already) {
      const note = formatMessageNote(record, kind, body, name, this.host.inflight.get(record.id)?.retry === true, this.host.traitsOf(record).localFiles, bare !== undefined);
      let saved = false;
      try {
        saved = together
          ? this.deps.queuePendingNoteWith(record.parentKey, note, () => {
            if (!commit!(name, at)) {
              refused = true;
              throw new Error("the wait was refused");
            }
          })
          : this.deps.queuePendingNote(record.parentKey, note);
      } catch (err) {
        log.error({ err, id: record.id }, "Could not queue a sub-session's message note");
      }
      if (together && refused) {
        used.delete(name);
        return { ok: true, via: "main", withdrawn: true };
      }
      if (!saved) {
        used.delete(name);
        if (!together) this.withdrawMessageNote(record.parentKey, exact);
        this.markDelivery(record.id, body, false);
        return { ok: false, error: "it could not be handed to the main session (saving it failed); try again." };
      }
    }
    if (commit && !together) {
      let committed = false;
      try {
        // The wait names the note that holds the question: the earlier
        // attempt's when that one is still unread.
        committed = commit(matched ?? name, at);
      } finally {
        // A wait that was refused or threw: the question does not stand
        // (a note an earlier, identical ask still waits on is left alone).
        const held = matched ?? name;
        if (!committed && (!already || current.askViaMain?.note !== held)) this.withdrawMessageNote(record.parentKey, (n) => messageNoteNameOf(n) === held);
      }
      if (!committed) return { ok: true, via: "main", withdrawn: true };
    }
    this.markDelivery(record.id, body, true);
    if (kind !== "fallback") this.host.tallyOf(record.id).spoke = true;
    if (!already) {
      // The note is the durable copy; the record's log is for task_progress and
      // the panel (marked so the mirror does not show it twice).
      this.host.safely(() => this.store.update(record.id, (r) => {
        const said = kind === "update" ? "notify" : kind;
        r.sent.push({ at, kind: said, text: body, via: "main" });
        pushConversation(r, { at, from: "task", kind: said, text: truncate(bare ?? body, CONVERSATION_TEXT_MAX), noted: true });
      }), "record a message handed to the main session");
    }
    if (kind === "notify" && !record.projectTask) {
      // The same message again (a retried turn): no new note, and it keeps the
      // wake it had (held, or the one already sent and its retries).
      const heldUntil = already ? this.notifyWakes.heldAt(record.id, matched ?? name) : this.notifyWakes.wake(record, name);
      return heldUntil === undefined ? { ok: true, via: "main" } : { ok: true, via: "main", heldUntil };
    }
    this.wakeForMessages(record.parentKey);
    return { ok: true, via: "main" };
  }

  /**
   * At start: a question still waited on that no note holds (asked straight
   * of the owner under the retired `ownerMessages: "direct"`) is handed to
   * the owning session now, as a fresh ask. The note and its name on the
   * question commit together, so it goes once.
   */
  reissueQuestions(): void {
    for (const task of this.store.list()) {
      const ask = task.askViaMain;
      if (task.status !== "waiting" || task.waitingOn !== "owner" || !ask || ask.note) continue;
      const name = messageNoteName(task.id, "ask", ask.text, lastInputSeq(task));
      const note = formatMessageNote(task, "ask", ask.text, name, false, this.host.traitsOf(task).localFiles);
      this.host.safely(() => {
        const saved = this.deps.queuePendingNoteWith(task.parentKey, note, () => {
          const updated = this.store.update(task.id, (r) => { if (r.askViaMain && !r.askViaMain.note && r.askViaMain.at === ask.at) r.askViaMain.note = name; });
          if (updated?.askViaMain?.note !== name) throw new Error("the question no longer stands");
        });
        if (saved) {
          log.info({ id: task.id }, "Handed a question asked before the upgrade to the owning session");
          this.wakeForMessages(task.parentKey);
        }
      }, "hand an earlier question to the owning session");
    }
  }

  withdrawMessageNote(parentKey: string, match: (note: string) => boolean): boolean {
    let found = false;
    this.host.safely(() => { found = this.deps.withdrawPendingNote?.(parentKey, match) ?? false; }, "withdraw a task message note");
    return found;
  }

  /**
   * The task stopped waiting on its question by anything but the answer: the
   * note is taken back if unread, else the session is told not to ask the owner.
   * `picked`: they chose one of its options, and the task has that.
   */
  retractQuestion(record: SubsessionRecord, ask: NonNullable<SubsessionRecord["askViaMain"]>, why: string, picked = false): void {
    const name = ask.note;
    if (name && this.withdrawMessageNote(record.parentKey, (n) => messageNoteNameOf(n) === name)) return;
    this.host.safely(() => {
      this.deps.queuePendingNote(record.parentKey, formatTomoEvent("subsession-message", neutralizeTomoEventTags([
        `Sub-session ${record.id} ("${record.title}") no longer waits on its question (${why}):`,
        truncate(ask.text, REPORT_NOTE_EXCERPT),
        "",
        picked ? "The owner picked an option, and the sub-session has been told which. Don't ask them, and don't pass the pick on."
          : `Don't put it to the owner now. If you already did and they answer, you may still pass it on with ${scopeTools(record.parentKey).message}, as information.`,
      ].join("\n")), { name: `${record.id}:retract-${ask.at}` }));
      // Soon, not with whatever turn comes next: the session may be about to ask.
      this.wakeForMessages(record.parentKey);
    }, "tell the owning session a question no longer stands");
  }

  /** A silent turn on the owning session for its unread `subsession-message` notes. */
  wakeForMessages(parentKey: string): void {
    if (!this.deps.messageWake) return;
    this.host.outward(() => this.deps.messageWake!(parentKey));
  }

  /** Is a message or report note the message wake is for still unread? A message note whose wake is held does not count. */
  hasWakeNote(parentKey: string): boolean {
    return this.deps.hasPendingNote(parentKey, (n) => isReportNote(n) || isProjectMessageNote(n) || isProjectReplyNote(n) || isProjectAskNote(n) || isPeerWakeNote(n) || isTaskEndedNote(n)
      || (messageNoteNameOf(n) !== undefined && !this.notifyWakes.isHeldNote(n)));
  }

  /** Track a message that did or did not reach its destination (see TurnTally.undelivered). */
  private markDelivery(id: string, words: string, delivered: boolean): void {
    if (delivered) this.host.tally.get(id)?.undelivered.delete(words);
    else this.host.tallyOf(id).undelivered.add(words);
  }
}

/** A file or sticker the senders would send (extractAttachments). */
function carriesAttachment(text: string): boolean {
  const { mediaPaths, stickerIds } = extractAttachments(text);
  return mediaPaths.length > 0 || stickerIds.length > 0;
}
