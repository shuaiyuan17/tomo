// The memory jobs' run record (`memory_runs` in tomo.db, §6 of the
// memory-loop design): one row per attempt at the daily memory pass and the
// weekly upkeep, written by the harness (the rollup runner, forced
// compaction), never by the model. `tomo memory status` reads it.
//
// Bookkeeping only: every call here logs a failure and returns, so a broken
// database never costs a rollup.
import { log } from "../logger.js";
import { sharedTomoDb, type TomoDb } from "../db/index.js";
import { memoryRunOrigin } from "./origin.js";

/** `pass` / `upkeep`: the DM's memory steps; `verify`: the nightly memory check (memory/verify.ts). */
export type MemoryRunJobName = "pass" | "upkeep" | "verify";
/**
 * `done`: the turn that carried the memory step completed and its rollup
 * landed. Not "the step was done in full": the nudge lets the model cut the
 * step short (a memory tool that keeps failing) and the harness cannot see
 * that; the run's `writes` is the evidence of what it did. `ran`: that turn
 * completed but its rollup did not land (the step may have written).
 * `failed`: the turn itself did not complete. `interrupted` (the nightly
 * check only, memory/verify.ts): stopped by a shutdown, or found stale by
 * the next claim; it does not use up the day, once.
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
  /** `verify`: the files the rotating re-check judged (stage 4; null before it, or for the other jobs). */
  rechecked: number | null;
}

/** The reasons the harness skips a memory step, as recorded. */
/**
 * The compaction may have taken only part of the day: what is left still
 * comes due for a rollup with the pass, and any such attempt outranks this
 * skip (decisiveRun).
 */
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
   * End a run begun with {@link begin}: its outcome, and its writes counted
   * from the ledger (rows with its origin made since it started). Writes are
   * counted for a failed or skipped run too: what it changed before it stopped.
   * `endedAt`: when it ended, for a retry of a finish that failed (default now).
   * Returns false when the row could not be updated: the caller keeps the
   * outcome and tries again later (never in a loop).
   */
  finish(id: number | undefined, outcome: Exclude<MemoryRunOutcome, "running">, reason?: string, endedAt?: number, counts?: { checked: number; found: number }): boolean {
    if (id === undefined) return true;
    return this.guarded("finish", false, (db) => {
      const row = db.get<{ job: string; period: string; started_at: number }>("SELECT job, period, started_at FROM memory_runs WHERE id = ?", id);
      if (!row) return true;
      const ended = endedAt ?? this.now();
      const writes = row.job === "pass" || row.job === "upkeep"
        ? Number(db.get<{ n: number }>("SELECT count(*) AS n FROM memory_writes WHERE origin = ? AND at >= ? AND at <= ?",
          memoryRunOrigin(row.job, row.period), row.started_at, ended)?.n ?? 0)
        : null;
      db.run("UPDATE memory_runs SET ended_at = ?, outcome = ?, reason = ?, writes = ?, checked = ?, found = ? WHERE id = ?",
        ended, outcome, reason ?? null, writes, counts?.checked ?? null, counts?.found ?? null, id);
      return true;
    });
  }

  /**
   * A run that did not happen, with why: one finished row, once per job,
   * period and reason (a nudge asked again every hour, or a day two forced
   * compactions took, is still one skip).
   */
  skipped(job: MemoryRunJobName, period: string, reason: string): void {
    this.guarded("skip", undefined, (db) => {
      const at = this.now();
      db.run(
        `INSERT INTO memory_runs (job, period, started_at, ended_at, outcome, reason, writes)
         SELECT ?, ?, ?, ?, 'skipped', ?, ?
         WHERE NOT EXISTS (SELECT 1 FROM memory_runs WHERE job = ? AND period = ? AND outcome = 'skipped' AND reason = ?)`,
        job, period, at, at, reason, job === "verify" ? null : 0, job, period, reason,
      );
    });
  }

  /** The highest run id so far (0 for none), or undefined when it can't be read. */
  lastRunId(): number | undefined {
    return this.guarded<number | undefined>("read the last run id", undefined, (db) => Number(db.get<{ id: number | null }>("SELECT max(id) AS id FROM memory_runs")?.id ?? 0));
  }

  /**
   * Runs left `running` by a process that stopped mid-turn: failed, with
   * why. Told apart by id, not by time (a clock step would misjudge them):
   * only rows with id at or below `upToId` (the last id when this process
   * started, or when it could first read it), and never the ids in
   * `exclude` (the runs this process began). Never a `verify` run: a CLI
   * check may still be alive; those are told by their heartbeat and closed
   * only by the next check's claim (memory/verify.ts). Returns how many it
   * closed, or undefined when the database could not be written (call again later).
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

/**
 * The run that speaks for a period: the latest `done` one; else the latest
 * attempt that carried the step (running, ran, failed); a skip only when
 * there is nothing else. A later skip does not hide a pass that ran.
 */
export function decisiveRun(runs: readonly MemoryRunRow[]): MemoryRunRow | undefined {
  const done = runs.filter((r) => r.outcome === "done");
  if (done.length > 0) return done.at(-1);
  const attempts = runs.filter((r) => r.outcome !== "skipped");
  return (attempts.length > 0 ? attempts : runs).at(-1);
}
