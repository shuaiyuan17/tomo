import { defineConfig } from "vitest/config";

export default defineConfig({ test: {
  include: ["tests/e2e/*.e2e.ts"], testTimeout: 30_000, hookTimeout: 15_000,
  // One file at a time. Each file drives its own Chromium, and the Home files render WebGL on a
  // software rasteriser that takes every core; run side by side they starve the chat tests' timing.
  fileParallelism: false,
  // A temp HOME per file (and for every process it starts): see tests/setup/isolate-home.ts.
  // With TOMO_E2E_CPU_SLOWDOWN, every page runs that many times slower: see tests/setup/e2e-cpu-slowdown.ts.
  // TOMO_E2E_QUARANTINE skips (or runs only) the tests in tests/e2e/quarantine.json: see tests/setup/e2e-quarantine.ts.
  setupFiles: ["./tests/setup/isolate-home.ts", "./tests/setup/e2e-quarantine.ts", ...(process.env.TOMO_E2E_CPU_SLOWDOWN ? ["./tests/setup/e2e-cpu-slowdown.ts"] : [])],
  // A temp dir for the whole run, removed when it ends: see tests/setup/run-temp-root.ts.
  globalSetup: ["./tests/setup/run-temp-root.ts"],
  env: { TOMO_LOG_INLINE: "1", TOMO_LOG_FILE: "" },
} });
