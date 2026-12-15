// What the nightly memory check found (`memory_checks` in tomo.db, §5 of the
// memory-loop design): one row per lens that failed or held on a change.
// The check run appends `open` rows; `tomo memory status` and `tomo memory
// checks` read them back. With `memory.verify.act` on (stage 3,
// memory/close.ts) the owner's DM reads the open ones with
// `memory_check_list` (listableMemoryChecks, then countMemoryCheckShowings for what it rendered) and closes each with
// `memory_check_resolve` (resolveMemoryCheck); one shown on
// MEMORY_CHECK_PARK_AFTER days and still open is parked.
//
// PRIVATE, like the ledger: `lines`, `reason`, `evidence` and `resolution`
// quote private memory and the owner's conversation. The table is in tomo.db
// under data/, nothing under src/web reads it (the web's Memory page gets a
// finding's id, path, lens, verdict, status, time and line numbers, for public
// files only, through memory/public-marks.ts), its text enters only the
// result of memory_check_list on the owner's own full-prompt DM turn (never a
// nudge, a note or the log: memory/close.ts), and it is dropped after
// the ledger's retention (tests/memory-ledger-privacy.test.ts).
import type { TomoDb } from "../db/index.js";
import { MEMORY_LEDGER_TEXT_DAYS } from "./ledger.js";
import { OUTSIDE_ORIGIN } from "./origin.js";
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

/**
 * What a finding is about: `change`, recorded changes (its write ids);
 * `recheck`, a file's existing content, from the rotating re-check
 * (memory/recheck.ts: no write ids).
 */
export type MemoryCheckKind = "change" | "recheck";

