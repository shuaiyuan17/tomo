import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// The memory write ledger (stage 1 of the memory-loop design, §3 and §6):
// one row per write, a failure that never fails the write, the run record,
// and `tomo memory status`.
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "tomo-test-memory-ledger-")));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

const { MemoryStore } = await import("../src/memory/store.js");
const { MemoryLedger, lineDiff, capLines, countMissedWrites, pruneMemoryLedgerText, MEMORY_LEDGER_TEXT_MAX_BYTES, MEMORY_LEDGER_TEXT_DAYS } = await import("../src/memory/ledger.js");
const { MemoryRuns, decisiveRun, readMemoryRuns, SKIP_FORCED_COMPACTION } = await import("../src/memory/runs.js");
const { noteDailyRollupWithoutPass } = await import("../src/memory/missed-pass.js");
const { isOwnerAudienceNote } = await import("../src/tomo-event.js");
const { memoryStatusReport } = await import("../src/memory/status.js");
const { memoryStatusRefusal } = await import("../src/cli/memory.js");
const { openTomoDb, closeSharedTomoDbs } = await import("../src/db/index.js");
const { memoryVersion } = await import("../src/workspace/memory-index.js");
const { TurnAudienceRegistry } = await import("../src/agent/audience.js");
const { TurnScope } = await import("../src/agent/turn-scope.js");
const { compactedDays } = await import("../src/agent/force-compactor.js");
const { log } = await import("../src/logger.js");
const { MEMORY_HISTORY_DAYS } = await import("../src/memory/history.js");

const OWNER = { privateBarred: false, canWrite: true, canWriteCore: true, origin: "turn" };
const DAY = 24 * 60 * 60 * 1000;

let dir: string;
let mem: string;
let hist: string;
let dbPath: string;
let missedPath: string;
let now: number;
beforeEach(() => {
  closeSharedTomoDbs();
  dir = join(ROOT, `c-${Math.random().toString(36).slice(2)}`);
  mem = join(dir, "workspace", "memory");
  hist = join(dir, "data", "memory-history");
  dbPath = join(dir, "data", "tomo.db");
  missedPath = join(dir, "data", "memory-ledger-missed.jsonl");
  mkdirSync(mem, { recursive: true });
  now = new Date(2026, 11, 14, 12, 0, 0).getTime();
  vi.mocked(log.warn).mockClear();
});

function store(ledger: { record(w: never): void } = new MemoryLedger({ dbPath, missedPath })) {
  return new MemoryStore({ memoryDir: mem, historyDir: hist, now: () => now, ledger });
}

type Row = { id: number; at: number; origin: string; tool: string; path: string; to_path: string | null; before_version: string | null; after_version: string | null; removed: string | null; added: string | null; truncated: number; kept: string | null; verified: string };
function rows(): Row[] {
  if (!existsSync(dbPath)) return [];
  const db = openTomoDb(dbPath, { readOnly: true });
  try { return db.all<Row>("SELECT * FROM memory_writes ORDER BY id"); } finally { db.close(); }
}
const topic = (body: string) => `---\ndescription: T.\n---\n${body}`;
const v = (rel: string) => memoryVersion(readFileSync(join(mem, rel)));

