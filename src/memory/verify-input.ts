// The nightly check's input: unverified ledger rows, oldest first, up to a
// night's budget, grouped per file and chunked one session each. A row left
// past VERIFY_MAX_AGE_DAYS or VERIFY_MAX_ATTEMPTS offers is given up on.
//
// Private: the rows carry the ledger's text, handed only to the check
// session, never logged.
import type { TomoDb } from "../db/index.js";
import type { MemoryCheckLens } from "./checks.js";
import { initialVerified, type MemoryWriteTool } from "./ledger.js";
import { OUTSIDE_ORIGIN, TURN_ORIGIN, UNSENT_ORIGIN } from "./origin.js";

/** About this much delta text (removed + added, UTF-8) is checked in one night. */
export const VERIFY_NIGHT_MAX_BYTES = 150 * 1024;
/** One check session gets at most about this much. */
export const VERIFY_CHUNK_MAX_BYTES = 50 * 1024;
/** So a session's tool calls fit VERIFY_SESSION_MAX_TURNS. */
export const VERIFY_CHUNK_MAX_ROWS = 30;
/** Still without every verdict after this many sessions: `not-checked`. */
export const VERIFY_MAX_ATTEMPTS = 2;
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

/** A move's destination, else its path: one key for chunks, headings, report_checks and findings. */
export function verifyRowFile(row: Pick<VerifyRow, "path" | "toPath">): string {
  return row.toPath ?? row.path;
}

/** The owner's own conversation: a message's turn, a scheduled one, the daily pass, the weekly upkeep (a name ending in `:` is a prefix). */
const OWNER_CONVERSATION_ORIGINS = [TURN_ORIGIN, UNSENT_ORIGIN, "pass:", "upkeep:"] as const;

export function isOwnerConversationOrigin(origin: string): boolean {
  return OWNER_CONVERSATION_ORIGINS.some((o) => o.endsWith(":") ? origin.startsWith(o) : origin === o);
}

/** Those origins as the check's prompt and its report tool name them: "a, b, c or d". */
export function ownerConversationOriginsText(wrap: (origin: string) => string = (o) => o): string {
  const names = OWNER_CONVERSATION_ORIGINS.map(wrap);
  return `${names.slice(0, -1).join(", ")} or ${names.at(-1)}`;
}

/** All four for the owner's conversation; a group's or task's cannot be checked against their conversation. */
export function applicableLenses(origin: string): MemoryCheckLens[] {
  return isOwnerConversationOrigin(origin) ? ["evidence", "temporal", "preservation", "placement"] : ["preservation", "placement"];
}

/** A row's share of the night's budget. */
export function verifyRowBytes(row: Pick<VerifyRow, "removed" | "added">): number {
  return Buffer.byteLength(row.removed ?? "", "utf8") + Buffer.byteLength(row.added ?? "", "utf8") + ROW_OVERHEAD_BYTES;
}

/** Returns how many. */
export function ageOutUnverified(db: TomoDb, now: number, days = VERIFY_MAX_AGE_DAYS): number {
  return db.run("UPDATE memory_writes SET verified = 'not-checked' WHERE verified = 'unverified' AND at < ? AND verify_attempts < ?", verifyAgeCutoff(now, days), VERIFY_MAX_ATTEMPTS);
}

/** Counted apart from the aged-out ones. Returns how many. */
export function giveUpUnverified(db: TomoDb): number {
  return db.run("UPDATE memory_writes SET verified = 'not-checked' WHERE verified = 'unverified' AND verify_attempts >= ?", VERIFY_MAX_ATTEMPTS);
}

/** Count one more offer of these rows to a check session (before the session starts, so a crash counts too). */
export function countVerifyAttempt(db: TomoDb, ids: readonly number[]): void {
  for (const id of ids) db.run("UPDATE memory_writes SET verify_attempts = verify_attempts + 1 WHERE id = ?", id);
}

