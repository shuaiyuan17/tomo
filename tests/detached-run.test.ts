import { afterEach, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";

// `tomo autostart reinstall` run from Tomo's own shell tool was killed with
// the daemon (its process group), half done. The reinstall now runs in its
// own session: killing the caller's whole group must not stop it.
describe("runDetachedAndWait", () => {
  let dir: string | undefined;
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = undefined; });

  it("the child finishes even when the caller's process group is SIGKILLed", async () => {
    dir = mkdtempSync(join(tmpdir(), "tomo-detached-"));
    const marker = join(dir, "done");
    const worker = join(dir, "worker.mjs");
    writeFileSync(worker, `import { writeFileSync } from "node:fs"; setTimeout(() => { console.log("worker output"); writeFileSync(${JSON.stringify(marker)}, "done"); }, 1500);\n`);
    const caller = join(dir, "caller.mjs");
    const mod = join(import.meta.dirname, "..", "src", "cli", "detached-run.ts");
    writeFileSync(caller, `import { runDetachedAndWait } from ${JSON.stringify(mod)};\n`
      + `const p = runDetachedAndWait(process.execPath, [${JSON.stringify(worker)}], ${JSON.stringify(join(dir, "out.log"))});\n`
      + `console.log("started");\nawait p;\nconsole.log("never: killed first");\n`);
    // The caller leads its own group, as a shell-tool command does.
    const parent = spawn(process.execPath, ["--import", "tsx", caller], { detached: true, stdio: ["ignore", "pipe", "inherit"] });
    await new Promise<void>((resolve) => parent.stdout!.on("data", (b: Buffer) => { if (b.toString().includes("started")) resolve(); }));
    process.kill(-parent.pid!, "SIGKILL");
    await new Promise((r) => parent.once("exit", r));
    for (let i = 0; i < 50 && !existsSync(marker); i++) await sleep(100);
    expect(existsSync(marker)).toBe(true);
    expect(readFileSync(join(dir, "out.log"), "utf8")).toContain("worker output");
  }, 30_000);

  it("resolves to the child's exit code", async () => {
    dir = mkdtempSync(join(tmpdir(), "tomo-detached-"));
    const { runDetachedAndWait } = await import("../src/cli/detached-run.js");
    expect(await runDetachedAndWait(process.execPath, ["-e", "console.log('hi'); process.exit(3)"], join(dir, "out.log"))).toBe(3);
    expect(readFileSync(join(dir, "out.log"), "utf8")).toBe("hi\n");
  });
});

describe("tomo autostart reinstall runs the reinstall detached", () => {
  it("hands the work to a detached worker, which does it", async () => {
    vi.resetModules();
    const enableAutostart = vi.fn(async () => {});
    const runDetachedAndWait = vi.fn(async () => 0);
    vi.doMock("../src/cli/service.js", () => ({
      isMacOS: () => true, isAutostartEnabled: () => true, enableAutostart,
      checkAutostartDrift: () => null, LAUNCH_AGENT_PLIST_PATH: "/x/ai.tomo.plist",
    }));
    vi.doMock("../src/cli/detached-run.js", () => ({ runDetachedAndWait }));
    const { autostartCommand } = await import("../src/cli/autostart.js");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await autostartCommand.parseAsync(["reinstall"], { from: "user" });
      expect(enableAutostart).not.toHaveBeenCalled();
      expect(runDetachedAndWait).toHaveBeenCalledTimes(1);
      expect((runDetachedAndWait.mock.calls[0] as unknown[])[1]).toEqual(expect.arrayContaining(["autostart", "reinstall", "--detached-worker"]));
      await autostartCommand.parseAsync(["reinstall", "--detached-worker"], { from: "user" });
      expect(enableAutostart).toHaveBeenCalledTimes(1);
      expect(runDetachedAndWait).toHaveBeenCalledTimes(1);
    } finally {
      log.mockRestore();
      process.exitCode = undefined;
      vi.doUnmock("../src/cli/service.js");
      vi.doUnmock("../src/cli/detached-run.js");
    }
  });
});
