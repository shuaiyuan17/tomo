import { describe, it, expect, vi, afterAll, beforeEach, afterEach } from "vitest";
import { join } from "node:path";
import type { RestoreLeg } from "../src/cli/backup-restore.js";
import { runBackupCommand, type BackupRun } from "./helpers/backup-cli.js";

/**
 * `tomo backup restore`: the argument guard, the staged restore, and the
 * checks that a backup cannot be swapped or redirected between validation and
 * copy.
 *
 * Two layers: unit tests of `restoreLegsStaged`, which owns the staging and
 * the rollback, and end-to-end runs of the real `tomo backup restore` action:
 * with a copy that fails part-way (ENOSPC), with hostile arguments, and with a
 * backup that changes under the prompt. The injectable `node:fs` below is
 * inert unless a test arms it, so the end-to-end cases that need no failure
 * run against the real filesystem.
 *
 * Hermetic whatever the code under test does. `HOME` is redirected to a temp
 * directory in a hoisted block, before any module of the system under test is
 * imported and therefore before `BACKUPS_DIR` (`join(homedir(), "Backups",
 * "tomo")`, resolved at module load) can be computed; `node:os`'s `homedir()`,
 * `src/config.js` and the daemon PID path are all mocked to the same temp
 * tree. Isolation does not depend on the code under test honouring any
 * argument, so even a broken restore cannot touch the real `~/Backups/tomo`,
 * `~/.tomo`, or a running daemon.
 */
const paths = vi.hoisted(() => {
  const home = `/tmp/tomo-restore-staging-${process.pid}`;
  const originalHome = process.env.HOME;
  process.env.HOME = home;
  return {
    home,
    originalHome,
    backups: `${home}/Backups/tomo`,
    tomoHome: `${home}/.tomo`,
    unit: `${home}/unit`,
    /** Somewhere outside the backups root for a hostile link to point at. */
    outside: `${home}/outside`,
    // Set by a test to make the copy of a particular leg fail.
    failCopyWhenSrcEndsWith: null as string | null,
    /** Fail the rename that parks this leg's live tree aside. */
    failParkWhenSrcEndsWith: null as string | null,
    /** Fail every rename that would put a parked copy back. */
    failRestoreFromPreRestore: false,
    /** Make lstat of this path fail with EIO — "unreadable", not "absent". */
    failLstatWhenPathEndsWith: null as string | null,
    /** Fail the rename that swaps a staged copy in over this destination. */
    failSwapInWhenDestEndsWith: null as string | null,
  };
});

vi.mock("node:os", async (orig) => {
  const actual = await orig<typeof import("node:os")>();
  return { ...actual, default: { ...actual, homedir: () => paths.home }, homedir: () => paths.home };
});

vi.mock("../src/config.js", () => ({
  config: {
    tomoHome: paths.tomoHome,
    workspaceDir: join(paths.tomoHome, "workspace"),
    // The runtime default (no SESSIONS_DIR override), as `config.sessionsDir`
    // is always a string in production — the restore reads it to decide where
    // a backup's `sessions/` leg goes.
    sessionsDir: join(paths.tomoHome, "data", "sessions"),
    sdkSessionsDir: join(paths.tomoHome, "sdk-sessions"),
    dbPath: join(paths.tomoHome, "data", "tomo.db"),
    diskGuard: { enabled: false, lowFreeGB: 8, criticalFreeGB: 3, checkMinutes: 5, path: null },
    backup: { dir: null, error: null, retentionDays: 7 },
  },
  CONFIG_PATH: join(paths.tomoHome, "config.json"),
}));

vi.mock("../src/runtime-paths.js", () => ({
  defaultRuntimePaths: {
    tomoHome: paths.tomoHome,
    pidFile: join(paths.tomoHome, "nonexistent.pid"),
    watchSocketPath: join(paths.tomoHome, "watch.sock"),
  },
}));

// The only way to provoke a mid-copy failure deterministically. Matches on the
// source path, which does not depend on where the copy goes (straight onto the
// live destination, or into a sibling to swap in).
vi.mock("node:fs", async (orig) => {
  const actual = await orig<typeof import("node:fs")>();
  return {
    ...actual,
    default: actual,
    cpSync: ((src: unknown, dest: unknown, opts?: unknown) => {
      if (
        paths.failCopyWhenSrcEndsWith
        && typeof src === "string"
        && src.endsWith(paths.failCopyWhenSrcEndsWith)
      ) {
        const err = new Error(`ENOSPC: no space left on device, copyfile '${src}'`);
        (err as NodeJS.ErrnoException).code = "ENOSPC";
        throw err;
      }
      return (actual.cpSync as (...a: unknown[]) => unknown)(src, dest, opts);
    }) as typeof actual.cpSync,
    lstatSync: ((path: unknown, opts?: unknown) => {
      if (
        paths.failLstatWhenPathEndsWith
        && typeof path === "string"
        && path.endsWith(paths.failLstatWhenPathEndsWith)
      ) {
        throw errno("EIO", `EIO: i/o error, lstat '${path}'`);
      }
      return (actual.lstatSync as (...a: unknown[]) => unknown)(path, opts);
    }) as typeof actual.lstatSync,
    renameSync: ((from: unknown, to: unknown) => {
      const f = String(from);
      const t = String(to);
      if (paths.failParkWhenSrcEndsWith && t.includes(".pre-restore-") && f.endsWith(paths.failParkWhenSrcEndsWith)) {
        throw errno("EPERM", `EPERM: operation not permitted, rename '${f}'`);
      }
      if (paths.failSwapInWhenDestEndsWith && f.includes(".restoring-") && t.endsWith(paths.failSwapInWhenDestEndsWith)) {
        throw errno("EPERM", `EPERM: operation not permitted, rename '${f}'`);
      }
      if (paths.failRestoreFromPreRestore && f.includes(".pre-restore-")) {
        throw errno("EROFS", `EROFS: read-only file system, rename '${f}'`);
      }
      return (actual.renameSync as (...a: unknown[]) => unknown)(from, to);
    }) as typeof actual.renameSync,
  };
});

