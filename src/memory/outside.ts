// Edits made outside the memory tools (§7 of the memory-loop design): a
// file under memory/ changed by hand or by a script, which the ledger never
// sees. Once a night, before the check builds its input (memory/verify.ts),
// every memory file's version on disk is compared with the version the last
// scan saw, carried forward through the ledger's writes since (a write, an
// append, a move, a delete made by the memory tools explains its change). A
// file whose version is not accounted for gets one ledger row with origin
// `outside`: created, changed or deleted, its versions before and after, and
// NO text (the content before an outside edit is kept nowhere, and the
// design records these rows without a diff). Such a row is `not-checked`:
// the nightly check does not judge it; status counts it.
//
// Not a file watcher: one scan a night, its own walk of the folder (no
// links followed, no people registry, no attachments, no hidden names),
// cores and journal/ included; the daemon's walk yields to the event loop
// (scanMemoryFilesAsync) so chat handling is not held up. Unreadable is not
// deleted: a folder that cannot be listed or looked at, or a walk that ran
// out of time, makes the scan incomplete, and an incomplete scan records
// nothing; a file that cannot be read safely (a link, a hard link, one moved
// while read, an I/O error) and everything under a linked folder keeps its
// last known version. So does a file larger than OUTSIDE_SCAN_MAX_FILE_BYTES:
// it is not read at all (one synchronous read and hash of a huge file would
// hold the event loop however the walk yields), so its edits go unreported
// until it is back under the cap, and one that was never seen under it is
// taken without a record once it is.
//
// The ledger itself shows edits too: a tool write whose before-version is not
// the version the file was known to have means something else changed it in
// between, even when the tool's write has hidden it from the disk since.
//
// Paths the scan does not cover (attachments, the people registry, hidden
// names, deeper than a memory path can be) are left out of the comparison,
// ledger rows included. An `outside` row carries the time the scan found the
// edit, not the time of the edit (which is not known).
//
// FIRST RUN: with no baseline yet (memory_outside_scan without a complete
// scan: a new install, or one upgraded to this version) the scan only
// records what it sees. An existing install's files are never reported as
// outside edits all at once.
//
// KNOWN LIMIT: a file present but unreadable (version unknown), deleted by
// hand and then made again by a memory tool before the next scan, is not
// reported: nothing is known to compare the tool's before-state with.
//
// PRIVATE: paths and versions only, in tomo.db; the log gets counts.
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { TomoDb } from "../db/index.js";
import { foldPath } from "../agent/permission-paths.js";
import { isEnoent } from "../fs-utils.js";
import { isIncomingMemoryPath, isPeopleMemoryPath, MEMORY_PATH_MAX_DEPTH, memoryVersion, readMemoryFile } from "../workspace/memory-index.js";
import { OUTSIDE_ORIGIN } from "./origin.js";

/** How long the nightly scan may walk the memory folder (it reads every file once). */
export const OUTSIDE_SCAN_BUDGET_MS = 10_000;
/** However busy the daemon is, the walk ends (incomplete) after this long on the clock. */
export const OUTSIDE_SCAN_WALL_MS = 2 * 60 * 1000;
/** The daemon's walk hands the event loop back at least this often. */
export const OUTSIDE_SCAN_YIELD_MS = 10;

/**
 * A file larger than this is not read by the scan: it keeps its last known
 * version, like a file that cannot be read safely (never recorded as changed
 * or deleted for it). 16 times what the memory tools let a file grow to
 * (MEMORY_FILE_HARD_KB), so only something dropped in by hand meets it; one
 * read and hash of this much stays within about one yield interval.
 */
export const OUTSIDE_SCAN_MAX_FILE_BYTES = 1024 * 1024;

/** One memory file as the scan saw it. `version` undefined: it exists but could not be read safely. */
export interface ScannedFile {
  path: string;
  version?: string;
  bytes: number;
  /** Over OUTSIDE_SCAN_MAX_FILE_BYTES: not read (no version). */
  tooLarge?: true;
}

export interface MemoryScan {
  files: ScannedFile[];
  /** Folders seen as links: what is under them is not known (kept as it was). */
  opaque: string[];
  /** Everything was walked: no time-out, no folder or entry that could not be looked at. */
  complete: boolean;
  /** When the walk started: a tool write at or after it may not be in what was read. */
  startedAt: number;
}

