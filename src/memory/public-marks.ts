// The memory loop as the web's Memory page may see it: recent changes'
// lines and origin kind, findings on public files, counts. The only way
// src/web reaches memory_writes, memory_checks and memory_runs
// (tests/memory-ledger-privacy.test.ts).
//
// Never leaves this module: any text the tables hold, the group or task an
// origin names, anything about a path under private/ (followed through later
// moves). Text is read only to find line numbers in content the web already
// returns (a line found exactly once). Read-only, bounded reads.
import { existsSync } from "node:fs";
import { openTomoDb, type TomoDb } from "../db/index.js";
import { foldPath } from "../agent/permission-paths.js";
import { isCoreMemoryPath, isPrivateMemoryPath } from "../workspace/memory-index.js";
import { isPrivateIndexLine } from "../workspace/private-memory.js";

/** A change shows on a file this long. */
const PUBLIC_MARKS_CHANGED_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
/** At most this many findings are listed. */
const CHECK_LIST_MAX = 500;
/** A move chain is followed this far; a longer one is treated as gone (never shown). */
const MOVE_HOPS = 64;
/** At most this many recent writes and unresolved findings are read per request (newest first). */
const ROWS_MAX = 20_000;
/** A finding's quoted lines are read up to this many characters (to number them); a longer one gets no number (on the core, the finding is left out). */
const QUOTE_MAX = 8192;
/** At most this many of the newest moves are read; rows from the oldest of them back are then left out. */
const MOVES_MAX = 50_000;
/** A web request never waits long on a lock the daemon holds. */
const BUSY_MS = 200;

/** What kind of turn wrote: never which group or task. */
export type PublicWriteOrigin = "turn" | "auto" | "pass" | "upkeep" | "group" | "task" | "outside" | "other";
/** Findings still to be handled. */
const PUBLIC_CHECK_STATUSES = ["open", "parked", "waiting-owner"] as const;
type PublicCheckStatus = (typeof PUBLIC_CHECK_STATUSES)[number];
const LENSES = new Set(["evidence", "temporal", "preservation", "placement"]);

interface PublicChange { from: number; to: number; at: number; origin: PublicWriteOrigin }
interface PublicCheck { id: number; lens: string; verdict: "fail" | "hold"; status: PublicCheckStatus; createdAt: number; from?: number; to?: number }
export interface PublicFileMarks { changed: PublicChange[]; checks: PublicCheck[] }
export interface PublicPathMarks { changedAt?: number; openChecks: number }
export interface PublicCheckListItem { id: number; path: string; lens: string; verdict: "fail" | "hold"; status: PublicCheckStatus; createdAt: number }
export interface PublicLoopSummary {
  /** When the nightly check last finished a run. */
  lastRunAt?: number;
  /** Changes to public files in the last 7 days the check has judged, and those still waiting for it. */
  checked: number; waiting: number;
  /** Findings on public files by status. */
  open: number; parked: number; waitingOwner: number;
  /** Public files changed since local midnight, and public files changed outside the memory tools in the last 7 days. */
  changedToday: number; outside: number;
}
/** Itself, or the one spelling a case-ignoring disk has; undefined when gone. Absent: paths taken as they are. */
export type OnDisk = (path: string) => string | undefined;

export function originKind(origin: string): PublicWriteOrigin {
  if (origin === "turn" || origin === "auto" || origin === "outside") return origin;
  const kind = /^(pass|upkeep|group|task):/.exec(origin)?.[1];
  return (kind as PublicWriteOrigin | undefined) ?? "other";
}

const lineKey = (line: string) => line.replace(/\s+$/, "");
const statusOf = (status: string): PublicCheckStatus | undefined => (PUBLIC_CHECK_STATUSES as readonly string[]).includes(status) ? status as PublicCheckStatus : undefined;
const verdictOf = (verdict: string): "fail" | "hold" => verdict === "fail" ? "fail" : "hold";
const lensOf = (lens: string): string => LENSES.has(lens) ? lens : "other";

/** Line numbers (1-based) of the lines that occur exactly once in `content`. */
function uniqueLines(content: string): Map<string, number> {
  const seen = new Map<string, number>();
  content.split("\n").forEach((line, i) => {
    const key = lineKey(line);
    if (!key.trim()) return;
    seen.set(key, seen.has(key) ? -1 : i + 1);
  });
  return seen;
}