function errno(code: string, message: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

const { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } =
  await import("node:fs");
const actualCopy = (from: string, to: string): void => cpSync(from, to, { recursive: true, dereference: false });
const { backupCommand, setPromptOutput } = await import("../src/cli/backup.js");
const { restoreLegsStaged, StagedRestoreError, sweepRestoreLeftovers } = await import("../src/cli/backup-restore.js");
const { acquireRestoreLock, RestoreLockHeldError } = await import("../src/restore-lock.js");

afterAll(() => {
  rmSync(paths.home, { recursive: true, force: true });
  if (paths.originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = paths.originalHome;
});

beforeEach(() => {
  resetInjections();
  rmSync(paths.home, { recursive: true, force: true });
});

afterEach(() => {
  resetInjections();
  vi.restoreAllMocks();
});

function resetInjections(): void {
  paths.failCopyWhenSrcEndsWith = null;
  paths.failParkWhenSrcEndsWith = null;
  paths.failRestoreFromPreRestore = false;
  paths.failLstatWhenPathEndsWith = null;
  paths.failSwapInWhenDestEndsWith = null;
}

/** Two source trees and two live trees, each with a distinguishable marker. */
function unitFixture(): { legs: RestoreLeg[]; live: string[] } {
  const src = join(paths.unit, "backup");
  const live = join(paths.unit, "live");
  for (const name of ["alpha", "beta"]) {
    mkdirSync(join(src, name), { recursive: true });
    writeFileSync(join(src, name, "file.txt"), `restored ${name}`);
    mkdirSync(join(live, name), { recursive: true });
    writeFileSync(join(live, name, "file.txt"), `live ${name}`);
    writeFileSync(join(live, name, "only-live.txt"), "irreplaceable");
  }
  return {
    legs: [
      { label: "alpha/", src: join(src, "alpha"), dest: join(live, "alpha") },
      { label: "beta/", src: join(src, "beta"), dest: join(live, "beta") },
    ],
    live: [join(live, "alpha"), join(live, "beta")],
  };
}

function leftovers(dir: string): string[] {
  return readdirSync(dir).filter((n) => n.includes(".restoring-") || n.includes(".pre-restore-"));
}

describe("restoreLegsStaged", () => {
  it("restores every leg and leaves no staging or pre-restore directories", () => {
    const { legs, live } = unitFixture();
    const done: string[] = [];

    restoreLegsStaged(legs, { onLegRestored: (leg) => done.push(leg.label) });

    expect(done).toEqual(["alpha/", "beta/"]);
    for (const [i, dir] of live.entries()) {
      const name = ["alpha", "beta"][i];
      expect(readFileSync(join(dir, "file.txt"), "utf-8")).toBe(`restored ${name}`);
      expect(existsSync(join(dir, "only-live.txt"))).toBe(false);
    }
    expect(leftovers(join(paths.unit, "live"))).toEqual([]);
  });

  it("leaves the live data intact when the SECOND leg fails to copy", () => {
    // A copy that fails part-way, as a 2.8 GB backup onto a disk with 1 GB
    // free would.
    const { legs, live } = unitFixture();
    const copied: string[] = [];

    expect(() => restoreLegsStaged(legs, {
      copy: (src, dest) => {
        if (src.endsWith("beta")) throw new Error("ENOSPC: no space left on device");
        copied.push(src);
        mkdirSync(dest, { recursive: true });
        writeFileSync(join(dest, "file.txt"), readFileSync(join(src, "file.txt")));
      },
    })).toThrow(/ENOSPC/);

    expect(copied).toHaveLength(1); // it really did get as far as the second leg
    for (const [i, dir] of live.entries()) {
      const name = ["alpha", "beta"][i];
      expect(readFileSync(join(dir, "file.txt"), "utf-8")).toBe(`live ${name}`);
      expect(existsSync(join(dir, "only-live.txt"))).toBe(true);
    }
    expect(leftovers(join(paths.unit, "live"))).toEqual([]);
  });

  it("refuses to swap in a copy that stopped part-way", () => {
    // A copy that neither throws nor finishes — a killed process, a truncated
    // write. Without verification this swaps silently and the missing files
    // are only discovered later, by which point the original is gone.
    const { legs, live } = unitFixture();
    writeFileSync(join(legs[0].src, "second.txt"), "also in the backup");

    expect(() => restoreLegsStaged(legs, {
      copy: (src, dest) => {
        mkdirSync(dest, { recursive: true });
        writeFileSync(join(dest, "file.txt"), readFileSync(join(src, "file.txt")));
      },
    })).toThrow(/does not match the backup/);

    expect(readFileSync(join(live[0], "file.txt"), "utf-8")).toBe("live alpha");
    expect(existsSync(join(live[0], "only-live.txt"))).toBe(true);
    expect(leftovers(join(paths.unit, "live"))).toEqual([]);
  });

  it("rolls back the legs it already swapped when a later swap fails", () => {
    const { legs, live } = unitFixture();
    let renames = 0;

    expect(() => restoreLegsStaged(legs, {
      rename: (from, to) => {
        renames += 1;
        // Fail on the second leg's move-the-live-tree-aside step, i.e. after
        // the first leg is fully swapped in.
        if (renames === 3) throw new Error("EPERM: operation not permitted");
        renameSync(from, to);
      },
    })).toThrow(/EPERM/);

    // Both legs are exactly as they were — including the first, which HAD
    // been swapped and was rolled back.
    for (const [i, dir] of live.entries()) {
      const name = ["alpha", "beta"][i];
      expect(readFileSync(join(dir, "file.txt"), "utf-8")).toBe(`live ${name}`);
      expect(existsSync(join(dir, "only-live.txt"))).toBe(true);
    }
    expect(leftovers(join(paths.unit, "live"))).toEqual([]);
  });

  it("never leaves a destination absent when the rollback itself fails", () => {
    // The correlated failure: whatever broke the swap (a volume remounted
    // read-only, EIO) also breaks putting the original back. Stopping after
    // moving the restored tree aside would leave the live path absent while
    // the caller prints "nothing was replaced".
    const { legs, live } = unitFixture();
    let renames = 0;

    let caught: unknown;
    try {
      restoreLegsStaged(legs, {
        stamp: "TESTSTAMP",
        rename: (from, to) => {
          renames += 1;
          // 3rd rename = parking beta's live tree, i.e. after alpha swapped.
          if (renames === 3) throw new Error("EIO: i/o error");
          // ...and the rollback's put-the-original-back also fails.
          if (from.includes(".pre-restore-")) throw new Error("EROFS: read-only file system");
          renameSync(from, to);
        },
      });
    } catch (err) {
      caught = err;
    }

    // Something valid occupies the path: the backup's copy, which is wrong
    // but complete. An absent directory is neither.
    expect(existsSync(live[0])).toBe(true);
    expect(readFileSync(join(live[0], "file.txt"), "utf-8")).toBe("restored alpha");
    // The original is still on disk, and the error says where.
    expect(existsSync(join(paths.unit, "live", "alpha.pre-restore-TESTSTAMP"))).toBe(true);

    expect(caught).toBeInstanceOf(StagedRestoreError);
    const err = caught as InstanceType<typeof StagedRestoreError>;
    expect(err.rollbackClean).toBe(false);
    expect(err.recovery).toHaveLength(1);
    expect(err.recovery[0]).toMatchObject({
      label: "alpha/",
      dest: live[0],
      occupiedBy: "the backup's copy",
      preRestore: join(paths.unit, "live", "alpha.pre-restore-TESTSTAMP"),
    });
  });

  it("reports a clean rollback as clean", () => {
    const { legs } = unitFixture();
    let renames = 0;

    let caught: unknown;
    try {
      restoreLegsStaged(legs, {
        rename: (from, to) => {
          renames += 1;
          if (renames === 3) throw new Error("EIO: i/o error");
          renameSync(from, to);
        },
      });
    } catch (err) { caught = err; }

    expect((caught as InstanceType<typeof StagedRestoreError>).rollbackClean).toBe(true);
    expect((caught as InstanceType<typeof StagedRestoreError>).recovery).toEqual([]);
  });

  it("refuses up front when the volume cannot hold the staged copy", () => {
    // Staging needs room for the copy ALONGSIDE the live tree. Asking first
    // turns "ENOSPC half-way through 2.8 GB" into a refusal naming both
    // numbers, with nothing written.
    const { legs, live } = unitFixture();

    expect(() => restoreLegsStaged(legs, { freeSpace: () => 8 }))
      .toThrow(/not enough free space[\s\S]*available/);

    expect(readFileSync(join(live[0], "file.txt"), "utf-8")).toBe("live alpha");
    expect(leftovers(join(paths.unit, "live"))).toEqual([]);
  });

  it("proceeds when free space cannot be determined", () => {
    const { legs, live } = unitFixture();
    restoreLegsStaged(legs, { freeSpace: () => null });
    expect(readFileSync(join(live[0], "file.txt"), "utf-8")).toBe("restored alpha");
  });

  it("keeps the pre-restore copies until every leg has swapped", () => {
    const { legs } = unitFixture();
    const seen: string[][] = [];

    restoreLegsStaged(legs, {
      stamp: "TESTSTAMP",
      onLegRestored: () => seen.push(leftovers(join(paths.unit, "live")).sort()),
    });

    // After the first leg: its own live tree is parked as .pre-restore, and
    // the second leg's staged copy is still waiting.
    expect(seen[0]).toEqual(["alpha.pre-restore-TESTSTAMP", "beta.restoring-TESTSTAMP"]);
    expect(seen[1]).toEqual(["alpha.pre-restore-TESTSTAMP", "beta.pre-restore-TESTSTAMP"]);
    // ...and only then are they deleted.
    expect(leftovers(join(paths.unit, "live"))).toEqual([]);
  });
});

const VALID = "2026-08-30_0142";
const validDir = join(paths.backups, VALID);
const liveMarker = join(paths.tomoHome, "data", "live.txt");

function cliFixture(): void {
  mkdirSync(join(validDir, "data"), { recursive: true });
  writeFileSync(join(validDir, "data", "restored.txt"), "from backup");
  mkdirSync(join(validDir, "workspace"), { recursive: true });
  writeFileSync(join(validDir, "workspace", "SOUL.md"), "backup soul");
  mkdirSync(join(validDir, "sdk-sessions"), { recursive: true });
  writeFileSync(join(validDir, "sdk-sessions", "s.jsonl"), "backup session");
  writeFileSync(join(validDir, "config.json"), '{"from":"backup"}');

  mkdirSync(join(paths.tomoHome, "data"), { recursive: true });
  writeFileSync(liveMarker, "live");
  mkdirSync(join(paths.tomoHome, "workspace"), { recursive: true });
  writeFileSync(join(paths.tomoHome, "workspace", "SOUL.md"), "live soul");
  mkdirSync(join(paths.tomoHome, "sdk-sessions"), { recursive: true });
  writeFileSync(join(paths.tomoHome, "sdk-sessions", "live.jsonl"), "live session");
  writeFileSync(join(paths.tomoHome, "config.json"), '{"from":"live"}');
}

/** Run the real `restore` action; `answer` is stdin for its confirmation prompt. */
function runRestore(arg: string, answer: Iterable<string> | AsyncIterable<string> = ["y\n"]): Promise<BackupRun> {
  return runBackupCommand(backupCommand, setPromptOutput, ["restore", arg], answer);
}

describe("tomo backup restore — a leg fails to copy", () => {
  beforeEach(() => { cliFixture(); });

  it("leaves every live tree intact when the data/ copy runs out of space", async () => {
    // data/ is the second leg, so the first (config.json) has already been
    // staged when this throws.
    paths.failCopyWhenSrcEndsWith = join(VALID, "data");

    // runRestore rejects if anything but process.exit escapes the command.
    const { errors, exitCodes } = await runRestore(VALID);

    // The live data first: a restore that deletes the live tree before its
    // copy is complete loses data that is in no backup.
    expect(existsSync(liveMarker)).toBe(true);
    expect(readFileSync(liveMarker, "utf-8")).toBe("live");
    expect(existsSync(join(paths.tomoHome, "data", "restored.txt"))).toBe(false);
    // Nor was the leg that had staged applied: all or nothing.
    expect(readFileSync(join(paths.tomoHome, "config.json"), "utf-8")).toContain("live");
    expect(readFileSync(join(paths.tomoHome, "sdk-sessions", "live.jsonl"), "utf-8")).toBe("live session");
    // The workspace leg runs after the staged ones, so it is untouched too.
    expect(readFileSync(join(paths.tomoHome, "workspace", "SOUL.md"), "utf-8")).toBe("live soul");
    expect(leftovers(paths.tomoHome)).toEqual([]);

    // And the failure is reported rather than thrown out of the command (the
    // await above would have rejected).
    expect(errors.join("\n")).toContain("Restore failed");
    expect(errors.join("\n")).toContain("ENOSPC");
    expect(exitCodes).toContain(1);
  });

  it("still restores every leg when nothing fails", async () => {
    const { logs, exitCodes } = await runRestore(VALID);

    expect(logs.join("\n")).toContain("Restore complete.");
    expect(exitCodes).not.toContain(1);
    expect(readFileSync(join(paths.tomoHome, "data", "restored.txt"), "utf-8")).toBe("from backup");
    expect(existsSync(liveMarker)).toBe(false);
    expect(readFileSync(join(paths.tomoHome, "config.json"), "utf-8")).toContain("backup");
    expect(readFileSync(join(paths.tomoHome, "sdk-sessions", "s.jsonl"), "utf-8")).toBe("backup session");
    expect(readFileSync(join(paths.tomoHome, "workspace", "SOUL.md"), "utf-8")).toBe("backup soul");
    expect(leftovers(paths.tomoHome)).toEqual([]);
  });

  it("asks for confirmation on the injected stream, not on the suite's stdout", async () => {
    // `rl.question` echoes its prompt to the readline interface's `output`.
    // Were that `process.stdout`, every restore test would write a stray
    // "Proceed? [y/N] " into the middle of `npm test`'s own output, none of
    // them attributable to a test.
    const stdoutWrites: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
      stdoutWrites.push(String(chunk));
      return true;
    }) as never);

    const { prompts } = await runRestore(VALID);

    // The question was really asked...
    expect(prompts).toContain("Proceed?");
    // ...and it went nowhere near the suite's stdout.
    expect(stdoutWrites.join("")).not.toContain("Proceed?");
  });
});