/**
 * Is this path one the scan covers? `.md`, no hidden part, not the people
 * registry or attachments, no deeper than a memory path may be.
 */
export function scanCovers(path: string): boolean {
  const parts = path.split("/");
  return /\.md$/i.test(path) && parts.length <= MEMORY_PATH_MAX_DEPTH && !parts.some((p) => !p || p.startsWith("."))
    && !isPeopleMemoryPath(path) && !isIncomingMemoryPath(path);
}

/**
 * The walk, as steps: it yields between files (the async driver gives the
 * event loop a turn there, the sync one goes straight on).
 */
function* walkSteps(root: string, overBudget: () => boolean, out: MemoryScan): Generator<void, void, void> {
  const walk = function* (relDir: string, depth: number): Generator<void, void, void> {
    let names: string[];
    try { names = readdirSync(relDir ? join(root, relDir) : root); } catch (err) {
      if (!isEnoent(err)) out.complete = false;
      return;
    }
    names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const name of names) {
      if (!out.complete) return;
      if (overBudget()) { out.complete = false; return; }
      if (name.startsWith(".")) continue;
      const rel = relDir ? `${relDir}/${name}` : name;
      if (isPeopleMemoryPath(rel) || isIncomingMemoryPath(rel)) continue;
      let st;
      try { st = lstatSync(join(root, rel)); } catch (err) {
        // Gone since the listing: really absent. Anything else: not known.
        if (!isEnoent(err)) out.complete = false;
        continue;
      }
      if (st.isSymbolicLink()) {
        // Not followed. A linked file is not known, nor is anything the path
        // held below it (it may have been a folder, whatever its name).
        if (scanCovers(rel)) out.files.push({ path: rel, bytes: 0 });
        out.opaque.push(rel);
        continue;
      }
      if (st.isDirectory()) {
        if (depth < MEMORY_PATH_MAX_DEPTH - 1) yield* walk(rel, depth + 1);
        continue;
      }
      if (!scanCovers(rel)) continue;
      if (st.size > OUTSIDE_SCAN_MAX_FILE_BYTES) {
        // Present, not read: keeps its last version (never "deleted").
        out.files.push({ path: rel, bytes: st.size, tooLarge: true });
        yield;
        continue;
      }
      let version: string | undefined;
      let bytes = st.size;
      let tooLarge = false;
      try {
        // Bounded even if the file grew since the lstat: one byte past the
        // cap says it is over.
        const read = readMemoryFile(join(root, rel), root, false, undefined, OUTSIDE_SCAN_MAX_FILE_BYTES + 1);
        if (read === null) continue;
        if ("refused" in read) { /* not known: keeps its last version */ } else if (read.partial) {
          tooLarge = true;
          bytes = Math.max(st.size, read.bytes.length);
        } else {
          version = memoryVersion(read.bytes);
          bytes = read.bytes.length;
        }
      } catch { /* not known: keeps its last version */ }
      out.files.push({ path: rel, bytes, ...(version !== undefined ? { version } : {}), ...(tooLarge ? { tooLarge: true as const } : {}) });
      yield;
    }
  };
  yield* walk("", 0);
}

function startScan(memoryDir: string, now: number): { root: string; out: MemoryScan } {
  return { root: realpathSync(memoryDir), out: { files: [], opaque: [], complete: true, startedAt: now } };
}

/** Walk the memory folder in one go (the CLI's dry run, tests). Throws when the folder cannot be resolved. */
export function scanMemoryFiles(memoryDir: string, now: number, budgetMs = OUTSIDE_SCAN_BUDGET_MS, clock: () => number = Date.now): MemoryScan {
  const { root, out } = startScan(memoryDir, now);
  const start = clock();
  const steps = walkSteps(root, () => clock() - start > budgetMs, out);
  while (!steps.next().done) { /* no pause */ }
  out.files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return out;
}

/**
 * The daemon's walk: the same, handing the event loop back (setImmediate)
 * whenever it has run `yieldMs` since the last pause. The budget counts the
 * walk's own time only, not the time others had the event loop (a busy
 * daemon does not make the scan partial); a wall-clock ceiling
 * (OUTSIDE_SCAN_WALL_MS) still ends it, and so does `signal` (a shutdown):
 * either leaves the scan incomplete. Rejects when the folder cannot be resolved.
 */
