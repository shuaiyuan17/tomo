import { performance } from "node:perf_hooks";

/**
 * How the time of some work grows with its input: the work once on a large input against the work on a
 * small one as many times as it takes to make up the large (four times, at four times the size), each the
 * best of several rounds. Linear work gives about 1 and quadratic about 4 (`LINEAR`); work that does not
 * grow at all gives about 1/4 (`BOUNDED`).
 *
 * Both sides of a passing ratio take about as long, and that is what holds it on a loaded runner. A
 * measurement short enough to finish inside one slice of the scheduler escapes preemption that a longer
 * one cannot: 5 ms against 60 ms of the same per-unit work read as quadratic on a machine with two busy
 * loops per core. When the work does grow, the large side is the longer one, and load only adds to it.
 * It does not hold where the large input outgrows the caches and the small one does not: under memory
 * load, linear work read 2 to 3 (`tests/memory-files-list.test.ts`, `tests/redact.test.ts` take a budget
 * with a reason instead, at a size where linear and quadratic are far apart).
 *
 * The inputs are built before any timing. The two sides take turns, after one run of each that is not
 * counted: measured one after the other, the first pays for the compiler warming up and the ratio is of
 * that, not of the work (`tests/web-highlight.test.ts` measures the same way).
 */
export async function growth<T>(
  input: (size: number) => T,
  work: (value: T) => unknown,
  sizes: { small: number; large: number },
  rounds = 15,
): Promise<{ ratio: number; small: number; large: number; message: string }> {
  const smallInput = input(sizes.small), largeInput = input(sizes.large);
  const times = Math.round(sizes.large / sizes.small);
  const timed = async (value: T, count: number) => {
    const start = performance.now();
    for (let run = 0; run < count; run++) await work(value);
    return performance.now() - start;
  };
  await timed(largeInput, 1); await timed(smallInput, 1);
  let large = Infinity, small = Infinity;
  for (let round = 0; round < rounds; round++) {
    large = Math.min(large, await timed(largeInput, 1));
    small = Math.min(small, await timed(smallInput, times));
  }
  // A floor under the small side, so a sub-tick measurement cannot make the ratio of noise.
  const ratio = large / Math.max(small, 0.05);
  return { ratio, small, large, message: `${small.toFixed(2)} ms for ${times} runs at ${sizes.small}, then ${large.toFixed(2)} ms for one at ${sizes.large}` };
}

/** The bound for `growth` on linear work: well above linear (1), well below quadratic (4 at four times the input). */
export const LINEAR = 2;

/** The bound for `growth` on work that must not grow with its input: well above bounded (1/4), well below linear (1). */
export const BOUNDED = 0.5;