/** Where `quoted` (lines in order) sits in `content`: its first and last line, when every non-blank line of it is found once, in order. */
function spanOf(quoted: string, lines: Map<string, number>): { from: number; to: number } | undefined {
  const at = quoted.split("\n").map(lineKey).filter((l) => l.trim()).map((l) => lines.get(l) ?? -1);
  // Line numbers start at 1, so a line not found once (-1) fails the first comparison.
  let last = 0;
  for (const n of at) {
    if (n <= last) return undefined;
    last = n;
  }
  const [first] = at;
  return first === undefined ? undefined : { from: first, to: last };
}

interface Write { id: number; at: number; origin: string; path: string; verified: string; move: boolean }
interface Check { id: number; createdAt: number; path: string; lines: string | null; lens: string; verdict: string; status: PublicCheckStatus }
/** What one read of the tables holds: paths already followed through their moves and mapped to disk, private ones and the core's withheld findings dropped. */
interface Snapshot { writes: Write[]; checks: Check[]; lastRunAt?: number }

export class PublicMemoryMarks {
  constructor(private readonly dbPath: string, private readonly now: () => Date = () => new Date()) {}

  private read<T>(fn: (db: TomoDb, tables: Set<string>) => T): T | undefined {
    if (!existsSync(this.dbPath)) return undefined;
    let db: TomoDb | undefined;
    try {
      db = openTomoDb(this.dbPath, { readOnly: true, allowNewerSchema: true, busyTimeoutMs: BUSY_MS });
      const tables = new Set(db.all<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('memory_writes', 'memory_checks', 'memory_runs')",
      ).map((r) => r.name));
      if (!tables.has("memory_writes")) return undefined;
      return fn(db, tables);
    } catch {
      return undefined;
    } finally {
      db?.close();
    }
  }

  /** The tables' metadata (no write's text; a finding's quote, bounded, kept in this module). */
  private snapshot(db: TomoDb, tables: Set<string>, onDisk?: OnDisk): Snapshot {
    const { moves, knownSince } = readMoves(db);
    const resolve = resolverThrough(moves, knownSince, onDisk);
    const writes = readWrites(db, this.now().getTime() - PUBLIC_MARKS_CHANGED_DAYS * DAY_MS, resolve);
    const checks = tables.has("memory_checks") ? readChecks(db, moves, resolve) : [];
    const lastRunAt = tables.has("memory_runs") ? lastVerifyRun(db) : undefined;
    // No "partial" flag from these limits: whether rows were left out depends on private rows too, which the page
    // must not learn about. The limits are far above a week's writes or the findings ever open at once.
    return { writes, checks, ...(lastRunAt !== undefined ? { lastRunAt } : {}) };
  }

  /** Each line takes the newest change that added it. Undefined: no loop data, or a private path. */
  file(path: string, content: string, onDisk?: OnDisk): PublicFileMarks | undefined {
    if (isPrivateMemoryPath(path)) return undefined;
    return this.read((db, tables) => {
      const data = this.snapshot(db, tables, onDisk);
      const lines = uniqueLines(content);
      const mine = data.writes.filter((w) => w.path === path && !w.move);
      // Only this file's writes' text, read by id, to number their lines.
      const added = new Map<number, string>();
      for (let i = 0; i < mine.length; i += 500) {
        const ids = mine.slice(i, i + 500).map((w) => w.id);
        for (const r of db.all<{ id: number; added: string | null }>(`SELECT id, added FROM memory_writes WHERE id IN (${ids.map(() => "?").join(", ")})`, ...ids)) {
          if (r.added !== null) added.set(Number(r.id), String(r.added));
        }
      }
      const marked = new Set<number>();
      const changed: PublicChange[] = [];
      for (const w of mine) {
        const numbers = (added.get(w.id) ?? "").split("\n").map((l) => lines.get(lineKey(l)) ?? -1).filter((n) => n > 0 && !marked.has(n)).sort((a, b) => a - b);
        const origin = originKind(w.origin);
        for (const n of numbers) {
          marked.add(n);
          // Adjacent lines of one write make one span.
          const last = changed.at(-1);
          if (last && last.at === w.at && last.to === n - 1 && last.origin === origin) last.to = n;
          else changed.push({ from: n, to: n, at: w.at, origin });
        }
      }
      changed.sort((a, b) => a.from - b.from);
      const checks: PublicCheck[] = data.checks.filter((c) => c.path === path).reverse().map((c) => {
        const span = c.lines ? spanOf(c.lines, lines) : undefined;
        return { id: c.id, lens: lensOf(c.lens), verdict: verdictOf(c.verdict), status: c.status, createdAt: c.createdAt, ...(span ?? {}) };
      });
      return { changed, checks };
    });
  }

  /** Every public file with a change in the last 7 days or a finding to handle, by its path on disk, and the loop's numbers; one read. */
  overview(onDisk?: OnDisk): { paths: Map<string, PublicPathMarks>; loop: PublicLoopSummary } | undefined {
    return this.read((db, tables) => {
      const data = this.snapshot(db, tables, onDisk);
      return { paths: pathsOf(data), loop: loopOf(data, this.now()) };
    });
  }

  /** Just the marks by path (a folder's page). */
  paths(onDisk?: OnDisk): Map<string, PublicPathMarks> | undefined {
    return this.read((db, tables) => pathsOf(this.snapshot(db, tables, onDisk)));
  }

  /** The findings still to be handled on public files, newest first: what, never why. */
  checks(onDisk?: OnDisk): { checks: PublicCheckListItem[]; truncated: boolean } | undefined {
    return this.read((db, tables) => {
      const data = this.snapshot(db, tables, onDisk);
      const checks = data.checks.map((c) => ({ id: c.id, path: c.path, lens: lensOf(c.lens), verdict: verdictOf(c.verdict), status: c.status, createdAt: c.createdAt }));
      return { checks: checks.slice(0, CHECK_LIST_MAX), truncated: checks.length > CHECK_LIST_MAX };
    });
  }
}