describe("restoreLegsStaged — what it refuses to guess", () => {
  it("does not treat an unreadable live path as absent", () => {
    // A file leg, because that is where a wrong answer is silent: `rename`
    // onto an existing FILE overwrites it. If "EIO on lstat" read as "nothing
    // live here", the swap would skip parking, rename the staged copy over the
    // original, and a later rollback would have nothing to put back while
    // calling itself clean.
    const src = join(paths.unit, "backup", "config.json");
    const dest = join(paths.unit, "live", "config.json");
    mkdirSync(join(paths.unit, "backup"), { recursive: true });
    mkdirSync(join(paths.unit, "live"), { recursive: true });
    writeFileSync(src, "from backup");
    writeFileSync(dest, "the only live copy");
    paths.failLstatWhenPathEndsWith = join("live", "config.json");

    let thrown: unknown;
    try {
      restoreLegsStaged([{ label: "config.json", src, dest }], { freeSpace: () => null });
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeInstanceOf(StagedRestoreError);
    expect((thrown as Error).message).toMatch(/EIO/);
    paths.failLstatWhenPathEndsWith = null;
    expect(readFileSync(dest, "utf-8")).toBe("the only live copy");
    expect(leftovers(join(paths.unit, "live"))).toEqual([]);
  });

  it("does not call the rollback clean when something foreign took the live path mid-swap", () => {
    // The original was parked, then something else — not this restore —
    // created a directory at the live path before the staged copy could be
    // renamed in (ENOTEMPTY). The original is safe at `.pre-restore-*`, but
    // the live path holds neither it nor the backup, and "nothing was
    // replaced" would be false.
    const { legs, live } = unitFixture();
    let thrown: unknown;
    try {
      restoreLegsStaged(legs, {
        freeSpace: () => null,
        rename: (from, to) => {
          if (to.endsWith("beta") && from.includes(".restoring-")) {
            mkdirSync(join(to, "intruder"), { recursive: true });
          }
          renameSync(from, to);
        },
      });
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeInstanceOf(StagedRestoreError);
    const e = thrown as InstanceType<typeof StagedRestoreError>;
    expect(e.rollbackClean).toBe(false);
    expect(e.recovery).toHaveLength(1);
    expect(e.recovery[0].label).toBe("beta/");
    expect(e.recovery[0].occupiedBy).toBe("something that appeared during the restore");
    expect(readFileSync(join(e.recovery[0].preRestore, "only-live.txt"), "utf-8")).toBe("irreplaceable");
    // The leg that had already swapped was rolled back.
    expect(readFileSync(join(live[0], "file.txt"), "utf-8")).toBe("live alpha");
  });

  it("names the entry on which the staged copy differs, not just a total", () => {
    // Same entry count, same total bytes, different tree: a copy that dropped
    // one file and gained another of the same size. Count-plus-size cannot see
    // it; a per-entry manifest names the first entry that differs.
    const { legs } = unitFixture();
    let thrown: unknown;
    try {
      restoreLegsStaged(legs, {
        freeSpace: () => null,
        copy: (from, to) => {
          actualCopy(from, to);
          if (from.endsWith("alpha")) renameSync(join(to, "file.txt"), join(to, "eile.txt"));
        },
      });
    } catch (err) {
      thrown = err;
    }

    expect((thrown as Error).message).toMatch(/alpha\/: staged copy does not match the backup/);
    expect((thrown as Error).message).toContain("eile.txt");
    expect(leftovers(join(paths.unit, "live"))).toEqual([]);
  });

  it("counts what a leg's prepare step will add to the staged copy, and nothing for a tree that is not there", () => {
    const src = join(paths.unit, "backup");
    mkdirSync(join(src, "alpha"), { recursive: true });
    writeFileSync(join(src, "alpha", "file.txt"), "x".repeat(100));
    const kept = join(paths.unit, "kept");
    mkdirSync(kept, { recursive: true });
    writeFileSync(join(kept, "big.bin"), "z".repeat(1_000_000));
    const leg = (alsoStaged?: string[]): RestoreLeg[] => [{ label: "alpha/", src: join(src, "alpha"), dest: join(paths.unit, "live", "alpha"), ...(alsoStaged ? { alsoStaged } : {}) }];
    const room = { freeSpace: () => 500_000 };

    expect(() => restoreLegsStaged(leg([kept]), room)).toThrow(/not enough free space/);
    expect(existsSync(join(paths.unit, "live", "alpha"))).toBe(false);
    expect(() => restoreLegsStaged(leg([join(paths.unit, "absent")]), room)).not.toThrow();
    expect(readFileSync(join(paths.unit, "live", "alpha", "file.txt"), "utf-8")).toBe("x".repeat(100));
  });

  it("never stages what a leg leaves out: not copied, not compared, not counted, and not in a staged copy a killed run leaves", () => {
    const src = join(paths.unit, "backup", "data");
    mkdirSync(join(src, "cron"), { recursive: true });
    writeFileSync(join(src, "cron", "jobs.json"), "{}");
    mkdirSync(join(src, "opencode", "state"), { recursive: true });
    writeFileSync(join(src, "opencode", "state", "sessions.db"), "y".repeat(1_000_000));
    // A same-named entry deeper down is not what is left out.
    mkdirSync(join(src, "cron", "opencode"), { recursive: true });
    const leg: RestoreLeg = { label: "data/", src, dest: join(paths.unit, "live", "data"), leaveOut: ["opencode"] };
    const staged: string[][] = [];
    // A run killed after its copy: the check fails and nothing is cleaned up, as after a kill.
    expect(() => restoreLegsStaged([{ ...leg, verify: (staging) => { staged.push((readdirSync(staging, { recursive: true }) as string[]).sort()); throw new Error("killed"); } }], {
      remove: () => {}, freeSpace: () => 500_000, stamp: "20260101-000000-1",
    })).toThrow(/killed/);
    expect(staged).toEqual([["cron", "cron/jobs.json", "cron/opencode"]]);
    const leftOver = join(paths.unit, "live", "data.restoring-20260101-000000-1");
    expect((readdirSync(leftOver, { recursive: true }) as string[]).filter((file) => file.startsWith("opencode"))).toEqual([]);
    rmSync(leftOver, { recursive: true, force: true });

    // And the restore goes through, the 1 MB left out of the free-space count.
    restoreLegsStaged([leg], { freeSpace: () => 500_000 });
    expect(readdirSync(join(paths.unit, "live", "data")).sort()).toEqual(["cron"]);
  });

  it("does not walk what a leg leaves out when it counts free space: an unreadable one there neither is read nor drops the rest of the leg from the count", () => {
    const src = join(paths.unit, "backup", "data");
    mkdirSync(join(src, "cron"), { recursive: true });
    writeFileSync(join(src, "cron", "big.bin"), "z".repeat(1_000_000));
    const locked = join(src, "opencode", "state");
    mkdirSync(locked, { recursive: true });
    chmodSync(locked, 0o000);
    try {
      const leg: RestoreLeg = { label: "data/", src, dest: join(paths.unit, "live", "data"), leaveOut: ["opencode"] };
      // Counted without the left-out tree: 1 MB is still more than 500 kB.
      expect(() => restoreLegsStaged([leg], { freeSpace: () => 500_000 })).toThrow(/not enough free space/);
      restoreLegsStaged([leg], { freeSpace: () => null });
      expect(readdirSync(join(paths.unit, "live", "data"))).toEqual(["cron"]);
    } finally {
      chmodSync(locked, 0o700);
    }
  });

  it("checks free space on the volume each leg is going to, not just the first", () => {
    // sdkSessionsDir is configurable and can live on another disk. A roomy
    // first volume must not vouch for a full second one.
    const src = join(paths.unit, "backup");
    mkdirSync(join(src, "alpha"), { recursive: true });
    writeFileSync(join(src, "alpha", "file.txt"), "x".repeat(100));
    mkdirSync(join(src, "beta"), { recursive: true });
    writeFileSync(join(src, "beta", "file.txt"), "y".repeat(100));
    const legs: RestoreLeg[] = [
      { label: "alpha/", src: join(src, "alpha"), dest: join(paths.unit, "diskA", "alpha") },
      { label: "beta/", src: join(src, "beta"), dest: join(paths.unit, "diskB", "beta") },
    ];

    expect(() => restoreLegsStaged(legs, {
      volumeOf: (path) => (path.endsWith("diskB") ? "B" : "A"),
      freeSpace: (path) => (path.endsWith("diskB") ? 10 : 10 ** 12),
    })).toThrow(/not enough free space[\s\S]*volume holding .*diskB/);
    expect(existsSync(join(paths.unit, "diskA", "alpha"))).toBe(false);
  });
});

describe("restoreLegsStaged — leftovers and the paths a swap can fail on", () => {
  it("pools legs whose volume cannot be named, against the first one's free space", () => {
    const { legs } = unitFixture();
    const asked: string[] = [];
    expect(() => restoreLegsStaged(legs, { volumeOf: () => null, freeSpace: (at) => { asked.push(at); return 1; } }))
      .toThrow(/not enough free space[\s\S]*volume holding .*live\. /);
    expect(asked).toEqual([join(paths.unit, "live")]);
  });

  it("clears a staging or pre-restore directory a killed run left under this run's stamp", () => {
    const { legs, live } = unitFixture();
    const stamp = "20260101-000000-9";
    mkdirSync(`${live[0]}.restoring-${stamp}`, { recursive: true });
    writeFileSync(join(`${live[0]}.restoring-${stamp}`, "stale.txt"), "old");
    mkdirSync(`${live[1]}.pre-restore-${stamp}`, { recursive: true });
    restoreLegsStaged(legs, { stamp, freeSpace: () => null });
    expect(readdirSync(live[0])).toEqual(["file.txt"]);
    expect(readFileSync(join(live[1], "file.txt"), "utf-8")).toBe("restored beta");
    expect(leftovers(join(paths.unit, "live"))).toEqual([]);
  });

  it("passes on a StagedRestoreError a leg's prepare step throws, as it is", () => {
    const { legs, live } = unitFixture();
    const own = new StagedRestoreError("prepare refused", { rollbackClean: false, recovery: [{ label: "x", dest: "y", occupiedBy: "nothing", preRestore: "w" }] });
    let thrown: unknown;
    try {
      restoreLegsStaged([legs[0], { ...legs[1], prepare: () => { throw own; } }], { freeSpace: () => null });
    } catch (err) { thrown = err; }
    expect(thrown).toBe(own);
    expect(readFileSync(join(live[0], "file.txt"), "utf-8")).toBe("live alpha");
    expect(leftovers(join(paths.unit, "live"))).toEqual([]);
  });

  it("says a live path that could not be read during a failed swap is unreadable, and leaves the original parked", () => {
    const { legs, live } = unitFixture();
    const warnings: string[] = [];
    let thrown: unknown;
    try {
      restoreLegsStaged(legs, {
        freeSpace: () => null,
        onWarning: (message) => warnings.push(message),
        rename: (from, to) => {
          if (to.endsWith("beta") && from.includes(".restoring-")) {
            paths.failLstatWhenPathEndsWith = join("live", "beta");
            throw new Error("swap failed");
          }
          renameSync(from, to);
        },
      });
    } catch (err) { thrown = err; }
    paths.failLstatWhenPathEndsWith = null;
    const e = thrown as InstanceType<typeof StagedRestoreError>;
    expect(e.message).toBe("swap failed");
    expect(e.rollbackClean).toBe(false);
    expect(e.recovery.map((r) => [r.label, r.occupiedBy])).toEqual([["beta/", "something that could not be read"]]);
    expect(warnings).toContain(`${live[1]} is unreadable; leaving ${e.recovery[0].preRestore} where it is`);
    expect(readFileSync(join(e.recovery[0].preRestore, "only-live.txt"), "utf-8")).toBe("irreplaceable");
    expect(readFileSync(join(live[0], "file.txt"), "utf-8")).toBe("live alpha");
  });

  it("reports a parked original it could not move back after a failed swap", () => {
    const { legs, live } = unitFixture();
    const warnings: string[] = [];
    let thrown: unknown;
    try {
      restoreLegsStaged([legs[1]], {
        freeSpace: () => null,
        onWarning: (message) => warnings.push(message),
        rename: (from, to) => {
          if (from.includes(".restoring-")) throw new Error("swap failed");
          if (from.includes(".pre-restore-")) throw new Error("EROFS");
          renameSync(from, to);
        },
      });
    } catch (err) { thrown = err; }
    const e = thrown as InstanceType<typeof StagedRestoreError>;
    expect(e.rollbackClean).toBe(false);
    expect(e.recovery).toHaveLength(1);
    expect(e.recovery[0]).toMatchObject({ label: "beta/", dest: live[1] });
    expect(warnings[0]).toBe(`Could not restore beta/ from ${e.recovery[0].preRestore}: EROFS`);
    expect(leftovers(join(paths.unit, "live")).filter((n) => n.includes(".restoring-"))).toEqual([]);
  });
});

describe("acquireRestoreLock", () => {
  it("refuses while another restore holds the lock", () => {
    const dir = join(paths.unit, "tomo");
    const release = acquireRestoreLock(dir, { pid: 1111, isAlive: () => true });

    expect(() => acquireRestoreLock(dir, { pid: 2222, isAlive: () => true })).toThrow(RestoreLockHeldError);
    expect(readFileSync(join(dir, "restore.lock"), "utf-8").trim()).toBe("1111");

    release();
    expect(existsSync(join(dir, "restore.lock"))).toBe(false);
  });

  it("takes over a lock whose holder is gone", () => {
    const dir = join(paths.unit, "tomo");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "restore.lock"), "1111\n");

    const release = acquireRestoreLock(dir, { pid: 2222, isAlive: (pid) => pid !== 1111 });

    expect(readFileSync(join(dir, "restore.lock"), "utf-8").trim()).toBe("2222");
    expect(readdirSync(dir)).toEqual(["restore.lock"]); // no claim, no private file left
    release();
    expect(existsSync(join(dir, "restore.lock"))).toBe(false);
  });

  it("does not take over a stale lock while another taker holds the claim", () => {
    // Both judged pid 1111 dead. The other taker is inside the takeover;
    // this one must not remove what it is about to create.
    const dir = join(paths.unit, "tomo");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "restore.lock"), "1111\n");
    writeFileSync(join(dir, "restore.lock.claim"), "3333\n");

    expect(() => acquireRestoreLock(dir, { pid: 2222, isAlive: (pid) => pid !== 1111 }))
      .toThrow(RestoreLockHeldError);
    expect(readFileSync(join(dir, "restore.lock"), "utf-8").trim()).toBe("1111");
    expect(readFileSync(join(dir, "restore.lock.claim"), "utf-8").trim()).toBe("3333");
  });

  it("does not steal a leftover claim even when its taker is gone", () => {
    // Removing a claim judged dead is the same check-then-unlink the claim
    // exists to prevent. A leftover claim is refused and named instead.
    const dir = join(paths.unit, "tomo");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "restore.lock"), "1111\n");
    writeFileSync(join(dir, "restore.lock.claim"), "3333\n");

    expect(() => acquireRestoreLock(dir, { pid: 2222, isAlive: () => false }))
      .toThrow(/remove .*restore\.lock\.claim/);
    expect(readFileSync(join(dir, "restore.lock"), "utf-8").trim()).toBe("1111");
    expect(readFileSync(join(dir, "restore.lock.claim"), "utf-8").trim()).toBe("3333");
  });

  it("steps aside when the lock changed hands while it was deciding", () => {
    // Judged 1111 dead; by the time the claim is held, 4444 (alive) has the
    // lock. The re-read under the claim must see that and refuse.
    const dir = join(paths.unit, "tomo");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "restore.lock"), "1111\n");
    let asked = 0;
    const isAlive = (pid: number): boolean => {
      asked += 1;
      if (asked === 1) {
        // The first liveness question is about 1111; swap the lock underneath.
        writeFileSync(join(dir, "restore.lock"), "4444\n");
        return false;
      }
      return pid === 4444;
    };

    expect(() => acquireRestoreLock(dir, { pid: 2222, isAlive })).toThrow(/pid 4444/);
    expect(readFileSync(join(dir, "restore.lock"), "utf-8").trim()).toBe("4444");
    expect(existsSync(join(dir, "restore.lock.claim"))).toBe(false);
  });

  it("releases only its own lock", () => {
    // The lock was taken over by a later restore after this one was judged
    // dead; releasing must not remove the newer holder's lock.
    const dir = join(paths.unit, "tomo");
    const release = acquireRestoreLock(dir, { pid: 1111, isAlive: () => true });
    writeFileSync(join(dir, "restore.lock"), "3333\n");

    release();

    expect(readFileSync(join(dir, "restore.lock"), "utf-8").trim()).toBe("3333");
  });

  it.skipIf(process.getuid?.() === 0)("does not take over a lock it cannot read: it may be a live restore's", () => {
    const dir = join(paths.unit, "tomo");
    mkdirSync(dir, { recursive: true });
    const lock = join(dir, "restore.lock");
    writeFileSync(lock, "1111\n");
    chmodSync(lock, 0o000);
    try {
      expect(() => acquireRestoreLock(dir, { pid: 2222, isAlive: () => false })).toThrow(/remove .*restore\.lock/);
      expect(existsSync(lock)).toBe(true);
      expect(readdirSync(dir)).toEqual(["restore.lock"]);
    } finally {
      chmodSync(lock, 0o600);
    }
    expect(readFileSync(lock, "utf-8").trim()).toBe("1111");
  });
});

