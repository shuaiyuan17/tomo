/** The mirror: the owning session sees the owner's conversations with its own tasks, read from the table. Stateless. */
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

  private get deps() { return this.host.deps(); }
  private get store(): SubsessionStore { return this.deps.store; }

  /** The owning session's unseen task conversation as one event, read when a turn takes it; `markMirrorSeen` marks it after that turn completes. */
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
   * After a round, in "turn" mode, wake the owning session only when the owner
   * wrote to the task directly (the task's own words wait for the next turn);
   * never at the quota pause.
   */
  mirrorAfterRound(id: string): void {
    if (this.deps.config().mirror !== "turn" || !this.deps.mirrorWake) return;
    const record = this.host.safeGet(id);
    if (!record || !record.conversation.some((e) => e.seq > record.mirrorSeenSeq && e.from === "owner")) return;
    if (!this.mirrorTurnAllowed()) return;
    this.host.safely(() => this.deps.mirrorWake!(record.parentKey), "mirror wake");
  }

  /** May a mirror turn run now? Not at the quota pause (asked at queue time and again at run time). */
  mirrorTurnAllowed(): boolean {
    const reading = this.host.quotaAtPause();
    if (reading) {
      log.debug({ window: reading.window, percent: reading.percent }, "Quota window nearly used; the mirror waits for the owning session's next turn");
      return false;
    }
    return true;
  }
}
