// What the nightly memory check found (`memory_checks` in tomo.db, §5 of the
// memory-loop design): one row per lens that failed or held on a change.
// The check run appends `open` rows; `tomo memory status` and `tomo memory
// checks` read them back. With `memory.verify.act` on (stage 3,
// memory/close.ts) the owner's DM reads the open ones with
// `memory_check_list` (listMemoryChecks) and closes each with
// `memory_check_resolve` (resolveMemoryCheck); one shown on
// MEMORY_CHECK_PARK_AFTER days and still open is parked.
//
// PRIVATE, like the ledger: `lines`, `reason`, `evidence` and `resolution`
// quote private memory and the owner's conversation. The table is in tomo.db
// under data/, nothing under src/web reads it, its text enters only the
// result of memory_check_list on the owner's own full-prompt DM turn (never a
// nudge, a note or the log: memory/close.ts), and it is dropped after
// the ledger's retention (tests/memory-ledger-privacy.test.ts).
import type { TomoDb } from "../db/index.js";
import { MEMORY_LEDGER_TEXT_DAYS } from "./ledger.js";
import { isOwnerConversationOrigin } from "./verify-input.js";

export const MEMORY_CHECK_LENSES = ["evidence", "temporal", "preservation", "placement"] as const;
export type MemoryCheckLens = (typeof MEMORY_CHECK_LENSES)[number];
export type MemoryCheckVerdict = "pass" | "fail" | "hold";
/**
 * `open`: waiting to be handled (memory_check_list shows it, with `act` on).
 * `parked`: shown on MEMORY_CHECK_PARK_AFTER days without being closed: no
 * longer listed, counted in the weekly health line. `waiting-owner`: only the
 * owner can settle it (a todo asks them). `fixed` / `dismissed`: closed.
 */
export type MemoryCheckStatus = "open" | "parked" | "fixed" | "dismissed" | "waiting-owner";
/** How memory_check_resolve closes a finding. */
export type MemoryCheckOutcome = "fixed" | "dismissed" | "ask_owner";
export const MEMORY_CHECK_OUTCOMES = ["fixed", "dismissed", "ask_owner"] as const;
/** A finding memory_check_list showed on this many days and still open is parked. */
export const MEMORY_CHECK_PARK_AFTER = 3;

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
  /** When memory_check_resolve took it, and the note it was given (stage 3). */
  resolvedAt?: number;
  resolution?: string;
  /** When an urgent finding's note was queued (or found already pending). */
  notifiedAt?: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Append findings (inside the caller's transaction, if any). Returns their ids, in order. */
export function insertMemoryChecks(db: TomoDb, runId: number | null, at: number, findings: readonly MemoryCheckFinding[]): number[] {
  const ids: number[] = [];
  for (const f of findings) {
    db.run(
      `INSERT INTO memory_checks (created_at, run_id, write_ids, first_write_at, path, lines, lens, verdict, reason, evidence, status, times_listed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 0)`,
      at, runId, JSON.stringify(f.writeIds), f.firstWriteAt, f.path, f.lines ?? null, f.lens, f.verdict, f.reason, f.evidence ?? null,
    );
    ids.push(Number(db.get<{ id: number }>("SELECT last_insert_rowid() AS id")?.id));
  }
  return ids;
}

/** Urgent: not left for the next day's pass (a placement fail: private text in a shared file, or a secret stored). */
export function isUrgentMemoryCheck(f: Pick<MemoryCheckFinding, "lens" | "verdict">): boolean {
  return f.lens === "placement" && f.verdict === "fail";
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
    ...(r.resolved_at !== null && r.resolved_at !== undefined ? { resolvedAt: Number(r.resolved_at) } : {}),
    ...(r.resolution !== null && r.resolution !== undefined ? { resolution: String(r.resolution) } : {}),
    ...(r.notified_at !== null && r.notified_at !== undefined ? { notifiedAt: Number(r.notified_at) } : {}),
  };
}

/** Every finding, open or closed, oldest first (`tomo memory checks --all`). */
export function readAllMemoryChecks(db: TomoDb): MemoryCheckRow[] {
  return db.all<Record<string, unknown>>("SELECT * FROM memory_checks ORDER BY created_at, id").map(rowOf);
}

/** Findings still to be handled (open, parked, waiting for the owner), oldest first (`tomo memory checks`). */
export function readUnresolvedMemoryChecks(db: TomoDb): MemoryCheckRow[] {
  return db.all<Record<string, unknown>>("SELECT * FROM memory_checks WHERE status IN ('open', 'parked', 'waiting-owner') ORDER BY created_at, id").map(rowOf);
}