describe("sweepRestoreLeftovers", () => {
  it("ignores names that merely start with the leg's prefix", () => {
    // Anything moved onto the live path BECOMES the live data, so only a name
    // this module could have written qualifies. A user's own directory that
    // happens to share the prefix is neither moved nor reported.
    const dest = join(paths.unit, "live", "data");
    mkdirSync(join(paths.unit, "live"), { recursive: true });
    const impostor = `${dest}.pre-restore-z`;
    mkdirSync(impostor, { recursive: true });
    writeFileSync(join(impostor, "registry.json"), "not a backup of anything");

    const found = sweepRestoreLeftovers([{ label: "data/", dest }]);

    expect(found).toEqual([]);
    expect(existsSync(dest)).toBe(false);
    expect(existsSync(impostor)).toBe(true);
  });

  it("leaves two parked copies alone even when the live path is missing", () => {
    // Two interrupted restores. Which parked copy is "the" original is not
    // knowable here — stamps from the same second cannot even be ordered.
    const dest = join(paths.unit, "live", "data");
    mkdirSync(join(paths.unit, "live"), { recursive: true });
    const older = `${dest}.pre-restore-20260101-000000-11`;
    const newer = `${dest}.pre-restore-20260101-000000-99`;
    mkdirSync(older, { recursive: true });
    mkdirSync(newer, { recursive: true });

    const found = sweepRestoreLeftovers([{ label: "data/", dest }]);

    expect(existsSync(dest)).toBe(false);
    expect(found.map((f) => [f.path, f.recovered])).toEqual([[older, false], [newer, false]]);
  });

  it("puts back a leg whose live path is missing", () => {
    const dest = join(paths.unit, "live", "data");
    mkdirSync(join(paths.unit, "live"), { recursive: true });
    const parked = `${dest}.pre-restore-20260101-000000-99`;
    mkdirSync(parked, { recursive: true });
    writeFileSync(join(parked, "registry.json"), "the only copy");

    const found = sweepRestoreLeftovers([{ label: "data/", dest }]);

    expect(readFileSync(join(dest, "registry.json"), "utf-8")).toBe("the only copy");
    expect(found).toEqual([{ label: "data/", path: parked, kind: "pre-restore", recovered: true }]);
  });

  it("reports but does not touch a parked copy when the live path exists", () => {
    // Which of the two is wanted is not knowable from here.
    const dest = join(paths.unit, "live", "data");
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(dest, "registry.json"), "current");
    const parked = `${dest}.pre-restore-20260101-000000-99`;
    mkdirSync(parked, { recursive: true });
    const staging = `${dest}.restoring-20260101-000000-99`;
    mkdirSync(staging, { recursive: true });

    const found = sweepRestoreLeftovers([{ label: "data/", dest }]);

    expect(readFileSync(join(dest, "registry.json"), "utf-8")).toBe("current");
    expect(found.map((f) => [f.kind, f.recovered])).toEqual([["staging", false], ["pre-restore", false]]);
    expect(existsSync(parked)).toBe(true);
    expect(existsSync(staging)).toBe(true);
  });
});

