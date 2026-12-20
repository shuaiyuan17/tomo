import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { awaitBackgroundClaim, maintenanceLockRefusal } from "../src/cli/start.js";

let dir: string;
let pidFile: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tomo-bg-claim-"));
  pidFile = join(dir, "tomo.pid");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const never = new Promise<number | null>(() => {});

describe("maintenanceLockRefusal", () => {
  it("says what it always said when no ChatGPT sign-in is open, word for word", () => {
    expect(maintenanceLockRefusal("/home/.tomo/tomo.lock", false)).toEqual({
      line: "A maintenance command (tomo db repair / export, tomo backup restore) is running (/home/.tomo/tomo.lock is locked). Refusing to start until it finishes.",
      reason: "A maintenance command (tomo db repair / export, tomo backup restore) was running.",
    });
  });

  it("names the sign-in when one may be what holds the lock", () => {
    const refusal = maintenanceLockRefusal("/home/.tomo/tomo.lock", true);
    expect(refusal.line).toBe("A ChatGPT sign-in (tomo login openai), or a maintenance command (tomo db repair / export, tomo backup restore), is running (/home/.tomo/tomo.lock is locked). Refusing to start until it finishes.");
    expect(refusal.reason).toContain("tomo login openai");
  });
});

// `tomo start` (background) waits for evidence before it prints "started":
// printing it the instant the child spawned would send the child's pid-file
// refusal to tomo.err unseen, and both of two concurrent starts would report
// success.
describe("awaitBackgroundClaim", () => {
  it("resolves claimed once the pid file names the child", async () => {
    const p = awaitBackgroundClaim({ pidFile, childPid: 777, exited: never, pollMs: 10, timeoutMs: 5_000 });
    setTimeout(() => writeFileSync(pidFile, "777\nidentity\n"), 50);
    expect(await p).toEqual({ kind: "claimed" });
  });

  it("does not accept a pid file naming someone else", async () => {
    writeFileSync(pidFile, "1\n");
    const res = await awaitBackgroundClaim({ pidFile, childPid: 777, exited: never, pollMs: 10, timeoutMs: 200 });
    expect(res.kind).toBe("timeout");
  });

  it("reports the exit code when the child dies before claiming", async () => {
    const exited = new Promise<number | null>((r) => setTimeout(() => r(1), 30));
    const res = await awaitBackgroundClaim({ pidFile, childPid: 777, exited, pollMs: 10, timeoutMs: 5_000 });
    expect(res).toEqual({ kind: "exited", code: 1 });
  });

  it("still reports claimed when the child claimed and then exited", async () => {
    writeFileSync(pidFile, "777\n");
    const res = await awaitBackgroundClaim({ pidFile, childPid: 777, exited: Promise.resolve(0), pollMs: 10, timeoutMs: 1_000 });
    expect(res).toEqual({ kind: "claimed" });
  });

  it("times out with the waited duration", async () => {
    const res = await awaitBackgroundClaim({ pidFile, childPid: 777, exited: never, pollMs: 10, timeoutMs: 120 });
    expect(res.kind).toBe("timeout");
    if (res.kind === "timeout") expect(res.waitedMs).toBeGreaterThanOrEqual(120);
  });
});
