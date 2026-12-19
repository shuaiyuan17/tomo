/**
 * What a task says: task_reply (an answer, or unprompted news), task_ask (a
 * question only the owner can answer) and the fallback send of a turn's plain
 * text. Its words stay in the web panel or go to the owning session as a
 * pinned note with a wake; a question's note and the wait on it are written
 * together. Its own state is the throttle on unprompted wakes; what a turn
 * already said is on the service's TurnInFlight and TurnTally.
 */
import { log } from "../../logger.js";
import { formatTomoEvent } from "../../tomo-event.js";
import { type SubsessionStore, type TransitionOptions, type TransitionOutcome } from "./store.js";
import type { SubsessionEvent } from "./state-machine.js";
import { type BackendTraits } from "./backend.js";
import { defuseAttachmentTags, hasAttachmentTag } from "../text-utils.js";
import { isReportNote, formatMessageNote, messageNoteName, messageNoteNameOf, parseMessageNoteName, type SpeakKind } from "./notes.js";
import { TERMINAL_STATUSES, type SubsessionInput, type SubsessionRecord } from "./types.js";
import type { SpeakResult } from "./service-types.js";
import { CONVERSATION_TEXT_MAX, isOwnerInput, pushConversation, truncate } from "./record-helpers.js";
import { REPORT_NOTE_EXCERPT } from "./report-delivery.js";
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
  readonly inflight: ReadonlyMap<string, TurnInFlight>;
  readonly tally: ReadonlyMap<string, TurnTally>;
  tallyOf(id: string): TurnTally;
  /** Inputs a completed turn carried whose result could not be written (SubsessionService.unsavedSeen). */
  readonly unsavedSeen: ReadonlyMap<string, number>;
  /** Tasks owed a "continue": one that now waits on its question is owed none. */
  readonly continueOwed: Pick<Set<string>, "delete">;
  traitsOf(record: TaskRef): BackendTraits;
  transitionThen(id: string, event: SubsessionEvent, opts?: TransitionOptions): { outcome: TransitionOutcome; after: () => void };
  schedule(): void;
}

export class TaskSpeech {
  constructor(private readonly host: TaskSpeechHost) {}

  // The service's members under the names the methods below were written with.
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
  async notify(key: string, text: string): Promise<SpeakResult> {
    return this.speak(key, "notify", text);
  }

  /**
   * task_reply, the task's one way to speak: an answer when the turn in
   * flight carries a message the owner wrote to it, otherwise a message it
   * sends unprompted (notify). Which one decides only the note's heading
   * and whether an answer to a panel message stays in the panel.
   */
  async reply(key: string, text: string): Promise<SpeakResult> {
    const record = this.host.safeByKey(key);
    return this.speak(key, record && this.answersOwner(record) ? "reply" : "notify", text);
  }

  /**
   * task_ask: a question only the owner can answer. Sent first, then the
   * task waits for the owner (nothing autonomous wakes it). A send that
   * failed leaves the status as it was, so the task can try again.
   */
  async ask(key: string, question: string): Promise<SpeakResult> {
    const record = this.store.byKey(key);
    if (!record) return { ok: false, error: "No task record for this session." };
    if (record.status !== "active" && record.status !== "waiting") {
      return { ok: false, error: `task_ask needs an active task; this one is ${record.status}. Use task_reply to answer the owner, or task_reopen first.` };
    }
    // Input this turn does not carry — the owner's answer that arrived while
    // the question was being sent, or anything that was already waiting
    // before the ask — is pending, and its kick() found this turn running.
    // Waiting now would strand it (nothing autonomous wakes waiting(owner)),
    // so the guard, judged under the lock, keeps the task as it is and that
    // input is its next turn.
    const guard = (r: SubsessionRecord) => (r.pendingInput.some((i) => i.seq > (this.host.inflight.get(r.id)?.through ?? 0))
      ? "input is pending that this turn does not carry" : undefined);
    if (!this.host.traitsOf(record).localFiles && hasAttachmentTag(question)) return { ok: false, error: NO_CLOUD_FILES };
    return this.askViaMain(record, question.trim(), guard);
  }

