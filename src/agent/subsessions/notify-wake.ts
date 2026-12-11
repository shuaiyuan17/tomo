/**
 * The wake limit for a task's unprompted messages: how often a task_reply
 * with nothing from the owner to answer may wake the main session. Its own
 * state is two maps, keyed by task: when such a message last woke the main
 * session, and the messages held since then with the timer that wakes for
 * them. The notes themselves are on the owning session's queue; this only
 * decides when the main session is woken to read them.
 */
import { messageNoteNameOf } from "./notes.js";
import type { SubsessionServiceDeps } from "./service-types.js";

/**
 * How often a task's unprompted messages (task_reply with nothing from the
 * owner to answer) may wake the main session. The first one in a window wakes
 * it at once; the ones after it within the window are handed over the same
 * way but wake nothing: they ride in with whatever turn the main session runs
 * next, and if none has read them by the end of the window, one wake brings
 * them all. Answers to the owner and questions (task_ask) are never held, nor
 * is a report. 11/29: a task sent about 8 progress messages in one stretch,
 * each one a turn on the main session.
 *
 * In memory on purpose: a restart starts every window over, and the start's
 * own wake for unread notes reads what was held. A restart is rare and wakes
 * the main session anyway; one extra wake after it costs less than another
 * persisted field.
 */
export const NOTIFY_WAKE_WINDOW_MS = 15 * 60_000;

/** What the wake limit needs from the service. All read at call time. */
export interface NotifyWakeHost {
  /** The service clock (ms epoch). */
  now(): number;
  /** Dispatch is open (SubsessionService.start ran, stop did not). */
  open(): boolean;
  /** Is a note `match` accepts unread on `parentKey`'s queue? */
  hasPendingNote: SubsessionServiceDeps["hasPendingNote"];
  wakeForMessages(parentKey: string): void;
}

interface HeldNews {
  parentKey: string;
  /** The message notes held (their names), all brought by the one wake. */
  names: Set<string>;
  timer: NodeJS.Timeout;
  /** When `timer` fires (ms epoch on the service clock). */
  at: number;
}

export class NotifyWakeLimiter {
  /** Per task, when an unprompted message of it last woke the main session (see NOTIFY_WAKE_WINDOW_MS). */
  private readonly wokeAt = new Map<string, number>();
  /** Per task, unprompted messages handed over without a wake, and the timer that wakes for them. */
  private readonly held = new Map<string, HeldNews>();

  constructor(private readonly host: NotifyWakeHost) {}

  /**
   * An unprompted message of the task is on the main session's queue (note
   * `name`): wake it now if no unprompted message of this task woke it in the
   * last NOTIFY_WAKE_WINDOW_MS, otherwise hold the wake to the end of that
   * window (one wake for everything held). Returns when the held wake comes.
   */
  wake(task: { id: string; parentKey: string }, name: string): number | undefined {
    // The same words said twice in one turn are two notes of one name: the
    // second goes with the first, whose wake (or hold) covers both.
    let named = 0;
    this.host.hasPendingNote(task.parentKey, (n) => { if (messageNoteNameOf(n) === name) named += 1; return false; });
    if (named > 1) return this.heldAt(task.id, name);
    const now = this.host.now();
    const last = this.wokeAt.get(task.id);
    const held = this.held.get(task.id);
    if (!held && (last === undefined || now - last >= NOTIFY_WAKE_WINDOW_MS)) {
      this.wokeAt.set(task.id, now);
      this.host.wakeForMessages(task.parentKey);
      return undefined;
    }
    if (held) {
      held.names.add(name);
      return held.at;
    }
    const at = (last ?? now) + NOTIFY_WAKE_WINDOW_MS;
    const timer = setTimeout(() => this.release(task.id), Math.max(0, at - now));
    timer.unref?.();
    this.held.set(task.id, { parentKey: task.parentKey, names: new Set([name]), timer, at });
    return at;
  }

  /** When the held wake for this task's note comes, if it is held. */
  heldAt(id: string, name: string): number | undefined {
    const held = this.held.get(id);
    return held?.names.has(name) ? held.at : undefined;
  }

  /** Is this note an unprompted message whose wake is held (see wake)? */
  isHeldNote(note: string): boolean {
    if (this.held.size === 0) return false;
    const name = messageNoteNameOf(note);
    if (name === undefined) return false;
    for (const held of this.held.values()) if (held.names.has(name)) return true;
    return false;
  }

  /**
   * Drops every timer and window (the service is stopping). Held news stays
   * on the queue: the next start's unread-note wake reads it.
   */
  stop(): void {
    for (const held of this.held.values()) clearTimeout(held.timer);
    this.held.clear();
    this.wokeAt.clear();
  }

  /** The end of a task's window: its held messages count as unread again, and wake the main session if no turn read them. */
  private release(id: string): void {
    const held = this.held.get(id);
    if (!held) return;
    clearTimeout(held.timer);
    this.held.delete(id);
    if (!this.host.open()) return;
    const unread = this.host.hasPendingNote(held.parentKey, (n) => {
      const other = messageNoteNameOf(n);
      return other !== undefined && held.names.has(other);
    });
    if (!unread) return;
    this.wokeAt.set(id, this.host.now());
    this.host.wakeForMessages(held.parentKey);
  }
}
