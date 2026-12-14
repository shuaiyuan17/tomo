// The nightly memory check's input (§4.1 of the memory-loop design),
// assembled by the harness from the write ledger: the unverified rows, oldest
// first, up to a night's budget of delta text, grouped per file and cut into
// chunks that each go to their own session. The rest stays unverified for the
// next night (status shows it as the backlog); a row left unverified past
// VERIFY_MAX_AGE_DAYS is given up on (`not-checked`) and counted.
//
// PRIVATE: the rows carry the ledger's text. Read from tomo.db, handed only to
// the check session (memory/verify.ts), never logged.
import type { TomoDb } from "../db/index.js";
import type { MemoryCheckLens } from "./checks.js";
import { initialVerified, type MemoryWriteTool } from "./ledger.js";
import { TURN_ORIGIN } from "./origin.js";

/** About this much delta text (removed + added, UTF-8) is checked in one night. */
export const VERIFY_NIGHT_MAX_BYTES = 150 * 1024;
/** One check session gets at most about this much. */
export const VERIFY_CHUNK_MAX_BYTES = 50 * 1024;
/** A row still unverified this many days after it was written is no longer checked. */
export const VERIFY_MAX_AGE_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
/** What one row costs besides its text (its header and notes in the prompt). */
const ROW_OVERHEAD_BYTES = 200;

/** One ledger row as the check sees it. */
export interface VerifyRow {
  id: number;
  at: number;
  origin: string;
  tool: MemoryWriteTool;
  path: string;
  toPath: string | null;
  /** null: the text is no longer kept. */
  removed: string | null;
  added: string | null;
  truncated: boolean;
  /** A write or append that made the file (it had no earlier version). */
  created: boolean;
}

export interface VerifyChunk {
  rows: VerifyRow[];
  bytes: number;
}

/** The owner's own conversation: their turn, the daily pass, the weekly upkeep. */
export function isOwnerConversationOrigin(origin: string): boolean {
  return origin === TURN_ORIGIN || origin.startsWith("pass:") || origin.startsWith("upkeep:");
}

/**
 * The lenses a row is judged by: all four for a write from the owner's own
 * conversation; `preservation` and `placement` only for a group's or a
 * task's (the checker cannot see their conversation: evidence and temporal
 * are reported as not checked).
 */
export function applicableLenses(origin: string): MemoryCheckLens[] {
  return isOwnerConversationOrigin(origin) ? ["evidence", "temporal", "preservation", "placement"] : ["preservation", "placement"];
}

/** A row's share of the night's budget. */
export function verifyRowBytes(row: Pick<VerifyRow, "removed" | "added">): number {
  return Buffer.byteLength(row.removed ?? "", "utf8") + Buffer.byteLength(row.added ?? "", "utf8") + ROW_OVERHEAD_BYTES;
}

/**
 * Rows unverified for more than `days` days become `not-checked`. Returns
 * how many. Run inside the caller's transaction or alone.
 */
export function ageOutUnverified(db: TomoDb, now: number, days = VERIFY_MAX_AGE_DAYS): number {
  return db.run("UPDATE memory_writes SET verified = 'not-checked' WHERE verified = 'unverified' AND at < ?", verifyAgeCutoff(now, days));
}

function rowOf(r: Record<string, unknown>): VerifyRow {
  return {
    id: Number(r.id),
    at: Number(r.at),
    origin: String(r.origin),
    tool: String(r.tool) as MemoryWriteTool,
    path: String(r.path),
    toPath: r.to_path === null ? null : String(r.to_path),
    removed: r.removed === null ? null : String(r.removed),
    added: r.added === null ? null : String(r.added),
    truncated: Number(r.truncated) === 1,
    created: (r.tool === "write" || r.tool === "append") && r.before_version === null,
  };
}

export interface VerifySelection {
  /** Tonight's rows, oldest first. */
  rows: VerifyRow[];
  bytes: number;
  /** Unverified rows left for a later night. */
  left: number;
  leftBytes: number;
}

