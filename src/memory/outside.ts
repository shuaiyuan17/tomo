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
// Not a file watcher: one scan a night, the same walk memory_list does (no
// links, no people registry, no attachments), cores and journal/ included.
// A scan that could not see everything (it ran out of time, a folder could
// not be read) records nothing: unreadable is not empty. A file that could
// not be read keeps its last known version.
//
// FIRST RUN: with no baseline yet (memory_outside_scan empty: a new install,
// or one upgraded to this version) the scan only records what it sees. An
// existing install's files are never reported as outside edits all at once.
//
// PRIVATE: paths and versions only, in tomo.db; the log gets counts.
import { realpathSync } from "node:fs";
import type { TomoDb } from "../db/index.js";
import { foldPath } from "../agent/permission-paths.js";
import { collectMemoryFiles } from "../workspace/memory-index.js";
import { OUTSIDE_ORIGIN } from "./origin.js";

/** How long the nightly scan may walk the memory folder (it reads every file once). */
export const OUTSIDE_SCAN_BUDGET_MS = 10_000;

/** One memory file as the scan saw it. `version` undefined: it exists but could not be read. */
export interface ScannedFile {
  path: string;
  version?: string;
  bytes: number;
}

export interface MemoryScan {
  files: ScannedFile[];
  /** Everything was walked: no time-out, no unreadable folder. */
  complete: boolean;
  /** When the walk started: a tool write at or after it may not be in what was read. */
  startedAt: number;
}

/** Walk the memory folder (the owner's whole reach: private/, groups/, journal/ and the cores). Throws when the folder cannot be resolved. */
export function scanMemoryFiles(memoryDir: string, now: number, budgetMs = OUTSIDE_SCAN_BUDGET_MS): MemoryScan {
  const root = realpathSync(memoryDir);
  const { entries, truncated, unreadableDirs } = collectMemoryFiles({
    memoryDir: root, excludePrivate: false, includeUnlisted: true, includeCores: true, reportUnreadable: true,
    maxFiles: Number.POSITIVE_INFINITY, budgetMs,
  });
  return {
    files: entries.map((e) => ({ path: e.path, bytes: e.bytes, ...(e.unreadable ? {} : { version: e.version }) })),
    complete: !truncated && unreadableDirs.length === 0,
    startedAt: now,
  };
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

/**
 * What the scan shows, against the last snapshot carried forward through the
 * ledger's writes since. Reads only. Undefined when the scan was incomplete
 * (nothing is decided on a partial view).
 */
export function planOutsideEdits(db: TomoDb, scan: MemoryScan): OutsidePlan | undefined {
  if (!scan.complete) return undefined;
  const state = db.get<{ ledger_id: number }>("SELECT ledger_id FROM memory_outside_scan WHERE one = 1");
  const maxId = Number(db.get<{ id: number | null }>("SELECT max(id) AS id FROM memory_writes")?.id ?? 0);
  const disk = new Map<string, ScannedFile>();
  for (const f of scan.files) disk.set(memoryFileKey(f.path), f);
  if (!state) {
    const snapshot = new Map<string, { path: string; version: string }>();
    for (const [key, f] of disk) if (f.version !== undefined) snapshot.set(key, { path: f.path, version: f.version });
    return { baseline: true, edits: [], snapshot, ledgerId: maxId };
  }
  // The last snapshot, then every write the ledger recorded since, in order.
  const expected = new Map<string, { path: string; version: string | null }>();
  for (const r of db.all<{ key: string; path: string; version: string }>("SELECT key, path, version FROM memory_file_versions")) {
    expected.set(String(r.key), { path: String(r.path), version: String(r.version) });
  }
  /** Keys a tool wrote while the scan was reading: what was read may predate the write. */
  const inFlight = new Set<string>();
  const rows = db.all<{ at: number; origin: string; tool: string; path: string; to_path: string | null; after_version: string | null }>(
    "SELECT at, origin, tool, path, to_path, after_version FROM memory_writes WHERE id > ? ORDER BY id", Number(state.ledger_id),
  );
  for (const r of rows) {
    const from = memoryFileKey(String(r.path));
    const late = Number(r.at) >= scan.startedAt && r.origin !== OUTSIDE_ORIGIN;
    if (r.tool === "move") {
      expected.set(from, { path: String(r.path), version: null });
      if (r.to_path !== null) {
        const to = memoryFileKey(String(r.to_path));
        expected.set(to, { path: String(r.to_path), version: r.after_version === null ? null : String(r.after_version) });
        if (late) inFlight.add(to);
      }
    } else if (r.tool === "delete") {
      expected.set(from, { path: String(r.path), version: null });
    } else {
      expected.set(from, { path: String(r.path), version: r.after_version === null ? null : String(r.after_version) });
    }
    if (late) inFlight.add(from);
  }
  const edits: OutsideEdit[] = [];
  const snapshot = new Map<string, { path: string; version: string }>();
  const keys = new Set([...disk.keys(), ...expected.keys()]);
  for (const key of [...keys].sort()) {
    const seen = disk.get(key);
    const want = expected.get(key);
    const wantVersion = want?.version ?? null;
    if (inFlight.has(key) || (seen !== undefined && seen.version === undefined)) {
      // Not settled tonight: a tool wrote it during the scan, or it could not
      // be read. What the ledger says stands; the next scan looks again.
      if (wantVersion !== null) snapshot.set(key, { path: want!.path, version: wantVersion });
      continue;
    }
    if (seen === undefined) {
      if (wantVersion !== null) edits.push({ path: want!.path, kind: "deleted", beforeVersion: wantVersion });
      continue;
    }
    const version = seen.version!;
    snapshot.set(key, { path: seen.path, version });
    if (wantVersion === null) edits.push({ path: seen.path, kind: "created", afterVersion: version });
    else if (wantVersion !== version) edits.push({ path: seen.path, kind: "changed", beforeVersion: wantVersion, afterVersion: version });
  }
  return { baseline: false, edits, snapshot, ledgerId: maxId };
}

export interface OutsideResult {
  /** The scan only took the first baseline. */
  baseline: boolean;
  /** Rows recorded with origin `outside`. */
  recorded: number;
  /** The scan was incomplete: nothing decided, nothing recorded. */
  partial: boolean;
}

/**
 * Plan and record, in one write transaction: one `outside` row per edit (no
 * text, `not-checked`), then the new snapshot and the ledger id it accounts
 * for (the rows just recorded included). Throws on a database error.
 */
export function recordOutsideEdits(db: TomoDb, scan: MemoryScan, now: number): OutsideResult {
  return db.transaction(() => {
    const plan = planOutsideEdits(db, scan);
    if (!plan) return { baseline: false, recorded: 0, partial: true };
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
      "INSERT INTO memory_outside_scan (one, at, ledger_id) VALUES (1, ?, ?) ON CONFLICT (one) DO UPDATE SET at = excluded.at, ledger_id = excluded.ledger_id",
      now, ledgerId,
    );
    return { baseline: plan.baseline, recorded: plan.edits.length, partial: false };
  });
}
