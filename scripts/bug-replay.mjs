/**
 * The historical bug replay (`npm run replay -- --all`): each past defect put
 * back into today's code, and today's tests run against it.
 * docs/regression-confidence.md says what the two verdicts mean.
 *
 * A case (tests/fixtures/bug-replay/cases.json) names the commit that fixed a
 * defect. For each case, in a scratch clone of HEAD:
 *
 * 1. The defect: `<commit>.patch` from the `--patches` folder applied, when a
 *    hand-written one exists; otherwise the fix's change to `src/` and
 *    `web/src/` reversed (`git apply -R`, then `--3way`). Tests are never
 *    touched. A patch that does not apply is `stale`; one that applies but
 *    does not type-check is `not expressible` (its tests still run, and are
 *    shown in brackets, not counted).
 * 2. The test files: those the fix added or changed, as they are today; the
 *    nearest by import to each changed file (mutants/select.mjs); and each
 *    standing check (verdict.mjs CHECKS) that reaches a changed file by
 *    import. Plus, for Class, each test file the fix changed as it was
 *    before the fix, run beside today's.
 * 3. One run of those files with no defect (cached across cases by content),
 *    one with the defect, and the new failures run once more with no defect:
 *    a failure that repeats is not counted.
 * 4. Recurrence: a new failure in today's files. Class: a new failure outside
 *    the fix's own files, or in their versions from before the fix.
 *
 * Browser tests the fix touched run too (one file at a time, against a build
 * of the web UI with the defect), unless --no-e2e.
 *
 * The scratch clone lives under --work (default: the system temp directory)
 * and is removed at the end and on SIGINT/SIGTERM. The working tree is never
 * written. Results are written after each case, so a long run can be read
 * while it goes.
 *
 *   --case <id>      a case: PR number, PR with part (1121a), or commit prefix; repeatable
 *   --all            every case
 *   --out <dir>      write results.json and results.md here
 *   --minutes <n>    test time a case may take with the defect; default 4
 *   --nearest <n>    nearest test files at most; default 8
 *   --workers <n>    vitest workers; default 2
 *   --work <dir>     where the scratch clone goes
 *   --cases <file>   the cases file; default tests/fixtures/bug-replay/cases.json
 *   --patches <dir>  hand-written defect patches, `<commit>.patch`; none by default
 *   --no-e2e         skip browser tests
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { beforeName, caseId, isE2eTest, isUnitTest, parseCases, parseNameStatus, patchPaths, pickCases } from "./bug-replay/cases.mjs";
import { report } from "./bug-replay/report.mjs";
import { checkOf, confirm, judge, newFailures } from "./bug-replay/verdict.mjs";
import { killGroup, loadTypeScript, resolveImport, runVitest } from "./mutants/run.mjs";
import { takeInTurn, testsFor, valueImports } from "./mutants/select.mjs";

/** @typedef {import("./bug-replay/cases.mjs").Case} Case */
/** @typedef {import("./bug-replay/report.mjs").Outcome} Outcome */
/** @typedef {import("./bug-replay/verdict.mjs").ModuleResult} ModuleResult */

const progress = (line) => process.stderr.write(`replay: ${line}\n`);
const SOURCE = /^(src|web\/src)\/.+\.tsx?$/;
/** How long the run with no defect may take, as a multiple of a case's limit: the first case fills the cache. */
const BASELINE_FACTOR = 3;

function git(cwd, args, input) {
  return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 512 * 1024 * 1024, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"], ...(input === undefined ? {} : { input }) });
}

/** Whether a git command succeeds, without throwing. */
function gitOk(cwd, args) {
  return spawnSync("git", args, { cwd, stdio: "ignore" }).status === 0;
}

const sha1 = (text) => createHash("sha1").update(text).digest("hex");

/**
 * The repo files a file imports by value, with the web UI's `@/` alias.
 * @param {typeof import("typescript")} ts
 */
