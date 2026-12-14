// What the nightly memory check found (`memory_checks` in tomo.db, §5 of the
// memory-loop design): one row per lens that failed or held on a change.
// Stage 2 (shadow) only appends `open` rows and reads them back for
// `tomo memory status` (counts) and `tomo memory checks` (the owner's
// terminal); nothing acts on them yet.
//
// PRIVATE, like the ledger: `lines`, `reason` and `evidence` quote private
// memory and the owner's conversation. The table is in tomo.db under data/,
// nothing under src/web reads it, it enters no prompt, and its text is
// dropped after the ledger's retention (tests/memory-ledger-privacy.test.ts).
import type { TomoDb } from "../db/index.js";
import { MEMORY_LEDGER_TEXT_DAYS } from "./ledger.js";

export const MEMORY_CHECK_LENSES = ["evidence", "temporal", "preservation", "placement"] as const;
export type MemoryCheckLens = (typeof MEMORY_CHECK_LENSES)[number];
export type MemoryCheckVerdict = "pass" | "fail" | "hold";
/** Only `open` is written in stage 2; the others are stage 3's. */
export type MemoryCheckStatus = "open" | "fixed" | "dismissed" | "waiting-owner";

/** One finding as the check run records it. */
export interface MemoryCheckFinding {
  writeIds: number[];
  /** When the oldest of those writes was made: the finding's text is kept as long as that write's. */
  firstWriteAt: number;
  /** The file it concerns (a move's: where the file went). */
  path: string;
  lines?: string;
  lens: MemoryCheckLens;
  verdict: "fail" | "hold";
  reason: string;
  evidence?: string;
}

export interface MemoryCheckRow extends MemoryCheckFinding {
  id: number;
  createdAt: number;
  runId: number | null;
  status: MemoryCheckStatus;
  timesListed: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Append findings (inside the caller's transaction, if any). Returns how many. */
export function insertMemoryChecks(db: TomoDb, runId: number | null, at: number, findings: readonly MemoryCheckFinding[]): number {
  for (const f of findings) {
    db.run(
      `INSERT INTO memory_checks (created_at, run_id, write_ids, first_write_at, path, lines, lens, verdict, reason, evidence, status, times_listed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 0)`,
      at, runId, JSON.stringify(f.writeIds), f.firstWriteAt, f.path, f.lines ?? null, f.lens, f.verdict, f.reason, f.evidence ?? null,
    );
  }
  return findings.length;
}

function writeIdsOf(raw: unknown): number[] {
  try {
    const parsed = JSON.parse(String(raw)) as unknown;
    return Array.isArray(parsed) ? parsed.filter((n): n is number => typeof n === "number") : [];
  } catch {
    return [];
  }
}

function rowOf(r: Record<string, unknown>): MemoryCheckRow {
  return {
    id: Number(r.id),
    createdAt: Number(r.created_at),
    runId: r.run_id === null ? null : Number(r.run_id),
    writeIds: writeIdsOf(r.write_ids),
    firstWriteAt: Number(r.first_write_at),
    path: String(r.path),
    ...(r.lines !== null ? { lines: String(r.lines) } : {}),
    lens: String(r.lens) as MemoryCheckLens,
    verdict: String(r.verdict) as "fail" | "hold",
    reason: r.reason === null ? "" : String(r.reason),
    ...(r.evidence !== null ? { evidence: String(r.evidence) } : {}),
    status: String(r.status) as MemoryCheckStatus,
    timesListed: Number(r.times_listed),
  };
}

/** Every open finding, oldest first. */
export function readOpenMemoryChecks(db: TomoDb): MemoryCheckRow[] {
  return db.all<Record<string, unknown>>("SELECT * FROM memory_checks WHERE status = 'open' ORDER BY created_at, id").map(rowOf);
}

/** Findings made at or after `since`, oldest first (status's per-day results). */
export function readMemoryChecksSince(db: TomoDb, since: number): MemoryCheckRow[] {
  return db.all<Record<string, unknown>>("SELECT * FROM memory_checks WHERE created_at >= ? ORDER BY created_at, id", since).map(rowOf);
}

/** How many findings are open, and when the oldest was made. */
export function openMemoryCheckSummary(db: TomoDb): { open: number; oldestAt: number | null } {
  const r = db.get<{ n: number; oldest: number | null }>("SELECT count(*) AS n, min(created_at) AS oldest FROM memory_checks WHERE status = 'open'");
  return { open: Number(r?.n ?? 0), oldestAt: r?.oldest === null || r?.oldest === undefined ? null : Number(r.oldest) };
}

/**
 * Drop the text (lines, reason, evidence) of findings whose oldest write is
 * past the ledger's text retention: they quote that write, and the ledger
 * drops its text then (pruneMemoryLedgerText), so the finding does too, not
 * a retention later. Returns how many rows it emptied. Throws on a database error.
 */
export function pruneMemoryCheckText(db: TomoDb, now: number, days = MEMORY_LEDGER_TEXT_DAYS): number {
  const cutoff = now - days * DAY_MS;
  return db.transaction(() => db.run(
    "UPDATE memory_checks SET lines = NULL, reason = NULL, evidence = NULL WHERE first_write_at < ? AND (lines IS NOT NULL OR reason IS NOT NULL OR evidence IS NOT NULL)",
    cutoff,
  ));
}
