// The memory loop as the web's Memory page may see it (docs/web-ui.md,
// Memory; docs/permissions-and-privacy.md): which lines of a public file were
// changed lately and by what kind of turn, which findings of the nightly check
// point at a public file (lens, verdict, status, time, which lines), and
// counts over public files. The ONLY way src/web reaches memory_writes,
// memory_checks and memory_runs (tests/memory-ledger-privacy.test.ts).
//
// What never leaves this module: any text the tables hold (a write's removed
// or added lines, a finding's lines, reason, evidence and resolution), the
// group or task an origin names, and anything about a path under private/
// (not listed, not counted). A path is followed through later moves (the
// ledger's to_path), so a file moved into private/ is private here too, and
// the caller can drop paths no longer on disk. On the core (MEMORY.md) a
// finding quoting a line that links into private/ (a line the page withholds)
// is left out, and so is one whose quoted lines retention dropped. The text a
// write added and the lines a finding quotes are read only to find their line
// numbers in content the web already returns (each line compared without
// trailing space, and only a line found exactly once counts).
//
// The database is opened read-only, once per request, with a short busy
// timeout; a database without these tables (an older one, or none yet) has no
// marks.
import { existsSync } from "node:fs";
import { openTomoDb, type TomoDb } from "../db/index.js";
import { foldPath } from "../agent/permission-paths.js";
import { isCoreMemoryPath, isPrivateMemoryPath } from "../workspace/memory-index.js";
import { isPrivateIndexLine } from "../workspace/private-memory.js";

/** A change shows on a file this long. */
export const PUBLIC_MARKS_CHANGED_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
/** At most this many findings are listed. */
const CHECK_LIST_MAX = 500;
/** A move chain is followed this far. */
const MOVE_HOPS = 32;
/** A web request never waits long on a lock the daemon holds. */
const BUSY_MS = 200;

/** What kind of turn wrote: never which group or task. */
export type PublicWriteOrigin = "turn" | "pass" | "upkeep" | "group" | "task" | "outside" | "other";
/** Findings still to be handled. */
export const PUBLIC_CHECK_STATUSES = ["open", "parked", "waiting-owner"] as const;
export type PublicCheckStatus = (typeof PUBLIC_CHECK_STATUSES)[number];
const LENSES = new Set(["evidence", "temporal", "preservation", "placement"]);

export interface PublicChange { from: number; to: number; at: number; origin: PublicWriteOrigin }
export interface PublicCheck { id: number; lens: string; verdict: "fail" | "hold"; status: PublicCheckStatus; createdAt: number; from?: number; to?: number }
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
/** Whether a path (as the ledger spells it, resolved through moves) is on disk now; absent: not asked. */
export type PathExists = (path: string) => boolean;

export function originKind(origin: string): PublicWriteOrigin {
  if (origin === "turn" || origin === "outside") return origin;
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
  if (at.length === 0 || at.some((n) => n < 1)) return undefined;
  for (let i = 1; i < at.length; i++) if (at[i] <= at[i - 1]) return undefined;
  return { from: at[0], to: at.at(-1)! };
}

interface Write { at: number; origin: string; path: string; added: string | null; verified: string }
interface Check { id: number; createdAt: number; path: string; lines: string | null; lens: string; verdict: string; status: PublicCheckStatus }
/** What one read of the tables holds: paths already followed through their moves, private ones and the core's withheld findings dropped. */
interface Snapshot { writes: Write[]; checks: Check[]; lastRunAt?: number }

export class PublicMemoryMarks {
  constructor(private readonly dbPath: string, private readonly now: () => Date = () => new Date()) {}

