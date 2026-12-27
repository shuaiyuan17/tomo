/**
 * Mutants on the lines a change wrote (`npm run mutants -- --base origin/main`):
 * each one a small break in a changed line of `src/**\/*.ts`, run against the
 * tests that reach that line, and reported when no test notices.
 * docs/regression-confidence.md says what a survivor asks of the author.
 *
 * The change is the working tree against its merge base with --base, so
 * uncommitted edits count (a new file counts once git knows it). Steps:
 *
 * 1. The changed lines (mutants/diff.mjs), the mutants on them
 *    (mutants/mutate.mjs), and a choice of at most --budget, the same for the
 *    same change (mutants/select.mjs).
 * 2. The test files nearest each changed file by the import graph, at most
 *    --tests of them, run once with the changed files probed: which test
 *    reaches which site, and which fail with no mutant (those are left out).
 * 3. Each mutant, one at a time, against only the tests that reached its
 *    site, in the --files-per-mutant nearest files, stopping at the first
 *    failure. A failure or a timeout kills it; a site no test reached
 *    is reported without a run.
 *
 * Nothing is written to the working tree: the changed source is swapped in
 * memory by a vite plugin (mutants/vitest-run.mjs). Temporary files go under
 * the system temp directory and are removed at the end and on SIGINT/SIGTERM.
 *
 * Advisory: it exits 0 whatever it finds, and 1 only when it cannot run.
 * What it cannot see: a test that runs the code in another process (the CLI
 * binary, a spawned daemon) or reads it as text; such a test neither reaches
 * a site nor kills a mutant.
 *
 *   --base <rev>     what to compare with (its merge base with HEAD); default origin/main
 *   --budget <n>     mutants at most; default 40
 *   --minutes <n>    wall time for the whole run; default 8
 *   --tests <n>      test files mapped at most; default 40
 *   --workers <n>    vitest workers; default 2
 *   --files-per-mutant <n>  test files run per mutant at most, the nearest
 *                    of those that reached its site; default 4
 *   --out <file>     also write the report here
 */
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { changedLines, isMutable } from "./mutants/diff.mjs";
import { applyMutant, findMutants, instrument, OPERATOR_LABEL, parses } from "./mutants/mutate.mjs";
import { duration, report } from "./mutants/report.mjs";
import { chooseMutants, seedOf, takeInTurn, testsFor, valueImports } from "./mutants/select.mjs";

/** @typedef {import("./mutants/mutate.mjs").Mutant} Mutant */
/** @typedef {import("./mutants/report.mjs").Outcome} Outcome */

const RUNNER = join(import.meta.dirname, "mutants", "vitest-run.mjs");
/** The test files the default vitest run reads (vitest.config.ts), minus the other runs' folders. */
const UNIT_TEST = /^tests\/(?!e2e\/|perf\/|gallery\/|fixtures\/).*\.(test|spec)\.tsx?$/;
const GENERATED = /@generated|DO NOT EDIT|auto-generated/i;
/** A line on stderr as the run goes: CI's log shows where the time went. */
const progress = (line) => process.stderr.write(`mutants: ${line}\n`);

/** Vitest's own start, on top of the tests' time, when a mutant run's limit is set. */
const RUN_OVERHEAD_MS = 15_000;

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 512 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
}

/** The file a relative import names, as a repo path (`.js` written for `.ts`), or undefined. */
function resolveImport(root, from, spec) {
  const base = resolve(root, dirname(from), spec);
  const stem = base.replace(/\.js$/, "");
  const hit = [`${stem}.ts`, `${stem}.tsx`, join(base, "index.ts"), base].find((f) => existsSync(f) && statSync(f).isFile());
  return hit && relative(root, hit);
}

/**
 * Run vitest once in its own process group, killed with all it started past `limitMs`.
 * @returns {Promise<{ modules?: { file: string, state: string, duration: number, tests: { id: string, name: string, state: string, duration: number, error?: string }[] }[], errors?: number, error?: string, timedOut: boolean, ms: number }>}
 */
