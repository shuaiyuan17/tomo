import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { changedLines, isMutable, parseDiff } from "../scripts/mutants/diff.mjs";
import { applyMutant, findMutants, instrument, parses, PROBE } from "../scripts/mutants/mutate.mjs";
import { report } from "../scripts/mutants/report.mjs";
import { chooseMutants, seedOf, takeInTurn, testsFor, valueImports } from "../scripts/mutants/select.mjs";
import { main } from "../scripts/mutants.mjs";

// Mutants on the lines a change wrote (scripts/mutants.mjs,
// docs/regression-confidence.md): each operator, the changed-line reading,
// the seeded choice, the probes, the report's format, and one whole run on a
// throwaway repository.

type Mutant = ReturnType<typeof findMutants>[number];

const P = "src/a.ts";
const allLines = (text: string) => new Set(text.split("\n").map((_, i) => i + 1));
const mutantsOf = (text: string, lines = allLines(text)) => findMutants(ts, P, text, lines);
const shown = (text: string, lines?: Set<number>) => mutantsOf(text, lines).map((m) => `${m.operator}: ${m.mutated}`);

describe("operators", () => {
  it("negates a condition, or takes its ! away", () => {
    expect(shown("if (ready) go();\n")).toEqual(["negate: if (!(ready)) go();", "call: if (ready) {}"]);
    expect(shown("if (!ready) go();\n")).toContain("negate: if (ready) go();");
    expect(shown("while (more()) {}\n")).toContain("negate: while (!(more())) {}");
    expect(shown("const v = on ? a : b;\n")).toEqual(["negate: const v = !(on) ? a : b;"]);
  });

  it("swaps === and !==, and does not also negate a condition that is one", () => {
    expect(shown("if (a === b) go();\n")).toEqual(["equality: if (a !== b) go();", "call: if (a === b) {}"]);
    expect(shown("const same = a != b;\n")).toEqual(["equality: const same = a == b;"]);
  });

  it("moves each boundary by one", () => {
    expect(shown("const v = [a < b, a <= b, a > b, a >= b];\n")).toEqual([
      "boundary: const v = [a <= b, a <= b, a > b, a >= b];",
      "boundary: const v = [a < b, a < b, a > b, a >= b];",
      "boundary: const v = [a < b, a <= b, a >= b, a >= b];",
      "boundary: const v = [a < b, a <= b, a > b, a > b];",
    ]);
  });

  it("removes a guard's return, throw, continue or break, not one that changes nothing", () => {
    const guard = "function f(x) {\n  if (!x) return 1;\n  return 2;\n}\n";
    expect(shown(guard, new Set([2]))).toEqual(["negate: if (x) return 1;", "guard: if (!x) {}", "literal: if (!x) return 0;"]);
    expect(shown("function f(x) {\n  if (!x) { cleanup(); throw new Error(); }\n  go();\n}\n", new Set([2]))).toContain("guard: if (!x) { cleanup(); {} }");
    expect(shown("for (const x of xs) {\n  if (x) continue;\n  go(x);\n}\n", new Set([2]))).toContain("guard: if (x) {}");
    // A bare return ending its function, a continue ending its loop: removing either changes nothing.
    expect(shown("function f(x) {\n  go();\n  if (x) return;\n}\n", new Set([3]))).toEqual(["negate: if (!(x)) return;"]);
    expect(shown("for (const x of xs) {\n  go(x);\n  if (x) continue;\n}\n", new Set([3]))).toEqual(["negate: if (!(x)) continue;"]);
  });

  it("swaps && and ||", () => {
    expect(shown("const v = a && b || c;\n")).toEqual(["logical: const v = a || b || c;", "logical: const v = a && b && c;"]);
  });

  it("removes the throw in a catch", () => {
    expect(shown("try { go(); } catch (e) { undo(); throw e; }\n").filter((s) => s.startsWith("rethrow"))).toEqual(["rethrow: try { go(); } catch (e) { undo(); {} }"]);
    // Not in a function declared inside the catch.
    expect(shown("try { go(); } catch (e) { later(() => { throw e; }); }\n").some((s) => s.startsWith("rethrow"))).toBe(false);
  });

  it("drops the await of a statement, and removes a call statement", () => {
    expect(shown("async function f() {\n  await save();\n}\n", new Set([2]))).toEqual(["await: save();", "call: {}"]);
    // An await whose value is read is left alone.
    expect(shown("async function f() {\n  const v = await load();\n}\n", new Set([2]))).toEqual([]);
  });

  it("changes a boolean or small integer literal, not a large one or a name", () => {
    expect(shown("const v = [true, false, 0, 1, 7, 11, 1.5];\n")).toEqual([
      "literal: const v = [false, false, 0, 1, 7, 11, 1.5];",
      "literal: const v = [true, true, 0, 1, 7, 11, 1.5];",
      "literal: const v = [true, false, 1, 1, 7, 11, 1.5];",
      "literal: const v = [true, false, 0, 0, 7, 11, 1.5];",
      "literal: const v = [true, false, 0, 1, 8, 11, 1.5];",
    ]);
    expect(shown("const v = { 0: a };\n")).toEqual([]);
  });

  it("leaves logging, types, text, enums and declarations alone", () => {
    const quiet = [
      "log.warn({ late: a > b }, \"late\");",
      "console.error(a === b);",
      "p.log.info(ready ? \"yes\" : \"no\");",
      "logger.child({ n: 1 }).debug(\"x\");",
      "if (holds === \"unknown\") log.warn({ key }, \"unknown\");",
      "if (a > b) { log.info(\"a\"); console.warn(\"b\"); }",
      "type T = { a: true; n: 1 };",
      "interface I { flag: false }",
      "enum E { A = 1, B = 2 }",
      "declare const D: 1;",
      "const s = \"if (a < b) return 1\";",
      "import { x } from \"./x.js\";",
    ].join("\n");
    expect(shown(`${quiet}\n`)).toEqual([]);
  });

  it("finds mutants only on the lines given, by the operator's line", () => {
    const text = "const a = 1;\nconst b = x\n  && y;\n";
    expect(shown(text, new Set([1]))).toEqual(["literal: const a = 0;"]);
    expect(shown(text, new Set([3]))).toEqual(["logical: const b = x || y;"]);
    expect(mutantsOf(text, new Set([3]))[0].original).toBe("const b = x && y;");
    expect(shown(text, new Set([2]))).toEqual([]);
  });

  // One transpile of the file per mutant, on the test's own thread: the tool under test takes the
  // compiler as it is given. 0.9 s on a CI runner, and under coverage, which counts the compiler's
  // blocks too, 2.2 s at the median and 4.9 s at worst of eight runs.
  it("each mutant applied still parses, and names its site", { timeout: 30_000 }, () => {
    const text = readFileSync(join(import.meta.dirname, "../src/tomo-event.ts"), "utf8");
    const mutants = mutantsOf(text);
    expect(mutants.length).toBeGreaterThan(50);
    for (const m of mutants) {
      expect(parses(ts, P, applyMutant(text, m)), `${m.line} ${m.mutated}`).toBe(true);
      expect(m.site.start).toBeLessThanOrEqual(m.start);
      expect(m.site.end).toBeGreaterThanOrEqual(m.end);
    }
    expect(parses(ts, P, "if (a {")).toBe(false);
  });

  it("cuts a long line to a window around the break, the same in both", () => {
    const long = `const v = ${"x + ".repeat(60)}(a === b);\n`;
    const [m] = mutantsOf(long);
    expect(m.original.length).toBeLessThanOrEqual(162);
    expect(m.original).toMatch(/^….*\(a === b\);$/);
    expect(m.mutated).toBe(m.original.replace("===", "!=="));
  });
});

