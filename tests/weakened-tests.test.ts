import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { analyse, globToRegExp, needsReview, pairRenames } from "../scripts/weakened-tests/detect.mjs";
import { report, statedReasons } from "../scripts/weakened-tests/report.mjs";
import { main } from "../scripts/weakened-tests.mjs";

// The guard against PRs that weaken the tests (scripts/weakened-tests.mjs,
// docs/regression-confidence.md): each kind it reports, the reasons it reads,
// the verdict, and the git plumbing on a throwaway repository.

type Files = Record<string, string>;
const AREAS = JSON.parse(readFileSync(join(import.meta.dirname, "../scripts/weakened-tests/hard-to-undo.json"), "utf8"));

// Written in two halves so this file's own text holds none of the comments it counts.
const DISABLE = "// eslint" + "-disable-next-line no-console";
const pin = (id: string) => `pin${"ned"}("${id}")`;

function tree(files: Files) {
  return {
    read: (path: string) => files[path],
    grep: (pattern: RegExp, prefix: string) => Object.keys(files).filter((p) => p.startsWith(prefix) && pattern.test(files[p])),
  };
}

/** The changes between two trees, lines counted as a multiset (enough for these cases). */
function changesOf(base: Files, head: Files) {
  const lines = (text = "") => text.split("\n").filter(Boolean);
  return [...new Set([...Object.keys(base), ...Object.keys(head)])].filter((p) => base[p] !== head[p]).sort().map((path) => {
    const was = lines(base[path]);
    const now = lines(head[path]);
    const left = [...was];
    let added = 0;
    for (const line of now) {
      const i = left.indexOf(line);
      if (i >= 0) left.splice(i, 1);
      else added += 1;
    }
    const status: "A" | "M" | "D" = base[path] === undefined ? "A" : head[path] === undefined ? "D" : "M";
    return { path, status, added, deleted: left.length };
  });
}

function findings(base: Files, head: Files) {
  return analyse({ changes: changesOf(base, head), base: tree(base), head: tree(head), areas: AREAS, ts }).findings.map((f) => `${f.kind} | ${f.path} | ${f.detail}`);
}

const file = (...tests: string[]) => `import { describe, expect, it } from "vitest";\n\ndescribe("area", () => {\n${tests.join("\n")}\n});\n`;
const T = "tests/a.test.ts";

describe("removed tests and test files", () => {
  const one = `  it("keeps the order", () => {\n    expect(1).toBe(1);\n  });`;
  const two = `  it("drops nothing", () => {\n    expect(2).toBe(2);\n  });`;

  it("reports a test whose title is gone", () => {
    expect(findings({ [T]: file(one, two) }, { [T]: file(one) })).toEqual([`removed tests | ${T} | removed: "drops nothing"`]);
  });

  it("does not report a test moved within its file, reformatted, or moved to another file", () => {
    const reformatted = `  it(\n    "drops nothing",\n    () => { expect(2).toBe(2); },\n  );`;
    expect(findings({ [T]: file(one, two) }, { [T]: file(reformatted, one) })).toEqual([]);
    expect(findings({ [T]: file(one, two) }, { [T]: file(one), "tests/b.test.ts": file(two) })).toEqual([]);
  });

  it("takes a reworded title as a rename, and reports it only when its assertions fell", () => {
    const reworded = `  it("drops nothing at all, even on a retry", () => {\n    expect(2).toBe(2);\n  });`;
    expect(findings({ [T]: file(one, two) }, { [T]: file(one, reworded) })).toEqual([]);
    const weaker = `  it("drops nothing at all, even on a retry", () => {});`;
    expect(findings({ [T]: file(one, two) }, { [T]: file(one, weaker) })).toEqual([`assertions | ${T} | assertions fell from 1 to 0: "drops nothing", renamed "drops nothing at all, even on a retry"`]);
  });

  it("pairs a rename only with a title that shares its words", () => {
    expect(pairRenames(["archives the snapshot when asked"], ["sends the owner a notice"])).toEqual({ pairs: [], unpaired: ["archives the snapshot when asked"] });
    expect(pairRenames(["F3: started at the crash: not run again"], ["started at the crash: run again once"]).pairs).toHaveLength(1);
  });

  it("reports a deleted test file unless every test in it is found in another", () => {
    expect(findings({ [T]: file(one, two) }, {})).toEqual([`deleted test files | ${T} | deleted; 2 of its 2 tests are found in no other test file: "keeps the order", "drops nothing"`]);
    expect(findings({ [T]: file(one, two) }, { "tests/b.test.ts": file(one, two) })).toEqual([]);
    // Renamed out of the test glob: vitest no longer runs it.
    expect(findings({ [T]: file(one) }, { "tests/a.ts": file(one) })).toEqual([`deleted test files | ${T} | deleted; 1 of its 1 tests are found in no other test file: "keeps the order"`]);
  });

  it("counts it.each and template titles by their text", () => {
    const each = `  it.each([1, 2])("handles %i", (n) => {\n    expect(n).toBeGreaterThan(0);\n  });`;
    const template = "  it(`names ${'x'}`, () => {\n    expect(1).toBe(1);\n  });";
    expect(findings({ [T]: file(one, each, template) }, { [T]: file(one) })).toEqual([
      `removed tests | ${T} | removed: "handles %i"`,
      `removed tests | ${T} | removed: "\`names \${'x'}\`"`,
    ]);
  });
});