function runVitest(job, temp, limitMs, env = process.env, track = () => {}) {
  const jobFile = join(temp, "job.json");
  const result = join(temp, "result.json");
  rmSync(result, { force: true });
  writeFileSync(jobFile, JSON.stringify({ ...job, result }));
  const started = Date.now();
  return new Promise((done) => {
    const child = spawn(process.execPath, [RUNNER, jobFile], { cwd: job.root, detached: true, stdio: ["ignore", "ignore", "pipe"], env });
    track(child);
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr = (stderr + String(chunk)).slice(-4000); });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child);
    }, Math.max(1000, limitMs));
    child.on("close", () => {
      clearTimeout(timer);
      track(undefined);
      // A worker the runner left behind dies with its group.
      killGroup(child);
      const ms = Date.now() - started;
      if (timedOut) return done({ timedOut, ms });
      try {
        done({ ...JSON.parse(readFileSync(result, "utf8")), timedOut, ms });
      } catch {
        done({ error: stderr || "the runner wrote no result", timedOut, ms });
      }
    });
  });
}

function killGroup(child) {
  try {
    if (child.pid) process.kill(-child.pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

/** The repository's own typescript, else the one beside the script. */
function loadTypeScript(cwd) {
  try {
    return createRequire(join(resolve(cwd), "package.json"))("typescript");
  } catch {
    return createRequire(import.meta.url)("typescript");
  }
}

/** @param {string[]} argv @returns {Promise<number>} the exit code */
export async function main(argv, env = process.env, cwd = process.cwd()) {
  const { values } = parseArgs({ args: argv, options: {
    base: { type: "string", default: "origin/main" },
    budget: { type: "string", default: "40" },
    minutes: { type: "string", default: "8" },
    tests: { type: "string", default: "40" },
    workers: { type: "string", default: "2" },
    "files-per-mutant": { type: "string", default: "4" },
    out: { type: "string" },
  } });
  const started = Date.now();
  const numbers = { budget: Number(values.budget), minutes: Number(values.minutes), tests: Number(values.tests), workers: Number(values.workers), filesPerMutant: Number(values["files-per-mutant"]) };
  const bad = Object.entries(numbers).filter(([, n]) => !(n > 0));
  if (bad.length > 0) {
    process.stderr.write(`not a positive number: ${bad.map(([k]) => k).join(", ")}\n`);
    return 1;
  }
  const filesPerMutant = numbers.filesPerMutant;
  const deadline = started + numbers.minutes * 60_000;
  const root = git(cwd, ["rev-parse", "--show-toplevel"]).trim();
  const ts = loadTypeScript(root);
  const notes = [];

  let target;
  try {
    target = git(root, ["rev-parse", "--verify", "--quiet", `${values.base}^{commit}`]).trim();
  } catch {
    process.stderr.write(`not a commit here: ${values.base}\n`);
    return 1;
  }
  let from = target;
  try {
    from = git(root, ["merge-base", target, "HEAD"]).trim();
  } catch {
    notes.push(`**Warning:** no merge base of ${values.base} and HEAD (a shallow clone?): compared with ${values.base} itself, so its own newer lines count as changed.`);
  }

  const diff = git(root, ["diff", "-U0", "-w", "-M", "--no-color", "--no-ext-diff", from, "--", ":(glob)src/**/*.ts"]);
  const read = (path) => readFileSync(join(root, path), "utf8");
  const changed = new Map([...changedLines(diff, isMutable)].filter(([path]) => existsSync(join(root, path)) && !GENERATED.test(read(path).split("\n").slice(0, 5).join("\n"))));
  const lineCount = [...changed.values()].reduce((s, l) => s + l.length, 0);
  const candidates = [...changed].flatMap(([path, lines]) => findMutants(ts, path, read(path), new Set(lines)));
  const seed = seedOf(changed, read);
  const chosen = chooseMutants(candidates, seed, numbers.budget, (m) => parses(ts, m.path, applyMutant(read(m.path), m)));

  /** @type {import("./mutants/report.mjs").Run} */
  const run = { outcomes: [], possible: candidates.length, files: changed.size, lines: lineCount, seed, mappedTests: 0, mapMs: 0, totalMs: 0, baselineFailed: [], notes };
  const finish = () => {
    run.totalMs = Date.now() - started;
    const markdown = report(run);
    process.stdout.write(markdown);
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, markdown);
    if (values.out) writeFileSync(values.out, markdown);
    return 0;
  };
  if (chosen.length === 0) return finish();

  // Which test files may reach the chosen mutants' files.
  const listed = git(root, ["ls-files", "--cached", "--others", "--exclude-standard", "--", "src", "tests"]).split("\n").filter((p) => /\.tsx?$/.test(p) && existsSync(join(root, p)));
  /** @type {Map<string, string[]>} */
  const imports = new Map(listed.map((p) => [p, valueImports(ts, p, read(p)).map((s) => resolveImport(root, p, s)).filter((x) => x !== undefined)]));
  const unitTests = listed.filter((p) => UNIT_TEST.test(p));
  const targets = [...new Set(chosen.map((m) => m.path))];
  const mapped = takeInTurn(targets.map((t) => testsFor(imports, unitTests, t)), numbers.tests);
  run.mappedTests = mapped.length;

  const temp = mkdtempSync(join(tmpdir(), "tomo-mutants-"));
  /** @type {import("node:child_process").ChildProcess | undefined} */
  let current;
  const onSignal = (signal) => {
    if (current) killGroup(current);
    rmSync(temp, { recursive: true, force: true });
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  const track = (child) => { current = child; };
  try {
    // Map: each chosen site gets a probe; one run of the mapped tests says who reaches what.
    /** @type {Map<string, number>} */
    const siteIds = new Map();
    const siteOf = (m) => `${m.path}:${m.site.start}:${m.site.end}:${m.site.kind}`;
    for (const m of chosen) if (!siteIds.has(siteOf(m))) siteIds.set(siteOf(m), siteIds.size);
    /** @type {Record<string, string>} */
    const probed = {};
    const unprobed = new Set();
    for (const path of targets) {
      const sites = chosen.filter((m) => m.path === path).map((m) => ({ id: /** @type {number} */ (siteIds.get(siteOf(m))), ...m.site }));
      const unique = [...new Map(sites.map((s) => [s.id, s])).values()];
      const text = instrument(read(path), unique);
      if (parses(ts, path, text)) probed[join(root, path)] = text;
      else unprobed.add(path);
    }
    for (const path of unprobed) notes.push(`Could not probe \`${path}\`: each of its mutants ran against all the mapped tests.`);
    const hitsDir = join(temp, "hits");
    mkdirSync(hitsDir);
    const workers = numbers.workers;
    const map = await runVitest({ root, tests: mapped.map((t) => ({ file: join(root, t) })), sources: probed, workers, bail: 0, hits: true }, temp, deadline - Date.now(), { ...env, TOMO_MUTANT_HITS: hitsDir }, track);
    run.mapMs = map.ms;
    if (map.timedOut || map.error || !map.modules) {
      notes.push(map.timedOut ? "**The mapping run did not finish within the time limit**: no mutant was run. Lower `--tests` or raise `--minutes`." : `**The mapping run failed**: no mutant was run.\n\n\`\`\`\n${map.error}\n\`\`\``);
      run.outcomes = chosen.map((m) => ({ ...m, status: "skipped", tests: [], ms: 0 }));
      return finish();
    }
    // What each mapped file can offer a mutant: the tests that passed with no mutant, and what loading the file costs.
    /** @type {Map<string, { passed: Map<string, number>, overhead: number, file: Set<number>, tests: Map<string, Set<number>> }>} */
    const files = new Map();
    for (const m of map.modules) {
      const rel = relative(root, m.file);
      const passed = new Map(m.tests.filter((t) => t.state === "passed").map((t) => [t.id, t.duration]));
      if (m.tests.some((t) => t.state === "failed") || (m.state === "failed" && passed.size === 0)) run.baselineFailed.push(rel);
      if (passed.size === 0) continue;
      const spent = [...passed.values()].reduce((sum, d) => sum + d, 0);
      files.set(rel, { passed, overhead: Math.max(0, m.duration - spent), file: new Set(), tests: new Map() });
    }
    for (const name of readdirSync(hitsDir)) {
      const hits = JSON.parse(readFileSync(join(hitsDir, name), "utf8"));
      const entry = files.get(relative(root, hits.test));
      if (!entry) continue;
      entry.file = new Set(hits.file);
      entry.tests = new Map(Object.entries(hits.tests).map(([id, list]) => [id, new Set(/** @type {number[]} */ (list))]));
    }
    const baselineErrors = map.errors ?? 0;
    const fileCost = (f) => f.overhead + [...f.passed.values()].reduce((sum, d) => sum + d, 0);
    progress(`mapped ${mapped.length} test files in ${duration(map.ms)}: ${[...files].map(([t, f]) => `${t} ${f.passed.size} tests ${duration(fileCost(f))}`).join(", ")}`);

    for (const m of chosen) {
      const id = /** @type {number} */ (siteIds.get(siteOf(m)));
      // Per file, the tests that reached the site (all of them when the file did, outside a test).
      const reaching = [...files]
        .map(([path, f]) => ({ path, f, ids: unprobed.has(m.path) || f.file.has(id) ? [...f.passed.keys()] : [...f.passed.keys()].filter((t) => f.tests.get(t)?.has(id)) }))
        .filter((s) => s.ids.length > 0)
        .map((s) => ({ ...s, cost: s.f.overhead + s.ids.reduce((sum, t) => sum + (s.f.passed.get(t) ?? 0), 0) }))
        .sort((a, b) => mapped.indexOf(a.path) - mapped.indexOf(b.path));
      // The nearest files only: a site on a hot path is reached from a dozen files or more, and running
      // them all would spend the run on a few mutants. Loading a file costs more than its tests do.
      const selected = reaching.slice(0, filesPerMutant);
      const spent = selected.reduce((sum, s) => sum + s.cost, 0);
      const tests = selected.map((s) => s.path);
      const farther = reaching.length - selected.length;
      if (selected.length === 0) {
        run.outcomes.push({ ...m, status: "unreached", tests, farther, ms: 0 });
        progress(`${run.outcomes.length}/${chosen.length} ${m.path}:${m.line} ${OPERATOR_LABEL[m.operator]}: no test reached it`);
        continue;
      }
      // A run's limit: three times what its tests took with no mutant, and vitest's start.
      const limitFor = (cost) => Math.min(3 * cost / Math.min(workers, selected.length) + RUN_OVERHEAD_MS, deadline - Date.now());
      if (limitFor(spent) < Math.min(spent / Math.min(workers, selected.length) + RUN_OVERHEAD_MS / 3, RUN_OVERHEAD_MS)) {
        run.outcomes.push({ ...m, status: "skipped", tests, farther, ms: 0 });
        continue;
      }
      const source = { [join(root, m.path)]: applyMutant(read(m.path), m) };
      /** @param {boolean} whole  every test of the selected files that passed with no mutant, not only those that reached the site */
      const attempt = async (whole) => {
        const specs = selected.map((s) => ({ file: join(root, s.path), ids: whole ? [...s.f.passed.keys()] : s.ids }));
        const cost = whole ? selected.reduce((sum, s) => sum + fileCost(s.f), 0) : spent;
        const result = await runVitest({ root, tests: specs, sources: source, workers, bail: 1, hits: false }, temp, limitFor(cost), env, track);
        /** @type {Outcome["status"]} */
        let status;
        if (result.timedOut) status = deadline - Date.now() <= 0 ? "skipped" : "timeout";
        else if (result.error || !result.modules) status = "error";
        else if (result.modules.some((x) => x.state === "failed") || (baselineErrors === 0 && (result.errors ?? 0) > 0)) status = "killed";
        else status = "survived";
        const failed = result.modules?.flatMap((x) => x.tests.filter((t) => t.state === "failed").map((t) => `${relative(root, x.file)} > ${t.name}${t.error ? `: ${t.error}` : ""}`))[0];
        return { status, ms: result.ms, killedBy: failed ?? (status === "killed" ? "an unhandled error" : undefined) };
      };
      let { status, ms, killedBy } = await attempt(false);
      // Confirmed on whole files: a test can reach a site through work another test started (a timer, a
      // promise left going), which the mapping counts for the other one.
      if (status === "survived" && selected.some((s) => s.ids.length < s.f.passed.size) && deadline - Date.now() > RUN_OVERHEAD_MS) {
        const again = await attempt(true);
        if (again.status !== "skipped" && again.status !== "error") ({ status, killedBy } = again);
        ms += again.ms;
      }
      run.outcomes.push({ ...m, status, tests, farther, ms, ...(killedBy ? { killedBy } : {}) });
      progress(`${run.outcomes.length}/${chosen.length} ${m.path}:${m.line} ${OPERATOR_LABEL[m.operator]}: ${status}, ${selected.reduce((n, s) => n + s.ids.length, 0)} tests in ${selected.length} files${farther > 0 ? ` (${farther} farther files not run)` : ""}, ${duration(ms)}${killedBy ? `, by ${killedBy.slice(0, 160)}` : ""}`);
    }
    return finish();
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    rmSync(temp, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) process.exitCode = await main(process.argv.slice(2));
