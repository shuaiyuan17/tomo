/**
 * What the mutants run and the bug replay (scripts/bug-replay.mjs) share: one
 * vitest run in a process of its own, killed with all it started past its
 * limit, and the repository's import graph.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";

const RUNNER = join(import.meta.dirname, "vitest-run.mjs");

/** The test files the default vitest run reads (vitest.config.ts), minus the other runs' folders. */
export const UNIT_TEST = /^tests\/(?!e2e\/|perf\/|gallery\/|fixtures\/).*\.(test|spec)\.tsx?$/;

/** The file a relative import names, as a repo path (`.js` written for `.ts`), or undefined. */
export function resolveImport(root, from, spec) {
  const base = resolve(root, dirname(from), spec);
  const stem = base.replace(/\.js$/, "");
  const hit = [`${stem}.ts`, `${stem}.tsx`, join(base, "index.ts"), base].find((f) => existsSync(f) && statSync(f).isFile());
  return hit && relative(root, hit);
}

/**
 * Run vitest once in its own process group, killed with all it started past `limitMs`.
 * @returns {Promise<{ modules?: { file: string, state: string, duration: number, tests: { id: string, name: string, state: string, duration: number, error?: string }[] }[], errors?: number, errorFiles?: (string | null)[], error?: string, timedOut: boolean, ms: number }>}
 */
export function runVitest(job, temp, limitMs, env = process.env, track = () => {}) {
  const jobFile = join(temp, "job.json");
  const result = join(temp, "result.json");
  rmSync(result, { force: true });
  writeFileSync(jobFile, JSON.stringify({ ...job, result }));
  const started = Date.now();
  return new Promise((done) => {
    const child = spawn(process.execPath, [RUNNER, jobFile], { cwd: job.root, detached: true, stdio: ["ignore", "ignore", "pipe"], env });
    track(child);
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr = (stderr + String(chunk)).slice(-4000); });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child);
    }, Math.max(1000, limitMs));
    child.on("close", () => {
      clearTimeout(timer);
      track(undefined);
      // A worker the runner left behind dies with its group.
      killGroup(child);
      const ms = Date.now() - started;
      if (timedOut) return done({ timedOut, ms });
      try {
        done({ ...JSON.parse(readFileSync(result, "utf8")), timedOut, ms });
      } catch {
        done({ error: stderr || "the runner wrote no result", timedOut, ms });
      }
    });
  });
}

/** @param {import("node:child_process").ChildProcess} child */
export function killGroup(child) {
  try {
    if (child.pid) process.kill(-child.pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

/** The repository's own typescript, else the one beside the script. */
export function loadTypeScript(cwd) {
  try {
    return createRequire(join(resolve(cwd), "package.json"))("typescript");
  } catch {
    return createRequire(import.meta.url)("typescript");
  }
}