/** The cutoff before which an unverified row is given up on. */
export function verifyAgeCutoff(now: number, days = VERIFY_MAX_AGE_DAYS): number {
  return now - days * DAY_MS;
}

/** Every unverified row, too old or not. */
export function countUnverified(db: TomoDb): number {
  return Number(db.get<{ n: number }>("SELECT count(*) AS n FROM memory_writes WHERE verified = 'unverified'")?.n ?? 0);
}

/** Unverified rows older than the cutoff: what {@link ageOutUnverified} would give up on now. */
export function countAgingOut(db: TomoDb, now: number, days = VERIFY_MAX_AGE_DAYS): number {
  return Number(db.get<{ n: number }>("SELECT count(*) AS n FROM memory_writes WHERE verified = 'unverified' AND at < ?", verifyAgeCutoff(now, days))?.n ?? 0);
}

/**
 * The unverified rows not yet too old, oldest first, up to `maxBytes`
 * (always at least one when there is any).
 */
export function selectVerifyRows(db: TomoDb, now: number, maxBytes = VERIFY_NIGHT_MAX_BYTES): VerifySelection {
  const all = db.all<Record<string, unknown>>(
    `SELECT id, at, origin, tool, path, to_path, before_version, removed, added, truncated FROM memory_writes
     WHERE verified = 'unverified' AND at >= ? ORDER BY at, id`,
    verifyAgeCutoff(now),
  ).map(rowOf);
  const rows: VerifyRow[] = [];
  let bytes = 0;
  let i = 0;
  for (; i < all.length; i++) {
    const size = verifyRowBytes(all[i]);
    if (rows.length > 0 && bytes + size > maxBytes) break;
    rows.push(all[i]);
    bytes += size;
  }
  const rest = all.slice(i);
  return { rows, bytes, left: rest.length, leftBytes: rest.reduce((n, r) => n + verifyRowBytes(r), 0) };
}

/**
 * Rows grouped per file (in the order each file first changed; each file's
 * rows in time order) and packed into chunks of at most `maxBytes`. A file is
 * kept in one chunk when it fits; a larger one is split between rows.
 */
export function chunkVerifyRows(rows: readonly VerifyRow[], maxBytes = VERIFY_CHUNK_MAX_BYTES): VerifyChunk[] {
  const groups = new Map<string, VerifyRow[]>();
  for (const row of rows) {
    const group = groups.get(row.path);
    if (group) group.push(row);
    else groups.set(row.path, [row]);
  }
  const chunks: VerifyChunk[] = [];
  let current: VerifyChunk = { rows: [], bytes: 0 };
  const close = () => {
    if (current.rows.length > 0) chunks.push(current);
    current = { rows: [], bytes: 0 };
  };
  for (const group of groups.values()) {
    const size = group.reduce((n, r) => n + verifyRowBytes(r), 0);
    if (current.bytes + size > maxBytes) close();
    for (const row of group) {
      const rowSize = verifyRowBytes(row);
      if (current.rows.length > 0 && current.bytes + rowSize > maxBytes) close();
      current.rows.push(row);
      current.bytes += rowSize;
    }
  }
  close();
  return chunks;
}

/** Ledger counts for the CLI's dry run and the log: no text. */
export function verifyRowCounts(rows: readonly VerifyRow[]): { rows: number; files: number; ownerRows: number; otherRows: number; truncated: number; moves: number } {
  return {
    rows: rows.length,
    files: new Set(rows.map((r) => r.path)).size,
    ownerRows: rows.filter((r) => isOwnerConversationOrigin(r.origin)).length,
    otherRows: rows.filter((r) => !isOwnerConversationOrigin(r.origin)).length,
    truncated: rows.filter((r) => r.truncated).length,
    moves: rows.filter((r) => r.tool === "move").length,
  };
}

/** Was this row given up on by age (not a journal row, which is never checked)? */
export function agedOut(row: { path: string; to_path: string | null; verified: string }): boolean {
  return row.verified === "not-checked" && initialVerified(row.path, row.to_path ?? undefined) === "unverified";
}