describe("the ledger records one row per write, for every write tool", () => {
  it("write (new and replace), str_replace, append, move, delete: tool, paths, versions, diff, kept copy", () => {
    const s = store();
    s.writeFile(OWNER, "a.md", topic("- one\n- two\n"), "new");
    const v1 = v("a.md");
    s.writeFile(OWNER, "a.md", topic("- one\n- three\n"), v1);
    const v2 = v("a.md");
    s.strReplace(OWNER, "a.md", "- three", "- THREE");
    const v3 = v("a.md");
    s.append(OWNER, "a.md", "- four");
    const v4 = v("a.md");
    s.move(OWNER, "a.md", "archive/a.md");
    s.delete(OWNER, "archive/a.md", v4);

    const r = rows();
    expect(r.map((x) => x.tool)).toEqual(["write", "write", "str_replace", "append", "move", "delete"]);
    expect(r.every((x) => x.origin === "turn" && x.at === now && x.verified === "unverified" && x.truncated === 0)).toBe(true);
    expect(r[0]).toMatchObject({ path: "a.md", before_version: null, after_version: v1, removed: "", added: "---\ndescription: T.\n---\n- one\n- two", kept: null });
    expect(r[1]).toMatchObject({ before_version: v1, after_version: v2, removed: "- two", added: "- three" });
    expect(r[1].kept).toMatch(/^a\.md\/\d{8}T\d{9}Z-[0-9a-f]{12}\.md$/);
    expect(existsSync(join(hist, r[1].kept!))).toBe(true);
    // Same length: nothing lost, so no copy.
    expect(r[2]).toMatchObject({ before_version: v2, after_version: v3, removed: "- three", added: "- THREE", kept: null });
    expect(r[3]).toMatchObject({ before_version: v3, after_version: v4, removed: "", added: "- four" });
    expect(r[4]).toMatchObject({ path: "a.md", to_path: "archive/a.md", before_version: v4, after_version: v4, removed: "", added: "" });
    expect(r[5]).toMatchObject({ path: "archive/a.md", before_version: v4, after_version: null, added: "" });
    expect(r[5].removed).toContain("- four");
    expect(r[5].kept).toMatch(/^archive\/a\.md\//);
  });

  it("a refused write records nothing", () => {
    const s = store();
    expect(() => s.writeFile(OWNER, "no-description.md", "just text\n", "new")).toThrow();
    expect(() => s.writeFile({ ...OWNER, canWrite: false }, "x.md", topic("x\n"), "new")).toThrow();
    expect(rows()).toEqual([]);
    expect(countMissedWrites(missedPath)).toBe(0);
  });

  it("journal/ entries are not checked; the origin comes from the access, `unknown` without one", () => {
    const s = store();
    s.append({ ...OWNER, origin: "pass:2026-12-13" }, "journal/2026-12-13.md", "- a day", true);
    s.writeFile({ privateBarred: false, canWrite: true, canWriteCore: true }, "b.md", topic("x\n"), "new");
    expect(rows().map((x) => [x.origin, x.path, x.verified])).toEqual([
      ["pass:2026-12-13", "journal/2026-12-13.md", "not-checked"],
      ["unknown", "b.md", "unverified"],
    ]);
  });

  it("removed / added are each capped at 16 KB, with the truncated flag", () => {
    const s = store();
    const big = Array.from({ length: 2000 }, (_, i) => `- line ${i} ${"x".repeat(20)}`).join("\n");
    s.writeFile(OWNER, "big.md", topic(`${big}\n`), "new");
    const [r] = rows();
    expect(r.truncated).toBe(1);
    expect(Buffer.byteLength(r.added!, "utf8")).toBeLessThanOrEqual(MEMORY_LEDGER_TEXT_MAX_BYTES);
    expect(r.added!.endsWith("x")).toBe(true);
  });
});

describe("a ledger failure never fails the write", () => {
  it("a database that can't be opened: the write lands, the miss is logged and counted", () => {
    const s = store(new MemoryLedger({ dbPath, missedPath, db: () => { throw Object.assign(new Error("disk I/O error"), { code: "EIO" }); } }));
    expect(s.writeFile(OWNER, "c.md", topic("- kept\n"), "new")).toMatch(/^Saved c\.md/);
    s.append({ ...OWNER, origin: "group:telegram:-1" }, "c.md", "- more");
    expect(readFileSync(join(mem, "c.md"), "utf8")).toContain("- more");
    expect(countMissedWrites(missedPath)).toBe(2);
    const line = JSON.parse(readFileSync(missedPath, "utf8").split("\n")[0]) as Record<string, unknown>;
    expect(line).toEqual({ at: now, tool: "write", origin: "turn", path: "c.md", reason: "EIO" });
    // Nothing of the memory text goes into the missed file.
    expect(readFileSync(missedPath, "utf8")).not.toContain("kept");
    expect(vi.mocked(log.warn)).toHaveBeenCalledWith(expect.objectContaining({ tool: "write" }), "Memory write not recorded in the ledger");
  });

  it("a ledger that throws anyway (and a missed file that can't be written): the write still lands", () => {
    const s = store({ record: () => { throw new Error("boom"); } });
    expect(s.writeFile(OWNER, "d.md", topic("x\n"), "new")).toMatch(/^Saved d\.md/);
    mkdirSync(join(dir, "ro"), { recursive: true });
    chmodSync(join(dir, "ro"), 0o500);
    try {
      const s2 = store(new MemoryLedger({ dbPath, missedPath: join(dir, "ro", "sub", "missed.jsonl"), db: () => { throw new Error("closed"); } }));
      expect(s2.writeFile(OWNER, "e.md", topic("x\n"), "new")).toMatch(/^Saved e\.md/);
    } finally {
      chmodSync(join(dir, "ro"), 0o700);
    }
    expect(existsSync(join(mem, "e.md"))).toBe(true);
  });

  it("the missed count: no file is 0, an unparseable line still counts, `since` filters, an unreadable file throws", () => {
    expect(countMissedWrites(missedPath)).toBe(0);
    mkdirSync(join(dir, "data"), { recursive: true });
    writeFileSync(missedPath, `${JSON.stringify({ at: 10 })}\n{broken\n${JSON.stringify({ at: 30 })}\n`);
    expect(countMissedWrites(missedPath)).toBe(3);
    expect(countMissedWrites(missedPath, 20)).toBe(2);
    expect(() => countMissedWrites(join(dir, "data"))).toThrow();
  });
});

describe("text retention", () => {
  it("is the old versions' retention, the one the owner is promised (30 days)", () => {
    expect(MEMORY_LEDGER_TEXT_DAYS).toBe(MEMORY_HISTORY_DAYS);
    expect(MEMORY_LEDGER_TEXT_DAYS).toBe(30);
  });

  it("drops removed / added after the retention and keeps the metadata", () => {
    const s = store();
    s.writeFile(OWNER, "old.md", topic("- old\n"), "new");
    now += (MEMORY_LEDGER_TEXT_DAYS - 1) * DAY;
    s.writeFile(OWNER, "new.md", topic("- new\n"), "new");
    const db = openTomoDb(dbPath);
    try {
      expect(pruneMemoryLedgerText(db, now + 2 * DAY)).toBe(1);
      expect(pruneMemoryLedgerText(db, now + 2 * DAY)).toBe(0);
    } finally { db.close(); }
    const [a, b] = rows();
    expect(a).toMatchObject({ path: "old.md", removed: null, added: null, tool: "write", origin: "turn" });
    expect(a.after_version).toMatch(/^[0-9a-f]{12}$/);
    expect(b.added).toContain("- new");
  });
});

describe("lineDiff / capLines", () => {
  it("is a counted comparison of non-blank lines: a moved line is no change, a second copy is one added", () => {
    expect(lineDiff("a\nb\n\nc\n", "c\na\nb\nb\n")).toEqual({ removed: [], added: ["b"] });
    expect(lineDiff(null, "x\r\ny  \n")).toEqual({ removed: [], added: ["x", "y"] });
    expect(lineDiff("x\n", null)).toEqual({ removed: ["x"], added: [] });
  });

  it("cuts at a line, or inside one long line at a character, never half a character", () => {
    expect(capLines(["aa", "bb", "cc"], 5)).toEqual({ text: "aa\nbb", truncated: true });
    expect(capLines(["é".repeat(10)], 5)).toEqual({ text: "éé", truncated: true });
    expect(capLines(["a"], 5)).toEqual({ text: "a", truncated: false });
  });
});

describe("memory_runs", () => {
  it("a run's writes are counted from the ledger by its origin, within its time", () => {
    const runs = new MemoryRuns({ dbPath, now: () => now });
    const s = store();
    s.writeFile({ ...OWNER, origin: "pass:2026-12-13" }, "before.md", topic("x\n"), "new");
    now += 1000;
    const id = runs.begin("pass", "2026-12-13");
    s.writeFile({ ...OWNER, origin: "pass:2026-12-13" }, "p1.md", topic("x\n"), "new");
    s.append({ ...OWNER, origin: "pass:2026-12-13" }, "p1.md", "- y");
    s.writeFile(OWNER, "turn.md", topic("x\n"), "new");
    runs.finish(id, "done");
    runs.skipped("upkeep", "2026-W50", "the context is too full");
    const db = openTomoDb(dbPath, { readOnly: true });
    try {
      expect(readMemoryRuns(db, "pass", ["2026-12-13"])).toEqual([
        { id, job: "pass", period: "2026-12-13", startedAt: now, endedAt: now, outcome: "done", reason: null, writes: 2, checked: null, found: null, rechecked: null },
      ]);
      expect(readMemoryRuns(db, "upkeep", ["2026-W50"])).toMatchObject([{ outcome: "skipped", reason: "the context is too full", writes: 0 }]);
    } finally { db.close(); }
  });

  it("runs left running by an earlier process are failed by id, never one this process began, whatever the clock says; a database that fails is logged, never thrown", () => {
    const runs = new MemoryRuns({ dbPath, now: () => now });
    expect(runs.lastRunId()).toBe(0);
    runs.begin("pass", "2026-12-12");
    const prior = runs.lastRunId()!;
    // The clock stepped back: this process's run looks older than the earlier one's.
    now -= 60_000;
    const mine = runs.begin("pass", "2026-12-13")!;
    const late = runs.begin("pass", "2026-12-14")!;
    expect(runs.closeInterrupted(prior)).toBe(1);
    expect(runs.closeInterrupted(prior)).toBe(0);
    // A cutoff read late (it covers this process's runs too): those are left out by id.
    expect(runs.closeInterrupted(late, [mine, late])).toBe(0);
    const db = openTomoDb(dbPath, { readOnly: true });
    try {
      expect(readMemoryRuns(db, "pass", ["2026-12-12"])).toMatchObject([{ outcome: "failed", reason: "Tomo stopped before it finished" }]);
      expect(readMemoryRuns(db, "pass", ["2026-12-13"])).toMatchObject([{ outcome: "running" }]);
    } finally { db.close(); }
    const broken = new MemoryRuns({ dbPath, db: () => { throw new Error("damaged"); } });
    expect(broken.begin("pass", "2026-12-12")).toBeUndefined();
    // A finish that could not be written says so, for the caller to try again.
    expect(broken.finish(1, "done")).toBe(false);
    expect(() => broken.skipped("pass", "2026-12-12", "x")).not.toThrow();
    // Undefined, not 0: the caller tries again on its next check.
    expect(broken.closeInterrupted(1)).toBeUndefined();
    expect(broken.lastRunId()).toBeUndefined();
  });

  it("the run that speaks for a period: done first, then the latest attempt that carried the step, a skip only alone", () => {
    const run = (id: number, outcome: "done" | "failed" | "ran" | "skipped") => ({ id, job: "pass" as const, period: "p", startedAt: id, endedAt: id, outcome, reason: null, writes: 0, checked: null, found: null, rechecked: null });
    expect(decisiveRun([run(1, "done"), run(2, "skipped"), run(3, "failed")])?.id).toBe(1);
    expect(decisiveRun([run(1, "failed"), run(2, "skipped")])?.id).toBe(1);
    expect(decisiveRun([run(1, "ran"), run(2, "failed"), run(3, "skipped")])?.id).toBe(2);
    expect(decisiveRun([run(1, "skipped"), run(2, "skipped")])?.id).toBe(2);
    expect(decisiveRun([])).toBeUndefined();
  });

  it("a forced-compaction skip never outranks an attempt at that day, before or after it", () => {
    const runs = new MemoryRuns({ dbPath, now: () => now });
    const earlier = runs.begin("pass", "2026-12-10");
    runs.finish(earlier, "failed", "the turn did not complete");
    now += 1000;
    runs.skipped("pass", "2026-12-10", SKIP_FORCED_COMPACTION);
    runs.skipped("pass", "2026-12-11", SKIP_FORCED_COMPACTION);
    now += 1000;
    const later = runs.begin("pass", "2026-12-11");
    runs.finish(later, "ran", "the rollup did not land");
    runs.skipped("pass", "2026-12-12", SKIP_FORCED_COMPACTION);
    now += 1000;
    const done = runs.begin("pass", "2026-12-12");
    runs.finish(done, "done");
    const db = openTomoDb(dbPath, { readOnly: true });
    try {
      const pick = (day: string) => decisiveRun(readMemoryRuns(db, "pass", [day]))?.outcome;
      expect([pick("2026-12-10"), pick("2026-12-11"), pick("2026-12-12")]).toEqual(["failed", "ran", "done"]);
    } finally { db.close(); }
  });

  it("a skip is one row per job, period and reason, however often it is recorded", () => {
    const runs = new MemoryRuns({ dbPath, now: () => now });
    for (let i = 0; i < 3; i++) { runs.skipped("pass", "2026-12-12", "the context is too full"); now += 3_600_000; }
    runs.skipped("pass", "2026-12-12", SKIP_FORCED_COMPACTION);
    runs.skipped("pass", "2026-12-12", SKIP_FORCED_COMPACTION);
    runs.skipped("pass", "2026-12-11", SKIP_FORCED_COMPACTION);
    runs.skipped("upkeep", "2026-12-12", "the context is too full");
    const db = openTomoDb(dbPath, { readOnly: true });
    try {
      expect(readMemoryRuns(db, "pass", ["2026-12-12"]).map((r) => r.reason)).toEqual(["the context is too full", SKIP_FORCED_COMPACTION]);
      expect(readMemoryRuns(db, "pass", ["2026-12-11"])).toHaveLength(1);
      expect(readMemoryRuns(db, "upkeep", ["2026-12-12"])).toHaveLength(1);
    } finally { db.close(); }
  });

  it("finish takes the time the run ended, for a retry", () => {
    const runs = new MemoryRuns({ dbPath, now: () => now });
    const id = runs.begin("pass", "2026-12-13");
    expect(runs.finish(id, "ran", "the rollup did not land", now + 5)).toBe(true);
    now += 1000;
    const db = openTomoDb(dbPath, { readOnly: true });
    try {
      expect(readMemoryRuns(db, "pass", ["2026-12-13"])).toMatchObject([{ outcome: "ran", endedAt: now - 1000 + 5 }]);
    } finally { db.close(); }
  });

  it("forced compaction: every local day a step touched", () => {
    expect(compactedDays({
      summarized: [{ from: "2026-12-10 09:00", to: "2026-12-11 02:00", events: 3 }],
      archived: [{ from: "2026-12-11 03:00", to: "2026-12-11 08:00", events: 1 }, { from: "?", to: "?", events: 1 }],
    })).toEqual(["2026-12-10", "2026-12-11"]);
  });
});

describe("which memory job a write belongs to (TurnAudienceRegistry)", () => {
  it("the one memory-job turn live, with no inbound turn beside it", () => {
    const reg = new TurnAudienceRegistry();
    expect(reg.memoryRunOrigin("dm:a")).toBeUndefined();
    const run = reg.beginMemoryRun("dm:a", "pass:2026-12-13");
    expect(reg.memoryRunOrigin("dm:a")).toBe("pass:2026-12-13");
    expect(reg.memoryRunOrigin("dm:b")).toBeUndefined();
    // A job's turn registers no audience: the owner's scope is unchanged.
    expect(reg.isOwnAudienceTurn("dm:a")).toBe(true);
    const inbound = reg.begin("dm:a", ["dm"]);
    expect(reg.memoryRunOrigin("dm:a")).toBeUndefined();
    reg.end("dm:a", inbound);
    const second = reg.beginMemoryRun("dm:a", "upkeep:2026-W50");
    expect(reg.memoryRunOrigin("dm:a")).toBeUndefined();
    reg.endMemoryRun("dm:a", second);
    reg.endMemoryRun("dm:a", run);
    expect(reg.memoryRunOrigin("dm:a")).toBeUndefined();
  });

  it("only a turn registered as `auto` writes as it: not one that merely nobody sent, not beside a message or background work, not after a message's words were handed to it", () => {
    const scope = new TurnScope({ subagentAudiencesPath: join(dir, "subagents.json"), ownerEquivalent: () => false, groupTitle: () => undefined });
    const reg = scope.turnAudiences;
    // No turn at all, a message's turn, and a turn nobody sent that nothing marked: the ledger's `turn`.
    expect(scope.memoryOriginFor("dm:a", false)).toBeUndefined();
    const inbound = reg.begin("dm:a", ["dm"]);
    expect(scope.memoryOriginFor("dm:a", false)).toBeUndefined();
    reg.end("dm:a", inbound);
    const unsent = reg.beginUnsent("dm:a");
    expect(scope.memoryOriginFor("dm:a", false)).toBeUndefined();

    const cron = reg.beginMemoryRun("dm:a", "auto");
    expect(scope.memoryOriginFor("dm:a", false)).toBe("auto");
    expect(scope.memoryOriginFor("dm:a", true)).toBeUndefined();
    expect(scope.memoryOriginFor("dm:b", false)).toBeUndefined();
    // The owner's message steered in: what is saved now may be their word.
    const steered = reg.begin("dm:a", ["dm"]);
    expect(scope.memoryOriginFor("dm:a", false)).toBeUndefined();
    reg.end("dm:a", steered);
    expect(scope.memoryOriginFor("dm:a", false)).toBe("auto");
    // The owner's own words were handed to the turn in a note: for the rest of it, a message's.
    scope.messageWordsHandedTo("dm:a");
    expect(scope.memoryOriginFor("dm:a", false)).toBeUndefined();
    reg.endMemoryRun("dm:a", cron);

    // A memory job's turn keeps its origin when such a note is handed to it: its writes come from the conversation either way.
    const run = reg.beginMemoryRun("dm:a", "pass:2026-12-13");
    scope.messageWordsHandedTo("dm:a");
    expect(scope.memoryOriginFor("dm:a", false)).toBe("pass:2026-12-13");
    reg.endMemoryRun("dm:a", run);
    reg.endUnsent("dm:a", unsent);
    expect(scope.memoryOriginFor("dm:a", false)).toBeUndefined();
  });
});

describe("tomo memory status", () => {
  const report = () => memoryStatusReport({ dbPath, memoryDir: mem, missedPath, now: new Date(now) });

  it("one row per day for 14 days with the pass and its writes, the upkeep, missed writes, cores and descriptions", () => {
    writeFileSync(join(mem, "MEMORY.md"), "# M\n- a\n");
    mkdirSync(join(mem, "private"), { recursive: true });
    writeFileSync(join(mem, "private", "MEMORY.md"), `${"- x\n".repeat(250)}`);
    writeFileSync(join(mem, "nodesc.md"), "no frontmatter\n");
    writeFileSync(join(mem, "private", "nodesc.md"), "no frontmatter\n");
    const runs = new MemoryRuns({ dbPath, now: () => now });
    const s = store();
    const id = runs.begin("pass", "2026-12-13");
    s.writeFile({ ...OWNER, origin: "pass:2026-12-13" }, "p.md", topic("x\n"), "new");
    runs.finish(id, "done");
    runs.skipped("pass", "2026-12-12", "the context is too full");
    runs.skipped("pass", "2026-12-11", SKIP_FORCED_COMPACTION);
    const failed = runs.begin("pass", "2026-12-10");
    runs.finish(failed, "failed", "the turn did not complete");
    const ran = runs.begin("pass", "2026-12-09");
    runs.finish(ran, "ran", "the rollup did not land");
    const unconfirmed = runs.begin("pass", "2026-12-08");
    runs.finish(unconfirmed, "ran", "could not confirm the rollup landed");
    s.writeFile(OWNER, "t.md", topic("x\n"), "new");
    mkdirSync(join(dir, "data"), { recursive: true });
    writeFileSync(missedPath, `${JSON.stringify({ at: now })}\n`);

    const out = report();
    const dayRows = out.split("\n").filter((l) => /^\d{4}-\d{2}-\d{2}\s/.test(l));
    expect(dayRows).toHaveLength(14);
    expect(dayRows[0]).toMatch(/^2026-12-14\s+not due yet\s+0\s+2\s+2 waiting$/);
    expect(dayRows[1]).toMatch(/^2026-12-13\s+done\s+1\s+0\s+-$/);
    expect(dayRows[2]).toMatch(/^2026-12-12\s+skipped \(the context is too full\)\s+0\s+0\s+-$/);
    expect(dayRows[3]).toContain("skipped (forced compaction took part or all of the day)");
    expect(dayRows[4]).toContain("failed (the turn did not complete)");
    expect(dayRows[5]).toMatch(/^2026-12-09\s+ran \(the rollup did not land\)\s+0\s+0\s+-$/);
    expect(dayRows[6]).toMatch(/^2026-12-08\s+ran \(could not confirm the rollup landed\)\s+0\s+0\s+-$/);
    expect(dayRows[13]).toMatch(/^2026-12-01\s+none recorded/);
    expect(out).toContain("Weekly upkeep: 2026-W51 not due yet; 2026-W50 none recorded; 2026-W49 none recorded");
    expect(out).toContain("by origin: pass 1, turn 1");
    expect(out).toContain("Writes not in the ledger: 1");
    expect(out).toContain("MEMORY.md: 2 lines / 0.0 KB (budget 200 lines / 16 KB)");
    expect(out).toMatch(/private\/MEMORY\.md: 250 lines \/ [\d.]+ KB \(budget 200 lines \/ 16 KB\) OVER BUDGET/);
    // Two listed files without one (p.md and t.md have theirs), private ones counted too.
    expect(out).toContain("Topic files without a description: 2 of 4 listed");
    // Counts and sizes only: no memory text.
    expect(out).not.toMatch(/- x|no frontmatter/);
  });

  it("a past day the model rolled up before its pass: recorded as skipped with the reason, and the next turn asked for the pass, once", () => {
    const runs = new MemoryRuns({ dbPath, now: () => now });
    const notes: Array<[string, string]> = [];
    let kept = true;
    const queue = { queueNote: (key: string, note: string) => { if (kept) notes.push([key, note]); return kept; } };
    const deps = { runs, today: () => "2026-12-14" };
    const rolled = (key: string, day: string) => noteDailyRollupWithoutPass(queue, key, day, deps);

    // Not the owner's DM, and not a past day: nothing to make up.
    rolled("telegram:-100", "2026-12-12");
    rolled("task:s3", "2026-12-12");
    rolled("dm:alex", "2026-12-14");
    // A day whose pass is on record (the rollup runner's own nudge begins the run before its turn).
    runs.begin("pass", "2026-12-13");
    rolled("dm:alex", "2026-12-13");
    expect(notes).toEqual([]);
    expect(runs.of("pass", "2026-12-12")).toEqual([]);

    // The note could not be kept: no record that claims the next turn was asked.
    kept = false;
    rolled("dm:alex", "2026-12-12");
    expect(runs.of("pass", "2026-12-12")).toEqual([]);
    kept = true;
    rolled("dm:alex", "2026-12-12");
    rolled("dm:alex", "2026-12-12");
    expect(notes).toHaveLength(1);
    expect(notes[0][0]).toBe("dm:alex");
    // The pinned, owner-only note the forced compaction's make-up pass uses: kept across a restart, never shown to a group.
    expect(notes[0][1]).toContain('<tomo-event type="force-compacted" name="memory-pass"');
    expect(isOwnerAudienceNote(notes[0][1])).toBe(true);
    expect(notes[0][1]).toContain("The daily rollup of 2026-12-12 was written without the daily memory pass");
    expect(notes[0][1]).toContain("browse it with recall_conversation");
    expect(report()).toMatch(/^2026-12-12\s+skipped \(its rollup was written before the pass ran; the next turn is asked for it\)/m);
  });

  it("a day whose pass failed or was skipped for room is still made up when the model rolls it up; one that ran, or was already asked for, is not", () => {
    const runs = new MemoryRuns({ dbPath, now: () => now });
    const asked: string[] = [];
    const queue = { queueNote: (_key: string, note: string) => { asked.push(/The daily rollup of (\S+)/.exec(note)![1]); return true; } };
    const rolled = (day: string) => noteDailyRollupWithoutPass(queue, "dm:alex", day, { runs, today: () => "2026-12-14" });

    // The pass's turn failed, then the context nudge had the model roll the day up.
    runs.finish(runs.begin("pass", "2026-12-13")!, "failed", "the turn did not complete");
    // No room for the pass: the runner's nudge asked for the rollup alone.
    runs.skipped("pass", "2026-12-12", "the context is too full");
    runs.skipped("pass", "2026-12-11", "a group was summoned in before it ran");
    runs.finish(runs.begin("pass", "2026-12-10")!, "interrupted");
    for (const day of ["2026-12-13", "2026-12-12", "2026-12-11", "2026-12-10"]) { rolled(day); rolled(day); }
    expect(asked).toEqual(["2026-12-13", "2026-12-12", "2026-12-11", "2026-12-10"]);
    expect(runs.of("pass", "2026-12-12")).toEqual([
      { outcome: "skipped", reason: "the context is too full" },
      { outcome: "skipped", reason: "its rollup was written before the pass ran; the next turn is asked for it" },
    ]);

    // Done, ran without the rollup landing, running now, or a forced compaction that queued its own note.
    runs.finish(runs.begin("pass", "2026-12-09")!, "done");
    runs.finish(runs.begin("pass", "2026-12-08")!, "ran", "the rollup did not land");
    runs.begin("pass", "2026-12-07");
    runs.skipped("pass", "2026-12-06", SKIP_FORCED_COMPACTION);
    // A failed attempt before one that ran does not bring the note back.
    runs.finish(runs.begin("pass", "2026-12-05")!, "failed", "the turn did not complete");
    runs.finish(runs.begin("pass", "2026-12-05")!, "done");
    for (const day of ["2026-12-09", "2026-12-08", "2026-12-07", "2026-12-06", "2026-12-05"]) rolled(day);
    expect(asked).toHaveLength(4);
  });

  it("says what it could not read instead of showing zero", () => {
    expect(report()).toContain("No database yet");
    // Not "no such file": a database that can't be looked at is unknown, not absent.
    writeFileSync(join(dir, "a-file"), "x");
    const notADir = memoryStatusReport({ dbPath: join(dir, "a-file", "tomo.db"), memoryDir: mem, missedPath, now: new Date(now) });
    expect(notADir).not.toContain("No database yet");
    expect(notADir).toMatch(/The database could not be read \(ENOTDIR\)/);
    mkdirSync(join(dir, "data"), { recursive: true });
    openTomoDb(dbPath, { migrations: [{ version: 1, up: (db) => db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT") }] }).close();
    expect(report()).toContain("The ledger is not in the database yet");
    mkdirSync(missedPath, { recursive: true });
    expect(report()).toMatch(/Writes not in the ledger: unknown/);
    expect(memoryStatusReport({ dbPath, memoryDir: join(dir, "none"), missedPath, now: new Date(now) })).toContain("No memory folder at");
    writeFileSync(join(dir, "garbage.db"), "not a database at all, not even close");
    expect(memoryStatusReport({ dbPath: join(dir, "garbage.db"), memoryDir: mem, missedPath, now: new Date(now) })).toMatch(/could not be (opened|read)/);
  });

  it("refuses a group's shell; the owner's and a person's terminal are answered", () => {
    expect(memoryStatusRefusal({ TOMO_SESSION_KEY: "telegram:-100123" })).toContain("not a group's");
    expect(memoryStatusRefusal({ TOMO_SESSION_KEY: "dm:alex" })).toBeUndefined();
    expect(memoryStatusRefusal({})).toBeUndefined();
  });
});