function importsOf(ts, root, path, text) {
  return valueImports(ts, path, text.replace(/(from\s+|import\s*\(\s*)(["'])@\//g, (_, lead, q) => `${lead}${q}${"../".repeat(path.split("/").length - 1)}web/src/`))
    .map((s) => resolveImport(root, path, s))
    .filter((x) => x !== undefined);
}

/** @param {string[]} argv @returns {Promise<number>} the exit code */
export async function main(argv, env = process.env, cwd = process.cwd()) {
  const { values } = parseArgs({ args: argv, options: {
    case: { type: "string", multiple: true },
    all: { type: "boolean", default: false },
    out: { type: "string" },
    minutes: { type: "string", default: "4" },
    nearest: { type: "string", default: "8" },
    workers: { type: "string", default: "2" },
    work: { type: "string" },
    cases: { type: "string" },
    patches: { type: "string" },
    "no-e2e": { type: "boolean", default: false },
  } });
  const numbers = { minutes: Number(values.minutes), nearest: Number(values.nearest), workers: Number(values.workers) };
  const bad = Object.entries(numbers).filter(([, n]) => !(n > 0));
  if (bad.length > 0) {
    process.stderr.write(`not a positive number: ${bad.map(([k]) => k).join(", ")}\n`);
    return 1;
  }
  const root = git(cwd, ["rev-parse", "--show-toplevel"]).trim();
  const head = git(root, ["rev-parse", "HEAD"]).trim();
  const casesFile = values.cases ? resolve(cwd, values.cases) : join(root, "tests", "fixtures", "bug-replay", "cases.json");
  /** @type {Case[]} */
  let chosen;
  try {
    const cases = parseCases(readFileSync(casesFile, "utf8"));
    chosen = values.all ? cases : pickCases(cases, values.case ?? []);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  if (chosen.length === 0) {
    process.stderr.write("no case chosen: give --case <id> or --all\n");
    return 1;
  }
  const limitMs = numbers.minutes * 60_000;
  const e2e = !values["no-e2e"];
  const out = values.out ? resolve(cwd, values.out) : undefined;
  if (out) mkdirSync(out, { recursive: true });

  const work = mkdtempSync(join(values.work ? resolve(cwd, values.work) : tmpdir(), "tomo-replay-"));
  const repo = join(work, "repo");
  const temp = join(work, "run");
  mkdirSync(temp);
  /** @type {import("node:child_process").ChildProcess | undefined} */
  let current;
  const cleanup = () => rmSync(work, { recursive: true, force: true });
  const onSignal = (signal) => {
    if (current) killGroup(current);
    cleanup();
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  const track = (child) => { current = child; };
  const started = Date.now();
  /** @type {Outcome[]} */
  const outcomes = [];
  const write = () => {
    const markdown = report(outcomes, { head, minutes: numbers.minutes, totalMs: Date.now() - started });
    if (out) {
      writeFileSync(join(out, "results.json"), `${JSON.stringify({ head, minutes: numbers.minutes, totalMs: Date.now() - started, outcomes }, null, 2)}\n`);
      writeFileSync(join(out, "results.md"), markdown);
    }
    return markdown;
  };

  try {
    git(work, ["clone", "--shared", "--quiet", "--no-checkout", root, repo]);
    git(repo, ["checkout", "--quiet", "--detach", head]);
    symlinkSync(join(root, "node_modules"), join(repo, "node_modules"));
    const ts = loadTypeScript(repo);
    const read = (path) => readFileSync(join(repo, path), "utf8");
    const listed = git(repo, ["ls-files", "--", "src", "web/src", "tests"]).split("\n").filter((p) => /\.tsx?$/.test(p));
    /** @type {Map<string, string[]>} */
    const imports = new Map(listed.map((p) => [p, importsOf(ts, repo, p, read(p))]));
    const unitTests = listed.filter(isUnitTest);
    const blobs = new Map(git(repo, ["ls-tree", "-r", "HEAD", "--", "tests"]).split("\n").filter(Boolean).map((l) => {
      const [meta = "", path = ""] = l.split("\t");
      return [path, meta.split(" ")[2] ?? ""];
    }));

    /** Results with no defect, by file and content. @type {Map<string, ModuleResult>} */
    const cache = new Map();
    /** Test files whose run with no defect raised an unhandled error (null: a file vitest did not name). @type {Set<string | null>} */
    const errorBaseline = new Set();
    /** The web UI build in the scratch clone: HEAD's, the defect's, or none yet. */
    let built = "none";

    const reset = () => {
      git(repo, ["reset", "--quiet", "--hard", head]);
      git(repo, ["clean", "-fdq", "--", "src", "web/src", "tests"]);
    };
    /** @returns {{ how: string } | { conflicts: string[] }} */
    const apply = (patchFile, reverse, label) => {
      const r = reverse ? ["-R"] : [];
      if (gitOk(repo, ["apply", ...r, "--check", patchFile])) {
        git(repo, ["apply", ...r, patchFile]);
        return { how: label };
      }
      if (gitOk(repo, ["apply", ...r, "--3way", patchFile]) && git(repo, ["diff", "--name-only", "--diff-filter=U"]).trim() === "") return { how: `${label}, 3-way` };
      const conflicts = git(repo, ["diff", "--name-only", "--diff-filter=U"]).split("\n").filter(Boolean);
      reset();
      return { conflicts: conflicts.length > 0 ? conflicts : ["(the patch does not apply)"] };
    };
    const typecheck = (paths) => {
      const errors = [];
      const projects = [];
      if (paths.some((p) => p.startsWith("src/"))) projects.push("tsconfig.json");
      if (paths.some((p) => p.startsWith("web/src/"))) projects.push("web/tsconfig.json");
      for (const project of projects) {
        const r = spawnSync(process.execPath, [join(repo, "node_modules", "typescript", "bin", "tsc"), "--noEmit", "-p", project], { cwd: repo, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
        if (r.status !== 0) errors.push(...`${r.stdout}${r.stderr}`.split("\n").filter((l) => /error TS/.test(l)).slice(0, 5));
      }
      return errors;
    };
    const build = (state) => {
      if (built === state) return true;
      for (const config of ["web/vite.config.ts", "web/vite.embed.config.ts"]) {
        const r = spawnSync(process.execPath, [join(repo, "node_modules", "vite", "bin", "vite.js"), "build", "--config", config], { cwd: repo, stdio: "ignore" });
        if (r.status !== 0) {
          built = "none";
          return false;
        }
      }
      built = state;
      return true;
    };
    /** @returns {Promise<{ modules?: ModuleResult[], errorFiles: (string | null)[], timedOut: boolean, error?: string, ms: number }>} */
    const run = async (files, limit, config) => {
      if (files.length === 0) return { modules: [], errorFiles: [], timedOut: false, ms: 0 };
      const r = await runVitest({ root: repo, tests: files.map((f) => ({ file: join(repo, f) })), sources: {}, workers: numbers.workers, bail: 0, hits: false, ...(config ? { config: join(repo, config) } : {}) }, temp, limit, env, track);
      const rel = (f) => (isAbsolute(f) ? relative(repo, f) : f);
      return {
        ...(r.modules ? { modules: r.modules.map((m) => ({ file: rel(m.file), state: m.state, tests: m.tests.map((t) => ({ name: t.name, state: t.state, ...(t.error ? { error: t.error } : {}) })) })) } : {}),
        errorFiles: (r.errorFiles ?? Array.from({ length: r.errors ?? 0 }, () => null)).map((f) => (f ? rel(f) : null)),
        timedOut: r.timedOut,
        ...(r.error ? { error: r.error } : {}),
        ms: r.ms,
      };
    };

    /** @param {Case} c @returns {Promise<Outcome>} */
    const replay = async (c) => {
      reset();
      const notes = [];
      const fixture = values.patches ? join(resolve(cwd, values.patches), `${c.commit}.patch`) : undefined;
      const hand = fixture !== undefined && existsSync(fixture);
      let patch;
      try {
        patch = hand ? readFileSync(fixture, "utf8") : git(root, ["diff", "--binary", `${c.commit}^1`, c.commit, "--", "src", "web/src", ":(exclude,glob)**/*.md"]);
      } catch (error) {
        return { case: c, status: "error", notes: [`the fix commit cannot be read here: ${String(error).split("\n")[0]}`], ms: 0 };
      }
      if (patch.trim() === "") return { case: c, status: "outside", ms: 0 };
      const patchFile = join(temp, "case.patch");
      writeFileSync(patchFile, patch);
      const paths = patchPaths(patch);
      const first = apply(patchFile, !hand, hand ? "hand-written" : "reverse");
      if ("conflicts" in first) return { case: c, status: "stale", conflicts: first.conflicts, ms: 0 };
      const applied = first.how;
      const typeErrors = typecheck(paths);
      reset();

      // The fix's own tests, as git records them.
      const own = parseNameStatus(git(root, ["diff", "--name-status", "-M", `${c.commit}^1`, c.commit, "--", "tests"]));
      const exists = (p) => existsSync(join(repo, p));
      const ownTests = own.filter((x) => (isUnitTest(x.path) || isE2eTest(x.path)) && x.status !== "deleted");
      for (const x of ownTests) if (!exists(x.path)) notes.push(`the fix's test file ${x.path} is gone today`);
      const helpers = own.filter((x) => !isUnitTest(x.path) && !isE2eTest(x.path) && !x.path.startsWith("tests/fixtures/") && x.status !== "deleted");
      if (helpers.length > 0) notes.push(`the fix also changed test helpers, kept as today for Class: ${helpers.map((x) => x.path.replace(/^tests\//, "")).join(", ")}`);

      // Which test files run.
      const targets = paths.filter((p) => SOURCE.test(p) && imports.has(p));
      const lists = targets.map((t) => testsFor(imports, unitTests, t));
      const reachable = new Set(lists.flat());
      /** @type {Map<string, string>} */
      const why = new Map();
      for (const x of ownTests) if (isUnitTest(x.path) && exists(x.path)) why.set(x.path, "the fix's own");
      for (const f of takeInTurn(lists, numbers.nearest)) if (!why.has(f)) why.set(f, "nearest");
      for (const f of unitTests) if (!why.has(f) && reachable.has(f) && checkOf(f)) why.set(f, checkOf(f) ?? "");
      /** @type {{ file: string, why: string }[]} */
      const excluded = [];
      /** before-version path → today's path. @type {Map<string, string>} */
      const befores = new Map();
      /** @type {Map<string, string>} */
      const beforeText = new Map();
      for (const x of ownTests) {
        if (x.status !== "modified" || !x.before || !exists(x.path)) continue;
        if (isE2eTest(x.path) && !e2e) continue;
        try {
          const text = git(root, ["show", `${c.commit}^1:${x.before}`]);
          befores.set(beforeName(x.path), x.path);
          beforeText.set(beforeName(x.path), text);
        } catch {
          excluded.push({ file: x.path, why: "its version before the fix cannot be read" });
        }
      }
      const writeBefores = () => {
        for (const [p, text] of beforeText) writeFileSync(join(repo, p), text);
      };
      const unitFiles = [...why.keys()];
      const unitBefores = [...befores.keys()].filter(isUnitTest);
      const e2eFiles = e2e ? ownTests.filter((x) => isE2eTest(x.path) && exists(x.path)).map((x) => x.path) : [];
      const e2eBefores = [...befores.keys()].filter(isE2eTest);
      const keyOf = (f) => (befores.has(f) ? `${f}@${sha1(beforeText.get(f) ?? "")}` : `${f}@${blobs.get(f) ?? ""}`);

      // With no defect: whatever the cache lacks.
      writeBefores();
      const fill = async (files, config) => {
        const missing = files.filter((f) => !cache.has(keyOf(f)));
        if (missing.length === 0) return true;
        if (config && !build("head")) {
          notes.push("the web UI did not build with no defect");
          return false;
        }
        const r = await run(missing, BASELINE_FACTOR * limitMs, config);
        if (!r.modules) {
          notes.push(r.timedOut ? "the run with no defect did not finish" : `the run with no defect failed: ${String(r.error).split("\n")[0]}`);
          return false;
        }
        for (const f of r.errorFiles) errorBaseline.add(f);
        for (const m of r.modules) cache.set(keyOf(m.file), m);
        return true;
      };
      const baselineOk = (await fill([...unitFiles, ...unitBefores])) && (await fill([...e2eFiles, ...e2eBefores], "vitest.e2e.config.ts"));
      /** @type {Map<string, ModuleResult>} */
      const baseline = new Map();
      for (const f of [...unitFiles, ...unitBefores, ...e2eFiles, ...e2eBefores]) {
        const m = cache.get(keyOf(f));
        if (m) baseline.set(f, m);
      }
      for (const [p, today] of befores) {
        const m = baseline.get(p);
        if (m && (m.state === "failed" || m.tests.every((t) => t.state !== "passed"))) {
          excluded.push({ file: today, why: "its version before the fix does not pass against today's code, so Class runs without it" });
          baseline.delete(p);
        }
      }
      const ran = [...why].map(([file, w]) => ({ file, why: w }))
        .concat(e2eFiles.map((file) => ({ file, why: "the fix's own (browser)" })))
        .concat([...befores].filter(([p]) => baseline.has(p)).map(([p, today]) => ({ file: p, why: `before the fix: ${today}` })));
      const base = { case: c, applied, ran, excluded, notes, ...(typeErrors.length > 0 ? { typeErrors } : {}), ms: 0 };
      if (!baselineOk) return { ...base, status: "error" };

      // With the defect.
      if ("conflicts" in apply(patchFile, !hand, "")) return { ...base, status: "error", notes: [...notes, "the patch applied once and then did not"] };
      writeBefores();
      const runFiles = [...unitFiles, ...unitBefores.filter((p) => baseline.has(p))];
      const unit = await run(runFiles, limitMs);
      if (!unit.modules) return { ...base, status: unit.timedOut ? "not finished" : "error", ...(unit.error ? { notes: [...notes, String(unit.error).split("\n")[0]] } : {}) };
      let failures = newFailures(baseline, unit.modules, unit.errorFiles, errorBaseline);
      const browserFiles = [...e2eFiles, ...e2eBefores.filter((p) => baseline.has(p))];
      if (browserFiles.length > 0) {
        if (!build(`defect ${caseId(c)}`)) notes.push("the web UI did not build with the defect: browser tests not run");
        else {
          const browser = await run(browserFiles, limitMs, "vitest.e2e.config.ts");
          if (!browser.modules) notes.push(browser.timedOut ? "the browser tests did not finish" : "the browser tests failed to run");
          else failures = failures.concat(newFailures(baseline, browser.modules, browser.errorFiles, errorBaseline));
        }
      }

      // The new failures again, with no defect.
      /** @type {import("./bug-replay/verdict.mjs").Failure[]} */
      let unstable = [];
      if (failures.length > 0) {
        reset();
        writeBefores();
        const again = [...new Set(failures.map((f) => f.file))].filter((f) => runFiles.includes(f) || browserFiles.includes(f));
        const unitAgain = await run(again.filter((f) => !isE2eTest(f)), limitMs);
        const browserAgain = again.some(isE2eTest) && build("head") ? await run(again.filter(isE2eTest), limitMs, "vitest.e2e.config.ts") : { modules: [] };
        if (unitAgain.modules && browserAgain.modules) {
          const r = confirm(failures, [...unitAgain.modules, ...browserAgain.modules]);
          failures = r.kept;
          unstable = r.unstable;
        } else notes.push("the check with no defect did not finish: failures are unconfirmed");
      }
      const verdict = judge(failures, { ownTests: new Set(ownTests.map((x) => x.path)), befores: new Map([...befores].filter(([p]) => baseline.has(p))) });
      return { ...base, status: typeErrors.length > 0 ? "not expressible" : "ran", ...verdict, ...(unstable.length > 0 ? { unstable } : {}) };
    };

    for (const c of chosen) {
      const caseStarted = Date.now();
      progress(`#${caseId(c)} ${c.title}`);
      /** @type {Outcome} */
      const outcome = await replay(c);
      outcome.ms = Date.now() - caseStarted;
      outcomes.push(outcome);
      progress(`#${caseId(c)}: ${outcome.status}${outcome.recurrence ? `, recurrence ${outcome.recurrence.caught ? "caught" : "NOT caught"}, class ${outcome.class?.caught ? "caught" : "not caught"}` : ""} (${Math.round(outcome.ms / 1000)} s)`);
      write();
    }

    const markdown = write();
    process.stdout.write(markdown);
    return 0;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    cleanup();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) process.exitCode = await main(process.argv.slice(2));