  private snapshot(): Snapshot | undefined {
    if (!existsSync(this.dbPath)) return undefined;
    let db: TomoDb | undefined;
    try {
      db = openTomoDb(this.dbPath, { readOnly: true, allowNewerSchema: true, busyTimeoutMs: BUSY_MS });
      const tables = new Set(db.all<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('memory_writes', 'memory_checks', 'memory_runs')",
      ).map((r) => r.name));
      if (!tables.has("memory_writes")) return undefined;
      // Every move, oldest first: a path is where its file went after it.
      const moves = new Map<string, Array<{ at: number; to: string }>>();
      for (const m of db.all<{ at: number; path: string; to_path: string }>("SELECT at, path, to_path FROM memory_writes WHERE to_path IS NOT NULL ORDER BY at, id")) {
        const key = foldPath(String(m.path));
        const list = moves.get(key) ?? [];
        list.push({ at: Number(m.at), to: String(m.to_path) });
        moves.set(key, list);
      }
      /** Where a file named `path` at `at` is now, or undefined when it went into private/ (or was never public). */
      const resolve = (path: string, at: number): string | undefined => {
        let here = path; let when = at;
        for (let hop = 0; hop < MOVE_HOPS; hop++) {
          if (!here || isPrivateMemoryPath(here)) return undefined;
          const next = moves.get(foldPath(here))?.find((m) => m.at >= when);
          if (!next) return here;
          here = next.to; when = next.at;
        }
        return isPrivateMemoryPath(here) ? undefined : here;
      };
      const since = this.now().getTime() - PUBLIC_MARKS_CHANGED_DAYS * DAY_MS;
      const writes: Write[] = [];
      for (const w of db.all<{ at: number; origin: string; path: string; to_path: string | null; added: string | null; verified: string }>(
        "SELECT at, origin, path, to_path, added, verified FROM memory_writes WHERE at >= ? ORDER BY at DESC, id DESC", since,
      )) {
        // A move out of private/ says nothing about its old place, and is shown on its new one only as a change, never its text.
        if (isPrivateMemoryPath(String(w.path))) continue;
        const path = resolve(String(w.to_path ?? w.path), Number(w.at));
        if (path) writes.push({ at: Number(w.at), origin: String(w.origin), path, added: w.to_path === null ? w.added : null, verified: String(w.verified) });
      }
      const checks: Check[] = [];
      if (tables.has("memory_checks")) {
        for (const c of db.all<{ id: number; created_at: number; path: string; lines: string | null; lens: string; verdict: string; status: string }>(
          "SELECT id, created_at, path, lines, lens, verdict, status FROM memory_checks WHERE status IN ('open', 'parked', 'waiting-owner') ORDER BY created_at DESC, id DESC",
        )) {
          const status = statusOf(String(c.status));
          const path = status ? resolve(String(c.path), Number(c.created_at)) : undefined;
          if (!status || !path) continue;
          // The core withholds its lines into private/: a finding on one (or one that can no longer be told) is not shown.
          if (isCoreMemoryPath(path) && (c.lines === null || String(c.lines).split("\n").some(isPrivateIndexLine))) continue;
          checks.push({ id: Number(c.id), createdAt: Number(c.created_at), path, lines: c.lines === null ? null : String(c.lines), lens: String(c.lens), verdict: String(c.verdict), status });
        }
      }
      let lastRunAt: number | undefined;
      if (tables.has("memory_runs")) {
        const run = db.get<{ ended_at: number | null }>("SELECT ended_at FROM memory_runs WHERE job = 'verify' AND outcome = 'done' AND ended_at IS NOT NULL ORDER BY ended_at DESC LIMIT 1");
        if (run?.ended_at) lastRunAt = Number(run.ended_at);
      }
      return { writes, checks, ...(lastRunAt !== undefined ? { lastRunAt } : {}) };
    } catch {
      return undefined;
    } finally {
      db?.close();
    }
  }

  /**
   * One public file's marks against `content`, the text the web returns for
   * it. Each line takes the newest change that added it; a finding's lines
   * are numbered when found. Undefined: no loop data, or a private path.
   */
  file(path: string, content: string): PublicFileMarks | undefined {
    if (isPrivateMemoryPath(path)) return undefined;
    const data = this.snapshot();
    if (!data) return undefined;
    const key = foldPath(path);
    const lines = uniqueLines(content);
    const marked = new Set<number>();
    const changed: PublicChange[] = [];
    for (const w of data.writes) {
      if (foldPath(w.path) !== key) continue;
      const numbers = (w.added ?? "").split("\n").map((l) => lines.get(lineKey(l)) ?? -1).filter((n) => n > 0 && !marked.has(n)).sort((a, b) => a - b);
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
    const checks: PublicCheck[] = data.checks.filter((c) => foldPath(c.path) === key).reverse().map((c) => {
      const span = c.lines ? spanOf(c.lines, lines) : undefined;
      return { id: c.id, lens: lensOf(c.lens), verdict: verdictOf(c.verdict), status: c.status, createdAt: c.createdAt, ...(span ?? {}) };
    });
    return { changed, checks };
  }

  /** Every public path with a change in the last 7 days or a finding to handle (by folded path, see `key`), and the loop's numbers; one read. */
  overview(exists?: PathExists): { paths: Map<string, PublicPathMarks>; loop: PublicLoopSummary } | undefined {
    const data = this.snapshot();
    return data ? { paths: pathsOf(data, exists), loop: loopOf(data, this.now(), exists) } : undefined;
  }

  /** Just the marks by path (a folder's page). */
  paths(exists?: PathExists): Map<string, PublicPathMarks> | undefined {
    const data = this.snapshot();
    return data ? pathsOf(data, exists) : undefined;
  }

  /** The findings still to be handled on public files, newest first: what, never why. */
  checks(exists?: PathExists): { checks: PublicCheckListItem[]; truncated: boolean } | undefined {
    const data = this.snapshot();
    if (!data) return undefined;
    const checks = data.checks.filter((c) => !exists || exists(c.path))
      .map((c) => ({ id: c.id, path: c.path, lens: lensOf(c.lens), verdict: verdictOf(c.verdict), status: c.status, createdAt: c.createdAt }));
    return { checks: checks.slice(0, CHECK_LIST_MAX), truncated: checks.length > CHECK_LIST_MAX };
  }

  /** The key the marks of {@link overview} and {@link paths} are filed under: a path compared the way the disk may (case and Unicode folded). */
  static key(path: string): string { return foldPath(path); }
}

