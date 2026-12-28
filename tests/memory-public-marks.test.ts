import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openTomoDb, type TomoDb } from "../src/db/index.js";
import { onDiskOf, originKind, PublicMemoryMarks } from "../src/memory/public-marks.js";

// The web's only way to the memory loop's tables: line numbers, times, kinds
// of turn, lenses and statuses, never the text the tables hold, never a
// group or task's name, nothing about private/.
const SECRET = "SECRET-TEXT-NEVER-OUT";
const NOW = new Date(2026, 11, 14, 15, 0, 0);
const HOUR = 3_600_000;

let dir: string;
let dbPath: string;
let db: TomoDb;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tomo-public-marks-"));
  dbPath = join(dir, "tomo.db");
  db = openTomoDb(dbPath);
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function write(at: number, origin: string, path: string, added: string, opts: { toPath?: string; verified?: string } = {}) {
  db.run(
    "INSERT INTO memory_writes (at, origin, tool, path, to_path, removed, added, verified) VALUES (?, ?, 'memory_write', ?, ?, ?, ?, ?)",
    at, origin, path, opts.toPath ?? null, `${SECRET} removed`, added, opts.verified ?? "unverified",
  );
}
function check(path: string, lines: string | null, status = "open", lens = "temporal", createdAt = NOW.getTime() - HOUR) {
  db.run(
    `INSERT INTO memory_checks (created_at, write_ids, first_write_at, path, lines, lens, verdict, reason, evidence, status, resolution)
     VALUES (?, '[]', ?, ?, ?, ?, 'fail', ?, ?, ?, ?)`,
    createdAt, createdAt - HOUR, path, lines, lens, `${SECRET} reason`, `${SECRET} evidence`, status, `${SECRET} resolution`,
  );
}
const marks = () => new PublicMemoryMarks(dbPath, () => NOW);

