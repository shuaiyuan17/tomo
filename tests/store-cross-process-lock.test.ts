import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * A one-shot hook that fires inside an atomic write, so a test can look at the
 * filesystem at the moment a store is publishing.
 */
const hook = {
  beforeWrite: null as null | ((path: string) => void),
  /** One-shot: fires right after the outermost registry lock is released —
   *  the first instant another process could take it and publish. */
  afterRegistryUnlock: null as null | (() => void),
};

vi.mock("../src/file-lock.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/file-lock.js")>();
  return {
    ...actual,
    withFileLockSync: <T>(lockPath: string, fn: () => T, opts?: Parameters<typeof actual.withFileLockSync>[2]): T => {
      const outermost = !actual.isFileLockHeldSync(lockPath);
      try {
        return actual.withFileLockSync(lockPath, fn, opts);
      } finally {
        if (outermost && lockPath.endsWith("_sessions.json.lock")) {
          const fire = hook.afterRegistryUnlock;
          hook.afterRegistryUnlock = null;
          fire?.();
        }
      }
    },
  };
});

vi.mock("../src/fs-utils.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/fs-utils.js")>();
  return {
    ...actual,
    writeJsonAtomicSync: (path: string, value: unknown, opts?: { beforeRename?: () => void }) => {
      const fire = hook.beforeWrite;
      hook.beforeWrite = null; // one-shot
      fire?.(path);
      return actual.writeJsonAtomicSync(path, value, opts);
    },
  };
});

const { SessionStore } = await import("../src/sessions/store.js");
const { CronStore } = await import("../src/cron/store.js");
const { holdFileLockAsLiveOwner } = await import("./helpers/lock-fixtures.js");

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tomo-store-lock-"));
  hook.beforeWrite = null;
  hook.afterRegistryUnlock = null;
});

afterEach(() => {
  hook.beforeWrite = null;
  hook.afterRegistryUnlock = null;
  rmSync(dir, { recursive: true, force: true });
});

const REGISTRY = () => join(dir, "_sessions.json");
const JOBS = () => join(dir, "data", "tomo.db");

function registryOnDisk(): { sessions: { channelKey: string; sdkSessionId: string; chatTitle?: string }[] } {
  return JSON.parse(readFileSync(REGISTRY(), "utf-8"));
}

/**
 * The registry lock wait is shortened from its 2 s default: the tests that
 * hold it on purpose only need to see the refusal, not wait it out.
 */
function newSessionStore(registryLockMs = 100) {
  return new SessionStore(dir, 20, join(dir, "sdk"), { lockTimeoutMs: { registry: registryLockMs } });
}

/** Another (live) process inside its own registry read-modify-write. Returns its release. */
function holdRegistryLockAsAnotherProcess(): () => void {
  const lockDir = holdFileLockAsLiveOwner(`${REGISTRY()}.lock`);
  return () => rmSync(lockDir, { recursive: true, force: true });
}

/** A beforeWrite hook that fails the next REGISTRY publish with ENOSPC, letting other files through. */
function failRegistryWrite(path: string): void {
  if (path !== REGISTRY()) { hook.beforeWrite = failRegistryWrite; return; } // re-arm past other files
  throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
}

// ---------------------------------------------------------------------------
// In-process: the lock is held for the whole read-modify-write, and the read
// inside it is a real read.
// ---------------------------------------------------------------------------

