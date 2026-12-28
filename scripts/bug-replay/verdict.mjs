/**
 * What a replayed defect's test runs say: which tests it broke, and whether
 * a check other than the fix's own tests noticed. Pure.
 */

/**
 * The standing checks: a test file one of these names runs for every case
 * whose changed code it can reach by import, whether or not it is near.
 * The label is what the report credits when it catches a defect.
 * @type {[string, RegExp][]}
 */
const CHECKS = [
  ["turn harness", /^tests\/(turn-dispatch-[^/]+|turn-harness-checkers|cli-turn-tracker-model|force-compact-stretch-model)\.test\.ts$/],
  ["ingress harness", /^tests\/(ingress-[^/]+|durable-inbox[^/]*)\.test\.ts$/],
  ["rewrite harness", /^tests\/(transcript-rewrite-[^/]+|durable-rewrites)\.test\.ts$/],
  ["store harness", /^tests\/store-[^/]+\.test\.ts$/],
  ["sub-session model", /^tests\/(subsessions-model|subsession-wakes)\.test\.ts$/],
  ["channel journeys", /^tests\/channel-journeys-[^/]+\.test\.ts$/],
  ["adapter harness", /^tests\/(adapter-points-[^/]+|restart-sequences)\.test\.ts$/],
  ["audience matrix", /^tests\/(audience-matrix[^/]*|audience-session-kinds|group-send-targets)\.test\.ts$/],
  ["CLI contract", /^tests\/(cli-probe-[^/]+|cli-fake-parity|cli-prose-corpus|cli-contract-version|claude-cli-echo-contract|agent-sdk-internals-contract|agent-sdk-pin|lcm-chain-contract|sdk-project-dir-agreement)\.test\.ts$/],
  ["web API shapes", /^tests\/web-api-shapes\.test\.ts$/],
  ["outlet property", /^tests\/outlet-property\.test\.ts$/],
  ["path property", /^tests\/path-gate-property\.test\.ts$/],
];

/** The standing check a test file belongs to, if any. @param {string} path */
export function checkOf(path) {
  return CHECKS.find(([, re]) => re.test(path))?.[0];
}

/** @typedef {{ name: string, state: string, error?: string }} TestResult */
/** @typedef {{ file: string, state: string, tests: TestResult[] }} ModuleResult  file: repo-relative */
/** @typedef {{ file: string, test: string, kind: "test" | "load" | "error", error?: string }} Failure */

/**
 * The tests that passed with no defect and fail with it. A file that ran
 * tests with no defect and none with it failed to load: one failure for the
 * file. A file with no baseline is not judged.
 * @param {Map<string, ModuleResult>} baseline  by file
 * @param {ModuleResult[]} patched
 * @param {(string | null)[]} [errorFiles]  unhandled errors in the run with the defect, by file where known
 * @param {Set<string | null>} [errorBaseline]  files whose run with no defect raised one (null: a file not named)
 * @returns {Failure[]}
 */
export function newFailures(baseline, patched, errorFiles = [], errorBaseline = new Set()) {
  /** @type {Failure[]} */
  const out = [];
  for (const m of patched) {
    const before = baseline.get(m.file);
    if (!before) continue;
    const passed = new Set(before.tests.filter((t) => t.state === "passed").map((t) => t.name));
    if (passed.size === 0) continue;
    if (m.state === "failed" && m.tests.length === 0) {
      out.push({ file: m.file, test: "(the file failed to load)", kind: "load" });
      continue;
    }
    for (const t of m.tests) {
      if (t.state === "failed" && passed.has(t.name)) out.push({ file: m.file, test: t.name, kind: "test", ...(t.error ? { error: t.error } : {}) });
    }
  }
  for (const f of new Set(errorFiles)) {
    if (errorBaseline.has(f) || (f === null && errorBaseline.size > 0)) continue;
    out.push({ file: f ?? "(unknown file)", test: "(an unhandled error)", kind: "error" });
  }
  return out;
}

/**
 * The two verdicts. Recurrence: any failure in today's test files. Class:
 * any failure outside the test files the fix itself added or changed, or in
 * the version of a changed file from before the fix.
 * @param {Failure[]} failures  already without the ones that also fail with no defect
 * @param {{ ownTests: Set<string>, befores: Map<string, string> }} sets  ownTests: the fix's test files as they are today; befores: before-version path → today's path
 */
export function judge(failures, { ownTests, befores }) {
  const recurrence = failures.filter((f) => !befores.has(f.file));
  const klass = failures.filter((f) => befores.has(f.file) || !ownTests.has(f.file));
  return {
    recurrence: { caught: recurrence.length > 0, failures: recurrence },
    class: {
      caught: klass.length > 0,
      failures: klass,
      by: [...new Set(klass.map((f) => (befores.has(f.file) ? `the fix's own file as it was before it (${befores.get(f.file)})` : checkOf(f.file) ?? "a nearby test")))],
    },
  };
}

/**
 * Drop the failures a run with no defect repeats: they belong to the
 * machine or to the case's test set, not to the defect.
 * @param {Failure[]} failures @param {ModuleResult[]} again  the same files, no defect
 * @returns {{ kept: Failure[], unstable: Failure[] }}
 */
export function confirm(failures, again) {
  const failing = new Set();
  for (const m of again) {
    if (m.state === "failed" && m.tests.length === 0) failing.add(`${m.file}\0(the file failed to load)`);
    for (const t of m.tests) if (t.state === "failed") failing.add(`${m.file}\0${t.name}`);
  }
  const kept = [];
  const unstable = [];
  for (const f of failures) (failing.has(`${f.file}\0${f.test}`) ? unstable : kept).push(f);
  return { kept, unstable };
}
