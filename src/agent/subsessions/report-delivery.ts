/**
 * Handing a finished task's report to its owning session: the pinned note,
 * the wake, the delivered mark, and the in-process retries of each. Its own
 * state is the retry timers and the marks that could not be written yet.
 */
import { log } from "../../logger.js";
import { formatTomoEvent } from "../../tomo-event.js";
import { decisionLines, reportNoteName } from "./record-helpers.js";
import type { SubsessionServiceDeps } from "./service-types.js";
import type { SubsessionStore } from "./store.js";
import { needsOwner, reportNumber, type SubsessionRecord } from "./types.js";

export const REPORT_NOTE_EXCERPT = 600;
/** A report note that could not be written is retried in-process, this often, this many times. */
export const REPORT_RETRY_MS = 60_000;
export const REPORT_RETRY_MAX = 5;

/** What report delivery needs from the service. All read at call time. */
export interface ReportDeliveryHost {
  deps(): Pick<SubsessionServiceDeps, "store" | "queuePendingNote" | "queuePendingNoteWith" | "persistPendingNotes" | "hasPendingNote" | "wakeScope" | "messageWake">;
  /** Run an outward effect now, or once the service is live (SubsessionService.outward). */
  outward(effect: () => void): void;
  /** A task's record, undefined when it has none or the table cannot be read. */
  safeGet(id: string): SubsessionRecord | undefined;
}

/**
 * What the session does with a report, in the report's own note: it holds
 * for whichever turn reads the note (the report's wake, a turn the owner is
 * in, a group's turn for a group's task), and is said once per report.
 */
export function reportCheck(id: string): string {
  return `Before you pass it on, check it: compare the report and what the task produced with what was asked (task_status ${id} shows its brief and the full report). If it falls short, send it back with task_message ${id} saying what is missing, and tell the owner only once it is done. Otherwise tell the owner (for a group's task, that group) the result in a few lines, in your own words: in your reply if you are answering them now, else with send_message. Decide what, if anything, belongs in memory.`;
}

export class ReportDelivery {
  private readonly reportTimers = new Map<string, NodeJS.Timeout>();
  private readonly reportAttempts = new Map<string, number>();
  /**
   * Reports whose note is on disk and whose wake is sent, but whose
   * `reportDelivered` mark could not be written yet (task id → report seq).
   * A task_finish that lands before the mark is written treats that report as
   * delivered: kept beside the new one only while its note is unread, never
   * noted again. Kept past the last retry, for as long as this process runs:
   * giving up on the mark does not make the note unwritten.
   */
  readonly markOwed = new Map<string, number | undefined>();

  constructor(private readonly host: ReportDeliveryHost) {}

  // The service's members under the names the methods below were written with.
  private get deps() { return this.host.deps(); }
  private get store(): SubsessionStore { return this.deps.store; }
  private outward(effect: () => void): void { this.host.outward(effect); }
  private safeGet(id: string): SubsessionRecord | undefined { return this.host.safeGet(id); }

  /** Drops every retry timer and what was held in memory (the service is stopping). */
  stop(): void {
    for (const timer of this.reportTimers.values()) clearTimeout(timer);
    this.reportTimers.clear();
    this.reportAttempts.clear();
    this.markOwed.clear();
  }