export async function scanMemoryFilesAsync(memoryDir: string, now: number, opts: { budgetMs?: number; wallMs?: number; yieldMs?: number; clock?: () => number; signal?: AbortSignal } = {}): Promise<MemoryScan> {
  const clock = opts.clock ?? Date.now;
  const { root, out } = startScan(memoryDir, now);
  const yieldMs = opts.yieldMs ?? OUTSIDE_SCAN_YIELD_MS;
  const budgetMs = opts.budgetMs ?? OUTSIDE_SCAN_BUDGET_MS;
  const wallMs = opts.wallMs ?? OUTSIDE_SCAN_WALL_MS;
  const wallStart = clock();
  /** The walk's own time before the current stretch, and when that stretch began. */
  let spent = 0;
  let last = wallStart;
  const steps = walkSteps(root, () => opts.signal?.aborted === true || spent + (clock() - last) > budgetMs || clock() - wallStart > wallMs, out);
  while (!steps.next().done) {
    if (clock() - last >= yieldMs) {
      spent += clock() - last;
      await new Promise<void>((resolve) => setImmediate(resolve));
      last = clock();
    }
  }
  out.files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return out;
}

/** The key a path is compared by: folded the way the private-memory guard compares paths (a case-insensitive disk sees one file). */
export function memoryFileKey(path: string): string {
  return foldPath(path);
}

/** One edit made outside the memory tools. */
export interface OutsideEdit {
  path: string;
  kind: "created" | "changed" | "deleted";
  beforeVersion?: string;
  afterVersion?: string;
}

export interface OutsidePlan {
  /** No baseline yet: this scan only takes one. */
  baseline: boolean;
  edits: OutsideEdit[];
  /** The versions to keep as the new snapshot (key → path, version). */
  snapshot: Map<string, { path: string; version: string }>;
  /** The highest ledger id accounted for. */
  ledgerId: number;
}

/** Does the database have this stage's tables (migration 8)? */
export function hasOutsideSchema(db: TomoDb): boolean {
  return Number(db.get<{ n: number }>("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('memory_file_versions', 'memory_outside_scan', 'memory_rechecks')")?.n ?? 0) === 3;
}

/** The scan state: the last complete scan (undefined: no baseline yet) and the last attempt. */
export interface OutsideScanState {
  /** When the last complete scan ran, and the ledger id it accounted for; undefined before the first. */
  complete?: { at: number; ledgerId: number };
  /** When the last scan was attempted, and whether it was incomplete. */
  triedAt: number;
  partial: boolean;
  /** Bumped by every complete scan's commit: what a scan started from (outsideScanBasis). */
  seq: number;
}

/** The scan state a scan starts from: read before the walk, checked by its commit (recordOutsideEdits). */
export function outsideScanBasis(db: TomoDb): number {
  return Number(db.get<{ seq: number }>("SELECT seq FROM memory_outside_scan WHERE one = 1")?.seq ?? 0);
}

/** The scan state, or undefined when no scan was ever attempted. */
export function readOutsideScanState(db: TomoDb): OutsideScanState | undefined {
  const r = db.get<{ at: number | null; ledger_id: number | null; tried_at: number; partial: number; seq: number }>("SELECT at, ledger_id, tried_at, partial, seq FROM memory_outside_scan WHERE one = 1");
  if (!r) return undefined;
  return {
    ...(r.at !== null && r.ledger_id !== null ? { complete: { at: Number(r.at), ledgerId: Number(r.ledger_id) } } : {}),
    triedAt: Number(r.tried_at),
    partial: Number(r.partial) === 1,
    seq: Number(r.seq),
  };
}

type LedgerRow = { id: number; at: number; origin: string; tool: string; path: string; to_path: string | null; before_version: string | null; after_version: string | null };

/**
 * What the scan shows, against the last snapshot carried forward through the
 * ledger's writes since. Reads only. Undefined when the scan was incomplete
 * (nothing is decided on a partial view).
 */
