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
// (not listed, not counted). The text a write added and the lines a finding
// quotes are read only to find their line numbers in content the web already
// returns (each line compared without trailing space, and only a line found
// exactly once counts); a line not found has no number.
//
// The database is opened read-only per call (works while the daemon runs);
// a database without these tables (an older one, or none yet) has no marks.
import { existsSync } from "node:fs";
import { openTomoDb, type TomoDb } from "../db/index.js";
import { isPrivateMemoryPath } from "../workspace/memory-index.js";

/** A change shows on a file this long. */
export const PUBLIC_MARKS_CHANGED_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
/** At most this many findings are listed. */
const CHECK_LIST_MAX = 500;
/** Writes read for one file's marks, newest first. */
const FILE_WRITES_MAX = 200;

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

export function originKind(origin: string): PublicWriteOrigin {
  if (origin === "turn" || origin === "outside") return origin;
  const kind = /^(pass|upkeep|group|task):/.exec(origin)?.[1];
  return (kind as PublicWriteOrigin | undefined) ?? "other";
}

const isPublic = (path: string | null): boolean => path === null || (path !== "" && !isPrivateMemoryPath(path));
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

/** Where `quoted` (lines in order) sits in `content`: its first and last line, when every non-blank line of it is found once, in order and adjacent. */
function spanOf(quoted: string, lines: Map<string, number>): { from: number; to: number } | undefined {
  const at = quoted.split("\n").map(lineKey).filter((l) => l.trim()).map((l) => lines.get(l) ?? -1);
  if (at.length === 0 || at.some((n) => n < 1)) return undefined;
  for (let i = 1; i < at.length; i++) if (at[i] <= at[i - 1]) return undefined;
  return { from: at[0], to: at.at(-1)! };
}

export class PublicMemoryMarks {
  constructor(private readonly dbPath: string, private readonly now: () => Date = () => new Date()) {}