  /**
   * The report goes to the owning session as a PINNED pending note (never
   * dropped by the note cap), then a silent turn there to tell the owner.
   * The note and the `reportDelivered` mark commit in ONE transaction; a note
   * already queued for the same report (left by an older Tomo, or by a mark
   * that could not be written) is not added twice: only the wake and the mark
   * follow.
   */
  deliverReport(record: SubsessionRecord): void {
    // An earlier report kept unread whose own note was never written (it
    // failed, and died with the process) gets that note first: until it is
    // on disk, nothing else holds its text once the record goes.
    if (!this.deliverEarlierReports(record)) {
      this.retryReport(record.id);
      return;
    }
    if (this.reportNotePending(record)) {
      // Its note is on disk already (a note that did not commit is not held
      // in memory either): wake, then mark. The wake itself is in memory;
      // what makes it durable is the note: every start wakes the owning
      // session again for a delivered report whose note is still unread
      // (see reconcile).
      this.clearReportRetry(record.id);
      this.wakeForReport(record);
      this.markReportDelivered(record.id, record.reportSeq);
      return;
    }
    const report = record.report ?? "";
    const excerpt = report.length > REPORT_NOTE_EXCERPT ? `${report.slice(0, REPORT_NOTE_EXCERPT - 1)}…` : report;
    const earlier = (record.earlierReports ?? []).map((e) => `#${e.seq}`);
    const note = formatTomoEvent("subsession-report", [
      `Sub-session ${record.id} ("${record.title}") finished. Its report #${record.reportSeq ?? 1}${report.length > REPORT_NOTE_EXCERPT ? " (start; read the whole report with task_status)" : ""}:`,
      excerpt,
      ...decisionLines(record),
      ...(earlier.length > 0 ? [`Its earlier report${earlier.length === 1 ? "" : "s"} ${earlier.join(", ")} ${earlier.length === 1 ? "is" : "are"} kept too: task_status shows ${earlier.length === 1 ? "it" : "them"}.`] : []),
      needsOwner(record)
        ? `It needs the owner to: ${needsOwner(record)!.replace(/[.。]+$/, "")}. Tell them. The task shows as "Needs you" until they do it: once they say it is done (or no longer needed), call task_done("${record.id}", ${reportNumber(record)}). Their own message to the task clears it too.`
        : "It needs nothing from the owner.",
      "",
      reportCheck(record.id),
    ].join("\n"), { name: reportNoteName(record) });
    // ONE TRANSACTION: the note and the delivered mark commit together, or
    // neither does (then nothing is held in memory, and the whole delivery is
    // tried again). No window with the note on disk and the record still
    // saying undelivered, so no second note. The wake goes after the commit;
    // a start that finds a delivered report's note unread wakes the owning
    // session again (see reconcile).
    const seq = record.reportSeq;
    const committed = this.deps.queuePendingNoteWith(record.parentKey, note, () => {
      this.store.update(record.id, (r) => { if (r.reportSeq === seq) r.reportDelivered = true; });
    });
    if (!committed) {
      this.retryReport(record.id);
      return;
    }
    this.clearReportRetry(record.id);
    this.markOwed.delete(record.id);
    this.wakeForReport(record);
  }

  /**
   * The report's note is on disk and its wake is sent: record that. A write
   * that fails is tried again on its own (never the whole delivery: the note
   * may be read by then, and a second one would tell the owner twice), up to
   * REPORT_RETRY_MAX times; past that, the next start delivers it again.
   * Only the report that was delivered is marked (`seq`): a task_finish that
   * landed meanwhile is a new report, not delivered yet.
   */
  private markReportDelivered(id: string, seq: number | undefined): void {
    try {
      this.store.update(id, (r) => { if (r.reportSeq === seq) r.reportDelivered = true; });
      this.clearReportRetry(id);
      this.markOwed.delete(id);
      return;
    } catch (err) {
      log.error({ err, id }, "Could not mark a sub-session report delivered; trying again");
    }
    this.markOwed.set(id, seq);
    const attempts = (this.reportAttempts.get(id) ?? 0) + 1;
    if (attempts > REPORT_RETRY_MAX) {
      this.clearReportRetry(id);
      log.error({ id, attempts }, "Could not mark a sub-session report delivered; delivered again on the next start");
      return;
    }
    this.reportAttempts.set(id, attempts);
    const old = this.reportTimers.get(id);
    if (old) clearTimeout(old);
    const timer = setTimeout(() => {
      this.reportTimers.delete(id);
      this.markReportDelivered(id, seq);
    }, REPORT_RETRY_MS);
    timer.unref?.();
    this.reportTimers.set(id, timer);
  }

