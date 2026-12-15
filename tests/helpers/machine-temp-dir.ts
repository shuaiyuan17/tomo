import { afterEach, beforeEach, vi } from "vitest";
import { OUTER_TMPDIR_ENV } from "../setup/run-temp-root.js";

/**
 * Each test of the file or `describe` runs with `TMPDIR` at the machine's temp dir instead of
 * the run's own (tests/setup/run-temp-root.ts). For tests that check what a
 * group turn may read on the agent mocks' tree: that is at the fixed path
 * /tmp/tomo-mock, readable because the temp dirs are granted, and on Linux
 * /tmp is one only as the machine's. Call it after `installAgentTestHooks()`,
 * so that what the harness makes stays in the run's own dir.
 */
export function useMachineTempDir(): void {
  beforeEach(() => { vi.stubEnv("TMPDIR", process.env[OUTER_TMPDIR_ENV]); });
  afterEach(() => { vi.unstubAllEnvs(); });
}
