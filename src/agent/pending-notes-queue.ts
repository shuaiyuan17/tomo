import { log } from "../logger.js";
import type { LiveNote } from "../owner-actions/log.js";
import { formatTomoEvent, isFullPromptNote, isOwnerAudienceNote, neutralizeTomoEventTags, tomoEventLabel } from "../tomo-event.js";
import type { ContextView, SentPrompt } from "./context-view.js";

export interface DurablePendingNotesStore {
  getPendingNotes(key: string): string[];
  setPendingNotes(key: string, notes: string[]): void;
  /** setPendingNotes with `also` in the same transaction: both commit, or neither. */
  setPendingNotesWith?(key: string, notes: string[], also: () => void): void;
  /** Two sessions' notes and `also` in one transaction: all commit, or none. */
  setPendingNotesBothWith?(a: string, aNotes: string[], b: string, bNotes: string[], also: () => void): void;
}

/** Cap on queued pending notes per session. */
const MAX_PENDING_NOTES = 15;
const MAX_PENDING_ERROR_NOTES = 3;
const MAX_PENDING_ERROR_CHARS = 1200;
const MAX_SINGLE_PENDING_ERROR_CHARS = 600;

function truncateForPendingError(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, Math.max(0, maxChars - 15))}...[truncated]`;
}

/** What the queue asks about a key's Claude conversation. Absent: every note is carried in full, every time. */
export interface NotesContext {
  /** The Claude session the key's next turn resumes; undefined with none, or on another runtime. */
  sessionId(sessionKey: string): string | undefined;
  /** {@link readContextView} of that session's transcript. */
  view(sdkSessionId: string): ContextView | undefined;
}

/** The prompt a failed turn carried a note in, and what its conversation was then. */
interface Carried {
  uuid: string;
  sdkSessionId: string;
  compactions: string;
}

/** `carried`: in memory only, so after a restart the note is carried in full. */
interface QueuedNote {
  text: string;
  carried?: Carried;
}

/** An error note, with the order it was queued in (a put-back can come out of order). */
interface ErrorNote extends QueuedNote {
  seq: number;
}

function pendingErrorChars(notes: ErrorNote[]): number {
  return notes.reduce((sum, note) => sum + note.text.length, 0);
}

/** Keep the newest error notes (by queue order) within the count and character caps. */
function capErrorNotes(notes: ErrorNote[]): ErrorNote[] {
  const capped = [...notes].sort((a, b) => a.seq - b.seq).slice(-MAX_PENDING_ERROR_NOTES);
  while (capped.length > 1 && pendingErrorChars(capped) > MAX_PENDING_ERROR_CHARS) {
    capped.shift();
  }
  return capped;
}

/**
 * Notes the cap never drops: each is the only remaining copy of what it
 * carries (inbox `replay`/`interrupted`, `interrupted-agents`,
 * `subsession-report`, `subsession-message`). The rest are named inline.
 */
function isPinnedNote(note: string): boolean {
  // `includes`, not `startsWith`: an interrupted note carries the marker first.
  return note.includes('<tomo-event type="inbox"')
    || note.includes('<tomo-event type="interrupted-agents"')
    || note.includes('<tomo-event type="subsession-report"')
    || note.includes('<tomo-event type="subsession-message"')
    // A failed task's unanswered messages: the record is forgotten once this is on disk.
    || note.includes('<tomo-event type="subsession-handback"')
    // Group turns that waited too long for the shared prompt: their inbox records are closed once this is on disk.
    || note.includes('<tomo-event type="summon-busy"')
    // An inbound message the channel gave up on: nothing else says it existed.
    || note.includes('<tomo-event type="skipped-message"')
    // The days a forced compaction took: nothing else asks for their memory pass.
    || note.includes('<tomo-event type="force-compacted" name="memory-pass"')
    // A project's note for the main conversation, and that conversation's one answer: the sender was told it is left, and an answer cannot be given twice.
    || note.includes('<tomo-event type="project-note"')
    || note.includes('<tomo-event type="project-reply"')
    // Another project's message: its sender was told it is left.
    || note.includes('<tomo-event type="project-peer"')
    // The nightly check's urgent findings: nothing else brings them up before the next daily pass.
    || note.includes('<tomo-event type="memory-check"');
}

/** Drop oldest unpinned notes until `arr` fits the cap (pinned ones always stay). */
function capNotes(arr: QueuedNote[]): number {
  let dropped = 0;
  for (let i = 0; arr.length > MAX_PENDING_NOTES;) {
    const note = arr[i];
    if (note === undefined) break;
    if (isPinnedNote(note.text)) { i++; continue; }
    arr.splice(i, 1);
    dropped++;
  }
  return dropped;
}

/** Prepended to a note whose turn took it but did not finish: the model may have acted on it. */
export const INTERRUPTED_NOTE_MARKER =
  "[The previous attempt to handle the note below was interrupted (Tomo restarted, or the turn was cut short) — you may already have partly answered it. Check the conversation and do not repeat what was already said.]";

function markInterrupted(note: string): string {
  return note.startsWith(INTERRUPTED_NOTE_MARKER) ? note : `${INTERRUPTED_NOTE_MARKER}\n${note}`;
}

/** The words of a note that are in its prompt whether or not it was marked by then. */
const unmarked = (note: string): string =>
  note.startsWith(INTERRUPTED_NOTE_MARKER) ? note.slice(INTERRUPTED_NOTE_MARKER.length + 1) : note;

const errorLine = (note: ErrorNote): string => `- ${neutralizeTomoEventTags(note.text)}`;

/** Stands in for notes the conversation already shows, naming each: the turn that reads it consumes them all. `seq` keeps two of a session's prefixes from being the same text. */
function pointerNote(notes: QueuedNote[], errors: ErrorNote[], seq: number): string {
  const labels = notes.map((note) => tomoEventLabel(unmarked(note.text)));
  if (errors.length > 0) labels.push(`${errors.length} Tomo error${errors.length === 1 ? "" : "s"} (the newest in the "errors" notes)`);
  return formatTomoEvent("pending-notes",
    `Still open from higher up in this conversation, not repeated here, because the turn that carried them failed: ${neutralizeTomoEventTags(labels.join("; "))}. Read each there and act on it now as it says; you may already have partly handled one, so check before you repeat anything.`,
    { name: `above-${seq}` });
}

interface InFlightBatch {
  prefix: string;
  /** Durable notes this prefix carries, in order: those with `carried` only by the pointer. Persisted while in flight. */
  notes: QueuedNote[];
  /** Error notes this prefix carries, likewise. Memory-only, like the queue they came from. */
  errors: ErrorNote[];
  /** A note made for this turn from a store of its own, which it answers to instead of this queue. */
  live?: LiveNote;
}

/**
 * Per-session prompt notes, durable until the turn that carries them ends.
 * `drain` hands them to a turn and keeps them in flight; `settle` removes
 * them; `restore` (never reached the model) re-queues them; `restoreInterrupted`
 * re-queues them marked possibly answered. In flight they are stored already
 * marked, so a crash re-delivers them: at least once. The store holds in-flight
 * notes first, then queued ones.
 *
 * A note put back by a turn that failed is not carried in full again while the
 * conversation shows it: `drain` names it in one line (`pointerNote`). What
 * counts is the prompt's record in the transcript of the session the key
 * resumes (context-view.ts), asked again at each drain, and by `settle` for
 * the session that answered. Anything else (another session, a compaction in
 * between, a restart, no record) carries it in full: twice, never lost.
 */
export class PendingNotesQueue {
  /** Queued, not yet drained. Absent: not loaded from the store this process. */
  private notes = new Map<string, QueuedNote[]>();
  private inflight = new Map<string, InFlightBatch[]>();
  private errorNotes = new Map<string, ErrorNote[]>();
  private errorSeq = 0;
  private pointerSeq = 0;
  /** Sessions whose stored notes could not be read when first needed: merged in at the next write, never written over. */
  private unloaded = new Set<string>();

  constructor(private store: DurablePendingNotesStore, private readonly context?: NotesContext) {}

  private stored(sessionKey: string): QueuedNote[] {
    return this.store.getPendingNotes(sessionKey).map((text) => ({ text }));
  }

  /** The texts the store holds: in flight (marked), then `queued`. */
  private storedTexts(sessionKey: string, queued: readonly QueuedNote[]): string[] {
    return [...(this.inflight.get(sessionKey) ?? []).flatMap((b) => b.notes.map((n) => markInterrupted(n.text))), ...queued.map((n) => n.text)];
  }

  private queued(sessionKey: string): QueuedNote[] {
    if (this.unloaded.has(sessionKey)) this.retryLoad(sessionKey);
    let arr = this.notes.get(sessionKey);
    if (!arr) {
      try {
        arr = this.stored(sessionKey);
      } catch (err) {
        log.warn({ err, sessionKey }, "Could not load durable pending notes");
        arr = [];
        this.unloaded.add(sessionKey);
      }
      this.notes.set(sessionKey, arr);
    }
    return arr;
  }

  /** Read the stored notes that could not be read before, ahead of the ones
   *  held in memory since. Returns false while they still cannot be read. */
  private retryLoad(sessionKey: string): boolean {
    try {
      this.notes.set(sessionKey, [...this.stored(sessionKey), ...(this.notes.get(sessionKey) ?? [])]);
      this.unloaded.delete(sessionKey);
      return true;
    } catch (err) {
      log.warn({ err, sessionKey }, "Stored pending notes still cannot be read");
      return false;
    }
  }

  /** Write in-flight + queued notes for this session. Returns false on failure. */
  private persist(sessionKey: string): boolean {
    if (this.unloaded.has(sessionKey) && !this.retryLoad(sessionKey)) return false;
    try {
      this.store.setPendingNotes(sessionKey, this.storedTexts(sessionKey, this.notes.get(sessionKey) ?? []));
      return true;
    } catch (err) {
      log.warn({ err, sessionKey }, "Could not persist pending notes");
      return false;
    }
  }

  /** Write the session's notes to disk again (after a failed write left
   *  them in memory only). Returns false when the write fails. */
  persistNow(sessionKey: string): boolean {
    this.queued(sessionKey);
    return this.persist(sessionKey);
  }

  /** Queue a note for the session's next turn. Returns false when it could
   *  not be persisted (it is still held in memory for this process). */
  queueNote(sessionKey: string, note: string): boolean {
    const arr = this.queued(sessionKey);
    arr.push({ text: note });
    const dropped = capNotes(arr);
    if (dropped > 0) log.debug({ sessionKey, dropped }, "Pending notes capped at limit; dropped oldest");
    return this.persist(sessionKey);
  }

  /**
   * Queue a note and run `also` in the same write: both or neither, and on
   * failure the note is not kept in memory. Whether it committed; false
   * without a store that can.
   */
  queueNoteWith(sessionKey: string, note: string, also: () => void): boolean {
    return this.queueNotesWith(sessionKey, [note], also);
  }

  /** {@link queueNoteWith} for several notes, all committed with `also` or none. */
  queueNotesWith(sessionKey: string, notes: readonly string[], also: () => void): boolean {
    if (!this.store.setPendingNotesWith) return false;
    const arr = this.queued(sessionKey);
    if (this.unloaded.has(sessionKey) && !this.retryLoad(sessionKey)) return false;
    const next = [...(this.notes.get(sessionKey) ?? arr), ...notes.map((text) => ({ text }))];
    const dropped = capNotes(next);
    const all = this.storedTexts(sessionKey, next);
    // In memory before the write: the commit runs listeners that may queue a
    // note of their own, and theirs must be written on top of this one.
    const prev = this.notes.get(sessionKey);
    this.notes.set(sessionKey, next);
    try {
      this.store.setPendingNotesWith(sessionKey, all, also);
    } catch (err) {
      // Nothing committed: back to what was there (no listener ran).
      if (prev === undefined) this.notes.delete(sessionKey);
      else this.notes.set(sessionKey, prev);
      log.warn({ err, sessionKey }, "Could not persist a pending note with its companion write; nothing was kept");
      return false;
    }
    if (dropped > 0) log.debug({ sessionKey, dropped }, "Pending notes capped at limit; dropped oldest");
    return true;
  }

  /**
   * The unread (queued, not drained) notes of `from` that `match` go to the
   * end of `to`'s queue as `rewrite` gives them, the notes `add` makes of them
   * go on each queue, and `also` runs: one write, or none of it. A note a turn
   * of `from` already took stays with that turn. The notes moved; undefined
   * when nothing committed.
   */
  moveNotesWith(from: string, to: string, match: (note: string) => boolean, rewrite: (note: string) => string,
    add: (moved: readonly string[]) => { from: readonly string[]; to: readonly string[] }, also: () => void): string[] | undefined {
    if (!this.store.setPendingNotesBothWith || from === to) return undefined;
    this.queued(from);
    this.queued(to);
    if ((this.unloaded.has(from) && !this.retryLoad(from)) || (this.unloaded.has(to) && !this.retryLoad(to))) return undefined;
    const before = { from: this.notes.get(from) ?? [], to: this.notes.get(to) ?? [] };
    const moved = before.from.filter((n) => match(n.text)).map((n) => n.text);
    const added = add(moved);
    const kept = [...before.from.filter((n) => !match(n.text)), ...added.from.map((text) => ({ text }))];
    const next = [...before.to, ...moved.map((text) => ({ text: rewrite(text) })), ...added.to.map((text) => ({ text }))];
    capNotes(kept);
    capNotes(next);
    // In memory before the write, as queueNotesWith: a commit listener's own note goes on top.
    this.notes.set(from, kept);
    this.notes.set(to, next);
    try {
      this.store.setPendingNotesBothWith(from, this.storedTexts(from, kept), to, this.storedTexts(to, next), also);
    } catch (err) {
      this.notes.set(from, before.from);
      this.notes.set(to, before.to);
      log.warn({ err, from, to }, "Could not move pending notes with their companion write; nothing was moved");
      return undefined;
    }
    return moved;
  }

  /** Take back the newest queued (not drained) matching note, e.g. one whose write failed. True when found. */
  withdrawNote(sessionKey: string, match: (note: string) => boolean): boolean {
    const arr = this.queued(sessionKey);
    let idx = -1;
    for (const [i, note] of arr.entries()) if (match(note.text)) idx = i;
    if (idx < 0) return false;
    arr.splice(idx, 1);
    // Best effort: the disk never had it if its own write failed.
    this.persist(sessionKey);
    return true;
  }

  queueError(sessionKey: string, visibleError: string): void {
    const normalized = visibleError.replace(/\s+/g, " ").trim();
    const clipped = truncateForPendingError(normalized, MAX_SINGLE_PENDING_ERROR_CHARS);
    this.errorNotes.set(sessionKey, capErrorNotes([...(this.errorNotes.get(sessionKey) ?? []), { seq: this.errorSeq++, text: clipped }]));
  }

  /** Hand the queued notes to a turn as a prompt prefix; they stay durable until {@link settle} or {@link restore}. */
  drain(sessionKey: string, opts: { holdOwnerAudience?: boolean; holdFullPrompt?: boolean; drop?: (note: string) => boolean; onDrop?: () => void; live?: () => LiveNote | undefined } = {}): string {
    let notes = this.queued(sessionKey);
    // Unwanted notes are dropped, `onDrop` written in the same transaction; if
    // that fails they stay queued but are held from this turn.
    const drop = opts.drop;
    let keepHeld: (n: string) => boolean = () => false;
    if (drop && notes.some((n) => drop(n.text))) {
      if (this.dropNotes(sessionKey, notes.filter((n) => !drop(n.text)), opts.onDrop)) notes = this.queued(sessionKey);
      else keepHeld = drop;
    }
    // A turn not the owner's own gets no owner-only note, and one not on the
    // full prompt no note marked for it (markOwnerPrivate): those stay queued.
    const hold = (n: string) => keepHeld(n) || (opts.holdOwnerAudience === true && isOwnerAudienceNote(n)) || (opts.holdFullPrompt === true && isFullPromptNote(n));
    const held = notes.filter((n) => hold(n.text));
    const drained = held.length > 0 ? notes.filter((n) => !hold(n.text)) : [...notes];
    this.notes.set(sessionKey, held);

    const errorNotes = this.errorNotes.get(sessionKey) ?? [];
    this.forgetUnseen(sessionKey, [...drained, ...errorNotes]);
    const above = drained.filter((n) => n.carried);
    const errorsAbove = errorNotes.filter((n) => n.carried);
    const newErrors = errorNotes.filter((n) => !n.carried);
    const parts = above.length + errorsAbove.length > 0 ? [pointerNote(above, errorsAbove, ++this.pointerSeq)] : [];
    parts.push(...drained.filter((n) => !n.carried).map((n) => n.text));
    const live = opts.live?.();
    if (live) parts.push(live.text);
    this.errorNotes.delete(sessionKey);
    if (newErrors.length > 0) {
      parts.push(formatTomoEvent("errors", [
        "Recent Tomo errors before this turn (newest last, capped):",
        ...newErrors.map(errorLine),
        "Use this as operational context; do not repeat the raw error unless it helps the user.",
      ].join("\n")));
    }

    const prefix = parts.map((n) => `${n}\n\n`).join("");
    if (!prefix) return prefix;
    // Every non-empty prefix is tracked, so a put-back can split it into its
    // parts again. Only the durable notes reach the store (error notes are
    // memory-only to begin with).
    const batches = this.inflight.get(sessionKey) ?? [];
    batches.push({ prefix, notes: drained, errors: errorNotes, ...(live ? { live } : {}) });
    this.inflight.set(sessionKey, batches);
    // On disk they now read as interrupted: true from here unless settle runs.
    if (drained.length > 0) this.persist(sessionKey);
    return prefix;
  }

  /** Replace the queued notes with `kept`, with `also` in the same write; false, unchanged, when it fails. */
  private dropNotes(sessionKey: string, kept: QueuedNote[], also?: () => void): boolean {
    if (!also) {
      this.notes.set(sessionKey, kept);
      this.persist(sessionKey);
      return true;
    }
    if (!this.store.setPendingNotesWith || (this.unloaded.has(sessionKey) && !this.retryLoad(sessionKey))) return false;
    try {
      this.store.setPendingNotesWith(sessionKey, this.storedTexts(sessionKey, kept), also);
    } catch (err) {
      log.warn({ err, sessionKey }, "Could not drop a pending note with its companion write; kept for now");
      return false;
    }
    this.notes.set(sessionKey, kept);
    return true;
  }

  /** Take the in-flight batch drained as `prefix` off the session's list. */
  private takeInFlight(sessionKey: string, prefix: string): InFlightBatch | undefined {
    const batches = this.inflight.get(sessionKey);
    if (!batches) return undefined;
    const idx = batches.findIndex((b) => b.prefix === prefix);
    if (idx < 0) return undefined;
    const [batch] = batches.splice(idx, 1);
    if (batches.length === 0) this.inflight.delete(sessionKey);
    return batch;
  }

  /** Drop `carried` from the notes the key's next turn would not be shown: those are carried in full again. */
  private forgetUnseen(sessionKey: string, notes: Array<QueuedNote | ErrorNote>): void {
    if (!notes.some((n) => n.carried)) return;
    const sdkSessionId = this.context?.sessionId(sessionKey);
    const view = sdkSessionId === undefined ? undefined : this.context?.view(sdkSessionId);
    for (const note of notes) {
      const { carried } = note;
      if (!carried) continue;
      const text = "seq" in note ? errorLine(note) : unmarked(note.text);
      const shown = view !== undefined && carried.sdkSessionId === sdkSessionId && carried.compactions === view.compactions
        && view.promptText(carried.uuid)?.includes(text) === true;
      if (!shown) delete note.carried;
    }
  }

  /**
   * Say on each note a failed turn carried in full which prompt that was. The
   * record itself is looked for at the next drain, once the CLI has surely
   * written what it was going to; the compactions are read now.
   */
  private noteCarried(sessionKey: string, batch: InFlightBatch, sent: SentPrompt | undefined): void {
    const fresh = [...batch.notes, ...batch.errors].filter((n) => !n.carried);
    if (!sent || !this.context || fresh.length === 0) return;
    const sdkSessionId = sent.sessionId() ?? this.context.sessionId(sessionKey);
    if (sdkSessionId === undefined) return;
    const view = this.context.view(sdkSessionId);
    if (!view) return;
    for (const note of fresh) note.carried = { uuid: sent.uuid, sdkSessionId, compactions: view.compactions };
  }

  /**
   * The turn that drained `prefix` ended: its notes are consumed (until then a
   * crash re-delivers them). A note it carried only by the pointer is, if the
   * session that answered (`sent`) still shows it; a turn that had to start
   * another session, or was compacted on the way, puts it back in full.
   */
  settle(sessionKey: string, prefix: string, sent?: SentPrompt): void {
    if (!prefix) return;
    const batch = this.takeInFlight(sessionKey, prefix);
    if (!batch) return;
    batch.live?.settle();
    const notes = batch.notes.filter((n) => n.carried);
    const errors = batch.errors.filter((n) => n.carried);
    const pointed = [...notes, ...errors];
    const answeredBy = sent?.sessionId();
    for (const note of pointed) if (note.carried?.sdkSessionId !== answeredBy) delete note.carried;
    this.forgetUnseen(sessionKey, pointed);
    const unread = { notes: notes.filter((n) => !n.carried), errors: errors.filter((n) => !n.carried) };
    if (unread.notes.length + unread.errors.length > 0) {
      log.info({ sessionKey, notes: unread.notes.length }, "A turn answered without the notes it was pointed to; carrying them in full again");
      this.requeue(sessionKey, unread, true);
    }
    if (batch.notes.length > 0 && unread.notes.length === 0) this.persist(sessionKey);
  }

  /** The turn runner's hands on the queue (TurnRunnerDeps): put back, settle, put back marked. */
  turnPorts() {
    return {
      restorePendingNotes: (sessionKey: string, drained: string) => { this.restore(sessionKey, drained); },
      settlePendingNotes: (sessionKey: string, drained: string, sent?: SentPrompt) => { this.settle(sessionKey, drained, sent); },
      restoreInterruptedPendingNotes: (sessionKey: string, drained: string, sent?: SentPrompt) => { this.restoreInterrupted(sessionKey, drained, sent); },
    };
  }

  /** The turn never reached the model (a declined steer): the notes go back at the front, in order. */
  restore(sessionKey: string, drainedPrefix: string): void {
    this.putBack(sessionKey, drainedPrefix, false);
  }

  /** The turn took `drainedPrefix` (in the prompt `sent`) but did not end normally: back at the front, marked possibly partly answered. */
  restoreInterrupted(sessionKey: string, drainedPrefix: string, sent?: SentPrompt): void {
    this.putBack(sessionKey, drainedPrefix, true, sent);
  }

  /**
   * Split a drained batch back into parts: durable notes to the queue front,
   * error notes under their caps. Never the rendered prefix as one note: it
   * would make the error block durable and uncapped.
   */
  private putBack(sessionKey: string, drainedPrefix: string, interrupted: boolean, sent?: SentPrompt): void {
    if (!drainedPrefix) return;
    const batch = this.takeInFlight(sessionKey, drainedPrefix);
    if (!batch) {
      // Already settled or put back (or never drained here): nothing to return.
      log.debug({ sessionKey }, "Put-back of a pending-notes prefix that is not in flight; ignored");
      return;
    }

    if (interrupted) batch.live?.interrupted();
    else batch.live?.restore();

    if (interrupted) this.noteCarried(sessionKey, batch, sent);
    this.requeue(sessionKey, batch, interrupted);
  }

  private requeue(sessionKey: string, batch: Pick<InFlightBatch, "notes" | "errors">, interrupted: boolean): void {
    if (batch.errors.length > 0) {
      // Merged by queue order, not prepended: another batch drained later may
      // already be back, and the caps must still drop the oldest errors.
      this.errorNotes.set(sessionKey, capErrorNotes([...batch.errors, ...(this.errorNotes.get(sessionKey) ?? [])]));
    }

    if (batch.notes.length === 0) return;
    const arr = this.queued(sessionKey);
    arr.unshift(...(interrupted ? batch.notes.map((n) => ({ ...n, text: markInterrupted(n.text) })) : batch.notes));
    // No cap here: these notes were already admitted, and the store kept them
    // while in flight. Capping now would drop exactly them (they are the
    // oldest) in favour of notes queued during the turn.
    if (!this.persist(sessionKey)) log.warn({ sessionKey }, "Could not persist restored pending notes");
  }

  /** Is a matching note queued and on disk? Memory-only or in-flight notes do not count. */
  hasQueuedDurableNote(sessionKey: string, predicate: (note: string) => boolean): boolean {
    if (!this.queued(sessionKey).some((n) => predicate(n.text))) return false;
    if (this.unloaded.has(sessionKey)) return false;
    let stored: number;
    try {
      stored = this.store.getPendingNotes(sessionKey).filter(predicate).length;
    } catch {
      return false;
    }
    const inflight = (this.inflight.get(sessionKey) ?? []).reduce((n, b) => n + b.notes.filter((note) => predicate(note.text)).length, 0);
    return stored > inflight;
  }

  /** Is a note matching `predicate` queued or in flight for the session? */
  hasNote(sessionKey: string, predicate: (note: string) => boolean): boolean {
    if (this.queued(sessionKey).some((n) => predicate(n.text))) return true;
    return (this.inflight.get(sessionKey) ?? []).some((b) => b.notes.some((n) => predicate(n.text)));
  }

  /** Test/support helper for observing queued durable notes without draining. */
  peekNotes(sessionKey: string): string[] {
    const held = this.notes.get(sessionKey);
    if (held) return held.map((n) => n.text);
    try {
      return this.store.getPendingNotes(sessionKey);
    } catch (err) {
      log.warn({ err, sessionKey }, "Could not read durable pending notes");
      return [];
    }
  }
}