describe("PublicMemoryMarks", () => {
  it("numbers the lines a recent write added, in the content given, with the kind of turn only", () => {
    const content = "---\ndescription: beans\n---\n# Coffee\n- Grinder: C40\n- Ratio 1:16\n- Kettle: Stagg\n";
    write(NOW.getTime() - HOUR, "group:telegram_group_-100123", "coffee.md", "- Grinder: C40  \n- Ratio 1:16");
    write(NOW.getTime() - 2 * HOUR, "task:s12", "coffee.md", "- Ratio 1:16\n- Kettle: Stagg\n- a line since removed");
    // Older than 7 days: not shown.
    write(NOW.getTime() - 8 * 24 * HOUR, "turn", "coffee.md", "# Coffee");
    const out = marks().file("coffee.md", content)!;
    expect(out.changed).toEqual([
      { from: 5, to: 6, at: NOW.getTime() - HOUR, origin: "group" },
      { from: 7, to: 7, at: NOW.getTime() - 2 * HOUR, origin: "task" },
    ]);
    expect(JSON.stringify(out)).not.toMatch(/telegram|s12|SECRET|Grinder/);
  });

  it("gives no number to a line found twice, or not found", () => {
    const content = "- same\n- same\n- once\n";
    write(NOW.getTime() - HOUR, "turn", "a.md", "- same\n- gone");
    expect(marks().file("a.md", content)!.changed).toEqual([]);
  });

  it("lists a file's findings still to be handled, with their lines when found, never the reason, evidence or quoted text", () => {
    const content = "# Coffee\n- Grinder: C40\n- Ratio 1:16\n";
    check("coffee.md", "- Grinder: C40\n- Ratio 1:16");
    check("coffee.md", "- not in the file any more", "waiting-owner", "evidence");
    check("coffee.md", "- Grinder: C40", "fixed");
    const out = marks().file("coffee.md", content)!;
    expect(out.checks).toEqual([
      { id: 1, lens: "temporal", verdict: "fail", status: "open", createdAt: NOW.getTime() - HOUR, from: 2, to: 3 },
      { id: 2, lens: "evidence", verdict: "fail", status: "waiting-owner", createdAt: NOW.getTime() - HOUR },
    ]);
    expect(JSON.stringify(out)).not.toContain(SECRET);
  });

  it("says nothing about private files: no marks, not listed, not counted", () => {
    write(NOW.getTime() - HOUR, "turn", "private/health.md", "- private line");
    write(NOW.getTime() - HOUR, "turn", "Private/x.md", "- private line");
    // A move out of private/ is not shown on its new public path either.
    write(NOW.getTime() - HOUR, "turn", "private/old.md", "- moved", { toPath: "moved.md" });
    check("private/health.md", "- private line");
    expect(marks().file("private/health.md", "- private line\n")).toBeUndefined();
    expect(marks().file("moved.md", "- moved\n")!.changed).toEqual([]);
    expect([...marks().overview()!.paths.keys()]).toEqual([]);
    expect(marks().checks()).toEqual({ checks: [], truncated: false });
    expect(marks().overview()?.loop).toEqual({ checked: 0, waiting: 0, open: 0, parked: 0, waitingOwner: 0, changedToday: 0, outside: 0 });
  });

  it("marks paths and counts the loop over public files", () => {
    write(NOW.getTime() - HOUR, "turn", "coffee.md", "- x", { verified: "verified" });
    write(NOW.getTime() - 20 * HOUR, "pass:2026-12-13", "travel.md", "- y");
    write(NOW.getTime() - 2 * HOUR, "outside", "notes.md", "");
    check("coffee.md", "- x");
    check("travel.md", null, "parked");
    db.run("INSERT INTO memory_runs (job, period, started_at, ended_at, outcome, checked) VALUES ('verify', '2026-12-14', ?, ?, 'done', 9)", NOW.getTime() - 12 * HOUR, NOW.getTime() - 11 * HOUR);
    const paths = marks().overview()!.paths;
    expect(paths.get("coffee.md")).toEqual({ changedAt: NOW.getTime() - HOUR, openChecks: 1 });
    expect(paths.get("travel.md")).toEqual({ changedAt: NOW.getTime() - 20 * HOUR, openChecks: 1 });
    expect(marks().overview()?.loop).toEqual({ lastRunAt: NOW.getTime() - 11 * HOUR, checked: 1, waiting: 1, open: 1, parked: 1, waitingOwner: 0, changedToday: 2, outside: 1 });
    expect(marks().checks()!.checks.map((c) => [c.path, c.status])).toEqual([["travel.md", "parked"], ["coffee.md", "open"]]);
  });

  it("has no marks without the database or its tables", () => {
    expect(new PublicMemoryMarks(join(dir, "none.db")).file("a.md", "x")).toBeUndefined();
    expect(new PublicMemoryMarks(join(dir, "none.db")).overview()).toBeUndefined();
  });

  it("follows a file through its moves: into private/ it is gone from every list and count, renamed it keeps its marks", () => {
    write(NOW.getTime() - 3 * HOUR, "turn", "health-notes.md", "- a symptom", { verified: "verified" });
    check("health-notes.md", "- a symptom");
    db.run("INSERT INTO memory_writes (at, origin, tool, path, to_path, verified) VALUES (?, 'turn', 'memory_move', 'health-notes.md', 'Private/health.md', 'unverified')", NOW.getTime() - HOUR / 2);
    write(NOW.getTime() - 3 * HOUR, "turn", "old-name.md", "- kept line");
    db.run("INSERT INTO memory_writes (at, origin, tool, path, to_path, verified) VALUES (?, 'turn', 'memory_move', 'old-name.md', 'new-name.md', 'unverified')", NOW.getTime() - 2 * HOUR);
    const o = marks().overview()!;
    expect([...o.paths.keys()]).toEqual(["new-name.md"]);
    expect(o.loop).toMatchObject({ checked: 0, open: 0 });
    expect(marks().checks()!.checks).toEqual([]);
    expect(marks().file("health-notes.md", "- a symptom\n")).toEqual({ changed: [], checks: [] });
    expect(marks().file("new-name.md", "- kept line\n")!.changed).toEqual([{ from: 1, to: 1, at: NOW.getTime() - 3 * HOUR, origin: "turn" }]);
    // A file recreated at the old name after the move is a new file: its own writes count.
    write(NOW.getTime() - HOUR / 4, "turn", "health-notes.md", "- fresh");
    expect(marks().overview()!.paths.get("health-notes.md")).toEqual({ changedAt: NOW.getTime() - HOUR / 4, openChecks: 0 });
  });

  it("drops paths no longer on disk, and names a file as the disk spells it", () => {
    write(NOW.getTime() - HOUR, "turn", "Notes.md", "- x");
    check("deleted.md", "- y");
    // A disk that ignores case has notes.md only: the ledger's Notes.md is it.
    const disk = onDiskOf(["notes.md"], true);
    const o = marks().overview(disk)!;
    expect([...o.paths.keys()]).toEqual(["notes.md"]);
    expect(o.loop.open).toBe(0);
    expect(marks().checks(disk)!.checks).toEqual([]);
    expect(marks().file("notes.md", "- x\n", disk)!.changed).toHaveLength(1);
  });

  it("never hands a deleted file's marks to one differing only in case, on a disk that tells case apart", () => {
    check("Notes.md", "- y");
    expect(marks().checks(onDiskOf(["notes.md"], false))!.checks).toEqual([]);
  });

  it("never says private rows fill its limits: no partial flag comes from the tables", () => {
    db.transaction(() => { for (let i = 0; i < 5001; i++) check(`private/p${i}.md`, null); });
    expect(marks().overview()!.loop).toEqual({ checked: 0, waiting: 0, open: 0, parked: 0, waitingOwner: 0, changedToday: 0, outside: 0 });
    expect(marks().checks()).toEqual({ checks: [], truncated: false });
  });

  it("keeps two files that differ only in case apart on a disk that tells them apart", () => {
    write(NOW.getTime() - HOUR, "turn", "Notes.md", "- same line");
    const disk = onDiskOf(["Notes.md", "notes.md"], false);
    expect([...marks().overview(disk)!.paths.keys()]).toEqual(["Notes.md"]);
    expect(marks().file("notes.md", "- same line\n", disk)!.changed).toEqual([]);
    expect(marks().file("Notes.md", "- same line\n", disk)!.changed).toHaveLength(1);
  });

  it("follows a rename that only changes case, then a move into private/: the old finding never comes back", () => {
    check("Notes.md", "- a");
    db.run("INSERT INTO memory_writes (at, origin, tool, path, to_path) VALUES (?, 'turn', 'memory_move', 'Notes.md', 'notes.md')", NOW.getTime() - HOUR / 2);
    db.run("INSERT INTO memory_writes (at, origin, tool, path, to_path) VALUES (?, 'turn', 'memory_move', 'notes.md', 'private/notes.md')", NOW.getTime() - HOUR / 3);
    // A new public notes.md exists now.
    const disk = onDiskOf(["notes.md"], false);
    expect(marks().checks(disk)!.checks).toEqual([]);
    expect(marks().overview(disk)!.loop.open).toBe(0);
  });

  it("on the core, leaves out a finding on a line it withholds (a link into private/), or one whose lines retention dropped", () => {
    check("MEMORY.md", "- [Health](private/health.md) diagnosis");
    check("MEMORY.md", null);
    check("MEMORY.md", "- likes tea");
    write(NOW.getTime() - HOUR, "turn", "a.md", "");
    db.run("UPDATE memory_writes SET added = NULL");
    const out = marks().file("MEMORY.md", "# Core\n- likes tea\n")!;
    expect(out.checks.map((c) => c.from)).toEqual([2]);
    expect(marks().overview()!.loop.open).toBe(1);
    // A write whose text retention dropped still marks its file, with no lines.
    expect(marks().file("a.md", "x")!.changed).toEqual([]);
    expect(marks().overview()!.paths.get("a.md")).toEqual({ changedAt: NOW.getTime() - HOUR, openChecks: 0 });
  });

  it("leaves out what a same-millisecond move, or a move of a name differing only in case, makes uncertain", () => {
    // A finding and a move of its file in the same millisecond (into private/ here, then a new public file at the old name): which came first cannot be told.
    db.run(`INSERT INTO memory_checks (created_at, write_ids, first_write_at, path, lines, lens, verdict, reason, status) VALUES (?, '[]', ?, 'a.md', '- x', 'temporal', 'fail', 'r', 'open')`, NOW.getTime() - HOUR, NOW.getTime() - HOUR);
    db.run("INSERT INTO memory_writes (at, origin, tool, path, to_path) VALUES (?, 'turn', 'memory_move', 'a.md', 'private/a.md')", NOW.getTime() - HOUR);
    expect(marks().checks(onDiskOf(["a.md"], false))!.checks).toEqual([]);
    db.run("UPDATE memory_writes SET to_path = 'archive.md' WHERE to_path = 'private/a.md'");
    expect(marks().checks(onDiskOf(["a.md", "archive.md"], false))!.checks).toEqual([]);
    // On a disk that tells case apart: notes.md moved to other.md says nothing about Notes.md, so Notes.md's finding is not moved there.
    check("Notes.md", "- y");
    db.run("INSERT INTO memory_writes (at, origin, tool, path, to_path) VALUES (?, 'turn', 'memory_move', 'notes.md', 'other.md')", NOW.getTime() - HOUR / 2);
    expect(marks().checks(onDiskOf(["Notes.md", "other.md"], false))!.checks).toEqual([]);
  });

  // An insert of 50 001 rows and two reads of as many: MOVES_MAX is fixed in the module, so the cut is not
  // reached with fewer. About 0.3 s alone; on a loaded machine that real work can pass the default 5 s.
  it("with more moves than it reads, leaves out a finding no newer than the oldest move it read", { timeout: 30_000 }, () => {
    // 50 001 moves elsewhere, one a millisecond, the second oldest at the finding's own time: the oldest is not read.
    // Older than the 7 days of changes shown, so the moves are read as moves only, never again as recent writes.
    const start = NOW.getTime() - 8 * 24 * HOUR;
    // One statement, not 50 001 calls into SQLite.
    db.run(
      `WITH RECURSIVE seq(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM seq WHERE i < 50000)
       INSERT INTO memory_writes (at, origin, tool, path, to_path, removed, added, verified)
       SELECT ? + i, 'turn', 'memory_write', 'm/' || i || '.md', 'n/' || i || '.md', ?, '', 'unverified' FROM seq`,
      start, `${SECRET} removed`,
    );
    check("a.md", "- a line", "open", "temporal", start + 1);
    expect(marks().checks()?.checks).toEqual([]);
    db.run("DELETE FROM memory_writes WHERE at = ?", start);
    expect(marks().checks()?.checks.map((c) => c.path)).toEqual(["a.md"]);
  });

  it("shows no change for a move into private/", () => {
    write(NOW.getTime() - HOUR, "turn", "a.md", "", { toPath: "private/a.md" });
    write(NOW.getTime() - HOUR, "turn", "b.md", "- b");
    expect([...marks().overview()!.paths.keys()]).toEqual(["b.md"]);
  });

  it("reads no findings without the checks table", () => {
    write(NOW.getTime() - HOUR, "turn", "b.md", "- b");
    db.exec("DROP TABLE memory_checks");
    expect(marks().checks()).toEqual({ checks: [], truncated: false });
    expect([...marks().overview()!.paths]).toEqual([["b.md", { openChecks: 0, changedAt: NOW.getTime() - HOUR }]]);
  });

  it("gives no span to a finding whose lines are longer than it reads, and no last run without the runs table", () => {
    const long = `- ${"x".repeat(9000)}`;
    check("a.md", long);
    check("a.md", "- short");
    db.exec("DROP TABLE memory_runs");
    const out = marks().file("a.md", `${long}\n- short\n`)!;
    expect(out.checks.map(({ id: _id, createdAt: _at, ...rest }) => rest)).toEqual([
      { lens: "temporal", verdict: "fail", status: "open" },
      { lens: "temporal", verdict: "fail", status: "open", from: 2, to: 2 },
    ]);
    expect(marks().overview()?.loop).not.toHaveProperty("lastRunAt");
  });

  it("reduces an origin to its kind", () => {
    expect(["turn", "auto", "outside", "pass:2026-12-13", "upkeep:2026-W50", "group:imessage_any_x", "task:s9", "weird"].map(originKind))
      .toEqual(["turn", "auto", "outside", "pass", "upkeep", "group", "task", "other"]);
  });

  it("returns no string a table holds as text: every string is a path, a lens, a verdict, a status or a kind", () => {
    const content = "- a\n- b\n";
    write(NOW.getTime() - HOUR, "group:secret-group", "a.md", "- a");
    check("a.md", "- b");
    const strings: string[] = [];
    const walk = (v: unknown) => { if (typeof v === "string") strings.push(v); else if (v && typeof v === "object") Object.values(v).forEach(walk); };
    walk([marks().file("a.md", content), [...marks().overview()!.paths], marks().checks(), marks().overview()?.loop]);
    for (const s of strings) expect(s).toMatch(/^(?:a\.md|temporal|evidence|preservation|placement|other|fail|hold|open|parked|waiting-owner|turn|pass|upkeep|group|task|outside)$/);
  });
});