describe("registry writes under the advisory lock", () => {
  it("holds _sessions.json.lock across the write", () => {
    const store = newSessionStore();
    let heldDuringWrite: boolean | null = null;
    hook.beforeWrite = (path) => {
      if (path === REGISTRY()) heldDuringWrite = existsSync(`${REGISTRY()}.lock`);
    };
    store.setSdkSessionId("telegram:1", "sess-aaaa");
    expect(heldDuringWrite).toBe(true);
    // ...and released afterwards, so the next process is not blocked.
    expect(existsSync(`${REGISTRY()}.lock`)).toBe(false);
  });

  it("does not publish a snapshot older than the file it replaces", () => {
    // The concrete lost update: the daemon holds a registry snapshot, another
    // process rewrites the file, and the daemon's next bookkeeping write
    // republishes its own older copy — restoring a link the other process had
    // just changed. The mtime/size stat cache cannot see the difference when
    // the competing write is the same size inside one mtime tick, which is
    // what this stages; only re-reading under the lock catches it.
    const store = newSessionStore();
    store.setSdkSessionId("telegram:1", "sess-aaaa");

    // Pin the mtime to a whole second before anything is compared: utimes
    // takes seconds, and a sub-millisecond mtime (Linux keeps nanoseconds)
    // does not survive the /1000 round trip exactly — CI failed on a 0.0003ms
    // difference that had nothing to do with the stat cache. The read below
    // makes the store re-stat the pinned file, so its cache matches `before`.
    const pinnedSec = Math.floor(Date.now() / 1000) - 1;
    utimesSync(REGISTRY(), pinnedSec, pinnedSec);
    expect(store.getSdkSessionId("telegram:1")).toBe("sess-aaaa");

    const before = statSync(REGISTRY());
    const swapped = readFileSync(REGISTRY(), "utf-8").replace("sess-aaaa", "sess-bbbb");
    writeFileSync(REGISTRY(), swapped);
    utimesSync(REGISTRY(), pinnedSec, pinnedSec);

    // The write really is invisible to the stat cache — otherwise this test
    // would be passing for the wrong reason.
    const after = statSync(REGISTRY());
    expect(after.size).toBe(before.size);
    expect(after.mtimeMs).toBe(before.mtimeMs);

    store.setChatTitle("telegram:1", "Ops");

    const entry = registryOnDisk().sessions.find((e) => e.channelKey === "telegram:1")!;
    expect(entry.sdkSessionId).toBe("sess-bbbb"); // the other writer's change survived
    expect(entry.chatTitle).toBe("Ops");          // ...and ours landed on top of it
  });

  it("refuses a link change it cannot serialise, and skips bookkeeping quietly", () => {
    const store = newSessionStore();
    store.setSdkSessionId("telegram:1", "sess-aaaa");

    const release = holdRegistryLockAsAnotherProcess();
    const before = readFileSync(REGISTRY(), "utf-8");
    try {
      // Link changes are loud: a link invented from an unserialised read
      // orphans a JSONL for good.
      expect(() => store.clearSdkSessionId("telegram:1")).toThrow(/could not acquire the lock/);
      // Bookkeeping never throws — it runs on the inbound and turn-completion
      // paths, where a throw drops a message or fails a good turn.
      expect(() => store.setChatTitle("telegram:1", "Ops")).not.toThrow();
      expect(readFileSync(REGISTRY(), "utf-8")).toBe(before);
    } finally {
      release();
    }

    // Once the holder is gone, everything works again.
    store.setChatTitle("telegram:1", "Ops");
    expect(registryOnDisk().sessions[0].chatTitle).toBe("Ops");
  });

  it("does not let a later bookkeeping save publish a link change whose own save failed", () => {
    const store = newSessionStore();
    store.setSdkSessionId("telegram:-1", "sess-aaaa");
    store.setChatTitle("telegram:-1", "Old title");

    hook.beforeWrite = failRegistryWrite;
    expect(() => store.clearSdkSessionId("telegram:-1")).toThrow(/ENOSPC/);

    // The unlink reported failure: it is not in memory, and an unrelated
    // title change does not publish it.
    expect(store.getSdkSessionId("telegram:-1")).toBe("sess-aaaa");
    store.setChatTitle("telegram:-1", "New title");
    const onDisk = JSON.parse(readFileSync(REGISTRY(), "utf-8")) as {
      sessions: Array<{ channelKey: string; sdkSessionId: string | null; unlinkedAt: number | null; chatTitle?: string }>;
    };
    const active = onDisk.sessions.filter((e) => e.channelKey === "telegram:-1" && e.unlinkedAt === null);
    expect(active).toHaveLength(1);
    expect(active[0]!.sdkSessionId).toBe("sess-aaaa");
  });
});

