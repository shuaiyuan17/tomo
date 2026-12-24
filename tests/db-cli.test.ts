import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { join } from "node:path";

// `tomo db check / dump / export` against a database in a temp home, and the
// rollback path: export writes the file an older Tomo reads, and this version
// imports it again.

const paths = vi.hoisted(() => {
  const { mkdtempSync } = process.getBuiltinModule("node:fs");
  const { tmpdir } = process.getBuiltinModule("node:os");
  const { join: j } = process.getBuiltinModule("node:path");
  const home = mkdtempSync(j(tmpdir(), "tomo-db-cli-"));
  return { home, tomoHome: j(home, ".tomo"), pidFile: j(home, ".tomo", "tomo.pid") };
});

vi.mock("../src/config.js", () => ({
  config: {
    tomoHome: paths.tomoHome,
    sessionsDir: join(paths.tomoHome, "data", "sessions"),
    dbPath: join(paths.tomoHome, "data", "tomo.db"),
  },
}));
vi.mock("../src/runtime-paths.js", async (orig) => {
  const actual = await orig<typeof import("../src/runtime-paths.js")>();
  return { ...actual, defaultRuntimePaths: { ...actual.defaultRuntimePaths, tomoHome: paths.tomoHome, pidFile: paths.pidFile } };
});

const { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
const { dbCommand } = await import("../src/cli/db.js");
const { makeSessionStore } = await import("./helpers/session-store-fixtures.js");
const { runBackupCommand } = await import("./helpers/backup-cli.js");
const { parsePendingNotesFile } = await import("../src/sessions/pending-notes-store.js");
const { acquireMaintenanceLock, maintenanceLockPath } = await import("../src/db/lock.js");
const { acquireOpencodeLock, opencodeRuntimeDir } = await import("../src/runtime/opencode/install.js");
const { legacyCronJobsPath } = await import("../src/cron/store.js");

const sessionsDir = join(paths.tomoHome, "data", "sessions");
const dbPath = join(paths.tomoHome, "data", "tomo.db");
const legacyFile = join(sessionsDir, "_pending_notes.json");
const run = (argv: string[]) => runBackupCommand(dbCommand, (s) => s, argv);
const store = () => makeSessionStore(sessionsDir, { dbPath });

afterAll(() => rmSync(paths.home, { recursive: true, force: true }));
beforeEach(() => {
  rmSync(paths.tomoHome, { recursive: true, force: true });
  mkdirSync(sessionsDir, { recursive: true });
  vi.unstubAllEnvs();
});

describe("tomo db check", () => {
  it("prints the schema version and row counts, and passes a sound database", async () => {
    store().setPendingNotes("dm:alice", ["a", "b"]);
    const r = await run(["check"]);
    expect(r.exitCodes).toEqual([]);
    expect(r.logs.join("\n")).toMatch(/Schema version: 11/);
    expect(r.logs.join("\n")).toContain("pending_notes: 2 row(s)");
    expect(r.logs.join("\n")).toContain("integrity_check: ok");
  });

  it("fails on a file that is not a database, and leaves it where it is", async () => {
    mkdirSync(join(paths.tomoHome, "data"), { recursive: true });
    writeFileSync(dbPath, "garbage ".repeat(600));
    const r = await run(["check"]);
    expect(r.exitCodes).toEqual([1]);
    expect(readFileSync(dbPath, "utf8")).toBe("garbage ".repeat(600));
  });

  it("says there is no database yet", async () => {
    const r = await run(["check"]);
    expect(r.exitCodes).toEqual([1]);
    expect(r.errors.join("\n")).toContain("No database");
  });
});

describe("tomo db dump", () => {
  it("prints a table's rows, and refuses a table it does not know", async () => {
    store().setPendingNotes("dm:alice", ["hello"]);
    const json = await run(["dump", "pending_notes", "--json"]);
    expect(JSON.parse(json.logs.join("\n"))).toEqual([{ session_key: "dm:alice", position: 0, note: "hello" }]);
    const bad = await run(["dump", "sqlite_schema; drop table meta"]);
    expect(bad.exitCodes).toEqual([1]);
  });

  it("from an agent's shell, shows a group session only its own notes", async () => {
    const s = store();
    s.setPendingNotes("dm:alice", ["owner's private note"]);
    s.setPendingNotes("telegram:-9", ["the group's note"]);
    vi.stubEnv("TOMO_SESSION_KEY", "telegram:-9");
    const r = await run(["dump", "pending_notes", "--json"]);
    expect(JSON.parse(r.logs.join("\n")).map((row: { note: string }) => row.note)).toEqual(["the group's note"]);
  });
});

describe("tomo db export pending-notes (the rollback path)", () => {
  it("moves the notes into the old file format, which this version imports back unchanged", async () => {
    const s = store();
    s.setPendingNotes("dm:alice", ["a1", "a2"]);
    s.setPendingNotes("telegram:-9", ["g1"]);
    const r = await run(["export", "pending-notes"]);
    expect(r.exitCodes).toEqual([]);
    expect(parsePendingNotesFile(readFileSync(legacyFile))).toEqual({ "dm:alice": ["a1", "a2"], "telegram:-9": ["g1"] });
    expect(JSON.parse(readFileSync(legacyFile, "utf8")).version).toBe(1);
    // A copy: the table is unchanged (marked exported), so the export can be repeated safely.
    const after = await run(["dump", "pending_notes", "--json"]);
    expect(JSON.parse(after.logs.join("\n"))).toHaveLength(3);

    // An older Tomo ran on it (delivered alice's), then this version starts again.
    writeFileSync(legacyFile, JSON.stringify({ version: 1, notes: { "telegram:-9": ["g1"] } }));
    const again = store();
    expect(again.getPendingNotes("dm:alice")).toEqual([]);
    expect(again.getPendingNotes("telegram:-9")).toEqual(["g1"]);
  });

  it("an older Tomo that delivers every note and deletes the file leaves nothing to deliver again after an upgrade", async () => {
    store().setPendingNotes("dm:alice", ["deliver once"]);
    expect((await run(["export", "pending-notes"])).exitCodes).toEqual([]);
    rmSync(legacyFile); // the older Tomo drained its last note
    expect(store().getPendingNotes("dm:alice")).toEqual([]);
  });

  it("will not overwrite an existing file (without --overwrite), run while Tomo is up, or run from an agent's shell", async () => {
    store().setPendingNotes("dm:alice", ["a1"]);
    writeFileSync(legacyFile, "keep me");
    expect((await run(["export", "pending-notes"])).exitCodes).toEqual([1]);
    expect(readFileSync(legacyFile, "utf8")).toBe("keep me");
    rmSync(legacyFile);

    writeFileSync(paths.pidFile, `${process.pid}\n`);
    try {
      const up = await run(["export", "pending-notes"]);
      expect(up.exitCodes).toEqual([1]);
      expect(up.errors.join("\n")).toContain("Tomo is running");
    } finally {
      rmSync(paths.pidFile, { force: true });
    }
    expect(existsSync(legacyFile)).toBe(false);

    vi.stubEnv("TOMO_SESSION_KEY", "dm:alice");
    expect((await run(["export", "pending-notes"])).exitCodes).toEqual([1]);
    expect(existsSync(legacyFile)).toBe(false);
  });

  it("names the stores for one it does not know, asks for --overwrite for a copy over a file, and says when there is no database", async () => {
    const unknown = await run(["export", "nope"]);
    expect([unknown.exitCodes, unknown.errors]).toEqual([[1], ['Unknown store "nope". Stores: pending-notes, inbox, cron']]);
    store().setPendingNotes("dm:alice", ["a1"]);
    const out = join(paths.home, "taken.json");
    writeFileSync(out, "keep me");
    const taken = await run(["export", "pending-notes", "--out", out]);
    expect([taken.exitCodes, taken.errors]).toEqual([[1], [`${out} already exists; pass --overwrite to replace it.`]]);
    expect(readFileSync(out, "utf8")).toBe("keep me");
    const missing = join(paths.home, "missing.db");
    const none = await run(["export", "pending-notes", "--from", missing, "--out", join(paths.home, "x.json")]);
    expect([none.exitCodes, none.errors]).toEqual([[1], [`No database at ${missing}.`]]);
    rmSync(out);
  });

  it("refuses a damaged database rather than moving it aside and exporting an empty one", async () => {
    mkdirSync(join(paths.tomoHome, "data"), { recursive: true });
    writeFileSync(dbPath, "garbage ".repeat(600));
    const r = await run(["export", "pending-notes"]);
    expect(r.exitCodes).toEqual([1]);
    expect(r.errors.join("\n")).toMatch(/damaged/);
    expect(existsSync(legacyFile)).toBe(false);
    expect(readFileSync(dbPath, "utf8")).toBe("garbage ".repeat(600));
  });

  it("copies (never empties) a database named with --from, or into a file named with --out", async () => {
    store().setPendingNotes("dm:alice", ["rescued"]);
    const out = join(paths.home, "rescued.json");
    const r = await run(["export", "pending-notes", "--from", dbPath, "--out", out]);
    expect(r.exitCodes).toEqual([]);
    expect(parsePendingNotesFile(readFileSync(out))).toEqual({ "dm:alice": ["rescued"] });
    rmSync(out);
    expect((await run(["export", "pending-notes", "--out", out])).exitCodes).toEqual([]);
    expect(store().getPendingNotes("dm:alice")).toEqual(["rescued"]);
  });
});

describe("tomo db repair", () => {
  it("copies a damaged database aside and starts a fresh one; a sound one is left alone", async () => {
    store().setPendingNotes("dm:alice", ["keep"]);
    const ok = await run(["repair"]);
    expect(ok.exitCodes).toEqual([]);
    expect(ok.logs.join("\n")).toContain("nothing to repair");
    expect(store().getPendingNotes("dm:alice")).toEqual(["keep"]);

    for (const f of [`${dbPath}-wal`, `${dbPath}-shm`]) rmSync(f, { force: true });
    writeFileSync(dbPath, "garbage ".repeat(600));
    const r = await run(["repair"]);
    expect(r.exitCodes).toEqual([]);
    expect(r.logs.join("\n")).toMatch(/tomo\.db\.corrupt-/);
    expect(r.logs.join("\n")).toContain("tomo db export pending-notes|cron --from");
    expect((await run(["check"])).exitCodes).toEqual([]);
  });

  it("refuses while Tomo is running, and from an agent's shell", async () => {
    mkdirSync(join(paths.tomoHome, "data"), { recursive: true });
    writeFileSync(dbPath, "garbage ".repeat(600));
    writeFileSync(paths.pidFile, `${process.pid}\n`);
    try {
      const up = await run(["repair"]);
      expect(up.exitCodes).toEqual([1]);
      expect(up.errors.join("\n")).toContain("Tomo is running");
    } finally {
      rmSync(paths.pidFile, { force: true });
    }
    vi.stubEnv("TOMO_SESSION_KEY", "dm:alice");
    expect((await run(["repair"])).exitCodes).toEqual([1]);
    expect(readFileSync(dbPath, "utf8")).toBe("garbage ".repeat(600));
  });
});

describe("tomo db export inbox (the rollback path)", () => {
  it("writes the old log, which this version merges back (forward only) and moves aside", async () => {
    const { DurableInbox } = await import("../src/agent/durable-inbox.js");
    const { closeSharedTomoDbs } = await import("../src/db/index.js");
    const inboxFile = join(paths.tomoHome, "data", "inbox.jsonl");
    const resolution = { sessionKey: "dm:alice", replyTarget: { channelName: "imessage", chatId: "+1" } };
    const msg = (id: string) => ({ id, chatId: "+1", senderName: "A", text: `t ${id}`, timestamp: 1 });
    const inbox = new DurableInbox({ dbPath, legacyPath: inboxFile });
    const waiting = inbox.accept("imessage", msg("w"), resolution);
    const done = inbox.accept("imessage", msg("d"), resolution);
    if (waiting.status !== "accepted" || done.status !== "accepted") throw new Error("not accepted");
    inbox.markDone([done.id]);
    closeSharedTomoDbs();

    const r = await run(["export", "inbox"]);
    expect(r.exitCodes).toEqual([]);
    const ops = readFileSync(inboxFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { op: string });
    expect(ops.map((l) => l.op).sort()).toEqual(["recv", "seen"]);
    // A second export does not overwrite the file an older Tomo may have written since.
    expect((await run(["export", "inbox"])).exitCodes).toEqual([1]);

    // The older Tomo answered "w" and its compaction has since forgotten it
    // (pruned), and it took a new message; then this version starts again.
    const fresh = { op: "recv", v: 1, rec: { id: "new", channel: "imessage", resolution, message: msg("n"), receivedAt: Date.now() } };
    writeFileSync(inboxFile, `${JSON.stringify(fresh)}\n`);
    const again = new DurableInbox({ dbPath, legacyPath: inboxFile });
    // The file is the truth: "w" is not replayed, "new" is.
    expect(again.pending().map((r) => r.id)).toEqual(["new"]);
    expect(existsSync(inboxFile)).toBe(false);
    closeSharedTomoDbs();
  });
});

describe("export guards for the file Tomo imports", () => {
  it("--from needs --out, and --out may not name the rollback file", async () => {
    store().setPendingNotes("dm:alice", ["a"]);
    expect((await run(["export", "pending-notes", "--from", dbPath])).exitCodes).toEqual([1]);
    expect((await run(["export", "pending-notes", "--out", legacyFile])).exitCodes).toEqual([1]);
    const { symlinkSync } = await import("node:fs");
    const alias = join(paths.home, "alias-sessions");
    rmSync(alias, { force: true });
    symlinkSync(sessionsDir, alias);
    expect((await run(["export", "pending-notes", "--from", dbPath, "--out", join(alias, "_pending_notes.json")])).exitCodes).toEqual([1]);
    expect(existsSync(legacyFile)).toBe(false);
  });

  it("a second export never overwrites the rollback file", async () => {
    store().setPendingNotes("dm:alice", ["a"]);
    expect((await run(["export", "pending-notes"])).exitCodes).toEqual([]);
    const first = readFileSync(legacyFile, "utf8");
    expect((await run(["export", "pending-notes", "--overwrite"])).exitCodes).toEqual([1]);
    expect(readFileSync(legacyFile, "utf8")).toBe(first);
  });
});

describe("the maintenance lock", () => {
  // Held here as the daemon holds it for its whole life. These commands take
  // it without waiting; a second taker in the same process is refused just as
  // one in another process is (tests/db-lock.test.ts).
  it("tomo db repair and the rollback exports refuse while the daemon holds it", async () => {
    store().setPendingNotes("dm:alice", ["a"]); // creates the database
    const lock = acquireMaintenanceLock(maintenanceLockPath(paths.tomoHome));
    expect(lock).not.toBeNull();
    try {
      for (const args of [["repair"], ["export", "cron"], ["export", "pending-notes"]]) {
        const r = await run(args);
        expect(r.exitCodes, args.join(" ")).toEqual([1]);
        expect(r.errors.join("\n"), args.join(" ")).toContain("is locked");
      }
    } finally {
      lock!.release();
    }
    expect(existsSync(legacyFile)).toBe(false);
    expect(existsSync(legacyCronJobsPath(dbPath))).toBe(false);
  });

  it("names a ChatGPT sign-in only when the OpenCode runtime is there and its lock is held too, and is word for word what it was otherwise", async () => {
    store().setPendingNotes("dm:alice", ["a"]);
    const path = maintenanceLockPath(paths.tomoHome);
    const OLD = `Tomo is running, or another maintenance command is (${path} is locked). Stop Tomo first (\`tomo stop\`), or wait for the other command to finish.`;
    const lock = acquireMaintenanceLock(path);
    // No runtime: OpenCode's lock held (a first install) changes nothing.
    const opencodeLock = acquireOpencodeLock(paths.tomoHome);
    try {
      expect((await run(["repair"])).errors.join("\n")).toContain(OLD);
      mkdirSync(opencodeRuntimeDir(paths.tomoHome), { recursive: true });
      const named = (await run(["repair"])).errors.join("\n");
      expect(named).toContain(`A ChatGPT sign-in (\`tomo login openai\`) is open, or Tomo is running, or another maintenance command is (${path} is locked).`);
      opencodeLock?.release();
      expect((await run(["repair"])).errors.join("\n")).toContain(OLD);
    } finally {
      opencodeLock?.release();
      lock!.release();
    }
  });
});
