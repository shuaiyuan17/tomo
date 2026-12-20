import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// The memory loop's queries on tables that only grow (memory_writes and
// memory_checks keep every row; only the text goes): each must answer as the
// straightforward version did, and must use its index (migration 9) instead
// of scanning the table. The plans are read from the SQL the code actually
// runs, captured from the connection.
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "tomo-test-memory-checks-sql-")));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

const { openTomoDb } = await import("../src/db/index.js");
const { attributeCorrection, correctionLines, correctionSummary, insertMemoryChecks, OVERLAP_MIN_CHARS, pruneMemoryCheckText } = await import("../src/memory/checks.js");
const { hasVerifyRows } = await import("../src/memory/verify-input.js");
const { OUTSIDE_ORIGIN } = await import("../src/memory/origin.js");

type TomoDb = ReturnType<typeof openTomoDb>;

const DAY = 24 * 60 * 60 * 1000;
let db: TomoDb;
beforeEach(() => {
  db = openTomoDb(join(ROOT, `c-${Math.random().toString(36).slice(2)}`, "tomo.db"));
});
afterEach(() => db.close());

/** A seeded PRNG, so a failure reproduces. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const LINES = [
  "- Dentist appointment on 2026-12-20.",
  "- Dentist appointment on 2026-12-21.",
  "- Lives in Oakland since 2019.",
  "- Lives in Berkeley since 2019.",
  "City: Boston",
  "City: Austin",
  "- Flosses daily, mostly in the evening.",
];
const PATHS = ["a.md", "b.md", "private/c.md", "d.md"];

/** checks.ts's correctionOverlap (not exported), restated. */
function overlap(a: string, b: string): boolean {
  const left = correctionLines(a);
  const right = correctionLines(b);
  const short = (l: string) => l.length < OVERLAP_MIN_CHARS;
  return left.some((x) => right.some((y) => (short(x) || short(y) ? x === y : x.includes(y) || y.includes(x))));
}

/** The straightforward attribution, as the reference: every earlier row read, the path followed in JS. */
function referenceAttribution(id: number): number | undefined {
  const c = db.get<{ path: string; to_path: string | null; removed: string | null }>("SELECT path, to_path, removed FROM memory_writes WHERE id = ?", id);
  if (!c || !c.removed || correctionLines(c.removed).length === 0) return undefined;
  const paths = new Set([c.to_path ?? c.path]);
  for (const w of db.all<{ id: number; origin: string; tool: string; path: string; to_path: string | null; added: string | null }>(
    "SELECT id, origin, tool, path, to_path, added FROM memory_writes WHERE id < ? ORDER BY id DESC", id,
  )) {
    if (w.tool === "move") {
      if (w.to_path !== null && paths.has(w.to_path)) paths.add(w.path);
      continue;
    }
    if (!paths.has(w.path) || w.added === null || w.origin === OUTSIDE_ORIGIN) continue;
    if (overlap(c.removed, w.added)) return Number(w.id);
  }
  return undefined;
}

/** A random ledger: writes, moves, outside edits and pruned text across a few files. */
function seedLedger(seed: number, n: number): void {
  const r = rng(seed);
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)];
  db.transaction(() => {
    for (let i = 0; i < n; i++) {
      const roll = r();
      const path = pick(PATHS);
      if (roll < 0.08) {
        db.run("INSERT INTO memory_writes (at, origin, tool, path, to_path, verified) VALUES (?, 'turn', 'move', ?, ?, 'verified')", i, path, pick(PATHS.filter((p) => p !== path)));
        continue;
      }
      const origin = roll < 0.15 ? OUTSIDE_ORIGIN : pick(["turn", "pass:2026-12-01", "upkeep:2026-W49", "task:t1"]);
      const added = r() < 0.2 ? null : r() < 0.3 ? "- unrelated filler line that matches nothing" : pick(LINES);
      const removed = r() < 0.5 ? "" : pick(LINES);
      db.run(
        "INSERT INTO memory_writes (at, origin, tool, path, removed, added, verified) VALUES (?, ?, ?, ?, ?, ?, ?)",
        i, origin, pick(["write", "str_replace", "append", "delete"]), path, removed, added, pick(["verified", "unverified", "not-checked"]),
      );
    }
  });
}

/** Every SQL string the connection prepared while `fn` ran. */
function capture(fn: () => void): string[] {
  const seen: string[] = [];
  const spies = (["all", "get", "run"] as const).map((m) => {
    const orig = db[m].bind(db) as (sql: string, ...p: never[]) => unknown;
    return vi.spyOn(db, m).mockImplementation(((sql: string, ...p: never[]) => {
      seen.push(sql);
      return orig(sql, ...p);
    }) as never);
  });
  try { fn(); } finally { for (const s of spies) s.mockRestore(); }
  return seen;
}

