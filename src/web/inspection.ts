import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { CronStore, InvalidScheduleError, type CronJobEdit } from "../cron/store.js";
import { defaultCronZone, localTimeIn } from "../cron/schedule.js";
import { formatSchedule } from "../cron/format.js";
import type { CronJob, CronSchedule } from "../cron/types.js";
import { computeContextStatsFromEvents } from "../lcm/stats.js";
import { summaryBlocksFromEvents, type SummaryBlock } from "../lcm/summary-reader.js";
import type { TranscriptEvent } from "../sessions/transcript-event.js";
import type { SessionEntry } from "../sessions/types.js";
import { claudeSessionId } from "../sessions/store-support.js";
import { WebError, type WebContext, type WebCronJob, type WebCronScheduleInput, type WebCronWriteResult } from "./protocol.js";
import { isEnoent } from "../fs-utils.js";
import { webSessionId } from "./owner.js";

/**
 * Optimistic concurrency over what the owner reviewed — the job's intent —
 * not scheduler bookkeeping, so a run starting or finishing between review
 * and confirmation does not invalidate the confirmation, while any edit to
 * the job itself does.
 */
export function cronRevision(job: CronJob): string {
  const { id, name, schedule, message, sessionKey, enabled, deleteAfterRun } = job;
  return createHash("sha256").update(JSON.stringify({ id, name, schedule, message, sessionKey, enabled, deleteAfterRun })).digest("hex");
}

/** What the Study shows of a job: its intent and run state, never internal bookkeeping. */
export function webCronJob(job: CronJob): WebCronJob {
  return { revision: cronRevision(job), id: job.id, name: job.name, enabled: job.enabled, schedule: job.schedule, scheduleLabel: formatSchedule(job.schedule),
    message: job.message, sessionKey: job.sessionKey, sessionId: webSessionId(job.sessionKey), deleteAfterRun: job.deleteAfterRun, createdAt: job.createdAt,
    nextRunAt: job.nextRunAt, lastRunAt: job.lastRunAt, lastStatus: job.lastStatus, interruptedAt: job.interruptedAt ?? null };
}

/**
 * Cron jobs, read fresh from the database the daemon's scheduler uses (its
 * path is handed over by the daemon, never derived here), through the same
 * CronStore as `tomo cron` and the schedule tools. A confirmed change goes
 * through the store's guarded write transaction like theirs.
 */
export class WebCron {
  /** `ownerKey`: the owner's own conversation, where a job made in the Study delivers. */
  constructor(private readonly path: string | undefined, private readonly ownerKey: () => string | undefined = () => undefined) {}
  async list(): Promise<{ jobs: WebCronJob[] }> {
    return { jobs: this.read().map(webCronJob) };
  }
  protected read(): CronJob[] {
    if (!this.path) throw new WebError(503, "cron_unavailable");
    try { return new CronStore(this.path).list(); }
    catch { throw new WebError(503, "cron_unavailable"); }
  }
  /** Enable / disable (`enabled` given) or delete a job, if it still has the reviewed `revision`. */
  async change(id: string, revision: string, enabled?: boolean): Promise<{ ok: true }> {
    if (!this.read().some((job) => job.id === id)) throw new WebError(404, "job_not_found");
    const guard = (job: CronJob) => cronRevision(job) === revision;
    let result: ReturnType<CronStore["setEnabled"]> | ReturnType<CronStore["remove"]>;
    try {
      const store = new CronStore(this.path);
      result = enabled === undefined ? store.remove(id, guard) : store.setEnabled(id, enabled, guard);
    } catch { throw new WebError(503, "cron_unavailable"); }
    if (result === "refused") throw new WebError(409, "cron_changed");
    if (result === "unschedulable") throw new WebError(422, "unschedulable");
    if (!result) throw new WebError(404, "job_not_found");
    return { ok: true };
  }
  /**
   * Change a job's name, message or schedule, if it still has the reviewed
   * `revision`. Its session never changes. A schedule of another kind brings
   * the default lifecycle of that kind (a date-time runs once and is deleted,
   * the others repeat); the same kind keeps the job's own.
   */
  async edit(id: string, revision: string, edit: { name?: string; message?: string; schedule?: WebCronScheduleInput }): Promise<WebCronWriteResult> {
    const before = this.read().find((job) => job.id === id);
    if (!before) throw new WebError(404, "job_not_found");
    const schedule = edit.schedule && scheduleOf(edit.schedule);
    const change: CronJobEdit = { ...(edit.name !== undefined ? { name: edit.name } : {}), ...(edit.message !== undefined ? { message: edit.message } : {}),
      ...(schedule ? { schedule, ...(schedule.kind !== before.schedule.kind ? { deleteAfterRun: schedule.kind === "at" } : {}) } : {}) };
    const result = this.write((store) => store.update(id, change, (job) => cronRevision(job) === revision));
    if (result === "refused") throw new WebError(409, "cron_changed");
    if (result === "running") throw new WebError(409, "cron_running");
    if (!result) throw new WebError(404, "job_not_found");
    return { ok: true, job: webCronJob(result) };
  }
  /** A new job for the owner's own conversation (enabled; a date-time runs once). */
  async create(input: { name: string; message: string; schedule: WebCronScheduleInput }): Promise<WebCronWriteResult> {
    const sessionKey = this.ownerKey();
    if (!sessionKey) throw new WebError(409, "owner_setup_required");
    this.read();
    const schedule = scheduleOf(input.schedule);
    const job = this.write((store) => store.addSchedulable({ name: input.name, message: input.message, schedule, sessionKey }));
    return { ok: true, job: webCronJob(job) };
  }
  /** One store write: a schedule the store will not take is `invalid_schedule`, one with no future run `unschedulable`, anything else unavailable. */
  private write<T>(fn: (store: CronStore) => T | "unschedulable"): T {
    if (!this.path) throw new WebError(503, "cron_unavailable");
    let result: T | "unschedulable";
    try { result = fn(new CronStore(this.path)); }
    catch (err) {
      if (err instanceof WebError) throw err;
      if (err instanceof InvalidScheduleError) throw new WebError(422, "invalid_schedule");
      throw new WebError(503, "cron_unavailable");
    }
    if (result === "unschedulable") throw new WebError(422, "unschedulable");
    return result;
  }
}

