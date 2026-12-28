// The memory jobs' run record (`memory_runs`), written by the harness, never
// the model. Bookkeeping only: a failure is logged, so a broken database
// never costs a rollup.
import { log } from "../logger.js";
import { sharedTomoDb, type TomoDb } from "../db/index.js";
import { memoryRunOrigin } from "./origin.js";

/** `pass` / `upkeep`: the DM's memory steps; `verify`: the nightly memory check (memory/verify.ts). */
export type MemoryRunJobName = "pass" | "upkeep" | "verify";
/**
 * `done`: the step's turn completed and its rollup landed (not that the step
 * was done in full: `writes` is the evidence). `ran`: completed, rollup not
 * landed. `failed`: the turn did not complete. `interrupted` (nightly check
 * only): does not use up the day, once.
 */
export type MemoryRunOutcome = "running" | "done" | "ran" | "skipped" | "failed" | "interrupted";

export interface MemoryRunRow {
  id: number;
  job: MemoryRunJobName;
  period: string;
  startedAt: number;
  endedAt: number | null;
  outcome: MemoryRunOutcome;
  reason: string | null;
  writes: number | null;
  /** `verify`: the changes it checked (marked verified), and the findings it recorded. */
  checked: number | null;
  found: number | null;
  /** `verify`: the files the rotating re-check judged (null on rows older than the column, and for the other jobs). */
  rechecked: number | null;
}

/** What is left still comes due with the pass, and any such attempt outranks this skip. */
export const SKIP_FORCED_COMPACTION = "forced compaction took part or all of the day";

export interface MemoryRunsOptions {
  dbPath: string;
  /** The connection (tests); default this process's shared one. */
  db?: () => TomoDb;
  now?: () => number;
}

/** Writes `memory_runs` rows. Never throws. */
export class MemoryRuns {
  private readonly now: () => number;
  constructor(private readonly opts: MemoryRunsOptions) {
    this.now = opts.now ?? Date.now;
  }

  private db(): TomoDb {
    return this.opts.db ? this.opts.db() : sharedTomoDb(this.opts.dbPath);
  }

  private guarded<T>(what: string, fallback: T, fn: (db: TomoDb) => T): T {
    try {
      const db = this.db();
      return db.transaction(() => fn(db));
    } catch (err) {
      log.warn({ err }, `Memory run record: ${what} failed`);
      return fallback;
    }
  }

  /** A run that starts now (the nudge turn is about to run). Returns its id, or undefined when it could not be recorded. */
  begin(job: MemoryRunJobName, period: string): number | undefined {
    return this.guarded("begin", undefined, (db) => {
      db.run("INSERT INTO memory_runs (job, period, started_at, outcome) VALUES (?, ?, ?, 'running')", job, period, this.now());
      return Number(db.get<{ id: number }>("SELECT last_insert_rowid() AS id")?.id);
    });
  }

  /**
   * Writes counted from the ledger, for failed and skipped runs too. False
   * when the row could not be updated: the caller retries later, never in a
   * loop.
   */
  finish(id: number | undefined, outcome: Exclude<MemoryRunOutcome, "running">, reason?: string, endedAt?: number): boolean {
    if (id === undefined) return true;
    return this.guarded("finish", false, (db) => {
      const row = db.get<{ job: string; period: string; started_at: number }>("SELECT job, period, started_at FROM memory_runs WHERE id = ?", id);
      if (!row) return true;
      const ended = endedAt ?? this.now();
      const writes = row.job === "pass" || row.job === "upkeep"
        ? Number(db.get<{ n: number }>("SELECT count(*) AS n FROM memory_writes WHERE origin = ? AND at >= ? AND at <= ?",
          memoryRunOrigin(row.job, row.period), row.started_at, ended)?.n ?? 0)
        : null;
      db.run("UPDATE memory_runs SET ended_at = ?, outcome = ?, reason = ?, writes = ? WHERE id = ?",
        ended, outcome, reason ?? null, writes, id);
      return true;
    });
  }

