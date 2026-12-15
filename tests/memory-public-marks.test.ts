import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openTomoDb, type TomoDb } from "../src/db/index.js";
import { originKind, PublicMemoryMarks } from "../src/memory/public-marks.js";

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
function check(path: string, lines: string | null, status = "open", lens = "temporal") {
  db.run(
    `INSERT INTO memory_checks (created_at, write_ids, first_write_at, path, lines, lens, verdict, reason, evidence, status, resolution)
     VALUES (?, '[]', ?, ?, ?, ?, 'fail', ?, ?, ?, ?)`,
    NOW.getTime() - HOUR, NOW.getTime() - 2 * HOUR, path, lines, lens, `${SECRET} reason`, `${SECRET} evidence`, status, `${SECRET} resolution`,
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
    expect([...marks().paths()!.keys()]).toEqual([]);
    expect(marks().checks()).toEqual({ checks: [], truncated: false });
    expect(marks().loop()).toEqual({ checked: 0, waiting: 0, open: 0, parked: 0, waitingOwner: 0, changedToday: 0, outside: 0 });
  });

  it("marks paths and counts the loop over public files", () => {
    write(NOW.getTime() - HOUR, "turn", "coffee.md", "- x", { verified: "verified" });
    write(NOW.getTime() - 20 * HOUR, "pass:2026-12-13", "travel.md", "- y");
    write(NOW.getTime() - 2 * HOUR, "outside", "notes.md", "");
    check("coffee.md", "- x");
    check("travel.md", null, "parked");
    db.run("INSERT INTO memory_runs (job, period, started_at, ended_at, outcome, checked) VALUES ('verify', '2026-12-14', ?, ?, 'done', 9)", NOW.getTime() - 12 * HOUR, NOW.getTime() - 11 * HOUR);
    const paths = marks().paths()!;
    expect(paths.get("coffee.md")).toEqual({ changedAt: NOW.getTime() - HOUR, openChecks: 1 });
    expect(paths.get("travel.md")).toEqual({ changedAt: NOW.getTime() - 20 * HOUR, openChecks: 1 });
    expect(marks().loop()).toEqual({ lastRunAt: NOW.getTime() - 11 * HOUR, checked: 1, waiting: 1, open: 1, parked: 1, waitingOwner: 0, changedToday: 2, outside: 1 });
    expect(marks().checks()!.checks.map((c) => [c.path, c.status])).toEqual([["travel.md", "parked"], ["coffee.md", "open"]]);
  });

  it("has no marks without the database or its tables", () => {
    expect(new PublicMemoryMarks(join(dir, "none.db")).file("a.md", "x")).toBeUndefined();
    expect(new PublicMemoryMarks(join(dir, "none.db")).loop()).toBeUndefined();
  });

  it("reduces an origin to its kind", () => {
    expect(["turn", "outside", "pass:2026-12-13", "upkeep:2026-W50", "group:imessage_any_x", "task:s9", "weird"].map(originKind))
      .toEqual(["turn", "outside", "pass", "upkeep", "group", "task", "other"]);
  });

  it("returns no string a table holds as text: every string is a path, a lens, a verdict, a status or a kind", () => {
    const content = "- a\n- b\n";
    write(NOW.getTime() - HOUR, "group:secret-group", "a.md", "- a");
    check("a.md", "- b");
    const strings: string[] = [];
    const walk = (v: unknown) => { if (typeof v === "string") strings.push(v); else if (v && typeof v === "object") Object.values(v).forEach(walk); };
    walk([marks().file("a.md", content), [...marks().paths()!], marks().checks(), marks().loop()]);
    for (const s of strings) expect(s).toMatch(/^(?:a\.md|temporal|evidence|preservation|placement|other|fail|hold|open|parked|waiting-owner|turn|pass|upkeep|group|task|outside)$/);
  });
});
