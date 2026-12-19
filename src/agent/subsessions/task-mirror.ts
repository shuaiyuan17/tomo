/**
 * The mirror: the owning session sees the conversation the owner had with
 * its tasks. Everything is read from the task table (each record's
 * `conversation` and `mirrorSeenSeq`), and only a scope's own tasks are shown
 * to it; nothing is kept here.
 */
import { log } from "../../logger.js";
import type { QuotaGateReading } from "../../usage/limits-log.js";
import { type SubsessionStore } from "./store.js";
import { formatMirrorNote } from "./prompt.js";
import { type SubsessionConversationEntry, type SubsessionRecord } from "./types.js";
import type { MirrorNote } from "./service-types.js";
import type { ServiceHost } from "./service-host.js";

/** What the mirror needs from the service. All read at call time. */
export interface TaskMirrorHost extends ServiceHost {
  available(): boolean;
  /** The quota reading when it is at the pause threshold or over (OwnTurnGate.quotaAtPause). */
  quotaAtPause(): QuotaGateReading | undefined;
}

export class TaskMirror {
  constructor(private readonly host: TaskMirrorHost) {}

  // The service's members under the names the methods below were written with.
  private get deps() { return this.host.deps(); }
  private get store(): SubsessionStore { return this.deps.store; }

  /**
   * What the owning session has not seen yet of its tasks' conversations
   * with the owner, as one event (undefined when nothing is new). Read from
   * the table at the moment a turn takes it, so rounds that piled up while
   * the session was busy arrive as one note. Nothing is marked seen here:
   * `markMirrorSeen` does that once the turn that carried it completed.
   */
  mirrorNote(scope: string): MirrorNote | undefined {
    if (!this.host.available()) return undefined;
    let tasks: SubsessionRecord[];
    try {
      tasks = this.store.list().filter((t) => t.parentKey === scope);
    } catch {
      return undefined;
    }
    const shown: Array<{ record: SubsessionRecord; entries: SubsessionConversationEntry[] }> = [];
    const upTo: Record<string, number> = {};
    for (const record of tasks) {
      // What the task handed to the session as a note it has read there.
      const entries = record.conversation.filter((e) => e.seq > record.mirrorSeenSeq && !e.noted);
      if (entries.length === 0) continue;
      shown.push({ record, entries });
      upTo[record.id] = entries.at(-1)!.seq;
    }
    if (shown.length === 0) return undefined;
    return { text: formatMirrorNote(shown), upTo };
  }

  /** Does the scope have unseen words the owner wrote to one of its tasks (what a mirror turn is for)? */
  hasUnseenOwnerWords(scope: string): boolean {
    try {
      return this.store.list().some((t) => t.parentKey === scope && t.conversation.some((e) => e.seq > t.mirrorSeenSeq && e.from === "owner"));
    } catch {
      return false;
    }
  }

  /** Does the scope have conversation it has not seen? */
  hasUnseenMirror(scope: string): boolean {
    try {
      return this.store.list().some((t) => t.parentKey === scope && t.conversation.some((e) => e.seq > t.mirrorSeenSeq && !e.noted));
    } catch {
      return false;
    }
  }

  /** The turn that carried a mirror note completed: those lines are seen. */
  markMirrorSeen(upTo: Record<string, number>): void {
    for (const [id, seq] of Object.entries(upTo)) {
      this.host.safely(() => this.store.update(id, (r) => { r.mirrorSeenSeq = Math.max(r.mirrorSeenSeq, seq); }), "mark mirror seen");
    }
  }

  /**
   * A round ended (a task turn, or its fallback send): in "turn" mode, wake
   * the owning session to see it. Only when the owner wrote to the task
   * directly (words the owning session has no other way to learn): what the
   * task itself said, the owner has already read, and it waits, as the
   * mirror note, for the session's next turn. Nor while the 5-hour window is at the quota pause: a silent
   * turn on the main conversation is exactly what that headroom is kept for.
   */
  mirrorAfterRound(id: string): void {
    if (this.deps.config().mirror !== "turn" || !this.deps.mirrorWake) return;
    const record = this.host.safeGet(id);
    if (!record || !record.conversation.some((e) => e.seq > record.mirrorSeenSeq && e.from === "owner")) return;
    if (!this.mirrorTurnAllowed()) return;
    this.host.safely(() => this.deps.mirrorWake!(record.parentKey), "mirror wake");
  }

  /**
   * May a mirror turn run now? Not while the quota window is at the quota
   * pause. Asked when the wake is queued AND when it runs (the window can
   * fill while it waits behind the session's other turns).
   */
  mirrorTurnAllowed(): boolean {
    const reading = this.host.quotaAtPause();
    if (reading) {
      log.debug({ window: reading.window, percent: reading.percent }, "Quota window nearly used; the mirror waits for the owning session's next turn");
      return false;
    }
    return true;
  }
}
