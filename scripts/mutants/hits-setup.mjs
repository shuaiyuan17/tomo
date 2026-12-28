/**
 * Loaded into each test file of the mapping run (vitest-run.mjs): records
 * which mutant sites each test reached, through the probe `instrument` puts
 * in the changed sources, and writes them where TOMO_MUTANT_HITS names.
 *
 * A site reached outside any test (at import, in beforeAll) belongs to the
 * whole file. So does every site of a file with a concurrent test, whose
 * tests overlap. What a test starts and something later runs, while another
 * test is current (a timer, a promise left going), counts for that other one.
 */
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, expect } from "vitest";
import { PROBE } from "./mutate.mjs";

const file = new Set();
/** @type {Map<string, Set<number>>} */
const tests = new Map();
/** @type {Set<number> | undefined} */
let current;
let concurrent = false;

globalThis[PROBE] = (id) => {
  (current ?? file).add(id);
};

beforeEach((ctx) => {
  if (ctx.task.concurrent) concurrent = true;
  current = new Set();
  tests.set(ctx.task.id, current);
});

afterEach(() => {
  current = undefined;
});

afterAll(() => {
  const test = expect.getState().testPath ?? "";
  if (concurrent) for (const hits of tests.values()) for (const id of hits) file.add(id);
  const byTest = concurrent ? {} : Object.fromEntries([...tests].map(([id, hits]) => [id, [...hits]]));
  const name = createHash("sha256").update(test).digest("hex").slice(0, 16);
  writeFileSync(join(process.env.TOMO_MUTANT_HITS ?? ".", `${name}.json`), JSON.stringify({ test, file: [...file], tests: byTest }));
});
