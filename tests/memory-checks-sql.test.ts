import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// The memory loop's queries on tables that only grow (memory_writes and
// memory_checks keep every row; only the text goes): each must use its index
// (migration 9) instead of scanning the table. The plans are read from the SQL the code actually
// runs, captured from the connection.
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "tomo-test-memory-checks-sql-")));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

const { openTomoDb } = await import("../src/db/index.js");
const { insertMemoryChecks, pruneMemoryCheckText } = await import("../src/memory/checks.js");
const { hasVerifyRows } = await import("../src/memory/verify-input.js");

type TomoDb = ReturnType<typeof openTomoDb>;

const DAY = 24 * 60 * 60 * 1000;
let db: TomoDb;
beforeEach(() => {
  db = openTomoDb(join(ROOT, `c-${Math.random().toString(36).slice(2)}`, "tomo.db"));
});
afterEach(() => db.close());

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