describe("registry hot path: no lock when nothing changes", () => {
  it("answers an unchanged reply target, title and participant without waiting for the lock", () => {
    // A lock wait longer than the per-call budget below, so even ONE call that
    // slips onto the lock path fails, and fails at that call (not after
    // sixty waits).
    const store = newSessionStore(1_000);
    store.setSdkSessionId("telegram:-1", "sess-aaaa");
    store.setReplyTarget("telegram:-1", { channelName: "telegram", chatId: "-1" });
    store.setChatTitle("telegram:-1", "Ops");
    store.addParticipant("telegram:-1", "Ada", "u1");

    const release = holdRegistryLockAsAnotherProcess();
    try {
      const calls: Array<[string, () => void]> = [
        ["setReplyTarget", () => store.setReplyTarget("telegram:-1", { channelName: "telegram", chatId: "-1" })],
        ["setChatTitle", () => store.setChatTitle("telegram:-1", "Ops")],
        ["addParticipant", () => store.addParticipant("telegram:-1", "Ada", "u1")],
      ];
      for (let i = 0; i < 20; i++) {
        for (const [name, call] of calls) {
          const started = Date.now();
          call();
          expect(Date.now() - started, `${name} #${i}`).toBeLessThan(500);
        }
      }
    } finally {
      release();
    }
  });

  it("still writes a real change (a new participant id) through the lock", () => {
    const store = newSessionStore();
    store.addParticipant("telegram:-1", "Ada");
    store.addParticipant("telegram:-1", "Ada", "u1");
    const entry = registryOnDisk().sessions.find((e) => e.channelKey === "telegram:-1") as unknown as { participantIds?: Record<string, string[]> };
    expect(entry.participantIds).toEqual({ u1: ["Ada"] });
  });

  it("never caches the identity of a file another process published after our unlocked save", () => {
    // `migrateOldFormat` saves straight out of `loadRegistry`, so that save is
    // the OUTERMOST lock frame: the lock is gone the moment it returns, and
    // another process may publish before we look. The identity must be the
    // one of OUR write, taken under the lock — otherwise the cache vouches for
    // the other file while memory still holds ours, and every later read (and
    // the no-lock fast path) answers from the stale copy.
    // (Constructed first: the constructor's own locked cleanup re-reads under
    // the lock, which would hide the stale identity.)
    const store = newSessionStore();
    writeFileSync(join(dir, "_sdk_sessions.json"), JSON.stringify({ "telegram:1": "sess-aaaa" }));
    hook.afterRegistryUnlock = () => {
      const tmp = `${REGISTRY()}.other.tmp`;
      writeFileSync(tmp, readFileSync(REGISTRY(), "utf-8").replace("sess-aaaa", "sess-bbbb"));
      renameSync(tmp, REGISTRY());
    };
    // This read migrates (and is answered from what it migrated); the other
    // process publishes the moment the save's lock is released.
    expect(store.getSdkSessionId("telegram:1")).toBe("sess-aaaa");
    expect(registryOnDisk().sessions[0].sdkSessionId).toBe("sess-bbbb");
    expect(store.getSdkSessionId("telegram:1")).toBe("sess-bbbb");
    // ...and the no-lock fast path answers from the published file too.
    store.setChatTitle("telegram:1", "Ops");
    expect(registryOnDisk().sessions[0].chatTitle).toBe("Ops");
  });

  it("does not answer the fast path from a link change whose save failed", () => {
    // A failed migrateSessionKey leaves memory holding the entry under the new
    // key while the file (whose identity still matches) does not. The fast
    // path must not take that for the file and skip the write.
    const store = newSessionStore();
    store.setSdkSessionId("telegram:old", "sess-aaaa");
    store.setReplyTarget("telegram:old", { channelName: "telegram", chatId: "-1" });

    hook.beforeWrite = failRegistryWrite;
    expect(() => store.migrateSessionKey("telegram:old", "telegram:new")).toThrow(/ENOSPC/);

    store.setReplyTarget("telegram:new", { channelName: "telegram", chatId: "-1" });
    const onDisk = JSON.parse(readFileSync(REGISTRY(), "utf-8")) as {
      sessions: Array<{ channelKey: string; unlinkedAt: number | null; replyTarget?: { chatId: string } }>;
    };
    const moved = onDisk.sessions.find((e) => e.channelKey === "telegram:new" && e.unlinkedAt === null);
    expect(moved?.replyTarget?.chatId).toBe("-1");
  });

  it("sees another process's atomic write even at the same size and mtime", () => {
    const store = newSessionStore();
    store.setSdkSessionId("telegram:1", "sess-aaaa");
    store.setChatTitle("telegram:1", "Ops");
    const pinnedSec = Math.floor(Date.now() / 1000) - 1;
    utimesSync(REGISTRY(), pinnedSec, pinnedSec);
    expect(store.getSdkSessionId("telegram:1")).toBe("sess-aaaa");

    // Published the way every writer publishes: a temp file renamed over it.
    // Same size, same mtime: only the identity (a new inode) gives it away.
    const tmp = `${REGISTRY()}.other.tmp`;
    const before = readFileSync(REGISTRY(), "utf-8");
    const after = before.replace("sess-aaaa", "sess-bbbb").replace('"Ops"', '"Dev"');
    expect(after.length).toBe(before.length);
    writeFileSync(tmp, after);
    utimesSync(tmp, pinnedSec, pinnedSec);
    renameSync(tmp, REGISTRY());

    // The no-lock fast path sees it: "Ops" is what memory held, but no longer
    // what the file holds, so this is a real change and is written...
    store.setChatTitle("telegram:1", "Ops");
    const entry = registryOnDisk().sessions.find((e) => e.channelKey === "telegram:1")!;
    expect(entry.sdkSessionId).toBe("sess-bbbb");
    expect(entry.chatTitle).toBe("Ops");
    // ...and so does a plain read.
    expect(store.getSdkSessionId("telegram:1")).toBe("sess-bbbb");
  });
});