describe("tomo backup restore — rollback and leftovers, end to end", () => {
  beforeEach(() => { cliFixture(); });

  it("prints recovery paths instead of a false reassurance when a rollback fails", async () => {
    // config.json swaps, data/ cannot be parked, and putting config.json back
    // fails too. Something WAS replaced, so "nothing was replaced" would be a
    // lie — and the one thing the operator needs is where their data is.
    paths.failParkWhenSrcEndsWith = join(paths.tomoHome, "data");
    paths.failRestoreFromPreRestore = true;

    const { errors, exitCodes } = await runRestore(VALID);
    const text = errors.join("\n");

    expect(exitCodes).toContain(1);
    expect(text).toContain("Some components could NOT be rolled back");
    expect(text).toContain("config.json.pre-restore-");
    expect(text).not.toContain("Nothing was replaced");
    // The live path is occupied, and the original is still on disk.
    expect(existsSync(join(paths.tomoHome, "config.json"))).toBe(true);
    const parked = readdirSync(paths.tomoHome).filter((n) => n.startsWith("config.json.pre-restore-"));
    expect(parked).toHaveLength(1);
    expect(readFileSync(join(paths.tomoHome, parked[0]), "utf-8")).toContain("live");
  });

  it("recovers a leg parked by an interrupted restore before doing anything else", async () => {
    // A previous run was killed inside the swap: `data/` is absent and the
    // only copy is parked beside it. Nothing sweeps for that on its own.
    const parked = join(paths.tomoHome, "data.pre-restore-20260101-000000-4242");
    mkdirSync(parked, { recursive: true });
    writeFileSync(join(parked, "irreplaceable.txt"), "months of transcripts");
    rmSync(join(paths.tomoHome, "data"), { recursive: true, force: true });

    // Declined at the prompt: the repair still stands.
    const { logs } = await runRestore(VALID, ["n\n"]);

    expect(logs.join("\n")).toContain("Found leftovers from an interrupted restore");
    expect(logs.join("\n")).toContain("[recovered]");
    expect(readFileSync(join(paths.tomoHome, "data", "irreplaceable.txt"), "utf-8"))
      .toBe("months of transcripts");
    expect(existsSync(parked)).toBe(false);
  });

  it("refuses to run beside another restore, before it sweeps", async () => {
    // The sweep would un-park a running restore's original at the exact
    // moment its live path is renamed aside. So: a live lock refuses the
    // command, and the parked copy — which here belongs to the "other" run —
    // is not touched.
    mkdirSync(paths.tomoHome, { recursive: true });
    writeFileSync(join(paths.tomoHome, "restore.lock"), `${process.pid}\n`);
    const parked = join(paths.tomoHome, "data.pre-restore-20260101-000000-4242");
    mkdirSync(parked, { recursive: true });
    rmSync(join(paths.tomoHome, "data"), { recursive: true, force: true });

    const { logs, errors, exitCodes } = await runRestore(VALID, ["y\n"]);

    expect(errors.join("\n")).toContain("another restore is in progress");
    expect(exitCodes).toContain(1);
    expect(logs.join("\n")).not.toContain("Found leftovers");
    expect(existsSync(parked)).toBe(true);
    expect(existsSync(join(paths.tomoHome, "data"))).toBe(false);
    // Refusing must not remove the other restore's lock either.
    expect(readFileSync(join(paths.tomoHome, "restore.lock"), "utf-8").trim()).toBe(String(process.pid));
  });

  it("does not claim success when the workspace leg fails", async () => {
    // The workspace is restored OUTSIDE the staged transaction, so its
    // failure leaves the other three restored. Saying "Restore complete."
    // there would be false.
    paths.failCopyWhenSrcEndsWith = join(VALID, "workspace");

    const { logs, errors, exitCodes } = await runRestore(VALID);

    expect(logs.join("\n")).not.toContain("Restore complete.");
    expect(errors.join("\n")).toContain("Restore INCOMPLETE");
    expect(errors.join("\n")).toContain("the workspace was not, and is as it was before");
    expect(exitCodes).toContain(1);
    // ...and the staged legs really are in place, which is why it is incomplete
    // rather than failed.
    expect(readFileSync(join(paths.tomoHome, "data", "restored.txt"), "utf-8")).toBe("from backup");
  });
});