  /**
   * The question's note and the wait on it go
   * together, in ONE database transaction (the pending notes and the task
   * table share tomo.db): a task never waits on a question nobody holds, and
   * no question stands for a task that does not wait on it, whatever crashes
   * when. The wait stores the note's name (`askViaMain`). When the guard
   * refuses the wait (input is pending), the note is rolled back with it:
   * the task reads that input first and asks again if it still needs to.
   */
  private askViaMain(record: SubsessionRecord, question: string, guard: (r: SubsessionRecord) => string | undefined): SpeakResult {
    if (TERMINAL_STATUSES.has(record.status)) return { ok: false, error: `This task is ${record.status}; nothing more is sent.` };
    if (!question) return { ok: false, error: "text is empty" };
    let waiting = false;
    // Runs inside the note's transaction (see handToMain): what the wait
    // ends (an earlier question) is taken back only once both committed.
    let after: (() => void) | undefined;
    const result = this.handToMain(record, "ask", question, (name, at) => {
      const t = this.host.transitionThen(record.id, "ask", {
        reason: `asked the owner (through the main session): ${truncate(question, 200)}`,
        guard,
        // The main session's task_message with the answer is marked as that answer.
        patch: (r) => { r.askViaMain = { at, text: question, note: name }; },
      });
      waiting = t.outcome.ok;
      after = t.after;
      return t.outcome.ok;
    });
    if (result.ok && waiting) this.host.safely(() => after?.(), "take back the question an ask replaced");
    if (!result.ok) return result;
    if (!waiting) {
      return { ok: true, via: "main", waiting: false, withdrawn: true };
    }
    this.host.continueOwed.delete(record.id);
    this.host.schedule();
    return { ...result, waiting: true };
  }

  speak(key: string, kind: SpeakKind, text: string): SpeakResult {
    const record = this.store.byKey(key);
    if (!record) return { ok: false, error: "No task record for this session." };
    if (TERMINAL_STATUSES.has(record.status)) return { ok: false, error: `This task is ${record.status}; nothing more is sent.` };
    let body = text.trim();
    if (!body) return { ok: false, error: "text is empty" };
    // A cloud task's files are in its sandbox: a tag would name a file on this
    // machine. Its tools say so; a turn's plain text has nobody to tell.
    if (!this.host.traitsOf(record).localFiles && hasAttachmentTag(body)) {
      if (kind !== "fallback") return { ok: false, error: NO_CLOUD_FILES };
      body = defuseAttachmentTags(body);
    }
    // An answer to the owner's message from the web task panel stays there.
    // Not one with a file: the panel shows text only, so the main session sends it.
    const via = (kind === "reply" || kind === "fallback") && !/^\s*MEDIA:/m.test(body) && this.answersPanel(record) ? "panel" : "main";
    return via === "panel" ? this.keepInPanel(record, kind, body) : this.handToMain(record, kind, body);
  }

  /**
   * Did the owner write every owner input of the turn in flight in the web
   * task panel? Then the task's answer stays in the panel.
   */
  private answersPanel(record: SubsessionRecord): boolean {
    // Only when all of them came from the panel. Mixed with one from the
    // phone or a relay carrying the owner's words, which answer is which
    // cannot be told, so it goes through the main session.
    const owner = this.ownerInputsInFlight(record);
    return owner.length > 0 && owner.every((i) => i.source === "panel");
  }

