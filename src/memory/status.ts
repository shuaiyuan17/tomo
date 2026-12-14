// `tomo memory status` (§6 of the memory-loop design, stages 1 to 3): the
// memory jobs' last 14 days from `memory_runs` and `memory_writes`, what the
// nightly check made of each day's writes (`memory_checks`), whether the
// loop is in shadow or acts, its findings by status (open, parked, waiting
// for the owner, closed), backlog and the writes it gave up on, and (stage 4)
// edits made outside the memory tools, the rotating re-check and the owner's
// corrections by what the check had made of the corrected lines; how many
// writes the ledger is missing, both cores' sizes against their budget, and how many listed
// topic files have no description. Read-only: the database is opened
// read-only (works while the daemon runs), memory files are read the way the
// memory tools read them. Counts and sizes only: no memory text is printed.
//
// Unreadable is not empty: a part that cannot be read says so instead of
// showing zero.
import { realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { openTomoDb, type TomoDb } from "../db/index.js";
import { isEnoent } from "../fs-utils.js";
import { isoWeekTag, localDateTag } from "../lcm/blocks.js";
import {
  collectMemoryFiles,
  coreSize,
  MEMORY_SOFT_KB,
  MEMORY_SOFT_LINES,
  readMemoryFile,
} from "../workspace/memory-index.js";
import { correctionSummary, MEMORY_CHECK_PARK_AFTER, memoryCheckStatusCounts, openMemoryCheckSummary, readMemoryChecksSince } from "./checks.js";
import { hasOutsideSchema, readOutsideScanState } from "./outside.js";
import { RECHECK_AFTER_DAYS, RECHECK_FILES_PER_NIGHT } from "./recheck.js";
import { countMissedWrites } from "./ledger.js";
import { agedOut, gaveUp, isOwnerConversationOrigin, verifyRowBytes, VERIFY_MAX_AGE_DAYS, VERIFY_MAX_ATTEMPTS } from "./verify-input.js";
import { memoryRunOrigin, OUTSIDE_ORIGIN } from "./origin.js";
import { decisiveRun, readMemoryRuns, type MemoryRunRow } from "./runs.js";

export const MEMORY_STATUS_DAYS = 14;
/** A last complete outside-edit scan older than this is flagged. */
const OUTSIDE_SCAN_STALE_DAYS = 2;
/** The owner's corrections are counted over this many days. */
export const MEMORY_CORRECTION_DAYS = 30;
const MEMORY_STATUS_WEEKS = 3;
/** Enough of a file's top for its frontmatter (the prompt's list reads the same). */
const DESCRIPTION_HEAD_BYTES = 16 * 1024;
const DESCRIPTION_SCAN_BUDGET_MS = 5_000;
/** A core is read up to here; past it, it is reported as over. */
const CORE_READ_MAX_BYTES = 256 * 1024;

export interface MemoryStatusOptions {
  dbPath: string;
  memoryDir: string;
  missedPath: string;
  /** config memory.verify.act: the loop is closed (true) or in shadow (false, the default). */
  act?: boolean;
  now?: Date;
}

function errorText(err: unknown): string {
  return (err as NodeJS.ErrnoException)?.code ?? (err as Error)?.message ?? String(err);
}

/** Local midnight of `d` plus `days`. */
function dayStart(d: Date, days = 0): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + days);
}

function runText(run: MemoryRunRow | undefined, attempts: number): string {
  if (!run) return "none recorded";
  const more = attempts > 1 ? `, ${attempts} attempts` : "";
  const why = run.reason ? ` (${run.reason})` : "";
  return `${run.outcome}${why}${more}`;
}

