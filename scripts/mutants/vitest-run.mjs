/**
 * One vitest run with some source files replaced in memory, in a process of
 * its own so a hung mutant can be killed with everything it started:
 * `node vitest-run.mjs <job.json>`. The replacement happens in a vite `load`
 * hook, so the working tree is never written.
 *
 * The job: { root, tests: [{ file, ids? }] (ids: only these tests of the
 * file), sources: { [absolutePath]: text }, workers, bail, hits (whether to
 * load the probe setup file), include?, config? (a vitest config file other
 * than the root's), result (where the outcome is written as JSON) }.
 *
 * fsModuleCache is off: its key is read from the file on disk, not from what
 * `load` returned, so every mutant of one file would get the first one's
 * cached transform.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createVitest } from "vitest/node";

const job = JSON.parse(readFileSync(process.argv[2], "utf8"));
const sources = new Map(Object.entries(job.sources));

const plugin = {
  name: "tomo-mutants",
  enforce: /** @type {const} */ ("pre"),
  config: () => (job.hits ? { test: { setupFiles: [join(import.meta.dirname, "hits-setup.mjs")] } } : undefined),
  load(id) {
    return sources.get(id.split("?")[0]) ?? null;
  },
};

let outcome;
try {
  const vitest = await createVitest({
    root: job.root,
    run: true,
    watch: false,
    maxWorkers: job.workers,
    bail: job.bail,
    fsModuleCache: false,
    cache: false,
    passWithNoTests: true,
    coverage: { enabled: false },
    reporters: [{}],
    ...(job.include ? { include: job.include } : {}),
    ...(job.config ? { config: job.config } : {}),
  }, { plugins: [plugin] });
  const project = vitest.getRootProject();
  const specs = job.tests.map((t) => project.createSpecification(t.file, t.ids ? { testIds: t.ids } : undefined));
  const run = await vitest.runTestSpecifications(specs);
  outcome = {
    modules: run.testModules.map((m) => ({
      file: m.moduleId,
      state: m.state(),
      duration: Math.round(m.diagnostic().duration),
      tests: [...m.children.allTests()].map((t) => {
        const result = t.result();
        const error = result.state === "failed" ? String(result.errors?.[0]?.message ?? "").split("\n")[0] : undefined;
        return { id: t.id, name: t.fullName, state: result.state, duration: Math.round(t.diagnostic()?.duration ?? 0), ...(error === undefined ? {} : { error }) };
      }),
    })),
    errors: run.unhandledErrors.length,
    // The test file each unhandled error came from, where vitest knows it.
    errorFiles: run.unhandledErrors.map((e) => (e && typeof e === "object" && "VITEST_TEST_PATH" in e ? String(e.VITEST_TEST_PATH) : null)),
  };
  await vitest.close();
} catch (error) {
  outcome = { error: String(error instanceof Error ? error.stack ?? error.message : error) };
}
writeFileSync(job.result, JSON.stringify(outcome));
process.exit(0);