describe("tomo backup restore — what it says when part of it fails", () => {
  beforeEach(() => { cliFixture(); });

  it("lists a parked copy it leaves in place beside a live path", async () => {
    const parked = join(paths.tomoHome, "data.pre-restore-20260101-000000-4242");
    mkdirSync(parked, { recursive: true });
    const { logs } = await runRestore(VALID, ["n\n"]);
    expect(logs).toContain(`  [left in place] ${parked}`);
    expect(logs).not.toContain("  data/ was missing and has been restored from the copy above.");
    expect(existsSync(parked)).toBe(true);
  });

  it("says the transcripts were not restored when the sessions/ leg inside data/ fails, the rest restored", async () => {
    mkdirSync(join(validDir, "sessions"), { recursive: true });
    writeFileSync(join(validDir, "sessions", "dm_owner.jsonl"), "{}\n");
    paths.failCopyWhenSrcEndsWith = join(VALID, "sessions");
    // The restore reads the backup by its real path.
    const backupSessions = join(realpathSync(validDir), "sessions");
    const { errors, exitCodes } = await runRestore(VALID);
    expect(exitCodes).toEqual([1]);
    expect(errors.slice(-4)).toEqual([
      `  [fail] sessions/: ENOSPC: no space left on device, copyfile '${backupSessions}'`,
      "\nRestore INCOMPLETE. The other components were restored; the transcripts were",
      `not. The backup's copy is at ${backupSessions}; this install reads them from`,
      `${join(paths.tomoHome, "data", "sessions")}.`,
    ]);
    expect(readFileSync(restoredMarker, "utf-8")).toBe("from backup");
  });

  it("names the one leg restored, or none, when the workspace fails", async () => {
    rmSync(join(validDir, "data"), { recursive: true });
    rmSync(join(validDir, "sdk-sessions"), { recursive: true });
    paths.failCopyWhenSrcEndsWith = join(VALID, "workspace");
    const one = await runRestore(VALID);
    expect(one.errors).toContain("\nRestore INCOMPLETE. config.json was restored;");
    rmSync(join(validDir, "config.json"));
    const none = await runRestore(VALID);
    expect(none.errors).toContain("\nRestore INCOMPLETE. This backup carried no config.json, data/, sessions/ or sdk-sessions/;");
    expect(none.errors.at(-1)).toBe(`The backup's copy is at ${join(realpathSync(validDir), "workspace")}.`);
  });

  it("says where the workspace is when it could not be put back", async () => {
    paths.failSwapInWhenDestEndsWith = join(paths.tomoHome, "workspace");
    paths.failRestoreFromPreRestore = true;
    const { errors, exitCodes } = await runRestore(VALID);
    expect(exitCodes).toEqual([1]);
    const text = errors.join("\n");
    expect(text).toContain("\nRestore INCOMPLETE. config.json, data/, sdk-sessions/ were restored;\nthe workspace was not.\n\nSome components could NOT be rolled back:");
    expect(text).not.toContain("is as it was before");
  });
});

