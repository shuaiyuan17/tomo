import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_HEAVY_LOCK_PATH, describeHolder, heavyLockCommand, heavyLockPath, holderPath, lockInvocation, readHolder, runHeavyLocked, runInsideLock,
} from "../src/cli/heavy-lock.js";

const hasLockTool = lockInvocation(process.platform, "/x", 0, ["true"]) !== null
  && (process.platform !== "linux" || process.env.PATH?.split(":").some((d) => { try { readFileSync(join(d, "flock")); return true; } catch { return false; } }));

let dir = "";
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "tomo-heavy-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("heavy-lock", () => {
  it("mounts on the CLI and takes the command after --", async () => {
    let got: string[] | undefined;
    const program = new Command().exitOverride();
    const cmd = heavyLockCommand.exitOverride();
    cmd.action((command: string[]) => { got = command; });
    program.addCommand(cmd);
    await program.parseAsync(["node", "tomo", "heavy-lock", "--wait", "5", "--", "xcodebuild", "-project", "A.xcodeproj"]);
    expect(got).toEqual(["xcodebuild", "-project", "A.xcodeproj"]);
  });

  it("uses one fixed path unless TOMO_HEAVY_LOCK moves it, and keeps the lock file (lockf -k)", () => {
    expect(heavyLockPath({})).toBe(DEFAULT_HEAVY_LOCK_PATH);
    expect(heavyLockPath({ TOMO_HEAVY_LOCK: "/tmp/x.lock" })).toBe("/tmp/x.lock");
    expect(lockInvocation("darwin", "/tmp/l", 30, ["xcodebuild", "test"])).toEqual({ command: "/usr/bin/lockf", args: ["-k", "-t", "30", "/tmp/l", "xcodebuild", "test"] });
    expect(lockInvocation("linux", "/tmp/l", 30, ["make"])).toEqual({ command: "flock", args: ["-o", "-w", "30", "/tmp/l", "make"] });
  });

  it.skipIf(!hasLockTool)("runs two heavy commands one after the other, never together", async () => {
    const lockPath = join(dir, "heavy.lock");
    const out = join(dir, "order.txt");
    writeFileSync(out, "");
    const job = (name: string) => runHeavyLocked({
      lockPath, waitSec: 60,
      command: ["/bin/sh", "-c", `echo ${name}-start >> ${out}; sleep 0.6; echo ${name}-end >> ${out}`],
    });
    const codes = await Promise.all([job("a"), job("b")]);
    expect(codes).toEqual([0, 0]);
    const lines = readFileSync(out, "utf8").trim().split("\n");
    expect(lines).toHaveLength(4);
    // Whoever went first ended before the other started.
    expect(lines[0]!.replace("-start", "")).toBe(lines[1]!.replace("-end", ""));
    expect(lines[2]!.replace("-start", "")).toBe(lines[3]!.replace("-end", ""));
  }, 30_000);

  it.skipIf(!hasLockTool)("gives up after --wait when the lock stays held, and passes the command's own exit status through", async () => {
    const lockPath = join(dir, "heavy.lock");
    const holder = runHeavyLocked({ lockPath, waitSec: 60, command: ["/bin/sh", "-c", "sleep 1.5"] });
    await new Promise((r) => setTimeout(r, 400));
    const code = await runHeavyLocked({ lockPath, waitSec: 0, command: ["/bin/sh", "-c", "exit 0"] });
    expect(code).not.toBe(0);
    expect(await holder).toBe(0);
    expect(await runHeavyLocked({ lockPath, waitSec: 5, command: ["/bin/sh", "-c", "exit 3"] })).toBe(3);
  }, 30_000);

  it.skipIf(!hasLockTool || process.platform !== "darwin")("says it gave up only when the wait ran out, not when the command itself exits 75", async () => {
    const lockPath = join(dir, "heavy.lock");
    const marker = ["/bin/sh", "-c", 'touch "$TOMO_HEAVY_LOCK_STARTED"; exec "$@"', "inside"];
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await runHeavyLocked({ lockPath, waitSec: 5, insidePrefix: marker, command: ["/bin/sh", "-c", "exit 75"] })).toBe(75);
      expect(errors.mock.calls.flat().join(" ")).not.toMatch(/gave up/);
      const holder = runHeavyLocked({ lockPath, waitSec: 60, command: ["/bin/sh", "-c", "sleep 1.5"] });
      await new Promise((r) => setTimeout(r, 400));
      expect(await runHeavyLocked({ lockPath, waitSec: 0, insidePrefix: marker, command: ["true"] })).toBe(75);
      expect(errors.mock.calls.flat().join(" ")).toMatch(/gave up/);
      await holder;
    } finally {
      errors.mockRestore();
    }
  }, 30_000);

  it.skipIf(!hasLockTool)("a SIGTERM to the waiting CLI stops the locked command too, so the lock is never free while it runs", async () => {
    const lockPath = join(dir, "heavy.lock");
    const out = join(dir, "term.txt");
    const running = runHeavyLocked({ lockPath, waitSec: 60, command: ["/bin/sh", "-c", `sleep 3; echo survived > ${out}`] });
    await new Promise((r) => setTimeout(r, 500));
    process.emit("SIGTERM", "SIGTERM");
    const code = await running;
    expect(code).not.toBe(0);
    await new Promise((r) => setTimeout(r, 3_500));
    expect(() => readFileSync(out, "utf8")).toThrow();
  }, 30_000);

  it.skipIf(!hasLockTool)("on SIGTERM the lock stays held until the command has finished its own cleanup", async () => {
    const lockPath = join(dir, "heavy.lock");
    const out = join(dir, "cleanup.txt");
    const running = runHeavyLocked({ lockPath, waitSec: 60, command: ["/bin/sh", "-c", `trap 'sleep 1; echo cleaned > ${out}; exit 0' TERM; sleep 10 & wait`] });
    await new Promise((r) => setTimeout(r, 600));
    process.emit("SIGTERM", "SIGTERM");
    await new Promise((r) => setTimeout(r, 200));
    // Still cleaning up: nobody else gets the lock yet.
    expect(await runHeavyLocked({ lockPath, waitSec: 0, command: ["true"] })).not.toBe(0);
    await running;
    expect(readFileSync(out, "utf8").trim()).toBe("cleaned");
    expect(await runHeavyLocked({ lockPath, waitSec: 0, command: ["true"] })).toBe(0);
  }, 30_000);

  it("records who holds the lock while the command runs, and clears it after", async () => {
    const lockPath = join(dir, "heavy.lock");
    let seen: ReturnType<typeof readHolder> = null;
    const check = setInterval(() => { seen ??= readHolder(lockPath); }, 20);
    const code = await runInsideLock(lockPath, ["/bin/sh", "-c", "sleep 0.4"], { ...process.env, TOMO_SESSION_KEY: "task:s12" });
    clearInterval(check);
    expect(code).toBe(0);
    expect(seen).toMatchObject({ pid: process.pid, session: "task:s12", command: "/bin/sh -c sleep 0.4" });
    expect(readHolder(lockPath)).toBeNull();
    expect(describeHolder({ pid: 1, session: "task:s12", command: "xcodebuild test", since: 0 }, 5 * 60_000)).toBe("task:s12 (pid 1, 5 min): xcodebuild test");
  });

  it("ignores a holder record whose process is gone", () => {
    const lockPath = join(dir, "heavy.lock");
    writeFileSync(holderPath(lockPath), JSON.stringify({ pid: 2 ** 22 + 12345, command: "x", since: 0 }));
    expect(readHolder(lockPath)).toBeNull();
  });
});