interface Move { id: number; at: number; from: string; to: string }
/** Moves by their source, case-folded (a disk may ignore case), oldest first, each remembering its exact source. */
type Moves = Map<string, Move[]>;
/** Where a path written at (`at`, `id`) is now; undefined when that cannot be told. */
type Resolve = (path: string, at: number, id: number) => string | undefined;

interface MovesRead { moves: Moves; knownSince: number }

/**
 * The newest moves, in order: a path is where its file went after them. A row
 * older than the oldest move read might have moved since without our knowing:
 * when the history was cut, `knownSince` is the time at or before which such
 * rows are left out.
 */
function readMoves(db: TomoDb): MovesRead {
  const moveRows = db.all<{ id: number; at: number; path: string; to_path: string }>(
    "SELECT id, at, path, to_path FROM memory_writes WHERE to_path IS NOT NULL ORDER BY at DESC, id DESC LIMIT ?", MOVES_MAX + 1);
  const movesCut = moveRows.length > MOVES_MAX;
  const oldestKept = moveRows[MOVES_MAX - 1];
  const knownSince = movesCut && oldestKept ? Number(oldestKept.at) : -Infinity;
  const moves: Moves = new Map();
  for (const m of moveRows.slice(0, MOVES_MAX).reverse()) {
    const key = foldPath(String(m.path));
    const list = moves.get(key) ?? [];
    list.push({ id: Number(m.id), at: Number(m.at), from: String(m.path), to: String(m.to_path) });
    moves.set(key, list);
  }
  return { moves, knownSince };
}

/** Undefined (never shown) whenever it cannot be told: private, gone, too long a chain, older than the moves read, a case-only move. */
function resolverThrough(moves: Moves, knownSince: number, onDisk: OnDisk | undefined): Resolve {
  const after = (a: { at: number; id: number }, b: { at: number; id: number }) => a.at > b.at || (a.at === b.at && a.id > b.id);
  return (path, at, id) => {
    // At the oldest move read or before it, a move not read could apply (even one in that same millisecond).
    if (at <= knownSince) return undefined;
    let here = path; let from = { at, id };
    for (let hop = 0; hop <= MOVE_HOPS; hop++) {
      if (!here || isPrivateMemoryPath(here)) return undefined;
      const next = moves.get(foldPath(here))?.find((m) => after(m, from));
      if (!next) return onDisk ? onDisk(here) : here;
      if (next.from !== here) return undefined;
      here = next.to; from = next;
    }
    return undefined;
  };
}

/** The writes since `since`, newest first, at the path each file is at now. */
function readWrites(db: TomoDb, since: number, resolve: Resolve): Write[] {
  const writes: Write[] = [];
  const writeRows = db.all<{ id: number; at: number; origin: string; path: string; to_path: string | null; verified: string }>(
    "SELECT id, at, origin, path, to_path, verified FROM memory_writes WHERE at >= ? ORDER BY at DESC, id DESC LIMIT ?", since, ROWS_MAX,
  );
  for (const w of writeRows) {
    // A move out of private/ says nothing about its old place; on its new one it is a change, with no lines.
    if (isPrivateMemoryPath(String(w.path))) continue;
    const path = resolve(String(w.to_path ?? w.path), Number(w.at), Number(w.id));
    if (path) writes.push({ id: Number(w.id), at: Number(w.at), origin: String(w.origin), path, verified: String(w.verified), move: w.to_path !== null });
  }
  return writes;
}