// ---------------------------------------------------------------------------
// Across real processes. The property is cross-process by construction: every
// store API is synchronous, so nothing inside one process can interleave with
// itself.
// ---------------------------------------------------------------------------

const FIXTURE = fileURLToPath(new URL("./fixtures/store-write-race.ts", import.meta.url));
const TSX = fileURLToPath(new URL("../node_modules/.bin/tsx", import.meta.url));

interface RacerLine { pid: number; index: number; error: string | null }

interface Racer { ready: Promise<void>; result: Promise<RacerLine>; child: ReturnType<typeof spawn> }

/** Start one racer; `ready` settles once its store is built and it waits for the go-time. */
function race(mode: "cron" | "sessions", path: string, index: number): Racer {
  const child = spawn(TSX, [FIXTURE, mode, path, String(index)], { stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  let err = "";
  let onReady!: () => void;
  let notReady!: (e: Error) => void;
  const ready = new Promise<void>((resolve, reject) => { onReady = resolve; notReady = reject; });
  const result = new Promise<RacerLine>((resolve, reject) => {
    child.stdout.on("data", (c) => {
      out += String(c);
      if (out.split("\n").includes("ready")) onReady();
    });
    child.stderr.on("data", (c) => { err += String(c); });
    child.on("error", (e) => { notReady(e); reject(e); });
    child.on("exit", () => {
      notReady(new Error(`racer ${index} exited before it was ready: ${err}`));
      const line = out.split("\n").find((l) => l.trim().startsWith("{"));
      if (line) resolve(JSON.parse(line) as RacerLine);
      else reject(new Error(`racer ${index} produced no result: ${err}`));
    });
  });
  return { ready, result, child };
}

/**
 * Start every racer and, once all are ready, send each the SAME absolute
 * go-time a little ahead, so they all make their edit in one millisecond.
 */
async function raceAll(mode: "cron" | "sessions", path: string): Promise<RacerLine[]> {
  const racers = Array.from({ length: RACERS }, (_, i) => race(mode, path, i));
  // Observed here so a racer killed after another failed does not add an unhandled rejection.
  for (const r of racers) r.result.catch(() => {});
  try {
    await Promise.all(racers.map((r) => r.ready));
    const goAt = Date.now() + 100;
    for (const r of racers) r.child.stdin?.end(`${goAt}\n`);
    return await Promise.all(racers.map((r) => r.result));
  } finally {
    for (const r of racers) r.child.kill("SIGKILL");
  }
}

const RACERS = 6;

describe("concurrent processes writing the same store", () => {
  it("keeps every session-registry edit", { timeout: 60_000 }, async () => {
    // Each child loads the registry, then all six write at one go-time. The
    // registry is published as a whole-snapshot write with no merge, so
    // without cross-process exclusion the last writer's copy — taken before
    // the others wrote — is what survives, and the rest are simply gone.
    const results = await raceAll("sessions", dir);
    expect(results.map((r) => r.error)).toEqual(Array(RACERS).fill(null));

    const titles = Object.fromEntries(
      registryOnDisk().sessions.map((e) => [e.channelKey, e.chatTitle]),
    );
    for (let i = 0; i < RACERS; i++) {
      expect(titles[`telegram:${i}`]).toBe(`Title ${i}`);
    }
  });

  it("keeps every cron job added at once", { timeout: 60_000 }, async () => {
    // Every racer opens a fresh tomo.db at the same go-time (CronStore opens
    // lazily): the only test of `enableWal`'s retry of the switch to WAL.
    const results = await raceAll("cron", JOBS());
    // Not merely "the jobs are there": every writer waited its turn for the
    // database's write lock instead of failing (SQLITE_BUSY).
    expect(results.map((r) => r.error)).toEqual(Array(RACERS).fill(null));

    const jobs = new CronStore(JOBS()).list();
    expect(jobs.map((j) => j.name).sort()).toEqual(
      Array.from({ length: RACERS }, (_, i) => `job-${i}`).sort(),
    );
  });
});
