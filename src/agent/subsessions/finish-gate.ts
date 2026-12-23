/** task_finish, refused over never-read input until MAX_FINISH_REFUSALS turns in a row; its state is that count per task. */
import { log } from "../../logger.js";
import { type SubsessionStore, type TransitionOptions, type TransitionOutcome } from "./store.js";
import type { SubsessionEvent } from "./state-machine.js";
import { type BackendTraits } from "./backend.js";
import { defuseAttachmentTags } from "../text-utils.js";
import { keepPastReport } from "./record-helpers.js";
import { OWNER_ACTION_MAX, oneLine, type SubsessionInput } from "./types.js";
import type { FinishOutcome } from "./service-types.js";
import { truncate } from "../../truncate.js";
import { type ReportDelivery } from "./report-delivery.js";
import type { ServiceHost, TaskRef } from "./service-host.js";
import { type TurnInFlight, type TurnTally } from "./turn-plan.js";

/** Refused turns in a row, unread never dropping, after which task_finish goes through (the input quoted, still owed). */
export const MAX_FINISH_REFUSALS = 3;
/** A forced task_finish's notice (at the top of its report, inside the note's excerpt) lists this many unread inputs… */
const UNREAD_AT_FINISH_LISTED = 3;
/** …each cut to this length. */
const UNREAD_AT_FINISH_SUMMARY = 80;
/** The unread inputs quoted in full at the end of a forced report, together, up to this length. */
const UNREAD_AT_FINISH_FULL_MAX = 20000;

/** What task_finish needs from the service. All read at call time. */
export interface FinishGateHost extends ServiceHost {
  /** Tasks owed a "continue": a finished one is owed none. */
  readonly continueOwed: Pick<Set<string>, "delete">;
  /** The turn in flight of each task (see TurnInFlight): which turn calls, and the inputs it carries. */
  readonly inflight: Pick<ReadonlyMap<string, TurnInFlight>, "get">;
  readonly reports: ReportDelivery;
  schedule(): void;
  tallyOf(id: string): TurnTally;
  traitsOf(record: TaskRef): BackendTraits;
  transition(id: string, event: SubsessionEvent, opts?: TransitionOptions): TransitionOutcome;
}

export class FinishGate {
  constructor(private readonly host: FinishGateHost) {}

  private get deps() { return this.host.deps(); }
  private get store(): SubsessionStore { return this.deps.store; }

  /**
   * Refused-finish streak per task (in memory): turns, last turn, unread then.
   * Cleared by a task's own turn ending unrefused; compact turns and
   * background turns neither count nor clear.
   */
  readonly finishRefusals = new Map<string, { turns: number; turn: number; unread: number }>();