export function planOutsideEdits(db: TomoDb, scan: MemoryScan): OutsidePlan | undefined {
  if (!scan.complete) return undefined;
  const state = readOutsideScanState(db)?.complete;
  const maxId = Number(db.get<{ id: number | null }>("SELECT max(id) AS id FROM memory_writes")?.id ?? 0);
  const disk = new Map<string, ScannedFile>();
  for (const f of scan.files) disk.set(memoryFileKey(f.path), f);
  const opaque = scan.opaque.map((p) => `${memoryFileKey(p)}/`);
  const underOpaque = (key: string) => opaque.some((o) => key.startsWith(o));
  const edits: OutsideEdit[] = [];
  /** A known version that differs from what a tool found: something else changed the file in between. */
  const between = (path: string, known: string | null, found: string | null) => {
    // UNKNOWN_VERSION: present, never read: nothing can be told against it.
    if (known === found || known === UNKNOWN_VERSION) return;
    if (known === null) edits.push({ path, kind: "created", afterVersion: found! });
    else if (found === null) edits.push({ path, kind: "deleted", beforeVersion: known });
    else edits.push({ path, kind: "changed", beforeVersion: known, afterVersion: found });
  };
  // The last snapshot (none before the first baseline), then every write the
  // ledger recorded since, in order: each tool write checked against what the
  // file was known to be before it.
  const expected = new Map<string, { path: string; version: string | null }>();
  if (state) {
    for (const r of db.all<{ key: string; path: string; version: string }>("SELECT key, path, version FROM memory_file_versions")) {
      expected.set(String(r.key), { path: String(r.path), version: String(r.version) });
    }
  }
  /** Keys a tool wrote while the scan was reading: what was read may predate the write. */
  const inFlight = new Set<string>();
  const rows = db.all<LedgerRow>(
    "SELECT id, at, origin, tool, path, to_path, before_version, after_version FROM memory_writes WHERE id > ? ORDER BY id",
    state ? state.ledgerId : 0,
  );
  const version = (v: string | null) => (v === null ? null : String(v));
  for (const r of rows) {
    const tool = r.origin !== OUTSIDE_ORIGIN;
    const late = tool && Number(r.at) >= scan.startedAt;
    const sides: Array<{ path: string; before: string | null; after: string | null }> = r.tool === "move"
      ? [{ path: String(r.path), before: version(r.before_version), after: null }, ...(r.to_path !== null ? [{ path: String(r.to_path), before: null, after: version(r.after_version) }] : [])]
      : [{ path: String(r.path), before: version(r.before_version), after: r.tool === "delete" ? null : version(r.after_version) }];
    for (const side of sides) {
      // A path the scan does not see (an attachment, say) is not compared at all.
      if (!scanCovers(side.path)) continue;
      const key = memoryFileKey(side.path);
      const known = expected.get(key);
      // Before the baseline, only what a tool wrote during this scan matters (below).
      if (!state && !late) continue;
      // The snapshot of a complete scan holds every covered file: a key it
      // lacks (and no write since) was absent.
      // A move's destination too: the move never overwrites, so a file known
      // there was removed by something else first.
      if (state && tool && !underOpaque(key)) between(side.path, known?.version ?? null, side.before);
      expected.set(key, { path: side.path, version: side.after });
      if (late) inFlight.add(key);
    }
  }
  const snapshot = new Map<string, { path: string; version: string | null }>();
  if (!state) {
    // The first baseline: what is on disk, except what a tool wrote during the
    // walk, which takes the ledger's version (the cursor covers those writes).
    // A file present but not readable is remembered as present (version unknown).
    for (const [key, f] of disk) if (!inFlight.has(key)) snapshot.set(key, { path: f.path, version: f.version ?? UNKNOWN_VERSION });
    for (const key of inFlight) snapshot.set(key, expected.get(key)!);
    return { baseline: true, edits: [], snapshot: known(snapshot), ledgerId: maxId };
  }
  const keys = new Set([...disk.keys(), ...expected.keys()]);
  for (const key of [...keys].sort()) {
    const seen = disk.get(key);
    const want = expected.get(key);
    const wantVersion = want?.version ?? null;
    if (inFlight.has(key) || underOpaque(key) || (seen !== undefined && seen.version === undefined)) {
      // Not settled tonight: a tool wrote it during the scan, it is under a
      // linked folder, or it could not be read safely. What the ledger says
      // stands; the next scan looks again.
      if (wantVersion !== null) snapshot.set(key, { path: want!.path, version: wantVersion });
      // Present but unreadable, and not known before: remembered as present.
      // Not for a path a tool changed during the walk: there the ledger's
      // final state wins, absence included (the walk's sight of it is stale).
      else if (seen !== undefined && !inFlight.has(key)) snapshot.set(key, { path: seen.path, version: UNKNOWN_VERSION });
      continue;
    }
    if (seen === undefined) {
      if (wantVersion !== null) edits.push({ path: want!.path, kind: "deleted", ...(wantVersion !== UNKNOWN_VERSION ? { beforeVersion: wantVersion } : {}) });
      continue;
    }
    const v = seen.version!;
    snapshot.set(key, { path: seen.path, version: v });
    between(seen.path, wantVersion, v);
  }
  return { baseline: false, edits, snapshot: known(snapshot), ledgerId: maxId };
}