describe("skips", () => {
  const plain = `  it("runs", () => {\n    expect(1).toBe(1);\n  });`;
  const cases: Array<[string, string, string]> = [
    ["it.skip", `  it.skip("runs", () => {\n    expect(1).toBe(1);\n  });`, "it.skip: runs"],
    ["it.todo", `  it.todo("runs");`, "it.todo: runs"],
    ["a test with no body", `  it("runs");`, "it: runs"],
    ["xit", `  xit("runs", () => {\n    expect(1).toBe(1);\n  });`, "xit: runs"],
    ["it.skipIf", `  it.skipIf(process.platform !== "darwin")("runs", () => {\n    expect(1).toBe(1);\n  });`, `it.skipIf(process.platform!=="darwin"): runs`],
    ["it.runIf", `  it.runIf(sandboxed)("runs", () => {\n    expect(1).toBe(1);\n  });`, "it.runIf(sandboxed): runs"],
    ["the test context's skip()", `  it("runs", (ctx) => {\n    if (process.env.CI) ctx.skip();\n    expect(1).toBe(1);\n  });`, "skip() at run time in: runs"],
    ["skip() taken from the context", `  it("runs", ({ skip }) => {\n    skip();\n    expect(1).toBe(1);\n  });`, "skip() at run time in: runs"],
  ];
  it.each(cases)("reports %s", (_name, after, detail) => {
    expect(findings({ [T]: file(plain) }, { [T]: file(after) })).toEqual([`skips | ${T} | new skip: ${detail}`]);
  });

  it("reports describe.skip, and not a skip that was there already", () => {
    const skipped = `describe.skip("all", () => {\n${plain}\n});\n`;
    expect(findings({ [T]: plain }, { [T]: skipped })).toEqual([`skips | ${T} | new skip: describe.skip: all`]);
    expect(findings({ [T]: skipped }, { [T]: `${skipped}\n// a comment\n` })).toEqual([]);
  });

  it("does not take a helper called skip for a skip", () => {
    const helper = `  it("runs", () => {\n    const clock = { skip: (ms: number) => ms };\n    clock.skip(60_000);\n    expect(1).toBe(1);\n  });`;
    expect(findings({ [T]: file(plain) }, { [T]: file(helper) })).toEqual([]);
  });

  it("reports a test quarantined, and a pattern excluded from the run", () => {
    const entry = (test: string) => JSON.stringify([{ file: "tests/e2e/chat.e2e.ts", test, since: "2026-12-01", failure: "timeout" }]);
    expect(findings({ "tests/e2e/quarantine.json": "[]" }, { "tests/e2e/quarantine.json": entry("opens") })).toEqual([`skips | tests/e2e/quarantine.json | quarantined: tests/e2e/chat.e2e.ts: "opens"`]);
    const config = (exclude: string) => `export default defineConfig({ test: { exclude: [...configDefaults.exclude, ${exclude}] } });\n`;
    expect(findings({ "vitest.config.ts": config(`"a/**"`) }, { "vitest.config.ts": config(`"a/**", "tests/slow*.test.ts"`) })).toEqual(["skips | vitest.config.ts | excluded from the run: tests/slow*.test.ts"]);
  });
});

