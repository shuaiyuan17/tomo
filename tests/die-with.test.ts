import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dieWithThisProcess } from "./helpers/die-with.js";

// The guard for tests/helpers/die-with.ts, with `sleep` in the place of the CLI.
// The owner that gets killed is a node process of its own, not this worker.
const helper = new URL("./helpers/die-with.ts", import.meta.url).href;
const OWNER = `
import { spawn } from "node:child_process";
const { dieWithThisProcess } = await import(process.env.HELPER);
const child = spawn("sleep", ["60"], { stdio: "ignore" });
const watcher = dieWithThisProcess(child, { ...process.env, PATH: process.env.WATCHER_PATH });
console.log(JSON.stringify([child.pid, watcher.pid]));
setInterval(() => {}, 1000);
`;

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const exited = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null;
const gone = (pid: number) => vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 10_000, interval: 50 });

/** An owner with one child and its watcher, all running. */
async function owner(watcherPath = process.env.PATH!) {
  const proc = spawn(process.execPath, ["--input-type=module", "-e", OWNER], { stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, NODE_NO_WARNINGS: "1", HELPER: helper, WATCHER_PATH: watcherPath } });
  cleanups.push(() => { proc.kill("SIGKILL"); });
  const line = await new Promise<string>((resolve, reject) => { proc.stdout.once("data", (data: Buffer) => resolve(String(data))); proc.once("exit", () => reject(new Error("the owner ended"))); });
  const [child, watcher] = JSON.parse(line) as [number, number];
  cleanups.push(() => { if (alive(child)) process.kill(child, "SIGKILL"); });
  // Let the watcher read the child's start time.
  await new Promise((resolve) => setTimeout(resolve, 500));
  return { proc, child, watcher };
}

describe("dieWithThisProcess", { timeout: 30_000 }, () => {
  it.each(["SIGTERM", "SIGKILL"] as const)("the child goes when its owner is killed (%s), and the watcher after it", async (signal) => {
    const { proc, child, watcher } = await owner();
    expect([alive(child), alive(watcher)]).toEqual([true, true]);
    proc.kill(signal);
    await gone(child);
    await gone(watcher);
  });

  it("leaves a process alone that has the child's number but not its start time", async () => {
    // A `ps` that gives another start time each time it is asked.
    const bin = mkdtempSync(join(tmpdir(), "tomo-fake-ps-"));
    cleanups.push(() => rmSync(bin, { recursive: true, force: true }));
    writeFileSync(join(bin, "ps"), `#!/bin/sh\necho x >> "${bin}/asked"\nwc -l < "${bin}/asked"\n`);
    chmodSync(join(bin, "ps"), 0o755);
    const { proc, child, watcher } = await owner(`${bin}${delimiter}${process.env.PATH}`);
    proc.kill("SIGKILL");
    await gone(watcher);
    expect(alive(child)).toBe(true);
  });

  it("the watcher ends once the child has, though the owner runs on", async () => {
    const child = spawn("sleep", ["60"], { stdio: "ignore" });
    cleanups.push(() => { child.kill("SIGKILL"); });
    const watcher = dieWithThisProcess(child)!;
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect([exited(child), exited(watcher)]).toEqual([false, false]);
    child.kill("SIGKILL");
    await vi.waitFor(() => expect(exited(watcher)).toBe(true), { timeout: 10_000, interval: 50 });
  });
});