function pathsOf(data: Snapshot, exists?: PathExists): Map<string, PublicPathMarks> {
  const out = new Map<string, PublicPathMarks>();
  const mark = (path: string) => {
    const key = foldPath(path);
    let m = out.get(key);
    if (!m) { m = { openChecks: 0 }; out.set(key, m); }
    return m;
  };
  for (const w of data.writes) {
    if (exists && !exists(w.path)) continue;
    const m = mark(w.path);
    m.changedAt = Math.max(m.changedAt ?? 0, w.at);
  }
  for (const c of data.checks) if (!exists || exists(c.path)) mark(c.path).openChecks++;
  return out;
}

function loopOf(data: Snapshot, now: Date, exists?: PathExists): PublicLoopSummary {
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const out: PublicLoopSummary = { ...(data.lastRunAt !== undefined ? { lastRunAt: data.lastRunAt } : {}), checked: 0, waiting: 0, open: 0, parked: 0, waitingOwner: 0, changedToday: 0, outside: 0 };
  const today = new Set<string>(); const outside = new Set<string>();
  for (const w of data.writes) {
    if (exists && !exists(w.path)) continue;
    const key = foldPath(w.path);
    if (w.at >= midnight) today.add(key);
    if (w.origin === "outside") { outside.add(key); continue; }
    if (w.verified === "verified") out.checked++;
    else if (w.verified === "unverified") out.waiting++;
  }
  out.changedToday = today.size; out.outside = outside.size;
  for (const c of data.checks) {
    if (exists && !exists(c.path)) continue;
    if (c.status === "open") out.open++;
    else if (c.status === "parked") out.parked++;
    else out.waitingOwner++;
  }
  return out;
}
