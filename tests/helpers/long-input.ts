/** mulberry32: the same seed gives the same sequence on every machine. */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** `count` strings of up to `maxPieces` of `pieces`, the same on every machine. */
export function randomStrings(pieces: readonly string[], count: number, maxPieces: number, seed = 1): string[] {
  const random = seeded(seed);
  return Array.from({ length: count }, () =>
    Array.from({ length: 1 + Math.floor(random() * maxPieces) }, () => pieces[Math.floor(random() * pieces.length)]).join(""));
}

/**
 * How many times longer `run` takes on an input four times as long, built of
 * `unit` repeated (the best of seven runs each, so one pause does not decide).
 * About 4 when the time grows with the length, 16 with its square, 64 with its
 * cube. Short inputs: `run` cannot be interrupted, so one that has gone wrong
 * must still finish. `tail` ends each input, for a pattern that reads a run
 * only when something follows it.
 */
export function growthOverFourfold(run: (input: string) => unknown, unit: string, length = 1024, tail = ""): number {
  const best = (size: number): number => {
    const input = unit.repeat(Math.ceil(size / unit.length)) + tail;
    let least = Infinity;
    for (let i = 0; i < 7; i++) {
      const started = performance.now();
      run(input);
      least = Math.min(least, performance.now() - started);
    }
    return least;
  };
  // Under a fifth of a millisecond the clock's grain decides the ratio.
  return best(4 * length) / Math.max(best(length), 0.2);
}

/** Runs of one piece that made a pattern try every character as a start. */
export const LONG_RUN_UNITS = ["x", "-", "a/", "a-", "a.", "a+", "--a", "token-", "key", "A_", "9", "a=", "?a", "a:", "eyJaaaaaaaa-", "eyJaaaaaaaa.", "a://",
  "\"", "'", "--key \"a", "--key 'a\" ", "A=\"b ", "A='b'\"", "--key \\\n", "\\\n", "%2f", "memory%2f", "memory/./", "a://u:x/", "a://:", "a://u:1/"] as const;

/** Runs that end in what makes a pattern read them: [the piece repeated, what follows the run]. */
export const LONG_RUN_TAILS = [
  ["a.", "://host"], ["a-", "://host/path"], ["a.", "://user@host"], ["a.", "://user:pw"],
  ["eyJaaaaaaaa-", ".short"], ["eyJaaaaaaaa-", ".aaaaaaaaaa.short"], ["eyJaaaaaaaa-", ".aaaaaaaaaa"], ["a-", ".aaaaaaaaaa.aaaaaaaaaa"], ["aeyJ", ".aaaaaaaaaa.aaaaaaaaaa"], ["eyJaaaa", ".aaaaaaaaaa.aaaaaaaaaa"],
] as const;
