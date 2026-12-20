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

  private get deps() { return this.host.deps(); }
  private get store(): SubsessionStore { return this.deps.store; }

  /**
   * `/s <id> done` or task_done: the owner did what the report asked; the task
   * leaves "Needs you" (not a transition). `report` is the seq answered; a
   * newer report's ask is never cleared ("newer"). A bare `/s <id> done` means
   * report 1, so after a second report the number is required.
   */
  markDone(scope: string, id: string, report?: number): { ok: true; record: SubsessionRecord } | { ok: false; reason: "unknown" | "nothing" | "unreadable" } | { ok: false; reason: "newer"; record: SubsessionRecord } {
    if (!this.host.available()) return { ok: false, reason: "unreadable" };
    const record = this.store.get(id);
    if (!record || record.parentKey !== scope) return { ok: false, reason: "unknown" };
    if (!needsOwner(record)) return { ok: false, reason: "nothing" };
    // Checked again under the lock: a task_finish that landed since is a new
    // report (a new reportSeq) the owner has not answered, even with the same words.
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
   * task_needs_owner: put a finished task back under "Needs you". The report
   * keeps its number, so a Done already on its way still clears it. Refused
   * while an ask stands.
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