  private read<T>(fn: (db: TomoDb, tables: Set<string>) => T): T | undefined {
    if (!existsSync(this.dbPath)) return undefined;
    let db: TomoDb | undefined;
    try {
      db = openTomoDb(this.dbPath, { readOnly: true, allowNewerSchema: true });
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

  private since(): number { return this.now().getTime() - PUBLIC_MARKS_CHANGED_DAYS * DAY_MS; }

  /**
   * One public file's marks against `content`, the text the web returns for
   * it. Each line takes the newest change that added it; a finding's lines
   * are numbered when found. Undefined: no loop data, or a private path.
   */
  file(path: string, content: string): PublicFileMarks | undefined {
    if (!isPublic(path)) return undefined;
    return this.read((db, tables) => {
      const lines = uniqueLines(content);
      const marked = new Set<number>();
      const changed: PublicChange[] = [];
      const writes = db.all<{ at: number; origin: string; path: string; to_path: string | null; added: string | null }>(
        `SELECT at, origin, path, to_path, added FROM memory_writes
         WHERE at >= ? AND (path = ? OR to_path = ?) ORDER BY at DESC, id DESC LIMIT ?`,
        this.since(), path, path, FILE_WRITES_MAX,
      );
      for (const w of writes) {
        // Where the write landed must be this file, and where it came from public too.
        if ((w.to_path ?? w.path) !== path || !isPublic(w.path) || !isPublic(w.to_path)) continue;
        const numbers = (w.added ?? "").split("\n").map((l) => lines.get(lineKey(l)) ?? -1).filter((n) => n > 0 && !marked.has(n)).sort((a, b) => a - b);
        for (const n of numbers) marked.add(n);
        // Adjacent lines make one span.
        for (const n of numbers) {
          const last = changed.at(-1);
          if (last && last.at === Number(w.at) && last.to === n - 1 && last.origin === originKind(w.origin)) last.to = n;
          else changed.push({ from: n, to: n, at: Number(w.at), origin: originKind(String(w.origin)) });
        }
      }
      changed.sort((a, b) => a.from - b.from);
      const checks: PublicCheck[] = [];
      if (tables.has("memory_checks")) {
        const rows = db.all<{ id: number; created_at: number; lens: string; verdict: string; status: string; lines: string | null }>(
          `SELECT id, created_at, lens, verdict, status, lines FROM memory_checks
           WHERE path = ? AND status IN ('open', 'parked', 'waiting-owner') ORDER BY created_at, id`,
          path,
        );
        for (const r of rows) {
          const status = statusOf(String(r.status));
          if (!status) continue;
          const span = r.lines ? spanOf(String(r.lines), lines) : undefined;
          checks.push({ id: Number(r.id), lens: lensOf(String(r.lens)), verdict: verdictOf(String(r.verdict)), status, createdAt: Number(r.created_at), ...(span ?? {}) });
        }
      }
      return { changed, checks };
    });
  }

  /** Every public path with a change in the last 7 days or a finding still to be handled. */
  paths(): Map<string, PublicPathMarks> | undefined {
    return this.read((db, tables) => {
      const out = new Map<string, PublicPathMarks>();
      const mark = (path: string) => { let m = out.get(path); if (!m) { m = { openChecks: 0 }; out.set(path, m); } return m; };
      for (const w of db.all<{ at: number; path: string; to_path: string | null }>("SELECT at, path, to_path FROM memory_writes WHERE at >= ?", this.since())) {
        if (!isPublic(w.path) || !isPublic(w.to_path)) continue;
        const m = mark(w.to_path ?? w.path);
        m.changedAt = Math.max(m.changedAt ?? 0, Number(w.at));
      }
      if (tables.has("memory_checks")) {
        for (const c of db.all<{ path: string }>("SELECT path FROM memory_checks WHERE status IN ('open', 'parked', 'waiting-owner')")) {
          if (isPublic(c.path)) mark(c.path).openChecks++;
        }
      }
      return out;
    });
  }

  /** The findings still to be handled on public files, newest first: what, never why. */
  checks(): { checks: PublicCheckListItem[]; truncated: boolean } | undefined {
    return this.read((db, tables) => {
      if (!tables.has("memory_checks")) return { checks: [], truncated: false };
      const rows = db.all<{ id: number; created_at: number; path: string; lens: string; verdict: string; status: string }>(
        "SELECT id, created_at, path, lens, verdict, status FROM memory_checks WHERE status IN ('open', 'parked', 'waiting-owner') ORDER BY created_at DESC, id DESC",
      );
      const checks: PublicCheckListItem[] = [];
      for (const r of rows) {
        const status = statusOf(String(r.status));
        if (!status || !isPublic(String(r.path))) continue;
        checks.push({ id: Number(r.id), path: String(r.path), lens: lensOf(String(r.lens)), verdict: verdictOf(String(r.verdict)), status, createdAt: Number(r.created_at) });
      }
      return { checks: checks.slice(0, CHECK_LIST_MAX), truncated: checks.length > CHECK_LIST_MAX };
    });
  }

  /** The loop's numbers over public files only (so they can be lower than `tomo memory status`'s). */
  loop(): PublicLoopSummary | undefined {
    return this.read((db, tables) => {
      const now = this.now();
      const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
      const out: PublicLoopSummary = { checked: 0, waiting: 0, open: 0, parked: 0, waitingOwner: 0, changedToday: 0, outside: 0 };
      if (tables.has("memory_runs")) {
        const run = db.get<{ ended_at: number | null }>("SELECT ended_at FROM memory_runs WHERE job = 'verify' AND outcome = 'done' AND ended_at IS NOT NULL ORDER BY ended_at DESC LIMIT 1");
        if (run?.ended_at) out.lastRunAt = Number(run.ended_at);
      }
      const today = new Set<string>(); const outside = new Set<string>();
      for (const w of db.all<{ at: number; origin: string; path: string; to_path: string | null; verified: string }>(
        "SELECT at, origin, path, to_path, verified FROM memory_writes WHERE at >= ?", this.since(),
      )) {
        if (!isPublic(w.path) || !isPublic(w.to_path)) continue;
        const target = w.to_path ?? w.path;
        if (Number(w.at) >= midnight) today.add(target);
        if (w.origin === "outside") { outside.add(target); continue; }
        if (w.verified === "verified") out.checked++;
        else if (w.verified === "unverified") out.waiting++;
      }
      out.changedToday = today.size; out.outside = outside.size;
      if (tables.has("memory_checks")) {
        for (const c of db.all<{ path: string; status: string }>("SELECT path, status FROM memory_checks WHERE status IN ('open', 'parked', 'waiting-owner')")) {
          if (!isPublic(c.path)) continue;
          if (c.status === "open") out.open++;
          else if (c.status === "parked") out.parked++;
          else out.waitingOwner++;
        }
      }
      return out;
    });
  }
}