/** The query plan of `sql`, with every parameter bound to a placeholder value of the right kind. */
function plan(sql: string): string {
  const params = [...sql.matchAll(/\?/g)].map(() => 0);
  return db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...params).map((r) => r.detail).join(" | ");
}

describe("correction attribution", () => {
  it("attributes every row exactly as the full read did, across pages, moves, outside edits and pruned text", () => {
    for (const seed of [1, 2, 3, 4, 5]) {
      db.run("DELETE FROM memory_writes");
      seedLedger(seed, 400);
      const ids = db.all<{ id: number }>("SELECT id FROM memory_writes ORDER BY id").map((x) => Number(x.id));
      const expected = ids.map(referenceAttribution);
      const got = db.transaction(() => ids.map((id) => attributeCorrection(db, id)));
      expect(got).toEqual(expected);
      // The random ledger did exercise both answers.
      expect(got.some((x) => x !== undefined)).toBe(true);
      expect(got.some((x) => x === undefined)).toBe(true);
    }
  });

  it("follows a move only from the move back: a write to the old path after the move is not the source", () => {
    const line = "- Dentist appointment on 2026-12-20.";
    const ins = (tool: string, path: string, opts: { to?: string; added?: string; removed?: string } = {}) => {
      db.run("INSERT INTO memory_writes (at, origin, tool, path, to_path, removed, added) VALUES (0, 'turn', ?, ?, ?, ?, ?)", tool, path, opts.to ?? null, opts.removed ?? null, opts.added ?? null);
      return Number(db.get<{ id: number }>("SELECT last_insert_rowid() AS id")!.id);
    };
    const source = ins("write", "old.md", { added: line });
    // More than a page of unrelated history on the file, so the walk pages.
    for (let i = 0; i < 120; i++) ins("append", "old.md", { added: `- filler line number ${i} of the notes` });
    ins("move", "old.md", { to: "new.md" });
    ins("write", "old.md", { added: line }); // a new file at the old path, after the move
    const c = ins("str_replace", "new.md", { removed: line, added: "- Dentist appointment on 2026-12-21." });
    expect(attributeCorrection(db, c)).toBe(source);
    expect(referenceAttribution(c)).toBe(source);
  });

  it("reads one file's history by index, never the whole ledger", () => {
    seedLedger(7, 60);
    db.run("INSERT INTO memory_writes (at, origin, tool, path, removed, added) VALUES (0, 'turn', 'str_replace', 'a.md', ?, 'x')", LINES[0]);
    const id = Number(db.get<{ id: number }>("SELECT max(id) AS id FROM memory_writes")!.id);
    const sqls = capture(() => attributeCorrection(db, id)).filter((s) => /FROM memory_writes\s+WHERE id < \?/.test(s));
    expect(sqls.length).toBeGreaterThan(0);
    for (const sql of sqls) {
      const p = plan(sql);
      expect(p).toContain("USING INDEX memory_writes_path");
      expect(p).toContain("USING INDEX memory_writes_to_path");
      expect(p).not.toMatch(/SCAN memory_writes/);
    }
  });
});