/** One finding as the check run records it. */
export interface MemoryCheckFinding {
  /** Default `change`. */
  kind?: MemoryCheckKind;
  writeIds: number[];
  /** When the oldest of those writes was made (a re-check: when the file was read): the finding's text is kept as long as that write's. */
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
  kind: MemoryCheckKind;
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
  /** The local day (YYYY-MM-DD) memory_check_list last showed it. */
  lastListedDay?: string;
  /** Its text (lines, reason, evidence) was dropped by retention (pruneMemoryCheckText), as opposed to never recorded. */
  textPruned: boolean;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Append findings (inside the caller's transaction, if any). Returns their ids, in order. */
export function insertMemoryChecks(db: TomoDb, runId: number | null, at: number, findings: readonly MemoryCheckFinding[]): number[] {
  const ids: number[] = [];
  for (const f of findings) {
    db.run(
      `INSERT INTO memory_checks (created_at, run_id, kind, write_ids, first_write_at, path, lines, lens, verdict, reason, evidence, status, times_listed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 0)`,
      at, runId, f.kind ?? "change", JSON.stringify(f.writeIds), f.firstWriteAt, f.path, f.lines ?? null, f.lens, f.verdict, f.reason, f.evidence ?? null,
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
    // Before migration 8 every finding was on changes.
    kind: r.kind === "recheck" ? "recheck" : "change",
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
    ...(r.last_listed_day !== null && r.last_listed_day !== undefined ? { lastListedDay: String(r.last_listed_day) } : {}),
    // The check always records a reason; only retention drops it.
    textPruned: r.reason === null,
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
 * The findings memory_check_list may show: up to `limit` open ones, placement
 * fails first, then oldest first, and how many are open in all (after
 * parking). Counts nothing: what was actually shown is counted afterwards
 * (countMemoryCheckShowings). Throws on a database error.
 */
export function listableMemoryChecks(db: TomoDb, today: string, limit: number): { rows: MemoryCheckRow[]; open: number } {
  return db.transaction(() => {
    parkStaleMemoryChecks(db, today);
    const rows = db.all<Record<string, unknown>>(
      `SELECT * FROM memory_checks WHERE status = 'open'
       ORDER BY CASE WHEN lens = 'placement' AND verdict = 'fail' THEN 0 ELSE 1 END, created_at, id LIMIT ?`,
      limit,
    ).map(rowOf);
    const open = Number(db.get<{ n: number }>("SELECT count(*) AS n FROM memory_checks WHERE status = 'open'")?.n ?? 0);
    return { rows, open };
  });
}

/** Would showing this finding today count as a new day? Only a day LATER than the last one counts (a clock or time-zone step back never does). */
export function showingCounts(row: Pick<MemoryCheckRow, "lastListedDay">, today: string): boolean {
  return row.lastListedDay === undefined || row.lastListedDay < today;
}

/**
 * These findings were shown today (memory_check_list rendered them): each
 * one's `times_listed` goes up when `today` is later than the day it was last
 * shown, so it counts once per day and a time-zone step back cannot count a
 * day twice. One write transaction. Throws on a database error.
 */
export function countMemoryCheckShowings(db: TomoDb, ids: readonly number[], today: string): void {
  db.transaction(() => {
    for (const id of ids) {
      db.run(
        "UPDATE memory_checks SET times_listed = times_listed + 1, last_listed_day = ? WHERE id = ? AND (last_listed_day IS NULL OR last_listed_day < ?)",
        today, id, today,
      );
    }
  });
}

/** Open urgent findings (isUrgentMemoryCheck) no note has been queued for yet. */
export function unnotifiedUrgentMemoryChecks(db: TomoDb): number[] {
  return db.all<{ id: number }>(
    "SELECT id FROM memory_checks WHERE status = 'open' AND lens = 'placement' AND verdict = 'fail' AND notified_at IS NULL ORDER BY id",
  ).map((r) => Number(r.id));
}

/**
 * A note covers the open urgent findings no note covered yet: mark them.
 * Inside the caller's transaction (the note's own write: both commit or
 * neither). Returns how many it marked.
 */
export function markUrgentMemoryChecksNotified(db: TomoDb, now: number): number {
  return db.run("UPDATE memory_checks SET notified_at = ? WHERE status = 'open' AND lens = 'placement' AND verdict = 'fail' AND notified_at IS NULL", now);
}

/**
 * The urgent note covering the open urgent findings was dropped (the loop
 * stopped acting while it waited): none of them is covered any more, so the
 * next tick with the loop on queues a new one. Inside the caller's
 * transaction (the note's removal). Returns how many it cleared.
 */
export function clearUrgentMemoryChecksNotified(db: TomoDb): number {
  return db.run("UPDATE memory_checks SET notified_at = NULL WHERE status = 'open' AND lens = 'placement' AND verdict = 'fail' AND notified_at IS NOT NULL");
}

/** Findings by status (every status present, zero when none). */
export function memoryCheckStatusCounts(db: TomoDb): Record<MemoryCheckStatus, number> {
  const out: Record<MemoryCheckStatus, number> = { open: 0, parked: 0, "waiting-owner": 0, fixed: 0, dismissed: 0 };
  for (const r of db.all<{ status: string; n: number }>("SELECT status, count(*) AS n FROM memory_checks GROUP BY status")) {
    if (r.status in out) out[r.status as MemoryCheckStatus] = Number(r.n);
  }
  return out;
}

/** Shorter lines than this (normalized) never count as overlap: a short line is in too many others. */
export const OVERLAP_MIN_CHARS = 12;

/**
 * The meaningful lines of a quote or a diff, for overlap: whitespace
 * collapsed, a leading list marker dropped; frontmatter (its `---` fences and
 * `key: value` lines) and headings left out, and lines shorter than
 * OVERLAP_MIN_CHARS.
 */
export function meaningfulLines(text: string): string[] {
  return text.split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter((l) => l !== "---" && !/^#{1,6}( |$)/.test(l) && !/^[A-Za-z_][\w-]*:( |$)/.test(l))
    .map((l) => l.replace(/^[-*+] /, ""))
    .filter((l) => l.length >= OVERLAP_MIN_CHARS);
}

/**
 * Did a write remove anything a correction could be about: a non-blank line
 * outside a frontmatter block? Only a block the removed text itself shows as
 * frontmatter (it opens with a `---` line and closes with another) is left
 * out; a `key: value` line on its own ("City: Boston") counts, since the
 * removed lines alone cannot tell it from frontmatter. Short lines count
 * ("- Mar 4"): unlike matching, flagging needs no length.
 */
export function removedSomething(removed: string | null | undefined): boolean {
  const lines = (removed ?? "").split("\n").map((l) => l.trim());
  let start = lines.findIndex((l) => l !== "");
  if (start !== -1 && lines[start] === "---") {
    const close = lines.findIndex((l, k) => k > start && l === "---");
    if (close !== -1) start = close + 1;
  }
  return start !== -1 && lines.slice(start).some((l) => l !== "");
}

/** Does a meaningful line of `quoted` contain, or lie inside, a meaningful line of `diff`? */
export function linesOverlap(quoted: string, diff: string): boolean {
  const left = meaningfulLines(quoted);
  const right = meaningfulLines(diff);
  return left.some((x) => right.some((y) => x.includes(y) || y.includes(x)));
}

/** Why `fixed` was not accepted, or undefined when it was. */
export type FixMissing = "pruned" | "no-change";

/**
 * Was the finding addressed? Only writes made after it, to its file, by the
 * owner's own conversation (turn, the daily pass, the weekly upkeep: never a
 * group, a task or an unknown origin) count, and by its lens:
 * - evidence, temporal, placement: the write REMOVED lines that overlap the
 *   quoted ones (a rewrite shows the old line as removed);
 * - preservation: the write ADDED lines that overlap the quoted (lost) ones;
 * - placement and preservation: a move or a delete of the file also counts.
 * Quoted lines dropped by retention: never (it cannot be checked). No
 * meaningful quoted lines ever recorded: any such write counts. What `fixed`
 * is checked against: the model's word is not enough, nor touching the file.
 * A re-check finding (kind `recheck`, lens temporal) is held to the same
 * rule: the quoted lines of the file removed or rewritten after it. An edit
 * outside the memory tools (origin `outside`) never counts: it has no text.
 */
export function fixMissing(db: TomoDb, row: Pick<MemoryCheckRow, "path" | "createdAt" | "lines" | "lens" | "textPruned">): FixMissing | undefined {
  if (row.textPruned) return "pruned";
  const writes = db.all<{ origin: string; tool: string; removed: string | null; added: string | null }>(
    "SELECT origin, tool, removed, added FROM memory_writes WHERE at > ? AND path = ? ORDER BY id", row.createdAt, row.path,
  ).filter((w) => isOwnerConversationOrigin(w.origin));
  const quoted = meaningfulLines(row.lines ?? "").length > 0 ? row.lines! : undefined;
  const moveOrDelete = row.lens === "placement" || row.lens === "preservation";
  const ok = writes.some((w) => {
    if (w.tool === "move" || w.tool === "delete") return moveOrDelete;
    if (quoted === undefined) return true;
    return row.lens === "preservation" ? linesOverlap(quoted, w.added ?? "") : linesOverlap(quoted, w.removed ?? "");
  });
  return ok ? undefined : "no-change";
}

/** What a `fixed` needs, by lens: the refusal's words. */
function fixNeeds(lens: MemoryCheckLens): string {
  switch (lens) {
    case "preservation": return "no change you made to the file since the check added the lost lines back, moved the file or deleted it";
    case "placement": return "no change you made to the file since the check removed or rewrote the quoted lines, moved the file or deleted it";
    default: return "no change you made to the file since the check removed or rewrote the quoted lines";
  }
}

/** What memory_check_resolve answers. */
export interface MemoryCheckResolution { ok: boolean; text: string }

const RESOLUTION_MAX = 1000;

/**
 * Close (or hand to the owner) one finding, for memory_check_resolve. In one
 * write transaction: `fixed` only when the ledger shows it addressed
 * (fixMissing, by lens); `dismissed` only with a note; `ask_owner` makes it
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
    const missing = outcome === "fixed" ? fixMissing(db, row) : undefined;
    if (missing === "pruned") {
      return { ok: false, text: `Finding #${id} was not closed as fixed: its quoted lines are no longer kept (older than the record's 30 days), so a fix cannot be checked. Close it as dismissed with a note saying what you did.` };
    }
    if (missing === "no-change") {
      const what = meaningfulLines(row.lines ?? "").length > 0 ? fixNeeds(row.lens) : "no change you made to the file since the check";
      return { ok: false, text: `Finding #${id} was not closed as fixed: the record of memory changes shows ${what} (only your own changes count, not a group's or a task's). Make that change with the memory tools, then call this again. If the fix took another shape (the content went to another file, or it needed no change), close it as dismissed with a note saying what you did instead.` };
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
 *
 * The text predicate is written exactly as the WHERE of the partial index
 * memory_checks_text (migration 9): SQLite uses a partial index only when
 * the query implies its WHERE, so a reworded predicate falls back to a full
 * scan (tests/memory-checks-sql.test.ts holds the plan).
 */
export function pruneMemoryCheckText(db: TomoDb, now: number, days = MEMORY_LEDGER_TEXT_DAYS): number {
  const cutoff = now - days * DAY_MS;
  return db.transaction(() => db.run(
    "UPDATE memory_checks SET lines = NULL, reason = NULL, evidence = NULL, resolution = NULL WHERE first_write_at < ? AND (lines IS NOT NULL OR reason IS NOT NULL OR evidence IS NOT NULL OR resolution IS NOT NULL)",
    cutoff,
  ));
}

/** A `key: value` line ("City: Boston"). */
const KEY_VALUE = /^[A-Za-z_][\w -]*:\s+\S/;

/**
 * The lines correction attribution matches by: like meaningfulLines (no
 * headings, whitespace collapsed, a list marker dropped, shorter than
 * OVERLAP_MIN_CHARS left out), except that a body `key: value` line is kept
 * whatever its length, and only a block the text itself shows as frontmatter
 * (opening and closing `---`) is dropped. Not what `fixed` is checked by.
 */
export function correctionLines(text: string): string[] {
  let lines = text.split("\n").map((l) => l.replace(/\s+/g, " ").trim());
  const start = lines.findIndex((l) => l !== "");
  if (start !== -1 && lines[start] === "---") {
    const close = lines.findIndex((l, k) => k > start && l === "---");
    if (close !== -1) lines = [...lines.slice(0, start), ...lines.slice(close + 1)];
  }
  return lines
    .filter((l) => l !== "" && l !== "---" && !/^#{1,6}( |$)/.test(l))
    .map((l) => l.replace(/^[-*+] /, ""))
    .filter((l) => l.length >= OVERLAP_MIN_CHARS || KEY_VALUE.test(l));
}

/**
 * Does a correction line of `a` contain, or lie inside, one of `b`? A short
 * line (a short `key: value`) must be equal: "Age: 4" is not inside "Age: 42".
 */
function correctionOverlap(a: string, b: string): boolean {
  const left = correctionLines(a);
  const right = correctionLines(b);
  const short = (l: string) => l.length < OVERLAP_MIN_CHARS;
  return left.some((x) => right.some((y) => (short(x) || short(y) ? x === y : x.includes(y) || y.includes(x))));
}

/**
 * The check passed write `id` (evidence) and saw it as the owner correcting
 * a value memory held: mark it, and find the write that added the corrected
 * lines: the latest earlier write by the memory tools to that file (followed
 * back through moves) whose added lines overlap the lines this one removed.
 * Inside the caller's transaction. Returns that write's id, or undefined
 * when none is in the ledger (older than it, or its text no longer kept).
 */
export function attributeCorrection(db: TomoDb, id: number): number | undefined {
  const c = db.get<{ path: string; to_path: string | null; removed: string | null }>("SELECT path, to_path, removed FROM memory_writes WHERE id = ?", id);
  if (!c) return undefined;
  const source = c.removed && correctionLines(String(c.removed)).length > 0
    ? correctedSource(db, id, String(c.to_path ?? c.path), String(c.removed))
    : undefined;
  db.run("UPDATE memory_writes SET correction = 1, corrects_write = ? WHERE id = ?", source ?? null, id);
  return source;
}

/** How many candidate rows one {@link correctedSource} query reads at a time. */
const ATTRIBUTION_PAGE = 50;

/**
 * The latest write before `before` to `path` (followed back through moves)
 * whose added lines overlap `removed`. Newest first, a page at a time, and
 * only the rows that can matter: a move into a path being followed (it adds
 * the move's source from there back), or a tools write to one of them that
 * still has its text. Stops at the first overlap. Indexed by
 * memory_writes_path and memory_writes_to_path (migration 9), so the cost
 * is the followed files' history, not the ledger's.
 */
function correctedSource(db: TomoDb, before: number, path: string, removed: string): number | undefined {
  const paths = [path];
  let upper = before;
  for (;;) {
    const marks = paths.map(() => "?").join(", ");
    const page = db.all<{ id: number; origin: string; tool: string; path: string; to_path: string | null; added: string | null }>(
      `SELECT id, origin, tool, path, to_path, added FROM memory_writes
       WHERE id < ? AND ((tool = 'move' AND to_path IN (${marks})) OR (tool != 'move' AND path IN (${marks}) AND added IS NOT NULL AND origin != ?))
       ORDER BY id DESC LIMIT ${ATTRIBUTION_PAGE}`,
      upper, ...paths, ...paths, OUTSIDE_ORIGIN,
    );
    let grew = false;
    for (const w of page) {
      upper = Number(w.id);
      if (w.tool === "move") {
        // The file was moved here from w.path: from this point back, follow
        // that path too (the rest of this page was read without it).
        if (!paths.includes(String(w.path))) {
          paths.push(String(w.path));
          grew = true;
          break;
        }
        continue;
      }
      if (correctionOverlap(removed, String(w.added))) return Number(w.id);
    }
    if (!grew && page.length < ATTRIBUTION_PAGE) return undefined;
  }
}

/** The owner's corrections since a time, by what the nightly check had made of the lines they corrected. */
export interface CorrectionSummary {
  total: number;
  /** The write that added the corrected lines was checked and passed (no finding on it). */
  passed: number;
  /** It had a finding (any lens), or a re-check finding quoted the corrected lines first. */
  flagged: number;
  /** The check never saw it: not checked (yet, or given up on), or no such write in the ledger. */
  neverSeen: number;
  /** Who wrote the corrected lines, by origin kind (`turn`, `pass`, …; `unknown`: not in the ledger). */
  byOrigin: Record<string, number>;
}

/**
 * Corrections the check recognised (memory_writes.correction) since `since`,
 * attributed. Reads only; throws on a database error.
 */
export function correctionSummary(db: TomoDb, since: number): CorrectionSummary {
  const out: CorrectionSummary = { total: 0, passed: 0, flagged: 0, neverSeen: 0, byOrigin: {} };
  const rows = db.all<{ id: number; at: number; path: string; to_path: string | null; removed: string | null; corrects_write: number | null }>(
    "SELECT id, at, path, to_path, removed, corrects_write FROM memory_writes WHERE correction = 1 AND at >= ? ORDER BY id", since,
  );
  if (rows.length === 0) return out;
  const sources = new Map<number, { id: number; origin: string; verified: string }>();
  for (const c of rows) {
    if (c.corrects_write === null || sources.has(Number(c.corrects_write))) continue;
    const s = db.get<{ id: number; origin: string; verified: string }>("SELECT id, origin, verified FROM memory_writes WHERE id = ?", Number(c.corrects_write));
    if (s) sources.set(Number(c.corrects_write), s);
  }
  // Which sources have a finding: one pass over the findings' write ids for
  // all of them, not one per correction.
  const withFinding = new Set(sources.size === 0 ? [] : db.all<{ id: number }>(
    "SELECT DISTINCT w.value AS id FROM memory_checks, json_each(memory_checks.write_ids) AS w WHERE w.value IN (SELECT value FROM json_each(?))",
    JSON.stringify([...sources.keys()]),
  ).map((r) => Number(r.id)));
  for (const c of rows) {
    out.total++;
    const s = c.corrects_write === null ? undefined : sources.get(Number(c.corrects_write));
    const kind = s ? String(s.origin).split(":")[0] : "unknown";
    out.byOrigin[kind] = (out.byOrigin[kind] ?? 0) + 1;
    const onSource = s !== undefined && withFinding.has(Number(s.id));
    // Indexed by memory_checks_recheck (migration 9).
    const rechecked = c.removed !== null && db.all<{ lines: string | null }>(
      "SELECT lines FROM memory_checks WHERE kind = 'recheck' AND path = ? AND created_at < ? AND lines IS NOT NULL", String(c.to_path ?? c.path), Number(c.at),
    ).some((f) => correctionOverlap(String(f.lines), String(c.removed)));
    if (onSource || rechecked) out.flagged++;
    else if (s?.verified === "verified") out.passed++;
    else out.neverSeen++;
  }
  return out;
}