describe("probes", () => {
  const source = [
    "export function grade(n: number, strict: boolean): string {",
    "  if (n < 0) throw new Error(\"negative\");",
    "  let out = \"\";",
    "  for (const d of [1, 2, 3]) {",
    "    if (strict && d === n) continue;",
    "    out += n >= d ? \"+\" : \"-\";",
    "  }",
    "  return out || \"none\";",
    "}",
  ].join("\n");

  /** Runs the (instrumented) TypeScript and returns grade's results, and the probe ids hit. */
  function evaluate(text: string) {
    const js = ts.transpileModule(text, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    const hits = new Set<number>();
    const exports: { grade?: (n: number, strict: boolean) => string } = {};
    // The context's own globalThis is the object handed in: the probe is found on it.
    runInNewContext(js, { exports, [PROBE]: (id: number) => hits.add(id) });
    const grade = exports.grade as (n: number, strict: boolean) => string;
    const results = [[2, false], [2, true], [9, true], [-1, false]].map(([n, s]) => {
      try {
        return grade(n as number, s as boolean);
      } catch (error) {
        return `threw ${(error as Error).message}`;
      }
    });
    return { results, hits };
  }

  it("keep every value and every path, and report each site reached", () => {
    const mutants = mutantsOf(source);
    const sites = [...new Map(mutants.map((m) => [`${m.site.start}:${m.site.end}:${m.site.kind}`, m.site])).values()].map((s, id) => ({ id, ...s }));
    expect(sites.length).toBeGreaterThan(8);
    const plain = evaluate(source);
    const probed = evaluate(instrument(source, sites));
    expect(probed.results).toEqual(plain.results);
    expect(plain.results).toEqual(["++-", "+-", "+++", "threw negative"]);
    expect(probed.hits.size).toBe(sites.length);
  });

  it("report only the sites a call reached", () => {
    const text = "export function grade(n: number) {\n  if (n > 5) return n === 9;\n  return false;\n}\n";
    const sites = mutantsOf(text).map((m, id) => ({ id, ...m.site }));
    const js = ts.transpileModule(instrument(text, sites), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
    const hits = new Set<number>();
    const exports: { grade?: (n: number) => boolean } = {};
    runInNewContext(js, { exports, [PROBE]: (id: number) => hits.add(id) });
    exports.grade?.(1);
    const reached = [...hits].map((id) => mutantsOf(text)[id].mutated).sort();
    expect(reached).toEqual(["if (!(n > 5)) return n === 9;", "if (n >= 5) return n === 9;", "if (n > 6) return n === 9;", "return true;"].sort());
  });
});

describe("changed lines", () => {
  const diff = [
    "diff --git a/src/a.ts b/src/a.ts",
    "index 1..2 100644",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -3,2 +3,3 @@ function f() {",
    "-  return a < b;",
    "--- a comment line that starts with two dashes",
    "+  return a <= b;",
    "+",
    "+  const fresh = 1;",
    "@@ -20 +21,0 @@",
    "-  gone();",
    "diff --git a/src/old.ts b/src/old.ts",
    "deleted file mode 100644",
    "--- a/src/old.ts",
    "+++ /dev/null",
    "@@ -1,2 +0,0 @@",
    "-export function moved(input: string): string {",
    "-  return input.trim().toLowerCase();",
    "diff --git a/src/new.ts b/src/new.ts",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/src/new.ts",
    "@@ -0,0 +1,4 @@",
    "+export function moved(input: string): string {",
    "+  return input.trim().toLowerCase();",
    "+}",
    "+  gone();",
    "",
  ].join("\n");

  it("reads the new side's line numbers, and skips a dashed line inside a hunk", () => {
    const { added, deleted } = parseDiff(diff);
    expect(added.filter((l) => l.path === "src/a.ts").map((l) => l.line)).toEqual([3, 4, 5]);
    expect(deleted).toContain("-- a comment line that starts with two dashes");
    expect(added.some((l) => l.path === "/dev/null")).toBe(false);
  });

  it("leaves out blank lines and moved code, not a short line that only reads like a deleted one", () => {
    expect([...changedLines(diff)]).toEqual([["src/a.ts", [3, 5]], ["src/new.ts", [3, 4]]]);
  });

  it("keeps only backend sources", () => {
    expect(["src/a.ts", "src/x/b.ts", "src/types.d.ts", "tests/a.test.ts", "web/src/a.ts", "src/a.tsx"].filter(isMutable)).toEqual(["src/a.ts", "src/x/b.ts"]);
  });

  describe("from git", () => {
    let repo: string;
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
    const write = (path: string, text: string) => {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), text);
    };
    const lines = (n: number, tag: string) => Array.from({ length: n }, (_, i) => `export const ${tag}${i} = compute("${tag}", ${i});`).join("\n") + "\n";

    beforeEach(() => {
      repo = mkdtempSync(join(tmpdir(), "mutants-diff-"));
      git("init", "-q", "-b", "main");
      git("config", "user.email", "test@example.invalid");
      git("config", "user.name", "test");
      git("config", "commit.gpgsign", "false");
    });
    afterEach(() => rmSync(repo, { recursive: true, force: true }));

    it("added, modified, re-indented, renamed, moved and deleted files", () => {
      write("src/edit.ts", lines(6, "e"));
      write("src/rename-me.ts", lines(8, "r"));
      write("src/move-from.ts", `${lines(3, "keep")}export function helper(value: string): string {\n  return value.split(",").map((part) => part.trim()).join(";");\n}\n`);
      write("src/indent.ts", "export function f() {\n  go();\n  stop();\n}\n");
      write("src/delete-me.ts", lines(2, "d"));
      git("add", "-A");
      git("commit", "-q", "-m", "base");
      write("src/edit.ts", lines(6, "e").replace("compute(\"e\", 2)", "compute(\"e\", 20)") + "export const tail = 1;\n");
      git("mv", "src/rename-me.ts", "src/renamed.ts");
      write("src/renamed.ts", lines(8, "r").replace("compute(\"r\", 5)", "compute(\"r\", 50)"));
      write("src/move-from.ts", lines(3, "keep"));
      write("src/move-to.ts", "export function helper(value: string): string {\n  return value.split(\",\").map((part) => part.trim()).join(\";\");\n}\nexport const added = true;\n");
      write("src/indent.ts", "export function f() {\n  if (ready) {\n    go();\n  }\n  stop();\n}\n");
      rmSync(join(repo, "src/delete-me.ts"));
      write("tests/a.test.ts", "export const t = 1;\n");
      git("add", "-A");
      const diffText = git("diff", "-U0", "-w", "-M", "--no-color", "--cached", "HEAD");
      expect([...changedLines(diffText, isMutable)].sort()).toEqual([
        ["src/edit.ts", [3, 7]],
        ["src/indent.ts", [2, 4]],
        ["src/move-to.ts", [4]],
        ["src/renamed.ts", [6]],
      ]);
    });
  });
});

describe("the choice", () => {
  const mutant = (path: string, line: number, tier: number, start = line * 10): Mutant => ({
    path, line, tier, start, end: start + 1, replacement: "x", operator: tier === 0 ? "negate" : tier === 1 ? "call" : "literal",
    site: { start, end: start + 1, kind: "expr" }, original: `${path}:${line}`, mutated: "",
  });
  const many = ["src/a.ts", "src/b.ts", "src/c.ts"].flatMap((path) => Array.from({ length: 10 }, (_, i) => mutant(path, i + 1, i % 3)));
  const keys = (list: Mutant[]) => list.map((m) => `${m.path}:${m.line}`);

  it("is the same for the same seed, and spreads the budget over the files", () => {
    const first = chooseMutants(many, "seed", 6);
    expect(keys(chooseMutants([...many].reverse(), "seed", 6))).toEqual(keys(first));
    expect(first.map((m) => m.path)).toEqual(["src/a.ts", "src/b.ts", "src/c.ts", "src/a.ts", "src/b.ts", "src/c.ts"]);
    expect(first.every((m) => m.tier === 0)).toBe(true);
    expect(keys(chooseMutants(many, "other", 30)).sort()).toEqual(keys(many).sort());
  });

  it("takes a lower tier first, and one per line before a second on any line", () => {
    const list = [mutant(P, 1, 2), mutant(P, 2, 0, 20), mutant(P, 2, 0, 21), mutant(P, 3, 1)];
    expect(chooseMutants(list, "s", 4).map((m) => `${m.line}/${m.tier}`)).toEqual(["2/0", "3/1", "1/2", "2/0"]);
  });

  it("passes over a mutant the check rejects", () => {
    const list = [mutant(P, 1, 0), mutant(P, 2, 0)];
    expect(chooseMutants(list, "s", 2, (m) => m.line !== 1).map((m) => m.line)).toEqual([2]);
  });

  it("seeds from the changed lines' text", () => {
    const read = (text: string) => () => text;
    const changed = new Map([[P, [1]]]);
    expect(seedOf(changed, read("a\nb"))).toBe(seedOf(new Map([[P, [1]]]), read("a\nc")));
    expect(seedOf(changed, read("a\nb"))).not.toBe(seedOf(changed, read("z\nb")));
    expect(seedOf(changed, read("a"))).toMatch(/^[0-9a-f]{12}$/);
  });
});

describe("which tests may reach a file", () => {
  it("names the test for it first, then by import distance, by value imports only", () => {
    expect(valueImports(ts, "tests/x.test.ts", [
      "import { a } from \"../src/a.js\";",
      "import type { B } from \"../src/b.js\";",
      "import { type C } from \"../src/c.js\";",
      "export { d } from \"../src/d.js\";",
      "export type { E } from \"../src/e.js\";",
      "const f = await import(\"../src/f.js\");",
      "import { describe } from \"vitest\";",
      "vi.mock(\"../src/g.js\");",
    ].join("\n"))).toEqual(["../src/a.js", "../src/d.js", "../src/f.js"]);
    const imports = new Map([
      ["src/agent.ts", ["src/a.ts"]],
      ["tests/agent.test.ts", ["src/agent.ts"]],
      ["tests/b.test.ts", ["src/a.ts"]],
      ["tests/z.test.ts", ["src/a.ts"]],
      ["tests/a-helpers.test.ts", ["src/other.ts"]],
      ["tests/far.test.ts", ["tests/helper.ts"]],
      ["tests/helper.ts", ["src/agent.ts"]],
    ]);
    const tests = ["tests/agent.test.ts", "tests/b.test.ts", "tests/z.test.ts", "tests/a-helpers.test.ts", "tests/far.test.ts", "tests/none.test.ts"];
    expect(testsFor(imports, tests, "src/a.ts")).toEqual(["tests/a-helpers.test.ts", "tests/b.test.ts", "tests/z.test.ts", "tests/agent.test.ts", "tests/far.test.ts"]);
  });

  it("takes from each file's list in turn, up to the cap", () => {
    expect(takeInTurn([["t1", "t2", "t3"], ["t2", "t4"], []], 3)).toEqual(["t1", "t2", "t3"]);
    expect(takeInTurn([["t1", "t2", "t3"], ["t2", "t4"], []], 4)).toEqual(["t1", "t2", "t3", "t4"]);
    expect(takeInTurn([["t1", "t2"], ["t3"]], 10)).toEqual(["t1", "t3", "t2"]);
  });
});

describe("the report", () => {
  const base = { path: "src/a.ts", tier: 0, start: 0, end: 1, replacement: "", site: { start: 0, end: 1, kind: "expr" as const } };
  const run = {
    outcomes: [
      { ...base, line: 3, operator: "boundary" as const, original: "if (a < b) {", mutated: "if (a <= b) {", status: "survived" as const, tests: ["tests/a.test.ts", "tests/b.test.ts", "tests/c.test.ts", "tests/d.test.ts"], farther: 12, ms: 4000 },
      { ...base, line: 7, operator: "logical" as const, original: "return a || b;", mutated: "return a && b;", status: "unreached" as const, tests: [], ms: 0 },
      { ...base, line: 9, operator: "equality" as const, original: "x === `|`", mutated: "x !== `|`", status: "killed" as const, tests: ["tests/a.test.ts"], killedBy: "tests/a.test.ts > area > keeps | <b>: expected 1 to be 2", ms: 2000 },
      { ...base, line: 11, operator: "await" as const, original: "await save();", mutated: "save();", status: "timeout" as const, tests: ["tests/a.test.ts"], ms: 6000 },
      { ...base, line: 12, operator: "call" as const, original: "go();", mutated: "{}", status: "skipped" as const, tests: ["tests/a.test.ts"], ms: 0 },
    ],
    possible: 17, files: 1, lines: 9, seed: "0123456789ab", mappedTests: 4, mapMs: 30_500, totalMs: 75_000,
    baselineFailed: ["tests/broken.test.ts"], notes: [],
  };

  it("is pinned", () => {
    expect(report(run)).toBe([
      "## Mutants on changed lines",
      "",
      "**2 of 5 mutants went unnoticed** on the lines this change wrote (9 lines in 1 file, 17 possible mutants, seed `0123456789ab`): 2 killed (1 by timing out), 1 survived, 1 on lines no test reached, 1 not run (time limit).",
      "",
      "Took 1m 15s: 30.5 s to map 4 test files to the changed lines, then 4.0 s per mutant run.",
      "",
      "A mutant that survived, or sits on a line no test reached, is a break in a line this change wrote that no test noticed. For each one, add a test that fails on it, or say in the pull request why it changes nothing. This report is advisory and never fails a check (docs/regression-confidence.md).",
      "",
      "### Survived",
      "",
      "| Where | Break | Original | Mutated | Tests run |",
      "| --- | --- | --- | --- | --- |",
      "| `src/a.ts:3` | boundary moved | `if (a < b) {` | `if (a <= b) {` | `tests/a.test.ts`, `tests/b.test.ts`, `tests/c.test.ts` +1; 12 farther files not run |",
      "",
      "### No test reached the line",
      "",
      "Not run by the test files nearest the changed files (4 mapped).",
      "",
      "| Where | Break | Original | Mutated |",
      "| --- | --- | --- | --- |",
      "| `src/a.ts:7` | && / \\|\\| swapped | `return a \\|\\| b;` | `return a && b;` |",
      "",
      "### Not run",
      "",
      "- 1 mutant: the run's time limit was reached first (`src/a.ts:12`).",
      "",
      "Tests that failed with no mutant applied were left out, in 1 file: `tests/broken.test.ts`.",
      "",
      "<details><summary>Killed (2)</summary>",
      "",
      "| Where | Break | Mutated | Killed by |",
      "| --- | --- | --- | --- |",
      "| `src/a.ts:9` | equality swapped | `` x !== `\\|` `` | tests/a.test.ts > area > keeps \\| &lt;b>: expected 1 to be 2 |",
      "| `src/a.ts:11` | await dropped | `save();` | timed out |",
      "",
      "</details>",
      "",
    ].join("\n"));
  });

  it("says when there is nothing to mutate", () => {
    const empty = { ...run, outcomes: [], baselineFailed: [] };
    expect(report({ ...empty, lines: 0 })).toBe("## Mutants on changed lines\n\nNo line of `src/**/*.ts` changed: nothing to mutate.\n");
    expect(report(empty)).toContain("No mutant on the 9 changed lines of `src/`");
  });
});

describe("a whole run on a throwaway repository", () => {
  let repo: string;
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  };
  const SOURCE = [
    "export function clamp(n: number, lo: number, hi: number): number {",
    "  if (n < lo) return lo;",
    "  if (n > hi) return hi;",
    "  return n;",
    "}",
    "",
  ].join("\n");
  // Added by the change: line 4 is checked by the test, though removing its
  // guard changes nothing; line 5 runs but nothing reads it; line 10 never runs.
  const CHANGED = SOURCE.replace("  return n;", "  if (n === 0) return 0;\n  const spare = n >= 0;\n  void spare;\n  return n;") + "export function unused(n: number): boolean {\n  return n > 1;\n}\n";
  const TEST = [
    "import { expect, it } from \"vitest\";",
    "import { clamp } from \"../src/clamp.js\";",
    "it(\"clamps\", () => {",
    "  expect(clamp(5, 0, 3)).toBe(3);",
    "  expect(clamp(-5, 0, 3)).toBe(0);",
    "  expect(clamp(2, 0, 3)).toBe(2);",
    "  expect(clamp(0, -1, 3)).toBe(0);",
    "});",
    "",
  ].join("\n");

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "mutants-run-"));
    symlinkSync(join(import.meta.dirname, "..", "node_modules"), join(repo, "node_modules"));
    git("init", "-q", "-b", "main");
    git("config", "user.email", "test@example.invalid");
    git("config", "user.name", "test");
    git("config", "commit.gpgsign", "false");
    write(".gitignore", "node_modules\n");
    write("package.json", "{ \"type\": \"module\" }\n");
    write("src/clamp.ts", SOURCE);
    write("tests/clamp.test.ts", TEST);
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    git("checkout", "-q", "-b", "change");
    write("src/clamp.ts", CHANGED);
    git("commit", "-q", "-am", "change");
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(repo, { recursive: true, force: true });
  });

  it("kills what the test checks, reports what it does not, and leaves the tree as it was", async () => {
    const out = join(repo, ".git", "mutants.md");
    const summary = join(repo, ".git", "summary.md");
    expect(await main(["--base", "main", "--out", out, "--workers", "1"], { ...process.env, GITHUB_STEP_SUMMARY: summary }, repo)).toBe(0);
    const text = readFileSync(out, "utf8");
    expect(readFileSync(summary, "utf8")).toBe(text);
    expect(readFileSync(join(repo, "src/clamp.ts"), "utf8")).toBe(CHANGED);
    expect(git("status", "--porcelain")).toBe("");
    expect(text).toContain("**6 of 8 mutants went unnoticed** on the lines this change wrote (6 lines in 1 file, 8 possible mutants");
    expect(text).toContain("2 killed, 4 survived, 2 on lines no test reached.");
    expect(text).toContain("to map 1 test file to the changed lines");
    const rows = text.split("\n").filter((l) => l.startsWith("| `src/"));
    expect(rows).toEqual([
      "| `src/clamp.ts:5` | boundary moved | `const spare = n >= 0;` | `const spare = n > 0;` | `tests/clamp.test.ts` |",
      "| `src/clamp.ts:4` | guard removed | `if (n === 0) return 0;` | `if (n === 0) {}` | `tests/clamp.test.ts` |",
      "| `src/clamp.ts:4` | literal changed | `if (n === 0) return 0;` | `if (n === 1) return 0;` | `tests/clamp.test.ts` |",
      "| `src/clamp.ts:5` | literal changed | `const spare = n >= 0;` | `const spare = n >= 1;` | `tests/clamp.test.ts` |",
      "| `src/clamp.ts:10` | boundary moved | `return n > 1;` | `return n >= 1;` |",
      "| `src/clamp.ts:10` | literal changed | `return n > 1;` | `return n > 0;` |",
      "| `src/clamp.ts:4` | equality swapped | `if (n !== 0) return 0;` | tests/clamp.test.ts > clamps: expected +0 to be 2 // Object.is equality |",
      "| `src/clamp.ts:4` | literal changed | `if (n === 0) return 1;` | tests/clamp.test.ts > clamps: expected 1 to be +0 // Object.is equality |",
    ]);
  }, 120_000);
});
