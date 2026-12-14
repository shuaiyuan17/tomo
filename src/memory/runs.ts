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

/** `verify` is stage 2's nightly check; the column takes it already. */
export type MemoryRunJobName = "pass" | "upkeep" | "verify";
export type MemoryRunOutcome = "running" | "done" | "skipped" | "failed";

export interface MemoryRunRow {
  id: number;
  job: MemoryRunJobName;
  period: string;
  startedAt: number;
  endedAt: number | null;
  outcome: MemoryRunOutcome;
  reason: string | null;
  writes: number | null;
}

/** The reasons the harness skips a memory step, as recorded. */
export const SKIP_FORCED_COMPACTION = "forced compaction took the day";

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
  begin(job: "pass" | "upkeep", period: string): number | undefined {
    return this.guarded("begin", undefined, (db) => {
      db.run("INSERT INTO memory_runs (job, period, started_at, outcome) VALUES (?, ?, ?, 'running')", job, period, this.now());
      return Number(db.get<{ id: number }>("SELECT last_insert_rowid() AS id")?.id);
    });
  }

  /**
   * End a run begun with {@link begin}: its outcome, and its writes counted
   * from the ledger (rows with its origin made since it started). Writes are
   * counted for a failed or skipped run too: what it changed before it stopped.
   */
  finish(id: number | undefined, outcome: Exclude<MemoryRunOutcome, "running">, reason?: string): void {
    if (id === undefined) return;
    this.guarded("finish", undefined, (db) => {
      const row = db.get<{ job: string; period: string; started_at: number }>("SELECT job, period, started_at FROM memory_runs WHERE id = ?", id);
      if (!row) return;
      const ended = this.now();
      const writes = row.job === "pass" || row.job === "upkeep"
        ? Number(db.get<{ n: number }>("SELECT count(*) AS n FROM memory_writes WHERE origin = ? AND at >= ? AND at <= ?",
          memoryRunOrigin(row.job, row.period), row.started_at, ended)?.n ?? 0)
        : null;
      db.run("UPDATE memory_runs SET ended_at = ?, outcome = ?, reason = ?, writes = ? WHERE id = ?", ended, outcome, reason ?? null, writes, id);
    });
  }

  /** A run that did not happen, with why: one finished row. */
  skipped(job: "pass" | "upkeep", period: string, reason: string): void {
    this.guarded("skip", undefined, (db) => {
      const at = this.now();
      db.run("INSERT INTO memory_runs (job, period, started_at, ended_at, outcome, reason, writes) VALUES (?, ?, ?, ?, 'skipped', ?, 0)", job, period, at, at, reason);
    });
  }

  /**
   * Runs left `running` by a process that stopped mid-turn: failed, with
   * why. Called once when the daemon starts its runner, before any new run.
   */
  closeInterrupted(): number {
    return this.guarded("close interrupted", 0, (db) => db.run(
      "UPDATE memory_runs SET outcome = 'failed', reason = 'Tomo stopped before it finished', ended_at = ? WHERE outcome = 'running'",
      this.now(),
    ));
  }
}

/** Every run of `job` whose period is in `periods`, oldest first (read side: `tomo memory status`). */
export function readMemoryRuns(db: TomoDb, job: MemoryRunJobName, periods: readonly string[]): MemoryRunRow[] {
  if (periods.length === 0) return [];
  const rows = db.all<Record<string, unknown>>(
    `SELECT id, job, period, started_at, ended_at, outcome, reason, writes FROM memory_runs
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
  }));
}

/**
 * The run that speaks for a period: the latest `done` one if any (a later
 * skip or failure does not undo a pass that ran), else the latest attempt.
 */
export function decisiveRun(runs: readonly MemoryRunRow[]): MemoryRunRow | undefined {
  const done = runs.filter((r) => r.outcome === "done");
  return (done.length > 0 ? done : runs).at(-1);
}
