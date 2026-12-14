import { afterAll, describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// Failure injection, root-safe: the suite runs as root in the container, where
// chmod fails neither a read nor a write. A test names the paths whose atomic
// writes throw ENOSPC, or the path whose read throws EACCES.
const failWrite = vi.hoisted(() => ({ paths: new Set<string>(), times: new Map<string, number>() }));
vi.mock("../src/fs-utils.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../src/fs-utils.js")>();
  return {
    ...orig,
    writeJsonAtomicSync: (...args: Parameters<typeof orig.writeJsonAtomicSync>) => {
      const times = failWrite.times.get(args[0]) ?? 0;
      if (times > 0) failWrite.times.set(args[0], times - 1);
      if (failWrite.paths.has(args[0]) || times > 0) {
        throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      }
      return orig.writeJsonAtomicSync(...args);
    },
  };
});
const failRead = vi.hoisted(() => ({ path: null as string | null }));
vi.mock("node:fs", async (importOriginal) => {
  const orig = await importOriginal<typeof import("node:fs")>();
  return {
    ...orig,
    readFileSync: ((...args: Parameters<typeof orig.readFileSync>) => {
      if (failRead.path !== null && args[0] === failRead.path) {
        throw Object.assign(new Error(`EACCES: permission denied, open '${failRead.path}'`), { code: "EACCES" });
      }
      return orig.readFileSync(...args);
    }) as typeof orig.readFileSync,
  };
});
// Lets a test run another writer in the gap between a process's first read and
// its taking the registry lock.
const beforeLock = vi.hoisted(() => ({ once: null as (() => void) | null }));
vi.mock("../src/file-lock.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../src/file-lock.js")>();
  return {
    ...orig,
    withFileLockSync: (...args: Parameters<typeof orig.withFileLockSync>) => {
      const hook = beforeLock.once;
      if (hook) { beforeLock.once = null; hook(); }
      return orig.withFileLockSync(...args);
    },
  };
});
import { SessionStore, SessionRegistryReadError } from "../src/sessions/store.js";
import { makeSessionStore } from "./helpers/session-store-fixtures.js";
import { claudeSessionId, entryRuntime, setEntryRuntime } from "../src/sessions/store-support.js";
import { DEFAULT_RUNTIME, parseRuntimeId, type RuntimeId } from "../src/runtime/ids.js";
import type { SessionEntry } from "../src/sessions/types.js";
import { log } from "../src/logger.js";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const TEST_DIR = mkdtempSync(join(tmpdir(), "tomo-test-registry-read-failure-"));
// The root is unique to this run, so nothing else will clean it up.
afterAll(() => rmSync(TEST_DIR, { recursive: true, force: true }));
const REGISTRY = join(TEST_DIR, "_sessions.json");
const BACKUP = `${REGISTRY}.bak`;
const LEDGER = join(TEST_DIR, "_legacy_stems.json");

afterEach(() => {
  failWrite.paths.clear();
  failWrite.times.clear();
  failRead.path = null;
});

const STATS = {
  costUsd: 0.01,
  inputTokens: 1,
  outputTokens: 1,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
  contextUsed: 10,
  contextMax: 100,
};

/** A store with three linked sessions on disk, as a long-running daemon has. */
function seed(): SessionStore {
  const store = makeSessionStore(TEST_DIR);
  store.setSdkSessionId("telegram:1", "sdk-aaa");
  store.setSdkSessionId("telegram:2", "sdk-bbb");
  store.setSdkSessionId("imessage:3", "sdk-ccc");
  return store;
}