/** The findings still to be handled, newest first, on the file each is on now; none on the core's withheld lines. */
function readChecks(db: TomoDb, moves: Moves, resolve: Resolve): Check[] {
  const checks: Check[] = [];
  const checkRows = db.all<{ id: number; created_at: number; path: string; quote: string | null; quote_length: number | null; lens: string; verdict: string; status: string }>(
    `SELECT id, created_at, path, substr(lines, 1, ?) AS quote, length(lines) AS quote_length, lens, verdict, status FROM memory_checks
     WHERE status IN ('open', 'parked', 'waiting-owner') ORDER BY created_at DESC, id DESC LIMIT ?`, QUOTE_MAX, ROWS_MAX,
  );
  for (const c of checkRows) {
    const status = statusOf(String(c.status));
    // A finding is on the file as it was when it was made: followed through the moves made since. A move of its
    // name in its very millisecond could be before or after it (the two tables' ids do not say): not shown.
    const sameMs = moves.get(foldPath(String(c.path)))?.some((m) => m.at === Number(c.created_at));
    const path = status && !sameMs ? resolve(String(c.path), Number(c.created_at), -1) : undefined;
    if (!status || !path) continue;
    const quote = c.quote === null ? null : String(c.quote);
    // The core withholds its lines into private/: a finding on one (or one that cannot be told) is not shown.
    if (isCoreMemoryPath(path) && (quote === null || Number(c.quote_length) > QUOTE_MAX || quote.split("\n").some(isPrivateIndexLine))) continue;
    checks.push({ id: Number(c.id), createdAt: Number(c.created_at), path, lines: Number(c.quote_length) > QUOTE_MAX ? null : quote, lens: String(c.lens), verdict: String(c.verdict), status });
  }
  return checks;
}

/** When the last verify run that finished ended. */
function lastVerifyRun(db: TomoDb): number | undefined {
  const run = db.get<{ ended_at: number | null }>("SELECT ended_at FROM memory_runs WHERE job = 'verify' AND outcome = 'done' AND ended_at IS NOT NULL ORDER BY ended_at DESC LIMIT 1");
  return run?.ended_at ? Number(run.ended_at) : undefined;
}

function pathsOf(data: Snapshot): Map<string, PublicPathMarks> {
  const out = new Map<string, PublicPathMarks>();
  const mark = (path: string) => {
    let m = out.get(path);
    if (!m) { m = { openChecks: 0 }; out.set(path, m); }
    return m;
  };
  for (const w of data.writes) { const m = mark(w.path); m.changedAt = Math.max(m.changedAt ?? 0, w.at); }
  for (const c of data.checks) mark(c.path).openChecks++;
  return out;
}

function loopOf(data: Snapshot, now: Date): PublicLoopSummary {
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const out: PublicLoopSummary = { ...(data.lastRunAt !== undefined ? { lastRunAt: data.lastRunAt } : {}), checked: 0, waiting: 0, open: 0, parked: 0, waitingOwner: 0, changedToday: 0, outside: 0 };
  const today = new Set<string>(); const outside = new Set<string>();
  for (const w of data.writes) {
    if (w.at >= midnight) today.add(w.path);
    if (w.origin === "outside") { outside.add(w.path); continue; }
    if (w.move) continue;
    if (w.verified === "verified") out.checked++;
    else if (w.verified === "unverified") out.waiting++;
  }
  out.changedToday = today.size; out.outside = outside.size;
  for (const c of data.checks) {
    if (c.status === "open") out.open++;
    else if (c.status === "parked") out.parked++;
    else out.waitingOwner++;
  }
  return out;
}

/** Case-insensitive matching only on a disk that ignores case and a complete scan (the caller says). */
export function onDiskOf(paths: readonly string[], ignoresCase: boolean): OnDisk {
  const exact = new Set(paths);
  if (!ignoresCase) return (path) => (exact.has(path) ? path : undefined);
  const folded = new Map<string, string[]>();
  for (const p of paths) { const k = foldPath(p); folded.set(k, [...(folded.get(k) ?? []), p]); }
  return (path) => {
    if (exact.has(path)) return path;
    const same = folded.get(foldPath(path));
    return same?.length === 1 ? same[0] : undefined;
  };
}