describe("correction summary", () => {
  /** The straightforward summary, as the reference: one findings scan per correction. */
  function referenceSummary(since: number) {
    const out = { total: 0, passed: 0, flagged: 0, neverSeen: 0, byOrigin: {} as Record<string, number> };
    for (const c of db.all<{ at: number; path: string; to_path: string | null; removed: string | null; corrects_write: number | null }>(
      "SELECT at, path, to_path, removed, corrects_write FROM memory_writes WHERE correction = 1 AND at >= ? ORDER BY id", since,
    )) {
      out.total++;
      const s = c.corrects_write === null ? undefined : db.get<{ id: number; origin: string; verified: string }>("SELECT id, origin, verified FROM memory_writes WHERE id = ?", c.corrects_write);
      const kind = s ? s.origin.split(":")[0] : "unknown";
      out.byOrigin[kind] = (out.byOrigin[kind] ?? 0) + 1;
      const onSource = s !== undefined && Number(db.get<{ n: number }>("SELECT count(*) AS n FROM memory_checks, json_each(memory_checks.write_ids) AS w WHERE w.value = ?", s.id)!.n) > 0;
      const rechecked = c.removed !== null && db.all<{ lines: string }>(
        "SELECT lines FROM memory_checks WHERE kind = 'recheck' AND path = ? AND created_at < ? AND lines IS NOT NULL", c.to_path ?? c.path, c.at,
      ).some((f) => overlap(f.lines, c.removed!));
      if (onSource || rechecked) out.flagged++;
      else if (s?.verified === "verified") out.passed++;
      else out.neverSeen++;
    }
    return out;
  }

  it("counts as the per-correction scans did: shared sources, sources with and without findings, re-check findings", () => {
    for (const seed of [11, 12, 13]) {
      db.run("DELETE FROM memory_writes");
      db.run("DELETE FROM memory_checks");
      seedLedger(seed, 300);
      const ids = db.all<{ id: number }>("SELECT id FROM memory_writes ORDER BY id").map((x) => Number(x.id));
      const r = rng(seed);
      db.transaction(() => {
        for (const id of ids) if (r() < 0.3) attributeCorrection(db, id);
        // Findings on random writes (some on sources), and re-check findings quoting random lines.
        for (let i = 0; i < 40; i++) {
          const w = ids[Math.floor(r() * ids.length)];
          insertMemoryChecks(db, null, 500, [{ writeIds: [w, ids[Math.floor(r() * ids.length)]], firstWriteAt: 0, path: PATHS[i % PATHS.length], lens: "evidence", verdict: "hold", reason: "r" }]);
          insertMemoryChecks(db, null, Math.floor(r() * 400), [{ kind: "recheck", writeIds: [], firstWriteAt: 0, path: PATHS[i % PATHS.length], lens: "temporal", verdict: "hold", reason: "r", lines: LINES[i % LINES.length] }]);
        }
      });
      const expected = referenceSummary(0);
      expect(expected.total).toBeGreaterThan(10);
      expect(expected.flagged).toBeGreaterThan(0);
      expect(correctionSummary(db, 0)).toEqual(expected);
      expect(correctionSummary(db, 200)).toEqual(referenceSummary(200));
    }
  });

  it("reads the findings once for all corrections, and the re-check findings by index", () => {
    seedLedger(21, 200);
    db.run("UPDATE memory_writes SET correction = 1, corrects_write = id - 1 WHERE id % 5 = 0");
    const sqls = capture(() => correctionSummary(db, 0));
    expect(sqls.filter((s) => s.includes("json_each(memory_checks.write_ids)"))).toHaveLength(1);
    const recheck = sqls.filter((s) => s.includes("kind = 'recheck'"));
    expect(recheck.length).toBeGreaterThan(0);
    for (const sql of new Set(recheck)) expect(plan(sql)).toContain("USING INDEX memory_checks_recheck");
  });
});

describe("pruning a finding's text", () => {
  it("uses the text index (migration 9), and still empties every text column", () => {
    const sqls = capture(() => pruneMemoryCheckText(db, Date.now())).filter((s) => s.startsWith("UPDATE memory_checks"));
    expect(sqls).toHaveLength(1);
    expect(plan(sqls[0])).toContain("USING INDEX memory_checks_text");
    expect(plan(sqls[0])).not.toMatch(/SCAN memory_checks/);
    expect(db.all("SELECT name FROM sqlite_schema WHERE type = 'index' AND name = 'memory_checks_first_write'")).toEqual([]);

    const now = 100 * DAY;
    const [a, b, c] = insertMemoryChecks(db, null, 0, [
      { writeIds: [1], firstWriteAt: 0, path: "a.md", lens: "evidence", verdict: "hold", reason: "r", lines: "l", evidence: "e" },
      { writeIds: [2], firstWriteAt: 0, path: "a.md", lens: "evidence", verdict: "hold", reason: "r" },
      { writeIds: [3], firstWriteAt: now, path: "a.md", lens: "evidence", verdict: "hold", reason: "r" },
    ]);
    // Text with no reason (not something the check writes, but it must still go).
    db.run("UPDATE memory_checks SET reason = NULL, resolution = 'note' WHERE id = ?", b);
    expect(pruneMemoryCheckText(db, now)).toBe(2);
    const rows = db.all<{ id: number; lines: string | null; reason: string | null; evidence: string | null; resolution: string | null }>("SELECT id, lines, reason, evidence, resolution FROM memory_checks ORDER BY id");
    expect(rows).toEqual([
      { id: a, lines: null, reason: null, evidence: null, resolution: null },
      { id: b, lines: null, reason: null, evidence: null, resolution: null },
      { id: c, lines: null, reason: "r", evidence: null, resolution: null },
    ]);
    expect(pruneMemoryCheckText(db, now)).toBe(0);
  });
});

describe("the claim's existence check", () => {
  it("reads no row text, by the unverified index", () => {
    const sqls = capture(() => hasVerifyRows(db, Date.now()));
    expect(sqls).toHaveLength(1);
    expect(sqls[0]).not.toMatch(/removed|added/);
    expect(sqls[0]).toMatch(/LIMIT 1/);
    expect(plan(sqls[0])).toContain("USING INDEX memory_writes_unverified");
  });
});