describe("assertions", () => {
  it("reports a test whose expect calls fell, counting an aliased expect and assert helpers", () => {
    const before = `  it("holds", async () => {\n    expect(a).toBe(1);\n    await browserExpect.poll(() => b).toBe(2);\n    assertRefused(c);\n  });`;
    const after = `  it("holds", async () => {\n    expect(a).toBe(1);\n  });`;
    expect(findings({ [T]: file(before) }, { [T]: file(after) })).toEqual([`assertions | ${T} | assertions fell from 3 to 1 in "holds"`]);
  });

  it("does not count the matchers chained on an expect", () => {
    const before = `  it("holds", () => {\n    expect(a).toBe(1);\n  });`;
    const after = `  it("holds", () => {\n    expect(a).not.toBe(2);\n    expect(b).toEqual(expect.any(Number));\n  });`;
    expect(findings({ [T]: file(before) }, { [T]: file(after) })).toEqual([]);
  });
});

describe("fixtures", () => {
  it("reports a fixture or snapshot that lost lines, not one that only gained them or is new", () => {
    expect(findings({ "tests/fixtures/pin.json": "a\nb\n" }, { "tests/fixtures/pin.json": "a\nc\n" })).toEqual(["fixtures | tests/fixtures/pin.json | rewritten: +1 -1 lines"]);
    expect(findings({ "tests/__snapshots__/x.test.ts.snap": "a\n" }, {})).toEqual(["fixtures | tests/__snapshots__/x.test.ts.snap | deleted (1 lines)"]);
    expect(findings({ "tests/__snapshots__/x.test.ts.snap": "a\n" }, { "tests/__snapshots__/x.test.ts.snap": "a\nb\n" })).toEqual([]);
    expect(findings({}, { "tests/fixtures/new.json": "a\n" })).toEqual([]);
  });
});

