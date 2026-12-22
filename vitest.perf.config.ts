import { configDefaults, defineConfig } from "vitest/config";

/**
 * The server the web UI's measurements run against (tests/perf/README.md). Kept out of `npm test` (its file is not
 * `*.test.ts`) and `npm run test:e2e`; started by `tests/perf/run.mjs`.
 */
export default defineConfig({ test: {
  include: ["tests/perf/*.perf.ts"],
  exclude: [...configDefaults.exclude, ".claude/worktrees/**"],
  // It serves until the measurement is over.
  testTimeout: 14_400_000, hookTimeout: 60_000,
  // A temp HOME per file (and for every process it starts): see tests/setup/isolate-home.ts.
  setupFiles: ["./tests/setup/isolate-home.ts"],
  // A temp dir for the whole run, removed when it ends: see tests/setup/run-temp-root.ts.
  globalSetup: ["./tests/setup/run-temp-root.ts"],
  env: { TOMO_LOG_INLINE: "1", TOMO_LOG_FILE: "" },
} });