/**
 * Park the open findings already shown on MEMORY_CHECK_PARK_AFTER different
 * days, the last of them before `today`: the turn that last saw them has
 * had its chance. Returns how many. Throws on a database error.
 */
export function parkStaleMemoryChecks(db: TomoDb, today: string): number {
  return db.run(
    "UPDATE memory_checks SET status = 'parked' WHERE status = 'open' AND times_listed >= ? AND last_listed_day IS NOT NULL AND last_listed_day < ?",
    MEMORY_CHECK_PARK_AFTER, today,
  );
}

/** How many findings memory_check_list would show today (open, after parking). Throws on a database error. */
export function countListableMemoryChecks(db: TomoDb, today: string): number {
  return db.transaction(() => {
    parkStaleMemoryChecks(db, today);
    return Number(db.get<{ n: number }>("SELECT count(*) AS n FROM memory_checks WHERE status = 'open'")?.n ?? 0);
  });
}

/**
 * What memory_check_list returns: up to `limit` open findings, placement
 * fails first, then oldest first, and how many more are open. Showing them
 * is what counts as listing: each one's `times_listed` goes up once per
 * local day (`today`, YYYY-MM-DD), and one shown on
 * MEMORY_CHECK_PARK_AFTER days and still open is parked on a later day
 * (parkStaleMemoryChecks). One write transaction. Throws on a database error.
 */
export function listMemoryChecks(db: TomoDb, today: string, limit: number): { rows: MemoryCheckRow[]; more: number } {
  return db.transaction(() => {
    parkStaleMemoryChecks(db, today);
    const rows = db.all<Record<string, unknown>>(
      `SELECT * FROM memory_checks WHERE status = 'open'
       ORDER BY CASE WHEN lens = 'placement' AND verdict = 'fail' THEN 0 ELSE 1 END, created_at, id LIMIT ?`,
      limit,
    ).map(rowOf);
    for (const r of rows) {
      db.run(
        "UPDATE memory_checks SET times_listed = times_listed + 1, last_listed_day = ? WHERE id = ? AND (last_listed_day IS NULL OR last_listed_day <> ?)",
        today, r.id, today,
      );
    }
    const total = Number(db.get<{ n: number }>("SELECT count(*) AS n FROM memory_checks WHERE status = 'open'")?.n ?? 0);
    const listed = rows.map((r) => rowOf(db.get<Record<string, unknown>>("SELECT * FROM memory_checks WHERE id = ?", r.id)!));
    return { rows: listed, more: Math.max(0, total - rows.length) };
  });
}

/** Open urgent findings (isUrgentMemoryCheck) no note has been queued for yet. */
export function unnotifiedUrgentMemoryChecks(db: TomoDb): number[] {
  return db.all<{ id: number }>(
    "SELECT id FROM memory_checks WHERE status = 'open' AND lens = 'placement' AND verdict = 'fail' AND notified_at IS NULL ORDER BY id",
  ).map((r) => Number(r.id));
}

/** A note covers these urgent findings (queued now, or one already pending). */
export function markMemoryChecksNotified(db: TomoDb, ids: readonly number[], now: number): void {
  db.transaction(() => {
    for (const id of ids) db.run("UPDATE memory_checks SET notified_at = ? WHERE id = ? AND notified_at IS NULL", now, id);
  });
}

/** Findings by status (every status present, zero when none). */
export function memoryCheckStatusCounts(db: TomoDb): Record<MemoryCheckStatus, number> {
  const out: Record<MemoryCheckStatus, number> = { open: 0, parked: 0, "waiting-owner": 0, fixed: 0, dismissed: 0 };
  for (const r of db.all<{ status: string; n: number }>("SELECT status, count(*) AS n FROM memory_checks GROUP BY status")) {
    if (r.status in out) out[r.status as MemoryCheckStatus] = Number(r.n);
  }
  return out;
}

/** A line compared for overlap: whitespace collapsed, trimmed, a leading list marker dropped. */
function normLine(line: string): string {
  return line.replace(/\s+/g, " ").trim().replace(/^[-*+] /, "");
}

/** Shorter normalized lines than this never count as overlap: a bare "-" is in everything. */
const OVERLAP_MIN_CHARS = 4;

/** Do any of `a` and `b`'s lines contain one another (normalized)? */
export function linesOverlap(a: string, b: string): boolean {
  const left = a.split("\n").map(normLine).filter((l) => l.length >= OVERLAP_MIN_CHARS);
  const right = b.split("\n").map(normLine).filter((l) => l.length >= OVERLAP_MIN_CHARS);
  return left.some((x) => right.some((y) => x.includes(y) || y.includes(x)));
}