/** Take back an offer that never got a fair run (Claude unavailable, the run stopped). */
export function refundVerifyAttempt(db: TomoDb, ids: readonly number[]): void {
  for (const id of ids) db.run("UPDATE memory_writes SET verify_attempts = verify_attempts - 1 WHERE id = ? AND verify_attempts > 0 AND verified = 'unverified'", id);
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
function verifyAgeCutoff(now: number, days = VERIFY_MAX_AGE_DAYS): number {
  return now - days * DAY_MS;
}

/** Migration 6; a read-only opener on an older database says so instead of throwing. */
export function hasVerifySchema(db: TomoDb): boolean {
  const n = (sql: string) => Number(db.get<{ n: number }>(sql)?.n ?? 0);
  return n("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'memory_checks'") === 1
    && n("SELECT count(*) AS n FROM pragma_table_info('memory_writes') WHERE name = 'verify_attempts'") === 1
    && n("SELECT count(*) AS n FROM pragma_table_info('memory_runs') WHERE name = 'heartbeat_at'") === 1;
}

/** Every unverified row, too old or not. */
export function countUnverified(db: TomoDb): number {
  return Number(db.get<{ n: number }>("SELECT count(*) AS n FROM memory_writes WHERE verified = 'unverified'")?.n ?? 0);
}

/** Unverified rows older than the cutoff: what {@link ageOutUnverified} would give up on now. */
export function countAgingOut(db: TomoDb, now: number, days = VERIFY_MAX_AGE_DAYS): number {
  return Number(db.get<{ n: number }>("SELECT count(*) AS n FROM memory_writes WHERE verified = 'unverified' AND at < ? AND verify_attempts < ?", verifyAgeCutoff(now, days), VERIFY_MAX_ATTEMPTS)?.n ?? 0);
}

/** One predicate for both, so the claim's "anything to check?" cannot drift from the selection. */
const ELIGIBLE_VERIFY_ROWS = "verified = 'unverified' AND at >= ? AND verify_attempts < ?";
function eligibleVerifyParams(now: number): [number, number] {
  return [verifyAgeCutoff(now), VERIFY_MAX_ATTEMPTS];
}

/** Reads no text (asked under the write lock). */
export function hasVerifyRows(db: TomoDb, now: number): boolean {
  return db.get(`SELECT 1 AS one FROM memory_writes WHERE ${ELIGIBLE_VERIFY_ROWS} LIMIT 1`, ...eligibleVerifyParams(now)) !== undefined;
}

/** Oldest first up to `maxBytes`, at least one. */
export function selectVerifyRows(db: TomoDb, now: number, maxBytes = VERIFY_NIGHT_MAX_BYTES): VerifySelection {
  const all = db.all<Record<string, unknown>>(
    `SELECT id, at, origin, tool, path, to_path, before_version, removed, added, truncated FROM memory_writes
     WHERE ${ELIGIBLE_VERIFY_ROWS} ORDER BY at, id`,
    ...eligibleVerifyParams(now),
  ).map(rowOf);
  const rows: VerifyRow[] = [];
  let bytes = 0;
  for (const row of all) {
    const size = verifyRowBytes(row);
    if (rows.length > 0 && bytes + size > maxBytes) break;
    rows.push(row);
    bytes += size;
  }
  const rest = all.slice(rows.length);
  return { rows, bytes, left: rest.length, leftBytes: rest.reduce((n, r) => n + verifyRowBytes(r), 0) };
}

/** A file stays in one chunk when it fits; a larger one is split between rows. */
export function chunkVerifyRows(rows: readonly VerifyRow[], maxBytes = VERIFY_CHUNK_MAX_BYTES, maxRows = VERIFY_CHUNK_MAX_ROWS): VerifyChunk[] {
  const groups = new Map<string, VerifyRow[]>();
  for (const row of rows) {
    const group = groups.get(verifyRowFile(row));
    if (group) group.push(row);
    else groups.set(verifyRowFile(row), [row]);
  }
  const chunks: VerifyChunk[] = [];
  let current: VerifyChunk = { rows: [], bytes: 0 };
  const close = () => {
    if (current.rows.length > 0) chunks.push(current);
    current = { rows: [], bytes: 0 };
  };
  for (const group of groups.values()) {
    const size = group.reduce((n, r) => n + verifyRowBytes(r), 0);
    if (current.bytes + size > maxBytes || current.rows.length + group.length > maxRows) close();
    for (const row of group) {
      const rowSize = verifyRowBytes(row);
      if (current.rows.length > 0 && (current.bytes + rowSize > maxBytes || current.rows.length >= maxRows)) close();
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
    files: new Set(rows.map(verifyRowFile)).size,
    ownerRows: rows.filter((r) => isOwnerConversationOrigin(r.origin)).length,
    otherRows: rows.filter((r) => !isOwnerConversationOrigin(r.origin)).length,
    truncated: rows.filter((r) => r.truncated).length,
    moves: rows.filter((r) => r.tool === "move").length,
  };
}

/** Was this row given up on after VERIFY_MAX_ATTEMPTS sessions without every verdict? */
export function gaveUp(row: { verified: string; verify_attempts: number }): boolean {
  return row.verified === "not-checked" && row.verify_attempts >= VERIFY_MAX_ATTEMPTS;
}

/** Not a journal row, a row given up after attempts, or an outside edit. */
export function agedOut(row: { origin: string; path: string; to_path: string | null; verified: string; verify_attempts: number }): boolean {
  return row.verified === "not-checked" && row.origin !== OUTSIDE_ORIGIN && !gaveUp(row) && initialVerified(row.path, row.to_path ?? undefined) === "unverified";
}