function hasChecksTable(db: TomoDb): boolean {
  return Number(db.get<{ n: number }>("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'memory_checks'")?.n ?? 0) === 1;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** What the nightly check made of one day's writes: by the worst finding on each. */
interface DayChecks { passed: number; failed: number; held: number; waiting: number; notChecked: number; gaveUp: number; outside: number }

function checkCell(c: DayChecks | undefined, total: number): string {
  if (!c || total === 0) return "-";
  const parts = [
    ...(c.passed > 0 ? [`${c.passed} passed`] : []),
    ...(c.failed > 0 ? [`${c.failed} failed`] : []),
    ...(c.held > 0 ? [`${c.held} held`] : []),
    ...(c.waiting > 0 ? [`${c.waiting} waiting`] : []),
    ...(c.notChecked > 0 ? [`${c.notChecked} not checked`] : []),
    ...(c.gaveUp > 0 ? [`${c.gaveUp} given up`] : []),
    ...(c.outside > 0 ? [`${c.outside} outside the tools`] : []),
  ];
  return parts.length > 0 ? parts.join(", ") : "journal only";
}

/** `verify_attempts` came with the findings table (migration 6); before it, none. */
function attemptsColumn(withChecks: boolean): string {
  return withChecks ? "verify_attempts" : "0 AS verify_attempts";
}

/** Each day's writes by check result, from `memory_writes.verified` and the findings on them. */
function dayChecks(db: TomoDb, days: readonly Date[], withChecks: boolean): Map<string, DayChecks> {
  const from = days.at(-1)!.getTime();
  const worst = new Map<number, "fail" | "hold">();
  if (withChecks) {
    for (const f of readMemoryChecksSince(db, from)) {
      for (const id of f.writeIds) if (worst.get(id) !== "fail") worst.set(id, f.verdict);
    }
  }
  const out = new Map<string, DayChecks>();
  const rows = db.all<{ id: number; at: number; origin: string; path: string; to_path: string | null; verified: string; verify_attempts: number }>(
    `SELECT id, at, origin, path, to_path, verified, ${attemptsColumn(withChecks)} FROM memory_writes WHERE at >= ?`, from,
  );
  for (const r of rows) {
    const tag = localDateTag(new Date(Number(r.at)));
    const c = out.get(tag) ?? { passed: 0, failed: 0, held: 0, waiting: 0, notChecked: 0, gaveUp: 0, outside: 0 };
    if (r.origin === OUTSIDE_ORIGIN) c.outside++;
    else if (r.verified === "unverified") c.waiting++;
    else if (r.verified === "verified") {
      const w = worst.get(Number(r.id));
      if (w === "fail") c.failed++;
      else if (w === "hold") c.held++;
      else c.passed++;
    } else if (gaveUp(r)) c.gaveUp++;
    else if (agedOut(r)) c.notChecked++;
    out.set(tag, c);
  }
  return out;
}

/** The nightly check's lines: its recent runs, open findings, backlog, rows given up on. */
function checkLines(db: TomoDb, today: Date, now: Date, withChecks: boolean, act: boolean): string[] {
  const tags: string[] = [];
  for (let i = 0; i < 7; i++) tags.push(localDateTag(dayStart(today, -i)));
  const runs = readMemoryRuns(db, "verify", tags);
  const runLine = tags.map((tag) => {
    const forDay = runs.filter((r) => r.period === tag);
    if (forDay.length === 0) return null;
    const run = decisiveRun(forDay)!;
    const counts = run.checked !== null ? `, checked ${run.checked}${run.rechecked ? `, re-checked ${run.rechecked} files` : ""}, found ${run.found ?? 0}` : "";
    return `${tag.slice(5)} ${runText(run, forDay.length)}${counts}`;
  }).filter((t): t is string => t !== null);
  const unverified = db.all<{ removed: string | null; added: string | null; at: number }>("SELECT removed, added, at FROM memory_writes WHERE verified = 'unverified'");
  const backlogBytes = unverified.reduce((n, r) => n + verifyRowBytes(r), 0);
  const oldestWaiting = unverified.reduce<number | null>((m, r) => (m === null || Number(r.at) < m ? Number(r.at) : m), null);
  const notChecked = db.all<{ origin: string; path: string; to_path: string | null; verified: string; verify_attempts: number }>(
    `SELECT origin, path, to_path, verified, ${attemptsColumn(withChecks)} FROM memory_writes WHERE verified = 'not-checked'`,
  );
  const given = notChecked.filter(agedOut).length;
  const gaveUpOn = notChecked.filter(gaveUp).length;
  const since = dayStart(today, -(MEMORY_STATUS_DAYS - 1)).getTime();
  const notOwner = db.all<{ origin: string }>("SELECT origin FROM memory_writes WHERE at >= ? AND verified = 'verified'", since)
    .filter((r) => !isOwnerConversationOrigin(r.origin)).length;
  const days = (ms: number) => Math.floor((now.getTime() - ms) / DAY_MS);
  let open = "Open findings: unknown (the findings table is not in the database yet: restart Tomo)";
  if (withChecks) {
    const s = openMemoryCheckSummary(db);
    const c = memoryCheckStatusCounts(db);
    const waiting = s.open + c.parked + c["waiting-owner"];
    open = `Open findings: ${s.open}${s.oldestAt !== null ? ` (oldest ${days(s.oldestAt)} days)` : ""}; parked (shown on ${MEMORY_CHECK_PARK_AFTER} days, still open): ${c.parked}; waiting for the owner: ${c["waiting-owner"]}; closed: ${c.fixed} fixed, ${c.dismissed} dismissed${waiting > 0 ? "; tomo memory checks lists them" : ""}`;
  }
  const mode = act
    ? "act: the daily memory pass settles open findings, urgent ones get a note at once"
    : "shadow: findings are recorded, nothing is sent";
  return [
    `Nightly check (${mode}): ${runLine.length > 0 ? runLine.join("; ") : `no run in the last 7 days`}`,
    open,
    `Check backlog: ${unverified.length} change${unverified.length === 1 ? "" : "s"} waiting (${(backlogBytes / 1024).toFixed(1)} KB)${oldestWaiting !== null ? `, oldest ${days(oldestWaiting)} days` : ""}; not checked (waited over ${VERIFY_MAX_AGE_DAYS} days): ${given}; given up (${VERIFY_MAX_ATTEMPTS} sessions left them without every verdict): ${gaveUpOn}`,
    `Group and task writes checked in the last ${MEMORY_STATUS_DAYS} days without evidence and temporal (their conversation is out of reach): ${notOwner}`,
    ...gapLines(db, today, now),
  ];
}

/**
 * Stage 4's lines (§7): edits made outside the memory tools, the rotating
 * re-check, and the owner's corrections attributed. Counts only.
 */
function gapLines(db: TomoDb, today: Date, now: Date): string[] {
  if (!hasOutsideSchema(db)) return ["Outside edits, re-check and corrections: not in the database yet (restart Tomo)"];
  const since = dayStart(today, -(MEMORY_STATUS_DAYS - 1)).getTime();
  const scan = readOutsideScanState(db);
  const outside = db.get<{ n: number; files: number }>(
    "SELECT count(*) AS n, count(DISTINCT path) AS files FROM memory_writes WHERE origin = ? AND at >= ?", OUTSIDE_ORIGIN, since,
  );
  const stamp = (ms: number) => { const d = new Date(ms); return `${localDateTag(d)} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; };
  const lastTry = scan?.partial ? `; the last attempt, ${stamp(scan.triedAt)}, was incomplete (a folder or file could not be looked at, or it ran out of time)` : "";
  let outsideLine: string;
  if (!scan) outsideLine = "Edits outside the memory tools: no scan yet (the next nightly check takes a baseline)";
  else if (!scan.complete) outsideLine = `Edits outside the memory tools: no complete scan yet, so no baseline${lastTry}`;
  else {
    const stale = now.getTime() - scan.complete.at > OUTSIDE_SCAN_STALE_DAYS * DAY_MS ? ` STALE (over ${OUTSIDE_SCAN_STALE_DAYS} days)` : "";
    outsideLine = `Edits outside the memory tools in the last ${MEMORY_STATUS_DAYS} days: ${Number(outside?.n ?? 0)} to ${Number(outside?.files ?? 0)} file${Number(outside?.files ?? 0) === 1 ? "" : "s"} (found by the nightly scan, dated when found; recorded without text, not checked); last complete scan ${stamp(scan.complete.at)}${stale}${lastTry}`;
  }
  const judged = Number(db.get<{ n: number }>("SELECT count(*) AS n FROM memory_rechecks WHERE checked_at >= ?", now.getTime() - RECHECK_AFTER_DAYS * DAY_MS)?.n ?? 0);
  const rf = db.get<{ open: number | null; total: number }>("SELECT sum(CASE WHEN status = 'open' THEN 1 ELSE 0 END) AS open, count(*) AS total FROM memory_checks WHERE kind = 'recheck'");
  const recheckLine = `Re-check of old content (temporal lens, about ${RECHECK_FILES_PER_NIGHT} files a night when the changes leave room): ${judged} file${judged === 1 ? "" : "s"} judged in the last ${RECHECK_AFTER_DAYS} days; its findings: ${Number(rf?.open ?? 0)} open of ${Number(rf?.total ?? 0)}`;
  const c = correctionSummary(db, now.getTime() - MEMORY_CORRECTION_DAYS * DAY_MS);
  const origins = Object.entries(c.byOrigin).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, n]) => `${k === "unknown" ? "not in the ledger" : k} ${n}`).join(", ");
  const correctionLine = c.total === 0
    ? `Owner corrections in the last ${MEMORY_CORRECTION_DAYS} days (as the check's evidence lens recognised them): 0`
    : `Owner corrections in the last ${MEMORY_CORRECTION_DAYS} days (as the check's evidence lens recognised them): ${c.total}; the corrected lines had been passed by the check ${c.passed}, flagged ${c.flagged}, never seen ${c.neverSeen}; written by ${origins}`;
  return [outsideLine, recheckLine, correctionLine];
}

function hasLedgerTables(db: TomoDb): boolean {
  const n = db.get<{ n: number }>("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('memory_writes', 'memory_runs')")?.n ?? 0;
  return Number(n) === 2;
}

/** The runs and writes part, or why it is not there. */
function ledgerLines(opts: MemoryStatusOptions, now: Date): string[] {
  // Only "no such file" is no database; any other stat failure is a database that can't be read.
  try { statSync(opts.dbPath); } catch (err) {
    if (isEnoent(err)) return ["No database yet: nothing has been recorded."];
    return [`The database could not be read (${errorText(err)}): runs and writes unknown.`];
  }
  let db: TomoDb;
  try {
    db = openTomoDb(opts.dbPath, { readOnly: true, allowNewerSchema: true });
  } catch (err) {
    return [`The database could not be opened (${errorText(err)}): runs and writes unknown.`];
  }
  try {
    return db.snapshot(() => {
      if (!hasLedgerTables(db)) return ["The ledger is not in the database yet: it starts once Tomo runs this version (restart it)."];
      const today = dayStart(now);
      const days: Date[] = [];
      for (let i = 0; i < MEMORY_STATUS_DAYS; i++) days.push(dayStart(today, -i));
      const tags = days.map(localDateTag);
      const passes = readMemoryRuns(db, "pass", tags);
      const withChecks = hasChecksTable(db);
      const checks = dayChecks(db, days, withChecks);
      const rows: string[][] = [["Day", "Daily pass", "Pass writes", "All writes", "Checked"]];
      for (const day of days) {
        const tag = localDateTag(day);
        const all = Number(db.get<{ n: number }>("SELECT count(*) AS n FROM memory_writes WHERE at >= ? AND at < ?", day.getTime(), dayStart(day, 1).getTime())?.n ?? 0);
        const runs = passes.filter((r) => r.period === tag);
        const passWrites = Number(db.get<{ n: number }>("SELECT count(*) AS n FROM memory_writes WHERE origin = ?", memoryRunOrigin("pass", tag))?.n ?? 0);
        const pass = day.getTime() === today.getTime() && runs.length === 0 ? "not due yet" : runText(decisiveRun(runs), runs.length);
        rows.push([tag, pass, String(passWrites), String(all), checkCell(checks.get(tag), all)]);
      }
      const widths = rows[0].map((_, c) => Math.max(...rows.map((r) => r[c].length)));
      const table = rows.map((r) => r.map((cell, c) => (c === r.length - 1 ? cell : cell.padEnd(widths[c]))).join("  ").trimEnd());

      const weeks: string[] = [];
      for (let i = 0; i < MEMORY_STATUS_WEEKS; i++) {
        const tag = isoWeekTag(dayStart(today, -7 * i));
        if (!weeks.includes(tag)) weeks.push(tag);
      }
      const upkeeps = readMemoryRuns(db, "upkeep", weeks);
      const upkeepLine = weeks.map((w) => {
        const runs = upkeeps.filter((r) => r.period === w);
        const writes = Number(db.get<{ n: number }>("SELECT count(*) AS n FROM memory_writes WHERE origin = ?", memoryRunOrigin("upkeep", w))?.n ?? 0);
        const current = w === isoWeekTag(today) && runs.length === 0;
        return `${w} ${current ? "not due yet" : runText(decisiveRun(runs), runs.length)}${writes > 0 ? `, ${writes} writes` : ""}`;
      }).join("; ");

      const byOrigin = db.all<{ kind: string; n: number }>(
        `SELECT CASE WHEN instr(origin, ':') > 0 THEN substr(origin, 1, instr(origin, ':') - 1) ELSE origin END AS kind, count(*) AS n
         FROM memory_writes WHERE at >= ? GROUP BY kind ORDER BY kind`,
        days.at(-1)!.getTime(),
      );
      const origins = byOrigin.length > 0 ? byOrigin.map((r) => `${r.kind} ${Number(r.n)}`).join(", ") : "none";
      return [
        `Last ${MEMORY_STATUS_DAYS} days (a day's pass runs with its rollup, the next day or later):`,
        "\"done\": the turn carrying the pass completed and its rollup landed, not a check that the pass was thorough; its writes are the evidence.",
        ...table,
        "",
        `Weekly upkeep: ${upkeepLine}`,
        `Writes in the last ${MEMORY_STATUS_DAYS} days by origin: ${origins}`,
        ...checkLines(db, today, now, withChecks, opts.act === true),
      ];
    });
  } catch (err) {
    return [`The ledger could not be read (${errorText(err)}): runs and writes unknown.`];
  } finally {
    db.close();
  }
}

function missedLine(opts: MemoryStatusOptions): string {
  try {
    const n = countMissedWrites(opts.missedPath);
    return `Writes not in the ledger: ${n}${n > 0 ? ` (listed in ${opts.missedPath})` : ""}`;
  } catch (err) {
    return `Writes not in the ledger: unknown (${opts.missedPath} could not be read: ${errorText(err)})`;
  }
}

function coreLine(root: string | null, rel: string): string {
  const budget = `budget ${MEMORY_SOFT_LINES} lines / ${MEMORY_SOFT_KB} KB`;
  if (root === null) return `${rel}: unknown (memory folder unreadable)`;
  let read: ReturnType<typeof readMemoryFile>;
  try { read = readMemoryFile(join(root, rel), root, false, undefined, CORE_READ_MAX_BYTES); } catch (err) {
    return `${rel}: unreadable (${errorText(err)})`;
  }
  if (read === null) return `${rel}: missing`;
  if ("refused" in read) return `${rel}: not read (${read.refused})`;
  if (read.partial) return `${rel}: over ${CORE_READ_MAX_BYTES / 1024} KB (${budget}) OVER BUDGET`;
  const s = coreSize(read.bytes.toString("utf8"));
  const over = s.lines > MEMORY_SOFT_LINES || s.bytes > MEMORY_SOFT_KB * 1024;
  return `${rel}: ${s.lines} lines / ${(s.bytes / 1024).toFixed(1)} KB (${budget})${over ? " OVER BUDGET" : ""}`;
}

/** The listed topic files without a description (the memory files list's own reading of the frontmatter). */
export interface DescriptionScan {
  /** Paths of the listed files with no description, sorted. */
  missing: string[];
  listed: number;
  unreadable: number;
  unreadableDirs: number;
  truncated: boolean;
}

/** Scan the listed topic files for a description (status, and the weekly health line of memory/close.ts). */
export function scanDescriptions(root: string, budgetMs = DESCRIPTION_SCAN_BUDGET_MS): DescriptionScan {
  const { entries, truncated, unreadableDirs } = collectMemoryFiles({
    memoryDir: root, excludePrivate: false, reportUnreadable: true, headBytes: DESCRIPTION_HEAD_BYTES,
    maxFiles: Number.POSITIVE_INFINITY, budgetMs,
  });
  const listed = entries.filter((e) => e.listed);
  return {
    missing: listed.filter((e) => !e.unreadable && e.description === undefined).map((e) => e.path),
    listed: listed.length,
    unreadable: listed.filter((e) => e.unreadable).length,
    unreadableDirs: unreadableDirs.length,
    truncated,
  };
}

function descriptionLine(root: string | null): string {
  if (root === null) return "Topic files without a description: unknown (memory folder unreadable)";
  const scan = scanDescriptions(root);
  const notes = [
    ...(scan.unreadable > 0 ? [`${scan.unreadable} unreadable`] : []),
    ...(scan.unreadableDirs > 0 ? [`${scan.unreadableDirs} folders unreadable`] : []),
    ...(scan.truncated ? ["scan stopped early, so at least this many"] : []),
  ];
  return `Topic files without a description: ${scan.missing.length} of ${scan.listed} listed${notes.length > 0 ? ` (${notes.join("; ")})` : ""}`;
}

/** The whole report, as printed. */
export function memoryStatusReport(opts: MemoryStatusOptions): string {
  const now = opts.now ?? new Date();
  let root: string | null = null;
  let noFolder = false;
  try { root = realpathSync(opts.memoryDir); } catch (err) { noFolder = isEnoent(err); }
  return [
    ...ledgerLines(opts, now),
    missedLine(opts),
    "",
    ...(noFolder ? [`No memory folder at ${opts.memoryDir} yet.`] : [
      "Cores:",
      `  ${coreLine(root, "MEMORY.md")}`,
      `  ${coreLine(root, "private/MEMORY.md")}`,
      descriptionLine(root),
    ]),
  ].join("\n");
}