/**
 * Was the finding addressed? A write made after it, by the owner's own
 * conversation (turn, the daily pass, the weekly upkeep: never a group, a
 * task or an unknown origin), to its file, that moved or deleted the file
 * (or moved another onto its path),
 * or whose removed or added lines overlap the finding's quoted lines. With
 * no quoted lines (none, or dropped with the text), any such write counts.
 * What `fixed` is checked against: the model's word is not enough, and
 * neither is touching the file.
 */
export function findingAddressed(db: TomoDb, row: Pick<MemoryCheckRow, "path" | "createdAt" | "lines">): boolean {
  const writes = db.all<{ origin: string; tool: string; removed: string | null; added: string | null }>(
    "SELECT origin, tool, removed, added FROM memory_writes WHERE at > ? AND (path = ? OR (tool = 'move' AND to_path = ?)) ORDER BY id",
    row.createdAt, row.path, row.path,
  ).filter((w) => isOwnerConversationOrigin(w.origin));
  const quoted = row.lines?.trim() ? row.lines : undefined;
  return writes.some((w) => w.tool === "move" || w.tool === "delete" || !quoted
    || linesOverlap(quoted, w.removed ?? "") || linesOverlap(quoted, w.added ?? ""));
}

/** What memory_check_resolve answers. */
export interface MemoryCheckResolution { ok: boolean; text: string }

const RESOLUTION_MAX = 1000;

/**
 * Close (or hand to the owner) one finding, for memory_check_resolve. In one
 * write transaction: `fixed` only when the ledger shows it addressed
 * (findingAddressed); `dismissed` only with a note; `ask_owner` makes it
 * waiting-owner. A closed finding stays closed. Throws on a database error.
 */
export function resolveMemoryCheck(db: TomoDb, id: number, outcome: MemoryCheckOutcome, note: string | undefined, now: number): MemoryCheckResolution {
  const text = note?.trim() ? Array.from(note.trim()).slice(0, RESOLUTION_MAX).join("") : undefined;
  return db.transaction(() => {
    const r = db.get<Record<string, unknown>>("SELECT * FROM memory_checks WHERE id = ?", id);
    if (!r) return { ok: false, text: `There is no finding #${id}. The ids are the ones memory_check_list gave you.` };
    const row = rowOf(r);
    if (row.status === "fixed" || row.status === "dismissed") return { ok: false, text: `Finding #${id} is already closed (${row.status}).` };
    if (outcome === "dismissed" && !text) {
      return { ok: false, text: `Finding #${id} was not closed: dismissing needs a note saying why the finding is wrong or not worth acting on, or what you did instead.` };
    }
    if (outcome === "fixed" && !findingAddressed(db, row)) {
      const what = row.lines?.trim()
        ? `no change you made to ${row.path} since the check removed or rewrote the quoted lines, or moved or deleted the file`
        : `you have not changed ${row.path} since the check`;
      return { ok: false, text: `Finding #${id} was not closed as fixed: ${what} (only your own changes count, not a group's or a task's). Change those lines with the memory tools, then call this again. If the fix took another shape (the content went to another file, or it needed no change), close it as dismissed with a note saying what you did instead.` };
    }
    const status: MemoryCheckStatus = outcome === "ask_owner" ? "waiting-owner" : outcome;
    db.run("UPDATE memory_checks SET status = ?, resolved_at = ?, resolution = ? WHERE id = ?", status, now, text ?? null, id);
    if (outcome === "ask_owner") {
      return { ok: true, text: `Finding #${id} is now waiting for the owner. Add a todo (todo_add, waiting on the owner) to ask them what you need to know: a memory pass can't ask them itself. Once they answer, fix or dismiss it with this tool.` };
    }
    return { ok: true, text: outcome === "fixed" ? `Finding #${id} is closed as fixed. Tonight's check looks at your change like any other.` : `Finding #${id} is dismissed.` };
  });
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
 * Drop the text (lines, reason, evidence, resolution) of findings whose oldest write is
 * past the ledger's text retention: they quote that write, and the ledger
 * drops its text then (pruneMemoryLedgerText), so the finding does too, not
 * a retention later. Returns how many rows it emptied. Throws on a database error.
 */
export function pruneMemoryCheckText(db: TomoDb, now: number, days = MEMORY_LEDGER_TEXT_DAYS): number {
  const cutoff = now - days * DAY_MS;
  return db.transaction(() => db.run(
    "UPDATE memory_checks SET lines = NULL, reason = NULL, evidence = NULL, resolution = NULL WHERE first_write_at < ? AND (lines IS NOT NULL OR reason IS NOT NULL OR evidence IS NOT NULL OR resolution IS NOT NULL)",
    cutoff,
  ));
}
