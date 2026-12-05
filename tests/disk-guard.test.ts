import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../src/logger.js", () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
const { log } = await import("../src/logger.js");
const { DiskGuard, GIB, diskLevel, diskPressure, freeBytesAt, readDiskGuardState } = await import("../src/disk-guard.js");
const { backupDiskRefusal } = await import("../src/cli/backup.js");
import type { DiskGuardConfig } from "../src/config.js";

const ROOT = mkdtempSync(join(tmpdir(), "tomo-test-disk-guard-"));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

const cfg: DiskGuardConfig = { enabled: true, lowFreeGB: 8, criticalFreeGB: 3, checkMinutes: 5, path: null };

function guard(freeGiB: { value: number | null }, notify = vi.fn(async () => true), now = { value: 1_000_000 }) {
  const statePath = join(mkdtempSync(join(ROOT, "g-")), "disk-guard.json");
  const g = new DiskGuard({
    config: cfg,
    path: "/",
    statePath,
    notifyCritical: notify,
    readFree: () => (freeGiB.value === null ? null : freeGiB.value * GIB),
    now: () => now.value,
  });
  return { g, notify, statePath, now };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

afterEach(() => vi.clearAllMocks());

describe("diskLevel", () => {
  it("is ok at or above the low line, low below it, critical below the critical line", () => {
    expect(diskLevel(8 * GIB, cfg)).toBe("ok");
    expect(diskLevel(8 * GIB - 1, cfg)).toBe("low");
    expect(diskLevel(3 * GIB, cfg)).toBe("low");
    expect(diskLevel(3 * GIB - 1, cfg)).toBe("critical");
  });

  it("reads free space of the nearest existing ancestor", () => {
    expect(freeBytesAt(join(ROOT, "does", "not", "exist"))).toBeGreaterThan(0);
  });
});

describe("DiskGuard", () => {
  it("tells the owner once per critical episode, and again only after the disk was back above the low line", async () => {
    const free = { value: 20 as number | null };
    const { g, notify } = guard(free);
    g.check();
    expect(notify).not.toHaveBeenCalled();

    free.value = 6;
    expect(g.check()).toBe("low");
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(notify).not.toHaveBeenCalled();

    free.value = 2;
    expect(g.check()).toBe("critical");
    await settle();
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledTimes(1);

    // Hovering around the critical line: no second message.
    free.value = 4; g.check(); await settle();
    free.value = 2; g.check(); await settle();
    free.value = 1; g.check(); await settle();
    expect(notify).toHaveBeenCalledTimes(1);

    // Back to ok re-arms it.
    free.value = 30; expect(g.check()).toBe("ok");
    expect(log.info).toHaveBeenCalled();
    free.value = 2; g.check(); await settle();
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it("tries again on the next check when the message could not be sent", async () => {
    const free = { value: 1 as number | null };
    const notify = vi.fn(async () => false);
    const { g } = guard(free, notify);
    g.check(); await settle();
    g.check(); await settle();
    expect(notify).toHaveBeenCalledTimes(2);
    notify.mockResolvedValue(true);
    g.check(); await settle();
    g.check(); await settle();
    expect(notify).toHaveBeenCalledTimes(3);
  });

  it("repeats the low warning at most hourly", () => {
    const free = { value: 5 as number | null };
    const { g, now } = guard(free);
    g.check();
    now.value += 10 * 60_000; g.check();
    expect(log.warn).toHaveBeenCalledTimes(1);
    now.value += 60 * 60_000; g.check();
    expect(log.warn).toHaveBeenCalledTimes(2);
  });

  it("publishes its state for other processes and as diskPressure() while started", () => {
    const free = { value: 5 as number | null };
    const { g, statePath } = guard(free);
    expect(diskPressure()).toBe("ok");
    g.start();
    try {
      expect(diskPressure()).toBe("low");
      expect(readDiskGuardState(statePath, 1_000_000)).toMatchObject({ level: "low", freeBytes: 5 * GIB, lowFreeGB: 8 });
      // A stale file (a daemon long gone) is not believed.
      expect(readDiskGuardState(statePath, 1_000_000 + 2 * 60 * 60_000)).toBeNull();
    } finally {
      g.stop();
    }
    expect(diskPressure()).toBe("ok");
  });

  it("keeps the last level when free space cannot be read", () => {
    const free = { value: 5 as number | null };
    const { g } = guard(free);
    g.check();
    free.value = null;
    expect(g.check()).toBe("low");
  });
});

describe("backupDiskRefusal", () => {
  const base = { targetDir: "/backups", tomoHome: "/home/.tomo", guard: cfg };
  it("refuses a backup onto the watched disk while it is low", () => {
    const msg = backupDiskRefusal({ ...base, deviceOf: () => "1", freeAt: () => 5 * GIB });
    expect(msg).toContain("5.0 GB free");
    expect(msg).toContain("--force");
  });
  it("never refuses a backup onto another disk, or with enough room, or with the guard off", () => {
    expect(backupDiskRefusal({ ...base, deviceOf: (p) => (p === "/backups" ? "2" : "1"), freeAt: () => 1 * GIB })).toBeNull();
    expect(backupDiskRefusal({ ...base, deviceOf: () => "1", freeAt: () => 50 * GIB })).toBeNull();
    expect(backupDiskRefusal({ ...base, guard: { ...cfg, enabled: false }, deviceOf: () => "1", freeAt: () => 1 * GIB })).toBeNull();
  });
});