describe("baselines", () => {
  const suppressions = (count: number, rule = "complexity") => JSON.stringify({ "src/a.ts": { [rule]: { count } } });
  const eslint = (body: string) => `export default [{ rules: { ${body} } }];\n`;

  it("reports eslint-suppressions.json growing, not shrinking, and not a new rule's starting list", () => {
    expect(findings({ "eslint-suppressions.json": suppressions(1) }, { "eslint-suppressions.json": suppressions(2) })).toEqual(["baselines | eslint-suppressions.json | suppressions grew: src/a.ts: complexity 1 to 2"]);
    expect(findings({ "eslint-suppressions.json": suppressions(2) }, { "eslint-suppressions.json": suppressions(1) })).toEqual([]);
    expect(findings({ "eslint-suppressions.json": "{}" }, { "eslint-suppressions.json": suppressions(1) })).toEqual(["baselines | eslint-suppressions.json | new suppression: src/a.ts: complexity (1)"]);
    const base = { "eslint-suppressions.json": "{}", "eslint.config.js": eslint(`complexity: ["error", 25]`) };
    const head = { "eslint-suppressions.json": suppressions(4, "local/no-wait"), "eslint.config.js": eslint(`complexity: ["error", 25], "local/no-wait": "error"`) };
    expect(findings(base, head)).toEqual([]);
  });

  it("reports the coverage floor falling", () => {
    const config = (lines: number) => `export default defineConfig({ test: { coverage: { thresholds: { statements: 86, lines: ${lines} } } } });\n`;
    expect(findings({ "vitest.config.ts": config(89) }, { "vitest.config.ts": config(88.5) })).toEqual(["baselines | vitest.config.ts | coverage threshold lines went from 89 to 88.5"]);
    expect(findings({ "vitest.config.ts": config(89) }, { "vitest.config.ts": config(90) })).toEqual([]);
  });

  it("reports a lint limit raised", () => {
    const base = { "eslint.config.js": eslint(`complexity: ["error", 25], "max-lines": ["error", { max: 800, skipBlankLines: true }]`) };
    const head = { "eslint.config.js": eslint(`complexity: ["error", 30], "max-lines": ["error", { max: 900, skipBlankLines: true }]`) };
    expect(findings(base, head)).toEqual([
      "baselines | eslint.config.js | rule complexity: limit raised from 25 to 30",
      "baselines | eslint.config.js | rule max-lines: limit raised from 800 to 900",
    ]);
  });

  it("reports the declared-only count and the quarantine limits rising", () => {
    const meta = (n: number) => `const DECLARED_ONLY_COUNT = ${n};\n`;
    expect(findings({ "tests/audience-matrix-meta.test.ts": meta(265) }, { "tests/audience-matrix-meta.test.ts": meta(266) })).toEqual(["baselines | tests/audience-matrix-meta.test.ts | audience matrix declared-only cells DECLARED_ONLY_COUNT went from 265 to 266"]);
    expect(findings({ "tests/audience-matrix-meta.test.ts": meta(265) }, { "tests/audience-matrix-meta.test.ts": meta(260) })).toEqual([]);
    const limits = (n: number) => `const MAX_ENTRIES = ${n};\nconst MAX_AGE_DAYS = 14;\n`;
    expect(findings({ "tests/e2e-quarantine.test.ts": limits(3) }, { "tests/e2e-quarantine.test.ts": limits(5) })).toEqual(["baselines | tests/e2e-quarantine.test.ts | quarantine limit MAX_ENTRIES went from 3 to 5"]);
  });

  it("reports a known-hole or pinned-finding list growing", () => {
    const open = (...ids: string[]) => `const KNOWN_OPEN: readonly string[] = [${ids.map((id) => `"${id}"`).join(", ")}];\n`;
    const P = "tests/gate.test.ts";
    expect(findings({ [P]: open() }, { [P]: open("group :: read") })).toEqual([`baselines | ${P} | KNOWN_OPEN (known holes and pinned findings) grew from 0 to 1 entries`]);
    const pinned = (body: string) => `const PINNED = { ${body} };\n`;
    expect(findings({ [P]: pinned("a: false") }, { [P]: pinned("a: true") })).toEqual([]);
    expect(findings({ [P]: pinned("a: false") }, { [P]: pinned("a: false, b: true") })).toEqual([`baselines | ${P} | PINNED (known holes and pinned findings) grew from 1 to 2 entries`]);
  });

  it("reports a harness finding newly pinned, not one pinned before in another file", () => {
    const P = "tests/store-findings.test.ts";
    const test = (id: string) => file(`  it("x", () => {\n    expect(1, ${pin(id)}).toBe(1);\n  });`);
    expect(findings({ [P]: file() }, { [P]: test("R9") })).toEqual([`baselines | ${P} | new harness finding pinned as today's behaviour: R9`]);
    expect(findings({ [P]: file(), "tests/other.test.ts": test("R9") }, { [P]: test("R9"), "tests/other.test.ts": test("R9") })).toEqual([]);
  });
});

describe("lint", () => {
  const eslint = (body: string) => `export default [{ rules: { ${body} } }, { files: ["src/a.ts"], rules: { complexity: ["error", 25] } }];\n`;

  it("reports a rule turned down or off, not one added at warn", () => {
    expect(findings({ "eslint.config.js": eslint(`"no-console": "error"`) }, { "eslint.config.js": eslint(`"no-console": "warn"`) })).toEqual(["lint | eslint.config.js | rule no-console: error became warn"]);
    expect(findings({ "eslint.config.js": eslint(`"no-console": "error"`) }, { "eslint.config.js": eslint(`"no-console": "error", complexity: "off"`) })).toEqual(["lint | eslint.config.js | rule complexity: error 25 became off, error 25"]);
    expect(findings({ "eslint.config.js": eslint(`"no-console": "error"`) }, { "eslint.config.js": eslint("") })).toEqual(["lint | eslint.config.js | rule no-console: error became absent"]);
    expect(findings({ "eslint.config.js": eslint("") }, { "eslint.config.js": eslint(`"no-alert": "warn"`) })).toEqual([]);
  });

  it("reports a new eslint-disable comment", () => {
    expect(findings({ "src/a.ts": "log();\n" }, { "src/a.ts": `${DISABLE}\nlog();\n` })).toEqual(["lint | src/a.ts | eslint-disable comments: 0 to 1"]);
  });
});