  /**
   * Does the turn in flight carry the owner's own words (a message to the
   * task, or a relay with theirs attached, such as their answer to task_ask)?
   * Then task_reply is an answer, not news.
   */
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
   * An answer to a panel message: no send. It is
   * recorded in the conversation, which the panel shows, and which the
   * owning session sees through the mirror like any exchange the owner had
   * with the task. A record that cannot be written leaves the answer
   * undelivered (the owner's message stays owed).
   */
  private keepInPanel(record: SubsessionRecord, kind: SpeakKind, body: string): SpeakResult {
    const at = this.host.now();
    const through = this.host.inflight.get(record.id)?.through ?? 0;
    let written = false;
    try {
      written = !!this.store.update(record.id, (r) => {
        // A retried turn's same answer is already there: one an earlier
        // attempt wrote while carrying inputs this turn carries again (they
        // are the ones that may have been seen), each used up once per turn,
        // so the same words answering a newer message still show.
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
   * The task's words go to the owning session as
   * a PINNED `subsession-message` note (never dropped by the note cap, read
   * by its next turn whatever wakes it), plus a merged silent wake there.
   * The task is told they were handed over only once the note is on disk; a
   * note whose write failed is taken back (not left to reach a turn from
   * memory), and the task is told to try again. The owning scope is the
   * record's parentKey: a group-owned task's words go to that group's
   * session, never to the owner's DM.
   *
   * The note is named by its words: the same words handed over again while
   * the first note is still unread (a retry after a failed or cut-short
   * turn, or after an error the task was shown) add nothing.
   *
   * `commit` (task_ask's wait) runs right after the note is saved, with no
   * await between; when it declines, the note is taken back and nothing is
   * recorded.
   */
  private handToMain(record: SubsessionRecord, kind: SpeakKind, body: string, commit?: (name: string, at: number) => boolean): SpeakResult {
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
    // The note and `commit` (task_ask's wait) in ONE transaction: the
    // question is on the main session's queue exactly when the task waits on
    // it. A refused wait rolls the note back with it.
    const together = !already && !!commit;
    let refused = false;
    if (!already) {
      const note = formatMessageNote(record, kind, body, name, this.host.inflight.get(record.id)?.retry === true, this.host.traitsOf(record).localFiles);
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
      // The note is the durable copy; the record's log is for task_status and
      // the panel (marked so the mirror does not show it twice).
      this.host.safely(() => this.store.update(record.id, (r) => {
        r.sent.push({ at, kind, text: body, via: "main" });
        pushConversation(r, { at, from: "task", kind, text: truncate(body, CONVERSATION_TEXT_MAX), noted: true });
      }), "record a message handed to the main session");
    }
    if (kind === "notify") {
      // The same message again (a retried turn): no new note, and it keeps the
      // wake it had (held, or the one already sent and its retries).
      const heldUntil = already ? this.notifyWakes.heldAt(record.id, matched ?? name) : this.notifyWakes.wake(record, name);
      return heldUntil === undefined ? { ok: true, via: "main" } : { ok: true, via: "main", heldUntil };
    }
    this.wakeForMessages(record.parentKey);
    return { ok: true, via: "main" };
  }

  withdrawMessageNote(parentKey: string, match: (note: string) => boolean): boolean {
    let found = false;
    this.host.safely(() => { found = this.deps.withdrawPendingNote?.(parentKey, match) ?? false; }, "withdraw a task message note");
    return found;
  }

  /**
   * A task stopped waiting on a question it handed to the main session, by
   * anything but the answer (the owner wrote to it directly, it was
   * cancelled or failed): the question no longer stands. Its note is taken
   * back if no turn has read it yet; otherwise the session is told, so it
   * does not put the question to the owner.
   */
  retractQuestion(record: SubsessionRecord, ask: NonNullable<SubsessionRecord["askViaMain"]>, why: string): void {
    const name = ask.note;
    if (name && this.withdrawMessageNote(record.parentKey, (n) => messageNoteNameOf(n) === name)) return;
    this.host.safely(() => {
      this.deps.queuePendingNote(record.parentKey, formatTomoEvent("subsession-message", [
        `Sub-session ${record.id} ("${record.title}") no longer waits on its question (${why}):`,
        truncate(ask.text, REPORT_NOTE_EXCERPT),
        "",
        "Don't put it to the owner now. If you already did and they answer, you may still pass it on with task_message, as information.",
      ].join("\n"), { name: `${record.id}:retract-${ask.at}` }));
      // Soon, not with whatever turn comes next: the session may be about to ask.
      this.wakeForMessages(record.parentKey);
    }, "tell the owning session a question no longer stands");
  }

  /** A silent turn on the owning session for its unread `subsession-message` notes. */
  wakeForMessages(parentKey: string): void {
    if (!this.deps.messageWake) return;
    this.host.outward(() => this.deps.messageWake!(parentKey));
  }

  /**
   * Is a note the message wake is for still unread (queued or in flight) on
   * the session: a `subsession-message` note, or a `subsession-report` note?
   * A message note whose wake is held does not count: it waits for the next
   * turn, or its own wake at the end of the window, and does not bring a
   * message wake (or its retry) forward.
   */
  hasWakeNote(parentKey: string): boolean {
    return this.deps.hasPendingNote(parentKey, (n) => isReportNote(n)
      || (messageNoteNameOf(n) !== undefined && !this.notifyWakes.isHeldNote(n)));
  }

  /** Track a message that did or did not reach its destination (see sendOut). */
  private markDelivery(id: string, words: string, delivered: boolean): void {
    if (delivered) this.host.tally.get(id)?.undelivered.delete(words);
    else this.host.tallyOf(id).undelivered.add(words);
  }
}