  /**
   * task_finish: refused while input is pending that the turn does not carry
   * (never seen), judged under the lock; that input becomes the next turn.
   * After MAX_FINISH_REFUSALS refused turns with no drop in unread, it
   * finishes anyway, quoting the input, which stays pending. From a
   * background turn (no driver), all pending input not held for the owner is
   * unread, and the refusal does not count toward the streak.
   */
  finish(key: string, report: string, ownerAction?: string): FinishOutcome {
    const record = this.store.byKey(key);
    if (!record) return { ok: false, from: null };
    // No attachment tags from a cloud task (see speak()).
    const localFiles = this.host.traitsOf(record).localFiles;
    const plain = (text: string) => (localFiles ? text : defuseAttachmentTags(text));
    report = plain(report);
    const action = ownerAction === undefined ? "" : oneLine(plain(ownerAction), OWNER_ACTION_MAX);
    const id = record.id;
    const turn = this.host.inflight.get(id)?.serial;
    const through = this.host.inflight.get(id)?.through ?? 0;
    let unread: SubsessionInput[] = [];
    let forced = false;
    let read = 0;
    const outcome = this.host.transition(id, "finish", {
      guard: (r) => {
        // In a background turn, input held for the owner's wake is not
        // waited for: no turn comes for it until the owner writes, and it
        // stays pending (held) once the task is finished too.
        read = turn === undefined ? r.heldThrough ?? 0 : through;
        unread = r.pendingInput.filter((i) => i.seq > read);
        if (unread.length === 0) return undefined;
        const prev = this.finishRefusals.get(id);
        forced = turn !== undefined && prev !== undefined && prev.turn !== turn && prev.turns >= MAX_FINISH_REFUSALS;
        return forced ? undefined : `${unread.length} unread input${unread.length === 1 ? "" : "s"} this turn does not carry`;
      },
      // A live ending: the status no longer comes from a backup.
      patch: (r) => {
        const previous = r.reportSeq ?? (r.report !== undefined ? 1 : 0);
        // A report not yet read (its note still waiting, or never written) is
        // kept beside the new one, never replaced. Every one still unread is
        // kept (no cap: each is bounded by an unread note, or by a report
        // that never got one); a read one goes.
        const kept = (r.earlierReports ?? []).filter((e) => e.seq !== previous && (!e.noted || this.host.reports.notePending(r.parentKey, `${r.id}#${e.seq}`)));
        // Delivered, by the record or by a mark still owed (its note was written; only the mark's write failed).
        const delivered = r.reportDelivered || (this.host.reports.markOwed.has(r.id) && this.host.reports.markOwed.get(r.id) === r.reportSeq);
        if (r.report !== undefined && previous > 0 && (!delivered || this.host.reports.reportNotePending({ ...r, reportSeq: previous }))) {
          kept.push({ seq: previous, text: r.report, ...(delivered ? { noted: true } : {}) });
        }
        r.earlierReports = kept.length > 0 ? kept : undefined;
        keepPastReport(r, previous);
        r.reportSeq = previous + 1;
        r.report = forced ? withUnreadAtFinish(report.trim(), unread) : report.trim();
        r.reportDelivered = false;
        r.reportAt = this.host.now();
        r.reportAfter = r.conversationSeq;
        r.reportThrough = read;
        // Each report says afresh what it asks of the owner: none, and the last one's ask is gone too.
        if (action) { r.ownerAction = action; r.ownerActionAt = this.host.now(); }
        else { delete r.ownerAction; delete r.ownerActionAt; }
        delete r.restored;
      },
    });
    if (!outcome.ok) {
      if (!outcome.refused || unread.length === 0) return outcome;
      if (turn === undefined) {
        // A background turn: refused, never counted (see above).
        log.info({ id, unread: unread.length }, "Sub-session task_finish refused in a background turn: input it has not read is pending");
        return { ...outcome, unread: unread.length };
      }
      const prev = this.finishRefusals.get(id);
    // A retry in the same turn counts once; a turn with less unread than the
    // last neither counts nor resets, so the streak still ends.
      const turns = !prev ? 1 : prev.turn === turn || unread.length < prev.unread ? prev.turns : prev.turns + 1;
      if (prev?.turn !== turn) this.finishRefusals.set(id, { turns, turn, unread: unread.length });
      log.info({ id, unread: unread.length, turns }, "Sub-session task_finish refused: input it has not read is pending");
      return { ...outcome, unread: unread.length };
    }
    this.finishRefusals.delete(id);
    // A new report: what was owed for the one before it went into this write.
    this.host.reports.markOwed.delete(id);
    if (forced) log.warn({ id, unread: unread.length }, "Sub-session finished with input it has not read, after refusals in a row; the input stays pending");
    this.host.continueOwed.delete(record.id);
    this.host.tallyOf(record.id).spoke = true;
    this.host.safely(() => this.deps.removeCronJobs(key), "remove cron jobs");
    this.host.reports.deliverReport(outcome.record);
    this.host.schedule();
    return outcome;
  }
}

/** A forced finish's report: a short notice of the unread inputs first, the report, then each unread input in full. */
function withUnreadAtFinish(report: string, unread: SubsessionInput[]): string {
  const n = unread.length;
  // The start of what was said (an owner relay's own words, a note's text);
  // in full, the whole input as the task would get it (a relay's note AND
  // the owner's messages attached to it).
  const listed = unread.slice(0, UNREAD_AT_FINISH_LISTED).map((i, k) => `${k + 1}. ${truncate((i.words ?? i.text).trim().replace(/\s+/g, " "), UNREAD_AT_FINISH_SUMMARY)}`);
  const texts = unread.map((i) => i.text.trim());
  const more = n - listed.length;
  const notice = [
    `[Tomo: this task finished with ${n} message${n === 1 ? "" : "s"} it never read (task_finish was refused ${MAX_FINISH_REFUSALS} turns in a row while more kept arriving). They stay with the task, which still gets them as a finished task. In short:`,
    ...listed,
    ...(more > 0 ? [`(and ${more} more)`] : []),
    `Each in full at the end of this report (up to ${UNREAD_AT_FINISH_FULL_MAX} characters in all): read it with task_status.]`,
  ].join("\n");
  let budget = UNREAD_AT_FINISH_FULL_MAX;
  const full = texts.map((t, k) => {
    const shown = budget <= 0 ? "(not shown: over the length kept in a report)" : truncate(t, budget);
    budget -= t.length;
    return `${k + 1}. ${shown}`;
  });
  return [notice, report, `[Tomo: the ${n} unread message${n === 1 ? "" : "s"} in full:]\n${full.join("\n")}`].join("\n\n");
}
