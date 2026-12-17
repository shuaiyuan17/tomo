import { readdirSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, vi } from "vitest";
import { OUTER_TMPDIR_ENV } from "../setup/run-temp-root.js";

/**
 * Each test of the file or `describe` runs with `TMPDIR` at the machine's temp dir instead of
 * the run's own (tests/setup/run-temp-root.ts). For tests that check what a
 * group turn may read on the agent mocks' tree: that is at the fixed path
 * /tmp/tomo-mock, readable because the temp dirs are granted, and on Linux
 * /tmp is one only as the machine's. Call it after `installAgentTestHooks()`,
 * so that what the harness makes stays in the run's own dir. A group session
 * makes the group's own temp dir there (src/agent/group-temp.ts): the new ones
 * are removed again if empty, which also takes nothing from a live daemon (it
 * makes one again when it is gone).
 */
export function useMachineTempDir(): void {
  const temp = process.env[OUTER_TMPDIR_ENV]!;
  const groupDirs = () => readdirSync(temp).filter((name) => name.startsWith("tomo-g-"));
  let before: string[] = [];
  beforeEach(() => {
    vi.stubEnv("TMPDIR", temp);
    before = groupDirs();
  });
  afterEach(() => {
    for (const name of groupDirs()) if (!before.includes(name)) try { rmdirSync(join(temp, name)); } catch { /* not empty: not this test's */ }
    vi.unstubAllEnvs();
  });
}