describe("the guard itself and the paths that need a person's review", () => {
  it("reports a change to the guard's own files, and marks it for review", () => {
    const changes = changesOf({ "scripts/weakened-tests.mjs": "a\n" }, { "scripts/weakened-tests.mjs": "b\n" });
    const result = analyse({ changes, base: tree({}), head: tree({}), areas: AREAS, ts });
    expect(result.findings).toEqual([{ kind: "guard", path: "scripts/weakened-tests.mjs", detail: "changes what checks a pull request" }]);
    expect(result.review.map((r) => r.reason)).toEqual(["CI and the weakened-tests guard: what checks a pull request"]);
  });

  it("matches the listed paths, and only those", () => {
    expect(needsReview(["src/db/schema.ts", "src/permissions/group-policy.ts", "src/agent/audience.ts", "src/agent/subagent-audiences.ts", "src/web/http.ts", "docs/x.md"], AREAS)).toEqual([
      { reason: "who may read private memory", paths: ["src/agent/audience.ts", "src/agent/subagent-audiences.ts"] },
      { reason: "a group's sandbox and what it may reach", paths: ["src/permissions/group-policy.ts"] },
      { reason: "a schema migration, which a released daemon cannot take back", paths: ["src/db/schema.ts"] },
    ]);
    expect(globToRegExp("src/lcm/**").test("src/lcm/deep/a.ts")).toBe(true);
    expect(globToRegExp("src/agent/*audience*").test("src/agent/x/audience.ts")).toBe(false);
    expect(globToRegExp("**/a.ts").test("a.ts")).toBe(true);
  });

  it("names only files that exist in the repository", () => {
    const listed = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { cwd: join(import.meta.dirname, ".."), encoding: "utf8" }).split("\n");
    for (const area of AREAS as Array<{ paths: string[] }>) {
      for (const glob of area.paths) expect(listed.some((p) => globToRegExp(glob).test(p)), glob).toBe(true);
    }
  });

  it("a docs-only change has no finding", () => {
    expect(findings({ "docs/a.md": "a\n", "README.md": "x\n" }, { "docs/a.md": "b\n", "README.md": "y\n" })).toEqual([]);
  });
});

describe("the reasons a pull request states", () => {
  it("reads one line per kind under the heading, and stops at the next heading", () => {
    const body = "## Why\n\ntext\n\n## Tests weakened\n\n- removed tests: the feature is gone\n- `fixtures`: the pin follows the new option\n- skips: <why>\n- lint: n/a\n\n## Evidence\n\n- baselines: not under the heading\n";
    expect([...statedReasons(body)]).toEqual([["removed tests", "the feature is gone"], ["fixtures", "the pin follows the new option"]]);
  });

  it("ignores the template's commented example, and an empty description", () => {
    expect(statedReasons("<!--\n## Tests weakened\n\n- removed tests: because\n-->\n").size).toBe(0);
    expect(statedReasons(null).size).toBe(0);
    expect(statedReasons("### tests weakened\r\n* Assertions: one test checks the whole list now\r\n").get("assertions")).toBe("one test checks the whole list now");
  });
});

