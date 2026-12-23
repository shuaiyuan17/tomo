import { log } from "../logger.js";
import type { LiveNote } from "../owner-actions/log.js";
import { formatTomoEvent, isFullPromptNote, isOwnerAudienceNote, neutralizeTomoEventTags } from "../tomo-event.js";

export interface DurablePendingNotesStore {
  getPendingNotes(key: string): string[];
  setPendingNotes(key: string, notes: string[]): void;
  /** setPendingNotes with `also` in the same transaction: both commit, or neither. */
  setPendingNotesWith?(key: string, notes: string[], also: () => void): void;
}

/** Cap on queued pending notes per session. */
const MAX_PENDING_NOTES = 15;
const MAX_PENDING_ERROR_NOTES = 3;
const MAX_PENDING_ERROR_CHARS = 1200;
const MAX_SINGLE_PENDING_ERROR_CHARS = 600;

function truncateForPendingError(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, Math.max(0, maxChars - 15))}...[truncated]`;
}

/** An error note, with the order it was queued in (a put-back can come out of order). */
interface ErrorNote {
  seq: number;
  text: string;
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
    // The nightly check's urgent findings: nothing else brings them up before the next daily pass.
    || note.includes('<tomo-event type="memory-check"');
}

/** Drop oldest unpinned notes until `arr` fits the cap (pinned ones always stay). */
function capNotes(arr: string[]): number {
  let dropped = 0;
  for (let i = 0; arr.length > MAX_PENDING_NOTES;) {
    const note = arr[i];
    if (note === undefined) break;
    if (isPinnedNote(note)) { i++; continue; }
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

interface InFlightBatch {
  prefix: string;
  /** Durable notes in this prefix, in order. Persisted while in flight. */
  notes: string[];
  /** Error notes rendered into this prefix. Memory-only, like the queue they came from. */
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
 */
export class PendingNotesQueue {
  /** Queued, not yet drained. Absent: not loaded from the store this process. */
  private notes = new Map<string, string[]>();
  private inflight = new Map<string, InFlightBatch[]>();
  private errorNotes = new Map<string, ErrorNote[]>();
  private errorSeq = 0;
  /** Sessions whose stored notes could not be read when first needed: merged in at the next write, never written over. */
  private unloaded = new Set<string>();

  constructor(private store: DurablePendingNotesStore) {}

  private queued(sessionKey: string): string[] {
    if (this.unloaded.has(sessionKey)) this.retryLoad(sessionKey);
    let arr = this.notes.get(sessionKey);
    if (!arr) {
      try {
        arr = this.store.getPendingNotes(sessionKey);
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
      this.notes.set(sessionKey, [...this.store.getPendingNotes(sessionKey), ...(this.notes.get(sessionKey) ?? [])]);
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
    const all = [
      ...(this.inflight.get(sessionKey) ?? []).flatMap((b) => b.notes.map(markInterrupted)),
      ...(this.notes.get(sessionKey) ?? []),
    ];
    try {
      this.store.setPendingNotes(sessionKey, all);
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
    arr.push(note);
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
    const next = [...(this.notes.get(sessionKey) ?? arr), ...notes];
    const dropped = capNotes(next);
    const all = [
      ...(this.inflight.get(sessionKey) ?? []).flatMap((b) => b.notes.map(markInterrupted)),
      ...next,
    ];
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

  /** Take back the newest queued (not drained) matching note, e.g. one whose write failed. True when found. */
  withdrawNote(sessionKey: string, match: (note: string) => boolean): boolean {
    const arr = this.queued(sessionKey);
    let idx = -1;
    for (const [i, note] of arr.entries()) if (match(note)) idx = i;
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
    if (drop && notes.some(drop)) {
      if (this.dropNotes(sessionKey, notes.filter((n) => !drop(n)), opts.onDrop)) notes = this.queued(sessionKey);
      else keepHeld = drop;
    }
    // A turn not the owner's own gets no owner-only note, and one not on the
    // full prompt no note marked for it (markOwnerPrivate): those stay queued.
    const hold = (n: string) => keepHeld(n) || (opts.holdOwnerAudience === true && isOwnerAudienceNote(n)) || (opts.holdFullPrompt === true && isFullPromptNote(n));
    const held = notes.filter(hold);
    const drained = held.length > 0 ? notes.filter((n) => !hold(n)) : [...notes];
    this.notes.set(sessionKey, held);

    const errorNotes = this.errorNotes.get(sessionKey) ?? [];
    const parts = [...drained];
    const live = opts.live?.();
    if (live) parts.push(live.text);
    if (errorNotes.length > 0) {
      this.errorNotes.delete(sessionKey);
      parts.push(formatTomoEvent("errors", [
        "Recent Tomo errors before this turn (newest last, capped):",
        ...errorNotes.map((note) => `- ${neutralizeTomoEventTags(note.text)}`),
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
  private dropNotes(sessionKey: string, kept: string[], also?: () => void): boolean {
    if (!also) {
      this.notes.set(sessionKey, kept);
      this.persist(sessionKey);
      return true;
    }
    if (!this.store.setPendingNotesWith || (this.unloaded.has(sessionKey) && !this.retryLoad(sessionKey))) return false;
    const all = [...(this.inflight.get(sessionKey) ?? []).flatMap((b) => b.notes.map(markInterrupted)), ...kept];
    try {
      this.store.setPendingNotesWith(sessionKey, all, also);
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

  /** The turn that drained `prefix` ended: its notes are consumed (until then a crash re-delivers them). */
  settle(sessionKey: string, prefix: string): void {
    if (!prefix) return;
    const batch = this.takeInFlight(sessionKey, prefix);
    batch?.live?.settle();
    if (batch && batch.notes.length > 0) this.persist(sessionKey);
  }

  /** The turn never reached the model (a declined steer): the notes go back at the front, in order. */
  restore(sessionKey: string, drainedPrefix: string): void {
    this.putBack(sessionKey, drainedPrefix, false);
  }

  /** The turn took `drainedPrefix` but did not end normally: back at the front, marked possibly partly answered. */
  restoreInterrupted(sessionKey: string, drainedPrefix: string): void {
    this.putBack(sessionKey, drainedPrefix, true);
  }

  /**
   * Split a drained batch back into parts: durable notes to the queue front,
   * error notes under their caps. Never the rendered prefix as one note: it
   * would make the error block durable and uncapped.
   */
  private putBack(sessionKey: string, drainedPrefix: string, interrupted: boolean): void {
    if (!drainedPrefix) return;
    const batch = this.takeInFlight(sessionKey, drainedPrefix);
    if (!batch) {
      // Already settled or put back (or never drained here): nothing to return.
      log.debug({ sessionKey }, "Put-back of a pending-notes prefix that is not in flight; ignored");
      return;
    }

    if (interrupted) batch.live?.interrupted();
    else batch.live?.restore();

    if (batch.errors.length > 0) {
      // Merged by queue order, not prepended: another batch drained later may
      // already be back, and the caps must still drop the oldest errors.
      this.errorNotes.set(sessionKey, capErrorNotes([...batch.errors, ...(this.errorNotes.get(sessionKey) ?? [])]));
    }

    if (batch.notes.length === 0) return;
    const arr = this.queued(sessionKey);
    arr.unshift(...(interrupted ? batch.notes.map(markInterrupted) : batch.notes));
    // No cap here: these notes were already admitted, and the store kept them
    // while in flight. Capping now would drop exactly them (they are the
    // oldest) in favour of notes queued during the turn.
    if (!this.persist(sessionKey)) log.warn({ sessionKey }, "Could not persist restored pending notes");
  }

  /** Is a matching note queued and on disk? Memory-only or in-flight notes do not count. */
  hasQueuedDurableNote(sessionKey: string, predicate: (note: string) => boolean): boolean {
    if (!this.queued(sessionKey).some(predicate)) return false;
    if (this.unloaded.has(sessionKey)) return false;
    let stored: number;
    try {
      stored = this.store.getPendingNotes(sessionKey).filter(predicate).length;
    } catch {
      return false;
    }
    const inflight = (this.inflight.get(sessionKey) ?? []).reduce((n, b) => n + b.notes.filter(predicate).length, 0);
    return stored > inflight;
  }

  /** Is a note matching `predicate` queued or in flight for the session? */
  hasNote(sessionKey: string, predicate: (note: string) => boolean): boolean {
    if (this.queued(sessionKey).some(predicate)) return true;
    return (this.inflight.get(sessionKey) ?? []).some((b) => b.notes.some(predicate));
  }

  /** Test/support helper for observing queued durable notes without draining. */
  peekNotes(sessionKey: string): string[] {
    const held = this.notes.get(sessionKey);
    if (held) return [...held];
    try {
      return this.store.getPendingNotes(sessionKey);
    } catch (err) {
      log.warn({ err, sessionKey }, "Could not read durable pending notes");
      return [];
    }
  }
}