/** A file only present in the backup, so a real restore is observable. */
const restoredMarker = join(paths.tomoHome, "data", "restored.txt");

/**
 * Where `../../<VALID>` lands from the backups root: two levels up is the fake
 * home, which is outside the root but inside our own temp tree.
 */
const traversalTarget = join(paths.home, VALID);

/** The hostile entries the guard has to refuse, on top of cliFixture(). */
function guardFixture(): void {
  cliFixture();

  // Somewhere outside the backups root for a link to point at.
  mkdirSync(join(paths.outside, "data"), { recursive: true });
  writeFileSync(join(paths.outside, "data", "loot.txt"), "attacker payload");

  // A correctly-named SYMLINK to a directory outside the root. Shape check
  // passes, existsSync passes (it follows the link), and restore would then
  // read from there while deleting the live destinations.
  symlinkSync(paths.outside, join(paths.backups, "2026-08-30_0200"), "dir");
  // A correctly-named regular file, which is not restorable either.
  writeFileSync(join(paths.backups, "2026-08-30_0300"), "not a directory");

  // DECOYS so the rejection tests discriminate. Without these, `../../../X`
  // and `/etc` are refused merely because nothing is there — the test would
  // pass without the validation it claims to exercise. With them, only
  // shape/containment can do the rejecting.
  mkdirSync(join(traversalTarget, "data"), { recursive: true });
  writeFileSync(join(traversalTarget, "data", "loot.txt"), "attacker payload");
  mkdirSync(join(paths.backups, "etc", "data"), { recursive: true });
  writeFileSync(join(paths.backups, "etc", "data", "loot.txt"), "attacker payload");
}