describe("the verdict", () => {
  const found = [{ kind: "removed tests" as const, path: T, detail: `removed: "x"` }, { kind: "fixtures" as const, path: "tests/fixtures/a.json", detail: "rewritten: +1 -1 lines" }];

  it("fails on a pull request while a kind has no reason, and lists the reason beside a kind that has one", () => {
    const partly = report({ findings: found, review: [], reasons: new Map([["fixtures", "the pin follows the new option"]]), enforce: true });
    expect(partly.fail).toBe(true);
    expect(partly.missing).toEqual(["removed tests"]);
    expect(partly.markdown).toContain("| fixtures | 1 | the pin follows the new option |");
    expect(partly.markdown).toContain("- removed tests: <why>");
    const all = report({ findings: found, review: [], reasons: new Map([["fixtures", "a"], ["removed tests", "the feature is gone"]]), enforce: true });
    expect(all.fail).toBe(false);
    expect(all.markdown).toContain("| removed tests | 1 | the feature is gone |");
  });

  it("reports and does not fail without a pull request, and puts the review marker first", () => {
    const result = report({ findings: found, review: [{ reason: "credentials", paths: ["src/credentials/store.ts"] }], reasons: new Map(), enforce: false });
    expect(result.fail).toBe(false);
    expect(result.markdown.split("\n")[2]).toBe("**Needs a person's review:** credentials.");
    expect(report({ findings: [], review: [], reasons: new Map(), enforce: true }).fail).toBe(false);
  });
});

describe("on a git repository", () => {
  let repo: string;
  let out: string;
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  };
  const run = (args: string[], env: Record<string, string> = {}) => main(["--base", "main", ...args], env, repo);

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "weakened-"));
    git("init", "-q", "-b", "main");
    git("config", "user.email", "test@example.invalid");
    git("config", "user.name", "test");
    git("config", "commit.gpgsign", "false");
    write(T, file(`  it("keeps", () => {\n    expect(1).toBe(1);\n  });`, `  it("drops", () => {\n    expect(2).toBe(2);\n  });`));
    write("tests/fixtures/pin.bin", "\u0000\u0001");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    git("checkout", "-q", "-b", "change");
    write(T, file(`  it("keeps", () => {\n    expect(1).toBe(1);\n  });`));
    write("tests/fixtures/pin.bin", "\u0000\u0002");
    write("src/db/schema.ts", "export {};\n");
    git("add", "-A");
    git("commit", "-q", "-m", "change");
    out = "";
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { out += String(chunk); return true; });
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(repo, { recursive: true, force: true });
  });

  it("compares with the merge base, and fails on a pull request until each kind has a reason", () => {
    const body = join(repo, ".git", "body.md");
    writeFileSync(body, "## Tests weakened\n\n- removed tests: merged into keeps\n");
    expect(run(["--body-file", body])).toBe(1);
    expect(out).toContain(`| removed tests | \`${T}\` | removed: "drops" |`);
    expect(out).toContain("| fixtures | `tests/fixtures/pin.bin` | binary file changed |");
    expect(out).toContain("**Needs a person's review:** a schema migration");
    writeFileSync(body, "## Tests weakened\n\n- removed tests: merged into keeps\n- fixtures: the pin's new bytes\n");
    expect(run(["--body-file", body])).toBe(0);
  });

  it("reads the description from a pull request event, and reports only on a push or for Dependabot", () => {
    const event = join(repo, ".git", "event.json");
    const summary = join(repo, ".git", "summary.md");
    const output = join(repo, ".git", "output");
    writeFileSync(event, JSON.stringify({ pull_request: { body: "no reasons", user: { login: "someone" } } }));
    const env = { GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: event, GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: output };
    expect(run([], env)).toBe(1);
    expect(readFileSync(summary, "utf8")).toContain("**This check fails**");
    expect(readFileSync(output, "utf8")).toBe("needs-review=true\n");
    writeFileSync(event, JSON.stringify({ pull_request: { body: null, user: { login: "dependabot[bot]" } } }));
    expect(run([], env)).toBe(0);
    expect(run([], { ...env, GITHUB_EVENT_NAME: "push" })).toBe(0);
  });

  it("prints only the marker with --marker-only", () => {
    const output = join(repo, ".git", "output");
    expect(run(["--marker-only"], { GITHUB_OUTPUT: output })).toBe(0);
    expect(out).toBe("Needs a person's review: a schema migration, which a released daemon cannot take back\n");
    expect(readFileSync(output, "utf8")).toBe("needs-review=true\n");
  });
});
