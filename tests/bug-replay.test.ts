import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { beforeName, caseId, isE2eTest, isUnitTest, parseCases, parseNameStatus, patchPaths, pickCases } from "../scripts/bug-replay/cases.mjs";
import { report, totals } from "../scripts/bug-replay/report.mjs";
import { checkOf, confirm, judge, newFailures } from "../scripts/bug-replay/verdict.mjs";

// The historical bug replay (scripts/bug-replay.mjs, docs/regression-confidence.md):
// the cases file and its hand-written patches, what a fix commit says about its
// own tests, how failures become the two verdicts, and the report.

const DIR = join(import.meta.dirname, "fixtures", "bug-replay");
const A = "a".repeat(40);
const B = "b".repeat(40);
const caseText = (cases: unknown[]) => JSON.stringify({ cases });

describe("the cases file", () => {
  it("reads cases and gives each its id", () => {
    const cases = parseCases(caseText([{ pr: 1252, commit: A, title: "One" }, { pr: 1121, part: "a", commit: B, title: "Two" }]));
    expect(cases.map(caseId)).toEqual(["1252", "1121a"]);
  });

  it("refuses a case it cannot replay or tell apart", () => {
    expect(() => parseCases("{}")).toThrow(/no `cases` list/);
    expect(() => parseCases(caseText([{ pr: 0, commit: A, title: "t" }]))).toThrow(/PR number/);
    expect(() => parseCases(caseText([{ pr: 1, commit: "abc1234", title: "t" }]))).toThrow(/full sha/);
    expect(() => parseCases(caseText([{ pr: 1, commit: A, title: " " }]))).toThrow(/no title/);
    expect(() => parseCases(caseText([{ pr: 1, part: "ab", commit: A, title: "t" }]))).toThrow(/one letter/);
    expect(() => parseCases(caseText([{ pr: 1, commit: A, title: "t", why: "prose" }]))).toThrow(/unknown field why/);
    expect(() => parseCases(caseText([{ pr: 1, commit: A, title: "t" }, { pr: 1, commit: B, title: "u" }]))).toThrow(/a second case 1/);
  });

  it("picks by PR (every part), PR with part, # and commit prefix, and names a selector that matches nothing", () => {
    const cases = parseCases(caseText([{ pr: 1121, part: "a", commit: A, title: "x" }, { pr: 1121, part: "b", commit: B, title: "y" }, { pr: 900, commit: "c".repeat(40), title: "z" }]));
    expect(pickCases(cases, ["1121"]).map(caseId)).toEqual(["1121a", "1121b"]);
    expect(pickCases(cases, ["#1121b", "900"]).map(caseId)).toEqual(["1121b", "900"]);
    expect(pickCases(cases, ["aaaaaaa"]).map(caseId)).toEqual(["1121a"]);
    // A prefix shorter than seven could name more than one commit.
    expect(() => pickCases(cases, ["aaaa"])).toThrow(/no case matches aaaa/);
    expect(() => pickCases(cases, ["1122"])).toThrow(/no case matches 1122/);
  });

  it("the repository's set parses, and each hand-written patch belongs to a case and changes only product code", () => {
    const cases = parseCases(readFileSync(join(DIR, "cases.json"), "utf8"));
    expect(cases.length).toBeGreaterThan(0);
    const commits = new Set(cases.map((c) => c.commit));
    for (const name of readdirSync(DIR).filter((n) => n.endsWith(".patch"))) {
      expect(commits.has(name.replace(/\.patch$/, "")), `${name} names no case`).toBe(true);
      const text = readFileSync(join(DIR, name), "utf8");
      expect(text.startsWith("diff --git "), `${name} is a plain diff`).toBe(true);
      for (const path of patchPaths(text)) expect(path, name).toMatch(/^(src|web\/src)\//);
    }
  });
});

describe("a fix's own tests", () => {
  it("reads added, changed, deleted and renamed files; a rename's version before is at its old path", () => {
    const changes = parseNameStatus("A\ttests/new.test.ts\nM\ttests/old.test.ts\nD\ttests/gone.test.ts\nR091\ttests/was.test.ts\ttests/is.test.ts\nC075\ttests/a.test.ts\ttests/copy.test.ts\n");
    expect(changes).toEqual([
      { status: "added", path: "tests/new.test.ts" },
      { status: "modified", path: "tests/old.test.ts", before: "tests/old.test.ts" },
      { status: "deleted", path: "tests/gone.test.ts" },
      { status: "modified", path: "tests/is.test.ts", before: "tests/was.test.ts" },
      { status: "added", path: "tests/copy.test.ts" },
    ]);
  });

  it("tells unit tests from browser tests from helpers", () => {
    expect([isUnitTest("tests/a.test.ts"), isUnitTest("tests/b.test.tsx"), isUnitTest("tests/e2e/c.e2e.ts"), isUnitTest("tests/helpers/d.ts"), isUnitTest("tests/fixtures/x.test.ts")]).toEqual([true, true, false, false, false]);
    expect([isE2eTest("tests/e2e/c.e2e.ts"), isE2eTest("tests/e2e/chat-harness.ts")]).toEqual([true, false]);
  });

  it("puts a file's version before the fix beside today's, under a name the same run reads", () => {
    expect(beforeName("tests/web-x.test.ts")).toBe("tests/web-x.replay-before.test.ts");
    expect(beforeName("tests/web-y.test.tsx")).toBe("tests/web-y.replay-before.test.tsx");
    expect(beforeName("tests/e2e/chat.e2e.ts")).toBe("tests/e2e/chat.replay-before.e2e.ts");
    expect(isUnitTest(beforeName("tests/web-x.test.ts"))).toBe(true);
    expect(isE2eTest(beforeName("tests/e2e/chat.e2e.ts"))).toBe(true);
    expect(() => beforeName("tests/helpers/x.ts")).toThrow(/not a test file/);
  });

  it("reads the paths a patch names, on both sides of a rename", () => {
    const patch = "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-x\n+y\ndiff --git a/src/old.ts b/src/new.ts\nsimilarity index 90%\n";
    expect(patchPaths(patch)).toEqual(["src/a.ts", "src/new.ts", "src/old.ts"]);
  });
});

describe("verdicts", () => {
  const mod = (file: string, state: string, tests: [string, string][]) => ({ file, state, tests: tests.map(([name, s]) => ({ name, state: s })) });

  it("counts a test that passed with no defect and fails with it, and a file that no longer loads", () => {
    const baseline = new Map([
      ["tests/a.test.ts", mod("tests/a.test.ts", "passed", [["one", "passed"], ["two", "passed"], ["flaky", "failed"]])],
      ["tests/b.test.ts", mod("tests/b.test.ts", "passed", [["three", "passed"]])],
    ]);
    const patched = [
      mod("tests/a.test.ts", "failed", [["one", "failed"], ["two", "passed"], ["flaky", "failed"]]),
      mod("tests/b.test.ts", "failed", []),
      mod("tests/unjudged.test.ts", "failed", [["x", "failed"]]),
    ];
    expect(newFailures(baseline, patched).map((f) => `${f.file} ${f.test} ${f.kind}`)).toEqual([
      "tests/a.test.ts one test",
      "tests/b.test.ts (the file failed to load) load",
    ]);
  });

  it("counts an unhandled error only where the run with no defect had none", () => {
    const baseline = new Map([["tests/a.test.ts", mod("tests/a.test.ts", "passed", [["one", "passed"]])]]);
    const patched = [mod("tests/a.test.ts", "passed", [["one", "passed"]])];
    expect(newFailures(baseline, patched, ["tests/a.test.ts", "tests/a.test.ts"]).map((f) => f.kind)).toEqual(["error"]);
    expect(newFailures(baseline, patched, ["tests/a.test.ts"], new Set(["tests/a.test.ts"]))).toEqual([]);
    expect(newFailures(baseline, patched, [null], new Set(["tests/z.test.ts"]))).toEqual([]);
  });

  it("Recurrence takes today's files; Class leaves out the fix's own and takes their versions from before it", () => {
    const f = (file: string) => ({ file, test: "t", kind: "test" as const });
    const sets = { ownTests: new Set(["tests/own.test.ts"]), befores: new Map([["tests/own.replay-before.test.ts", "tests/own.test.ts"]]) };
    const onlyOwn = judge([f("tests/own.test.ts")], sets);
    expect([onlyOwn.recurrence.caught, onlyOwn.class.caught]).toEqual([true, false]);
    const harness = judge([f("tests/own.test.ts"), f("tests/turn-dispatch-faults.test.ts"), f("tests/nearby.test.ts")], sets);
    expect(harness.class.by).toEqual(["turn harness", "a nearby test"]);
    const before = judge([f("tests/own.replay-before.test.ts")], sets);
    expect([before.recurrence.caught, before.class.caught]).toEqual([false, true]);
    expect(before.class.by).toEqual(["the fix's own file as it was before it (tests/own.test.ts)"]);
    expect(judge([], sets).recurrence.caught).toBe(false);
  });

  it("drops a failure that the run with no defect repeats", () => {
    const failures = [{ file: "tests/a.test.ts", test: "one", kind: "test" as const }, { file: "tests/b.test.ts", test: "(the file failed to load)", kind: "load" as const }];
    const r = confirm(failures, [mod("tests/a.test.ts", "failed", [["one", "failed"]]), mod("tests/b.test.ts", "passed", [["three", "passed"]])]);
    expect(r.kept.map((x) => x.file)).toEqual(["tests/b.test.ts"]);
    expect(r.unstable.map((x) => x.file)).toEqual(["tests/a.test.ts"]);
  });

  it("names the standing check a file belongs to", () => {
    expect(["tests/turn-dispatch-model.test.ts", "tests/ingress-ir4-row-states.test.ts", "tests/store-cron-crash.test.ts", "tests/channel-journeys-telegram.test.ts", "tests/audience-session-kinds.test.ts", "tests/cli-probe-loads.test.ts", "tests/web-api-shapes.test.ts", "tests/web-http.test.ts"].map(checkOf))
      .toEqual(["turn harness", "ingress harness", "store harness", "channel journeys", "audience matrix", "CLI contract", "web API shapes", undefined]);
  });
});

describe("the report", () => {
  const c = { pr: 1, commit: A, title: "A defect | with a pipe" };
  const failure = { file: "tests/x.test.ts", test: "it holds", kind: "test" as const };
  const outcomes = [
    { case: c, status: "ran" as const, applied: "reverse" as const, recurrence: { caught: true, failures: [failure] }, class: { caught: false, failures: [], by: [] }, ran: [{ file: "tests/x.test.ts", why: "nearest" }], ms: 1000 },
    { case: { ...c, pr: 2 }, status: "stale" as const, conflicts: ["src/a.ts"], ms: 0 },
    { case: { ...c, pr: 3 }, status: "not expressible" as const, applied: "hand-written" as const, typeErrors: ["src/a.ts(1,1): error TS1"], recurrence: { caught: true, failures: [failure] }, class: { caught: true, failures: [failure], by: ["a nearby test"] }, ms: 0 },
    { case: { ...c, pr: 4 }, status: "outside" as const, ms: 0 },
  ];

  it("counts only the cases that ran in the verdicts, and a case that does not compile apart", () => {
    expect(totals(outcomes)).toMatchObject({ cases: 4, ran: 1, stale: 1, notExpressible: 1, outside: 1, recurrenceCaught: 1, classCaught: 0 });
  });

  it("has a row per case, escapes a pipe, and brackets the verdicts of a case that does not compile", () => {
    const md = report(outcomes, { head: B, minutes: 4, totalMs: 61_000 });
    expect(md).toContain("| #1 | A defect \\| with a pipe `aaaaaaaa` | reverse | caught: x.test.ts › it holds | not caught | 1 | 1 s |");
    expect(md).toContain("| #2 |");
    expect(md).toContain("stale (1 files conflict)");
    expect(md).toContain("(caught: x.test.ts › it holds)");
    expect(md).toContain("**Recurrence** (today's tests fail): 1 of 1.");
    expect(md).toContain("in 1 min 1 s");
  });
});