/** The snapshot's version for a file seen present but never read (unreadable, refused): its first readable version is taken silently. */
const UNKNOWN_VERSION = "";

/** The snapshot entries with a version (an absent file has no row). */
function known(m: Map<string, { path: string; version: string | null }>): Map<string, { path: string; version: string }> {
  const out = new Map<string, { path: string; version: string }>();
  for (const [k, v] of m) if (v.version !== null) out.set(k, { path: v.path, version: v.version });
  return out;
}

export interface OutsideResult {
  /** The scan only took the first baseline. */
  baseline: boolean;
  /** Rows recorded with origin `outside`. */
  recorded: number;
  /** The scan was incomplete: nothing decided, nothing recorded (the attempt is noted for status). */
  partial: boolean;
  /** Another scan committed after this one started: its view is stale, nothing was recorded. */
  superseded?: true;
}

/**
 * Plan and record, in one write transaction: one `outside` row per edit (no
 * text, `not-checked`, at `now`: when it was found), then the new snapshot and
 * the ledger id it accounts for (the rows just recorded included). An
 * incomplete scan only notes the attempt. `basis` (outsideScanBasis, read
 * before the walk): when another scan has committed since, nothing is
 * recorded (superseded). Throws on a database error.
 */
export function recordOutsideEdits(db: TomoDb, scan: MemoryScan, now: number, basis?: number): OutsideResult {
  return db.transaction(() => {
    // Two scans that overlap (the daemon's and a manual run's): only the one
    // that still starts from the current state commits; the other's view of
    // the disk may predate the first one's snapshot.
    if (basis !== undefined && outsideScanBasis(db) !== basis) return { baseline: false, recorded: 0, partial: false, superseded: true as const };
    const plan = planOutsideEdits(db, scan);
    if (!plan) {
      db.run(
        "INSERT INTO memory_outside_scan (one, at, ledger_id, tried_at, partial) VALUES (1, NULL, NULL, ?, 1) ON CONFLICT (one) DO UPDATE SET tried_at = excluded.tried_at, partial = 1",
        now,
      );
      return { baseline: false, recorded: 0, partial: true };
    }
    for (const e of plan.edits) {
      db.run(
        `INSERT INTO memory_writes (at, origin, tool, path, before_version, after_version, removed, added, truncated, verified)
         VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, 0, 'not-checked')`,
        now, OUTSIDE_ORIGIN, e.kind === "deleted" ? "delete" : "write", e.path, e.beforeVersion ?? null, e.afterVersion ?? null,
      );
    }
    db.run("DELETE FROM memory_file_versions");
    for (const [key, v] of plan.snapshot) db.run("INSERT INTO memory_file_versions (key, path, version) VALUES (?, ?, ?)", key, v.path, v.version);
    const ledgerId = Number(db.get<{ id: number | null }>("SELECT max(id) AS id FROM memory_writes")?.id ?? 0);
    db.run(
      `INSERT INTO memory_outside_scan (one, at, ledger_id, tried_at, partial, seq) VALUES (1, ?, ?, ?, 0, 1)
       ON CONFLICT (one) DO UPDATE SET at = excluded.at, ledger_id = excluded.ledger_id, tried_at = excluded.tried_at, partial = 0, seq = seq + 1`,
      now, ledgerId, now,
    );
    return { baseline: plan.baseline, recorded: plan.edits.length, partial: false };
  });
}
