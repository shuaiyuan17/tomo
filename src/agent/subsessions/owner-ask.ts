/**
 * What a finished task's report asks of the owner ("Needs you"): the owner
 * says it is done, or the owning session puts it back. Both are one write
 * under the table's lock on the record's `ownerAction`, and only for a task
 * of the scope that asks. Nothing is kept here.
 */
import { log } from "../../logger.js";
import { ownerT } from "../../i18n/index.js";
import { type SubsessionStore } from "./store.js";
import { OWNER_ACTION_MAX, needsOwner, reportNumber, PROGRESS_TEXT_MAX, oneLine, type SubsessionRecord } from "./types.js";
import type { ServiceHost } from "./service-host.js";

/** What the owner's ask needs from the service. All read at call time. */
export interface OwnerAskHost extends ServiceHost {
  available(): boolean;
}

export class OwnerAsk {
  constructor(private readonly host: OwnerAskHost) {}

  // The service's members under the names the methods below were written with.
  private get deps() { return this.host.deps(); }
  private get store(): SubsessionStore { return this.deps.store; }

  /**
   * The owner did what a finished task's report asked of them, or says it no
   * longer needs doing (`/s <id> done`, or task_done from the owning
   * session): the task stops showing as "Needs you". `scope` is the session
   * that asked; a task of another scope is unknown here. `report` is the
   * report seq the owner answered (task_done carries the one its note
   * named): a newer report's ask is never cleared by an answer to an older
   * one (reason "newer", with the record). Without it (a bare `/s <id> done`)
   * it is report 1: what the owner saw when they typed it is not known, so
   * once a task has sent a second report the number has to be given.
   * Not a transition: the task stays finished, and archives like any other.
   */
  markDone(scope: string, id: string, report?: number): { ok: true; record: SubsessionRecord } | { ok: false; reason: "unknown" | "nothing" | "unreadable" } | { ok: false; reason: "newer"; record: SubsessionRecord } {
    if (!this.host.available()) return { ok: false, reason: "unreadable" };
    const record = this.store.get(id);
    if (!record || record.parentKey !== scope) return { ok: false, reason: "unknown" };
    if (!needsOwner(record)) return { ok: false, reason: "nothing" };
    // Under the lock, and only the ask of the report the owner answered: a
    // task_finish that landed since is a new report (a new reportSeq) whose
    // ask they have not answered, even when its words are the same.
    const seq = report ?? 1;
    // A number past the latest report answers nothing the task asked.
    if (seq > reportNumber(record)) return { ok: false, reason: "nothing" };
    if (reportNumber(record) !== seq) return { ok: false, reason: "newer", record };
    let cleared = false;
    let newer = false;
    const updated = this.store.update(id, (r) => {
      if (r.status !== "finished" || !r.ownerAction) return;
      if (reportNumber(r) !== seq) { newer = true; return; }
      delete r.ownerAction;
      delete r.ownerActionAt;
      cleared = true;
    });
    if (updated && newer) return { ok: false, reason: "newer", record: updated };
    if (!updated || !cleared) return { ok: false, reason: "nothing" };
    log.info({ id }, "Sub-session marked done by the owner");
    return { ok: true, record: updated };
  }

  /**
   * The owning session puts a finished task back under "Needs you"
   * (task_needs_owner): the owner's message took it out, but what its report
   * asked is not done, or something else is now theirs to do. Its latest
   * report keeps its number (its note and the kept earlier reports are matched
   * by it), so a Done already on its way when this lands clears it: that is
   * the owner saying it is handled. Refused while an ask stands (`asks`).
   */
  putBackAsk(scope: string, id: string, action: string): { ok: true; record: SubsessionRecord } | { ok: false; reason: "unknown" | "unreadable" | "empty" } | { ok: false; reason: "status" | "asks"; record: SubsessionRecord } {
    if (!this.host.available()) return { ok: false, reason: "unreadable" };
    const record = this.store.get(id);
    if (!record || record.parentKey !== scope) return { ok: false, reason: "unknown" };
    const ask = oneLine(action, OWNER_ACTION_MAX);
    if (!ask) return { ok: false, reason: "empty" };
    let refused: "status" | "asks" | undefined;
    const updated = this.store.update(id, (r) => {
      refused = r.status !== "finished" ? "status" : needsOwner(r) ? "asks" : undefined;
      if (refused) return;
      const now = this.host.now();
      r.ownerAction = ask;
      r.ownerActionAt = now;
      // Newer than any copy of the task a client holds from its Done, within the same millisecond too.
      r.lastActivityAt = Math.max(now, r.lastActivityAt + 1);
      (r.updates ??= []).push({ at: now, text: oneLine(ownerT("subsessions")("askPutBack", { action: ask }), PROGRESS_TEXT_MAX), kind: "release" });
    });
    if (!updated) return { ok: false, reason: "unknown" };
    if (refused) return { ok: false, reason: refused, record: updated };
    log.info({ id }, "The main session put a sub-session back under Needs you");
    return { ok: true, record: updated };
  }
}