  /** Writes the note of every kept earlier report that has none on disk. False when one could not be written. */
  private deliverEarlierReports(record: SubsessionRecord): boolean {
    const missing = (record.earlierReports ?? []).filter((e) => !e.noted);
    if (missing.length === 0) return true;
    for (const e of missing) {
      const name = `${record.id}#${e.seq}`;
      const ok = this.notePending(record.parentKey, name)
        // Found in memory: held after a failed write, so written again.
        ? this.deps.persistPendingNotes?.(record.parentKey) ?? false
        : this.deps.queuePendingNote(record.parentKey, formatTomoEvent("subsession-report", [
          `Sub-session ${record.id} ("${record.title}") finished earlier. Its report #${e.seq}, replaced by a later one before it was read:`,
          e.text.length > REPORT_NOTE_EXCERPT ? `${e.text.slice(0, REPORT_NOTE_EXCERPT - 1)}… (read the whole report with task_status)` : e.text,
        ].join("\n"), { name }));
      if (!ok) return false;
    }
    const seqs = new Set(missing.map((e) => e.seq));
    try {
      this.store.update(record.id, (r) => {
        for (const e of r.earlierReports ?? []) if (seqs.has(e.seq)) e.noted = true;
      });
    } catch (err) {
      log.error({ err, id: record.id }, "Could not mark an earlier sub-session report noted");
      return false;
    }
    return true;
  }

  /** This report's own note (by report seq): an unread earlier report of the same task is another note. */
  reportNotePending(record: SubsessionRecord): boolean {
    return this.notePending(record.parentKey, reportNoteName(record));
  }

  /** An earlier report a later finish kept (see finish) is still unread. */
  earlierReportPending(record: SubsessionRecord): boolean {
    // One whose note was never written is outstanding too.
    return (record.earlierReports ?? []).some((e) => !e.noted || this.notePending(record.parentKey, `${record.id}#${e.seq}`));
  }

  notePending(parentKey: string, name: string): boolean {
    const marker = `<tomo-event type="subsession-report" name="${name}"`;
    return this.deps.hasPendingNote(parentKey, (n) => n.includes(marker));
  }

  /**
   * The report note is for the message wake: one merged wake per session,
   * retried with its backoff until a turn reads the note (SubsessionWakes).
   * What to do with the report is in the note itself (reportCheck), so it
   * holds whichever turn reads it. Without a message wake (tests), a plain
   * turn on the session.
   */
  wakeForReport(record: SubsessionRecord): void {
    const wake = this.deps.messageWake;
    this.outward(() => wake
      ? wake(record.parentKey)
      : this.deps.wakeScope(record.parentKey, formatTomoEvent("subsession-report", "A sub-session's report is in a note above: act on it as the note says.", { name: "check" }), record.id));
  }

  /** The report note could not be written: try again in-process, a few times, then on the next start. */
  private retryReport(id: string): void {
    const attempts = (this.reportAttempts.get(id) ?? 0) + 1;
    if (attempts > REPORT_RETRY_MAX) {
      this.clearReportRetry(id);
      log.error({ id, attempts }, "Could not persist a sub-session report note; retried on the next start");
      return;
    }
    log.warn({ id, attempts }, "Could not persist a sub-session report note; retrying");
    this.reportAttempts.set(id, attempts);
    const old = this.reportTimers.get(id);
    if (old) clearTimeout(old);
    const timer = setTimeout(() => {
      this.reportTimers.delete(id);
      const record = this.safeGet(id);
      if (!record || record.status !== "finished" || record.reportDelivered) {
        this.clearReportRetry(id);
        return;
      }
      this.deliverReport(record);
    }, REPORT_RETRY_MS);
    timer.unref?.();
    this.reportTimers.set(id, timer);
  }

  private clearReportRetry(id: string): void {
    const timer = this.reportTimers.get(id);
    if (timer) clearTimeout(timer);
    this.reportTimers.delete(id);
    this.reportAttempts.delete(id);
  }
}