describe("session registry read failure", () => {
  beforeEach(() => {
    mkdirSync(TEST_DIR, { recursive: true });
  });

  afterEach(() => {
    rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it("does not overwrite a corrupt registry when any mutator runs", () => {
    // Bookkeeping mutators sit on the inbound path (addParticipant runs before
    // the message is appended, and the rejection is swallowed upstream) and on
    // the turn-completion path (updateStats runs after the model already
    // answered): a throw drops a message or fails a successful turn. So they
    // must skip without throwing, while link changes refuse loudly. The
    // new-key bookkeeping case is in "leaves no un-persisted mutation behind".
    const store = seed();
    const good = readFileSync(REGISTRY, "utf-8");

    // The file goes bad underneath a running daemon (half-restored backup,
    // interrupted external writer, bit rot).
    const corrupt = good.slice(0, Math.floor(good.length / 2));
    writeFileSync(REGISTRY, corrupt);

    // Bookkeeping mutators skip silently; link-changing mutators refuse
    // loudly. Neither may publish anything.
    store.updateStats("telegram:1", STATS);
    store.touchSession("telegram:2");
    store.setChatTitle("telegram:2", "Chat");
    store.addParticipant("telegram:2", "Ada");
    store.setReplyTarget("telegram:2", { channelName: "telegram", chatId: "2" });

    expect(() => store.setSdkSessionId("telegram:9", "sdk-new")).toThrow(SessionRegistryReadError);
    expect(() => store.clearSdkSessionId("telegram:1")).toThrow(SessionRegistryReadError);
    expect(() => store.retireSdkSessionId("telegram:1")).toThrow(SessionRegistryReadError);
    expect(() => store.migrateSessionKey("telegram:1", "identity:me")).toThrow(SessionRegistryReadError);

    expect(readFileSync(REGISTRY, "utf-8")).toBe(corrupt);
  });

  it("leaves no un-persisted mutation behind in memory", () => {
    const store = seed();
    writeFileSync(REGISTRY, "{ not json");

    // A refused link change must not have already applied itself: the probe
    // is that the link still resolves the way it did before the refusal.
    expect(() => store.clearSdkSessionId("telegram:1")).toThrow(SessionRegistryReadError);
    expect(store.getSdkSessionId("telegram:1")).toBe("sdk-aaa");

    expect(() => store.retireSdkSessionId("telegram:2")).toThrow(SessionRegistryReadError);
    expect(store.getSdkSessionId("telegram:2")).toBe("sdk-bbb");

    expect(() => store.setSdkSessionId("telegram:1", "sdk-other")).toThrow(SessionRegistryReadError);
    expect(store.getSdkSessionId("telegram:1")).toBe("sdk-aaa");

    // A skipped bookkeeping write must not leave a stub entry either.
    store.setChatTitle("telegram:new", "Fresh");
    store.addParticipant("telegram:new", "Bob");
    expect(store.listActiveEntries()).toHaveLength(3);
    expect(store.listActiveEntries().map((e) => e.channelKey)).not.toContain("telegram:new");
  });

  it("resumes bookkeeping writes once the file is readable again", () => {
    const store = seed();
    const good = readFileSync(REGISTRY, "utf-8");

    writeFileSync(REGISTRY, "{ not json");
    store.setChatTitle("telegram:1", "Skipped");
    expect(readFileSync(REGISTRY, "utf-8")).toBe("{ not json");

    writeFileSync(REGISTRY, good);
    store.setChatTitle("telegram:1", "Applied");
    const onDisk = JSON.parse(readFileSync(REGISTRY, "utf-8"));
    expect(onDisk.sessions.find((e: { channelKey: string }) => e.channelKey === "telegram:1").chatTitle)
      .toBe("Applied");
  });

  it("keeps the last known-good state in memory instead of reading as empty", () => {
    const store = seed();
    writeFileSync(REGISTRY, "{ not json");

    // Reads still answer from the last good load — the alternative is telling
    // the caller there is no SDK session, which cold-starts a new one and
    // orphans the old JSONL.
    expect(store.getSdkSessionId("telegram:1")).toBe("sdk-aaa");
    expect(store.listActiveEntries()).toHaveLength(3);
  });

  it("loads correctly once the file is readable again, and resumes persisting", () => {
    const store = seed();
    const good = readFileSync(REGISTRY, "utf-8");

    writeFileSync(REGISTRY, "}}}}");
    expect(() => store.setSdkSessionId("telegram:9", "sdk-x")).toThrow(SessionRegistryReadError);

    // The transient condition clears.
    writeFileSync(REGISTRY, good);

    expect(store.getSdkSessionId("telegram:1")).toBe("sdk-aaa");
    expect(store.getSdkSessionId("telegram:2")).toBe("sdk-bbb");
    expect(store.getSdkSessionId("imessage:3")).toBe("sdk-ccc");

    // And a mutation now persists again.
    store.setSdkSessionId("telegram:4", "sdk-ddd");
    const onDisk = JSON.parse(readFileSync(REGISTRY, "utf-8"));
    expect(onDisk.sessions.map((e: { sdkSessionId: string }) => e.sdkSessionId).sort())
      .toEqual(["sdk-aaa", "sdk-bbb", "sdk-ccc", "sdk-ddd"]);

    // A fresh process sees the same thing.
    expect(makeSessionStore(TEST_DIR).getSdkSessionId("telegram:2")).toBe("sdk-bbb");
  });

  it("refuses to persist when the registry is unreadable rather than unparseable", () => {
    const store = seed();

    // An external writer updates the registry (so the stat cache misses and we
    // must actually read it) and the read then fails — the EACCES/EMFILE/EIO
    // case, where the bytes on disk are perfectly good and simply out of reach.
    const updated = readFileSync(REGISTRY, "utf-8").replace("sdk-aaa", "sdk-aaa-v2");
    writeFileSync(REGISTRY, updated);
    failRead.path = REGISTRY;

    expect(() => store.setSdkSessionId("telegram:9", "sdk-x")).toThrow(SessionRegistryReadError);

    failRead.path = null;
    expect(readFileSync(REGISTRY, "utf-8")).toBe(updated);
    // ...and the external writer's version is what we pick up once it is
    // readable again, not the stale copy we were holding.
    expect(store.getSdkSessionId("telegram:1")).toBe("sdk-aaa-v2");
  });

  it("treats a valid-JSON registry with no session array as a failure, not as empty", () => {
    const store = seed();
    const corrupt = '{"version":1,"sessions":"oops"}';
    writeFileSync(REGISTRY, corrupt);
    expect(() => store.setSdkSessionId("telegram:9", "sdk-x")).toThrow(SessionRegistryReadError);
    expect(readFileSync(REGISTRY, "utf-8")).toBe(corrupt);
  });

  it("still treats an absent registry as legitimately empty", () => {
    const store = makeSessionStore(TEST_DIR);
    expect(store.listActiveEntries()).toEqual([]);
    store.setSdkSessionId("telegram:1", "sdk-aaa");
    expect(JSON.parse(readFileSync(REGISTRY, "utf-8")).sessions).toHaveLength(1);
  });

  it("recovers when the registry is deleted while unreadable", () => {
    const store = seed();
    writeFileSync(REGISTRY, "nope");
    expect(() => store.setSdkSessionId("telegram:9", "sdk-x")).toThrow(SessionRegistryReadError);

    // A registry removed by hand is a legitimate empty state.
    rmSync(REGISTRY);
    store.setSdkSessionId("telegram:5", "sdk-eee");
    expect(JSON.parse(readFileSync(REGISTRY, "utf-8")).sessions).toHaveLength(4);
  });

  it("treats a 0-byte registry as empty when nothing is held, and refuses when something is", () => {
    // JSON.parse("") throws, so without special handling a truncated file is a
    // permanent refusal with no way back.

    // Nothing held (an interrupted first write on a fresh install): empty and
    // writable, so it self-heals.
    writeFileSync(REGISTRY, "");
    const fresh = makeSessionStore(TEST_DIR);
    expect(fresh.listActiveEntries()).toEqual([]);
    fresh.setSdkSessionId("telegram:1", "sdk-aaa");
    expect(JSON.parse(readFileSync(REGISTRY, "utf-8")).sessions).toHaveLength(1);

    // Sessions held (something truncated a real registry): refuse.
    const store = seed();
    writeFileSync(REGISTRY, "");
    expect(() => store.setSdkSessionId("telegram:9", "sdk-new")).toThrow(SessionRegistryReadError);
    expect(readFileSync(REGISTRY, "utf-8")).toBe("");
    expect(store.getSdkSessionId("telegram:1")).toBe("sdk-aaa");

    // Documented recovery: delete the file, which reads as ENOENT = empty.
    rmSync(REGISTRY);
    store.setSdkSessionId("telegram:9", "sdk-new");
    expect(JSON.parse(readFileSync(REGISTRY, "utf-8")).sessions.length).toBeGreaterThan(0);
  });

  it("never deletes an SDK session file from a registry it could not read", () => {
    const store = seed();
    const sdkDir = join(TEST_DIR, "sdk-sessions");
    mkdirSync(sdkDir, { recursive: true });
    const sdkFile = join(sdkDir, "sdk-aaa.jsonl");
    writeFileSync(sdkFile, "{}\n");

    // Expire the entry on disk, then make the file unreadable, then start a
    // process — cleanupExpired runs from the constructor and unlinks JSONLs.
    const parsed = JSON.parse(readFileSync(REGISTRY, "utf-8"));
    for (const e of parsed.sessions) { e.unlinkedAt = 1; e.expiresAt = 1; }
    writeFileSync(REGISTRY, JSON.stringify(parsed));
    const expired = readFileSync(REGISTRY, "utf-8");
    writeFileSync(REGISTRY, "{ not json");
    // No backup to recover from (that path has its own tests below).
    rmSync(BACKUP, { force: true });

    makeSessionStore(TEST_DIR);
    expect(existsSync(sdkFile)).toBe(true);
    expect(readFileSync(REGISTRY, "utf-8")).toBe("{ not json");

    // Control: with the same registry readable, it does get cleaned up.
    writeFileSync(REGISTRY, expired);
    makeSessionStore(TEST_DIR);
    expect(existsSync(sdkFile)).toBe(false);
    void store;
  });

  it("never throws from a bookkeeping mutator when the SAVE fails, and publishes once it can", () => {
    // Not a read failure: the file is fine, the write is refused (a full disk,
    // a read-only volume). updateStats runs after the model has answered; a
    // throw here fails a good turn.
    const store = seed();
    const statsOnDisk = () => (JSON.parse(readFileSync(REGISTRY, "utf-8")) as { sessions: Array<{ channelKey: string; stats: { totalQueries: number } }> })
      .sessions.find((e) => e.channelKey === "telegram:1")?.stats.totalQueries;
    failWrite.paths.add(REGISTRY);
    expect(() => store.updateStats("telegram:1", STATS)).not.toThrow();
    expect(() => store.updateStats("telegram:1", STATS)).not.toThrow();
    expect(() => store.touchSession("telegram:2")).not.toThrow();
    expect(() => store.addParticipant("telegram:1", "Ann")).not.toThrow();
    // The change is held in memory, not on disk…
    expect(store.getEntry("telegram:1")?.stats?.totalQueries).toBe(2);
    expect(statsOnDisk()).toBe(0);

    // …and published by the next save that succeeds.
    failWrite.paths.clear();
    store.touchSession("telegram:1");
    expect(statsOnDisk()).toBe(2);
  });

  it("constructs without throwing when the registry is unreadable at startup", () => {
    seed();
    writeFileSync(REGISTRY, "{{{");
    rmSync(BACKUP, { force: true });
    // A read error at boot must not take the daemon down...
    const store = makeSessionStore(TEST_DIR);
    // ...but nothing may be written from the empty state it starts with.
    expect(() => store.setSdkSessionId("telegram:1", "sdk-zzz")).toThrow(SessionRegistryReadError);
    expect(readFileSync(REGISTRY, "utf-8")).toBe("{{{");
  });

  it("migrates the old _sdk_sessions.json once, after saves that failed", () => {
    const oldFile = join(TEST_DIR, "_sdk_sessions.json");
    writeFileSync(oldFile, JSON.stringify({ "telegram:1": "sdk-aaa", "telegram:2": "sdk-bbb", "telegram:3": 42, "telegram:4": "" }));

    failWrite.paths.add(REGISTRY);
    const store = makeSessionStore(TEST_DIR);
    store.getSdkSessionId("telegram:1");
    store.getSdkSessionId("telegram:2");
    expect(existsSync(REGISTRY)).toBe(false);
    expect(existsSync(oldFile)).toBe(true);

    failWrite.paths.clear();
    expect(store.getSdkSessionId("telegram:1")).toBe("sdk-aaa");
    const onDisk = JSON.parse(readFileSync(REGISTRY, "utf-8")) as { sessions: Array<{ channelKey: string; sdkSessionId: string; unlinkedAt: number | null }> };
    const active = onDisk.sessions.filter((e) => e.unlinkedAt === null).map((e) => `${e.channelKey}=${e.sdkSessionId}`).sort();
    expect(active).toEqual(["telegram:1=sdk-aaa", "telegram:2=sdk-bbb"]);
    expect(existsSync(oldFile)).toBe(false);
  });

  it("publishes the old _sdk_sessions.json links with the next save that succeeds, after the migration's own save failed", () => {
    const store = makeSessionStore(TEST_DIR);
    expect(existsSync(REGISTRY)).toBe(false);
    writeFileSync(join(TEST_DIR, "_sdk_sessions.json"), JSON.stringify({ "telegram:1": "sdk-aaa", "telegram:2": "sdk-bbb" }));

    // Each load in this call retries the migration (the fast-path read, the
    // locked re-read, the entry lookup): all three saves fail, then the
    // bookkeeping change's own save works. From then on the registry file
    // exists, so the migration never runs again.
    failWrite.times.set(REGISTRY, 3);
    store.addParticipant("telegram:9", "Ada");
    expect(existsSync(REGISTRY)).toBe(true);

    const onDisk = JSON.parse(readFileSync(REGISTRY, "utf-8")) as { sessions: Array<{ channelKey: string; sdkSessionId: string; unlinkedAt: number | null }> };
    const active = onDisk.sessions.filter((e) => e.unlinkedAt === null).map((e) => `${e.channelKey}=${e.sdkSessionId}`).sort();
    expect(active.filter((e) => !e.startsWith("telegram:9"))).toEqual(["telegram:1=sdk-aaa", "telegram:2=sdk-bbb"]);
  });
});

describe("session registry durability (fsync + backup)", () => {
  beforeEach(() => {
    mkdirSync(TEST_DIR, { recursive: true });
  });

  afterEach(() => {
    rmSync(TEST_DIR, { recursive: true, force: true });
  });

  const linksOn = (path: string): Record<string, string> => Object.fromEntries(
    (JSON.parse(readFileSync(path, "utf-8")) as { sessions: Array<{ channelKey: string; sdkSessionId: string | null; unlinkedAt: number | null }> })
      .sessions.filter((e) => e.unlinkedAt === null && e.sdkSessionId).map((e) => [e.channelKey, e.sdkSessionId!]),
  );

  it("keeps a backup that follows every link change", () => {
    const store = seed();
    expect(linksOn(BACKUP)).toEqual({ "telegram:1": "sdk-aaa", "telegram:2": "sdk-bbb", "imessage:3": "sdk-ccc" });
    store.clearSdkSessionId("telegram:2");
    expect(linksOn(BACKUP)).toEqual({ "telegram:1": "sdk-aaa", "imessage:3": "sdk-ccc" });
  });

  it("recovers the links from the backup when a restart finds a 0-byte registry (power loss)", () => {
    seed();
    writeFileSync(REGISTRY, "");

    const store = makeSessionStore(TEST_DIR);
    expect(store.getSdkSessionId("telegram:1")).toBe("sdk-aaa");
    expect(store.getSdkSessionId("imessage:3")).toBe("sdk-ccc");
    // Restored on disk, and the bad file is kept, not deleted.
    expect(linksOn(REGISTRY)).toEqual(linksOn(BACKUP));
    const aside = readdirSync(TEST_DIR).filter((n) => n.startsWith("_sessions.json.corrupt-"));
    expect(aside).toHaveLength(1);
    // And the next link change saves normally on top of it.
    store.setSdkSessionId("telegram:9", "sdk-new");
    expect(linksOn(REGISTRY)["telegram:9"]).toBe("sdk-new");
  });

  it("recovers from the backup when a restart finds a corrupt registry", () => {
    seed();
    writeFileSync(REGISTRY, '{"version":1,"sessions":[{"sdkSess');
    const store = makeSessionStore(TEST_DIR);
    expect(store.getSdkSessionId("telegram:2")).toBe("sdk-bbb");
    expect(() => store.setSdkSessionId("telegram:9", "sdk-x")).not.toThrow();
  });

  it("never recovers in a read-only reader: it fails closed and writes nothing", () => {
    seed();
    writeFileSync(REGISTRY, "");
    expect(() => SessionStore.readSnapshot(TEST_DIR, join(TEST_DIR, "sdk-sessions"))).toThrow(SessionRegistryReadError);
    expect(readFileSync(REGISTRY, "utf-8")).toBe("");
  });

  it("does not rewrite the backup when a link mutator changed nothing", () => {
    const store = seed();
    const before = statSync(BACKUP, { bigint: true });
    store.retireSdkSessionId("telegram:absent");
    expect(statSync(BACKUP, { bigint: true }).ino).toBe(before.ino);
  });

  it("refuses, rather than starting empty, on a 0-byte registry in a directory with history and no usable backup", () => {
    seed();
    writeFileSync(join(TEST_DIR, "telegram_1.jsonl"), "{}\n");
    writeFileSync(REGISTRY, "");
    rmSync(BACKUP);

    const store = makeSessionStore(TEST_DIR);
    expect(() => store.setSdkSessionId("telegram:9", "sdk-new")).toThrow(SessionRegistryReadError);
    expect(readFileSync(REGISTRY, "utf-8")).toBe("");
  });

  it("refuses when the backup is itself corrupt", () => {
    seed();
    writeFileSync(REGISTRY, "");
    writeFileSync(BACKUP, "{{");
    const store = makeSessionStore(TEST_DIR);
    expect(() => store.setSdkSessionId("telegram:9", "sdk-new")).toThrow(SessionRegistryReadError);
    expect(readFileSync(REGISTRY, "utf-8")).toBe("");
  });

  it("keeps the bad registry in place when the recovered copy cannot be written", () => {
    seed();
    const backup = readFileSync(BACKUP, "utf-8");
    writeFileSync(REGISTRY, "");

    failWrite.paths.add(REGISTRY);
    try {
      const store = makeSessionStore(TEST_DIR);
      // Not renamed away: a missing registry would read as empty and the next
      // link save would overwrite the backup.
      expect(readFileSync(REGISTRY, "utf-8")).toBe("");
      expect(() => store.setSdkSessionId("telegram:9", "sdk-new")).toThrow(SessionRegistryReadError);
    } finally {
      failWrite.paths.clear();
    }
    expect(readFileSync(BACKUP, "utf-8")).toBe(backup);
    // Failed attempts leave no extra copies behind.
    expect(readdirSync(TEST_DIR).filter((n) => n.startsWith("_sessions.json.corrupt-"))).toHaveLength(0);

    // Once the disk takes writes again, the next start recovers every link.
    const store = makeSessionStore(TEST_DIR);
    expect(store.getSdkSessionId("telegram:1")).toBe("sdk-aaa");
    expect(store.getSdkSessionId("imessage:3")).toBe("sdk-ccc");
  });

  it("does not overwrite a newer backup another writer made while the seed waited for the lock", () => {
    seed();
    rmSync(BACKUP);
    // This process reads the registry (three links, no backup), and before it
    // takes the lock to seed, another process changes a link and writes the
    // backup that goes with it.
    beforeLock.once = () => {
      makeSessionStore(TEST_DIR).clearSdkSessionId("telegram:2");
    };
    makeSessionStore(TEST_DIR);
    expect(linksOn(BACKUP)).toEqual({ "telegram:1": "sdk-aaa", "imessage:3": "sdk-ccc" });
    expect(linksOn(BACKUP)).toEqual(linksOn(REGISTRY));
  });

  it.each(["{}", '{"version":1}', "null", '{"sessions":null}'])(
    "does not recover from a backup with no `sessions` array: %s",
    (bad) => {
      seed();
      writeFileSync(REGISTRY, "");
      writeFileSync(BACKUP, bad);
      const store = makeSessionStore(TEST_DIR);
      expect(() => store.setSdkSessionId("telegram:9", "sdk-new")).toThrow(SessionRegistryReadError);
      expect(readFileSync(REGISTRY, "utf-8")).toBe("");
      expect(readFileSync(BACKUP, "utf-8")).toBe(bad);
    },
  );

  const entry = (over: Record<string, unknown>) => JSON.stringify({ version: 1, sessions: [{
    sdkSessionId: "sdk-aaa", channelKey: "telegram:1", createdAt: 1, lastActiveAt: 1,
    unlinkedAt: null, expiresAt: null, stats: {}, ...over,
  }] });
  it.each([
    ["a null entry", '{"sessions":[null]}'],
    ["a number entry", '{"sessions":[1]}'],
    ["an array entry", '{"sessions":[[]]}'],
    ["a numeric channelKey", entry({ channelKey: 5 })],
    ["a null sdkSessionId", entry({ sdkSessionId: null })],
    ["a string expiresAt", entry({ expiresAt: "soon" })],
    ["null stats", entry({ stats: null })],
    // Missing lifecycle fields: `unlinkedAt === null` is what marks a link active.
    ["no unlinkedAt", entry({ unlinkedAt: undefined })],
    ["no expiresAt", entry({ expiresAt: undefined })],
    // Optional bookkeeping, but the wrong type when present.
    ["a string createdAt", entry({ createdAt: "yesterday" })],
    ["array stats", entry({ stats: [] })],
  ])("neither crashes on nor restores from a backup with %s", (_label, bad) => {
    // Healthy primary: startup compares the backup and rewrites it.
    seed();
    writeFileSync(BACKUP, bad);
    expect(() => makeSessionStore(TEST_DIR)).not.toThrow();
    expect(linksOn(BACKUP)).toEqual(linksOn(REGISTRY));
    // Corrupt primary: the backup is not restored over it.
    writeFileSync(BACKUP, bad);
    writeFileSync(REGISTRY, "");
    let store!: SessionStore;
    expect(() => { store = makeSessionStore(TEST_DIR); }).not.toThrow();
    expect(() => store.setSdkSessionId("telegram:9", "sdk-new")).toThrow(SessionRegistryReadError);
    expect(readFileSync(REGISTRY, "utf-8")).toBe("");
  });

  it("restores a backup whose entries carry every required field", () => {
    seed();
    const good = readFileSync(BACKUP, "utf-8");
    writeFileSync(REGISTRY, "");
    const store = makeSessionStore(TEST_DIR);
    expect(store.getSdkSessionId("telegram:2")).toBe("sdk-bbb");
    expect(readFileSync(BACKUP, "utf-8")).toBe(good);
  });

  it("seeds from, and recovers from, older entries without stats or timestamps", () => {
    // An entry from an older registry: only the link-defining fields.
    writeFileSync(REGISTRY, JSON.stringify({ version: 1, sessions: [
      { channelKey: "telegram:1", sdkSessionId: "sdk-old", unlinkedAt: null, expiresAt: null },
    ] }));
    makeSessionStore(TEST_DIR);
    expect(linksOn(BACKUP)).toEqual({ "telegram:1": "sdk-old" });

    writeFileSync(REGISTRY, "");
    const store = makeSessionStore(TEST_DIR);
    expect(store.getSdkSessionId("telegram:1")).toBe("sdk-old");
    expect(() => store.updateStats("telegram:1", STATS)).not.toThrow();
  });

  it("retries a failed start-up backup refresh on the next bookkeeping save", () => {
    const store = seed();
    failWrite.paths.add(BACKUP);
    try {
      store.setSdkSessionId("telegram:9", "sdk-new");
      // A fresh start finds the backup behind, and cannot refresh it either.
      const next = makeSessionStore(TEST_DIR);
      failWrite.paths.clear();
      expect(linksOn(BACKUP)["telegram:9"]).toBeUndefined();
      next.touchSession("telegram:1");
      expect(linksOn(BACKUP)).toEqual(linksOn(REGISTRY));
    } finally {
      failWrite.paths.clear();
    }
  });

  it("retries a failed backup write on the next save, even a bookkeeping one", () => {
    const store = seed();
    failWrite.paths.add(BACKUP);
    try {
      store.setSdkSessionId("telegram:9", "sdk-new");
    } finally {
      failWrite.paths.clear();
    }
    expect(linksOn(REGISTRY)["telegram:9"]).toBe("sdk-new");
    expect(linksOn(BACKUP)["telegram:9"]).toBeUndefined();

    // No further link change: an ordinary bookkeeping save catches it up.
    store.touchSession("telegram:1");
    expect(linksOn(BACKUP)).toEqual(linksOn(REGISTRY));
    // And once caught up, bookkeeping stops rewriting it.
    const ino = statSync(BACKUP, { bigint: true }).ino;
    store.touchSession("telegram:1");
    expect(statSync(BACKUP, { bigint: true }).ino).toBe(ino);
  });

  it("rewrites a backup left behind by a process that exited after its backup write failed", () => {
    const store = seed();
    failWrite.paths.add(BACKUP);
    try {
      store.setSdkSessionId("telegram:9", "sdk-new");
    } finally {
      failWrite.paths.clear();
    }
    expect(linksOn(BACKUP)["telegram:9"]).toBeUndefined();

    makeSessionStore(TEST_DIR);
    expect(linksOn(BACKUP)).toEqual(linksOn(REGISTRY));
    // A backup that already holds every link is not rewritten at start.
    const ino = statSync(BACKUP, { bigint: true }).ino;
    makeSessionStore(TEST_DIR);
    expect(statSync(BACKUP, { bigint: true }).ino).toBe(ino);
  });

  it("seeds a backup on the first start after upgrading", () => {
    seed();
    rmSync(BACKUP);
    makeSessionStore(TEST_DIR);
    expect(linksOn(BACKUP)).toEqual(linksOn(REGISTRY));
  });
});

// ---------------------------------------------------------------------------
// The OTHER direction: the registry reads fine and cannot be WRITTEN. This one
// runs from the constructor, where a throw is not a failed housekeeping pass —
// it is a daemon that does not start.
// ---------------------------------------------------------------------------

describe("expired-session cleanup at construction", () => {
  const SDK_DIR = join(TEST_DIR, "sdk");
  const SDK_FILE = join(SDK_DIR, "sdk-old.jsonl");

  beforeEach(() => {
    mkdirSync(SDK_DIR, { recursive: true });
    const past = Date.now() - 60_000;
    writeFileSync(SDK_FILE, "{}\n");
    writeFileSync(REGISTRY, JSON.stringify({
      version: 1,
      sessions: [{
        sdkSessionId: "sdk-old",
        channelKey: "telegram:1",
        createdAt: past - 1_000,
        lastActiveAt: past - 1_000,
        unlinkedAt: past - 1_000,
        expiresAt: past,
        stats: {
          totalQueries: 0,
          totalCostUsd: 0,
          totalInputTokens: 0,
          totalOutputTokens: 0,
          totalCacheReadTokens: 0,
          totalCacheCreationTokens: 0,
          contextUsed: 0,
          contextMax: 0,
        },
      }],
    }));
  });

  afterEach(() => {
    rmSync(TEST_DIR, { recursive: true, force: true });
  });

  // ENOSPC / EACCES / a read-only volume, whichever way it arrives. The pass
  // writes twice: the legacy-stem ledger first (the expired key's ownership,
  // written down before it is forgotten), then the registry. Either failing
  // must leave the daemon starting.
  it("does not stop the daemon starting when the cleanup cannot be persisted", () => {
    const before = readFileSync(REGISTRY, "utf-8");
    failWrite.paths.add(REGISTRY);

    let store: SessionStore | undefined;
    expect(() => { store = makeSessionStore(TEST_DIR, { sdkSessionsDir: SDK_DIR }); }).not.toThrow();

    // It really did get as far as the unlink — this is the point the header
    // on cleanupExpired is written about.
    expect(existsSync(SDK_FILE)).toBe(false);
    // The ownership was recorded before the entry was dropped...
    expect(JSON.parse(readFileSync(LEDGER, "utf-8")).stems).toHaveProperty("telegram_1");
    // ...the failed save changed nothing on disk, and the store is usable.
    expect(readFileSync(REGISTRY, "utf-8")).toBe(before);
    expect(store?.getSdkSessionId("telegram:1")).toBeUndefined();

    // The next start, with the disk taking writes again, finishes the sweep.
    failWrite.paths.clear();
    makeSessionStore(TEST_DIR, { sdkSessionsDir: SDK_DIR });
    expect(JSON.parse(readFileSync(REGISTRY, "utf-8")).sessions).toEqual([]);
  });

  it("keeps the expired entry, and still starts, when its ownership cannot be recorded", () => {
    const before = readFileSync(REGISTRY, "utf-8");
    failWrite.paths.add(LEDGER);

    expect(() => makeSessionStore(TEST_DIR, { sdkSessionsDir: SDK_DIR })).not.toThrow();
    // Forgetting the entry without its ledger row is what would let another
    // key adopt a shared legacy transcript, so the registry is left alone.
    expect(readFileSync(REGISTRY, "utf-8")).toBe(before);
    expect(existsSync(LEDGER)).toBe(false);
    // The SDK file goes first, before the ledger write that failed: TTL'd data,
    // not history, and the entry left behind names a file that is gone.
    expect(existsSync(SDK_FILE)).toBe(false);
  });
});

describe("session registry: the runtime a link belongs to", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(TEST_DIR, { recursive: true, force: true });
  });

  type RawEntry = Record<string, unknown> & { channelKey: string };
  const entriesOn = (file: string): RawEntry[] => (JSON.parse(readFileSync(file, "utf-8")) as { sessions: RawEntry[] }).sessions;
  const entryOn = (file: string, key: string, active = true): RawEntry | undefined =>
    entriesOn(file).find((e) => e.channelKey === key && (e.unlinkedAt === null) === active);
  /** Rewrite the registry as another build would have, in the store's own format. */
  const editRegistry = (fn: (sessions: RawEntry[]) => void): void => {
    const data = JSON.parse(readFileSync(REGISTRY, "utf-8")) as { sessions: RawEntry[] };
    fn(data.sessions);
    writeFileSync(REGISTRY, `${JSON.stringify(data, null, 2)}\n`);
  };
  /** A runtime this build does not know, as a newer build would have written it. */
  const FOREIGN = "some-later-runtime";

  it("parses only the runtimes this build knows", () => {
    expect(parseRuntimeId("claude")).toBe("claude");
    for (const raw of ["Claude", "other", "", null, undefined, 1, {}]) expect(parseRuntimeId(raw)).toBeUndefined();
  });

  it("reads an absent runtime as the default and an unknown one as unknown", () => {
    const entry = { sdkSessionId: "s" } as SessionEntry;
    expect(entryRuntime(entry)).toBe(DEFAULT_RUNTIME);
    expect(entryRuntime({ ...entry, runtime: "claude" })).toBe("claude");
    for (const raw of [FOREIGN, "", null, 3]) {
      expect(entryRuntime({ ...entry, runtime: raw as unknown as RuntimeId })).toBeUndefined();
    }
  });

  it("writes a non-default runtime on the entry and never the default", () => {
    // Only "claude" exists, so no mutator can be handed another runtime yet:
    // this is the one place every link mutator stores the field through.
    const entry = { sdkSessionId: "s" } as SessionEntry;
    setEntryRuntime(entry, FOREIGN as RuntimeId);
    expect(JSON.parse(JSON.stringify(entry))).toEqual({ sdkSessionId: "s", runtime: FOREIGN });
    setEntryRuntime(entry, DEFAULT_RUNTIME);
    expect("runtime" in entry).toBe(false);
    expect(JSON.stringify(entry)).toBe('{"sdkSessionId":"s"}');
  });

  it("saves a registry from before the field byte for byte, apart from the change made", () => {
    seed().setChatTitle("telegram:2", "old title");
    const before = readFileSync(REGISTRY, "utf-8");
    expect(before).not.toContain("runtime");

    makeSessionStore(TEST_DIR).setChatTitle("telegram:2", "new title");
    expect(readFileSync(REGISTRY, "utf-8")).toBe(before.replace('"old title"', '"new title"'));
  });

  it("never writes the default runtime, whichever mutator sets or swaps the link", () => {
    const store = seed();
    store.setSdkSessionId("telegram:1", "sdk-aaa2", undefined, DEFAULT_RUNTIME);
    store.setSdkSessionId("telegram:1", "sdk-aaa3", "sdk-aaa2", DEFAULT_RUNTIME);
    store.setChatTitle("telegram:4", "stub first");
    store.setSdkSessionId("telegram:4", "sdk-ddd", undefined, DEFAULT_RUNTIME);
    store.replaceSdkSessionId("telegram:2", "sdk-bbb", "sdk-bbb2", DEFAULT_RUNTIME);
    store.retireSdkSessionId("imessage:3");
    store.migrateSessionKey("telegram:4", "telegram:5");
    expect(store.getSdkSessionId("telegram:1")).toBe("sdk-aaa3");
    expect(readFileSync(REGISTRY, "utf-8")).not.toContain("runtime");
    expect(readFileSync(BACKUP, "utf-8")).not.toContain("runtime");
  });

  it("keeps a hand-written default runtime across an unrelated save, and resumes the link", () => {
    seed();
    editRegistry((sessions) => { sessions.find((e) => e.channelKey === "telegram:1")!.runtime = "claude"; });
    const written = entryOn(REGISTRY, "telegram:1");

    const store = makeSessionStore(TEST_DIR);
    store.touchSession("telegram:2");
    expect(entryOn(REGISTRY, "telegram:1")).toEqual(written);
    expect(JSON.stringify(entryOn(REGISTRY, "telegram:1"))).toBe(JSON.stringify(written));
    expect(store.getSdkSessionId("telegram:1")).toBe("sdk-aaa");
    expect(store.listSdkSessionIds().map(([key]) => key)).toContain("telegram:1");
  });

  it("keeps a link on an unknown runtime verbatim, does not resume it and does not expire it", () => {
    seed();
    const sdkDir = join(TEST_DIR, "sdk-sessions");
    mkdirSync(sdkDir, { recursive: true });
    for (const id of ["later-old", "sdk-old"]) writeFileSync(join(sdkDir, `${id}.jsonl`), "{}\n");
    editRegistry((sessions) => {
      const linked = sessions.find((e) => e.channelKey === "telegram:1")!;
      linked.runtime = FOREIGN;
      linked.laterField = { kept: true };
      // Unlinked long ago by the newer build, and past its expiry.
      sessions.push({ ...structuredClone(linked), channelKey: "telegram:7", sdkSessionId: "later-old", unlinkedAt: 1, expiresAt: 1 });
      // Control: this build's own expired link, which the same pass removes.
      sessions.push({ ...structuredClone(sessions.find((e) => e.channelKey === "telegram:2")!), channelKey: "telegram:8", sdkSessionId: "sdk-old", unlinkedAt: 1, expiresAt: 1 });
    });
    const linked = JSON.stringify(entryOn(REGISTRY, "telegram:1"));
    const expired = JSON.stringify(entryOn(REGISTRY, "telegram:7", false));
    const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined);

    // A start (the expiry sweep runs in the constructor), then bookkeeping.
    const store = makeSessionStore(TEST_DIR);
    store.touchSession("telegram:2");
    store.updateStats("telegram:2", STATS);
    store.setChatTitle("telegram:2", "a title");
    store.addParticipant("telegram:2", "Alex");

    expect(JSON.stringify(entryOn(REGISTRY, "telegram:1"))).toBe(linked);
    expect(JSON.stringify(entryOn(REGISTRY, "telegram:7", false))).toBe(expired);
    expect(existsSync(join(sdkDir, "later-old.jsonl"))).toBe(true);
    expect(entryOn(REGISTRY, "telegram:8", false)).toBeUndefined();
    expect(existsSync(join(sdkDir, "sdk-old.jsonl"))).toBe(false);

    // Not a session of this build's runtime: the key reads as unlinked.
    expect(store.getSdkSessionId("telegram:1")).toBeUndefined();
    expect(store.getSdkSessionId("telegram:1")).toBeUndefined();
    expect(store.getUsageBaseline("telegram:1")).toBeUndefined();
    expect(store.listSdkSessionIds()).toEqual([["telegram:2", "sdk-bbb"], ["imessage:3", "sdk-ccc"]]);
    // The entry is still there for whoever lists sessions.
    expect(store.getEntry("telegram:1")?.sdkSessionId).toBe("sdk-aaa");
    const foreignWarnings = warn.mock.calls.filter(([fields]) => (fields as { runtime?: unknown }).runtime === FOREIGN);
    expect(foreignWarnings).toHaveLength(1);
    expect(foreignWarnings[0][0]).toMatchObject({ key: "telegram:1" });
    expect(JSON.stringify(entryOn(REGISTRY, "telegram:1"))).toBe(linked);
  });

  it("carries the runtime through a re-key, an unlink and a retire", () => {
    seed();
    editRegistry((sessions) => { for (const e of sessions) e.runtime = e.channelKey === "telegram:2" ? "claude" : FOREIGN; });
    const store = makeSessionStore(TEST_DIR);

    store.migrateSessionKey("telegram:1", "dm:alex");
    expect(entryOn(REGISTRY, "dm:alex")).toMatchObject({ sdkSessionId: "sdk-aaa", runtime: FOREIGN, migratedFrom: "telegram:1" });

    store.clearSdkSessionId("imessage:3");
    expect(entryOn(REGISTRY, "imessage:3", false)).toMatchObject({ sdkSessionId: "sdk-ccc", runtime: FOREIGN });

    expect(store.retireSdkSessionId("telegram:2")).toBe("sdk-bbb");
    expect(entryOn(REGISTRY, "telegram:2", false)).toMatchObject({ sdkSessionId: "sdk-bbb", runtime: "claude" });
    // The stub left behind holds no link, so it names no runtime.
    expect(entryOn(REGISTRY, "telegram:2")).toMatchObject({ sdkSessionId: "" });
    expect(entryOn(REGISTRY, "telegram:2")).not.toHaveProperty("runtime");
    expect(entriesOn(BACKUP)).toEqual(entriesOn(REGISTRY));
  });

  it("replaces the runtime with the link: the retired copy keeps its own", () => {
    seed();
    editRegistry((sessions) => { sessions.find((e) => e.channelKey === "telegram:1")!.runtime = FOREIGN; });
    const store = makeSessionStore(TEST_DIR);
    store.replaceSdkSessionId("telegram:1", "sdk-aaa", "sdk-new");
    expect(entryOn(REGISTRY, "telegram:1", false)).toMatchObject({ sdkSessionId: "sdk-aaa", runtime: FOREIGN });
    expect(entryOn(REGISTRY, "telegram:1")).toMatchObject({ sdkSessionId: "sdk-new" });
    expect(entryOn(REGISTRY, "telegram:1")).not.toHaveProperty("runtime");
    expect(store.getSdkSessionId("telegram:1")).toBe("sdk-new");
  });

  it("keeps the runtime in the backup and through a recovery from it", () => {
    seed();
    editRegistry((sessions) => {
      sessions.find((e) => e.channelKey === "telegram:1")!.runtime = FOREIGN;
      sessions.find((e) => e.channelKey === "telegram:2")!.runtime = "claude";
    });
    // The backup still holds the same ids without the field: a start refreshes it.
    expect(readFileSync(BACKUP, "utf-8")).not.toContain("runtime");
    makeSessionStore(TEST_DIR);
    expect(entriesOn(BACKUP)).toEqual(entriesOn(REGISTRY));
    const good = entriesOn(REGISTRY);

    writeFileSync(REGISTRY, "");
    const recovered = makeSessionStore(TEST_DIR);
    expect(entriesOn(REGISTRY)).toEqual(good);
    expect(entryOn(REGISTRY, "telegram:1")).toMatchObject({ runtime: FOREIGN });
    expect(entryOn(REGISTRY, "telegram:2")).toMatchObject({ runtime: "claude" });
    expect(recovered.getSdkSessionId("telegram:1")).toBeUndefined();
    expect(recovered.getSdkSessionId("telegram:2")).toBe("sdk-bbb");
  });
  it("keeps a file whose id an expired entry of this build shares with a kept unknown-runtime entry", () => {
    seed();
    const sdkDir = join(TEST_DIR, "sdk-sessions");
    mkdirSync(sdkDir, { recursive: true });
    writeFileSync(join(sdkDir, "shared-id.jsonl"), "{}\n");
    editRegistry((sessions) => {
      const base = sessions.find((e) => e.channelKey === "telegram:2")!;
      sessions.push({ ...structuredClone(base), channelKey: "telegram:7", sdkSessionId: "shared-id", unlinkedAt: 1, expiresAt: 1, runtime: FOREIGN });
      sessions.push({ ...structuredClone(base), channelKey: "telegram:8", sdkSessionId: "shared-id", unlinkedAt: 1, expiresAt: 1 });
    });

    makeSessionStore(TEST_DIR);

    expect(entryOn(REGISTRY, "telegram:8", false)).toBeUndefined();
    expect(entryOn(REGISTRY, "telegram:7", false)).toMatchObject({ runtime: FOREIGN });
    expect(existsSync(join(sdkDir, "shared-id.jsonl"))).toBe(true);
  });

  it("refreshes a backup without the field when the registry holds a null runtime", () => {
    seed();
    editRegistry((sessions) => { sessions.find((e) => e.channelKey === "telegram:1")!.runtime = null; });
    expect(readFileSync(BACKUP, "utf-8")).not.toContain("runtime");

    const store = makeSessionStore(TEST_DIR);

    expect(entryOn(BACKUP, "telegram:1")).toHaveProperty("runtime", null);
    expect(store.getSdkSessionId("telegram:1")).toBeUndefined();
  });

  it("names a Claude session id only for an entry on the Claude runtime", () => {
    const entry = (runtime?: unknown) => ({ sdkSessionId: "sdk-aaa", ...(runtime === undefined ? {} : { runtime }) }) as unknown as SessionEntry;
    expect(claudeSessionId(entry())).toBe("sdk-aaa");
    expect(claudeSessionId(entry("claude"))).toBe("sdk-aaa");
    expect(claudeSessionId(entry(FOREIGN))).toBe("");
    expect(claudeSessionId(entry(null))).toBe("");
  });
  it("writes no runtime on the id-less stub a rewind leaves, whatever runtime it was given", () => {
    const store = seed();
    store.replaceSdkSessionId("telegram:1", "sdk-aaa", undefined, FOREIGN as RuntimeId);
    expect(entryOn(REGISTRY, "telegram:1")).toMatchObject({ sdkSessionId: "" });
    expect(entryOn(REGISTRY, "telegram:1")).not.toHaveProperty("runtime");
  });
});
