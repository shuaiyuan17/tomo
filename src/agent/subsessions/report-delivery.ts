/**
 * Handing a finished task's report to its owning session: the pinned note,
 * the wake, the delivered mark, and the in-process retries of each. Its own
 * state is the retry timers and the marks that could not be written yet.
 */
import { log } from "../../logger.js";
import { formatTomoEvent, neutralizeTomoEventTags } from "../../tomo-event.js";
import { attachmentLine, decisionLines, reportNoteName } from "./record-helpers.js";
import { taskActivityBody } from "./notes.js";
import { scopeTools, type ScopeTools } from "./scope-tools.js";
import type { SubsessionServiceDeps } from "./service-types.js";
import type { SubsessionStore } from "./store.js";
import { needsOwner, reportNumber, type SubsessionAttachment, type SubsessionRecord } from "./types.js";
import { truncate } from "../../truncate.js";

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

/** The files the report carries: where they are, and how the owner gets them. */
function attachmentLines(files: readonly SubsessionAttachment[] = []): string[] {
  if (files.length === 0) return [];
  return [
    `Files attached to it (the owner can open each from the task, in the web and iOS apps):`,
    ...files.map(attachmentLine),
    "To send one with your message in a chat, add a MEDIA: line with its path.",
  ];
}

/** What to do with a report, in its own note, so it holds for whichever turn reads it; said once per report. */
function reportCheck(id: string, tools: ScopeTools): string {
  return `Before you pass it on, check it: compare the report and what the task produced with what was asked (${tools.record} ${id} shows its brief and the full report; ${tools.transcript} ${id}, its last turns, when a claim needs checking). If it falls short, send it back with ${tools.message} ${id} saying what is missing, and tell the owner only once it is done. Otherwise tell the owner (for a group's task, that group) the result in a few lines, in your own words: in your reply if you are answering them now, else with ${tools.tell}. Decide what, if anything, belongs in memory.`;
}

/** The note a finished task's report goes to its owning session in. The report, its title and what it asks of the owner are a model's words. */
export function formatReportNote(record: SubsessionRecord): string {
  const report = record.report ?? "";
  const excerpt = truncate(report, REPORT_NOTE_EXCERPT);
  const earlier = (record.earlierReports ?? []).map((e) => `#${e.seq}`);
  const ask = needsOwner(record);
  const tools = scopeTools(record.parentKey);
  return formatTomoEvent("subsession-report", neutralizeTomoEventTags(record.projectTask
    // The number is what set_task_resolved's `owner_done` takes.
    ? taskActivityBody(record.id, ask ? "ready" : "result", { ...(ask ? { report: reportNumber(record) } : {}), text: excerpt })
    : [
      `Sub-session ${record.id} ("${record.title}") finished. Its report #${record.reportSeq ?? 1}${report.length > REPORT_NOTE_EXCERPT ? ` (start; read the whole report with ${tools.record})` : ""}:`,
      excerpt,
      ...decisionLines(record),
      ...(earlier.length > 0 ? [`Its earlier report${earlier.length === 1 ? "" : "s"} ${earlier.join(", ")} ${earlier.length === 1 ? "is" : "are"} kept too: ${tools.record} shows ${earlier.length === 1 ? "it" : "them"}.`] : []),
      ...attachmentLines(record.attachments),
      ask
        ? `It needs the owner to: ${ask.replace(/[.。]+$/, "")}. Tell them. The task shows as "Needs you" until they do it: once they say it is done (or no longer needed), ${tools.done(record.id, reportNumber(record))}. Their own message to the task clears it too.`
        : "It needs nothing from the owner.",
      "",
      reportCheck(record.id, tools),
    ].join("\n")), { name: reportNoteName(record) });
}

export class ReportDelivery {
  private readonly reportTimers = new Map<string, NodeJS.Timeout>();
  private readonly reportAttempts = new Map<string, number>();
  /**
   * Reports noted and woken whose `reportDelivered` mark is not yet written
   * (task id → seq): a task_finish meanwhile treats them as delivered. Kept for
   * the process's life, past the last retry.
   */
  readonly markOwed = new Map<string, number | undefined>();

  constructor(private readonly host: ReportDeliveryHost) {}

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
   * The report goes to the owning session as a pinned note, then a silent
   * wake. A note already queued for it is not added twice. The wake is in
   * memory; every start rewakes for a delivered report whose note is unread.
   */
  deliverReport(record: SubsessionRecord): void {
    // An earlier report kept unread whose own note was never written gets
    // that note first: until it is on disk, nothing else holds its text once
    // the record goes.
    if (!this.deliverEarlierReports(record)) {
      this.retryReport(record.id);
      return;
    }
    if (this.reportNotePending(record)) {
      // Its note is on disk already (a note that did not commit is not held
      // in memory either): wake, then mark.
      this.clearReportRetry(record.id);
      this.wakeForReport(record);
      this.markReportDelivered(record.id, record.reportSeq);
      return;
    }
    const note = formatReportNote(record);
    // The note and the delivered mark commit in one transaction, or neither
    // does (then nothing is held in memory, and the whole delivery is tried
    // again): no window with the note on disk and the record still saying
    // undelivered, so no second note. The wake goes after the commit.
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
   * Record the report delivered (`seq` only: a newer task_finish is not). A
   * failed write retries on its own, never the delivery (a second note would
   * tell twice), up to REPORT_RETRY_MAX; past that, the next start redelivers.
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
        : this.deps.queuePendingNote(record.parentKey, formatTomoEvent("subsession-report", neutralizeTomoEventTags([
          `Sub-session ${record.id} ("${record.title}") finished earlier. Its report #${e.seq}, replaced by a later one before it was read:`,
          e.text.length > REPORT_NOTE_EXCERPT ? `${e.text.slice(0, REPORT_NOTE_EXCERPT - 1)}… (read the whole report with ${scopeTools(record.parentKey).record})` : e.text,
          ...attachmentLines(e.attachments),
        ].join("\n")), { name }));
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

  /** The report note's wake: the merged message wake with its backoff (SubsessionWakes); without one (tests), a plain turn. */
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