  /** One row per job, period and reason, however often it recurs. Not for `verify`, which records its own skips. */
  skipped(job: Exclude<MemoryRunJobName, "verify">, period: string, reason: string): void {
    this.guarded("skip", undefined, (db) => {
      const at = this.now();
      db.run(
        `INSERT INTO memory_runs (job, period, started_at, ended_at, outcome, reason, writes)
         SELECT ?, ?, ?, ?, 'skipped', ?, ?
         WHERE NOT EXISTS (SELECT 1 FROM memory_runs WHERE job = ? AND period = ? AND outcome = 'skipped' AND reason = ?)`,
        job, period, at, at, reason, 0, job, period, reason,
      );
    });
  }

  /** Every run of this job on record for the period, oldest first. Undefined when it can't be read. */
  of(job: MemoryRunJobName, period: string): Array<Pick<MemoryRunRow, "outcome" | "reason">> | undefined {
    return this.guarded<Array<Pick<MemoryRunRow, "outcome" | "reason">> | undefined>("read a period's runs", undefined,
      (db) => db.all<Pick<MemoryRunRow, "outcome" | "reason">>("SELECT outcome, reason FROM memory_runs WHERE job = ? AND period = ? ORDER BY started_at, id", job, period));
  }

  /** The highest run id so far (0 for none), or undefined when it can't be read. */
  lastRunId(): number | undefined {
    return this.guarded<number | undefined>("read the last run id", undefined, (db) => Number(db.get<{ id: number | null }>("SELECT max(id) AS id FROM memory_runs")?.id ?? 0));
  }

  /**
   * By id, never time: ids up to `upToId`, never this process's own. Never a
   * `verify` run (a CLI check may be alive; its heartbeat decides). Undefined
   * when the database could not be written.
   */
  closeInterrupted(upToId: number, exclude: readonly number[] = []): number | undefined {
    return this.guarded<number | undefined>("close interrupted", undefined, (db) => db.run(
      `UPDATE memory_runs SET outcome = 'failed', reason = 'Tomo stopped before it finished', ended_at = ?
       WHERE outcome = 'running' AND job != 'verify' AND id <= ?${exclude.length > 0 ? ` AND id NOT IN (${exclude.map(() => "?").join(", ")})` : ""}`,
      this.now(), upToId, ...exclude,
    ));
  }
}

/** Every run of `job` whose period is in `periods`, oldest first (read side: `tomo memory status`). */
export function readMemoryRuns(db: TomoDb, job: MemoryRunJobName, periods: readonly string[]): MemoryRunRow[] {
  if (periods.length === 0) return [];
  // A read-only opener may see a database from before migration 8 (the daemon not yet restarted).
  const hasRechecked = Number(db.get<{ n: number }>("SELECT count(*) AS n FROM pragma_table_info('memory_runs') WHERE name = 'rechecked'")?.n ?? 0) === 1;
  const rows = db.all<Record<string, unknown>>(
    `SELECT id, job, period, started_at, ended_at, outcome, reason, writes, checked, found, ${hasRechecked ? "rechecked" : "NULL AS rechecked"} FROM memory_runs
     WHERE job = ? AND period IN (${periods.map(() => "?").join(", ")}) ORDER BY started_at, id`,
    job, ...periods,
  );
  return rows.map((r) => ({
    id: Number(r.id),
    job: String(r.job) as MemoryRunJobName,
    period: String(r.period),
    startedAt: Number(r.started_at),
    endedAt: r.ended_at === null ? null : Number(r.ended_at),
    outcome: String(r.outcome) as MemoryRunOutcome,
    reason: r.reason === null ? null : String(r.reason),
    writes: r.writes === null ? null : Number(r.writes),
    checked: r.checked === null ? null : Number(r.checked),
    found: r.found === null ? null : Number(r.found),
    rechecked: r.rechecked === null || r.rechecked === undefined ? null : Number(r.rechecked),
  }));
}

/** Latest `done`; else latest attempt with the step; a skip only when nothing else. */
export function decisiveRun(runs: readonly MemoryRunRow[]): MemoryRunRow | undefined {
  const done = runs.filter((r) => r.outcome === "done");
  if (done.length > 0) return done.at(-1);
  const attempts = runs.filter((r) => r.outcome !== "skipped");
  return (attempts.length > 0 ? attempts : runs).at(-1);
}