/** The line restore prints once it has accepted the argument. */
const ACCEPTED = "Restore from:";

/** Nothing of the live install was deleted, and nothing hostile copied in. */
function expectLiveUntouched(): void {
  expect(existsSync(liveMarker)).toBe(true);
  expect(existsSync(join(paths.tomoHome, "data", "loot.txt"))).toBe(false);
  expect(readFileSync(join(paths.tomoHome, "config.json"), "utf-8")).toContain("live");
}

describe("tomo backup restore — argument guard", () => {
  beforeEach(guardFixture);

  it.each([
    ["traversal, instead of resolving it against the backups root", "../../..", null],
    // The decoy at `traversalTarget` exists and holds a `data/` leg, so this
    // is rejected by containment rather than by nothing being there.
    ["a traversal that still ends in a valid-looking name", `../../${VALID}`, join(traversalTarget, "data")],
    // `join(BACKUPS_DIR, "/etc")` is `<backups>/etc`, which the decoy makes
    // real — so only the shape check can reject this.
    ["an absolute path", "/etc", join(paths.backups, "etc", "data")],
    // The shape check and existsSync both pass — the link is named exactly
    // like a backup and resolves to a real directory. Only lstat + realpath
    // catch it.
    ["a correctly-named symlink pointing outside the backups root", "2026-08-30_0200", null],
    ["a correctly-named entry that is not a directory", "2026-08-30_0300", null],
    // Not a discriminator: non-existence alone rejects this. Kept so the
    // plain missing-backup path stays covered.
    ["a well-formed name that does not exist", "2020-01-01_0000", null],
  ])("rejects %s", async (_label, arg, decoy) => {
    if (decoy) expect(existsSync(decoy)).toBe(true);
    const { logs, errors, exitCodes } = await runRestore(arg);
    expect(logs.join("\n")).not.toContain(ACCEPTED);
    expect(errors.join("\n")).toContain("Not a restorable backup");
    expect(exitCodes).toContain(1);
    expectLiveUntouched();
  });

  it("still accepts a genuine backup directory", async () => {
    // Declines at the prompt, so nothing is restored — reaching the prompt is
    // the assertion.
    const { logs, exitCodes } = await runRestore(VALID, ["n\n"]);
    expect(logs.join("\n")).toContain(ACCEPTED);
    expect(exitCodes).not.toContain(1);
    expect(existsSync(restoredMarker)).toBe(false);
  });
});

// The positive control for this block (nothing swapped, every leg restored)
// is "still restores every leg when nothing fails" above.
describe("tomo backup restore — swapped between validation and copy", () => {
  beforeEach(guardFixture);

  it("aborts, touching nothing live, when the validated directory becomes a symlink while the prompt is pending", async () => {
    const { errors, exitCodes } = await runRestore(VALID, (async function* () {
      // The prompt is up and the command is parked on it. In this window the
      // name still resolves, but no longer to what was validated: a check on
      // the path string alone cannot see it.
      rmSync(validDir, { recursive: true, force: true });
      symlinkSync(paths.outside, validDir, "dir");
      yield "y\n";
    })());

    expect(errors.join("\n")).toContain("changed while waiting for confirmation");
    expect(exitCodes).toContain(1);
    // Nothing live was deleted, and nothing from the attacker's tree was
    // copied in.
    expectLiveUntouched();
  });

  /**
   * Replace the validated directory with a DIFFERENT ordinary directory at the
   * same pathname. Both resolutions return the identical canonical string, so
   * only filesystem identity separates them.
   *
   * Order matters: the replacement is created while the original still
   * exists (renamed aside), so the filesystem cannot hand it the inode it just
   * freed. ext4 reuses freed inodes eagerly, and an rm-then-mkdir swap on
   * Linux can produce a "new" directory with the old dev+ino, indistinguishable
   * from no swap at all, which is what the guard keys on.
   */
  it("aborts, touching nothing live, when the directory is replaced by another directory at the same path", async () => {
    const before = statSync(validDir);

    const { errors, exitCodes } = await runRestore(VALID, (async function* () {
      const aside = `${validDir}.aside`;
      renameSync(validDir, aside);
      mkdirSync(join(validDir, "data"), { recursive: true });
      writeFileSync(join(validDir, "data", "loot.txt"), "attacker payload");
      rmSync(aside, { recursive: true, force: true });
      yield "y\n";
    })());

    // Guard the guard: the swap is built so the replacement cannot reuse the
    // inode. If it ever did, there would be nothing to detect and the test
    // would pass for the wrong reason.
    const after = statSync(validDir);
    expect([after.dev, after.ino]).not.toEqual([before.dev, before.ino]);

    expect(errors.join("\n")).toContain("changed while waiting for confirmation");
    expect(exitCodes).toContain(1);
    expectLiveUntouched();
  });
});

describe("tomo backup restore — a leg of the backup is a symlink or the wrong kind", () => {
  beforeEach(guardFixture);

  it("refuses a backup whose data/ leg redirects outside the tree, before acting on any leg", async () => {
    // dev+ino identifies the backup directory; its children are not covered by
    // it, and this needs no race at all: the link can predate the command.
    // `existsSync` follows it, so the leg would be read from the link target
    // and swapped in over the live one.
    rmSync(join(validDir, "data"), { recursive: true, force: true });
    symlinkSync(join(paths.outside, "data"), join(validDir, "data"), "dir");

    const { errors, exitCodes } = await runRestore(VALID, ["y\n"]);

    expect(errors.join("\n")).toContain("symlink at data");
    expect(exitCodes).toContain(1);
    // Refused before ANY leg was acted on, so config.json is untouched too.
    expectLiveUntouched();
  });

  it("refuses a backup whose workspace/ leg is a regular file", async () => {
    // No redirection needed: `existsSync` is true for a file, the live
    // workspace would be deleted, and the file copied into its place.
    rmSync(join(validDir, "workspace"), { recursive: true, force: true });
    writeFileSync(join(validDir, "workspace"), "not a directory");

    const { errors, exitCodes } = await runRestore(VALID, ["y\n"]);

    expect(errors.join("\n")).toContain("non-directory at workspace");
    expect(exitCodes).toContain(1);
    // Refused before ANY leg was acted on: config.json comes first and is intact.
    expectLiveUntouched();
    expect(statSync(join(paths.tomoHome, "workspace")).isDirectory()).toBe(true);
  });

  it("refuses a backup whose config.json leg is a directory", async () => {
    rmSync(join(validDir, "config.json"), { force: true });
    mkdirSync(join(validDir, "config.json"));

    const { errors, exitCodes } = await runRestore(VALID, ["y\n"]);

    expect(errors.join("\n")).toContain("non-file at config.json");
    expect(exitCodes).toContain(1);
    expectLiveUntouched();
  });
});