/**
 * The stored schedule for what the page sent. A date-time arrives as wall-clock
 * time plus zone and becomes an instant here, with croner's zone rules; a cron
 * expression with no zone is pinned to this machine's, as `schedule_create` does.
 */
function scheduleOf(input: WebCronScheduleInput): CronSchedule {
  if (input.kind === "at") {
    const at = localTimeIn(input.local, input.tz);
    if (!at) throw new WebError(422, "invalid_schedule");
    return { kind: "at", at };
  }
  if (input.kind === "every") return { kind: "every", everyMs: input.everyMs };
  return { kind: "cron", expr: input.expr.trim(), tz: input.tz ?? defaultCronZone() };
}

const MAX_CONTEXT_FILE = 16 * 1024 * 1024;
const MAX_CONTEXT_LINE = 256 * 1024;
const MAX_CONTEXT_LINES = 20_000;
const MAX_SUMMARIES = 100;
const MAX_SUMMARY_CHARS = 8000;

/**
 * Context usage for one session: the persisted usage (what `tomo status`
 * shows), the shared CLI estimator's breakdown, and retained rollup blocks.
 * Unknown stays unknown: no window is `null`, never zero usage.
 */
export async function readSessionContext(entry: SessionEntry | undefined, sdkSessionsDir: string): Promise<WebContext> {
  const usage = entry?.stats;
  const base = { used: usage?.contextMax ? usage.contextUsed : null, max: usage?.contextMax || null, estimated: usage?.contextEstimated ?? false,
    recordedAt: entry?.lastActiveAt ?? null, breakdown: usage?.contextBreakdown ?? [] };
  const none = { ...base, analysis: null, summaries: [], summariesTruncated: false };
  // The analysis reads the Claude SDK's file; an id of another runtime has none.
  if (!entry || !claudeSessionId(entry)) return { ...none, analysisStatus: "unavailable" };
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(entry.sdkSessionId)) throw new WebError(503, "context_unavailable");
  try {
    const path = resolve(await realpath(sdkSessionsDir), `${entry.sdkSessionId}.jsonl`);
    if (await realpath(path) !== path) throw new WebError(503, "context_unavailable");
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile()) throw new WebError(503, "context_unavailable");
      if (stat.size > MAX_CONTEXT_FILE) return { ...none, analysisStatus: "too_large" };
      const bytes = Buffer.alloc(Math.min(stat.size + 1, MAX_CONTEXT_FILE + 1));
      let bytesRead = 0;
      while (bytesRead < bytes.length) {
        const read = await file.read(bytes, bytesRead, bytes.length - bytesRead, bytesRead);
        if (!read.bytesRead) break;
        bytesRead += read.bytesRead;
      }
      if (bytesRead > MAX_CONTEXT_FILE) return { ...none, analysisStatus: "too_large" };
      const summaries: Array<SummaryBlock & { truncated: boolean }> = []; let summaryCount = 0;
      // Feed the shared estimator one JSON value at a time: never retain a
      // full UTF-8 copy, split-line array, or parsed SDK event graph. Line
      // limits also cover tiny-line / huge-object amplification within 16 MiB.
      function* events(): Iterable<TranscriptEvent> {
        let count = 0;
        for (let start = 0; start < bytesRead;) {
          const newline = bytes.indexOf(10, start);
          const end = newline < 0 || newline > bytesRead ? bytesRead : newline;
          if (end - start > MAX_CONTEXT_LINE || ++count > MAX_CONTEXT_LINES) throw new WebError(413, "context_limit");
          let event: TranscriptEvent;
          try { event = JSON.parse(bytes.toString("utf8", start, end)) as TranscriptEvent; }
          catch { start = end + 1; continue; }
          start = end + 1;
          for (const block of summaryBlocksFromEvents([event])) {
            summaryCount++;
            summaries.push({ ...block, content: block.content.slice(0, MAX_SUMMARY_CHARS), truncated: block.content.length > MAX_SUMMARY_CHARS });
            summaries.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
            if (summaries.length > MAX_SUMMARIES) summaries.pop();
          }
          yield event;
        }
      }
      const analysis = computeContextStatsFromEvents(events());
      return { ...base, analysis: { ...analysis, sections: analysis.sections.slice(-100), truncated: analysis.sections.length > 100 },
        summaries, summariesTruncated: summaryCount > MAX_SUMMARIES, analysisStatus: "available" };
    } finally { await file.close(); }
  } catch (error) {
    if (error instanceof WebError && error.code === "context_limit") return { ...none, analysisStatus: "too_large" };
    if (isEnoent(error)) return { ...none, analysisStatus: "unavailable" };
    throw error;
  }
}
