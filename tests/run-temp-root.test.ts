import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import unit from "../vitest.config.js";
import e2e from "../vitest.e2e.config.js";
import gallery from "../vitest.gallery.config.js";

// The guard for tests/setup/run-temp-root.ts: a test run leaves nothing in the
// temp dir, even when a test fails before it cleans up. It runs this very file
// again, in a vitest of its own with a temp dir of its own; there (PROBE set)
// the file is one test that leaves dirs behind and fails.
const PROBE = "TOMO_TEST_TEMP_ROOT_PROBE";
const repo = fileURLToPath(new URL("..", import.meta.url));

if (process.env[PROBE]) {
  it("leaves dirs behind and fails", async () => {
    mkdtempSync(join(tmpdir(), "tomo-left-behind-"));
    if (process.env[PROBE] === "hang") await new Promise((resolve) => setTimeout(resolve, 20_000));
    const locked = mkdtempSync(join(tmpdir(), "tomo-locked-"));
    mkdirSync(join(locked, "sub"));
    writeFileSync(join(locked, "sub", "file"), "");
    chmodSync(join(locked, "sub"), 0o000);
    expect.fail(`probe ran in ${tmpdir()}`);
  });
} else {
  describe("the temp dir of a test run", () => {
    let temp: string;
    beforeEach(() => {
      temp = mkdtempSync(join(tmpdir(), "tomo-probe-"));
      // Another run's, in the same temp dir.
      mkdirSync(join(temp, "tomo-Other1"));
    });
    afterEach(() => {
      // Only there when the setup did not do its work.
      spawnSync("chmod", ["-R", "u+rwx", temp]);
      rmSync(temp, { recursive: true, force: true });
    });

    const args = ["node_modules/vitest/vitest.mjs", "run", "tests/run-temp-root.test.ts"];
    const options = (probe: "fail" | "hang") => {
      const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: `${temp}/`, [PROBE]: probe };
      // Not this run's worker settings, nor CI's job summary, which would show the probe's failure.
      for (const name of Object.keys(env)) if (/^(?:VITEST|GITHUB_)/.test(name)) delete env[name];
      return { cwd: repo, env };
    };
    const dirs = () => readdirSync(temp).filter((name) => name.startsWith("tomo-"));

    it("is removed with what failed tests left in it, and nothing else is", () => {
      const run = spawnSync(process.execPath, args, { ...options("fail"), encoding: "utf-8" });
      // It did run, below `temp` and not in it, and did fail.
      expect(run.stdout + run.stderr).toContain(`probe ran in ${temp}/tomo-`);
      expect(run.status).toBe(1);
      expect(dirs()).toEqual(["tomo-Other1"]);
    }, 60_000);

    it("is removed after a run that was killed", async () => {
      const run = spawn(process.execPath, args, { ...options("hang"), stdio: "ignore" });
      try {
        await vi.waitFor(() => expect(readdirSync(temp, { recursive: true }).join()).toContain("tomo-left-behind-"), { timeout: 30_000, interval: 50 });
      } finally {
        run.kill("SIGKILL");
      }
      await vi.waitFor(() => expect(dirs()).toEqual(["tomo-Other1"]), { timeout: 20_000, interval: 100 });
    }, 60_000);

    it("is set up for every vitest config", () => {
      for (const config of [unit, e2e, gallery]) expect(config.test?.globalSetup).toEqual(["./tests/setup/run-temp-root.ts"]);
    });

    it("has a short name, which the unix sockets tests open below it need", () => {
      expect(basename(tmpdir())).toMatch(/^tomo-\w{6}$/);
    });
  });
}
